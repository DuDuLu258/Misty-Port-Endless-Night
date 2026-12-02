import { loadSingleWorld } from "../world-seed-loader.js";
async function loadWorldForPublication(worldDir, options = {}) {
  const record = await loadSingleWorld(worldDir, {
    ...options,
    includeWorldDataOverrides: false,
    onWorldDataDiagnostics(diagnostics) {
      const errors = diagnostics.filter((item) => item.level === "error");
      if (errors.length)
        throw new Error(
          `Invalid worldData:
${errors.map(
            (item) => `${item.sourceId ? `${item.sourceId}: ` : ""}${item.message}`
          ).join("\n")}`
        );
    }
  });
  if (!record) throw new Error("World package could not be loaded");
  return record;
}
export {
  loadWorldForPublication
};
