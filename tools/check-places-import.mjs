/** 验证 places@1 世界数据在建存档时被导入到 core-quest/places。 */
const BASE = process.env.WG_BASE ?? "http://127.0.0.1:17836";
const PLUGINS = [
  "pregame", "world-init", "char-creator", "chat-mode-narrator", "scene-stage",
  "guide", "character-blueprint", "living-world-rules", "branch-reply", "world-ir",
  "core-quest", "inventory", "wugang-memory", "wugang-offline",
];
let cookie = "";
const headers = (extra = {}) => ({
  "content-type": "application/json",
  ...(cookie ? { cookie } : {}),
  ...extra,
});
async function http(path, init = {}) {
  const response = await fetch(BASE + path, { ...init, headers: headers(init.headers) });
  const text = await response.text();
  for (const raw of response.headers.getSetCookie?.() ?? []) {
    const pair = raw.split(";")[0];
    if (pair.startsWith("covel_wugang_player=")) cookie = pair;
  }
  return { status: response.status, text };
}
let sessionId = "";
try {
  const created = await http("/api/sessions", {
    method: "POST",
    body: JSON.stringify({ worldId: "wugang-changye", locale: "zh-CN", plugins: PLUGINS }),
  });
  const body = JSON.parse(created.text);
  sessionId = body.id;
  console.log("session:", sessionId);
  console.log("worldDataNotices:", JSON.stringify(body.worldDataNotices ?? null));
  const places = await http(
    `/api/sessions/${sessionId}/plugin-data/core-quest/places`,
  );
  console.log("places status:", places.status);
  if (places.status === 200) {
    const items = JSON.parse(places.text).items ?? [];
    console.log("imported places:", items.length);
    for (const item of items) {
      console.log(`  ${item.key} → ${item.value?.name} unlockAfter=${JSON.stringify(item.value?.unlockAfter)} npcs=${JSON.stringify(item.value?.npcs)}`);
    }
  } else {
    console.log(places.text.slice(0, 300));
  }
} catch (error) {
  console.error("失败:", error.message);
} finally {
  if (sessionId) {
    const removed = await http(`/api/sessions/${sessionId}`, { method: "DELETE" });
    console.log("cleanup:", removed.status);
  }
}
