---
description: Checks which main-case objectives the current player input can advance in Wugang, and which hints are usable at the current scene.
schedule:
  stage: pre-turn
io:
  inputs:
    scene:
      from:
        contract: scene-context@1
      select: /scene
      required: false
  output:
    contract: investigation-intent@1
function: {}
---

Resolve permitted main-case actions from the player's current message and settled objectives. The narrator uses the result to keep conversation separate from case progression. The quest log uses the same permission before recording a completed objective.

The optional `scene` input (from `scene-stage`) lets the hint list be filtered by where the player actually is: a hint that says "go to the wharf and ask A Gui" is dropped while the player already stands there, so the guide stops telling the player to travel somewhere they have arrived. When `scene` is missing (other worlds, or before the first scene is set) every hint is kept.

Also reads this plugin's settled pacing state and configured turn limit. Supplies
eligible objectives and a bounded closure directive when side branches overstay.
The directive changes narration/next-action guidance, never the allowed targets.
