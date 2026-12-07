---
description: Checks which main-case objectives the current player input can advance in Wugang.
schedule:
  stage: pre-turn
io:
  output:
    contract: investigation-intent@1
function: {}
---

Resolve permitted main-case actions from the player's current message and settled objectives. The narrator uses the result to keep conversation separate from case progression. The quest log uses the same permission before recording a completed objective.

Also reads this plugin's settled pacing state and configured turn limit. Supplies
eligible objectives and a bounded closure directive when side branches overstay.
The directive changes narration/next-action guidance, never the allowed targets.
