import { canonicalizeLocale, DEFAULT_LOCALE } from "@covel/shared";
const SAFE_WORLD_ID_RE = /^[a-z0-9_-]{1,64}$/i;
const SAFE_SESSION_ID_RE = /^[a-z0-9_-]{1,128}$/i;
const SAFE_WORLD_ID_DESC = "/^[a-z0-9_-]{1,64}$/i";
const SAFE_SESSION_ID_DESC = "/^[a-z0-9_-]{1,128}$/i";
function normalizeLocale(value, fallback = DEFAULT_LOCALE) {
  return (typeof value === "string" ? canonicalizeLocale(value) : void 0) ?? canonicalizeLocale(fallback) ?? DEFAULT_LOCALE;
}
export {
  SAFE_SESSION_ID_DESC,
  SAFE_SESSION_ID_RE,
  SAFE_WORLD_ID_DESC,
  SAFE_WORLD_ID_RE,
  normalizeLocale
};
