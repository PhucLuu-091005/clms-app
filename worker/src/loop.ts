// D4-1: a tick starts `periodMs` after the previous one started; an overrun tick is followed at once, never overlapped.
export function startLoop(tick: () => Promise<void>, periodMs: number) {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let lastOk = 0;
  let current: Promise<void>;
  const run = () => {
    const start = performance.now();
    current = tick().then(
      () => void (lastOk = Date.now()),
      (err) => console.error("tick failed:", err),
    );
    void current.then(() => {
      if (!stopped) timer = setTimeout(run, Math.max(0, periodMs - (performance.now() - start)));
    });
  };
  run();
  return {
    lastOk: () => lastOk,
    stop(): Promise<void> {
      stopped = true;
      clearTimeout(timer);
      return current;
    },
  };
}
