import { Ajv } from "ajv";
function createResumeValidator(capacity = 256) {
  const ajv = new Ajv({ allErrors: false, strict: false });
  const cache = /* @__PURE__ */ new Map();
  return (data, schema) => {
    if (!schema || typeof schema !== "object" || Array.isArray(schema))
      return {
        code: "resume_schema_invalid",
        message: "resumeSchema must be a JSON Schema object"
      };
    const key = JSON.stringify(schema);
    let validate = cache.get(key);
    if (!validate) {
      try {
        validate = ajv.compile(schema);
      } catch (error) {
        console.warn(
          "[resume] resumeSchema failed to compile:",
          error instanceof Error ? error.message : String(error)
        );
        return {
          code: "resume_schema_invalid",
          message: "resumeSchema could not be compiled; correct the plugin schema and create a new suspension"
        };
      } finally {
        ajv.removeSchema(schema);
      }
      if (cache.size >= capacity) cache.delete(cache.keys().next().value);
    } else {
      cache.delete(key);
    }
    cache.set(key, validate);
    return validate(data) ? null : {
      code: "resume_data_invalid",
      message: (validate.errors ?? []).map(
        (error) => `${error.instancePath || "$"} ${error.message ?? "invalid"}`
      ).join("; ")
    };
  };
}
const validateResumeData = createResumeValidator();
export {
  createResumeValidator,
  validateResumeData
};
