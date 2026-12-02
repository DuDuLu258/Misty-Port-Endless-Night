import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseProviderKeysEnv, providerApiKeysFromEnv } from "@covel/shared";
let bootEnvKeys = {};
let bootCaptured = false;
function readSavedKeys(covelHome) {
  const file = join(covelHome, "keys.env");
  if (!existsSync(file)) return {};
  try {
    return parseProviderKeysEnv(readFileSync(file, "utf-8")).keys;
  } catch {
    return {};
  }
}
function captureBootKeySources(externalApiKeys = providerApiKeysFromEnv()) {
  bootEnvKeys = { ...externalApiKeys };
  bootCaptured = true;
}
function envOverriddenProviders(covelHome) {
  if (!bootCaptured || !covelHome) return [];
  const saved = readSavedKeys(covelHome);
  return Object.entries(bootEnvKeys).filter(
    ([provider, value]) => saved[provider] !== void 0 && saved[provider] !== value
  ).map(([provider]) => provider).sort();
}
export {
  captureBootKeySources,
  envOverriddenProviders
};
