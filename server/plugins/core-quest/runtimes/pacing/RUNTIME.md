---
description: Records settled main-case focus and side-branch residence without another model call.
schedule:
  stage: post-turn
io:
  inputs:
    narrative:
      from:
        contract: narrative-engine@1
      select: /narrativeOutput
    guide:
      from:
        contract: scene-prompts@1
      required: false
    progress:
      from:
        runtime: core-quest/log
      select: /caseProgress
      required: false
function: {}
---

Only settled player turns count. Read the guide's semantic focus assessment and
the deterministic quest log's actual progress. Persist the counter with the turn's
proposals; failed turns and background jobs cannot advance it. A missing guide
assessment is unknown; the pre-turn stalled-progress clock provides a backstop.
