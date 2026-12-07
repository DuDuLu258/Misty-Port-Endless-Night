import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { z } from "zod";
import { WUGANG_GUIDANCE_SERVER_SETTING } from "@covel/shared";
import type { DataStore, SessionRecord } from "@covel/store";
import { productWorldId } from "./product-world.js";
import { resolveContainedPath } from "./world-data/safe-path.js";
import { resolveWorldRoot } from "./world-data/session-import/utils.js";
import { matchPlaceScene, normalizePlaceRecords } from "../plugins/core-quest/lib/wugang-places.js";

const mainQuestId = "missing-clerk";
const questPlugin = "core-quest";
const questNamespace = "quests";
// Bump when changing the authored objectives for existing saves.
const guidanceVersion = 3;
const progressPlugins = ["world-ir", questPlugin];
const STALLED_TURNS_DEFAULT = 3;

const objectiveSchema = z
  .object({
    id: z.string(),
    text: z.string(),
    done: z.boolean().optional(),
    completedTurn: z.number().int().nonnegative().optional(),
    hintAfter: z.array(z.string()).optional(),
    hint: z
      .array(z.object({ text: z.string().trim().min(1), scene: z.string().optional() }))
      .min(1)
      .max(4)
      .optional(),
  })
  .passthrough();

const questSchema = z
  .object({
    id: z.literal(mainQuestId),
    name: z.string(),
    description: z.string(),
    status: z.string().optional(),
    guidanceVersion: z.number().int().positive().optional(),
    updatedTurn: z.number().int().optional(),
    objectives: z.array(objectiveSchema),
  })
  .passthrough();

type CaseQuest = z.infer<typeof questSchema>;

const stageSchema = z.object({
  enteredTurn: z.number().int().nonnegative().optional(),
  placeId: z.string().optional(),
  name: z.string().optional(),
  turnId: z.string().optional(),
  updatedAt: z.iso.datetime().optional(),
});
const guidanceClockSchema = z.object({
  lastSettledTurn: z.number().int().nonnegative().optional(),
  guidanceClockVersion: z.number().int().nonnegative().optional(),
  lastStoryProgressTurn: z.number().int().nonnegative().optional(),
  lastHintUsedTurn: z.number().int().nonnegative().optional(),
});

function isWugangSession(session: SessionRecord): boolean {
  return (
    productWorldId() === "wugang-changye" &&
    session.worldId === "wugang-changye"
  );
}

/** Evaluate only settled progress. A late or failed model response cannot advance the clock. */
export function wugangChoices(
  quest: CaseQuest | undefined,
  turn: number,
  sceneEnteredTurn = 0,
  turnLimit = STALLED_TURNS_DEFAULT,
  placeId = "",
) {
  if (!quest || (quest.status && quest.status !== "active")) return [];
  const completed = new Map<string, number>();
  let stalledSince = sceneEnteredTurn;
  for (const objective of quest.objectives) {
    if (!objective.done) continue;
    const completedOn = Math.max(
      0,
      objective.completedTurn ?? quest.updatedTurn ?? 0,
    );
    completed.set(objective.id, completedOn);
    if (objective.hint) stalledSince = Math.max(stalledSince, completedOn);
  }
  return quest.objectives.flatMap((objective) => {
    if (objective.done || !objective.hint) return [];
    let availableSince = stalledSince;
    for (const prerequisite of objective.hintAfter ?? []) {
      const completedOn = completed.get(prerequisite);
      if (completedOn === undefined) return [];
      availableSince = Math.max(availableSince, completedOn);
    }
    if (turn - availableSince < turnLimit) return [];
    return objective.hint.filter(({ scene }) => !scene || !placeId || scene === placeId).map(({ text }, index) => ({
      id: `wugang:${objective.id}:${index}`,
      text,
    }));
  });
}

/** Use only the current settled turn's generated actions, never an old menu. */
export function currentGuideChoices(
  data: Record<string, unknown>,
  latestTurnId: string | undefined,
) {
  if (!latestTurnId || data.__turnId !== latestTurnId) return [];
  const seen = new Set<string>();
  const choices: { id: string; text: string }[] = [];
  for (let n = 1; n <= 6; n++) {
    const value = data[`prompt${n}Text`];
    if (typeof value !== "string") continue;
    const text = value.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    choices.push({ id: `wugang:scene:${latestTurnId}:${n}`, text });
  }
  return choices;
}

export async function readWugangChoices(
  store: DataStore,
  session: SessionRecord,
) {
  if (
    !isWugangSession(session) ||
    session.status !== "active" ||
    session.phase !== "playing"
  )
    return [];
  const [questRow, stageRow, settings, pacingRow, placeRows] = await Promise.all([
    store.getPluginData(session.id, questPlugin, questNamespace, mainQuestId),
    store.getPluginData(session.id, "scene-stage", "stage", "current"),
    store.listServerSettings(),
    store.getPluginData(session.id, questPlugin, "pacing", "state"),
    store.listPluginData(session.id, "core-quest", "places").catch(() => []),
  ]);
  const storedLimit = settings.find(
    ({ key }) => key === WUGANG_GUIDANCE_SERVER_SETTING.key,
  )?.value;
  const turnLimit =
    WUGANG_GUIDANCE_SERVER_SETTING.schema.safeParse(storedLimit).data ??
    STALLED_TURNS_DEFAULT;
  if (session.completedPlayerTurns < turnLimit) return [];
  const quest = questSchema.safeParse(questRow?.value).data;
  const stage = stageSchema.safeParse(stageRow?.value).data;
  const clock = guidanceClockSchema.safeParse(pacingRow?.value).data;
  let enteredTurn = stage?.enteredTurn ?? 0;
  if (stage?.enteredTurn === undefined && stage?.updatedAt && quest) {
    // Old stage snapshots only have a timestamp, written before the player
    // turn settles. Include the scene-setting action in the estimated floor.
    const [ledger, playerResults] = await Promise.all([
      store.listLogicalTurnCompletions(session.id),
      stage.turnId
        ? store.queryTurnResults(session.id, {
            turnId: stage.turnId,
            origins: ["player"],
            commitStatus: "committed",
            limit: 1,
          })
        : [],
    ]);
    const stageUpdatedAt = stage.updatedAt;
    const earlierTurns = ledger.filter(
      ({ completedAt }) => completedAt < stageUpdatedAt,
    ).length;
    enteredTurn = Math.min(
      session.completedPlayerTurns,
      earlierTurns + (playerResults.length > 0 ? 1 : 0),
    );
  }
  const places = normalizePlaceRecords(placeRows) ?? undefined;
  const placeId = stage?.placeId || (stage?.name ? matchPlaceScene(stage.name, places)?.id : "") || "";
  const cooldownFloor = Math.max((clock?.lastSettledTurn ?? 0) > 0 ? 0 : enteredTurn,
    clock?.guidanceClockVersion === 2 ? clock.lastStoryProgressTurn ?? 0 : 0,
    clock?.lastHintUsedTurn ?? 0);
  const eligible = wugangChoices(
    quest,
    session.completedPlayerTurns,
    cooldownFloor,
    turnLimit,
    placeId,
  );
  if (!eligible.length && !wugangChoices(quest, session.completedPlayerTurns, cooldownFloor, turnLimit).length) return [];
  // Authored quest hints determine WHEN help is available. The guide already
  // generates actions from this turn's narrative; use those for WHAT to show.
  const [guideRows, latestResults] = await Promise.all([
    store.listPluginData(session.id, "guide", "message"),
    store.queryTurnResults(session.id, {
      origins: ["player", "continuation"],
      commitStatus: "committed",
      newestFirst: true,
      limit: 1,
    }),
  ]);
  return currentGuideChoices(
    Object.fromEntries(guideRows.map(({ key, value }) => [key, value])),
    latestResults[0]?.turnId,
  );
}

/**
 * Earlier player builds omitted the world plugin plan on creation. Extend the
 * active list in place and seed only missing quest objectives, keeping the
 * narrator, the save and any existing recorded progress intact.
 */
export async function prepareWugangGuidance(
  store: DataStore,
  session: SessionRecord,
  worldsDirs: readonly string[],
): Promise<SessionRecord> {
  if (!isWugangSession(session)) return session;
  const [row, pacingRow, settings] = await Promise.all([
    store.getPluginData(session.id, questPlugin, questNamespace, mainQuestId),
    store.getPluginData(session.id, questPlugin, "pacing", "config"),
    store.listServerSettings(),
  ]);
  const storedLimit = settings.find(({ key }) => key === WUGANG_GUIDANCE_SERVER_SETTING.key)?.value;
  const turnLimit = WUGANG_GUIDANCE_SERVER_SETTING.schema.safeParse(storedLimit).data ?? STALLED_TURNS_DEFAULT;
  const needsPacingConfig = (pacingRow?.value as { turnLimit?: number } | undefined)?.turnLimit !== turnLimit;
  const oldQuest = questSchema.safeParse(row?.value).data;
  const needsObjectives = oldQuest?.guidanceVersion !== guidanceVersion;
  const missingPlugins = progressPlugins.filter(
    (id) => !session.activePlugins.includes(id),
  );
  if (!needsObjectives && !missingPlugins.length && !needsPacingConfig) return session;

  const worldRoot = needsObjectives
    ? await resolveWorldRoot("wugang-changye", worldsDirs)
    : null;
  const questPath = worldRoot
    ? await resolveContainedPath(worldRoot, "data/quests.yaml", {
        rejectSymlinks: true,
      })
    : null;
  const seed = questPath
    ? z
        .array(z.unknown())
        .parse(parse(await readFile(questPath, "utf-8")))
        .map((entry) => questSchema.safeParse(entry).data)
        .find((entry) => entry?.guidanceVersion === guidanceVersion)
    : undefined;
  if (needsObjectives && !seed) return session;

  const activePlugins = [...session.activePlugins, ...missingPlugins];
  await store.withTransaction(async (tx) => {
    if (needsPacingConfig) {
      const now = new Date().toISOString();
      await tx.setPluginData({
        id: pacingRow?.id ?? randomUUID(), sessionId: session.id,
        pluginId: questPlugin, namespace: "pacing", key: "config",
        value: { turnLimit }, createdAt: pacingRow?.createdAt ?? now, updatedAt: now,
      });
    }
    if (seed) {
      const byId = new Map(
        oldQuest?.objectives.map((objective) => [objective.id, objective]),
      );
      const now = new Date().toISOString();
      await tx.setPluginData({
        id: row?.id ?? randomUUID(),
        sessionId: session.id,
        pluginId: questPlugin,
        namespace: questNamespace,
        key: mainQuestId,
        value: {
          ...seed,
          ...oldQuest,
          guidanceVersion,
          objectives: [
            ...seed.objectives.map((objective) => {
              const previous = byId.get(objective.id);
              return previous
                ? {
                    ...objective,
                    done: previous.done,
                    completedTurn: previous.completedTurn,
                  }
                : objective;
            }),
            ...(oldQuest?.objectives ?? []).filter(
              ({ id }) =>
                !seed.objectives.some((objective) => objective.id === id),
            ),
          ],
        },
        createdAt: row?.createdAt ?? now,
        updatedAt: now,
      });
    }
    if (missingPlugins.length)
      await tx.updateSession(session.id, { activePlugins });
  });
  return { ...session, activePlugins };
}
