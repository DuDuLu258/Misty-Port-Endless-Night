---
description: Publishes the current scene (place id, display name, resident NPCs) as a turn contract for other plugins.
schedule:
  stage: pre-turn
io:
  output:
    contract: scene-context@1
function: {}
---

Every turn, this function runtime reads `scene-stage`'s own `stage/current` and
publishes it as `scene-context@1` so that other plugins can reason about the
current place **without** reading another plugin's data (plugin data is
per-plugin isolated).

Consumers use it for location-aware decisions, e.g. `core-quest` filters the
action hints it offers by the scene the player is actually standing in, so the
guide never suggests "go to the wharf" while the player is already there.

The value is `{ scene: { id, name, npcs } | null }`:

- `id` is the stable **place id** from the world's place table (`warehouse`,
  `ferry`, …). It is `stage/current.placeId`, which the resolver writes from
  `caseTurn.sceneGate`; fall back to `sceneId` for older records.
- `name` is the display name the narrative wrote.
- `npcs` is the resident-NPC roster for the scene (empty array when the scene
  declares none, or when this is an older save).

`scene` is `null` before the first `scene.set` of a session (the opening turn).
Consumers must treat that as "unknown location" and stay permissive.
