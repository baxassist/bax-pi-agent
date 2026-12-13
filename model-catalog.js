const stale = 'Не удалось обновить каталог pi. Показан последний доступный список.';

// A fresh SDK refresh on each open, shared only while the same refresh is in flight.
// A timeout returns a labelled snapshot, not an empty list or a model change.
export function catalogReader(registry, timeoutMS = 7000) {
  let active;
  return () => {
    if (!active) {
      const signal = AbortSignal.timeout(timeoutMS);
      const timeout = new Promise((resolve) => signal.addEventListener('abort', () => resolve(stale), {once: true}));
      const refresh = Promise.resolve().then(() => registry().refresh({signal}))
        .then((r) => r?.aborted || r?.errors?.size || signal.aborted ? stale : undefined)
        .catch(() => stale);
      active = Promise.race([refresh, timeout]);
      void refresh.then(() => { active = undefined; });
    }
    return active;
  };
}
