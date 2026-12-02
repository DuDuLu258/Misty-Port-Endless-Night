import { randomUUID } from "node:crypto";
import { getCookie, setCookie } from "hono/cookie";
const PLAYER_COOKIE = "covel_wugang_player";
const PLAYER_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const PRODUCT_PLAYER_KEY = "wugangPlayerId";
function productWorldId() {
  return process.env.COVEL_PRODUCT_WORLD?.trim() || void 0;
}
function isProductWorldVisible(worldId) {
  const product = productWorldId();
  return product === void 0 || worldId === product;
}
function productPlayerId(c) {
  const value = getCookie(c, PLAYER_COOKIE);
  return value && PLAYER_ID.test(value) ? value : void 0;
}
function newProductPlayer(c) {
  return productWorldId() ? productPlayerId(c) ?? randomUUID() : void 0;
}
function persistProductPlayer(c, playerId) {
  setCookie(c, PLAYER_COOKIE, playerId, {
    httpOnly: true,
    maxAge: 365 * 24 * 60 * 60,
    path: "/api",
    sameSite: "Strict",
    secure: new URL(c.req.url).protocol === "https:"
  });
}
function isProductSessionVisible(c, session) {
  if (!productWorldId()) return true;
  const playerId = productPlayerId(c);
  return isProductWorldVisible(session.worldId) && playerId !== void 0 && session.metadata?.[PRODUCT_PLAYER_KEY] === playerId;
}
export {
  PRODUCT_PLAYER_KEY,
  isProductSessionVisible,
  isProductWorldVisible,
  newProductPlayer,
  persistProductPlayer,
  productPlayerId,
  productWorldId
};
