function requestAbortSignal(c) {
  const shutdownSignal = c.get("requestWork")?.signal;
  return shutdownSignal ? AbortSignal.any([c.req.raw.signal, shutdownSignal]) : c.req.raw.signal;
}
function prefixedConsoleLogger(tag) {
  return {
    info: (...args) => console.log(`[${tag}]`, ...args),
    warn: (...args) => console.warn(`[${tag}]`, ...args),
    error: (...args) => console.error(`[${tag}]`, ...args)
  };
}
function sameFileIdentity(a, b) {
  return Boolean(
    a && a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs
  );
}
export {
  prefixedConsoleLogger,
  requestAbortSignal,
  sameFileIdentity
};
