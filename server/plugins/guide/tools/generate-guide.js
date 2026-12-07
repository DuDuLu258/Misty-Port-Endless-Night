import {
  labelText,
  makeProposal,
  withPendingProposals,
} from "@covel/plugin-handlers-utils";
import { repairGuidePrompts } from "../lib/prompt-repair.js";
import { isCaseReturnAction, canRestartGuidance } from "../../core-quest/lib/wugang-pacing.js";

const KIND_CONFIG = {
  observe: { icon: "eye", color: "blue" },
  ask: { icon: "lightbulb", color: "purple" },
  act: { icon: "zap", color: "green" },
  social: { icon: "user", color: "amber" },
};

/**
 * The kind's name in every language the plugin ships. Only the Badge of the
 * guide block draws it; it picks the player's UI language.
 */
function kindLabel(context, kind) {
  // Each text is a literal: the validator reads them from the source.
  const labels = {
    observe: labelText(context, "Observe"),
    ask: labelText(context, "Ask"),
    act: labelText(context, "Act"),
    social: labelText(context, "Negotiate"),
  };
  return labels[kind];
}

// These are hard bounds against runaway text, in characters, for every
// language. The same sentence takes two to three times as many characters in
// English as in Chinese, so bounds sized for Chinese rejected most English
// calls. The length to aim for is language-specific and is stated in the
// prompt body.
const MAX_SCENE = 80;
const MAX_RECAP = 600;
const MAX_DECISION = 300;
const MAX_PROMPT = 160;

/**
 * A reply written as plain text is its `text`. The model sometimes writes
 * the replies as a list of sentences; each one says what the player would
 * send, which is all a reply needs. It shows without a tag.
 */
function normalizeArguments(input) {
  if (
    input === null ||
    typeof input !== "object" ||
    !Array.isArray(input.prompts)
  )
    return input;
  return {
    ...input,
    prompts: input.prompts.map((prompt) =>
      typeof prompt === "string" ? { text: prompt } : prompt,
    ),
  };
}

export default function ({ tool, z }) {
  // `text` comes first: the model writes the action, then labels it. With
  // `kind` first it picked one of each type and wrote a phrase to fit.
  const promptSchema = z.object({
    text: z
      .string()
      .min(1)
      .max(MAX_PROMPT)
      .describe(
        "One answer to the decision: a short action phrase the player can send as written",
      ),
    kind: z
      .enum(["observe", "ask", "act", "social"])
      .optional()
      .describe(
        "Display tag: the type nearest to the text. Types can repeat: observe/ask/act/social",
      ),
  });

  return tool({
    name: "generate-guide",
    description:
      "Summarize confirmed context and generate scene-specific quick replies. Written to the message namespace; the frontend renders the recap, current decision, and prompt buttons together.",
    parameters: z.preprocess(
      normalizeArguments,
      z.object({
        scene: z
          .string()
          .min(1)
          .max(MAX_SCENE)
          .describe("Title of the current scene or decision point"),
        recap: z
          .string()
          .trim()
          .min(1)
          .max(MAX_RECAP)
          .describe(
            "A 1-3 sentence recap of confirmed facts and stated player intentions, ending at the state where this turn's narrative ends",
          ),
        decision: z
          .string()
          .trim()
          .min(1)
          .max(MAX_DECISION)
          .describe(
            "The one question that the end of this turn's narrative puts to the player",
          ),
        focus: z.object({
          relation: z.enum(["mainline", "sidetrack", "unknown"]),
          progress: z.enum(["advanced", "stalled", "unknown"]),
          topic: z.string().trim().min(1).max(80),
          reason: z.string().trim().min(1).max(160),
        }).optional().describe(
          "For Wugang pacing: classify this turn against eligible main-case objectives, not keyword mentions. Include topic and a factual reason.",
        ),
        // The prompt body asks for 3-4. Six is the bound, like the lengths
        // above: an entry over the target is not worth a rejected call.
        prompts: z
          .array(promptSchema)
          .min(3)
          .max(6)
          .describe(
            "3-4 different answers to the decision. Do not offer what the narrative already completed or answered",
          ),
      }),
    ),
    execute: async (params, context) => {
      const investigation = context.inputSlots?.investigation?.value;
      const pacing = investigation?.pacing;
      if (pacing && !params.focus)
        throw new Error("Wugang requires focus: relation (mainline/sidetrack/unknown), topic and reason. Assess the actual narrative, not name mentions.");
      if (pacing && !params.focus?.progress)
        throw new Error("Wugang focus requires progress: advanced (a completed action or substantive new information), stalled (no progress/repetition/refusal), or unknown. Explain it in reason; changed wording alone is not progress.");
      const ready = context.inputSlots?.caseProgress?.value?.readyObjectives ?? pacing?.readyObjectives ?? [];
      const availableHints = (investigation?.availableHints ?? []).filter(h =>
        !context.inputSlots?.caseProgress || ready.some(o => o.id === h.objectiveId));
      const candidates = repairGuidePrompts(params.prompts, { ...investigation, availableHints });
      if (pacing?.active && ready.length && !candidates.some(p => isCaseReturnAction(p.text, ready, investigation.sceneGate)))
        throw new Error("Side-branch closure needs at least one executable return action for these ready objectives: " + ready.map(o => o.text).join("; ") + ". Use explicit people and objects; do not offer only more detour questions. Correct the prompts and retry.");
      const now = new Date().toISOString();
      // The buttons send plain text. Compare with the PREVIOUS committed menu
      // before this call replaces it; generating another menu is not using it.
      let hintUsed = false;
      if (pacing && investigation.origin === "player" && context.store) {
        const previous = Object.fromEntries((await context.store.listPluginData("message")).map(row => [row.key, row.value]));
        const normalized = text => typeof text === "string" ? text.normalize("NFKC").trim() : "";
        const action = normalized(investigation.playerAction);
        hintUsed = !!action && previous.__turnId !== context.turnId &&
          Array.from({ length: 6 }, (_, i) => normalized(previous[`prompt${i + 1}Text`])).includes(action);
      }
      const prompts = candidates.slice(0, 6).map((prompt) => {
        // A reply without a kind shows without a tag.
        if (!prompt.kind) return { text: prompt.text };
        const config = KIND_CONFIG[prompt.kind] ?? KIND_CONFIG.observe;
        return {
          kind: prompt.kind,
          label: kindLabel(context, prompt.kind),
          icon: config.icon,
          color: config.color,
          text: prompt.text,
        };
      });

      const items = [
        { namespace: "message", key: "__turnId", value: context.turnId },
        { namespace: "message", key: "scene", value: params.scene },
        { namespace: "message", key: "recap", value: params.recap },
        { namespace: "message", key: "decision", value: params.decision },
      ];

      for (let i = 0; i < 6; i += 1) {
        const slot = i + 1;
        const prompt = prompts[i];
        items.push(
          {
            namespace: "message",
            key: `prompt${slot}Text`,
            value: prompt?.text ?? "",
          },
          {
            namespace: "message",
            key: `prompt${slot}Label`,
            value: prompt?.label ?? "",
          },
          {
            namespace: "message",
            key: `prompt${slot}Icon`,
            value: prompt?.icon ?? "",
          },
          {
            namespace: "message",
            key: `prompt${slot}Color`,
            value: prompt?.color ?? "",
          },
        );
      }

      return withPendingProposals(
        {
          scene: params.scene,
          recap: params.recap,
          decision: params.decision,
          ...(params.focus && { focus: params.focus }),
          ...(pacing && { hintUsed }),
          ...(pacing && { guidanceResetAllowed: canRestartGuidance(investigation, hintUsed) }),
          prompts,
        },
        [makeProposal(context, now, "plugin.data.batch", { items })],
      );
    },
  });
}
