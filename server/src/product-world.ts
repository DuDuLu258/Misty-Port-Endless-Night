import { randomUUID } from "node:crypto";
import type { SessionRecord } from "@covel/store";
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";

const PLAYER_COOKIE = "covel_wugang_player";
const PLAYER_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const PRODUCT_PLAYER_KEY = "wugangPlayerId";

export function productWorldId(): string | undefined {
  return process.env.COVEL_PRODUCT_WORLD?.trim() || undefined;
}

export function isProductWorldVisible(worldId: string | undefined): boolean {
  const product = productWorldId();
  return product === undefined || worldId === product;
}

export function productPlayerId(c: Context): string | undefined {
  const value = getCookie(c, PLAYER_COOKIE);
  return value && PLAYER_ID.test(value) ? value : undefined;
}

export function newProductPlayer(c: Context): string | undefined {
  return productWorldId() ? (productPlayerId(c) ?? randomUUID()) : undefined;
}

export function persistProductPlayer(c: Context, playerId: string): void {
  setCookie(c, PLAYER_COOKIE, playerId, {
    httpOnly: true,
    maxAge: 365 * 24 * 60 * 60,
    path: "/api",
    sameSite: "Strict",
    secure: new URL(c.req.url).protocol === "https:",
  });
}

export function isProductSessionVisible(
  c: Context,
  session: SessionRecord,
): boolean {
  if (!productWorldId()) return true;
  const playerId = productPlayerId(c);
  return (
    isProductWorldVisible(session.worldId) &&
    playerId !== undefined &&
    session.metadata?.[PRODUCT_PLAYER_KEY] === playerId
  );
}
