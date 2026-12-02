import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { Hono } from "hono";
import { errorBody } from "../../../api-error.js";
import {
  listWorldGallery,
  listWorldGalleryFiles,
  resolveWorldCover,
  resolveWorldThemeMusic
} from "../../../world-data/gallery.js";
import { resolveWorldRoot } from "../../../world-data/session-import/utils.js";
const worldGalleryRoutes = new Hono();
function galleryFileUrl(worldId, source, file, version) {
  return `/api/worlds/${encodeURIComponent(worldId)}/gallery/${encodeURIComponent(source)}/${encodeURIComponent(file)}?v=${version}`;
}
worldGalleryRoutes.get("/:id/gallery", async (c) => {
  const worldId = c.req.param("id");
  if (!await c.get("store").getWorld(worldId)) {
    return c.json(errorBody("World not found"), 404);
  }
  const worldRoot = await resolveWorldRoot(worldId, c.get("worldsDirs") ?? []);
  if (!worldRoot) return c.json({ items: [] });
  const images = await listWorldGallery({
    worldRoot,
    worldId,
    covelHome: c.get("covelHome")
  });
  const theme = await resolveWorldThemeMusic({ worldRoot });
  return c.json({
    ...theme ? {
      themeMusic: {
        url: galleryFileUrl(
          worldId,
          theme.source,
          theme.file,
          theme.version
        ),
        mime: theme.mime
      }
    } : {},
    items: images.map((image) => ({
      id: image.id,
      source: image.source,
      url: galleryFileUrl(worldId, image.source, image.file, image.version),
      width: image.width,
      height: image.height,
      ...image.kind ? { kind: image.kind } : {},
      ...image.name ? { name: image.name } : {},
      ...image.description ? { description: image.description } : {},
      ...image.background ? { background: image.background } : {},
      ...image.location ? { location: image.location } : {}
    }))
  });
});
worldGalleryRoutes.get("/:id/gallery/:source/:file", async (c) => {
  const worldId = c.req.param("id");
  const worldRoot = await resolveWorldRoot(worldId, c.get("worldsDirs") ?? []);
  const source = c.req.param("source");
  const file = c.req.param("file");
  const names = (entry) => entry.source === source && entry.file === file;
  const theme = worldRoot ? await resolveWorldThemeMusic({ worldRoot }) : null;
  const cover = worldRoot ? await resolveWorldCover({ worldRoot }) : null;
  const match = !worldRoot ? void 0 : theme && names(theme) ? theme : cover && names(cover) ? cover : (await listWorldGalleryFiles({
    worldRoot,
    worldId,
    covelHome: c.get("covelHome")
  })).find(names);
  if (!match) return c.json(errorBody("File not found"), 404);
  const etag = `"${match.version}"`;
  const headers = {
    etag,
    // The listing puts the file's version in the URL, so that URL never goes
    // stale; any other URL is checked against the file each time.
    "cache-control": c.req.query("v") === match.version ? "public, max-age=31536000, immutable" : "no-cache",
    "x-content-type-options": "nosniff"
  };
  if (c.req.header("if-none-match") === etag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(
    Readable.toWeb(createReadStream(match.absolutePath)),
    {
      status: 200,
      headers: {
        ...headers,
        "content-type": match.mime,
        "content-length": String(match.bytes)
      }
    }
  );
});
export {
  worldGalleryRoutes
};
