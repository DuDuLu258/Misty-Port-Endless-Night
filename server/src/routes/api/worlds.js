import { Hono } from "hono";
import { worldDataSyncRoutes } from "./worlds/data-sync.js";
import { worldDimensionRoutes } from "./worlds/dimensions.js";
import { worldPluginPlanRoutes } from "./worlds/plugin-plan.js";
import { worldCrudRoutes } from "./worlds/crud.js";
import { worldTranslateRoutes } from "./worlds/translate.js";
import { worldGalleryRoutes } from "./worlds/gallery.js";
import { worldRestorePackageRoutes } from "./worlds/restore-package.js";
const worldRoutes = new Hono();
worldRoutes.route("/", worldDataSyncRoutes);
worldRoutes.route("/", worldDimensionRoutes);
worldRoutes.route("/", worldPluginPlanRoutes);
worldRoutes.route("/", worldTranslateRoutes);
worldRoutes.route("/", worldGalleryRoutes);
worldRoutes.route("/", worldRestorePackageRoutes);
worldRoutes.route("/", worldCrudRoutes);
export {
  worldRoutes
};
