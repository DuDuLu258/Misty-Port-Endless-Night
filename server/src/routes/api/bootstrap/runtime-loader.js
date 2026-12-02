import { AsyncLocalStorage } from "node:async_hooks";
import {
  loadRuntime as loadRuntimeFromDisk,
  resolveRuntimePrompt,
  getPluginTrustInfo
} from "@covel/plugin-loader";
import {
  COMMUNITY_SERVER_CODE_ACTION
} from "@covel/approval";
import { runnablePluginIds } from "../session/plugins.js";
import { sessionApprovalScope } from "../session/session-guard.js";
function createRuntimeLoader(params) {
  const { discoveryMap, manifestCache, store, getApprovalGate } = params;
  let boundEnsurePluginEntry = async () => {
  };
  const generations = /* @__PURE__ */ new Map();
  const artifacts = /* @__PURE__ */ new Map();
  const snapshots = new AsyncLocalStorage();
  const authorized = async (pluginId, runtimeName, sessionId) => {
    const discovery = discoveryMap.get(pluginId);
    if (!discovery) return false;
    if (getPluginTrustInfo(pluginId, discovery.source).autoLoad) return true;
    const session = sessionId ? await store.getSession(sessionId) : void 0;
    if (!sessionId || !session) return false;
    const scope = sessionApprovalScope(session, pluginId);
    const gate = getApprovalGate();
    return gate.hasGrant(sessionId, pluginId, COMMUNITY_SERVER_CODE_ACTION, scope) && gate.hasGrant(sessionId, pluginId, `runtime:${runtimeName}`, scope);
  };
  const loadRuntimeFn = async (manifest, locale, sessionId) => {
    const pluginId = manifest.pluginId;
    const discovery = discoveryMap.get(pluginId);
    if (!discovery) return void 0;
    const manifests = manifestCache.get(pluginId);
    if (!manifests?.some((m) => m.manifest.name === manifest.name) && !snapshots.getStore()?.loaded.has(manifest.name))
      return void 0;
    if (!await authorized(pluginId, manifest.name, sessionId))
      throw new Error(
        `[runtime-loader] ${pluginId}/${manifest.name}: community runtime requires explicit session approval (server-code AND runtime grants)`
      );
    const captured = snapshots.getStore();
    if (captured) {
      if (captured.sessionId !== sessionId)
        throw new Error("Runtime snapshot belongs to another session");
      const loaded = captured.loaded.get(manifest.name);
      if (!loaded) {
        const reason = captured.failed.get(manifest.name);
        throw new Error(
          reason ? `[runtime-loader] runtime ${manifest.name} of plugin ${pluginId} failed to load: ${reason}` : `Runtime ${manifest.name} was not admitted in this execution snapshot`
        );
      }
      return {
        ...loaded,
        promptTemplate: resolveRuntimePrompt(
          captured.prompts.get(manifest.name),
          locale ?? captured.locale
        )
      };
    }
    await boundEnsurePluginEntry(pluginId, sessionId);
    const entry = params.pluginRegistry?.get(pluginId);
    if (!entry?.packageManifest?.plugin)
      throw new Error(`Missing plugin definition: ${pluginId}`);
    const generation = generations.get(pluginId) ?? "initial";
    const key = JSON.stringify([
      pluginId,
      generation,
      locale ?? "",
      manifest.name
    ]);
    let pending = artifacts.get(key);
    if (!pending) {
      pending = loadRuntimeFromDisk(
        discovery,
        manifest.name,
        locale,
        {
          packageManifest: entry.packageManifest,
          manifests: manifests ?? [],
          messages: entry.messages ?? [],
          languages: entry.languages ?? {
            text: ["en"],
            instructions: ["en"]
          },
          disabledRuntimes: entry.disabledRuntimes ?? [],
          ignoredFields: entry.ignoredFields ?? []
        },
        Object.fromEntries(
          [...params.pluginRegistry.getAll().values()].flatMap(
            (e) => Object.entries(e.packageManifest?.contractSchemas ?? {})
          )
        ),
        generation
      );
      artifacts.set(key, pending);
      void pending.catch(() => {
        if (artifacts.get(key) === pending) artifacts.delete(key);
      });
    }
    return pending;
  };
  return {
    loadRuntimeFn,
    ensurePluginEntry: (pluginId, sessionId) => boundEnsurePluginEntry(pluginId, sessionId),
    bindPluginEntry(fn) {
      boundEnsurePluginEntry = fn;
    },
    async prepareGeneration({ discovery, definition, generation, sessionIds }) {
      const staged = /* @__PURE__ */ new Map();
      const contracts = Object.fromEntries([
        ...[...params.pluginRegistry?.getAll().values() ?? []].filter((entry) => entry.id !== discovery.id).flatMap(
          (entry) => Object.entries(entry.packageManifest?.contractSchemas ?? {})
        ),
        ...Object.entries(definition.packageManifest?.contractSchemas ?? {})
      ]);
      for (const sessionId of new Set(sessionIds)) {
        const session = await store.getSession(sessionId);
        if (!session) continue;
        for (const parsed of definition.manifests) {
          if (!await authorized(discovery.id, parsed.manifest.name, sessionId))
            continue;
          const key = JSON.stringify([
            discovery.id,
            generation,
            session.locale ?? "",
            parsed.manifest.name
          ]);
          if (staged.has(key)) continue;
          const pending = loadRuntimeFromDisk(
            discovery,
            parsed.manifest.name,
            session.locale,
            definition,
            contracts,
            generation
          );
          staged.set(key, pending);
          await pending;
        }
      }
      return () => {
        generations.set(discovery.id, generation);
        for (const key of artifacts.keys())
          if (JSON.parse(key)[0] === discovery.id)
            artifacts.delete(key);
        for (const [key, value] of staged) artifacts.set(key, value);
      };
    },
    async preload(pluginId, sessionId) {
      const session = await store.getSession(sessionId);
      if (!session) return [];
      const failures = [];
      for (const parsed of manifestCache.get(pluginId) ?? []) {
        if (!await authorized(pluginId, parsed.manifest.name, sessionId))
          continue;
        try {
          await loadRuntimeFn(parsed.manifest, session.locale, sessionId);
        } catch (error) {
          failures.push({
            runtimeId: parsed.manifest.name,
            error: error instanceof Error ? error.message : String(error)
          });
        }
      }
      return failures;
    },
    async capture(sessionId) {
      const existing = snapshots.getStore();
      if (existing) {
        if (existing.sessionId !== sessionId)
          throw new Error("Runtime snapshot belongs to another session");
        return { run: (fn) => fn() };
      }
      const session = await store.getSession(sessionId);
      if (!session)
        throw new Error("Session not found while capturing runtimes");
      const effectiveLocale = session.locale;
      const loaded = /* @__PURE__ */ new Map();
      const prompts = /* @__PURE__ */ new Map();
      const failed = /* @__PURE__ */ new Map();
      const runnable = params.pluginRegistry ? runnablePluginIds(session.activePlugins, params.pluginRegistry) : session.activePlugins;
      for (const pluginId of runnable) {
        for (const parsed of manifestCache.get(pluginId) ?? []) {
          if (!await authorized(pluginId, parsed.manifest.name, sessionId))
            continue;
          let runtime;
          try {
            runtime = await loadRuntimeFn(
              parsed.manifest,
              effectiveLocale,
              sessionId
            );
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            failed.set(parsed.manifest.name, reason);
            console.error(
              `[runtime-loader] runtime ${parsed.manifest.name} of plugin ${pluginId} failed to load for session ${sessionId}:`,
              error
            );
            continue;
          }
          if (runtime) {
            loaded.set(parsed.manifest.name, runtime);
            prompts.set(parsed.manifest.name, parsed);
          }
        }
      }
      return {
        run: (fn) => snapshots.run(
          { sessionId, locale: effectiveLocale, loaded, prompts, failed },
          fn
        )
      };
    }
  };
}
export {
  createRuntimeLoader
};
