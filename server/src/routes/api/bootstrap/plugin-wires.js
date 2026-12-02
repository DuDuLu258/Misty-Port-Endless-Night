import {
  registerImageWire,
  registerMusicWire,
  registerSpeechWire,
  registerTextWire,
  registerTranscriptionWire,
  WireAlreadyRegisteredError
} from "@covel/ai-provider";
import { withWireEndpoint } from "./entry-http.js";
import { PluginRegistrationError } from "./plugin-registration-error.js";
function hasWireShape(value, method) {
  return Boolean(value) && typeof value === "object" && typeof value.id === "string" && value.id !== "" && typeof value[method] === "function";
}
function registerNamespaced(pluginId, mod, onRegistered = () => {
}, invoke = async (fn) => fn(), builtin = false) {
  const owner = { pluginId, builtin };
  const call = (args, fn) => invoke(() => withWireEndpoint(pluginId, args[0], fn));
  const groups = [
    { wires: mod.image, method: "generate", register: registerImageWire },
    { wires: mod.speech, method: "synthesize", register: registerSpeechWire },
    {
      wires: mod.transcription,
      method: "transcribe",
      register: registerTranscriptionWire
    },
    { wires: mod.music, method: "compose", register: registerMusicWire }
  ];
  const register = (id, registration) => {
    try {
      onRegistered(registration());
    } catch (err) {
      if (err instanceof WireAlreadyRegisteredError) {
        throw new PluginRegistrationError(
          "registerWires",
          `wire "${id}" is already registered`
        );
      }
      throw err;
    }
  };
  if (mod.text !== void 0 && !Array.isArray(mod.text)) {
    throw new PluginRegistrationError(
      "registerWires",
      "text wires must be an array"
    );
  }
  for (const wire of mod.text ?? []) {
    const candidate = wire;
    if (!hasWireShape(candidate, "generateText") || typeof Reflect.get(candidate, "streamText") !== "function") {
      throw new PluginRegistrationError(
        "registerWires",
        "expected { id: string, generateText: function, streamText: function }"
      );
    }
    const id = `${pluginId}/${wire.id}`;
    register(
      id,
      () => registerTextWire(namespacedTextWire(id, wire, pluginId, call), owner)
    );
  }
  for (const group of groups) {
    if (group.wires !== void 0 && !Array.isArray(group.wires)) {
      throw new PluginRegistrationError(
        "registerWires",
        `${group.method} wires must be an array`
      );
    }
    for (const wire of group.wires ?? []) {
      if (!hasWireShape(wire, group.method)) {
        throw new PluginRegistrationError(
          "registerWires",
          `expected { id: string, ${group.method}: function }`
        );
      }
      const method = Reflect.get(wire, group.method);
      const namespaced = {
        ...wire,
        id: `${pluginId}/${wire.id}`,
        [group.method]: (...args) => call(args, () => Reflect.apply(method, wire, args))
      };
      register(namespaced.id, () => group.register(namespaced, owner));
    }
  }
}
function namespacedTextWire(id, wire, pluginId, call) {
  const { generateObject, listModels } = wire;
  return {
    ...wire,
    id,
    generateText: (...args) => call(args, () => wire.generateText(...args)),
    async *streamText(...args) {
      const stream = await call(args, () => wire.streamText(...args));
      const iterator = stream[Symbol.asyncIterator]();
      let done = false;
      try {
        for (; ; ) {
          const step = await call(args, () => iterator.next());
          if (step.done) {
            done = true;
            return;
          }
          yield step.value;
        }
      } finally {
        if (!done)
          await withWireEndpoint(pluginId, args[0], () => iterator.return?.());
      }
    },
    ...typeof generateObject === "function" ? {
      generateObject: (...args) => call(args, () => Reflect.apply(generateObject, wire, args))
    } : {},
    ...typeof listModels === "function" ? {
      listModels: (...args) => call(args, () => Reflect.apply(listModels, wire, args))
    } : {}
  };
}
export {
  registerNamespaced
};
