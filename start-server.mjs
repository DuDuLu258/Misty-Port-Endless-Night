import { fork } from "node:child_process";
import { createConnection } from "node:net";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = import.meta.dirname;
const server = join(root, "server");
const state = join(root, "玩家数据");
const data = join(state, "data");
const config = join(state, "config");
const logs = join(state, "logs");
const temp = join(state, "tmp");
await Promise.all([data, config, logs, temp].map((directory) => mkdir(directory, { recursive: true })));

const host = "127.0.0.1";
const port = 17836;
const occupied = await new Promise((resolve) => {
  const socket = createConnection({ host, port });
  socket.once("connect", () => { socket.destroy(); resolve(true); });
  socket.once("error", () => resolve(false));
});
if (occupied) {
  console.log("PORT_BUSY");
  process.exit(1);
}

// Keep Windows basics, without inheriting other projects' provider keys,
// NODE_OPTIONS, proxy settings or paths to local Covel data.
const env = {};
for (const key of ["SystemRoot", "WINDIR", "COMSPEC", "PATH", "PATHEXT", "USERPROFILE", "USERNAME", "LOCALAPPDATA", "APPDATA"]) {
  if (process.env[key]) env[key] = process.env[key];
}
Object.assign(env, {
  NODE_ENV: "production",
  TSX_DISABLE_CACHE: "1",
  TEMP: temp,
  TMP: temp,
  DEPLOYMENT_TIER: "self",
  SERVER_PORT: String(port),
  COVEL_BIND_HOST: host,
  SERVE_STATIC: "1",
  STATIC_DIR: "./web-dist",
  STORE_BACKEND: "sqlite",
  SQLITE_PATH: join(data, "covel.db"),
  COVEL_HOME: state,
  COVEL_DATA_ROOT: data,
  COVEL_LOGS_DIR: logs,
  COVEL_USER_CONFIG_DIR: config,
  COVEL_LLM_TOML: join(config, "llm.toml"),
  COVEL_USER_WORLDS_DIR: join(state, "worlds"),
  COVEL_USER_PLUGINS_DIR: join(state, "plugins"),
  COVEL_USER_TRANSLATIONS_DIR: join(state, "translations"),
  COVEL_WORLDS_DIR: join(server, "worlds"),
  COVEL_PLUGINS_DIR: join(server, "plugins"),
  COVEL_PROMPTS_DIR: join(server, "prompts"),
  COVEL_PRODUCT_WORLD: "wugang-changye",
});

const child = fork(join(server, "src", "index.js"), [], {
  cwd: server,
  env,
  execArgv: ["--import", pathToFileURL(join(server, "node_modules", "tsx", "dist", "loader.mjs")).href],
  stdio: ["ignore", "inherit", "inherit", "ipc"],
  windowsHide: true,
});

let stopping = false;
let forceTimer;
function stop() {
  if (stopping) return;
  stopping = true;
  if (child.connected) child.send({ type: "covel:shutdown" }, () => {});
  forceTimer = setTimeout(() => child.kill(), 12_000);
  forceTimer.unref();
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", stop);
process.stdin.on("end", stop);
child.on("message", (message) => {
  if (message?.type === "covel:ready" && !stopping) console.log(`WUGANG_READY http://${host}:${port}/`);
});
child.on("error", (error) => {
  console.error(error);
  process.exit(1);
});
child.on("exit", (code) => {
  clearTimeout(forceTimer);
  process.exit(code ?? 1);
});
