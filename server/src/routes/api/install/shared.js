import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import yauzl from "yauzl";
import { errorBody } from "../../../api-error.js";
import { ZodError } from "zod";
import { INSTALL_STAGING_PREFIX } from "./package-staging.js";
const LIMITS = {
  maxUploadBytes: 20 * 1024 * 1024,
  // 20 MB
  maxEntries: 2e3,
  maxUncompressedBytes: 200 * 1024 * 1024,
  // 200 MB
  maxCollectionUncompressedBytes: 200 * 1024 * 1024,
  // shared by every archive in one request
  maxFileNameLength: 512,
  // Uncompressed/compressed ratio ceiling — catches zip-bombs that stay under
  // `maxUploadBytes` but would explode on extract.
  maxExpansionRatio: 100
};
function httpError(status, message, details) {
  const e = new Error(message);
  e.httpStatus = status;
  if (details !== void 0) e.details = details;
  return e;
}
function isFsErrorCode(err, ...codes) {
  return typeof err === "object" && err !== null && "code" in err && typeof err.code === "string" && codes.includes(err.code);
}
function errorResponse(err) {
  if (err instanceof ZodError)
    return { status: 400, body: errorBody(err.message) };
  if (err instanceof Error) {
    const httpStatus = err.httpStatus;
    if (typeof httpStatus === "number")
      return {
        status: httpStatus,
        body: errorBody(err.message, { details: err.details })
      };
  }
  throw err;
}
async function readInstallationJson(c) {
  try {
    return await c.req.json();
  } catch (error) {
    if (error instanceof SyntaxError)
      throw httpError(400, "Invalid JSON request body");
    throw error;
  }
}
const INSTALL_RECEIPT_FILE = ".covel-install.json";
function assertNoReservedInstallFiles(entries) {
  if (entries.some(
    (entry) => entry.relativePath.toLowerCase().split("/")[0] === INSTALL_RECEIPT_FILE
  ))
    throw httpError(400, "Package contains a reserved installation receipt");
}
function zipEntryUnixMode(entry) {
  const unixSource = entry.versionMadeBy >>> 8 === 3;
  if (!unixSource) return null;
  const mode = entry.externalFileAttributes >>> 16 & 65535;
  return mode === 0 ? null : mode;
}
function sanitizeRelativePath(raw, targetRoot) {
  if (raw.length === 0 || raw.length > LIMITS.maxFileNameLength) return null;
  const normalized = raw.replace(/\\/g, "/");
  if (/[\x00-\x1f]/.test(normalized)) return null;
  if (normalized.startsWith("/")) return null;
  if (path.isAbsolute(normalized) || /^[a-z]:/i.test(normalized)) return null;
  if (normalized.split("/").some(
    (part) => !part || part === "." || part === ".." || /[<>:"|?*]/.test(part) || /[. ]$/.test(part)
  ))
    return null;
  const resolved = path.resolve(targetRoot, normalized);
  const rel = path.relative(targetRoot, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return normalized;
}
function createCollectionExtractionBudget() {
  let used = 0;
  return {
    consume(bytes) {
      used += bytes;
      if (used > LIMITS.maxCollectionUncompressedBytes)
        throw httpError(
          413,
          `Collection uncompressed size exceeds ${LIMITS.maxCollectionUncompressedBytes} bytes`
        );
    }
  };
}
async function readAllEntries(buffer, sentinelRoot, budget) {
  return new Promise((resolveFn, rejectFn) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) {
        rejectFn(httpError(400, err?.message ?? "failed to open zip"));
        return;
      }
      const zf = zipfile;
      const entries = [];
      const paths = /* @__PURE__ */ new Set();
      let entryCount = 0;
      let totalUncompressed = 0;
      let settled = false;
      const finish = (fn) => {
        if (settled) return;
        settled = true;
        fn();
      };
      const fail = (status, message) => finish(() => {
        zf.close();
        rejectFn(httpError(status, message));
      });
      zf.on("error", (e) => fail(400, e.message));
      zf.on(
        "end",
        () => finish(() => {
          const ratio = buffer.length > 0 ? totalUncompressed / buffer.length : 0;
          if (ratio > LIMITS.maxExpansionRatio) {
            rejectFn(
              httpError(
                400,
                `zip expansion ratio ${ratio.toFixed(1)}x exceeds limit ${LIMITS.maxExpansionRatio}x`
              )
            );
            return;
          }
          resolveFn(entries);
        })
      );
      zf.on("entry", (entry) => {
        if (settled) return;
        entryCount += 1;
        if (entryCount > LIMITS.maxEntries) {
          fail(400, `zip contains too many entries (> ${LIMITS.maxEntries})`);
          return;
        }
        if (entry.fileName.endsWith("/")) {
          zf.readEntry();
          return;
        }
        const unixMode = zipEntryUnixMode(entry);
        if (unixMode !== null && (unixMode & 61440) !== 32768) {
          fail(400, `unsupported entry type in ${entry.fileName}`);
          return;
        }
        const safeRel = sanitizeRelativePath(entry.fileName, sentinelRoot);
        if (!safeRel) {
          fail(400, `unsafe entry path: ${entry.fileName}`);
          return;
        }
        const uncompressed = Number(entry.uncompressedSize ?? 0);
        const key = safeRel.toLowerCase();
        if (paths.has(key)) {
          fail(400, `duplicate archive path: ${safeRel}`);
          return;
        }
        paths.add(key);
        if (!Number.isFinite(uncompressed) || uncompressed < 0) {
          fail(400, `invalid uncompressed size for ${safeRel}`);
          return;
        }
        try {
          budget?.consume(uncompressed);
        } catch (error) {
          finish(() => {
            zf.close();
            rejectFn(error);
          });
          return;
        }
        totalUncompressed += uncompressed;
        if (totalUncompressed > LIMITS.maxUncompressedBytes) {
          fail(
            400,
            `zip uncompressed size exceeds ${LIMITS.maxUncompressedBytes} bytes`
          );
          return;
        }
        zf.openReadStream(entry, (streamErr, readStream) => {
          if (streamErr || !readStream) {
            fail(
              400,
              `failed to read entry ${safeRel}: ${streamErr?.message ?? "unknown"}`
            );
            return;
          }
          const chunks = [];
          let seen = 0;
          readStream.on("data", (chunk) => {
            seen += chunk.length;
            if (seen > LIMITS.maxUncompressedBytes) {
              readStream.destroy();
              fail(400, "entry exceeds size budget mid-stream");
              return;
            }
            chunks.push(chunk);
          });
          readStream.on("end", () => {
            if (settled) return;
            entries.push({
              relativePath: safeRel,
              content: Buffer.concat(chunks)
            });
            zf.readEntry();
          });
          readStream.on("error", (streamError) => {
            fail(
              400,
              `read stream error on ${safeRel}: ${streamError.message}`
            );
          });
        });
      });
      zf.readEntry();
    });
  });
}
function isBlobLike(value) {
  return typeof value === "object" && value !== null && "arrayBuffer" in value && typeof value.arrayBuffer === "function";
}
async function collectUpload(file) {
  const ab = await file.arrayBuffer();
  if (ab.byteLength > LIMITS.maxUploadBytes) {
    throw httpError(413, `upload exceeds ${LIMITS.maxUploadBytes} bytes`);
  }
  return Buffer.from(ab);
}
function rejectByContentLength(header) {
  if (!header) return null;
  const n = Number(header);
  if (!Number.isFinite(n) || n < 0) return null;
  if (n > LIMITS.maxUploadBytes) {
    return httpError(413, `upload exceeds ${LIMITS.maxUploadBytes} bytes`);
  }
  return null;
}
async function writeEntriesToDir(targetDir, entries) {
  for (const entry of entries) {
    const abs = path.join(targetDir, entry.relativePath);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, entry.content);
  }
}
async function materializeAtomically(finalDir, writer) {
  const parent = path.dirname(finalDir);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(path.join(parent, INSTALL_STAGING_PREFIX));
  try {
    await writer(staging);
    try {
      await rename(staging, finalDir);
    } catch (err) {
      const windowsTargetExists = isFsErrorCode(err, "EPERM") && await lstat(finalDir).then(
        () => true,
        () => false
      );
      if (windowsTargetExists || isFsErrorCode(err, "EEXIST", "ENOTEMPTY", "EISDIR", "ENOTDIR")) {
        throw httpError(
          409,
          `target already exists: ${path.basename(finalDir)}`
        );
      }
      throw err;
    }
  } catch (err) {
    await rm(staging, { recursive: true, force: true }).catch(() => void 0);
    throw err;
  }
}
async function materializeEntries(finalDir, entries) {
  await materializeAtomically(finalDir, async (staging) => {
    await writeEntriesToDir(staging, entries);
  });
}
export {
  INSTALL_RECEIPT_FILE,
  LIMITS,
  assertNoReservedInstallFiles,
  collectUpload,
  createCollectionExtractionBudget,
  errorResponse,
  httpError,
  isBlobLike,
  materializeEntries,
  readAllEntries,
  readInstallationJson,
  rejectByContentLength
};
