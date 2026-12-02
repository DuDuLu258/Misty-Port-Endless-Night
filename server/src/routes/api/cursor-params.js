import {
  decodePageCursor,
  encodePageCursor
} from "@covel/shared";
const DEFAULT_PAGE_LIMIT = 80;
const MAX_PAGE_LIMIT = 500;
function parseCursorQuery(c, defaultLimit = DEFAULT_PAGE_LIMIT) {
  const rawLimit = Number(c.req.query("limit"));
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), MAX_PAGE_LIMIT) : defaultLimit;
  const encodedCursor = c.req.query("cursor");
  const before = encodedCursor ? decodePageCursor(encodedCursor) : void 0;
  if (encodedCursor && !before) return { ok: false, limit };
  return { ok: true, limit, before: before ?? void 0 };
}
function nextCursorFrom(items, limit) {
  const oldest = items[0];
  return items.length >= limit && oldest ? encodePageCursor({ createdAt: oldest.createdAt, id: oldest.id }) : null;
}
export {
  nextCursorFrom,
  parseCursorQuery
};
