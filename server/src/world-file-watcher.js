import { publicSessionIncarnation } from "./routes/api/session/session-guard.js";
import { isWorldDeleting, worldOperationLockId } from "./world-lifecycle.js";
import { resolveContainedPath } from "./world-data/safe-path.js";
import { watch } from "node:fs";
import { WORLD_LOCALIZED_TEXT_KEY } from "@covel/shared";
import { realpath } from "node:fs/promises";
import path from "node:path";
import {
  loadSingleWorld,
  preserveWorldProvenance
} from "./world-seed-loader.js";
import {
  readWorldManifest,
  resolveWorldRoot
} from "./world-data/session-import/utils.js";
const IGNORED_EXTENSIONS = /* @__PURE__ */ new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".mp3",
  ".wav",
  ".ogg",
  ".mp4",
  ".swp",
  ".tmp"
]);
function isWorldSourceFile(filename) {
  const segments = filename.split(path.sep);
  if (segments.some((segment) => segment.startsWith(".") || !segment))
    return false;
  if (filename.endsWith("~")) return false;
  return !IGNORED_EXTENSIONS.has(path.extname(filename).toLowerCase());
}
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
function describeWorldChange(before, after) {
  const oldMeta = before.metadata ?? {};
  const newMeta = after.metadata ?? {};
  const text = (meta) => meta[WORLD_LOCALIZED_TEXT_KEY] ?? {};
  const { lore: oldLore, ...oldText } = text(oldMeta);
  const { lore: newLore, ...newText } = text(newMeta);
  const areas = [];
  if (!same(before.lore, after.lore) || !same(oldLore, newLore))
    areas.push("lore");
  if (!same(
    [before.name, before.description, before.tags, before.locale, oldText],
    [after.name, after.description, after.tags, after.locale, newText]
  ))
    areas.push("name and summary");
  const oldDims = oldMeta.dimensions ?? {};
  const newDims = newMeta.dimensions ?? {};
  const dimensionKeys = [
    .../* @__PURE__ */ new Set([...Object.keys(oldDims), ...Object.keys(newDims)])
  ].filter((key) => !same(oldDims[key], newDims[key]));
  if (dimensionKeys.length > 0) areas.push("dimensions");
  if (!same(
    [oldMeta.pluginPolicy, oldMeta.pluginSettings],
    [newMeta.pluginPolicy, newMeta.pluginSettings]
  ))
    areas.push("plugin policy and settings");
  const handled = /* @__PURE__ */ new Set([
    // Package bookkeeping changes with every edited file, not with settings.
    "packageDigest",
    "dimensions",
    "pluginPolicy",
    "pluginSettings",
    WORLD_LOCALIZED_TEXT_KEY
  ]);
  const otherKeys = /* @__PURE__ */ new Set([...Object.keys(oldMeta), ...Object.keys(newMeta)]);
  for (const key of otherKeys)
    if (!handled.has(key) && !same(oldMeta[key], newMeta[key])) {
      areas.push("world data and settings");
      break;
    }
  return { areas, dimensionKeys };
}
function createWorldFileWatcher(worldsDir, store, eventBus, sessionLock, worldsDirs = [worldsDir]) {
  let watcher = null;
  const debounceTimers = /* @__PURE__ */ new Map();
  const reloads = /* @__PURE__ */ new Map();
  const DEBOUNCE_MS = 500;
  function scheduleReload(directoryName) {
    if (!watcher) return;
    const existing = debounceTimers.get(directoryName);
    if (existing) clearTimeout(existing);
    debounceTimers.set(
      directoryName,
      setTimeout(() => {
        debounceTimers.delete(directoryName);
        const previous = reloads.get(directoryName) ?? Promise.resolve();
        const reload = previous.then(() => reloadWorld(directoryName));
        reloads.set(directoryName, reload);
        void reload.then(() => {
          if (reloads.get(directoryName) === reload)
            reloads.delete(directoryName);
        });
      }, DEBOUNCE_MS)
    );
  }
  async function reloadWorld(directoryName) {
    const worldDir = path.join(worldsDir, directoryName);
    try {
      if (!await resolveContainedPath(worldDir, "world.yaml")) return;
      const { id: worldId } = await readWorldManifest(worldDir);
      if (!worldId) return;
      const outcome = await sessionLock.withLock(
        worldOperationLockId(worldId),
        async () => {
          const newRecord = await loadSingleWorld(worldDir);
          if (!newRecord || newRecord.id !== worldId) {
            console.warn(
              `[world-watcher] ${worldId}: ${directoryName} could not be read as a world (see the message above); the version loaded before stays in use`
            );
            return;
          }
          const activeRoot = await resolveWorldRoot(worldId, worldsDirs);
          if (activeRoot !== await realpath(worldDir)) return;
          const existing = await store.getWorld(worldId);
          if (!existing || isWorldDeleting(existing)) return;
          const next = preserveWorldProvenance(newRecord, existing);
          if (next === existing) {
            console.log(
              `[world-watcher] ${worldId}: files changed, but the world was edited in the app; the edited copy stays`
            );
            return;
          }
          const change = describeWorldChange(existing, next);
          if (change.areas.length === 0) return;
          await store.upsertWorld({
            ...next,
            updatedAt: (/* @__PURE__ */ new Date()).toISOString()
          });
          return change;
        }
      );
      if (!outcome) return;
      console.log(
        `[world-watcher] ${worldId}: reloaded ${outcome.areas.join(", ")}. New sessions use it; a running session reads the lore on its next turn unless it has its own lore override, and what it already imported (characters, lorebook entries, dimension values) stays as it is.`
      );
      if (outcome.dimensionKeys.length > 0)
        await notifySessions(worldId, outcome.dimensionKeys);
    } catch (err) {
      console.warn(
        `[world-watcher] Failed to reload world directory ${directoryName}:`,
        err
      );
    }
  }
  async function notifySessions(worldId, changedKeys) {
    try {
      const sessions = await store.listSessions();
      const affected = sessions.filter((s) => s.worldId === worldId);
      const now = (/* @__PURE__ */ new Date()).toISOString();
      for (const session of affected) {
        eventBus.emit({
          id: crypto.randomUUID(),
          type: "event",
          topic: "system",
          payload: {
            _subTopic: "system",
            _subType: "world.dimensions.changed",
            worldId,
            changedKeys
          },
          sessionId: session.id,
          sessionIncarnation: publicSessionIncarnation(session),
          timestamp: now
        });
      }
      if (affected.length > 0) {
        console.log(
          `[world-watcher] Notified ${affected.length} session(s) for world ${worldId}`
        );
      }
    } catch (err) {
      console.warn(
        `[world-watcher] Failed to notify sessions for ${worldId}:`,
        err
      );
    }
  }
  return {
    start() {
      if (watcher) return;
      try {
        watcher = watch(
          worldsDir,
          { recursive: true },
          (_eventType, filename) => {
            if (!filename) return;
            const directoryName = filename.split(path.sep)[0];
            if (!directoryName || directoryName.startsWith(".")) return;
            if (!isWorldSourceFile(filename)) return;
            scheduleReload(directoryName);
          }
        );
        console.log(`[world-watcher] Watching ${worldsDir} for changes`);
      } catch (err) {
        if (err.code === "ENOENT") {
          console.warn(
            `[world-watcher] Not watching ${worldsDir}: directory does not exist`
          );
        } else {
          console.warn(`[world-watcher] Failed to start file watcher:`, err);
        }
      }
    },
    async stop() {
      if (watcher) {
        watcher.close();
        watcher = null;
      }
      for (const timer of debounceTimers.values()) {
        clearTimeout(timer);
      }
      debounceTimers.clear();
      await Promise.allSettled(reloads.values());
    }
  };
}
export {
  createWorldFileWatcher,
  describeWorldChange,
  isWorldSourceFile
};
