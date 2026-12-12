// Track only invocations for which THIS runtime holds the native operation and
// its cancellation signal. No pid lookup, process table, command text or output.
import {randomUUID} from 'node:crypto';
const same = (a, b) =>
  a && b && a.session === b.session && a.branch === b.branch && a.executor === b.executor;
export class TerminalTasks {
  #items = new Map();
  #sequence = 0;
  untracked = 0;
  get running() {
    return this.untracked > 0 || [...this.#items.values()].some((r) => r.card.status === 'running');
  }
  list(scope) {
    return [...this.#items.values()].filter((r) => same(r.scope, scope)).map((r) => ({...r.card}));
  }
  operations(scope, native) {
    return {
      exec: async (command, cwd, options) => {
        const task_id = randomUUID(),
          controller = new AbortController();
        let finish;
        const done = new Promise((resolve) => {
          finish = resolve;
        });
        const card = {
          task_id,
          id: scope.session + ':' + task_id,
          session: scope.session,
          description: `Терминал pi №${++this.#sequence}`,
          status: 'running',
          started_at: Date.now() / 1000,
        };
        const row = {scope: {...scope}, card, controller, done};
        const full = this.#items.size >= 64;
        if (full) {
          const old = [...this.#items.values()].find((r) => r.card.status !== 'running');
          if (old) this.#items.delete(old.card.task_id);
          else {
            this.untracked++;
            try {
              return await native.exec(command, cwd, options);
            } finally {
              this.untracked--;
            }
          }
        }
        this.#items.set(task_id, row);
        // Preserve the host's own abort, timeout, cwd, prefix and output callback.
        const signal = options.signal
          ? AbortSignal.any([controller.signal, options.signal])
          : controller.signal;
        try {
          const result = await native.exec(command, cwd, {...options, signal});
          card.status = result.exitCode === 0 ? 'completed' : 'failed';
          return result;
        } catch (e) {
          if (e instanceof Error && e.message === 'aborted' && signal.aborted) {
            card.status = 'stopped';
            if (controller.signal.aborted && !options.signal?.aborted) return {exitCode: 130};
          } else card.status = 'failed';
          throw e;
        } finally {
          card.finished_at = Date.now() / 1000;
          finish();
        }
      },
    };
  }
  async stop(scope, id) {
    const row = this.#items.get(id);
    if (!same(row?.scope, scope) || row.card.status !== 'running') return false;
    row.controller.abort();
    let timer;
    try {
      await Promise.race([
        row.done,
        new Promise((ok) => {
          timer = setTimeout(ok, 3500);
        }),
      ]);
      return row.card.status === 'stopped';
    } finally {
      clearTimeout(timer);
    }
  }
}
