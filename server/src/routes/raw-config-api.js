import { Hono } from "hono";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseLlmConfig } from "@covel/ai-provider";
import { readRuntimeEnv } from "@covel/shared";
import { parseDesktopConfig } from "@covel/shared/desktop-config";
import { errorBody, listBody, readJsonBody } from "../api-error.js";
import {
  LLM_TOML_STARTER,
  reloadAiStack
} from "../ai-setup.js";
import { accessGuard } from "../host-profile.js";
const MAX_CONTENT_BYTES = 256 * 1024;
function desktopHome() {
  const env = readRuntimeEnv();
  if (!env.desktopRest) return null;
  if (env.covelHome) return env.covelHome;
  const candidate = join(homedir(), ".covel");
  return existsSync(candidate) ? candidate : null;
}
function digestOf(content) {
  return createHash("sha256").update(content, "utf-8").digest("hex");
}
function createRawConfigApiRoutes(deps) {
  const app = new Hono();
  const guard = accessGuard("host.files");
  const files = () => {
    const home = desktopHome();
    const llmToml = deps.ai.configSource?.path;
    return [
      ...llmToml ? [
        {
          name: "llm.toml",
          path: llmToml,
          check: (content) => void parseLlmConfig(content),
          starter: LLM_TOML_STARTER,
          applies: "reload"
        }
      ] : [],
      ...home ? [
        {
          name: "config.toml",
          path: join(home, "config.toml"),
          check: (content) => void parseDesktopConfig(content),
          starter: "",
          applies: "restart"
        }
      ] : []
    ];
  };
  const read = (file) => {
    const exists = existsSync(file.path);
    const content = exists ? readFileSync(file.path, "utf-8") : "";
    return {
      name: file.name,
      path: file.path,
      exists,
      applies: file.applies,
      // A missing file shows the starter; `digest` is still that of the file.
      content: exists ? content : file.starter,
      digest: digestOf(content)
    };
  };
  app.get(
    "/api/config/raw",
    guard,
    (c) => c.json(
      listBody(
        files().map((file) => ({
          name: file.name,
          path: file.path,
          exists: existsSync(file.path),
          applies: file.applies
        }))
      )
    )
  );
  app.get("/api/config/raw/:name", guard, (c) => {
    const file = files().find((item) => item.name === c.req.param("name"));
    if (!file) {
      return c.json(
        errorBody("No such configuration file", {
          code: "config_file_unknown"
        }),
        404
      );
    }
    return c.json(read(file));
  });
  app.put("/api/config/raw/:name", guard, async (c) => {
    const file = files().find((item) => item.name === c.req.param("name"));
    if (!file) {
      return c.json(
        errorBody("No such configuration file", {
          code: "config_file_unknown"
        }),
        404
      );
    }
    const parsed = await readJsonBody(c);
    if (parsed instanceof Response) return parsed;
    const { content, baseDigest } = parsed.body;
    if (typeof content !== "string" || typeof baseDigest !== "string") {
      return c.json(
        errorBody("content and baseDigest must be strings", {
          code: "config_file_request_invalid"
        }),
        400
      );
    }
    if (Buffer.byteLength(content, "utf-8") > MAX_CONTENT_BYTES) {
      return c.json(
        errorBody("The file is larger than 256 KiB", {
          code: "config_file_too_large"
        }),
        413
      );
    }
    try {
      file.check(content);
    } catch (err) {
      return c.json(
        errorBody(err instanceof Error ? err.message : String(err), {
          code: "config_file_invalid"
        }),
        400
      );
    }
    const exists = existsSync(file.path);
    const before = exists ? readFileSync(file.path, "utf-8") : "";
    if (digestOf(before) !== baseDigest) {
      return c.json(
        errorBody("The file changed on disk since it was loaded", {
          code: "config_file_changed"
        }),
        409
      );
    }
    const temporary = `${file.path}.${process.pid}.${randomUUID()}.tmp`;
    let backup;
    try {
      mkdirSync(dirname(file.path), { recursive: true });
      const mode = exists ? statSync(file.path).mode & 511 : 384;
      if (exists && before !== content) {
        backup = `${file.path}.bak`;
        copyFileSync(file.path, backup);
      }
      writeFileSync(temporary, content, { mode, flag: "wx" });
      renameSync(temporary, file.path);
    } catch (err) {
      try {
        unlinkSync(temporary);
      } catch {
      }
      throw err;
    }
    const reload = file.applies === "reload" ? reloadAiStack(deps.ai) : void 0;
    return c.json({
      ...read(file),
      ...backup ? { backup } : {},
      ...reload ? { reload } : {}
    });
  });
  return app;
}
export {
  createRawConfigApiRoutes
};
