import { publicSessionIncarnation } from "../routes/api/session/session-guard.js";
import { createHash } from "node:crypto";
import { ZodError } from "zod";
import {
  createWorldModelView
} from "@covel/runtime";
import {
  uiSlotV1,
  uiSlotNameSchema,
  uiSlotValueSchemas,
  characterVisualCollectionSchema
} from "@covel/shared";
const cacheKey = (slot, key) => JSON.stringify([slot, key ?? null]);
const describeProjectionError = (err) => {
  if (err instanceof ZodError) {
    return err.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ");
  }
  return err instanceof Error ? err.message : String(err);
};
const terminalEvents = /* @__PURE__ */ new Set([
  "turn.completed",
  "turn.failed",
  "execution.completed",
  "execution.aborted",
  "execution.commit_failed",
  "error.occurred"
]);
function createUiSlotHost(args) {
  const sessions = /* @__PURE__ */ new Map();
  const abort = new AbortController();
  let closed = false;
  const trimSessions = (keepId) => {
    for (const [id, state] of sessions) {
      if (sessions.size <= 256) break;
      if (id === keepId || state.pending > 0 || state.timer) continue;
      sessions.delete(id);
    }
  };
  const sessionState = (id) => {
    const existing = sessions.get(id);
    if (existing) {
      sessions.delete(id);
      sessions.set(id, existing);
      return existing;
    }
    const state = {
      cache: /* @__PURE__ */ new Map(),
      events: /* @__PURE__ */ new Map(),
      endedTurns: /* @__PURE__ */ new Set(),
      dirty: /* @__PURE__ */ new Set(),
      chain: Promise.resolve(),
      pending: 0
    };
    sessions.set(id, state);
    trimSessions(id);
    return state;
  };
  const emit = (sessionId, type, payload, sessionIncarnation) => {
    if (closed) return;
    args.eventBus.emit({
      id: crypto.randomUUID(),
      type: "event",
      topic: "plugin",
      sessionId,
      sessionIncarnation,
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      payload: { ...payload, _subType: type }
    });
  };
  const enqueue = (sessionId, task) => {
    const state = sessionState(sessionId);
    state.pending++;
    const result = state.chain.then(() => task(state));
    state.chain = result.then(
      () => void 0,
      () => void 0
    );
    return result.finally(() => {
      state.pending--;
      trimSessions();
    });
  };
  const project = async (sessionId, slots, turnId, expectedIncarnation) => {
    const state = sessionState(sessionId);
    if (closed || turnId && state.endedTurns.has(turnId)) return;
    const session = await args.store.getSession(sessionId);
    if (!session) {
      sessions.delete(sessionId);
      return;
    }
    const incarnation = publicSessionIncarnation(session);
    if (expectedIncarnation && expectedIncarnation !== incarnation) return;
    if (state.incarnation !== incarnation) {
      state.cache.clear();
      state.events.clear();
      state.endedTurns.clear();
      state.incarnation = incarnation;
    }
    const world = await createWorldModelView(args.store, sessionId);
    const execution = args.extensionHost.createExecution({
      sessionId,
      locale: session.locale,
      signal: abort.signal,
      readPluginData: (pluginId, namespace) => args.store.listPluginData(sessionId, pluginId, namespace),
      world,
      ...turnId ? { turnId } : {}
    });
    for (const slot of slots) {
      const started = performance.now();
      try {
        const result = await execution.run(uiSlotV1, {
          slot,
          previous: null,
          events: turnId ? state.events.get(turnId) ?? [] : []
        });
        if (closed || sessions.get(sessionId) !== state || turnId && state.endedTurns.has(turnId))
          continue;
        const values = [];
        if (slot === "character.visual@1") {
          const collection = result === null ? { characters: [] } : characterVisualCollectionSchema.parse(result);
          for (const value of collection.characters)
            values.push({ key: value.characterId, value });
          for (const previous of state.cache.values()) {
            if (previous.slot === slot && // The keyless placeholder is a slot-level "cleared" marker,
            // not an inventory key: never re-emit it as a removed key.
            previous.key !== void 0 && !values.some((entry) => entry.key === previous.key))
              values.push({ key: previous.key, value: null });
          }
          if (!values.length) values.push({ value: null });
          else state.cache.delete(cacheKey(slot));
        } else {
          values.push({
            value: result === null ? null : uiSlotValueSchemas[slot].parse(result)
          });
        }
        for (const entry of values) {
          const revision = createHash("sha256").update(JSON.stringify(entry.value)).digest("hex");
          const snapshot = { slot, ...entry, revision };
          if (turnId) {
            emit(
              sessionId,
              "ui.slot.preview",
              { ...snapshot, turnId },
              incarnation
            );
          } else {
            const key = cacheKey(slot, entry.key);
            if (state.cache.get(key)?.revision !== revision) {
              state.cache.set(key, snapshot);
              emit(sessionId, "ui.slot.changed", snapshot, incarnation);
            }
          }
        }
      } catch (err) {
        if (!closed)
          console.warn("[ui-slots] projection failed", {
            sessionId,
            slot,
            error: describeProjectionError(err)
          });
      } finally {
        args.onProjection?.({
          sessionId,
          slot,
          durationMs: performance.now() - started,
          preview: turnId !== void 0
        });
      }
    }
  };
  const schedule = (sessionId, slots) => {
    if (!slots.length || closed) return;
    const state = sessionState(sessionId);
    for (const slot of slots) state.dirty.add(slot);
    if (state.timer) return;
    state.timer = setTimeout(() => {
      state.timer = void 0;
      const dirty = [...state.dirty];
      state.dirty.clear();
      void enqueue(sessionId, () => project(sessionId, dirty)).catch(() => {
      });
    }, args.debounceMs ?? 50);
    state.timer.unref?.();
  };
  const handle = async (event) => {
    if (closed || !event.sessionIncarnation || event.type.startsWith("ui.slot."))
      return;
    if (event.type === "runtime.started" && typeof event.payload.turnId === "string") {
      sessionState(event.sessionId).endedTurns.delete(event.payload.turnId);
      return;
    }
    const relevant = event.type === "plugin-data.changed" || event.type === "domain-event.previewed" || event.type === "plugin.activated" || event.type === "plugin.deactivated" || event.type === "character.upserted" || terminalEvents.has(event.type);
    if (!relevant) return;
    const { sessionId, payload } = event;
    const state = sessionState(sessionId);
    if (state.incarnation !== event.sessionIncarnation) {
      const owner = await args.store.getSession(sessionId);
      if (!owner || publicSessionIncarnation(owner) !== event.sessionIncarnation)
        return;
      state.cache.clear();
      state.events.clear();
      state.endedTurns.clear();
      state.incarnation = event.sessionIncarnation;
    }
    state.pending++;
    try {
      const turnId = typeof payload.turnId === "string" ? payload.turnId : void 0;
      if (terminalEvents.has(event.type) && turnId) {
        state.endedTurns.add(turnId);
        if (state.endedTurns.size > 128)
          state.endedTurns.delete(state.endedTurns.values().next().value);
        state.events.delete(turnId);
        emit(
          sessionId,
          "ui.slot.cleared",
          { turnId },
          event.sessionIncarnation
        );
        schedule(sessionId, uiSlotNameSchema.options);
        return;
      }
      const providers = await args.services.discoverExtensions(
        sessionId,
        uiSlotV1.id
      );
      if (state.incarnation !== event.sessionIncarnation) return;
      const slots = /* @__PURE__ */ new Set();
      for (const provider of providers) {
        const parsed = uiSlotNameSchema.safeParse(provider.slot);
        if (!parsed.success) continue;
        if (event.type === "plugin-data.changed") {
          if (provider.pluginId !== payload.pluginId || !Array.isArray(payload.changes))
            continue;
          if (payload.changes.some(
            (change) => change && typeof change === "object" && provider.watch?.includes(
              String(change.namespace)
            )
          ))
            slots.add(parsed.data);
        } else if (event.type === "domain-event.previewed") {
          if (provider.preview?.includes(String(payload.topic)))
            slots.add(parsed.data);
        } else slots.add(parsed.data);
      }
      if (event.type === "plugin.deactivated") {
        for (const value of state.cache.values()) slots.add(value.slot);
      }
      if (event.type === "domain-event.previewed" && turnId && slots.size && !state.endedTurns.has(turnId)) {
        if (typeof payload.topic !== "string" || !payload.data || typeof payload.data !== "object" || Array.isArray(payload.data))
          return;
        state.events.set(
          turnId,
          [
            ...state.events.get(turnId) ?? [],
            {
              topic: payload.topic,
              data: payload.data,
              turnId,
              ...typeof payload.pluginId === "string" ? { pluginId: payload.pluginId } : {}
            }
          ].slice(-128)
        );
        await enqueue(
          sessionId,
          () => project(sessionId, [...slots], turnId, event.sessionIncarnation)
        );
      } else schedule(sessionId, [...slots]);
    } finally {
      state.pending--;
      trimSessions();
    }
  };
  const unsubscribe = args.eventBus.onEmit((event) => {
    void handle(event).catch(() => {
    });
  });
  return {
    async get(sessionId, query = {}) {
      const names = uiSlotNameSchema.options.filter(
        (slot) => (!query.slot || slot === query.slot) && (!query.prefix || slot.startsWith(query.prefix))
      );
      return enqueue(sessionId, async (state) => {
        const missing = names.filter(
          (slot) => state.dirty.has(slot) || ![...state.cache.values()].some((entry) => entry.slot === slot)
        );
        for (const slot of missing) state.dirty.delete(slot);
        if (missing.length) await project(sessionId, missing);
        if (sessions.get(sessionId) !== state) return [];
        return [...state.cache.values()].filter(
          (entry) => names.includes(entry.slot) && (query.key === void 0 || entry.key === query.key)
        );
      });
    },
    invalidateSession(sessionId) {
      schedule(sessionId, uiSlotNameSchema.options);
    },
    clearSession(sessionId) {
      const state = sessions.get(sessionId);
      if (state?.timer) clearTimeout(state.timer);
      for (const turnId of state?.events.keys() ?? [])
        emit(sessionId, "ui.slot.cleared", { turnId }, state?.incarnation);
      sessions.delete(sessionId);
    },
    async close() {
      closed = true;
      unsubscribe();
      abort.abort(new Error("UI slot host closed"));
      for (const state of sessions.values())
        if (state.timer) clearTimeout(state.timer);
      await Promise.allSettled(
        [...sessions.values()].map((state) => state.chain)
      );
      sessions.clear();
    }
  };
}
export {
  createUiSlotHost
};
