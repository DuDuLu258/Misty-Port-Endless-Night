---
description: >-
  Registers, advances, and closes quests from each turn's shared fact extraction.
schedule:
  stage: post-turn
io:
  output:
    contract: case-progress@1
  inputs:
    narrative:
      from:
        contract: narrative-engine@1
      select: /narrativeOutput
      required: false
    investigation:
      from:
        runtime: core-quest/investigation
      select: /caseTurn
      required: false
    worldIR:
      from:
        contract: world-ir-provider@1
      accepts: "contract:world-ir@1"
      required: false
function: {}
---

Deterministic quest log. It reads this turn's `quest_change` events from WorldIR. A new quest is created only from an explicit `accepted` event; `progressed`, `completed`, and `failed` events must resolve to a quest already in the log (an exact normalized name, or a unique containment match), so a paraphrased name never creates a duplicate. New objectives come from `objectives`, finished ones from `completedObjectives`, and objective text matching reuses the existing merge rules. In Wugang, the player's authorized action and the narrative's explicit result reconcile authored objectives by ID even when extraction omits the quest event. Other quests follow the extraction signals.
