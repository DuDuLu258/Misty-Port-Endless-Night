---
version: 0.0.38
displayName: Quest Log
description: >-
  Automatically registers and advances quests from the narrative so goals,
  progress, and rewards stay visible.
tags:
  - "data:world-data"
author:
  name: Covel Contributors
  url: https://github.com/ackness/covel
license: MIT
requires:
  - world-ir-provider@1
contracts:
  case-progress@1:
    schema: ./schemas/case-progress.schema.json
  investigation-intent@1:
    schema: ./schemas/investigation-intent.schema.json
contributes:
  data:
    quests:
      schema: ./schemas/quests.schema.json
      description: >-
        Importable quest records — world packs may preseed main/side quests; the
        quest log advances them by name.
      accepts:
        - quests@1
      authoring:
        title: Starting quests
        hint: >-
          Seed the main quest and, at most, a few side quests. `status` is
          `active`, `completed` or `failed`. Each objective has `text` and
          `done`; give it an `id` so later updates can address it. The quest log
          advances quests by name, so use the quest and giver names that the
          lore uses.
        example: ./examples/quests.json
        source:
          path: data/quests.yaml
    places:
      schema: ./schemas/places.schema.json
      description: >-
        Importable map nodes — the server-side authority for which scenes exist,
        what the narrative may call them, what unlocks them, and which NPCs live
        there. The frontend reads the same records through plugin data so the map
        and the server can no longer disagree.
      accepts:
        - places@1
      authoring:
        title: Map places
        hint: >-
          One record per scene the narrative may enter. `id` is the stable place
          id used by scene descriptors, hint tags and `stage/current.placeId`.
          `aliases` are the names the narrative may write; `unlockAfter` lists
          the quest objective ids that must be done before it is reachable;
          `npcs` lists the resident character ids. Record ids must be lowercase
          kebab-case.
        source:
          path: data/places.yaml
  ui:
    right:
      - ./ui/quest-log-panel.json
    message:
      - ./ui/quest-changes-block.json
  extensions:
    - point: ui.slot@1
      id: summary
      slot: session.summary@1
      order: 20
      watch:
        - quests
---

# Quest Log

Keeps the session's quests. The `log` runtime registers and advances quests from the shared WorldIR extraction without a model call; the `vocabulary` runtime publishes the active quests and their open objectives before extraction so progress is reported under the same names. World packages may preseed main and side quests. This root `PLUGIN.md` is metadata only — executable runtimes live under `runtimes/`.
