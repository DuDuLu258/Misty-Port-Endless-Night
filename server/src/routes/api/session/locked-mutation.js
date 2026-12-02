import { errorBody } from "../../../api-error.js";
import { withSettledSessionLock } from "../plugin-rpc/settled-request.js";
import {
  checkSessionOwner,
  sessionIncarnationIdentity,
  SESSION_DELETION_PENDING_KEY,
  SESSION_NOT_FOUND_CODE
} from "./session-guard.js";
async function readLockedSession(options) {
  const live = await options.store.getSession(options.sessionId);
  if (!live) {
    return options.c.json(
      errorBody(`Session not found: ${options.sessionId}`, {
        code: SESSION_NOT_FOUND_CODE
      }),
      404
    );
  }
  const ownerDenied = checkSessionOwner(options.c, live);
  if (ownerDenied) return ownerDenied;
  if (sessionIncarnationIdentity(live) !== sessionIncarnationIdentity(options.expectedSession)) {
    return options.c.json(
      errorBody("Session was replaced while the request was waiting", {
        code: "session_incarnation_changed"
      }),
      409
    );
  }
  if (!options.allowDeletionPending && live.metadata?.[SESSION_DELETION_PENDING_KEY]) {
    return options.c.json(
      errorBody("Session deletion is in progress; retry DELETE", {
        code: "session_deleting"
      }),
      409
    );
  }
  if (options.allowedStatuses !== "any" && !options.allowedStatuses.includes(live.status)) {
    return options.c.json(
      errorBody(`Session is ${live.status}; mutation refused`, {
        code: "session_not_active"
      }),
      409
    );
  }
  return live;
}
async function withLockedSessionMutation(options) {
  return withSettledSessionLock(options.c, options.sessionId, async () => {
    const live = await readLockedSession(options);
    if (live instanceof Response) return live;
    return options.mutate(live);
  });
}
export {
  readLockedSession,
  withLockedSessionMutation
};
