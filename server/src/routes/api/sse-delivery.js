const SSE_WRITE_QUEUE_MAX = 256;
const SSE_DELIVERY_DEADLINE_MS = 2e3;
function createBoundedSerialQueue(options) {
  const tasks = [];
  let running = false;
  let closed = false;
  let expired = false;
  let idle;
  let drainTimer;
  function settleIdle() {
    if (!running && tasks.length === 0 || expired) {
      if (drainTimer) clearTimeout(drainTimer);
      drainTimer = void 0;
      idle?.resolve();
      idle = void 0;
    }
  }
  function close() {
    closed = true;
    for (const task of tasks.splice(0)) task.done();
    settleIdle();
  }
  function fail(error) {
    if (expired) return;
    expired = true;
    close();
    options.onError?.(error);
  }
  function pump() {
    if (running || closed) return;
    const task = tasks.shift();
    if (!task) {
      settleIdle();
      return;
    }
    running = true;
    const timer = setTimeout(() => {
      task.done();
      fail(new Error("SSE delivery deadline exceeded"));
    }, SSE_DELIVERY_DEADLINE_MS);
    void Promise.resolve().then(task.run).catch(fail).finally(() => {
      clearTimeout(timer);
      task.done();
      running = false;
      pump();
      settleIdle();
    });
  }
  function add(run, done) {
    if (closed) {
      done();
      return false;
    }
    if (tasks.length + Number(running) >= options.capacity) {
      close();
      done();
      options.onOverflow();
      return false;
    }
    tasks.push({ run, done });
    pump();
    return true;
  }
  return {
    enqueue(task) {
      return add(task, () => {
      });
    },
    // Replay/control writes may await observation; business callbacks only enqueue.
    write(task) {
      return new Promise((resolve) => {
        add(task, resolve);
      });
    },
    close,
    drain() {
      if (expired || !running && tasks.length === 0) return Promise.resolve();
      if (!idle) {
        let resolve;
        const promise = new Promise((r) => {
          resolve = r;
        });
        idle = { promise, resolve };
        drainTimer = setTimeout(
          () => fail(new Error("SSE drain deadline exceeded")),
          SSE_DELIVERY_DEADLINE_MS
        );
      }
      return idle.promise;
    },
    pending() {
      return tasks.length + Number(running);
    }
  };
}
const closes = /* @__PURE__ */ new WeakMap();
function closeSseDelivery(stream) {
  let close = closes.get(stream);
  if (!close) {
    close = closeWithinDeadline(stream);
    closes.set(stream, close);
  }
  return close;
}
async function closeWithinDeadline(stream) {
  let timer;
  try {
    await Promise.race([
      Promise.resolve().then(() => stream.close()).catch(() => stream.abort()),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          stream.abort();
          resolve();
        }, SSE_DELIVERY_DEADLINE_MS);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
export {
  SSE_WRITE_QUEUE_MAX,
  closeSseDelivery,
  createBoundedSerialQueue
};
