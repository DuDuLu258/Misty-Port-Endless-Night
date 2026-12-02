import { Hono } from "hono";
import { pluginInstallRoutes } from "./install/plugin.js";
import { worldInstallRoutes } from "./install/worlds.js";
import { createGithubInstallRoutes } from "./install/github-install.js";
import { githubCollectionRoutes } from "./install/github-collection.js";
import { createGithubUpdateRoutes } from "./install/github-updates.js";
import { createInstalledPackageRoutes } from "./install/installed-packages.js";
import { accessGuard } from "../../host-profile.js";
const installRoutes = new Hono();
installRoutes.use("*", accessGuard("host.files"));
installRoutes.route("/", pluginInstallRoutes);
for (const kind of ["plugin", "world"]) {
  installRoutes.route("/", createInstalledPackageRoutes(kind));
  installRoutes.route("/", createGithubInstallRoutes(kind));
  installRoutes.route("/", createGithubUpdateRoutes(kind));
}
installRoutes.route("/", worldInstallRoutes);
installRoutes.route("/", githubCollectionRoutes);
export {
  installRoutes
};
