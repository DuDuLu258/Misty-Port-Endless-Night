import { withRequestLlmOptions } from "../request-llm-context.js";
import { z } from "zod";
import {
  createGatewayAdapter,
  createPluginRuntimeGateway
} from "@covel/runtime";
import {
  providerProtocolSchema,
  REASONING_EFFORT_VALUES
} from "@covel/ai-provider";
import { decodeBase64Json } from "../lib/base64-json.js";
import { hasRuntimeJobCredentials } from "../runtime-job-readiness.js";
import {
  llmModelBindingSchema,
  INPUT_MODALITIES,
  OUTPUT_MODALITIES,
  MODEL_FEATURES
} from "@covel/shared";
import { hostProfileOf } from "../host-profile.js";
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_CONTEXT_WINDOW = 1e7;
const MAX_OUTPUT_TOKENS = 1e6;
const inputModalities = new Set(INPUT_MODALITIES);
const outputModalities = new Set(OUTPUT_MODALITIES);
const modelFeatures = new Set(MODEL_FEATURES);
function createPerRequestLlmMiddleware(opts) {
  return async (c, next) => {
    const requestKeys = parseProviderKeys(c.req.header("X-Provider-Keys"));
    const slotHeader = c.req.header("X-Slot-Config");
    const slotOverrides = parseSlotOverrides(slotHeader);
    if (slotHeader !== void 0 && slotOverrides === null) {
      return c.json(
        {
          error: "Invalid model configuration",
          code: "invalid_llm_configuration"
        },
        400
      );
    }
    const capabilityOverridePolicy = hostProfileOf(c).credentials.capabilityOverrides;
    const hasRequestKeys = requestKeys !== null && Object.keys(requestKeys).length > 0;
    const hasOverrides = slotOverrides !== null && ((slotOverrides.customPresets?.length ?? 0) > 0 || Object.keys(slotOverrides.parameterOverrides ?? {}).length > 0 || Object.keys(slotOverrides.slotBindings ?? {}).length > 0 || Object.keys(slotOverrides.capabilityOverrides ?? {}).length > 0);
    const requestOptions = {
      apiKeys: requestKeys ?? {},
      envApiKeys: opts.envApiKeys,
      ...slotOverrides ? { slotOverrides } : {},
      capabilityOverridePolicy
    };
    if (!hasRequestKeys && !hasOverrides) {
      await withRequestLlmOptions(requestOptions, next);
      return;
    }
    const perRequestAdapter = createGatewayAdapter(
      opts.ai.gateway,
      requestOptions
    );
    const perRequestPluginGateway = createPluginRuntimeGateway(
      opts.ai.gateway,
      requestOptions
    );
    c.set("llmAdapter", perRequestAdapter);
    c.set("pluginGateway", perRequestPluginGateway);
    c.set("requestLlmOverridden", true);
    c.set(
      "requestRuntimeJobReady",
      (model) => hasRuntimeJobCredentials(opts.ai.gateway, model, requestOptions)
    );
    await withRequestLlmOptions(requestOptions, next);
  };
}
function parseProviderKeys(header) {
  if (!header || header.length > MAX_HEADER_BYTES) return null;
  const parsed = decodeBase64Json(header);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return null;
  const result = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === "string" && v.length > 0) result[k] = v;
  }
  return result;
}
const publicModelId = z.string().min(1).refine((id) => !id.includes("\0"));
const slotOverrideEnvelopeSchema = z.strictObject({
  slotBindings: z.record(z.string().min(1), llmModelBindingSchema).optional(),
  parameterOverrides: z.unknown().optional(),
  capabilityOverrides: z.unknown().optional(),
  customPresets: z.array(
    z.object({
      id: z.string().trim().pipe(publicModelId),
      name: z.string().optional(),
      provider: z.string().min(1),
      model: z.string().min(1),
      baseUrl: z.string().optional(),
      protocol: providerProtocolSchema.optional(),
      reasoningEffort: z.enum(REASONING_EFFORT_VALUES).optional().catch(void 0)
    })
  ).optional()
});
function parseSlotOverrides(header) {
  if (!header || header.length > MAX_HEADER_BYTES) return null;
  try {
    const decoded = slotOverrideEnvelopeSchema.safeParse(
      decodeBase64Json(header)
    );
    if (!decoded.success) return null;
    const parsed = decoded.data;
    const out = {};
    if (parsed.slotBindings) out.slotBindings = parsed.slotBindings;
    const paramMap = parsed.parameterOverrides;
    if (paramMap && typeof paramMap === "object" && !Array.isArray(paramMap)) {
      const clean = {};
      for (const [slotId, raw] of Object.entries(
        paramMap
      )) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        const source = raw;
        const next = {};
        for (const key of [
          "temperature",
          "topP",
          "topK",
          "maxOutputTokens",
          "frequencyPenalty",
          "presencePenalty"
        ]) {
          const value = source[key];
          if (key === "maxOutputTokens") {
            const output = cleanPositiveInt(value, MAX_OUTPUT_TOKENS);
            if (output !== void 0) next[key] = output;
          } else if (typeof value === "number" && Number.isFinite(value)) {
            next[key] = value;
          }
        }
        const reasoningEffort = source.reasoningEffort;
        if (typeof reasoningEffort === "string" && REASONING_EFFORT_VALUES.includes(
          reasoningEffort
        )) {
          next.reasoningEffort = reasoningEffort;
        }
        if (Object.keys(next).length > 0) {
          clean[slotId] = next;
        }
      }
      if (Object.keys(clean).length > 0) out.parameterOverrides = clean;
    }
    const customPresets = parsed.customPresets;
    if (customPresets) {
      const ids = new Set(customPresets.map((preset) => preset.id));
      if (ids.size !== customPresets.length) return null;
      out.customPresets = customPresets.map((preset) => ({
        ...preset,
        name: preset.name ?? preset.id
      }));
    }
    for (const binding of Object.values(out.slotBindings ?? {})) {
      if (binding.modelRef !== void 0 && !out.customPresets?.some((p) => p.id === binding.modelRef))
        return null;
    }
    const capabilityMap = parsed.capabilityOverrides;
    if (capabilityMap && typeof capabilityMap === "object" && !Array.isArray(capabilityMap)) {
      const clean = {};
      for (const [slotId, raw] of Object.entries(
        capabilityMap
      ).slice(0, 64)) {
        if (!slotId || slotId.length > 128 || !raw || typeof raw !== "object" || Array.isArray(raw))
          continue;
        const source = raw;
        const next = {};
        const input = cleanStringArray(source.input, inputModalities, false);
        const output = cleanStringArray(source.output, outputModalities, false);
        const features = cleanStringArray(source.features, modelFeatures, true);
        if (input) next.input = input;
        if (output) next.output = output;
        if (features) next.features = features;
        const contextWindow = cleanPositiveInt(
          source.contextWindow,
          MAX_CONTEXT_WINDOW
        );
        const maxOutputTokens = cleanPositiveInt(
          source.maxOutputTokens,
          MAX_OUTPUT_TOKENS
        );
        if (contextWindow !== void 0) next.contextWindow = contextWindow;
        if (maxOutputTokens !== void 0)
          next.maxOutputTokens = maxOutputTokens;
        if (Object.keys(next).length > 0) clean[slotId] = next;
      }
      if (Object.keys(clean).length > 0) out.capabilityOverrides = clean;
    }
    return out;
  } catch {
    return null;
  }
}
function cleanPositiveInt(value, max) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= max ? value : void 0;
}
function cleanStringArray(value, allowed, allowEmpty) {
  if (!Array.isArray(value)) return void 0;
  const clean = [
    ...new Set(value.filter((item) => typeof item === "string"))
  ].filter((item) => allowed.has(item));
  if (!allowEmpty && clean.length === 0) return void 0;
  return clean;
}
export {
  createPerRequestLlmMiddleware,
  parseProviderKeys,
  parseSlotOverrides
};
