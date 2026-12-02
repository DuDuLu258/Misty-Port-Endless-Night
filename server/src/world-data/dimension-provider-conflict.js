class DimensionProviderConflictError extends Error {
  constructor(candidates, message = `Several plugins keep world dimensions (${candidates.join(", ")}). Keep one of them and turn the others off.`) {
    super(message);
    this.candidates = candidates;
    this.name = "DimensionProviderConflictError";
  }
  candidates;
  code = "dimension_provider_conflict";
}
function boundDimensionProviderConflict(bound, others) {
  const names = others.map((id) => `"${id}"`).join(", ");
  const one = others.length === 1;
  return new DimensionProviderConflictError(
    [bound, ...others],
    `This session's dimensions belong to "${bound}". ${names} ${one ? "also keeps" : "also keep"} world dimensions and cannot take them over; keep ${one ? "it" : "them"} off.`
  );
}
export {
  DimensionProviderConflictError,
  boundDimensionProviderConflict
};
