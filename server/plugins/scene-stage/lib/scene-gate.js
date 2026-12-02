/**
 * 场景闸门（P0/S3）。
 *
 * `scene.set` 是叙事模型唯一能切换场景的通道。整改前 `resolver` 只做
 * "同场景去重"，于是模型写哪儿就是哪儿——地图上任意探索、文本里手打地名，
 * 都能直接跳到对应节点的剧情。
 *
 * 这里只负责**判定**：把模型写出的地点文本匹配到已知场景，再对照本回合
 * `investigation-intent@1` 契约里的 `sceneGate`。
 *
 * 规则（`sceneGate` 存在时，即本作）：
 *  - 匹配到已知场景且已解锁 → 放行，并带出该场景的常驻 NPC 名单
 *  - 匹配到已知场景但未解锁 → 拒绝（`locked`）
 *  - 匹配不到任何已知场景 → 拒绝（`unknown`）
 *
 * 第三条是必要的：否则模型可以用「沿江仓房区」这类自造地名绕开地点门槛，
 * 把玩家挪到地图上没有的地方（舞台没有对应场景图，地图也读不出位置）。
 * 世界数据里只有固定几个场景，叙事应该用它们的名字。
 *
 * 没有闸门数据（其他世界、上游跳过）时一律放行，保证向后兼容。
 *
 * 注意：`scene-stage` 是框架插件，读不到别的插件的 plugin-data（数据按插件
 * 隔离），所以解锁信息只能通过契约传入，不能在这里直接查任务状态。
 */

const STRIP = /[\s·・,，。、:：;；!！?？"'“”‘’()（）【】\[\]]/gu;

/** @param {unknown} text */
export function normalizeSceneText(text) {
  return String(text ?? "")
    .normalize("NFKC")
    .replace(STRIP, "")
    .toLowerCase();
}

/**
 * 找出文本里最长匹配的已知场景条目；匹配不到返回 null。
 *
 * @param {unknown} gate `caseTurn.sceneGate`
 * @param {unknown} location 模型写出的地点文本
 * @returns {{ id: string, names: string[], npcs: string[] } | null}
 */
export function findGatedSceneEntry(gate, location) {
  if (!gate || !Array.isArray(gate.known)) return null;
  const wanted = normalizeSceneText(location);
  if (!wanted) return null;
  let best = null;
  let bestLength = 0;
  for (const entry of gate.known) {
    if (!entry || typeof entry !== "object") continue;
    const names = Array.isArray(entry.names) ? entry.names : [];
    for (const name of names) {
      const normalized = normalizeSceneText(name);
      if (normalized.length > bestLength && wanted.includes(normalized)) {
        best = {
          id: typeof entry.id === "string" ? entry.id : "",
          names: names.filter((item) => typeof item === "string"),
          npcs: Array.isArray(entry.npcs)
            ? entry.npcs.filter((item) => typeof item === "string")
            : [],
        };
        bestLength = normalized.length;
      }
    }
  }
  return best;
}

/**
 * 兼容旧调用：只取场景 id。
 *
 * @param {unknown} gate
 * @param {unknown} location
 * @returns {string | null}
 */
export function findGatedSceneId(gate, location) {
  return findGatedSceneEntry(gate, location)?.id ?? null;
}

/**
 * 本回合是否允许把这个地点写成当前场景，以及该场景的常驻 NPC。
 *
 * @param {unknown} gate `caseTurn.sceneGate`
 * @param {unknown} location
 * @returns {{ allowed: boolean, sceneId: string | null, npcs: string[], reason?: "locked" | "unknown" }}
 */
export function evaluateSceneGate(gate, location) {
  if (!gate || !Array.isArray(gate.known))
    return { allowed: true, sceneId: null, npcs: [] };
  const entry = findGatedSceneEntry(gate, location);
  if (!entry || !entry.id)
    return { allowed: false, sceneId: null, npcs: [], reason: "unknown" };
  const allowed = Array.isArray(gate.allowed) ? gate.allowed : [];
  return allowed.includes(entry.id)
    ? { allowed: true, sceneId: entry.id, npcs: entry.npcs }
    : { allowed: false, sceneId: entry.id, npcs: entry.npcs, reason: "locked" };
}
