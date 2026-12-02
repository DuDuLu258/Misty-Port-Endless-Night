import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DataStore, SessionRecord } from "@covel/store";
import { wugangScope } from "./wugang-memory.js";

const PLUGIN_ID = "wugang-offline";
const AWAY_FOR_MS = 24 * 60 * 60 * 1000;
const EVENT_ID = "shen-man-warehouse-inspection";
const SUMMARY = "沈曼趁你离开时去西埠三号仓查访，留意到侧门刚添了一道蜡印。";
const CLUE = "三号仓侧门的新蜡印值得查证，暂且无法断定它和装船有何关系。";

type Scope = NonNullable<ReturnType<typeof wugangScope>>;
type EventRow = {
  windowStartMs: number;
  occurredMs: number;
  summary: string;
  clue: string;
};

export type WugangOfflineRecap = {
  id: string;
  characterId: string;
  characterName: string;
  windowStart: string;
  occurredAt: string;
  summary: string;
  clue: string;
};

function withOfflineDb<T>(
  covelHome: string,
  operation: (db: DatabaseSync) => T,
): T {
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

function latestRecap(
  db: DatabaseSync,
  scope: Scope,
): WugangOfflineRecap | null {
  const row = db
    .prepare(
      `
    SELECT window_start_ms AS windowStartMs, occurred_ms AS occurredMs, summary, clue
    FROM offline_events
    WHERE profile_id = ? AND world_id = ?
    ORDER BY window_start_ms DESC
    LIMIT 1
  `,
    )
    .get(scope.playerId, scope.worldId) as unknown as EventRow | undefined;
  if (!row) return null;
  return {
    id: EVENT_ID,
    characterId: "npc-shen-man",
    characterName: "沈曼",
    windowStart: new Date(row.windowStartMs).toISOString(),
    occurredAt: new Date(row.occurredMs).toISOString(),
    summary: row.summary,
    clue: row.clue,
  };
}

export function readWugangOfflineRecap(
  covelHome: string,
  scope: Scope,
): WugangOfflineRecap | null {
  return withOfflineDb(covelHome, (db) => latestRecap(db, scope));
}

export function settleWugangOffline(
  covelHome: string,
  scope: Scope,
  clock: () => number = Date.now,
): WugangOfflineRecap | null {
  const now = clock();
  return withOfflineDb(covelHome, (db) => {
    // A profile can play multiple sessions. Serialize across those sessions in
    // SQLite and commit the event and the player's new timestamp together.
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
      `,
      ).run(
        AWAY_FOR_MS,
        SUMMARY,
        CLUE,
        scope.playerId,
        scope.worldId,
        now - AWAY_FOR_MS,
      );
      db.prepare(
        `
        INSERT INTO player_activity (profile_id, world_id, last_seen_ms)
        VALUES (?, ?, ?)
        ON CONFLICT (profile_id, world_id) DO UPDATE SET
          last_seen_ms = MAX(player_activity.last_seen_ms, excluded.last_seen_ms)
      `,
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

/** Runs under the action's session lock before the narrative snapshot. */
export async function projectWugangOffline(
  store: DataStore,
  session: SessionRecord,
  covelHome: string | undefined,
  clock: () => number = Date.now,
): Promise<WugangOfflineRecap | null> {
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
    "latest",
  );
  if (
    (!existing && !recap) ||
    (existing && JSON.stringify(existing.value) === JSON.stringify(recap))
  ) {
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
    updatedAt: now,
  });
  return recap;
}
