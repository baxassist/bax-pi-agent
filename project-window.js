// Local opt-in project binding. Unknown SDK identity keeps this window readable but
// unrunnable. The durable coordinator never makes the decision from model/provider names.
import {setTimeout as delay} from 'node:timers/promises';
import {connectWorker} from './owner-worker.js';
import {launchOwner, ownerProgram} from './launch-owner.js';
import {prepareNative, reconcileNative} from './native-delivery.js';
import {nativePump} from './native-pump.js';
import {requestExecutor, nativeBranch, sdkExecutor} from './native-route.js';
export class ProjectWindow {
  #controller = new AbortController();
  #pump;
  #worker;
  #route;
  #branch;
  #guard;
  #requestHeaders;
  #proofs = new Set();
  online = false;
  verified = false;
  constructor(pi, ctx, directory, file, config, entry, version, handlers) {
    Object.assign(this, {pi, ctx, directory, file, config, entry, version, handlers});
    this.#branch = nativeBranch(pi, ctx.sessionManager);
  }
  #status(state) {
    if (this.#controller.signal.aborted) return;
    this.online = state === 'ready';
    this.handlers.status(state);
  }
  async start() {
    const signal = this.#controller.signal,
      session = this.ctx.sessionManager.getSessionId(),
      identity = {session_id: session, path: this.ctx.cwd, agent_version: this.version, mode: 'queue'};
    try {
      const program = await ownerProgram(this.entry);
      let misses = 0;
      while (!signal.aborted) {
        let worker, early;
        try {
          worker = await connectWorker(
            this.directory,
            this.config,
            {session, version: this.version},
            () => void this.#pump?.wake(),
            this.handlers.read,
            {
              signal,
              status: (s) => {
                if (worker && this.#worker === worker) this.#status(s);
                else early = s;
              },
              title: () => this.pi.getSessionName(),
              control: this.handlers.control,
              historyState: this.handlers.historyState,
              afterHistory: this.handlers.afterHistory,
              fullWindow: true,
            }
          );
        } catch (e) {
          if (signal.aborted) return;
          if (e.code !== 'missing') {
            this.#status(e.code === 'incompatible' ? 'incompatible' : 'rejected');
            return;
          }
          if (misses++ % 10 === 0) launchOwner(program, this.directory, this.config, identity);
          await delay(Math.min(1000, 100 + misses * 50), undefined, {signal});
          continue;
        }
        if (signal.aborted) {
          worker.close();
          return;
        }
        misses = 0;
        this.#worker = worker;
        if (early) this.#status(early);
        const route = async () => {
          const branch = this.#branch,
            turn = this.handlers.turn(),
            executor = await sdkExecutor(this.config.secret, this.ctx, this.handlers.modelsFile);
          if (
            signal.aborted ||
            this.#worker !== worker ||
            !worker.isCurrent() ||
            branch !== this.#branch ||
            turn !== this.handlers.turn()
          )
            return null;
          const allowed =
            !this.handlers.expectedExecutor || executor === this.handlers.expectedExecutor ? executor : null;
          this.verified = !!allowed;
          return {session, branch, turn, executor: allowed, launchProof: this.handlers.launchProof};
        };
        this.#route = route;
        this.#pump = nativePump(
          this.pi,
          this.ctx.sessionManager,
          worker,
          route,
          () => this.ctx.isIdle() && !this.handlers.blocked(),
          this.file + '.uploads',
          (code) => this.#status(code),
          this.handlers.creationEnabled,
          this.handlers.currentView
        );
        void this.#pump.wake();
        await worker.closed;
        this.#pump = undefined;
        this.#worker = undefined;
        this.verified = false;
        this.#status('offline');
        if (!signal.aborted) await delay(200, undefined, {signal});
      }
    } catch {
      if (!signal.aborted) this.#status('owner_unavailable');
    }
  }
  async recover() {
    const worker = this.#worker,
      route = this.#route;
    if (!worker || !route) return 0;
    const original = await route();
    if (!original?.executor) return 0;
    return reconcileNative(this.ctx.sessionManager, worker, async () => {
      const r = await route();
      return r && r.branch === original.branch && r.executor === original.executor && worker.isCurrent();
    });
  }
  async update(begin) {
    const w = this.#worker;
    if (!w) return false;
    if (begin) {
      const r = await this.#route?.();
      if (!r || r.turn || !this.ctx.isIdle()) return false;
      await w.report(r);
      await this.recover();
      if (w !== this.#worker || this.handlers.turn() || !this.ctx.isIdle()) return false;
    }
    return !!(await w.update(begin));
  }
  async address() {
    const r = this.online && this.verified ? await this.#route?.() : null;
    return r?.executor ? {session: r.session, branch: r.branch, executor: r.executor} : null;
  }
  async executor() {
    return (await this.address())?.executor ?? null;
  }
  async correction(turn) {
    const worker = this.#worker;
    if (!worker || !this.#route || !turn) return null;
    return await prepareNative(
      'correction',
      worker,
      async () => {
        const r = await this.#route?.();
        return r?.turn === turn && !this.ctx.signal?.aborted ? r : null;
      },
      this.file + '.uploads'
    );
  }
  moved() {
    this.#branch = nativeBranch(this.pi, this.ctx.sessionManager, true);
    this.changed();
  }
  changed() {
    void this.#pump?.wake();
  }
  settled(completedTurn) {
    this.#guard = this.#requestHeaders = undefined;
    this.#proofs.clear();
    void this.#pump?.settled(completedTurn);
  }
  offered(details) {
    if (details?.coordinator_receipt || details?.choice_receipt) {
      const next = {branch: details.coordinator_branch, executor: details.coordinator_executor};
      if (this.#guard && (this.#guard.executor !== next.executor || this.#guard.branch !== next.branch))
        this.#guard = {};
      else this.#guard ??= next;
      this.#proofs.add(details.coordinator_receipt ?? details.choice_receipt);
    }
  }
  inspectHeaders(headers, ctx) {
    if (!this.#guard) return;
    // pi runs header hooks in registration order. Check again at the payload hook,
    // after the transport has constructed its client from the final shared headers.
    // Never log, copy or persist the credentials; the SDK owns this object.
    this.#requestHeaders = new WeakRef(headers);
    this.guardRequest(headers, ctx);
  }
  beforePayload(ctx) {
    const headers = this.#requestHeaders?.deref();
    this.#requestHeaders = undefined;
    if (!ctx.signal?.aborted) this.guardRequest(headers, ctx);
  }
  guardRequest(headers, ctx) {
    if (
      this.#guard &&
      (this.#controller.signal.aborted ||
        this.#guard.branch !== this.#branch ||
        !this.#guard.executor ||
        requestExecutor(this.config.secret, ctx, headers) !== this.#guard.executor)
    ) {
      ctx.abort();
      for (const receipt of this.#proofs) this.pi.appendEntry('bax.pi.withheld', {receipt});
      this.#proofs.clear();
      this.live('error', {
        operation: 'turn',
        code: 'executor_changed',
        message: 'Исполнитель изменился. Запрос модели остановлен.',
      });
      ctx.ui.notify('Исполнитель изменился. Запрос модели для задачи Бакса остановлен.', 'warning');
    }
  }
  live(type, fields) {
    return this.#worker?.live(type, fields);
  }
  stop() {
    this.online = this.verified = false;
    this.#requestHeaders = undefined;
    this.#controller.abort();
    this.#pump?.close();
    this.#worker?.close();
  }
}
