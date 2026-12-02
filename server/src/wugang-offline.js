import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { wugangScope } from "./wugang-memory.js";
const PLUGIN_ID = "wugang-offline";
const AWAY_FOR_MS = 24 * 60 * 60 * 1e3;
const EVENT_ID = "shen-man-warehouse-inspection";
const SUMMARY = "\u6C88\u66FC\u8D81\u4F60\u79BB\u5F00\u65F6\u53BB\u897F\u57E0\u4E09\u53F7\u4ED3\u67E5\u8BBF\uFF0C\u7559\u610F\u5230\u4FA7\u95E8\u521A\u6DFB\u4E86\u4E00\u9053\u8721\u5370\u3002";
const CLUE = "\u4E09\u53F7\u4ED3\u4FA7\u95E8\u7684\u65B0\u8721\u5370\u503C\u5F97\u67E5\u8BC1\uFF0C\u6682\u4E14\u65E0\u6CD5\u65AD\u5B9A\u5B83\u548C\u88C5\u8239\u6709\u4F55\u5173\u7CFB\u3002";
function withOfflineDb(covelHome, operation) {
  const dataDir = join(covelHome, "data");
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, "wugang-offline.sqlite"));
  try {
    db.exec(`
      PRAGMA busy_timeout = 2000;
      CREATE TABLE IF NOT EXISTS player_activity (
        profile_id TEXT NOT NULL,
        world_id TEXT NOT NULL,
        last_seen_ms INTEGER NOT NULL,
        PRIMARY KEY (profile_id, world_id)
      );
      CREATE TABLE IF NOT EXISTS offline_events (
        profile_id TEXT NOT NULL,
        world_id TEXT NOT NULL,
        window_start_ms INTEGER NOT NULL,
        occurred_ms INTEGER NOT NULL,
        summary TEXT NOT NULL,
        clue TEXT NOT NULL,
        PRIMARY KEY (profile_id, world_id, window_start_ms)
      );
    `);
    return operation(db);
  } finally {
    db.close();
  }
}
function latestRecap(db, scope) {
  const row = db.prepare(
    `
    SELECT window_start_ms AS windowStartMs, occurred_ms AS occurredMs, summary, clue
    FROM offline_events
    WHERE profile_id = ? AND world_id = ?
    ORDER BY window_start_ms DESC
    LIMIT 1
  `
  ).get(scope.playerId, scope.worldId);
  if (!row) return null;
  return {
    id: EVENT_ID,
    characterId: "npc-shen-man",
    characterName: "\u6C88\u66FC",
    windowStart: new Date(row.windowStartMs).toISOString(),
    occurredAt: new Date(row.occurredMs).toISOString(),
    summary: row.summary,
    clue: row.clue
  };
}
function readWugangOfflineRecap(covelHome, scope) {
  return withOfflineDb(covelHome, (db) => latestRecap(db, scope));
}
function settleWugangOffline(covelHome, scope, clock = Date.now) {
  const now = clock();
  return withOfflineDb(covelHome, (db) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        `
        INSERT INTO offline_events
          (profile_id, world_id, window_start_ms, occurred_ms, summary, clue)
        SELECT profile_id, world_id, last_seen_ms, last_seen_ms + ?, ?, ?
        FROM player_activity AS activity
        WHERE profile_id = ? AND world_id = ? AND last_seen_ms <= ?
          AND NOT EXISTS (
            SELECT 1 FROM offline_events AS done
            WHERE done.profile_id = activity.profile_id AND done.world_id = activity.world_id
          )
        ON CONFLICT (profile_id, world_id, window_start_ms) DO NOTHING
      `
      ).run(
        AWAY_FOR_MS,
        SUMMARY,
        CLUE,
        scope.playerId,
        scope.worldId,
        now - AWAY_FOR_MS
      );
      db.prepare(
        `
        INSERT INTO player_activity (profile_id, world_id, last_seen_ms)
        VALUES (?, ?, ?)
        ON CONFLICT (profile_id, world_id) DO UPDATE SET
          last_seen_ms = MAX(player_activity.last_seen_ms, excluded.last_seen_ms)
      `
      ).run(scope.playerId, scope.worldId, now);
      const recap = latestRecap(db, scope);
      db.exec("COMMIT");
      return recap;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}
async function projectWugangOffline(store, session, covelHome, clock = Date.now) {
  const scope = wugangScope(session);
  if (!scope || !covelHome || !session.activePlugins?.includes(PLUGIN_ID)) {
    return null;
  }
  const nowMs = clock();
  const recap = settleWugangOffline(covelHome, scope, () => nowMs);
  const existing = await store.getPluginData(
    session.id,
    PLUGIN_ID,
    "events",
    "latest"
  );
  if (!existing && !recap || existing && JSON.stringify(existing.value) === JSON.stringify(recap)) {
    return recap;
  }
  const now = new Date(nowMs).toISOString();
  await store.setPluginData({
    id: existing?.id ?? randomUUID(),
    sessionId: session.id,
    pluginId: PLUGIN_ID,
    namespace: "events",
    key: "latest",
    value: recap,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now
  });
  return recap;
}
export {
  projectWugangOffline,
  readWugangOfflineRecap,
  settleWugangOffline
};
