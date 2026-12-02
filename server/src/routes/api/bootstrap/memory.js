import {
  createMemorySystem
} from "@covel/memory";
import { createMemoryTools } from "@covel/tools";
function createBootstrapMemorySystem(params) {
  const memorySystem = createMemorySystem(params);
  return { memorySystem, tools: createMemoryTools(memorySystem) };
}
export {
  createBootstrapMemorySystem
};
