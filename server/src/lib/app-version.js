import { createRequire } from "node:module";
import { satisfiesHostVersionRange } from "@covel/shared";
const APP_VERSION = process.env.COVEL_APP_VERSION ?? (() => {
  try {
    const require2 = createRequire(import.meta.url);
    return require2("../../package.json").version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
})();
function assertHostVersionInRange(subject, range) {
  if (range && satisfiesHostVersionRange(APP_VERSION, range) === false)
    throw new Error(
      `${subject} needs Covel ${range}; this host runs ${APP_VERSION}`
    );
}
export {
  APP_VERSION,
  assertHostVersionInRange
};
