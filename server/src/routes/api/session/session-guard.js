import { createHash, randomUUID } from "node:crypto";
import { errorBody } from "../../../api-error.js";
import {
  isProductSessionVisible,
  PRODUCT_PLAYER_KEY
} from "../../../product-world.js";
import {
  hostProfileOf,
  presentedToken,
  safeEqual
} from "../../../host-profile.js";
const SESSION_NOT_FOUND_CODE = "session_not_found";
const SESSION_INCARNATION_CHANGED_CODE = "session_incarnation_changed";
const SESSION_OWNER_TOKEN_HASH_KEY = "ownerTokenHash";
const SESSION_APPROVAL_SCOPE_KEY = "approvalScopeNonce";
const SESSION_APPROVAL_REVISIONS_KEY = "approvalScopeRevisions";
const SESSION_INCARNATION_KEY = "sessionIncarnationNonce";
const SESSION_DELETION_PENDING_KEY = "deletionPendingNonce";
const SESSION_DELETION_STARTED_AT_KEY = "deletionStartedAt";
const SESSION_DELETION_RETRY_KEY = "deletionRetryNonce";
const SESSION_DELETION_END_FIRED_KEY = "deletionEndHookFiredNonce";
const SESSION_LIFECYCLE_PENDING_KEY = "sessionLifecyclePending";
function publicSessionMetadata(metadata) {
  if (!metadata) return void 0;
  const {
    [SESSION_OWNER_TOKEN_HASH_KEY]: _ownerHash,
    [SESSION_APPROVAL_SCOPE_KEY]: _approvalScope,
    [SESSION_APPROVAL_REVISIONS_KEY]: _approvalRevisions,
    [SESSION_INCARNATION_KEY]: _incarnation,
    [SESSION_DELETION_PENDING_KEY]: _deletionPending,
    [SESSION_DELETION_STARTED_AT_KEY]: _deletionStartedAt,
    [SESSION_DELETION_RETRY_KEY]: _deletionRetry,
    [SESSION_DELETION_END_FIRED_KEY]: _deletionEndFired,
    [SESSION_LIFECYCLE_PENDING_KEY]: _lifecyclePending,
    [PRODUCT_PLAYER_KEY]: _productPlayer,
    ...rest
  } = metadata;
  return rest;
}
function hashSessionOwnerToken(token) {
  return createHash("sha256").update(token).digest("hex");
}
function mintSessionOwnerToken() {
  const token = randomUUID();
  return { token, tokenHash: hashSessionOwnerToken(token) };
}
function mintSessionApprovalScope() {
  return randomUUID();
}
function sessionIncarnationIdentity(session) {
  const nonce = session.metadata?.[SESSION_INCARNATION_KEY];
  if (typeof nonce !== "string" || !nonce) {
    throw new Error("Session is missing its persisted incarnation");
  }
  return `incarnation:${nonce}`;
}
function publicSessionIncarnation(session) {
  return publicIncarnationTag(sessionIncarnationIdentity(session));
}
function publicIncarnationTag(identity) {
  return createHash("sha256").update(identity).digest("hex");
}
function sessionApprovalScope(session, pluginId) {
  const nonce = session.metadata?.[SESSION_APPROVAL_SCOPE_KEY];
  if (typeof nonce !== "string" || nonce.length === 0) {
    throw new Error(`Session ${session.id} is missing approval scope metadata`);
  }
  const revisions = session.metadata?.[SESSION_APPROVAL_REVISIONS_KEY];
  const revision = revisions && typeof revisions === "object" && !Array.isArray(revisions) ? revisions[pluginId] : void 0;
  return JSON.stringify([
    `nonce:${nonce}`,
    typeof revision === "string" && revision.length > 0 ? revision : "0"
  ]);
}
function rotateSessionApprovalScope(session, pluginId) {
  const metadata = { ...session.metadata };
  if (!pluginId) {
    metadata[SESSION_APPROVAL_SCOPE_KEY] = mintSessionApprovalScope();
    metadata[SESSION_APPROVAL_REVISIONS_KEY] = void 0;
    return metadata;
  }
  const rawRevisions = metadata[SESSION_APPROVAL_REVISIONS_KEY];
  const revisions = rawRevisions && typeof rawRevisions === "object" && !Array.isArray(rawRevisions) ? {
    ...rawRevisions,
    [pluginId]: randomUUID()
  } : { [pluginId]: randomUUID() };
  metadata[SESSION_APPROVAL_REVISIONS_KEY] = revisions;
  return metadata;
}
function isSessionAccessGuarded(c) {
  return hostProfileOf(c).access["session.access"].kind !== "open";
}
function checkSessionOwner(c, session) {
  const profile = hostProfileOf(c);
  const rule = profile.access["session.access"];
  if (rule.kind === "open") return void 0;
  const provided = presentedToken(c);
  if (provided) {
    if (profile.isOperatorToken(provided)) return void 0;
    const expected = session.metadata?.[SESSION_OWNER_TOKEN_HASH_KEY];
    if (rule.kind === "owner" && typeof expected === "string" && safeEqual(hashSessionOwnerToken(provided), expected)) {
      return void 0;
    }
  }
  return c.json(
    errorBody(rule.denial.message, { code: rule.denial.code }),
    rule.denial.status
  );
}
async function checkSessionOwnerById(c, store, sessionId) {
  if (!isSessionAccessGuarded(c)) return void 0;
  const session = await store.getSession(sessionId);
  if (!session) {
    return c.json(
      errorBody(`Session not found: ${sessionId}`, {
        code: SESSION_NOT_FOUND_CODE
      }),
      404
    );
  }
  const denied = checkSessionOwner(c, session);
  if (denied) return denied;
  if (c.req.method === "GET" || c.req.method === "HEAD") {
    c.set("sessionReadIncarnation", {
      sessionId,
      identity: sessionIncarnationIdentity(session)
    });
  }
  return void 0;
}
async function resolveSessionParam(c, paramName = "id") {
  const sessionId = c.req.param(paramName) ?? "";
  return resolveSessionById(c, sessionId);
}
async function resolveSessionById(c, sessionId) {
  const store = c.get("store");
  const session = await store.getSession(sessionId);
  if (!session || !isProductSessionVisible(c, session)) {
    return {
      ok: false,
      response: c.json(
        errorBody(`Session not found: ${sessionId}`, {
          code: SESSION_NOT_FOUND_CODE
        }),
        404
      )
    };
  }
  const denied = checkSessionOwner(c, session);
  if (denied) {
    return { ok: false, response: denied };
  }
  if (c.req.method === "GET" || c.req.method === "HEAD") {
    c.set("sessionReadIncarnation", {
      sessionId,
      identity: sessionIncarnationIdentity(session)
    });
  }
  return { ok: true, session };
}
async function verifyResolvedSessionRead(c) {
  const expected = c.get("sessionReadIncarnation");
  if (!expected) return void 0;
  const live = await c.get("store").getSession(expected.sessionId);
  if (live && sessionIncarnationIdentity(live) === expected.identity) {
    return void 0;
  }
  return c.json(
    errorBody("Session was replaced while the request was reading", {
      code: SESSION_INCARNATION_CHANGED_CODE
    }),
    409
  );
}
export {
  SESSION_APPROVAL_SCOPE_KEY,
  SESSION_DELETION_END_FIRED_KEY,
  SESSION_DELETION_PENDING_KEY,
  SESSION_DELETION_RETRY_KEY,
  SESSION_DELETION_STARTED_AT_KEY,
  SESSION_INCARNATION_KEY,
  SESSION_LIFECYCLE_PENDING_KEY,
  SESSION_NOT_FOUND_CODE,
  SESSION_OWNER_TOKEN_HASH_KEY,
  checkSessionOwner,
  checkSessionOwnerById,
  hashSessionOwnerToken,
  isSessionAccessGuarded,
  mintSessionApprovalScope,
  mintSessionOwnerToken,
  publicIncarnationTag,
  publicSessionIncarnation,
  publicSessionMetadata,
  resolveSessionById,
  resolveSessionParam,
  rotateSessionApprovalScope,
  sessionApprovalScope,
  sessionIncarnationIdentity,
  verifyResolvedSessionRead
};
