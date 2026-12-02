import { z } from "zod";
import { SessionLockTimeoutError } from "./lib/session-lock.js";
import { DimensionProviderConflictError } from "./world-data/dimension-provider-conflict.js";
function errorBody(message, options) {
  const body = {
    error: message
  };
  if (options?.code !== void 0) body.code = options.code;
  if (options?.details !== void 0) body.details = options.details;
  return body;
}
function listBody(items) {
  return { items };
}
function okBody(details) {
  return { ...details, ok: true };
}
const jsonObjectBodySchema = z.record(z.string(), z.unknown());
async function readJsonBody(c) {
  try {
    const parsed = jsonObjectBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        errorBody("Body must be a JSON object", {
          code: "invalid_request_body"
        }),
        400
      );
    }
    return { body: parsed.data };
  } catch {
    return c.json(
      errorBody("Invalid JSON body", { code: "invalid_json_body" }),
      400
    );
  }
}
async function parseJsonBody(c, schema) {
  const json = await readJsonBody(c);
  if (json instanceof Response) return json;
  const parsed = schema.safeParse(json.body);
  if (!parsed.success) {
    return c.json(
      errorBody("Invalid request body", {
        code: "invalid_request_body",
        details: parsed.error.flatten()
      }),
      400
    );
  }
  return { body: parsed.data };
}
const SENSITIVE_QUERY_PARAMS = ["token", "session_token"];
function redactSensitiveQueryParams(url) {
  try {
    const parsed = new URL(url);
    for (const param of SENSITIVE_QUERY_PARAMS) {
      if (parsed.searchParams.has(param)) {
        parsed.searchParams.set(param, "[redacted]");
      }
    }
    return parsed.toString();
  } catch {
    return url;
  }
}
function redactSensitiveQueryParamsInText(text) {
  return text.replace(/(?:https?:\/\/|\/)[^\s]+/gi, (candidate) => {
    try {
      const absolute = /^https?:\/\//i.test(candidate);
      const parsed = new URL(candidate, "http://redaction.invalid");
      for (const param of SENSITIVE_QUERY_PARAMS) {
        if (parsed.searchParams.has(param)) {
          parsed.searchParams.set(param, "[redacted]");
        }
      }
      const redacted = absolute ? parsed.toString() : `${parsed.pathname}${parsed.search}${parsed.hash}`;
      return redacted.replaceAll("%5Bredacted%5D", "[redacted]");
    } catch {
      return candidate;
    }
  });
}
function logRequestError(c, logPrefix, err) {
  const message = err instanceof Error ? err.message : String(err);
  console.error(
    `${logPrefix}: ${c.req.method} ${redactSensitiveQueryParams(c.req.url)} \u2014 ${message}`,
    err
  );
}
const SESSION_BUSY_MESSAGE = "Session is busy, please retry";
const SESSION_BUSY_CODE = "session_busy";
function classifyApiError(err, isDev) {
  if (err instanceof SessionLockTimeoutError) {
    return {
      body: errorBody(SESSION_BUSY_MESSAGE, { code: SESSION_BUSY_CODE }),
      status: 503
    };
  }
  if (err instanceof DimensionProviderConflictError) {
    return {
      body: errorBody(err.message, {
        code: err.code,
        details: { candidates: err.candidates }
      }),
      status: 409
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    body: errorBody(isDev ? message : "Internal server error"),
    status: 500
  };
}
function makeErrorHandler(logPrefix, isDev) {
  return (err, c) => {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof SessionLockTimeoutError || err instanceof DimensionProviderConflictError) {
      console.warn(
        `${logPrefix}: ${c.req.method} ${redactSensitiveQueryParams(c.req.url)} \u2014 ${message}`
      );
    } else {
      logRequestError(c, logPrefix, err);
    }
    const { body, status } = classifyApiError(err, isDev);
    return c.json(body, status);
  };
}
export {
  SESSION_BUSY_CODE,
  SESSION_BUSY_MESSAGE,
  classifyApiError,
  errorBody,
  listBody,
  logRequestError,
  makeErrorHandler,
  okBody,
  parseJsonBody,
  readJsonBody,
  redactSensitiveQueryParamsInText
};
