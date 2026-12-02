import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readEnvString, readRuntimeEnv } from "@covel/shared";
const MEDIA_TOKEN_TTL_MS = 5 * 60 * 1e3;
let cachedDevSecret;
let warnedAboutDevSecret = false;
function getMediaTokenSecret() {
  const fromEnv = readEnvString("COVEL_MEDIA_TOKEN_SECRET");
  if (fromEnv && fromEnv.trim().length > 0) {
    return fromEnv;
  }
  const isProd = readRuntimeEnv().nodeEnv === "production";
  if (isProd) {
    throw new Error(
      "COVEL_MEDIA_TOKEN_SECRET must be configured in production \u2014 refusing to issue media access tokens with an ephemeral secret."
    );
  }
  if (!cachedDevSecret) {
    cachedDevSecret = randomBytes(32).toString("base64url");
  }
  if (!warnedAboutDevSecret) {
    warnedAboutDevSecret = true;
    console.warn(
      "[media-token] COVEL_MEDIA_TOKEN_SECRET not set \u2014 generated a per-process random secret. All issued tokens become invalid when this process restarts. Production MUST set COVEL_MEDIA_TOKEN_SECRET explicitly."
    );
  }
  return cachedDevSecret;
}
function _resetMediaTokenSecretForTests() {
  cachedDevSecret = void 0;
  warnedAboutDevSecret = false;
}
function toBase64Url(buf) {
  return buf.toString("base64url");
}
function fromBase64Url(input) {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  try {
    return Buffer.from(input, "base64url");
  } catch {
    return null;
  }
}
function hmacSign(secret, body) {
  return createHmac("sha256", secret).update(body).digest();
}
function signMediaToken(input, secret) {
  if (!secret) {
    throw new Error("signMediaToken: secret is required");
  }
  const payload = {
    id: input.id,
    sessionId: input.sessionId,
    exp: input.exp
  };
  const body = toBase64Url(Buffer.from(JSON.stringify(payload), "utf8"));
  const sig = toBase64Url(hmacSign(secret, body));
  return `${body}.${sig}`;
}
function signMediaTokenForSession(id, sessionId, ttlMs = MEDIA_TOKEN_TTL_MS, now = Date.now()) {
  return signMediaToken(
    { id, sessionId, exp: now + ttlMs },
    getMediaTokenSecret()
  );
}
function verifyMediaToken(token, expectedId, secret, now = Date.now()) {
  if (typeof token !== "string" || token.length === 0) {
    return { ok: false, reason: "malformed" };
  }
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1) {
    return { ok: false, reason: "malformed" };
  }
  const bodyEnc = token.slice(0, dot);
  const sigEnc = token.slice(dot + 1);
  const bodyBuf = fromBase64Url(bodyEnc);
  const sigBuf = fromBase64Url(sigEnc);
  if (!bodyBuf || !sigBuf) {
    return { ok: false, reason: "malformed" };
  }
  const expectedSig = hmacSign(secret, bodyEnc);
  if (sigBuf.length !== expectedSig.length || !timingSafeEqual(sigBuf, expectedSig)) {
    return { ok: false, reason: "bad_signature" };
  }
  let payload;
  try {
    const decoded = JSON.parse(bodyBuf.toString("utf8"));
    if (!decoded || typeof decoded !== "object" || typeof decoded.id !== "string" || typeof decoded.sessionId !== "string" || typeof decoded.exp !== "number" || !Number.isFinite(decoded.exp)) {
      return { ok: false, reason: "malformed" };
    }
    payload = decoded;
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (payload.id !== expectedId) {
    return { ok: false, reason: "id_mismatch" };
  }
  if (payload.exp <= now) {
    return { ok: false, reason: "expired" };
  }
  return {
    ok: true,
    id: payload.id,
    sessionId: payload.sessionId,
    exp: payload.exp
  };
}
export {
  MEDIA_TOKEN_TTL_MS,
  _resetMediaTokenSecretForTests,
  getMediaTokenSecret,
  signMediaToken,
  signMediaTokenForSession,
  verifyMediaToken
};
