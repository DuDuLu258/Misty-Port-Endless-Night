import { createRpcApprovalGate } from "@covel/approval";
import {
  createPluginRpcRegistry,
  createRpcExecutor
} from "@covel/runtime";
import { resolveI18nText } from "@covel/shared";
function createBootstrapPluginRpc() {
  const rpcRegistry = createPluginRpcRegistry();
  rpcRegistry.registerFrameworkDefault(
    "slash-debug",
    async (_payload, context) => {
      const runtimes = context.environment?.activeRuntimes ?? [];
      const storyModels = runtimes.filter((runtime) => runtime.outputKind === "story").map((runtime) => runtime.model?.resolved ?? runtime.model?.slot).filter((model) => Boolean(model));
      const modelSummary = [...new Set(storyModels)].join(", ") || resolveI18nText({ "zh-CN": "\u9ED8\u8BA4", en: "default" }, context.locale);
      return {
        ok: true,
        message: resolveI18nText(
          {
            "zh-CN": `\u8C03\u8BD5\u4E0A\u4E0B\u6587\u5DF2\u5C31\u7EEA\uFF1A${runtimes.length} \u4E2A\u6D3B\u8DC3 runtime\uFF0Cstory model \u4E3A ${modelSummary}\u3002`,
            en: `Debug context ready: ${runtimes.length} active runtime(s), story model ${modelSummary}.`
          },
          context.locale
        ),
        data: context.environment,
        clientAction: { type: "open-debug" }
      };
    },
    { description: "Open the current session debug view with fresh context" }
  );
  const rpcExecutor = createRpcExecutor({ registry: rpcRegistry });
  const rpcApprovalGate = createRpcApprovalGate();
  return { rpcRegistry, rpcExecutor, rpcApprovalGate };
}
export {
  createBootstrapPluginRpc
};
