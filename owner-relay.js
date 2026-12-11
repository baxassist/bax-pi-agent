// One authenticated relay connection per ProjectOwner, not per attached window. Local
// worker adapters are private. They never get the registration or a raw socket writer.
import {Relay} from './relay.js';

export class OwnerRelay {
  #owner;
  #relay;
  #workers = new Map();
  #online = false;
  #selectionEpoch = 0;
  constructor(owner, config, identity) {
    this.#owner = owner;
    this.#relay = new Relay(
      config,
      {...identity, session_id: owner.list().selected},
      {
        status: (s) => {
          this.#online = s === 'ready';
          for (const {worker} of this.#workers.values()) worker.status(s);
        },
        ready: () => this.#announce(),
        frame: (frame, reply) => this.#onFrame(frame, reply),
      }
    );
  }
  attach(session, worker) {
    const lease = this.#owner.attach(session);
    this.#workers.set(session, {lease, worker});
    if (this.#online) {
      worker.status('ready');
      if (this.#owner.list().selected === session) this.#announce();
    }
    return {
      report: (state) => this.#owner.report(lease, state),
      // Called only at a safe boundary by the addressed worker. Given to this worker only.
      claim: (kind) => this.#owner.claim(lease, kind),
      unconfirmed: (after) => this.#owner.unconfirmed(lease, after),
      settle: (receipt, outcome) => {
        if (!this.#owner.settle(lease, receipt, outcome)) return false;
        if (outcome === 'accepted') this.#relay.send?.('run.received', {session, rid: receipt.client});
        else
          this.#relay.send?.('error', {
            operation: 'run',
            session,
            rid: receipt.client,
            code: 'delivery_rejected',
            delivery: 'rejected',
            message: 'Окно pi отклонило задачу.',
          });
        return true;
      },
      detach: () => {
        this.#owner.detach(lease);
        this.#workers.delete(session);
        if (this.#owner.list().selected === session) this.#announce();
      },
    };
  }
  start() {
    const {selected} = this.#owner.list();
    if (!selected) throw Error('A project owner needs a locally bound conversation');
    this.#relay.identity.session_id = selected;
    this.#relay.start();
  }
  stop() {
    this.#relay.stop();
    this.#online = false;
  }
  #announce(rid) {
    const {selected} = this.#owner.list();
    this.#relay.identity.session_id = selected;
    const row = this.#workers.get(selected);
    this.#relay.send?.('session.changed', {
      session: selected,
      rid,
      title: row?.worker.title || 'Разговор pi',
    });
    this.#relay.send?.('status', {session: selected, state: row ? row.worker.state() : 'offline'});
  }
  async #onFrame(f, reply) {
    const {selected, live} = this.#owner.list();
    const reject = (code, message) =>
      reply('error', {
        session: f.session,
        rid: f.rid,
        operation: f.type,
        code,
        delivery: 'rejected',
        message,
      });
    if (f.type === 'sessions.list') {
      if (f.archived || f.cursor)
        return reject('unsupported', 'Координатор пока показывает только подключённые разговоры.');
      return reply('sessions', {
        selected,
        archived: !!f.archived,
        append: false,
        next_cursor: null,
        items: f.archived
          ? []
          : live.map((session) => {
              const {worker} = this.#workers.get(session);
              return {
                session,
                title: worker.title,
                current: session === selected,
                state: worker.state(),
                archived: false,
              };
            }),
      });
    }
    if (f.type === 'session.select') {
      if (!this.#owner.select(f.expected_session, f.session))
        return reject('stale_selection', 'Разговор изменился или недоступен.');
      this.#selectionEpoch++;
      this.#announce(f.rid);
      return;
    }
    const session = f.session || (f.type === 'subscribe' ? selected : null);
    if (!session || session !== selected)
      return reject('stale_selection', 'Команда относится к другому разговору.');
    const target = this.#workers.get(session);
    if (!target) return reject('agent_offline', 'Выбранное окно pi не подключено.');
    if (f.type === 'run') {
      // The worker validates the wire format and binds ordinary text to the active turn;
      // it must not start a model in prepare(). Then commit before notifying it to pull.
      if (f.voice_job_id || !f.rid || (f.client_id !== undefined && f.client_id !== f.rid))
        return reject(
          'unsupported',
          'Эта версия координатора принимает только адресные текстовые задачи с вложениями.'
        );
      const intent = target.worker.prepare(f);
      if (!intent || intent.payload.client !== f.rid)
        return reject('validation_error', 'Не удалось проверить адрес задачи.');
      const state = this.#owner.enqueue(session, intent.kind, intent.payload);
      if (state === 'queued') {
        target.worker.wake();
        return;
      }
      if (state === 'bound_elsewhere')
        return reply('error', {
          session,
          rid: f.rid,
          operation: 'run',
          code: 'message_queued',
          message: 'Сообщение остаётся в исходной очереди.',
        });
      if (state === 'accepted') return reply('run.received', {session, rid: f.rid});
      if (state === 'uncertain')
        return reply('error', {
          session,
          rid: f.rid,
          operation: 'run',
          code: 'delivery_uncertain',
          delivery: 'unknown',
          message: 'Доставка не подтверждена. Повтор не запущен.',
        });
      return reject(
        state === 'conflict' ? 'idempotency_conflict' : 'delivery_rejected',
        'Задача не передана исполнителю.'
      );
    }
    // Never let an old worker impersonate the newly selected session. The reply closure
    // is also scoped by Relay to the authenticated connection on which f arrived.
    const epoch = this.#selectionEpoch;
    return target.worker.frame({...f, session}, (type, fields) => {
      if (
        this.#workers.get(session) !== target ||
        epoch !== this.#selectionEpoch ||
        this.#owner.list().selected !== session
      )
        return false;
      return reply(type, {...fields, session});
    });
  }
}
