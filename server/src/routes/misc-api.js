import { Hono } from "hono";
import { z } from "zod";
import { providerApiKeysFromEnv } from "@covel/shared";
import { reloadAiStack } from "../ai-setup.js";
import {
  applySlotOverlay,
  classifyProviderFailure,
  listProtocolModels,
  listProviderProtocols,
  providerProtocolSchema,
  publicPresetId,
  resolveModelBinding
} from "@covel/ai-provider";
import { buildPluginFlowResponse } from "./misc-api/plugin-flow.js";
import { envOverriddenProviders } from "../lib/env-key-overrides.js";
import { resolveCovelHome } from "./config-api.js";
import { buildUiSpecsResponse } from "./misc-api/ui-specs.js";
import { checkSessionOwner } from "./api/session/session-guard.js";
import {
  accessGuard,
  allowsAccess,
  hostProfileOf,
  requireAccess
} from "../host-profile.js";
import { readJsonBody, errorBody } from "../api-error.js";
import { modelParameters } from "./misc-api/model-parameters.js";
import { hasServerRuntimeJobCredentials } from "../runtime-job-readiness.js";
import {
  parseProviderKeys,
  parseSlotOverrides
} from "../middleware/per-request-llm.js";
const MODEL_LIST_TIMEOUT_MS = 15e3;
const MODEL_LIST_LIMIT = 2e3;
function createMiscApiRoutes(ai, registry, store, apiKeys = providerApiKeysFromEnv()) {
  const app = new Hono();
  app.get("/api/presets", (c) => {
    const canReadDiagnostics = allowsAccess(c, "server.diagnostics");
    const slotMap = ai.slotRegistry.listSlots();
    const slotBindingsByPreset = /* @__PURE__ */ new Map();
    for (const [slotId, slot] of Object.entries(slotMap)) {
      const list = slotBindingsByPreset.get(slot.presetId) ?? [];
      list.push(slotId);
      slotBindingsByPreset.set(slot.presetId, list);
    }
    const presets = ai.presetRegistry.listPresets().map((p) => {
      let providerBaseUrl;
      let providerProtocol;
      try {
        const resolution = ai.providerRegistry.resolve({
          provider: p.provider
        });
        providerBaseUrl = resolution.config.baseUrl;
        providerProtocol = resolution.protocol;
      } catch {
      }
      return {
        id: p.id,
        name: p.name,
        provider: p.provider,
        model: p.model,
        enabled: p.enabled,
        isDefault: p.isDefault ?? false,
        scope: "global",
        ...canReadDiagnostics ? { baseUrl: p.baseUrl ?? providerBaseUrl } : {},
        protocol: p.protocol ?? providerProtocol,
        slotBindings: slotBindingsByPreset.get(p.id) ?? [],
        ...p.capability ? { capability: p.capability } : {},
        parameterOverrides: modelParameters(p.providerRequestMetadata)
      };
    });
    return c.json({ items: presets });
  });
  app.get("/api/plugin-flows", (c) => {
    const payload = buildPluginFlowResponse(registry);
    return c.json(payload);
  });
  app.get("/api/ui-specs", async (c) => {
    const sessionId = c.req.query("sessionId");
    if (sessionId) {
      const initialSession = await store.getSession(sessionId);
      if (!initialSession) {
        return c.json(
          errorBody(`Session not found: ${sessionId}`, {
            code: "session_not_found"
          }),
          404
        );
      }
      const denied = checkSessionOwner(c, initialSession);
      if (denied) return denied;
      return c.json(
        await buildUiSpecsResponse({
          sessionId,
          session: initialSession,
          registry,
          store
        })
      );
    }
    return c.json(
      await buildUiSpecsResponse({
        sessionId,
        registry,
        store
      })
    );
  });
  app.get("/api/llm-config", (c) => {
    const canReadDiagnostics = allowsAccess(c, "server.diagnostics");
    const slots = ai.slotRegistry.listSlots();
    const slotsInfo = {};
    for (const [slotId, slot] of Object.entries(slots)) {
      const preset = ai.presetRegistry.listPresets().find((p) => p.id === slot.presetId);
      if (!preset) continue;
      const resolved = ai.providerRegistry.resolve(preset);
      const fallbackPresetId = preset.fallbackPresetIds?.[0];
      const fallbackSlotId = typeof fallbackPresetId === "string" ? fallbackPresetId.startsWith("slot-") ? fallbackPresetId.slice("slot-".length) : fallbackPresetId : void 0;
      slotsInfo[slotId] = {
        ...canReadDiagnostics ? { baseUrl: resolved.config.baseUrl } : {},
        provider: preset.provider,
        model: preset.model,
        protocol: resolved.protocol,
        serverKeyConfigured: hasServerRuntimeJobCredentials(
          ai.gateway,
          slotId,
          apiKeys
        ),
        tag: slot.tag,
        ...fallbackSlotId ? { fallback: fallbackSlotId } : {},
        ...preset.capability ? { capability: preset.capability } : {},
        parameterOverrides: modelParameters(
          preset.providerRequestMetadata,
          ai.slotRegistry.getParameterOverrides(slotId)
        )
      };
    }
    return c.json({
      configured: Object.keys(slotsInfo).length > 0,
      slots: slotsInfo,
      providers: [
        ...new Set(ai.presetRegistry.listPresets().map((p) => p.provider))
      ],
      ...canReadDiagnostics ? { source: ai.configSource } : {},
      // Providers whose saved key (Settings) is shadowed by the environment.
      ...canReadDiagnostics ? { envKeyOverrides: envOverriddenProviders(resolveCovelHome()) } : {},
      // Reload failures preserve the last valid active configuration.
      ...canReadDiagnostics && ai.lastLoadError ? { error: ai.lastLoadError } : {}
    });
  });
  app.post(
    "/api/llm-config/reload",
    accessGuard("host.config"),
    (c) => c.json(reloadAiStack(ai))
  );
  app.get("/api/provider-keys", (c) => {
    const denied = requireAccess(c, "server.diagnostics");
    if (denied) return denied;
    const providers = {};
    for (const [provider, value] of Object.entries(apiKeys)) {
      if (value.trim()) providers[provider] = { configured: true };
    }
    return c.json({ providers });
  });
  app.get(
    "/api/ai/protocols",
    (c) => c.json({ protocols: listProviderProtocols() })
  );
  app.post("/api/ai/models", async (c) => {
    const denied = requireAccess(c, "model.probe");
    if (denied) return denied;
    const json = await readJsonBody(c);
    if (json instanceof Response) return json;
    const parsedBody = z.strictObject({
      provider: z.string().trim().min(1).max(100),
      baseUrl: z.string().trim().url().max(500).optional(),
      protocol: providerProtocolSchema.optional()
    }).safeParse(json.body);
    if (!parsedBody.success) {
      return c.json(errorBody("Invalid model list request body"), 400);
    }
    const { provider, baseUrl, protocol } = parsedBody.data;
    try {
      const resolution = ai.providerRegistry.withApiKeys(
        ai.providerRegistry.resolve({
          provider,
          ...baseUrl ? { baseUrl } : {},
          ...protocol ? { protocol } : {},
          requestScoped: true
        }),
        parseProviderKeys(c.req.header("X-Provider-Keys")) ?? {},
        provider,
        apiKeys
      );
      const models = await listProtocolModels(
        resolution.protocol,
        resolution.config,
        provider,
        AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS)
      );
      return c.json({
        ok: true,
        models: models.slice(0, MODEL_LIST_LIMIT),
        baseUrl: resolution.config.baseUrl,
        protocol: resolution.protocol
      });
    } catch (error) {
      console.warn(
        `[misc-api] POST /api/ai/models failed for provider "${provider}":`,
        error
      );
      const failure = classifyProviderFailure(error, provider);
      return c.json({
        ok: false,
        models: [],
        error: failure.message,
        errorKind: failure.kind
      });
    }
  });
  app.post("/api/ai/ping", async (c) => {
    const denied = requireAccess(c, "model.probe");
    if (denied) return denied;
    const json = await readJsonBody(c);
    if (json instanceof Response) return json;
    const parsedBody = z.strictObject({
      presetId: z.string().min(1).refine((id) => !id.includes("\0")).optional(),
      modelRef: z.string().trim().min(1).optional(),
      slot: z.string().min(1).optional()
    }).refine(
      (body2) => [body2.presetId, body2.modelRef, body2.slot].filter(
        (value) => value !== void 0
      ).length <= 1
    ).safeParse(json.body);
    if (!parsedBody.success) {
      return c.json(errorBody("Invalid ping request body"), 400);
    }
    const body = parsedBody.data;
    const requestApiKeys = parseProviderKeys(c.req.header("X-Provider-Keys")) ?? {};
    const slotHeader = c.req.header("X-Slot-Config");
    const parsedSlots = parseSlotOverrides(slotHeader);
    if (slotHeader !== void 0 && parsedSlots === null) {
      return c.json(
        errorBody("Invalid model configuration", {
          code: "invalid_llm_configuration"
        }),
        400
      );
    }
    const slotConfig = parsedSlots ?? {};
    const requestedSlot = body.presetId || body.modelRef ? void 0 : body.slot ?? "default";
    const cleanupTransient = applySlotOverlay(ai, slotConfig);
    const serverPresets = ai.presetRegistry.listPresets().filter((p) => p.enabled);
    const findBinding = (binding) => {
      const id = resolveModelBinding(
        binding,
        slotConfig,
        (key) => ai.presetRegistry.hasPreset(key)
      );
      return ai.presetRegistry.resolvePreset(id) ?? void 0;
    };
    let resolvedVia = "direct";
    let preset;
    const explicitBinding = body.modelRef ? { modelRef: body.modelRef } : body.presetId ? { presetId: body.presetId } : requestedSlot ? slotConfig.slotBindings?.[requestedSlot] : void 0;
    try {
      if (explicitBinding) {
        preset = findBinding(explicitBinding);
        if (requestedSlot) resolvedVia = "slot";
      } else if (requestedSlot) {
        const id = ai.slotRegistry.resolveSlot(requestedSlot);
        preset = serverPresets.find((p) => p.id === id);
        if (preset) resolvedVia = "slot";
      }
      if (!preset && !explicitBinding) {
        const textSlots = ai.slotRegistry.listSlotsByTag("text");
        preset = serverPresets.find((p) => p.id === textSlots[0]?.presetId);
        if (preset) resolvedVia = "tag-fallback";
      }
      if (!preset && !explicitBinding) {
        preset = serverPresets[0];
        if (preset) resolvedVia = "any";
      }
    } catch {
    }
    if (!preset) {
      cleanupTransient();
      return c.json({
        ok: false,
        latencyMs: 0,
        error: explicitBinding ? "Selected model is not available." : "No LLM provider configured. Add a slot to llm.toml or via Settings."
      });
    }
    let effectiveBaseUrl = preset.baseUrl;
    let effectiveProtocol = preset.protocol;
    try {
      const resolution = ai.providerRegistry.resolve({
        provider: preset.provider,
        baseUrl: preset.baseUrl,
        protocol: preset.protocol
      });
      effectiveBaseUrl = resolution.config.baseUrl ?? preset.baseUrl;
      effectiveProtocol = resolution.protocol;
    } catch {
    }
    const testedTarget = {
      // Overlay presets carry internal scoped ids — echo the public form.
      presetId: publicPresetId(preset.id),
      provider: preset.provider,
      model: preset.model,
      baseUrl: effectiveBaseUrl,
      protocol: effectiveProtocol,
      resolvedVia
    };
    const startedAt = Date.now();
    let ttfbMs = null;
    let firstText = "";
    let finalUsage = null;
    const abort = new AbortController();
    let aborted = false;
    let timedOut = false;
    const timeout = setTimeout(() => {
      if (!aborted) {
        timedOut = true;
        aborted = true;
        abort.abort();
      }
    }, 3e4);
    const gatewayOptions = {
      apiKeys: requestApiKeys,
      signal: abort.signal,
      allowFallback: false,
      // One request: a retried probe would report a later answer and the
      // time of the waits as the model's own.
      transportRetry: false,
      envApiKeys: apiKeys,
      slotOverrides: requestedSlot ? {
        ...slotConfig,
        // Pin the resolved target while retaining the original slot's
        // parameter/capability keys and its local/server namespace.
        slotBindings: {
          [requestedSlot]: explicitBinding ?? { presetId: preset.id }
        }
      } : { ...slotConfig, slotBindings: void 0 },
      capabilityOverridePolicy: hostProfileOf(c).credentials.capabilityOverrides
    };
    try {
      if (preset.supportedModes.includes("evaluate")) {
        const result = await ai.gateway.evaluate(
          {
            presetId: requestedSlot ?? preset.id,
            state: "Connection test",
            questions: {
              connected: {
                type: "boolean",
                instructions: "Is this a connection test?"
              }
            }
          },
          gatewayOptions
        );
        return c.json({
          ok: true,
          latencyMs: Date.now() - startedAt,
          usage: result.usage,
          testedTarget
        });
      }
      if (preset.supportedModes.includes("embed") && !preset.supportedModes.includes("stream")) {
        const result = await ai.gateway.embed(
          { presetId: requestedSlot ?? preset.id, values: ["hi"] },
          gatewayOptions
        );
        return c.json({
          ok: true,
          latencyMs: Date.now() - startedAt,
          usage: result.usage,
          testedTarget
        });
      }
      for await (const event of ai.gateway.streamText(
        {
          presetId: requestedSlot ?? preset.id,
          messages: [{ role: "user", content: "hi" }]
        },
        gatewayOptions
      )) {
        if (event.type === "text-delta" && event.textDelta.length > 0) {
          if (ttfbMs === null) ttfbMs = Date.now() - startedAt;
          firstText += event.textDelta;
          if (firstText.length >= 8 && !aborted) {
            aborted = true;
            abort.abort();
          }
        } else if (event.type === "reasoning-delta" && event.reasoningDelta.length > 0) {
          if (ttfbMs === null) ttfbMs = Date.now() - startedAt;
        } else if (event.type === "done") {
          finalUsage = event.usage;
        }
      }
    } catch (err) {
      if (!aborted) {
        const failure = classifyProviderFailure(err, preset.provider);
        return c.json({
          ok: false,
          latencyMs: Date.now() - startedAt,
          ...ttfbMs !== null ? { ttfbMs } : {},
          error: failure.message,
          errorKind: failure.kind,
          testedTarget
        });
      }
    } finally {
      clearTimeout(timeout);
      cleanupTransient();
    }
    const latencyMs = Date.now() - startedAt;
    if (ttfbMs === null) {
      return c.json({
        ok: false,
        latencyMs,
        error: timedOut ? "Provider did not return any content within 30s" : "Provider returned no content",
        errorKind: timedOut ? "timeout" : "unknown",
        testedTarget
      });
    }
    return c.json({
      ok: true,
      latencyMs,
      ttfbMs,
      text: `${preset.name} (${preset.provider}/${preset.model})`,
      ...finalUsage ? { usage: finalUsage } : {},
      testedTarget
    });
  });
  return app;
}
export {
  createMiscApiRoutes
};
