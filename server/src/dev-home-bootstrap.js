import { parseProviderKeysEnv, toApiKeyEnvMap } from "@covel/shared";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isEnvTruthy } from "@covel/shared";
import { setupServerLogFile } from "./server-log-tee.js";
function setIfMissing(key, candidate, applied, mode = "requireExists") {
  if (process.env[key]) return;
  if (mode === "requireExists") {
    if (!fs.existsSync(candidate)) return;
  } else {
    fs.mkdirSync(path.dirname(candidate), { recursive: true });
  }
  process.env[key] = candidate;
  applied.push(key);
}
function loadKeysEnvIntoProcessEnv(filePath) {
  if (!fs.existsSync(filePath)) return 0;
  let content;
  try {
    content = fs.readFileSync(filePath, "utf-8");
  } catch {
    return 0;
  }
  let count = 0;
  for (const [key, value] of Object.entries(
    toApiKeyEnvMap(parseProviderKeysEnv(content).keys)
  )) {
    if (process.env[key]) continue;
    process.env[key] = value;
    count++;
  }
  return count;
}
function bootstrap() {
  if (process.env.NODE_ENV === "production") {
    return {
      applied: false,
      setVars: [],
      loadedKeys: 0,
      skipReason: "production"
    };
  }
  if (isEnvTruthy("COVEL_DESKTOP_REST")) {
    return {
      applied: false,
      setVars: [],
      loadedKeys: 0,
      skipReason: "desktop-sidecar"
    };
  }
  const applied = [];
  const workspaceLlm = path.resolve(import.meta.dirname, "../../../llm.toml");
  if (!process.env.COVEL_LLM_TOML) {
    process.env.COVEL_LLM_TOML = workspaceLlm;
    applied.push("COVEL_LLM_TOML");
  }
  const home = process.env.COVEL_HOME ?? path.join(os.homedir(), ".covel");
  if (!fs.existsSync(home)) {
    return {
      applied: applied.length > 0,
      setVars: applied,
      loadedKeys: 0,
      skipReason: "no-covel-home"
    };
  }
  setIfMissing("COVEL_USER_PLUGINS_DIR", path.join(home, "plugins"), applied);
  setIfMissing("COVEL_USER_WORLDS_DIR", path.join(home, "worlds"), applied);
  setIfMissing(
    "SQLITE_PATH",
    path.join(home, "data", "covel.db"),
    applied,
    "ensureParent"
  );
  const logsDir = path.join(home, "data", "logs");
  setIfMissing("COVEL_LOGS_DIR", logsDir, applied, "ensureParent");
  const loadedKeys = loadKeysEnvIntoProcessEnv(path.join(home, "keys.env"));
  const explicit = process.env.COVEL_SERVER_LOG_FILE;
  const serverLogFile = explicit === void 0 ? path.join(process.env.COVEL_LOGS_DIR ?? logsDir, "server.log") : explicit.length > 0 ? explicit : null;
  if (serverLogFile) {
    setupServerLogFile({
      filePath: serverLogFile,
      rotation: {
        maxSizeMb: Number(process.env.COVEL_LOG_MAX_SIZE_MB) || 10,
        maxFiles: Number(process.env.COVEL_LOG_MAX_FILES) || 10
      }
    });
  }
  return {
    applied: true,
    home,
    setVars: applied,
    loadedKeys,
    serverLogFile: serverLogFile ?? void 0
  };
}
const summary = bootstrap();
if (summary.applied) {
  const parts = [
    `home=${summary.home}`,
    `vars=[${summary.setVars.join(", ") || "\u2014"}]`,
    `keys=${summary.loadedKeys}`,
    summary.serverLogFile ? `serverLog=${summary.serverLogFile}` : null
  ].filter((p) => p !== null).join(" ");
  console.log(`[dev-home-bootstrap] applied ${parts}`);
} else if (summary.skipReason && summary.skipReason !== "production" && summary.skipReason !== "desktop-sidecar") {
  console.log(`[dev-home-bootstrap] skipped (${summary.skipReason})`);
}
export {
  summary
};
