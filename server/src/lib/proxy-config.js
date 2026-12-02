import { join } from "node:path";
import {
  patchDesktopConfigFile,
  readDesktopConfigFile
} from "@covel/shared/desktop-config/node";
import {
  normalizeOutboundProxyConfig
} from "@covel/ai-provider";
function readStoredProxyConfig(covelHome) {
  const file = join(covelHome, "config.toml");
  try {
    const config = readDesktopConfigFile(file);
    const mode = config.network?.proxy_mode ?? "direct";
    const url = config.network?.proxy_url;
    return normalizeOutboundProxyConfig({ mode, ...url ? { url } : {} });
  } catch (error) {
    console.warn(
      "[proxy-config] Invalid config.toml; using direct mode:",
      error
    );
    return { mode: "direct" };
  }
}
function writeStoredProxyConfig(covelHome, config) {
  const normalized = normalizeOutboundProxyConfig(config);
  const file = join(covelHome, "config.toml");
  patchDesktopConfigFile(file, {
    network: {
      proxy_mode: normalized.mode,
      proxy_url: normalized.url ?? ""
    }
  });
}
export {
  readStoredProxyConfig,
  writeStoredProxyConfig
};
