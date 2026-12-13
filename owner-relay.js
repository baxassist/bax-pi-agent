// One authenticated relay connection per ProjectOwner, not per attached window. Local
// worker adapters are private. They never get the registration or a raw socket writer.
import {windowControls, projectLive, windowTitle} from './project-commands.js';
import {uuid} from './registration.js';
import {Relay} from './relay.js';
import {randomUUID} from 'node:crypto';

export class OwnerRelay {
  #owner;
  #relay;
  #workers = new Map();
  #online = false;
  #creating;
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
          if (this.#online && s !== 'ready') this.#selectionEpoch++;
          this.#online = s === 'ready';
          for (const {worker} of this.#workers.values()) worker.status(s);
        },
        ready: () => this.#announce(),
        frame: (frame, reply) => this.#onFrame(frame, reply),
      }
    );
  }
  attach(session, worker) {
    const lease = this.#owner.attach(session),
      permissions = new Set();
    if (worker.nativeNext) this.#nativeProject = true;
    this.#workers.set(session, {lease, worker});
    if (this.#online) {
      worker.status('ready');
      if (this.#owner.list().selected === session) this.#announce();
    }
    return {
      update: (begin) => this.#owner.update(lease, begin),
      report: (state) => {
        const wasVerified = !!lease.route,
          previousCreate = lease.create,
          previousMonitor = lease.monitor;
        lease.create =
          worker.nativeTurns && typeof state.create === 'string' && /^[a-f0-9]{64}$/.test(state.create)
            ? state.create
            : null;
        lease.launchProof = state.launchProof;
        lease.monitor = state.background === true;
        for (const {client} of this.#owner.report(lease, state))
          this.#relay.send?.('error', {
            session,
            rid: this.#owner.voiceBinding(session, client)?.job ?? client,
            operation: 'run',
            code: 'delivery_rejected',
            delivery: 'rejected',
            message: 'Ветка, ход или исполнитель изменились до выдачи. Задача не выполнялась.',
          });
        if (
          this.#nativeProject &&
          this.#online &&
          (wasVerified !== !!lease.route ||
            previousCreate !== lease.create ||
            previousMonitor !== lease.monitor) &&
          (!this.#owner.list().selected || this.#owner.list().selected === session)
        )
          this.#announce();
        if (this.#creating?.child === session && lease.route) this.#creating.arrived();
      },
      live: (type, fields) => {
        if (
          this.#workers.get(session)?.lease !== lease ||
          this.#owner.list().selected !== session ||
          !(this.#historyOnly || worker.nativeNext) ||
          !(
            ['delta', 'message', 'done', 'status'].includes(type) ||
            (worker.nativeTurns && projectLive.includes(type))
          )
        )
          return false;
        if (type === 'question' && fields.kind === 'permission' && uuid.test(fields.question_id))
          permissions.add(fields.question_id);
        if (type === 'question.resolved') permissions.delete(fields.question_id);
        return this.#relay.send?.(type, {...fields, v: 1, type, session});
      },
      // Called only at a safe boundary by the addressed worker. Given to this worker only.
      claim: (kind) => this.#owner.claim(lease, kind),
      unconfirmed: (after) => this.#owner.unconfirmed(lease, after),
      settle: (receipt, outcome) => {
        const voice = this.#owner.voiceBinding(session, receipt.client);
        if (voice && (voice.job !== receipt.voiceJob || !uuid.test(receipt.turn_id))) return false;
        if (!this.#owner.settle(lease, receipt, outcome)) return false;
        if (voice && outcome === 'accepted') {
          this.#relay.send?.('voice.accepted', {
            session,
            rid: voice.job,
            client_id: receipt.client,
            turn_id: receipt.turn_id,
          });
          return true;
        }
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
        // These are one-time grants in the lost process. Close their outstanding UI
        // cards by original address; never let a late button authorize its successor.
        for (const question_id of permissions)
          this.#relay.send?.('question.resolved', {session, question_id, delivery: 'rejected'});
        permissions.clear();
        this.#owner.detach(lease);
        this.#workers.delete(session);
        if (this.#owner.list().selected === session) this.#announce();
      },
    };
  }
  start() {
    const {selected, live} = this.#owner.list();
    if (!live.length) throw Error('A project owner needs a locally bound conversation');
    this.#relay.identity.session_id = selected || live[0];
    this.#relay.start();
  }
  stop() {
    this.#relay.stop();
    this.#online = false;
  }
  #announce(rid) {
    const {selected} = this.#owner.list();
    if (selected) this.#relay.identity.session_id = selected;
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
        supports: [
          'sessions.list',
          'session.select',
          'history',
          ...(verified
            ? [
                'run',
                ...(row.worker.nativeTurns
                  ? [
                      ...windowControls.filter((k) => k !== 'background.stop' || row.lease.monitor),
                      'files.read.index',
                      'attachments',
                    ]
                  : []),
              ]
            : []),
        ],
        live_sessions_only: true,
        window_create: !!(verified && row.lease.create),
        window_archive: [...this.#workers.values()].some((w) => w.worker.nativeTurns && w.lease.route),
        readonly: !verified,
        voice_jobs: !!(verified && row.worker.nativeTurns),
        ...(!verified && {
          readonly_reason: !selected
            ? 'Разговор не выбран. Выберите окно или верните разговор из архива.'
            : row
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
    if (typeof f.type === 'string' && f.type.startsWith('managed.'))
      return reject('unsupported', 'Внутренняя команда окна.');
    const restoreClosed =
      f.type === 'session.select' &&
      f.archived === true &&
      uuid.test(f.session) &&
      !this.#workers.has(f.session);
    if (f.type === 'session.select' && (f.session === 'new' || restoreClosed)) {
      const policy = restoreClosed && this.#owner.launchPolicy(f.session);
      const source = restoreClosed
          ? policy &&
            [...this.#workers.values()].find(
              (w) => w.lease.create === policy && w.lease.route && !this.#owner.archived(w.lease.session)
            )
          : this.#workers.get(selected),
        epoch = this.#selectionEpoch;
      if (
        !this.#nativeProject ||
        !source?.lease.route ||
        !source.lease.create ||
        selected !== f.expected_session ||
        !uuid.test(f.rid) ||
        (f.archived && !restoreClosed) ||
        (f.feed_prompt !== undefined &&
          (typeof f.feed_prompt !== 'string' || Buffer.byteLength(f.feed_prompt) > 8192))
      )
        return reject('unavailable', 'Нет локального разрешения на создание для этого окна.');
      if (this.#creating || live.length >= 8)
        return reject('busy', 'Дождитесь окончания запуска или закройте свободное окно.');
      if (
        this.#owner.rememberCommand(f.rid, [restoreClosed ? 'reopen' : 'create', selected, f.session]) !==
        'new'
      )
        return reject('stale_request', 'Команда создания уже учтена. Проверьте список разговоров.');
      const child = restoreClosed ? f.session : randomUUID(),
        sender = source.lease.session,
        executor = source.lease.route.executor,
        branch = source.lease.route.branch;
      let arrived;
      const arrival = new Promise((resolve) => {
        arrived = resolve;
      });
      this.#creating = {child, arrived};
      const valid = () =>
        this.#online &&
        epoch === this.#selectionEpoch &&
        this.#owner.list().selected === selected &&
        this.#workers.get(sender) === source &&
        source.lease.create &&
        (!restoreClosed || source.lease.create === policy) &&
        source.lease.route?.executor === executor &&
        source.lease.route.branch === branch;
      const control = (type, feed) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(Error()), 14000);
          source.worker.frame(
            {
              type,
              session: sender,
              child,
              rid: f.rid,
              restore: restoreClosed,
              ...(feed !== undefined && {feed}),
            },
            (t, row) => {
              clearTimeout(timer);
              if (t === 'managed.result' && row.child === child && row.rid === f.rid) resolve(row);
              else reject(Error());
            }
          );
        });
      let releaseSent = false,
        deadline;
      try {
        const {proof} = await control('managed.prepare', f.feed_prompt ?? '');
        await Promise.race([
          arrival,
          new Promise((_, no) => {
            deadline = setTimeout(() => no(Error()), 3500);
          }),
        ]);
        const row = this.#workers.get(child);
        if (
          !valid() ||
          typeof proof !== 'string' ||
          row?.lease.launchProof !== proof ||
          row?.lease.route?.executor !== executor ||
          (restoreClosed && !this.#owner.canRestore(row.lease))
        )
          throw Error();
        releaseSent = true;
        await control('managed.release');
        if (
          !valid() ||
          this.#workers.get(child) !== row ||
          row.lease.route?.executor !== executor ||
          !this.#owner.select(selected, child, restoreClosed)
        )
          throw Error();
        this.#creating = undefined;
        this.#selectionEpoch++;
        this.#announce(f.rid);
        return this.#onFrame({type: 'history', session: child, rid: f.rid}, reply);
      } catch {
        source.worker.frame({type: 'managed.abort', session: sender, child, rid: f.rid}, () => false);
        return reply('error', {
          session: f.session,
          operation: f.type,
          rid: f.rid,
          code: releaseSent ? 'delivery_uncertain' : 'unavailable',
          delivery: releaseSent ? 'unknown' : 'rejected',
          message: 'Новый разговор не выбран. Проверьте список; команда не будет повторена.',
        });
      } finally {
        clearTimeout(deadline);
        this.#creating = undefined;
      }
    }
    if (this.#creating && f.session === this.#creating.child)
      return reject('busy', 'Новый разговор ещё не подтверждён.');
    if (f.type === 'sessions.list') {
      if (
        f.archived &&
        !this.#historyOnly &&
        [...this.#workers.values()].some((w) => w.worker.nativeTurns && w.lease.route)
      ) {
        if (f.cursor && !uuid.test(f.cursor))
          return reject('validation_error', 'Некорректная страница архива.');
        const rows = this.#owner.archivePage(f.cursor || '');
        return reply('sessions', {
          selected,
          archived: true,
          append: !!f.cursor,
          next_cursor: rows.length > 50 ? rows[49].session : null,
          items: rows
            .slice(0, 50)
            .map((row) => ({
              session: row.session,
              title: row.title,
              archived: true,
              current: false,
              reopen:
                !!row.policy &&
                [...this.#workers.values()].some(
                  (w) =>
                    w.lease.create === row.policy && w.lease.route && !this.#owner.archived(w.lease.session)
                ),
              state: this.#workers.get(row.session)?.worker.state() || 'offline',
            })),
        });
      }
      if (f.archived || f.cursor)
        return reject('unsupported', 'Координатор пока показывает только подключённые разговоры.');
      return reply('sessions', {
        selected,
        archived: !!f.archived,
        append: false,
        next_cursor: null,
        items: f.archived
          ? []
          : live
              .filter((session) => session !== this.#creating?.child && !this.#owner.archived(session))
              .map((session) => {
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
    if (f.type === 'session.close') {
      const target = this.#workers.get(f.session),
        expected = f.expected_session;
      if (
        this.#historyOnly ||
        !this.#workers.get(selected)?.lease.route ||
        !target?.worker.nativeTurns ||
        !target.lease.route ||
        expected !== selected ||
        !uuid.test(f.rid) ||
        this.#owner.archived(f.session)
      )
        return reject('stale_selection', 'Окно или выбранный разговор изменились.');
      const {branch, executor} = target.lease.route;
      if (this.#owner.rememberCommand(f.rid, ['archive', f.session, expected]) !== 'new')
        return reject('stale_request', 'Команда уже учтена. Проверьте архив.');
      return target.worker.frame(f, (type, fields) => {
        if (this.#workers.get(f.session) !== target || fields.rid !== f.rid) return false;
        if (type === 'error') return reply(type, {...fields, session: f.session});
        if (
          type !== 'archive.ready' ||
          target.lease.route?.branch !== branch ||
          target.lease.route?.executor !== executor ||
          !this.#owner.archive(
            expected,
            target.lease,
            target.worker.title,
            fields.resumeProfile === target.lease.create ? fields.resumeProfile : null
          )
        )
          return reject('busy', 'Архивация не подтверждена: проверьте выбор, ход и доставку.');
        this.#selectionEpoch++;
        this.#announce(f.rid);
        if (fields.resumeProfile)
          target.worker.frame({type: 'managed.archived', session: f.session, rid: f.rid}, () => false);
        return this.#onFrame({type: 'sessions.list'}, reply);
      });
    }
    if (f.type === 'session.rename') {
      const target = this.#workers.get(f.session),
        title = windowTitle(f.title);
      if (
        this.#historyOnly ||
        !this.#workers.get(selected)?.lease.route ||
        !target?.worker.nativeTurns ||
        !target.lease.route
      )
        return reject('unverified_worker', 'Переименование недоступно для этого окна.');
      if (f.expected_session !== selected) return reject('stale_selection', 'Выбранный разговор изменился.');
      if (!title || !uuid.test(f.rid) || f.archived || this.#owner.archived(f.session))
        return reject('validation_error', 'Нужно название из 1–100 символов для открытого разговора.');
      // The named worker (not necessarily the selected one) owns the native name.
      // Never change selection or send a synthetic session.changed as an acknowledgement.
      if (this.#owner.rememberCommand(f.rid, ['rename', f.session, f.expected_session, title]) !== 'new')
        return reject('stale_request', 'Повтор имени не применён. Проверьте каталог.');
      return target.worker.frame({...f, title}, (type, fields) => {
        if (this.#workers.get(f.session) !== target || fields.rid !== f.rid) return false;
        if (type === 'error') return reply(type, {...fields, session: f.session});
        if (type !== 'session.renamed' || fields.title !== title) return false;
        target.worker.title = title;
        reply(type, {session: f.session, rid: f.rid, title});
        return this.#onFrame({type: 'sessions.list'}, reply);
      });
    }
    if (f.type === 'session.select') {
      if (
        f.archived &&
        (this.#historyOnly ||
          !this.#workers.get(f.session)?.worker.nativeTurns ||
          !uuid.test(f.rid) ||
          this.#owner.rememberCommand(f.rid, ['restore', f.session, f.expected_session]) !== 'new')
      )
        return reject('stale_request', 'Возврат сессии не подтверждён.');
      if (!this.#owner.select(f.expected_session, f.session, !!f.archived))
        return reject('stale_selection', 'Разговор изменился или недоступен.');
      this.#selectionEpoch++;
      this.#announce(f.rid);
      if (this.#historyOnly || this.#nativeProject)
        return this.#onFrame({type: 'history', session: f.session, rid: f.rid}, reply);
      return;
    }
    if (f.type === 'subscribe' && !f.session && selected === '' && this.#nativeProject) {
      this.#announce();
      return reply('history.done', {session: '', history_rid: f.rid});
    }
    const session = f.session || (f.type === 'subscribe' ? selected : null);
    const lookup =
      this.#nativeProject && f.type === 'voice.status' && uuid.test(f.rid) && uuid.test(f.client_id);
    if (
      !session ||
      (session !== selected && !lookup) ||
      (f.expected_session !== undefined && f.expected_session !== session)
    )
      return reject('stale_selection', 'Команда относится к другому разговору.');
    if (this.#nativeProject && f.type === 'subscribe') this.#announce();
    if (this.#historyOnly) {
      if (!['subscribe', 'history'].includes(f.type))
        return reject('read_only', 'Включён просмотр разговоров. Команда не выполнялась.');
      if (f.type === 'subscribe') this.#announce();
    }
    const target = this.#workers.get(session);
    if (lookup) {
      const voice = this.#owner.voiceBinding(session, f.client_id);
      if (!voice || !target || voice.state !== 'accepted')
        return reply('voice.status', {
          session,
          rid: f.rid,
          client_id: f.client_id,
          turn_id: '',
          status:
            voice?.state === 'queued'
              ? 'queued'
              : voice?.state === 'uncertain' && target?.lease.voiceClaims.has(f.client_id)
                ? 'awaitingReceipt'
                : 'unknown',
        });
    }
    if (!target) return reject('agent_offline', 'Выбранное окно pi не подключено.');
    if (f.type === 'subscribe' && !this.#historyOnly) {
      for (const rid of this.#owner.queuedText(target.lease)) reply('run.queued', {session, rid});
    }
    if (
      target.worker.nativeTurns &&
      !lookup &&
      !['subscribe', 'history', 'run'].includes(f.type) &&
      (!windowControls.includes(f.type) || !target.lease.route)
    )
      return reject('unsupported', 'Команда недоступна выбранному окну.');
    if (f.type === 'run') {
      // The worker validates the wire format and binds ordinary text to the active turn;
      // it must not start a model in prepare(). Then commit before notifying it to pull.
      if (
        !f.rid ||
        (f.voice_job_id !== undefined
          ? !target.worker.nativeTurns || !uuid.test(f.client_id) || f.voice_job_id !== f.rid
          : f.client_id !== undefined && f.client_id !== f.rid)
      )
        return reject(
          'unsupported',
          'Эта версия координатора принимает только адресные текстовые задачи с вложениями.'
        );
      const intent = target.worker.prepare(f);
      if (target.worker.nativeNext && !target.worker.nativeTurns && intent?.kind === 'correction')
        return reject('unsupported', 'Уточнение текущего хода пока недоступно через координатор.');
      if (!intent || intent.payload.client !== (f.voice_job_id ? f.client_id : f.rid))
        return reject('validation_error', 'Не удалось проверить адрес задачи.');
      const state = this.#owner.enqueue(session, intent.kind, intent.payload);
      if (state === 'updating') return reject('updating', 'Идёт обновление. Задача не принята.');
      if (state === 'queued' || state === 'bound_elsewhere') {
        if (f.voice_job_id) reply('voice.queued', {session, rid: f.rid, client_id: f.client_id});
        else reply('run.queued', {session, rid: f.rid});
        if (state === 'queued') target.worker.wake();
        return;
      }
      if (state === 'accepted' && f.voice_job_id) return this.#onFrame({...f, type: 'voice.status'}, reply);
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
    if (target.worker.nativeTurns && f.type === 'cancel') {
      const turn = target.lease.turn;
      if (!turn || (f.expected_turn !== undefined && f.expected_turn !== turn))
        return reject('stale_turn', 'Исходный ход уже не активен.');
      // Do not let asynchronous validation at the window cancel a later turn.
      f = {...f, expected_turn: turn};
    }
    // Never let an old worker impersonate the newly selected session. The reply closure
    // is also scoped by Relay to the authenticated connection on which f arrived.
    const epoch = this.#selectionEpoch;
    return target.worker.frame({...f, session}, (type, fields) => {
      if (
        (this.#historyOnly && !['message', 'history.done', 'error'].includes(type)) ||
        this.#workers.get(session) !== target ||
        (lookup
          ? type !== 'voice.status' || fields.client_id !== f.client_id || fields.rid !== f.rid
          : epoch !== this.#selectionEpoch || this.#owner.list().selected !== session)
      )
        return false;
      return reply(type, {...fields, v: 1, type, session});
    });
  }
}
