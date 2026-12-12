// One authenticated relay connection per ProjectOwner, not per attached window. Local
// worker adapters are private. They never get the registration or a raw socket writer.
import {Relay} from './relay.js';

export class OwnerRelay {
  #owner;
  #relay;
  #workers = new Map();
  #online = false;
  #selectionEpoch = 0;
  #historyOnly;
  #nativeProject = false;
  constructor(owner, config, {mode, ...identity}) {
    this.#historyOnly = mode === 'history';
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
    if (worker.nativeNext) this.#nativeProject = true;
    this.#workers.set(session, {lease, worker});
    if (this.#online) {
      worker.status('ready');
      if (this.#owner.list().selected === session) this.#announce();
    }
    return {
      report: (state) => {
        const wasVerified = !!lease.route;
        this.#owner.report(lease, state);
        if (
          this.#nativeProject &&
          this.#online &&
          wasVerified !== !!lease.route &&
          this.#owner.list().selected === session
        )
          this.#announce();
      },
      live: (type, fields) => {
        if (
          this.#workers.get(session)?.lease !== lease ||
          this.#owner.list().selected !== session ||
          !this.#historyOnly ||
          !['delta', 'message', 'done', 'status'].includes(type)
        )
          return false;
        return this.#relay.send?.(type, {...fields, v: 1, type, session});
      },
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
    if (this.#historyOnly)
      this.#relay.send?.('caps', {
        mode: 'project',
        supports: ['sessions.list', 'session.select', 'history'],
        live_sessions_only: true,
        readonly: true,
        readonly_reason: row
          ? 'Просмотр подключённых разговоров pi. Задачи выполняются в терминале.'
          : 'Выбранное окно pi закрыто. Выберите другой подключённый разговор.',
      });
    if (this.#nativeProject) {
      const verified = !!(row?.worker.nativeNext && row.lease.route);
      this.#relay.send?.('caps', {
        mode: 'project',
        supports: ['sessions.list', 'session.select', 'history', ...(verified ? ['run'] : [])],
        live_sessions_only: true,
        readonly: !verified,
        ...(!verified && {
          readonly_reason: row
            ? 'Исполнитель выбранного окна не подтверждён. Задачи не принимаются.'
            : 'Выбранное окно pi закрыто. Выберите другой подключённый разговор.',
        }),
      });
    }
    this.#relay.send?.('session.changed', {
      session: selected,
      rid,
      title: row?.worker.title || 'Разговор pi',
    });
    this.#relay.send?.('status', {
      session: selected,
      state: row ? row.worker.state() : this.#historyOnly || this.#nativeProject ? 'ready' : 'offline',
    });
  }
  async #onFrame(f, reply) {
    if (f.type === 'error') return;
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
      if (this.#historyOnly || this.#nativeProject)
        return this.#onFrame({type: 'history', session: f.session, rid: f.rid}, reply);
      return;
    }
    const session = f.session || (f.type === 'subscribe' ? selected : null);
    if (!session || session !== selected)
      return reject('stale_selection', 'Команда относится к другому разговору.');
    if (this.#nativeProject && f.type === 'subscribe') this.#announce();
    if (this.#historyOnly) {
      if (!['subscribe', 'history'].includes(f.type))
        return reject('read_only', 'Включён просмотр разговоров. Команда не выполнялась.');
      if (f.type === 'subscribe') this.#announce();
    }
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
      if (target.worker.nativeNext && intent?.kind === 'correction')
        return reject('unsupported', 'Уточнение текущего хода пока недоступно через координатор.');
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
        (this.#historyOnly && !['message', 'history.done', 'error'].includes(type)) ||
        this.#workers.get(session) !== target ||
        epoch !== this.#selectionEpoch ||
        this.#owner.list().selected !== session
      )
        return false;
      return reply(type, {...fields, v: 1, type, session});
    });
  }
}
