import fs from "node:fs";
import path from "node:path";
let activeChannel = null;
let maxBytes = 10 * 1024 * 1024;
let maxFiles = 10;
const SERVER_WARNING_PREFIX = "[covel:warn]";
function openChannel(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let bytesWritten = 0;
  try {
    bytesWritten = fs.statSync(filePath).size;
  } catch {
    bytesWritten = 0;
  }
  return {
    filePath,
    stream: fs.createWriteStream(filePath, { flags: "a" }),
    bytesWritten
  };
}
function rotateChannel(ch) {
  try {
    ch.stream.end();
    for (let i = maxFiles - 1; i >= 1; i--) {
      const older = `${ch.filePath}.${i}`;
      const newer = i === 1 ? ch.filePath : `${ch.filePath}.${i - 1}`;
      if (fs.existsSync(newer)) {
        if (i === maxFiles - 1 && fs.existsSync(older)) {
          fs.unlinkSync(older);
        }
        try {
          fs.renameSync(newer, older);
        } catch {
        }
      }
    }
    ch.stream = fs.createWriteStream(ch.filePath, { flags: "a" });
    ch.bytesWritten = 0;
  } catch (err) {
    process.stderr.write(`[server-log-tee] rotation failed: ${String(err)}
`);
  }
}
const ANSI_PATTERN = /[\u001B\u009B]\[[0-?]*[ -/]*[@-~]/g;
function stripAnsi(input) {
  return input.replace(ANSI_PATTERN, "");
}
function appendNdjson(source, line) {
  if (!activeChannel) return;
  if (!line || !line.trim()) return;
  const classified = classifyServerStreamLine(source, line);
  const record = JSON.stringify({
    ts: (/* @__PURE__ */ new Date()).toISOString(),
    level: classified.level,
    source,
    msg: stripAnsi(classified.message)
  });
  const buf = record + "\n";
  const byteLen = Buffer.byteLength(buf, "utf8");
  if (activeChannel.bytesWritten + byteLen > maxBytes) {
    rotateChannel(activeChannel);
  }
  activeChannel.stream.write(buf);
  activeChannel.bytesWritten += byteLen;
}
function wrapStream(stream, source) {
  const original = stream.write.bind(stream);
  let pending = "";
  const proxy = ((chunk, encodingOrCb, cb) => {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString(
      typeof encodingOrCb === "string" ? encodingOrCb : "utf8"
    );
    pending += text;
    let nl;
    while ((nl = pending.indexOf("\n")) !== -1) {
      const line = pending.slice(0, nl).replace(/\r$/, "");
      pending = pending.slice(nl + 1);
      appendNdjson(source, line);
    }
    if (typeof encodingOrCb === "function") {
      return original(chunk, encodingOrCb);
    }
    if (typeof encodingOrCb === "string") {
      return original(chunk, encodingOrCb, cb);
    }
    return original(chunk);
  });
  stream.write = proxy;
}
function classifyServerStreamLine(source, line) {
  if (source === "stdout") return { level: "info", message: line };
  const trimmed = line.trimStart();
  if (trimmed.startsWith(SERVER_WARNING_PREFIX)) {
    return {
      level: "warn",
      message: trimmed.slice(SERVER_WARNING_PREFIX.length).trimStart()
    };
  }
  return { level: "error", message: line };
}
function setupServerLogFile(options) {
  if (activeChannel) return;
  if (options.rotation?.maxSizeMb) {
    maxBytes = Math.max(1, options.rotation.maxSizeMb) * 1024 * 1024;
  }
  if (options.rotation?.maxFiles) {
    maxFiles = Math.max(1, options.rotation.maxFiles);
  }
  try {
    activeChannel = openChannel(options.filePath);
  } catch (err) {
    process.stderr.write(
      `[server-log-tee] could not open ${options.filePath}: ${String(err)}
`
    );
    return;
  }
  wrapStream(process.stdout, "stdout");
  wrapStream(process.stderr, "stderr");
}
export {
  classifyServerStreamLine,
  setupServerLogFile
};
