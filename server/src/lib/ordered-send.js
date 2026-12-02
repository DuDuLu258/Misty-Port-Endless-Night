function orderedSend(send) {
  let pending = Promise.resolve();
  return {
    push(event) {
      pending = pending.then(() => send(event));
      pending.catch(() => void 0);
    },
    settled: () => pending
  };
}
export {
  orderedSend
};
