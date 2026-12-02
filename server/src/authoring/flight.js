import { singleFlight } from "../middleware/rate-limit.js";
const worldAuthoringFlight = singleFlight(() => "world-authoring");
export {
  worldAuthoringFlight
};
