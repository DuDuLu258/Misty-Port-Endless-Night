import { enforcePluginRegistrationContract } from "@covel/runtime";
import fsSync from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  replacePluginWires,
  withWireRegistrySnapshot
} from "@covel/ai-provider";
import { readRuntimeEnv } from "@covel/shared";
import { preparePluginReload } from "./plugin-reload.js";
import { publicPluginError } from "./plugin-discovery.js";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertInsideRoot,
  getPluginTrustInfo,
  loadPluginEntryDefinition,
  pluginDeclarations,
  loadPluginDefinition,
  provideHostModules,
  trackReloadGeneration
} from "@covel/plugin-loader";
import {
  PluginEntryScope,
  createExtensionRegistration
} from "@covel/runtime";
import { buildEntryApi } from "./plugin-entry-api.js";
import { PluginRegistrationError } from "./plugin-registration-error.js";
const DEFAULT_ENTRY_ACTIVATION_TIMEOUT_MS = 15e3;
const DEFAULT_ENTRY_RETRY_DELAY_MS = 3e4;
async function createBootstrapPluginEntries(params) {
  const { discoveryMap, manifestCache, isCommunityServerCodeApproved } = params;
  const entryDefinitions = /* @__PURE__ */ new Map();
  const scopes = /* @__PURE__ */ new Set();
  const activeScopes = /* @__PURE__ */ new Map();
  const snapshotSessions = new AsyncLocalStorage();
  const approvalSessions = /* @__PURE__ */ new Map();
  const watchers = [];
  const watchTimers = /* @__PURE__ */ new Map();
  const draining = /* @__PURE__ */ new Set();
  const development = params.development ?? readRuntimeEnv().nodeEnv === "development";
  const activationTimeoutMs = params.entryActivationTimeoutMs ?? DEFAULT_ENTRY_ACTIVATION_TIMEOUT_MS;
  const retryDelayMs = params.entryRetryDelayMs ?? DEFAULT_ENTRY_RETRY_DELAY_MS;
  const failedAt = /* @__PURE__ */ new Map();
  let artifactRevision = 0;
  let operationTail = Promise.resolve();
  const serialize = (fn) => {
    const result = operationTail.then(fn);
    operationTail = result.catch(() => {
    });
    return result;
  };
  const pluginOperations = /* @__PURE__ */ new Map();
  const serializePlugin = (pluginId, fn) => {
    const result = (pluginOperations.get(pluginId) ?? Promise.resolve()).catch(() => {
    }).then(fn);
    pluginOperations.set(pluginId, result);
    void result.finally(() => {
      if (pluginOperations.get(pluginId) === result)
        pluginOperations.delete(pluginId);
    }).catch(() => {
    });
    return result;
  };
  const failedDisposals = /* @__PURE__ */ new Map();
  const disposeFailedEntry = (batch, reason) => {
    const previous = failedDisposals.get(batch);
    if (previous) return previous;
    const disposal = batch.dispose(reason);
    let timer;
    const bounded = Promise.race([
      disposal,
      new Promise((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("plugin entry cleanup timed out")),
          activationTimeoutMs
        );
        timer.unref?.();
      })
    ]).then(() => {
      scopes.delete(batch);
      failedDisposals.delete(batch);
    }).finally(() => clearTimeout(timer));
    failedDisposals.set(batch, bounded);
    return bounded;
  };
  const admissions = /* @__PURE__ */ new Set();
  let closed = false;
  let closing;
  const reportActivation = (pluginId, error, cause) => {
    const entry = params.pluginRegistry?.get(pluginId);
    if (!entry) return;
    const {
      error: _previousError,
      registrationError: _previousRegistrationError,
      ...definition
    } = entry;
    params.pluginRegistry.register({
      ...definition,
      // Valid declarations remain available to command/UI discovery so the
      // next invocation can retry activation. Only discovery rejects a package.
      ...error ? { error } : {},
      ...cause instanceof PluginRegistrationError ? {
        registrationError: {
          code: cause.code,
          registration: cause.registration
        }
      } : {}
    });
  };
  for (const [pluginId, discovery] of discoveryMap) {
    const registryEntry = params.pluginRegistry?.get(pluginId);
    try {
      const declared = registryEntry ?? await loadPluginDefinition(discovery);
      const definition = await loadPluginEntryDefinition(
        discovery,
        pluginDeclarations(declared),
        declared.manifests ?? []
      );
      entryDefinitions.set(pluginId, definition);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        `[bootstrap] Failed to prepare the entry of plugin ${pluginId}:`,
        message
      );
      reportActivation(
        pluginId,
        publicPluginError(message, discovery.rootPath),
        error
      );
    }
  }
  const prepareEntry = async (pluginId, definition, generation) => {
    const batch = new PluginEntryScope();
    scopes.add(batch);
    const registration = createExtensionRegistration(
      params.extensions,
      pluginId,
      definition.extensions,
      batch,
      (message) => new PluginRegistrationError("provideExtension", message),
      definition.staticPromptSegments,
      definition.staticPromptVariants
    );
    const checked = enforcePluginRegistrationContract(
      buildEntryApi(
        params,
        pluginId,
        batch,
        registration.provideExtension,
        definition.httpPermissions
      ),
      definition.contributions,
      (message) => new PluginRegistrationError("declarations", message)
    );
    const api = checked.api;
    let currentEntry = "";
    try {
      const factories = (async () => {
        for (const entryPath of definition.entryPaths) {
          batch.signal.throwIfAborted();
          currentEntry = entryPath;
          const fullPath = path.resolve(definition.pluginRoot, entryPath);
          await assertInsideRoot(
            definition.pluginRoot,
            fullPath,
            "entry path escapes the plugin root"
          );
          batch.signal.throwIfAborted();
          if (!fsSync.existsSync(fullPath)) {
            throw new Error(`entry file not found: ${entryPath}`);
          }
          provideHostModules(definition.pluginRoot);
          const url = pathToFileURL(fullPath);
          if (generation) url.searchParams.set("generation", generation);
          const mod = await import(url.href);
          batch.signal.throwIfAborted();
          const factory = mod.default;
          if (typeof factory !== "function") {
            throw new Error(
              "entry must default-export a function (covel) => { ... }"
            );
          }
          await factory(api);
        }
      })();
      void factories.catch(() => {
      });
      let timer;
      try {
        await Promise.race([
          factories,
          new Promise((_resolve, reject) => {
            timer = setTimeout(() => {
              const timeout = new PluginRegistrationError(
                "activation-timeout",
                `entry activation exceeded ${activationTimeoutMs}ms`
              );
              batch.abort(timeout);
              reject(timeout);
            }, activationTimeoutMs);
            timer.unref?.();
          })
        ]);
      } finally {
        clearTimeout(timer);
      }
      if (closed) throw new Error("plugin entries are closed");
      checked.validate();
      registration.validate();
      return batch;
    } catch (error) {
      const diagnostic = error instanceof PluginRegistrationError ? `[${error.code}] ${error.message}` : "Entry activation failed; check the server log for details.";
      const failure = new Error(
        `[plugin-entry] ${pluginId}: failed to activate entry "${currentEntry}": ${diagnostic}`,
        { cause: error }
      );
      try {
        await disposeFailedEntry(batch, error);
      } catch (rollbackError) {
        throw new AggregateError([failure, rollbackError], failure.message);
      } finally {
        reportActivation(pluginId, diagnostic, error);
      }
      throw failure;
    }
  };
  const invokeEntryForPlugin = async (pluginId, sessionId) => {
    try {
      await publishEntryForPlugin(pluginId, sessionId);
      failedAt.delete(pluginId);
    } catch (error) {
      failedAt.set(pluginId, Date.now());
      throw error;
    }
  };
  const publishEntryForPlugin = async (pluginId, sessionId) => {
    const definition = entryDefinitions.get(pluginId);
    if (!definition) return;
    const batch = await prepareEntry(pluginId, definition);
    try {
      await serialize(async () => {
        if (closed) throw new Error("plugin entries are closed");
        if (!getPluginTrustInfo(pluginId, discoveryMap.get(pluginId)?.source).autoLoad && !await isCommunityServerCodeApproved?.(sessionId, pluginId))
          throw new Error(
            "Plugin entry approval was revoked before publication"
          );
        if (closed) throw new Error("plugin entries are closed");
        try {
          batch.commit();
          activeScopes.set(pluginId, batch);
          reportActivation(pluginId);
          artifactRevision += 1;
        } catch (error) {
          void disposeFailedEntry(batch, error).catch(() => {
          });
          throw error;
        }
      });
    } catch (error) {
      const diagnostic = error instanceof PluginRegistrationError ? `[${error.code}] ${error.message}` : "Entry activation failed; check the server log for details.";
      const failure = new Error(
        `[plugin-entry] ${pluginId}: failed to activate entry: ${diagnostic}`,
        { cause: error }
      );
      try {
        await disposeFailedEntry(batch, error);
      } catch (rollbackError) {
        throw new AggregateError([failure, rollbackError], failure.message);
      } finally {
        reportActivation(pluginId, diagnostic, error);
      }
      throw failure;
    }
  };
  const invokedPluginIds = /* @__PURE__ */ new Set();
  const inFlight = /* @__PURE__ */ new Map();
  for (const [pluginId, discovery] of discoveryMap) {
    const trust = getPluginTrustInfo(pluginId, discovery.source);
    if (!trust.autoLoad) continue;
    try {
      await invokeEntryForPlugin(pluginId);
      invokedPluginIds.add(pluginId);
    } catch (error) {
      console.warn(error);
    }
  }
  const activate = async (pluginId, sessionId) => {
    const discovery = discoveryMap.get(pluginId);
    if (!discovery) return;
    const trust = getPluginTrustInfo(pluginId, discovery.source);
    if (!trust.autoLoad && !await isCommunityServerCodeApproved?.(sessionId, pluginId)) {
      throw new Error(
        `[plugin-entry] ${pluginId}: community server code requires explicit approval for session ${sessionId ?? "<missing>"}`
      );
    }
    if (closed) throw new Error("plugin entries are closed");
    if (sessionId) {
      const sessions = approvalSessions.get(pluginId) ?? /* @__PURE__ */ new Set();
      sessions.add(sessionId);
      approvalSessions.set(pluginId, sessions);
    }
    if (invokedPluginIds.has(pluginId)) return;
    const pending = inFlight.get(pluginId);
    if (pending) return pending;
    const result = serializePlugin(pluginId, async () => {
      try {
        if (closed) throw new Error("plugin entries are closed");
        if (!trust.autoLoad && !await isCommunityServerCodeApproved?.(sessionId, pluginId))
          throw new Error(
            "Plugin entry approval was revoked before activation"
          );
        if (closed) throw new Error("plugin entries are closed");
        if (!invokedPluginIds.has(pluginId)) {
          await invokeEntryForPlugin(pluginId, sessionId);
          invokedPluginIds.add(pluginId);
        }
      } finally {
        inFlight.delete(pluginId);
      }
    });
    inFlight.set(pluginId, result);
    return result;
  };
  const ensurePluginEntry = (pluginId, sessionId) => {
    if (closed) return Promise.reject(new Error("plugin entries are closed"));
    const admission = activate(pluginId, sessionId);
    admissions.add(admission);
    void admission.then(
      () => admissions.delete(admission),
      () => admissions.delete(admission)
    );
    return admission;
  };
  const hasPendingEntry = (pluginId) => {
    if (invokedPluginIds.has(pluginId)) return false;
    const discovery = discoveryMap.get(pluginId);
    if (!discovery) return false;
    return (entryDefinitions.get(pluginId)?.entryPaths.length ?? 0) > 0;
  };
  const reload = (pluginId, requestedSessionId) => serializePlugin(pluginId, async () => {
    if (closed) throw new Error("plugin entries are closed");
    if (!development)
      throw new Error("Plugin reload is available only in development mode");
    const quarantined = !discoveryMap.has(pluginId) && params.failedDiscoveryMap?.has(pluginId);
    const discovery = discoveryMap.get(pluginId) ?? params.failedDiscoveryMap?.get(pluginId);
    if (!discovery) throw new Error("Plugin not found");
    if (getPluginTrustInfo(pluginId, discovery.source).autoLoad)
      throw new Error("Bundled plugins cannot be hot reloaded");
    const candidates = requestedSessionId ? [requestedSessionId] : [...approvalSessions.get(pluginId) ?? []];
    let approvedSession;
    for (const candidate of candidates)
      if (await isCommunityServerCodeApproved?.(candidate, pluginId)) {
        approvedSession = candidate;
        break;
      }
    if (!approvedSession && !quarantined)
      throw new Error("Plugin reload requires a live server-code approval");
    const next = await preparePluginReload(discovery, [
      ...params.pluginRegistry?.getAll().values() ?? []
    ]);
    await params.prepareDeclarations?.(next.entry);
    const generation = crypto.randomUUID();
    if (!approvedSession) {
      await serialize(async () => {
        if (closed) throw new Error("plugin entries are closed");
        if (discoveryMap.has(pluginId) || activeScopes.has(pluginId) || invokedPluginIds.has(pluginId))
          throw new Error("Static recovery requires a quarantined plugin");
        params.pluginRegistry?.register(next.entry);
        discoveryMap.set(pluginId, next.discovery);
        manifestCache.set(pluginId, next.definition.manifests);
        entryDefinitions.set(pluginId, next.entryDefinition);
        params.failedDiscoveryMap?.delete(pluginId);
        artifactRevision += 1;
      });
      try {
        await params.onReload?.(pluginId);
      } catch (error) {
        console.warn("[plugin-entry] reload observer failed", {
          pluginId,
          error
        });
      }
      return { pluginId, generation };
    }
    trackReloadGeneration(generation, next.discovery.rootPath);
    const batch = await prepareEntry(
      pluginId,
      next.entryDefinition,
      generation
    );
    const previousEntry = params.pluginRegistry?.get(pluginId);
    const previousScope = activeScopes.get(pluginId);
    try {
      const publishRuntimeGeneration = await params.runtimeLoader?.prepareGeneration({
        discovery: next.discovery,
        definition: next.definition,
        generation,
        sessionIds: [
          approvedSession,
          ...approvalSessions.get(pluginId) ?? []
        ]
      });
      await serialize(async () => {
        if (closed || !await isCommunityServerCodeApproved?.(approvedSession, pluginId))
          throw new Error("Plugin reload approval was revoked");
        if (closed) throw new Error("plugin entries are closed");
        try {
          params.tools.replacePlugin(
            pluginId,
            () => params.hookPipeline.replacePlugin(
              pluginId,
              () => params.rpcRegistry.replacePlugin(
                pluginId,
                () => replacePluginWires(pluginId, () => {
                  const publish = () => {
                    batch.commit();
                    params.pluginRegistry?.register(next.entry);
                  };
                  if (params.services)
                    params.services.replacePlugin(pluginId, publish);
                  else publish();
                })
              )
            )
          );
          discoveryMap.set(pluginId, next.discovery);
          params.failedDiscoveryMap?.delete(pluginId);
          manifestCache.set(pluginId, next.definition.manifests);
          entryDefinitions.set(pluginId, next.entryDefinition);
          publishRuntimeGeneration?.();
          activeScopes.set(pluginId, batch);
          invokedPluginIds.add(pluginId);
          const sessions = approvalSessions.get(pluginId) ?? /* @__PURE__ */ new Set();
          sessions.add(approvedSession);
          approvalSessions.set(pluginId, sessions);
          failedAt.delete(pluginId);
          artifactRevision += 1;
        } catch (error) {
          if (previousEntry) params.pluginRegistry?.register(previousEntry);
          void disposeFailedEntry(batch, error).catch(() => {
          });
          throw error;
        }
      });
    } catch (error) {
      await disposeFailedEntry(batch, error);
      throw error;
    }
    if (previousScope) {
      const completion = previousScope.drain();
      draining.add(completion);
      void completion.then(
        () => {
          scopes.delete(previousScope);
          draining.delete(completion);
        },
        (error) => {
          draining.delete(completion);
          console.warn("[plugin-entry] draining cleanup failed", {
            pluginId,
            error
          });
        }
      );
    }
    try {
      await params.onReload?.(pluginId);
    } catch (error) {
      console.warn("[plugin-entry] reload observer failed", {
        pluginId,
        error
      });
    }
    return { pluginId, generation };
  });
  return {
    reload,
    async withSnapshot(sessionId, fn, beforeCapture) {
      if (snapshotSessions.getStore() === sessionId) {
        if (beforeCapture) {
          if (params.sessionLock)
            await params.sessionLock.withLock(sessionId, beforeCapture);
          else await beforeCapture();
        }
        return fn();
      }
      const capture = async () => {
        await beforeCapture?.();
        for (; ; ) {
          const revision = await serialize(async () => {
            if (closed) throw new Error("plugin entries are closed");
            return artifactRevision;
          });
          let runtime;
          try {
            runtime = await params.runtimeLoader?.capture(sessionId);
          } catch (error) {
            if (!closed && revision !== artifactRevision) continue;
            throw error;
          }
          const captured2 = await serialize(async () => {
            if (closed) throw new Error("plugin entries are closed");
            if (revision !== artifactRevision) return void 0;
            const releases = [];
            try {
              for (const scope of activeScopes.values())
                releases.push(scope.retain());
            } catch (error) {
              for (const release of releases.reverse()) release();
              throw error;
            }
            const run = (task) => params.tools.withSnapshot(
              () => params.hookPipeline.withSnapshot(
                () => params.rpcRegistry.withSnapshot(
                  () => withWireRegistrySnapshot(() => {
                    const inside = () => params.pluginRegistry ? params.pluginRegistry.withSnapshot(task) : task();
                    return params.services ? params.services.withSnapshot(inside) : inside();
                  }, params.pluginRegistry?.getActivePlugins(sessionId))
                )
              )
            );
            let execute;
            run(() => {
              execute = AsyncLocalStorage.snapshot();
            });
            return {
              run: (task) => execute(() => runtime ? runtime.run(task) : task()),
              releases
            };
          });
          if (captured2) return captured2;
        }
      };
      const captured = params.sessionLock ? await params.sessionLock.withLock(sessionId, capture) : await capture();
      try {
        return await captured.run(() => snapshotSessions.run(sessionId, fn));
      } finally {
        for (const release of captured.releases.reverse()) release();
      }
    },
    watch() {
      if (!development || closed || watchers.length) return;
      const watchable = new Map([
        ...params.failedDiscoveryMap ?? [],
        ...discoveryMap
      ]);
      for (const [pluginId, discovery] of watchable) {
        if (getPluginTrustInfo(pluginId, discovery.source).autoLoad) continue;
        let watcher;
        try {
          watcher = fsSync.watch(
            discovery.rootPath,
            { recursive: true, persistent: false },
            (_event, filename) => {
              if (!filename || /(^|[/\\])(node_modules|\.git)([/\\]|$)/.test(String(filename)))
                return;
              const existing = watchTimers.get(pluginId);
              if (existing) clearTimeout(existing);
              const timer = setTimeout(() => {
                watchTimers.delete(pluginId);
                void reload(pluginId).catch(
                  (error) => console.warn("[plugin-entry] watched reload failed", {
                    pluginId,
                    error
                  })
                );
              }, 150);
              timer.unref?.();
              watchTimers.set(pluginId, timer);
            }
          );
        } catch (error) {
          console.warn("[plugin-entry] watcher failed", { pluginId, error });
          continue;
        }
        watcher.on(
          "error",
          (error) => console.warn("[plugin-entry] watcher failed", { pluginId, error })
        );
        watchers.push(watcher);
      }
    },
    ensurePluginEntry,
    hasPendingEntry,
    isEntryPublished: (pluginId) => !closed && activeScopes.has(pluginId),
    isEntryRetryDeferred: (pluginId) => {
      const failed = failedAt.get(pluginId);
      return failed !== void 0 && !invokedPluginIds.has(pluginId) && Date.now() - failed < retryDelayMs;
    },
    close() {
      if (closing) return closing;
      closed = true;
      for (const watcher of watchers.splice(0)) watcher.close();
      for (const timer of watchTimers.values()) clearTimeout(timer);
      watchTimers.clear();
      closing = Promise.resolve().then(async () => {
        await Promise.allSettled(admissions);
        await Promise.allSettled(pluginOperations.values());
        await operationTail;
        await Promise.allSettled(draining);
        const errors = [];
        for (const batch of [...scopes].reverse()) {
          try {
            await (failedDisposals.get(batch) ?? batch.dispose());
          } catch (error) {
            errors.push(error);
          } finally {
            scopes.delete(batch);
          }
        }
        if (errors.length)
          throw new AggregateError(errors, "plugin entry cleanup failed");
      });
      for (const scope of scopes) scope.abort();
      return closing;
    }
  };
}
export {
  createBootstrapPluginEntries
};
