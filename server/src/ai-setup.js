import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import {
  builtinLlmProvider,
  builtinLlmToml,
  loadLlmConfig,
  parseLlmConfig,
  createProviderRegistry,
  createPresetRegistry,
  createSlotRegistry,
  createGateway,
  createModelDatabase,
  setModelDatabase,
  setReasoningModelOverrides,
  BUNDLED_MODEL_DB_PATH
} from "@covel/ai-provider";
import { readRuntimeEnv } from "@covel/shared";
import { productWorldId } from "./product-world.js";
const builtinSettings = () => readRuntimeEnv().builtinLlm;
const LLM_TOML_STARTER = `# Covel LLM configuration.
#
# Each [covel.<slot>] section routes one model slot to a provider and model.
# API keys never go in this file: set them in Settings or keys.env.
# After editing, use Settings -> Models -> Reload config to apply.
# Field reference: llm.toml.example in the Covel repository.
${builtinLlmToml(builtinSettings())}`;
function loadAiConfig(context = "startup") {
  const env = readRuntimeEnv();
  const llmTomlPath = env.llmToml ? resolve(env.llmToml) : resolve(process.cwd(), "llm.toml");
  let llmResult = null;
  let error;
  try {
    llmResult = loadLlmConfig(llmTomlPath);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    console.warn(
      `[ai-setup] llm.toml at ${llmTomlPath} could not be parsed: ${error}. ` + (context === "startup" ? `Using built-in default.` : `Keeping the active configuration.`)
    );
  }
  if (llmResult) {
    console.log(
      `[ai-setup] Loaded llm.toml (${llmTomlPath}) with slots:`,
      Object.keys(llmResult.llmConfig.covel).join(", ")
    );
    return {
      config: llmResult.aiConfig,
      llmConfig: llmResult.llmConfig,
      source: { kind: "file", path: llmTomlPath }
    };
  }
  if (!error || context === "startup")
    console.log(
      `[ai-setup] Using built-in default LLM config (${builtinLlmProvider(env.builtinLlm)}/story). Override by editing ${llmTomlPath}.`
    );
  const fallback = parseLlmConfig(builtinLlmToml(env.builtinLlm));
  return {
    config: fallback.aiConfig,
    llmConfig: fallback.llmConfig,
    source: { kind: "builtin", path: llmTomlPath },
    error
  };
}
function buildSlotMap(config) {
  const slots = {};
  for (const preset of config.presets) {
    if (preset.defaultSlot && preset.enabled) {
      slots[preset.defaultSlot] = {
        slotId: preset.defaultSlot,
        presetId: preset.id,
        tag: preset.tag ?? "text"
      };
    }
  }
  return slots;
}
function createAiStack() {
  const modelDb = loadBundledModelDb();
  if (modelDb) {
    setModelDatabase(modelDb);
    console.log(`[ai-setup] Model database loaded: ${modelDb.count} models`);
  }
  loadReasoningModelOverrides();
  const loaded = loadAiConfig();
  const providerRegistry = createProviderRegistry({
    providerDefaults: loaded.config.providers
  });
  const presetRegistry = createPresetRegistry({
    profiles: loaded.config.profiles,
    presets: loaded.config.presets
  });
  const slotRegistry = createSlotRegistry();
  slotRegistry.configure({ slots: buildSlotMap(loaded.config) });
  const gateway = createGateway({
    providerRegistry,
    presetRegistry,
    slotRegistry,
    ...productWorldId() ? { textSlotAliases: /* @__PURE__ */ new Map([["plugin", "story"]]) } : {}
  });
  return {
    config: loaded.config,
    llmConfig: loaded.llmConfig,
    lastLoadError: loaded.error,
    configSource: loaded.source,
    modelDb,
    providerRegistry,
    presetRegistry,
    slotRegistry,
    gateway
  };
}
function reloadAiStack(ai) {
  const loaded = loadAiConfig("reload");
  if (loaded.error) {
    ai.lastLoadError = loaded.error;
    return {
      ok: false,
      slots: Object.keys(ai.slotRegistry.listSlots()),
      error: loaded.error
    };
  }
  ai.providerRegistry.reconfigure({
    providerDefaults: loaded.config.providers
  });
  ai.presetRegistry.reconfigure({
    profiles: loaded.config.profiles,
    presets: loaded.config.presets
  });
  ai.slotRegistry.configure({ slots: buildSlotMap(loaded.config) });
  ai.config = loaded.config;
  ai.llmConfig = loaded.llmConfig;
  ai.lastLoadError = loaded.error;
  ai.configSource = loaded.source;
  return {
    ok: loaded.error === void 0,
    slots: Object.keys(loaded.llmConfig.covel),
    error: loaded.error
  };
}
function loadReasoningModelOverrides() {
  const dir = readRuntimeEnv().userConfigDir;
  const path = dir ? resolve(dir, "reasoning-models.json") : void 0;
  let raw;
  try {
    raw = path ? readFileSync(path, "utf-8") : void 0;
  } catch {
  }
  if (raw === void 0) {
    setReasoningModelOverrides(null);
    return;
  }
  try {
    setReasoningModelOverrides(JSON.parse(raw));
    console.log(`[ai-setup] Loaded reasoning model entries from ${path}`);
  } catch (err) {
    setReasoningModelOverrides(null);
    console.warn(
      `[ai-setup] Ignored ${path}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}
function loadBundledModelDb() {
  const env = readRuntimeEnv();
  const candidates = [
    env.modelDbPath,
    env.userConfigDir ? resolve(env.userConfigDir, "model-db.json") : void 0,
    BUNDLED_MODEL_DB_PATH
  ].filter((p) => typeof p === "string" && p.length > 0);
  for (const dbPath of candidates) {
    try {
      const raw = readFileSync(dbPath, "utf-8");
      const data = JSON.parse(raw);
      if (!data || typeof data !== "object" || !("updatedAt" in data) || typeof data.updatedAt !== "string" || !("count" in data) || typeof data.count !== "number" || !("models" in data) || typeof data.models !== "object" || data.models === null) {
        console.warn(`[ai-setup] model-db.json invalid structure at ${dbPath}`);
        continue;
      }
      console.log(`[ai-setup] Loaded model-db from ${dbPath}`);
      return createModelDatabase(data);
    } catch {
    }
  }
  console.warn("[ai-setup] Could not load any model-db.json");
  return null;
}
export {
  LLM_TOML_STARTER,
  createAiStack,
  reloadAiStack
};
