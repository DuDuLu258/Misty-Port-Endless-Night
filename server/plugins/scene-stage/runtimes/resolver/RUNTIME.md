---
description: Tracks the current scene and time of day for the visual stage, and rejects scene changes the turn did not authorize.
schedule:
  trigger:
    type: event
    topic: scene.set
io:
  inputs:
    caseTurn:
      from:
        contract: investigation-intent@1
      select: /caseTurn
      required: false
  output:
    contract: scene-stage@1
function: {}
---

Scene Stage's resolver is a deterministic function runtime triggered by `scene.set`. It resolves the current location and time of day against the world's scene registry and publishes `stage/current` for the visual stage to consume. A location with no registry match has no backdrop (`source: "none"`) and the stage falls back to the world image.

**Scene gate (P0).** When the turn's `investigation-intent@1` contract carries `caseTurn.sceneGate`, the resolver also enforces it: a `scene.set` whose location matches a known scene that is not in `sceneGate.allowed` is **not written**. The previous `stage/current` survives and the runtime reports `rejected: "scene-gate"`. Locations that match no known scene (environmental places such as a street) are always allowed, and a turn without `sceneGate` (other worlds, or an upstream skip) is unaffected.

Note: `events[].schema` and `dataSchemas.*.schema` paths resolve relative to the **plugin root** (`plugins/scene-stage/`), not this runtime's directory — see `apps/server/src/routes/api/bootstrap/event-directory.ts` and `apps/server/src/world-data/schema-registry.ts`. Only `handler` and `ui.*` paths resolve relative to this runtime's own directory.
