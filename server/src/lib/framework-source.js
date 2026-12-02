import { FRAMEWORK_PLUGIN_ID } from "@covel/shared";
function frameworkProposalSource(route) {
  return {
    pluginId: FRAMEWORK_PLUGIN_ID,
    runtimeId: `${FRAMEWORK_PLUGIN_ID}/${route}`
  };
}
export {
  frameworkProposalSource
};
