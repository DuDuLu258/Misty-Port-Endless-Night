import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DataStore, SessionRecord } from "@covel/store";
import { PRODUCT_PLAYER_KEY, productWorldId } from "./product-world.js";

const WORLD_ID = "wugang-changye";
const PLUGIN_ID = "wugang-memory";
const passphrasePattern = /^[\p{L}\p{M}\p{N}]+(?:[ ·-][\p{L}\p{M}\p{N}]+)*$/u;

type CardRow = {
  id: string;
  passphrase: string;
  sourceSessionId: string;
  sourceTurnId: string;
  createdAt: string;
};

export function normalizePassphrase(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const phrase = value.trim().normalize("NFC");
  return [...phrase].length <= 24 && passphrasePattern.test(phrase)
    ? phrase
    : undefined;
}

export function wugangScope(session: SessionRecord) {
  const playerId = session.metadata?.[PRODUCT_PLAYER_KEY];
  if (
    productWorldId() !== WORLD_ID ||
    session.worldId !== WORLD_ID ||
    typeof playerId !== "string"
  )
    return undefined;
  return { playerId, worldId: WORLD_ID };
}

type Scope = NonNullable<ReturnType<typeof wugangScope>>;
const cardColumns =
  "id, passphrase, source_session AS sourceSessionId, source_turn AS sourceTurnId, created_at AS createdAt";

function describeCard(row: CardRow) {
  return {
    ...row,
    characterId: "npc-shen-man",
    characterName: "沈曼",
    kind: "promise",
    promise: "凭口令领取船运簿",
  };
}

function withMemoryDb<T>(
  covelHome: string,
  operation: (db: DatabaseSync) => T,
): T {
  const dataDir = join(covelHome, "data");
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, "wugang-profile.sqlite"));
  try {
    db.exec(`
      PRAGMA busy_timeout = 2000;
      CREATE TABLE IF NOT EXISTS promise_cards (
        id TEXT PRIMARY KEY,
        profile_id TEXT NOT NULL,
        world_id TEXT NOT NULL,
        passphrase TEXT NOT NULL,
        source_session TEXT NOT NULL,
        source_turn TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (profile_id, world_id, source_session, source_turn)
      );
    `);
    return operation(db);
  } finally {
    db.close();
  }
}

export function listWugangCards(covelHome: string, scope: Scope) {
  return withMemoryDb(covelHome, (db) => {
    const rows = db
      .prepare(
        `
      SELECT ${cardColumns} FROM promise_cards
      WHERE profile_id = ? AND world_id = ?
      ORDER BY created_at DESC, rowid DESC LIMIT 6
    `,
      )
      .all(scope.playerId, scope.worldId) as unknown as CardRow[];
    return rows.map(describeCard);
  });
}

export function saveWugangCard(
  covelHome: string,
  scope: Scope,
  sessionId: string,
  turnId: string,
  passphrase: string,
) {
  return withMemoryDb(covelHome, (db) => {
    db.prepare(
      `
      INSERT INTO promise_cards
      (id, profile_id, world_id, passphrase, source_session, source_turn, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (profile_id, world_id, source_session, source_turn) DO NOTHING
    `,
    ).run(
      randomUUID(),
      scope.playerId,
      scope.worldId,
      passphrase,
      sessionId,
      turnId,
      new Date().toISOString(),
    );
    const row = db
      .prepare(
        `
      SELECT ${cardColumns} FROM promise_cards
      WHERE profile_id = ? AND world_id = ? AND source_session = ? AND source_turn = ?
    `,
      )
      .get(
        scope.playerId,
        scope.worldId,
        sessionId,
        turnId,
      ) as unknown as CardRow;
    return describeCard(row);
  });
}

/** Called under the action's session lock, before assembling the story prompt. */
export async function projectWugangMemory(
  store: DataStore,
  session: SessionRecord,
  covelHome: string | undefined,
): Promise<void> {
  const scope = wugangScope(session);
  if (!scope || !covelHome || !session.activePlugins?.includes(PLUGIN_ID))
    return;

  const cards = listWugangCards(covelHome, scope);
  const existing = await store.getPluginData(
    session.id,
    PLUGIN_ID,
    "cards",
    "recent",
  );
  if (
    (!existing && cards.length === 0) ||
    (existing && JSON.stringify(existing.value) === JSON.stringify(cards))
  )
    return;

  const now = new Date().toISOString();
  await store.setPluginData({
    id: existing?.id ?? randomUUID(),
    sessionId: session.id,
    pluginId: PLUGIN_ID,
    namespace: "cards",
    key: "recent",
    value: cards,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  });
}
