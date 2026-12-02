import { compareText } from "@covel/shared";
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { i18nTextSchema } from "@covel/shared";
import { z } from "zod";
import { loadWorldDataDescriptor } from "./descriptor.js";
import { readImageSize } from "./image-size.js";
import { compileLocaleOverlays } from "./locale-overlays.js";
import { MAX_MEDIA_FILE_BYTES } from "./media.js";
import { resolveContainedPath } from "./safe-path.js";
import { readWorldManifest } from "./session-import/utils.js";
import { readWorldDataSource } from "./source-reader.js";
const IMAGE_TYPES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp"
};
const AUDIO_TYPES = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav"
};
const MAX_GALLERY_FILES = 60;
const GALLERY_MANIFEST = "media/gallery.json";
const MAX_MANIFEST_BYTES = 1024 * 1024;
const WORLD_GALLERY_KINDS = [
  "hero",
  "map",
  "scene",
  "still",
  "portrait"
];
const galleryManifestSchema = z.looseObject({
  defaultLocale: z.string().optional(),
  images: z.array(
    z.looseObject({
      id: z.string().min(1).max(128),
      // An unknown kind is shown as a picture; it never fails the gallery.
      kind: z.enum(WORLD_GALLERY_KINDS).optional().catch(void 0),
      filename: z.string().min(1),
      webFilename: z.string().min(1).optional(),
      name: i18nTextSchema.optional().catch(void 0),
      description: i18nTextSchema.optional().catch(void 0),
      background: i18nTextSchema.optional().catch(void 0),
      location: i18nTextSchema.optional().catch(void 0),
      spoilerLevel: z.string().optional().catch(void 0)
    })
  )
});
async function describeFile(absolutePath, types = IMAGE_TYPES) {
  const mime = types[path.extname(absolutePath).toLowerCase()];
  if (!mime) return null;
  const fileStat = await stat(absolutePath);
  if (!fileStat.isFile() || fileStat.size === 0 || fileStat.size > MAX_MEDIA_FILE_BYTES)
    return null;
  return {
    mime,
    bytes: fileStat.size,
    version: `${Math.trunc(fileStat.mtimeMs).toString(36)}-${fileStat.size.toString(36)}`
  };
}
async function listManifestFiles(options, defaultLocale, declared) {
  const manifestPath = await resolveContainedPath(
    options.worldRoot,
    GALLERY_MANIFEST,
    { rejectSymlinks: true }
  );
  if (!manifestPath) return null;
  let manifest;
  try {
    if ((await stat(manifestPath)).size > MAX_MANIFEST_BYTES)
      throw new Error(`larger than ${MAX_MANIFEST_BYTES} bytes`);
    const base = JSON.parse(await readFile(manifestPath, "utf-8"));
    const baseLocale = base?.defaultLocale ?? defaultLocale;
    const compiled = await compileLocaleOverlays({
      root: options.worldRoot,
      relativePath: GALLERY_MANIFEST,
      base,
      baseLocale: typeof baseLocale === "string" ? baseLocale : void 0,
      arrayKey: "id",
      declared
    });
    manifest = galleryManifestSchema.parse(compiled.value);
  } catch (error) {
    console.warn(
      `[world-gallery] ${options.worldId}: ${GALLERY_MANIFEST} is not usable, listing media sources instead:`,
      error instanceof Error ? error.message : error
    );
    return null;
  }
  const files = [];
  const seen = /* @__PURE__ */ new Set();
  for (const image of manifest.images) {
    if (files.length >= MAX_GALLERY_FILES) break;
    if (image.spoilerLevel && image.spoilerLevel !== "opening") continue;
    const relative = image.webFilename ?? image.filename;
    const segments = relative.split("/");
    if (segments.length !== 2 || segments.some(
      (segment) => !segment || segment.startsWith(".") || segment === ".."
    ) || seen.has(relative))
      continue;
    const absolutePath = await resolveContainedPath(
      options.worldRoot,
      path.join("media", relative),
      { rejectSymlinks: true }
    );
    const described = absolutePath ? await describeFile(absolutePath) : null;
    if (!absolutePath || !described) continue;
    seen.add(relative);
    files.push({
      id: image.id,
      source: segments[0],
      file: segments[1],
      absolutePath,
      ...described,
      ...image.kind ? { kind: image.kind } : {},
      ...image.name ? { name: image.name } : {},
      ...image.description ? { description: image.description } : {},
      ...image.background ? { background: image.background } : {},
      ...image.location ? { location: image.location } : {}
    });
  }
  return files;
}
async function listSourceFiles(options, worldDataPath) {
  const descriptor = await loadWorldDataDescriptor({
    worldRoot: options.worldRoot,
    worldDataPath,
    worldId: options.worldId,
    covelHome: options.covelHome
  });
  const files = [];
  for (const source of descriptor.sources) {
    const { kind, enabled, visibility } = source.descriptor;
    if (kind !== "media" || enabled === false || visibility === "hidden")
      continue;
    const resolved = (await readWorldDataSource(source)).path;
    if (!resolved) continue;
    const resolvedStat = await stat(resolved);
    const candidates = resolvedStat.isDirectory() ? (await readdir(resolved, { withFileTypes: true })).filter((entry) => entry.isFile() && !entry.name.startsWith(".")).map((entry) => path.join(resolved, entry.name)).sort((a, b) => compareText(a, b)) : resolvedStat.isFile() ? [resolved] : [];
    for (const absolutePath of candidates) {
      if (files.length >= MAX_GALLERY_FILES) return files;
      const described = await describeFile(absolutePath);
      if (!described) continue;
      const file = path.basename(absolutePath);
      files.push({
        id: `${source.id}/${file}`,
        source: source.id,
        file,
        absolutePath,
        ...described
      });
    }
  }
  return files;
}
async function listWorldGalleryFiles(options) {
  const manifest = await readWorldManifest(options.worldRoot);
  return await listManifestFiles(
    options,
    manifest.defaultLocale,
    manifest.editions ?? []
  ) ?? await listSourceFiles(options, manifest.worldData);
}
async function resolveDeclaredFile(worldRoot, declared, types) {
  const segments = declared?.split("/") ?? [];
  if (segments.length !== 3 || segments[0] !== "media" || segments.some(
    (segment) => !segment || segment.startsWith(".") || segment === ".."
  ))
    return null;
  const absolutePath = await resolveContainedPath(
    worldRoot,
    segments.join("/"),
    { rejectSymlinks: true }
  );
  const described = absolutePath ? await describeFile(absolutePath, types) : null;
  if (!absolutePath || !described) return null;
  return {
    source: segments[1],
    file: segments[2],
    absolutePath,
    ...described
  };
}
async function resolveWorldThemeMusic(options) {
  const declared = (await readWorldManifest(options.worldRoot)).themeMusic;
  return resolveDeclaredFile(options.worldRoot, declared, AUDIO_TYPES);
}
async function resolveWorldCover(options) {
  const declared = (await readWorldManifest(options.worldRoot)).cover;
  return resolveDeclaredFile(options.worldRoot, declared, IMAGE_TYPES);
}
const sizeCache = /* @__PURE__ */ new Map();
const SIZE_CACHE_LIMIT = 2e3;
async function listWorldGallery(options) {
  const images = [];
  for (const file of await listWorldGalleryFiles(options)) {
    const key = `${file.absolutePath}\0${file.version}`;
    let size = sizeCache.get(key);
    if (size === void 0) {
      size = await readImageSize(file.absolutePath).catch(() => null);
      if (sizeCache.size >= SIZE_CACHE_LIMIT) sizeCache.clear();
      sizeCache.set(key, size);
    }
    if (size) images.push({ ...file, ...size });
  }
  return images;
}
export {
  listWorldGallery,
  listWorldGalleryFiles,
  resolveWorldCover,
  resolveWorldThemeMusic
};
