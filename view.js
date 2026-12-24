import {randomUUID} from 'node:crypto';

// Snapshot the current control plane, not a second copy of the message history.
export class SessionView {
  epoch = randomUUID();
  revision = 0;
  last = '';
  failures = new Map();
  steps = [];
  start() {
    this.steps = [];
    for (const [id, f] of this.failures) if (f.operation === 'turn') this.failures.delete(id);
  }
  observe(type, fields) {
    if (fields.history_rid) return;
    if (type === 'error' && !['subscribe', 'history'].includes(fields.operation)) {
      const id = fields.rid || fields.error_id || (fields.turn_id
        ? `${fields.operation ?? 'turn'}:${fields.turn_id}:${fields.code}` : randomUUID());
      if (!this.failures.has(id) && this.failures.size >= 32)
        this.failures.delete(this.failures.keys().next().value);
      this.failures.set(id, {
        error_id: id,
        source: 'pi',
        operation: fields.operation ?? 'turn',
        code: fields.code,
        rid: fields.rid,
        turn_id: fields.turn_id,
        delivery: fields.delivery,
        message: fields.message || 'Не удалось выполнить команду pi.',
      });
    }
    if (
      (type === 'run.received' ||
        type === 'voice.accepted' ||
        (type === 'error.resolved' && fields.delivery === 'accepted')) &&
      fields.rid
    )
      this.failures.delete(fields.rid);
  }
  snapshot({state, question, supports, run, queued, canRun}, force = false) {
    const actions = supports.filter(
      (a) =>
        !['files.read.index', 'history.done', 'history.fast.v1', 'attachments', 'session.view', 'run.next'].includes(a) &&
        (a !== 'cancel' || (run && state !== 'ready')) &&
        (a !== 'answer' || question) &&
        (a !== 'session.compact' || state === 'ready') &&
        (a !== 'run' || canRun)
    );
    const value = {
      state,
      turn_id: state === 'ready' ? null : run || null,
      queue: queued,
      steps: this.steps.slice(),
      question: question ?? null,
      actions,
      failures: [...this.failures.values()],
    };
    const key = JSON.stringify(value);
    if (!force && key === this.last) return null;
    this.last = key;
    return {epoch: this.epoch, revision: ++this.revision, ...value};
  }
}
