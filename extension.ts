import {createHash, randomUUID} from 'node:crypto';
import {unlink} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {projectLive} from './project-commands.js';
import {ProjectWindow} from './project-window.js';
import {TerminalTasks} from './terminal-tasks.js';
import {ManagedWindows} from './managed-windows.js';
import {ticket, windowProfile, fingerprint} from './managed-admission.js';
import {renameNative} from './native-name.js';
import {OwnerReader} from './owner-reader.js';
import {
  createLocalBashOperations,
  SettingsManager,
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import {getSupportedThinkingLevels} from '@earendil-works/pi-ai/models';
import {Type} from 'typebox';
import manifest from './package.json';
import {Relay} from './relay.js';
import {
  binding,
  bindingFile,
  moveToProject,
  parseRegistration,
  registrationPaste,
  projectBindings,
  save,
  uuid,
} from './registration.js';
import {Voice} from './voice.js';
import {
  deliveredText,
  legacyCollisions,
  materialize,
  message,
  nextPrefix,
  page,
  supports,
  task,
  taskContent,
} from './conversation.js';
import {files} from './project.js';
import {PowerGuard} from './power.js';
import {outputPictures} from './pictures.js';
import {SessionView} from './view.js';
import {catalogReader} from './model-catalog.js';
import {updates} from './updates';

type Reply = (type: string, fields: Record<string, unknown>) => unknown;
const problem = (e: unknown) => (e instanceof Error ? e.message : 'Не удалось обработать данные.');

export default function (pi: ExtensionAPI) {
  let ctx: ExtensionContext,
    session = '',
    file = '',
    link: Relay | undefined;
  let reader: OwnerReader | undefined, project: ProjectWindow | undefined;
  let factory: ManagedWindows | undefined,
    managed: {source: string; executor: string; feed: string; gates: boolean; profile: string} | undefined;
  let managedProof: string | undefined;
  let terminals = new TerminalTasks(),
    nativeShell = false;
  const defaultShell = (c: ExtensionContext) => {
    try {
      const settings = SettingsManager.create(c.cwd, getAgentDir(), {projectTrusted: c.isProjectTrusted()});
      return settings.drainErrors().length === 0 && !settings.getShellPath();
    } catch {
      return false;
    }
  };
  const entryPath = () =>
    pi.getCommands().find((cmd) => cmd.name === 'bax-connect' && cmd.source === 'extension')?.sourceInfo
      ?.path ?? '';
  const connected = () => !!(link?.send || reader?.online || project?.online);
  let compacting = false,
    gates = false,
    cursor = 0;
  let approval: {card: any; finish: (allow: boolean) => void; executor?: string} | undefined;
  const questions = new Map<string, any>(),
    pending = new Set<string>();
  const publications = new Map<string, (result: any) => void>();
  let view = new SessionView(),
    viewEnabled = false,
    reportedState = 'ready',
    lastRun = '';
  const send = (type: string, fields: Record<string, any> = {}) => {
    if (type === 'status' && fields.state) reportedState = fields.state;
    view.observe(type, fields);
    const window = reader ?? project;
    if (
      window &&
      (['delta', 'message', 'done', 'status'].includes(type) || (project && projectLive.includes(type)))
    )
      return window.live(type, fields);
    const sent = link?.send?.(type, {
      session,
      ...(runTrace && fields.turn_id && fields.turn_id === lastRun && {traceparent: runTrace}),
      ...fields,
    });
    if (
      ['status', 'question', 'question.resolved', 'run.received', 'voice.accepted', 'error', 'done'].includes(
        type
      )
    )
      pushView();
    return sent;
  };
  const result = (value: unknown) => ({
    content: [{type: 'text' as const, text: JSON.stringify(value)}],
    details: undefined,
  });
  const state = () => (approval ? 'waiting' : ctx.isIdle() ? 'ready' : 'busy');
  const branch = () => ctx.sessionManager.getBranch();
  const modelID = (m?: {provider: string; id: string}) => (m ? `${m.provider}/${m.id}` : '');
  const voice = new Voice((type: string, data: unknown) => pi.appendEntry(type, data), send);
  let failed = false;
  let identity: {agent: string; install_id: string} | undefined;
  const updater = updates(pi, manifest.version, {
    busy: () =>
      changingModel ||
      !!pendingChoice() ||
      !!approval ||
      !!(pending.size || questions.size || publications.size) ||
      compacting,
    binding: () => (link?.send || project?.online ? identity : undefined),
    reserve: async () => {
      const p = project;
      if (!p) return async () => {};
      if (!(await p.update(true))) return false;
      return () => p.update(false);
    },
    live,
  });
  let changingModel = false;
  let instructions: string[] | undefined,
    relayState = 'не подключён',
    lastReady: string | undefined;
  function instructionSources(options: {contextFiles?: {path: string}[]}) {
    // Only host-supplied source names, never prompt contents, credentials or inferred limits.
    instructions = options.contextFiles?.map((f) => f.path);
  }
  function connectionText() {
    const reasons: Record<string, string> = {
      agent_busy: 'другое окно уже подключено',
      agent_taken: 'агент занят другим разговором',
      key_claimed: 'регистрация закреплена за другой установкой',
      unauthorized: 'регистрация отклонена',
      incompatible: 'работает координатор другой версии или режима; закончите прежнее подключение',
      rejected: 'координатор не принял привязку разговора',
      owner_unavailable: 'не удалось запустить локальный координатор',
      offline: 'нет соединения с релеем',
      connecting: 'подключение к релею',
    };
    return reasons[relayState] ?? relayState;
  }
  type Choice = {
    agent: string;
    install_id: string;
    session: string;
    model: string;
    effort: ReturnType<typeof pi.getThinkingLevel>;
    previous: string;
  };
  const models = () =>
    ctx.scopedModels.length ? ctx.scopedModels.map((s) => s.model) : ctx.modelRegistry.getAvailable();
  function pendingChoice() {
    const e = branch()
      .reverse()
      .find((e) => e.type === 'custom' && e.customType === 'bax.pi.next-model');
    const p = e?.type === 'custom' ? (e.data as Choice | undefined) : undefined;
    return p && p.agent === identity?.agent && p.install_id === identity.install_id && p.session === session
      ? p
      : undefined;
  }
  const freshModelCatalog = catalogReader(() => ctx.modelRegistry);
  function modelSettings(rid?: string, error?: string) {
    const p = pendingChoice();
    return {
      rid,
      error,
      model: p?.model ?? modelID(ctx.model),
      current_model: modelID(ctx.model),
      effort: p?.effort ?? pi.getThinkingLevel(),
      current_effort: pi.getThinkingLevel(),
      pending: !!p,
      models: models().map((m) => ({
        model: modelID(m),
        name: m.name,
        efforts: getSupportedThinkingLevels(m),
        default_effort: getSupportedThinkingLevels(m)[0],
      })),
    };
  }
  async function applyChoice() {
    const p = pendingChoice();
    if (!p || changingModel) return;
    changingModel = true;
    try {
      const m = models().find((m) => modelID(m) === p.model);
      if (
        !m ||
        ![p.previous, p.model].includes(modelID(ctx.model)) ||
        !getSupportedThinkingLevels(m).includes(p.effort)
      )
        return 'Модель изменилась или недоступна. Выберите её заново.';
      if (!(await pi.setModel(m))) return 'Для модели нет доступа.';
      if (pendingChoice() !== p) return 'Разговор изменился. Настройка не подтверждена.';
      pi.setThinkingLevel(p.effort);
      if (modelID(ctx.model) !== p.model || pi.getThinkingLevel() !== p.effort)
        return 'pi не подтвердил выбранную настройку.';
    } catch {
      return 'Не удалось применить модель. Проверьте доступ в pi.';
    } finally {
      if (pendingChoice() === p) pi.appendEntry('bax.pi.next-model', null);
      changingModel = false;
    }
  }
  function stats() {
    const u = ctx.getContextUsage();
    send('stats', {
      model: modelID(ctx.model),
      effort: pi.getThinkingLevel(),
      context: u && {used: u.tokens, max: u.contextWindow},
    });
  }
  const answerIntents = new Map<string, string>();
  function restore() {
    questions.clear();
    answerIntents.clear();
    gates = false;
    voice.restore(branch());
    for (const e of branch())
      if (e.type === 'custom') {
        if (e.customType === 'bax.pi.approvals') gates = e.data === true;
        if (
          e.customType === 'bax.pi.question' &&
          e.data &&
          typeof e.data === 'object' &&
          'question_id' in e.data &&
          typeof e.data.question_id === 'string' &&
          (!(e.data as any).address || (e.data as any).address.session === session)
        )
          questions.set(e.data.question_id, e.data);
        if (e.customType === 'bax.pi.group' && Array.isArray(e.data))
          for (const q of e.data)
            if (uuid.test(q?.question_id) && (!q.address || q.address.session === session))
              questions.set(q.question_id, q);
        if (e.customType === 'bax.pi.group.answer' && typeof (e.data as {id?: string})?.id === 'string')
          questions.delete((e.data as {id: string}).id);
        if (e.customType === 'bax.pi.resolved' && typeof e.data === 'string') questions.delete(e.data);
      }
  }
  const shown = new Set<string>();
  function card(replay = false) {
    const q = approval?.card ?? questions.values().next().value;
    if (q) {
      const {run: _owner, address: _route, ...fields} = q;
      if (send('question', {...fields, replay: replay || shown.has(q.question_id)})) shown.add(q.question_id);
    }
  }
  function resolve(id: string) {
    if (!questions.delete(id)) return false;
    answerIntents.delete(id);
    pi.appendEntry('bax.pi.resolved', id);
    send('question.resolved', {question_id: id, delivery: 'accepted'});
    shown.delete(id);
    card();
    updater.schedule(ctx);
    return true;
  }
  function live() {
    if (!connected()) return;
    const entries = branch();
    if (cursor === entries.length) return;
    const duplicates = legacyCollisions(entries);
    for (let i = cursor; i < entries.length; i++) {
      const row = message(entries[i], i, session, entries[i - 1], duplicates);
      if (row) send('message', row);
    }
    cursor = entries.length;
  }
  let power: PowerGuard | undefined;
  const capabilities = () => [
    ...supports,
    'session.view',
    'power.get',
    ...(power?.supported ? ['power.set'] : []),
  ];
  function snapshot(force = false) {
    const raw = approval?.card ?? questions.values().next().value;
    const q = raw ? {...raw} : null;
    if (q) {
      delete q.run;
      delete q.address;
    }
    return view.snapshot(
      {
        state: reportedState,
        question: q,
        supports: capabilities(),
        run: runId,
        queued: [...pending],
        canRun: !changingModel && !compacting && pending.size < 32,
      },
      force
    );
  }
  function pushView() {
    if (viewEnabled && link?.send) {
      const s = snapshot();
      if (s) link.send('session.view', {session, view: s});
    }
  }
  function selection() {
    send('caps', {mode: 'project', supports: capabilities(), remember: false, voice_jobs: true});
    send('session.changed', {title: pi.getSessionName() || 'Разговор pi'});
    send('status', {state: state()});
    stats();
  }
  function contextHistory(reply: Reply, rid?: string, error?: string) {
    const items = branch()
      .filter((e) => e.type === 'compaction')
      .map((e) => ({
        id: e.id,
        at: Date.parse(e.timestamp) / 1000,
        before: {used: e.tokensBefore, max: ctx.model?.contextWindow},
      }));
    reply('context.history', {session, rid, items, available: true, compacting, error});
  }
  // A pi agent run can span several provider calls. Drafts are offered only at
  // the boundary of the captured run, never put in pi's unaddressed steer queue.
  let cancel: {rid: string; run: string} | undefined;
  let runId = '',
    branchEpoch = 0;
  type Mail = {
    rid: string;
    content: any;
    client?: string;
    answer?: string;
    choiceGuard?: {choice_receipt: string; coordinator_branch: string; coordinator_executor: string};
    run: string;
    model: string;
    size: number;
    proposed?: boolean;
    trace?: string;
  };
  // Store fingerprints, never a second transcript. A native intent without a
  // matching message is indeterminate after restart: never resubmit on a guess.
  const intents = new Map<string, string>();
  const corrections = new Map<string, Mail>(),
    later = new Map<string, Mail>();
  function canHold(size: number) {
    for (const list of [corrections, later]) for (const m of list.values()) size += m.size;
    return size <= 24 * 1024 * 1024;
  }
  let runTrace = '';
  function details(m: Mail) {
    return {
      rid: m.rid,
      traceparent: m.trace,
      digest: intents.get(m.rid),
      ...(m.client && {voice_client: m.client}),
      ...(m.answer && {answer: m.answer}),
      ...m.choiceGuard,
    };
  }
  function discard(
    m: Mail,
    reason = 'Ход изменился до доставки. Сообщение не перенесено в следующую задачу.'
  ) {
    pending.delete(m.rid);
    const digest = intents.get(m.rid);
    if (digest) pi.appendEntry('bax.pi.rejected', {rid: m.rid, digest, reason});
    intents.delete(m.rid);
    if (m.answer) answerIntents.delete(m.answer);
    if (m.client) voice.discard(m.client);
    send('error', {
      operation: m.answer ? 'answer' : 'run',
      rid: m.rid,
      question_id: m.answer,
      delivery: 'rejected',
      code: 'delivery_rejected',
      message: reason,
    });
  }
  function reconcile() {
    if (![...corrections.values()].some((m) => m.proposed)) return;
    for (const e of branch().reverse()) {
      if (e.type !== 'custom_message' || e.customType !== task) continue;
      const rid = (e.details as {rid?: string})?.rid;
      const m = rid && corrections.get(rid);
      if (!m || !m.proposed) continue;
      corrections.delete(m.rid);
      pending.delete(m.rid);
      intents.delete(m.rid);
      if (m.answer) resolve(m.answer);
      if (m.client) voice.start(m.client, m.run);
      else send('run.received', {rid: m.rid});
      if (!corrections.size) break;
    }
  }
  function queued(m: Mail) {
    if (!m.client && !m.answer) send('run.queued', {rid: m.rid, traceparent: m.trace});
  }
  let laterWake: ReturnType<typeof setTimeout> | undefined;
  function wakeLater() {
    if (laterWake || !later.size) return;
    // Native startup may return to idle without agent_settled. Drain only tasks
    // that have been admitted but have never been offered to pi.
    laterWake = setTimeout(() => {
      laterWake = undefined;
      drainLater();
      wakeLater();
    }, 250).unref();
  }
  function drainLater() {
    if (!ctx.isIdle() || runId || changingModel || compacting) return;
    for (const next of later.values()) {
      later.delete(next.rid);
      if (next.model !== modelID(ctx.model)) {
        discard(next, 'Модель изменилась. Сообщение не отправлено.');
        continue;
      }
      try {
        queue(next.rid, next.content, details(next));
        break;
      } catch {
        pending.delete(next.rid);
        intents.delete(next.rid);
        send('error', {operation: 'run', rid: next.rid, code: 'delivery_uncertain', delivery: 'unknown',
          message: 'Не удалось проверить доставку в pi. Повтор не запущен.'});
      }
    }
  }
  function closeRun() {
    reconcile();
    for (const m of corrections.values()) discard(m);
    corrections.clear();
    runId = '';
  }
  function queue(rid: string, content: any, details = {}) {
    pending.add(rid);
    // Native custom message carries the immutable receipt into history without
    // inserting IDs into the prompt or evaluating remote slash commands.
    pi.sendMessage(
      {customType: task, content, display: true, details: {rid, ...details}},
      {triggerTurn: true, deliverAs: 'followUp'}
    );
  }
  async function frame(f: any, reply: any) {
    const respond = (type: string, fields: Record<string, any> = {}) => {
      const sent = reply(type, {session, ...fields});
      if (sent && ['run.received', 'voice.accepted', 'error'].includes(type)) {
        view.observe(type, fields);
        pushView();
      }
      return sent;
    };
    const reject = (text: string, code = 'validation_error') =>
      respond('error', {
        rid: f.rid,
        operation: f.type,
        question_id: f.question_id,
        delivery: 'rejected',
        code,
        message: text,
      });
    if (f.type === 'feed.published') {
      publications.get(f.rid)?.(f);
      return;
    }
    if (f.type === 'error') return;
    if (
      (!['subscribe', 'files.list', 'files.read', 'skills.list', 'power.get', 'power.set'].includes(f.type) ||
        f.session) &&
      f.session !== session
    )
      return reject('Разговор изменился. Откройте его заново.');
    if (f.type === 'subscribe' || f.type === 'history') {
      if (f.type === 'subscribe') {
        viewEnabled = true;
        selection();
      }
      const limit = Number.isSafeInteger(f.limit) ? Math.min(100, Math.max(1, f.limit)) : 50;
      const entries = branch();
      for (const row of page(entries, f.type === 'history' ? f.before : 0, limit, session))
        respond('message', {...row, history_rid: f.rid});
      if (f.type === 'subscribe') {
        cursor = entries.length;
        card(true);
        for (const m of [...later.values(), ...corrections.values()]) queued(m);
      }
      respond('history.done', {history_rid: f.rid, view: snapshot(true)});
      return;
    }
    switch (f.type) {
      case 'run': {
        const next = typeof f.text === 'string' && nextPrefix.test(f.text);
        let content;
        try {
          content = taskContent({...f, text: deliveredText(f.text)});
        } catch (e) {
          return reject(problem(e));
        }
        if (!f.voice_job_id && f.client_id !== undefined && f.client_id !== f.rid)
          return reject('Идентификаторы запроса не совпадают.', 'idempotency_conflict');
        const digest = createHash('sha256')
          .update(
            JSON.stringify([
              identity?.agent,
              session,
              f.rid,
              f.client_id ?? f.rid,
              f.voice_job_id ?? null,
              f.text,
              (f.attachments ?? []).map((a: {mime: string; data: string; name?: string}) => [
                a.mime,
                a.name ?? null,
                a.data,
              ]),
            ])
          )
          .digest('hex');
        const conflict = () =>
          reject('С тем же идентификатором уже отправлены другие данные.', 'idempotency_conflict');
        if (pending.has(f.rid)) {
          if (intents.get(f.rid) !== digest) return conflict();
          const waiting = later.get(f.rid) ?? corrections.get(f.rid);
          if (waiting) queued(waiting);
          return;
        }
        const journal = ctx.sessionManager.getEntries().reverse();
        const receipt = journal.find(
          (e) =>
            e.type === 'custom_message' &&
            e.customType === task &&
            (e.details as {rid?: string})?.rid === f.rid
        );
        if (receipt?.type === 'custom_message') {
          const prior = (receipt.details as {digest?: string}).digest;
          if (prior && prior !== digest) return conflict();
          if (prior && !f.voice_job_id) return respond('run.received', {rid: f.rid});
          if (prior && f.voice_job_id) {
            const bound = voice.lookup(f);
            if (bound.turn_id)
              return respond('voice.accepted', {rid: f.rid, client_id: f.client_id, turn_id: bound.turn_id});
          }
          return respond('error', {
            operation: 'run',
            rid: f.rid,
            code: 'delivery_uncertain',
            delivery: 'unknown',
            message: 'Старая квитанция не позволяет сверить данные. Повтор не запущен.',
          });
        }
        const priorIntent = journal.find(
          (e) =>
            e.type === 'custom' &&
            ['bax.pi.intent', 'bax.pi.rejected'].includes(e.customType) &&
            (e.data as {rid?: string})?.rid === f.rid
        );
        if (priorIntent?.type === 'custom') {
          if ((priorIntent.data as {digest: string}).digest !== digest) return conflict();
          if (priorIntent.customType === 'bax.pi.rejected')
            return reject((priorIntent.data as {reason: string}).reason, 'delivery_rejected');
          return respond('error', {
            operation: 'run',
            rid: f.rid,
            code: 'delivery_uncertain',
            delivery: 'unknown',
            message: 'Запрос уже поступал, но доставка не подтверждена. Повтор не запущен.',
          });
        }
        if (!ctx.model) return reject('Сначала выберите модель в pi.');
        if (pending.size >= 32) return reject('Очередь pi заполнена.');
        const target = runId,
          model = modelID(ctx.model),
          epoch = branchEpoch;
        const size =
          Buffer.byteLength(f.text) +
          (f.attachments ?? []).reduce((sum: number, a: {data: string}) => sum + a.data.length, 0);
        if (changingModel || compacting || (f.voice_job_id && !target && !ctx.isIdle()))
          return reject('pi заканчивает операцию. Сообщение не отправлено.', 'turn_transition');
        if (f.voice_job_id) {
          try {
            if (!voice.admit(f)) return;
          } catch (e) {
            return reject(problem(e));
          }
        }
        const owner = link?.send,
          ownerLink = link;
        pending.add(f.rid);
        intents.set(f.rid, digest);
        try {
          pi.appendEntry('bax.pi.intent', {rid: f.rid, digest});
          const ready = await materialize(content, file + '.uploads');
          if (!owner || owner !== link?.send) {
            pending.delete(f.rid);
            intents.delete(f.rid);
            if (f.voice_job_id && ownerLink === link) voice.discard(f.client_id);
            return;
          }
          const mail: Mail = {
            rid: f.rid,
            content: ready,
            trace:
              typeof f.traceparent === 'string' &&
              /^00-(?!0{32}-)[a-f0-9]{32}-(?!0{16}-)[a-f0-9]{16}-[a-f0-9]{2}$/.test(f.traceparent)
                ? f.traceparent
                : undefined,
            client: f.voice_job_id ? f.client_id : undefined,
            run: target,
            model,
            size,
          };
          if (
            (target && target !== runId) ||
            epoch !== branchEpoch ||
            model !== modelID(ctx.model) ||
            changingModel || compacting ||
            (mail.client && !target && !ctx.isIdle())
          )
            return discard(mail);
          if (target || !ctx.isIdle() || runId || later.size) {
            if (!canHold(size)) return discard(mail, 'Очередь вложений заполнена. Сообщение не отправлено.');
            // No active target at admission: this is a new task, not a late correction.
            const separate = next || !target;
            (separate ? later : corrections).set(mail.rid, mail);
            queued(mail);
            pushView();
            if (separate) wakeLater();
          } else queue(mail.rid, ready, details(mail));
        } catch {
          pending.delete(f.rid);
          intents.delete(f.rid);
          if (f.voice_job_id) voice.discard(f.client_id);
          return reject('Не удалось передать вложение или задачу в pi.');
        }
        return;
      }
      case 'power.get':
      case 'power.set': {
        const guard = power;
        if (!guard) return reject('Разговор не подключён.');
        const settings = f.type === 'power.get' ? guard.status() : await guard.set(f.keep_awake);
        if (power === guard) respond('power.settings', {rid: f.rid, ...settings});
        return;
      }
      case 'voice.status':
        respond('voice.status', voice.lookup(f));
        return;
      case 'session.status.get':
        respond('session.details', {
          rid: f.rid,
          server: 'pi',
          directory: ctx.cwd,
          provider: ctx.model?.provider,
          model: ctx.model?.id,
          effort: pi.getThinkingLevel(),
          thread_name: pi.getSessionName(),
          approval_policy: gates
            ? 'Бакс: однократно для каждого инструмента'
            : 'Дополнительные подтверждения Бакса выключены',
          permissions: 'Права процесса pi. Песочница Codex не поддерживается.',
          instructions,
          unavailable: ['account', 'limits', ...(instructions ? [] : ['instructions'])],
        });
        stats();
        return;
      case 'skills.list':
        respond('skills', {
          rid: f.rid,
          skills: pi
            .getCommands()
            .filter((c) => c.source === 'skill')
            .map((c) => ({name: c.name.replace(/^skill:/, ''), description: c.description})),
        });
        return;
      case 'cancel': {
        const rid = f.rid ?? randomUUID(); // Older mobile clients omit the optional request ID.
        if (f.scope !== 'turn' || !uuid.test(rid)) return reject('Нужны текущий ход и ID запроса отмены.');
        const last = ctx.sessionManager
          .getEntries()
          .reverse()
          .find(
            (e) =>
              e.type === 'custom' &&
              e.customType === 'bax.pi.cancel' &&
              (e.data as {rid?: string})?.rid === rid
          );
        if (last?.type === 'custom') {
          const prior = last.data as {run: string; phase: string};
          // A repeat may refer to another run or a prior process. Never emit a
          // terminal frame for the *current* run and never issue a second abort.
          return respond('status', {
            state: state(),
            rid: f.rid,
            cancel_turn: prior.run,
            cancel_result: prior.phase === 'requested' ? 'unknown' : prior.phase,
          });
        }
        if (!runId || ctx.isIdle() || cancel || (f.expected_turn && f.expected_turn !== runId))
          return reject('Нет такого активного хода или остановка уже запрошена.');
        cancel = {rid, run: runId};
        pi.appendEntry('bax.pi.cancel', {...cancel, phase: 'requested'});
        live();
        ctx.abort();
        return;
      }
      case 'context.get':
        contextHistory(reply, f.rid);
        return;
      case 'session.compact':
        if (!ctx.isIdle() || compacting || f.expected_session !== session)
          return reject('Сжатие сейчас недоступно.');
        compacting = true;
        contextHistory(reply, f.rid);
        ctx.compact({
          onComplete() {
            compacting = false;
            contextHistory(reply, f.rid);
            stats();
            updater.schedule(ctx);
          },
          onError() {
            compacting = false;
            contextHistory(reply, f.rid, 'Не удалось сжать контекст.');
            updater.schedule(ctx);
          },
        });
        return;
      case 'model.get':
      case 'model.set': {
        if (f.type === 'model.get') {
          const catalog_notice = await freshModelCatalog();
          return respond('model.settings', {...modelSettings(f.rid), catalog_notice});
        }
        let error: string | undefined;
        if (f.type === 'model.set') {
          const m = models().find((m) => modelID(m) === f.model);
          if (
            !identity ||
            changingModel ||
            compacting ||
            !m ||
            !getSupportedThinkingLevels(m).includes(f.effort)
          )
            return reject('Модель или уровень рассуждения сейчас недоступны.');
          pi.appendEntry('bax.pi.next-model', {
            ...identity,
            session,
            model: f.model,
            effort: f.effort,
            previous: modelID(ctx.model),
          });
          if (ctx.isIdle() && !runId) error = await applyChoice();
        }
        respond('model.settings', modelSettings(f.rid, error));
        return;
      }
      case 'files.list':
      case 'files.read': {
        const read = f.type === 'files.read';
        if (read && typeof f.path !== 'string') return reject('Нужен путь файла.');
        let data;
        try {
          data = await files(ctx.cwd, read ? f.path : undefined, f.source ?? 'working_tree');
        } catch {
          data = {paths: [], error: 'Индекс Git недоступен.'};
        }
        respond(read ? 'file.text' : 'files', {rid: f.rid, path: f.path, ...data});
        return;
      }
      case 'answer': {
        if (approval?.card.question_id === f.question_id && approval) {
          if (f.remember || !['allow', 'deny'].includes(f.verdict)) return reject('Нужен однократный ответ.');
          approval.finish(f.verdict === 'allow');
          return;
        }
        const q = questions.get(f.question_id);
        // Legacy iOS identifies a choice by its card only. Use that card's own
        // UUID as the stable delivery id; never infer a question from selection.
        if (q && f.rid === undefined) f = {...f, rid: q.question_id};
        if (
          !q ||
          f.verdict !== 'choice' ||
          typeof f.option !== 'string' ||
          !f.option.trim() ||
          f.option.length > 8000 ||
          !uuid.test(f.rid)
        )
          return reject('Нет такого открытого вопроса или ответа.');
        const window = project,
          address = q.address;
        let choiceGuard;
        if (window || address) {
          const route = await window?.address();
          if (
            !route ||
            !address ||
            window !== project ||
            questions.get(q.question_id) !== q ||
            address.session !== session ||
            address.branch !== route.branch ||
            address.executor !== route.executor
          )
            return reject('Вопрос относится к другому окну или исполнителю.', 'stale_question');
          choiceGuard = {
            choice_receipt: randomUUID(),
            coordinator_branch: route.branch,
            coordinator_executor: route.executor,
          };
        }
        if (pending.has(f.rid)) return;
        if (pending.size >= 32) return reject('Очередь pi заполнена.');
        if (runId && q.run !== runId)
          return reject('Вопрос относится к другому ходу. Дождитесь окончания текущей задачи.');
        if (answerIntents.has(q.question_id)) return reject('Ответ уже ожидает доставки.');
        if (!runId && !ctx.isIdle()) return reject('Ход меняется. Ответ не отправлен.');
        let content = `${q.text}\nОтвет: ${f.option}`;
        if (q.group_id) {
          const part = {group: q.group_id, id: q.question_id, index: q.index, content};
          if (
            [...questions.values()].some(
              (other) => other.group_id === q.group_id && other.question_id !== q.question_id
            )
          ) {
            pi.appendEntry('bax.pi.group.answer', part); // also closes exactly this card on restore
            resolve(q.question_id);
            return;
          }
          const previous = branch().flatMap((e) =>
            e.type === 'custom' &&
            e.customType === 'bax.pi.group.answer' &&
            (e.data as typeof part)?.group === q.group_id
              ? [e.data as typeof part]
              : []
          );
          content = [...previous, part]
            .sort((a, b) => a.index - b.index)
            .map((p) => p.content)
            .join('\n\n');
        }
        answerIntents.set(q.question_id, f.rid);
        if (runId) {
          pending.add(f.rid);
          corrections.set(f.rid, {
            rid: f.rid,
            content,
            answer: q.question_id,
            choiceGuard,
            run: runId,
            model: modelID(ctx.model),
            size: Buffer.byteLength(content),
          });
        } else if (ctx.isIdle()) queue(f.rid, content, {answer: q.question_id, ...choiceGuard});
        else return reject('Ход меняется. Ответ не отправлен.');
        return;
      }
      default:
        reject('Эта команда не поддерживается плагином pi.', 'unsupported');
    }
  }
  function invalidateBranch() {
    branchEpoch++;
    lastRun = '';
    viewEnabled = false;
    view = new SessionView();
    cancel = undefined;
    closeRun();
    for (const m of later.values()) discard(m);
    later.clear();
    clearTimeout(laterWake);
    laterWake = undefined;
  }
  function stop() {
    invalidateBranch();
    void power?.close();
    power = undefined;
    factory?.stop();
    factory = undefined;
    project?.stop();
    project = undefined;
    reader?.stop();
    reader = undefined;
    link?.stop();
    link = undefined;
    identity = undefined;
    relayState = 'не подключён';
    lastReady = undefined;
    approval?.finish(false);
    for (const finish of publications.values()) finish({status: 'unknown'});
  }
  function connect(config: ReturnType<typeof parseRegistration> & {install_id: string; mode?: string}) {
    stop();
    identity = {agent: config.agent, install_id: config.install_id};
    relayState = 'connecting';
    cursor = branch().length;
    if (config.mode === 'project' || config.mode === 'history') {
      const entry = pi.getCommands().find((cmd) => cmd.name === 'bax-connect' && cmd.source === 'extension')
        ?.sourceInfo?.path;
      if (config.mode === 'project') {
        const source = managed?.source ?? session,
          bound = identity;
        factory = new ManagedWindows(
          pi,
          ctx,
          entry ?? '',
          getAgentDir(),
          file,
          config,
          () => gates,
          () => project?.executor(),
          () => identity === bound,
          source
        );
        project = new ProjectWindow(pi, ctx, dirname(file), file, config, entry ?? '', manifest.version, {
          creationEnabled: async () => {
            const a = await factory?.abilities();
            return {...a, background: a?.background === true && nativeShell};
          },
          expectedExecutor: managed?.executor,
          launchProof: managedProof,
          afterHistory: () => {
            card(true);
            if (project?.verified) {
              stats();
              send('model.settings', modelSettings());
            }
          },
          control: async (f: any, reply: any) => {
            if (f.type !== 'voice.status' && !(await project?.executor()))
              return reply('error', {
                session,
                rid: f.rid,
                code: 'unverified_worker',
                delivery: 'rejected',
                message: 'Исполнитель не подтверждён.',
              });
            if (f.type === 'background.get' || f.type === 'background.stop') {
              const w = project,
                scope = await w?.address(),
                registry = terminals;
              const available =
                nativeShell && defaultShell(ctx) && !!(await factory?.abilities())?.background;
              if (!scope || project !== w || !available)
                return reply('background', {
                  rid: f.rid,
                  tasks: [],
                  error: 'Учёт терминалов недоступен: исходный обработчик команд pi не подтверждён.',
                });
              if (f.type === 'background.stop' && !(await registry.stop(scope, f.task_id)))
                return reply('background', {
                  rid: f.rid,
                  tasks: registry.list(scope),
                  error: 'Эта операция не подтвердила остановку терминала.',
                });
              if (project !== w || registry !== terminals) return;
              return reply('background', {
                rid: f.rid,
                tasks: registry.list(scope),
                ...(registry.untracked && {error: 'Некоторые терминалы не отслеживаются.'}),
              });
            }
            if (f.type === 'managed.archived') {
              if (
                managedProof &&
                !terminals.running &&
                f.session === session &&
                ctx.isIdle() &&
                !ctx.hasPendingMessages() &&
                !questions.size &&
                !approval &&
                !pending.size
              )
                ctx.shutdown();
              return;
            }
            if (['managed.prepare', 'managed.release', 'managed.abort'].includes(f.type)) {
              const local = factory;
              if (
                !local ||
                !project?.online ||
                f.session !== session ||
                !uuid.test(f.child) ||
                !uuid.test(f.rid)
              )
                throw Error('Нет локального запуска.');
              if (f.type === 'managed.prepare')
                return reply('managed.result', {rid: f.rid, child: f.child, proof: await local.prepare(f)});
              if (f.type === 'managed.release') await local.release(f);
              if (
                f.type === 'managed.abort' &&
                local.pending?.rid === f.rid &&
                local.pending.session === f.child
              )
                local.stop();
              return reply('managed.result', {rid: f.rid, child: f.child});
            }
            if (f.type === 'session.close') {
              if (
                !project?.online ||
                terminals.running ||
                f.session !== session ||
                !ctx.isIdle() ||
                ctx.hasPendingMessages() ||
                runId ||
                approval ||
                questions.size ||
                pending.size ||
                publications.size ||
                changingModel ||
                compacting
              )
                return reply('error', {
                  session: f.session,
                  rid: f.rid,
                  operation: f.type,
                  code: 'busy',
                  delivery: 'rejected',
                  message: 'Разговор работает или ждёт подтверждения.',
                });
              const resumeProfile = await factory?.resumeProfile(managed?.feed ?? '');
              if (
                terminals.running ||
                f.session !== session ||
                !ctx.isIdle() ||
                ctx.hasPendingMessages() ||
                runId ||
                approval ||
                questions.size ||
                pending.size ||
                publications.size ||
                changingModel ||
                compacting
              )
                throw Error('Разговор изменился.');
              return reply('archive.ready', {rid: f.rid, resumeProfile});
            }
            if (f.type === 'session.rename') {
              if (
                !project?.online ||
                f.session !== session ||
                !renameNative(pi, ctx.sessionManager, f.session, f.title)
              )
                return reply('error', {
                  session: f.session,
                  rid: f.rid,
                  operation: f.type,
                  code: 'name_unconfirmed',
                  message: 'Имя не подтверждено в файле pi. Проверьте, что разговор сохранён.',
                });
              return reply('session.renamed', {session, rid: f.rid, title: pi.getSessionName()});
            }
            const open = approval;
            if (
              f.type === 'answer' &&
              f.verdict !== 'choice' &&
              (!open ||
                open.card.question_id !== f.question_id ||
                !open.executor ||
                open.executor !== (await project?.executor()) ||
                open !== approval)
            )
              return reply('error', {
                session,
                rid: f.rid,
                code: 'stale_question',
                delivery: 'rejected',
                message: 'Нет подтверждённого разрешения в этом разговоре.',
              });
            await frame(f, reply);
          },
          modelsFile: join(getAgentDir(), 'models.json'),
          turn: () => runId || null,
          blocked: () => changingModel || compacting || !!approval || !!questions.size,
          status: (s: string) => {
            relayState = s;
            if (s === 'ready') {
              lastReady = new Date().toISOString();
              updater.ready(ctx);
            } else approval?.finish(false);
            ctx.ui.setStatus('bax', `Бакс: ${s === 'ready' ? 'координатор подключён' : connectionText()}`);
          },
          read: (f: any) =>
            page(
              branch(),
              f.type === 'history' ? f.before : 0,
              Number.isSafeInteger(f.limit) ? Math.max(1, Math.min(100, f.limit)) : 50,
              session
            ),
        });
        void project.start();
        return;
      }
      reader = new OwnerReader(
        dirname(file),
        config,
        {path: ctx.cwd, agent_version: manifest.version, session_id: session, mode: 'history'},
        entry ?? '',
        {
          title: () => pi.getSessionName() || `Разговор ${session.slice(0, 8)}`,
          state,
          status: (s: string) => {
            relayState = s;
            if (s === 'ready') lastReady = new Date().toISOString();
            ctx.ui.setStatus('bax', `Бакс: ${s === 'ready' ? 'просмотр подключён' : s}`);
          },
          read: (f: any) =>
            page(
              branch(),
              f.type === 'history' ? f.before : 0,
              Number.isSafeInteger(f.limit) ? Math.min(100, Math.max(1, f.limit)) : 50,
              session
            ),
        }
      );
      void reader.start();
      return;
    }
    power = new PowerGuard(process.platform, () => {
      if (power) send('power.settings', power.status());
    });
    link = new Relay(
      config,
      {session_id: session, path: ctx.cwd, agent_version: manifest.version},
      {
        status(s: string) {
          relayState = s;
          if (s === 'ready') lastReady = new Date().toISOString();
          ctx.ui.setStatus('bax', `Бакс: ${s === 'ready' ? 'на связи' : s}`);
          if (s !== 'ready') {
            void power?.set(false);
            approval?.finish(false);
            for (const finish of publications.values()) finish({status: 'unknown'});
          }
        },
        async ready() {
          selection();
          if (ctx.isIdle() && pendingChoice())
            send('model.settings', modelSettings(undefined, await applyChoice()));
          updater.ready(ctx);
        },
        frame,
      }
    );
    link.start();
  }
  pi.on('session_start', async (_, c) => {
    ctx = c;
    terminals = new TerminalTasks();
    nativeShell = process.argv.includes('--no-extensions') && defaultShell(c);
    session = c.sessionManager.getSessionId();
    restore();
    updater.restore(c);
    if (!c.hasUI) return;
    file = await bindingFile(getAgentDir(), c.cwd, session);
    managed = undefined;
    managedProof = undefined;
    const nonce = process.env.BAX_PI_MANAGED_NONCE;
    delete process.env.BAX_PI_MANAGED_NONCE;
    try {
      const boot = await ticket(getAgentDir(), c.cwd, session, nonce);
      if (boot) {
        const p = await windowProfile(pi, c, entryPath(), getAgentDir(), boot.data.gates, boot.config);
        const prior = await binding(file);
        if (
          (prior && (!boot.resumed || prior.mode !== 'project' || prior.secret !== boot.config.secret)) ||
          (boot.resumed && c.sessionManager.getSessionFile() !== boot.data.path) ||
          boot.data.profile !== fingerprint(boot.config, p) ||
          boot.data.executor !== p.executor
        )
          throw Error();
        managed = boot.data;
        managedProof = nonce ? createHash('sha256').update(nonce).digest('hex') : undefined;
        gates = boot.data.gates;
        connect(boot.config);
        return;
      }
      if (nonce) throw Error();
    } catch {
      c.ui.notify('Параметры управляемого окна изменились. Бакс не подключён.', 'error');
      if (nonce) c.shutdown();
      return;
    }
    const v = await binding(file);
    if (v) connect(v);
  });
  pi.on('session_shutdown', stop);
  pi.on('user_bash', async (e, c) => {
    const w = project,
      registry = terminals;
    if (!w || !nativeShell || e.cwd !== ctx.cwd || !defaultShell(c)) return;
    // Never intercept another extension's execution backend (SSH, sandbox, etc.).
    // The local profile requires native pi with discovery off and only this entry.
    if (!(await factory?.abilities())?.background) return;
    const scope = await w.address();
    if (
      !scope ||
      project !== w ||
      registry !== terminals ||
      c.sessionManager.getSessionId() !== scope.session
    )
      return;
    return {operations: registry.operations(scope, createLocalBashOperations())};
  });
  pi.on('session_tree', () => {
    invalidateBranch();
    approval?.finish(false);
    restore();
    if (managed?.gates) gates = true;
    cursor = branch().length;
    project?.moved();
    if (link?.send) selection();
  });
  pi.on('before_agent_start', (e) => {
    instructionSources(e.systemPromptOptions);
    if (managed?.feed) return {systemPrompt: e.systemPrompt + '\n\n' + managed.feed};
  });
  pi.registerCommand('bax-window-launch', {
    description: 'Разрешить (on) или запретить (off) новые независимые окна этого проекта с телефона',
    async handler(args, c) {
      const f = factory,
        p = project,
        mode = args.trim();
      if (!f || !p || managed || !c.hasUI || !['on', 'off'].includes(mode))
        return c.ui.notify('В исходном проектном окне используйте /bax-window-launch on или off.', 'warning');
      if (
        mode === 'on' &&
        (!(await p.executor()) ||
          !(await c.ui.confirm(
            'Разрешить новые процессы pi для проекта?',
            'Бакс сможет создавать самостоятельные разговоры в этой папке с проверенными настройками этого окна. Выключить: /bax-window-launch off.'
          )))
      )
        return;
      if (f !== factory || p !== project) return;
      try {
        await f.grant(mode === 'on');
        p.changed();
        c.ui.notify(
          mode === 'on'
            ? 'Создание окон разрешено для проверенной конфигурации.'
            : 'Новые запуски запрещены.',
          'info'
        );
      } catch {
        c.ui.notify('Нельзя подтвердить идентичную конфигурацию запуска. Разрешение не выдано.', 'warning');
      }
    },
  });
  let pairingInput = false;
  pi.on('input', async (event, c) => {
    const cfg = registrationPaste(event.text);
    if (cfg === undefined) return {action: 'continue'};
    const handled = {action: 'handled'} as const;
    // Never use a model- or extension-injected prompt as authority to attach a window.
    if (!c.hasUI || !['interactive', 'rpc'].includes(event.source)) return handled;
    if (!cfg || event.images?.length) {
      c.ui.notify(
        'Регистрация не передана модели. Вставьте только строку регистрации и адрес релея.',
        'warning'
      );
      return handled;
    }
    const owner = ctx,
      thread = session,
      target = file;
    const idle = () =>
      owner === ctx &&
      thread === session &&
      target === file &&
      c.sessionManager.getSessionId() === thread &&
      c.isIdle() &&
      !c.hasPendingMessages() &&
      !runId &&
      !approval &&
      !questions.size &&
      !compacting &&
      !changingModel;
    if (pairingInput || !target || !idle()) {
      c.ui.notify('Регистрация не передана модели. Дождитесь свободного разговора.', 'warning');
      return handled;
    }
    pairingInput = true;
    try {
      if (identity || (await binding(target))) {
        c.ui.notify('У разговора уже есть привязка. Она не изменена. Состояние: /bax-status.', 'info');
      } else if (
        idle() &&
        (await c.ui.confirm(
          'Подключить Бакс?',
          `Владелец агента ${cfg.agent} получит историю этой ветки и сможет ставить задачи с правами pi. Релей: ${new URL(cfg.url).origin}`
        ))
      ) {
        if (idle() && !identity && !(await binding(target)) && idle()) {
          const installed = await save(getAgentDir(), target, cfg, () => idle() && !identity);
          if (idle() && !identity) connect(installed);
        }
      }
    } catch {
      c.ui.notify('Не удалось подтвердить подключение. Проверьте /bax-status.', 'error');
    } finally {
      pairingInput = false;
    }
    return handled;
  });
  pi.registerCommand('bax-connect', {
    description: 'Подключить разговор к Баксу (history — просмотр, project — адресная очередь)',
    async handler(args, c) {
      if (!c.hasUI || !file) return;
      if (managed)
        return c.ui.notify('Это управляемое окно. Сначала используйте /bax-disconnect.', 'warning');
      const mode = args.trim();
      if ((mode === 'history' || mode === 'project') && typeof process.getuid !== 'function')
        return c.ui.notify('Просмотр нескольких окон требует системы с Unix-сокетами.', 'warning');
      if (mode && !['history', 'project'].includes(mode))
        return c.ui.notify(
          'Используйте /bax-connect, /bax-connect project или /bax-connect history.',
          'warning'
        );
      if (mode === 'project') {
        const existing = await binding(file);
        if (existing?.mode === 'project')
          return c.ui.notify('Этот разговор уже использует координатор.', 'info');
        if (existing) {
          if (existing.mode) return c.ui.notify('Сначала отключите режим просмотра.', 'warning');
          const origin = identity,
            sourceFile = file,
            sourceSession = session;
          const safe = () =>
            identity === origin &&
            file === sourceFile &&
            session === sourceSession &&
            c.isIdle() &&
            !runId &&
            !pending.size &&
            !corrections.size &&
            !later.size &&
            !questions.size &&
            !approval &&
            !publications.size &&
            !compacting &&
            !changingModel &&
            !c.hasPendingMessages();
          if (!safe())
            return c.ui.notify('Переход невозможен во время работы или при открытом вопросе.', 'warning');
          if (
            !(await c.ui.confirm(
              'Переключить этот разговор на координатор?',
              'Ключ и история останутся прежними. Доступны просмотр и отдельные задачи при подтверждённом исполнителе.'
            ))
          )
            return;
          if (!safe()) return c.ui.notify('Состояние разговора изменилось. Переход отменён.', 'warning');
          connect(await moveToProject(file, existing, safe));
          return;
        }
      }
      instructionSources(c.getSystemPromptOptions());
      const input = await c.ui.input('Вставьте регистрацию и адрес из Бакса (не в чат)');
      if (!input) return;
      let config;
      try {
        config = parseRegistration(input);
      } catch (e) {
        c.ui.notify(problem(e), 'error');
        return;
      }
      if (
        !(await c.ui.confirm(
          'Подключить Бакс?',
          mode === 'history'
            ? `Только просмотр: владелец агента увидит переписку и сможет переключаться между явно подключёнными окнами. Выполнение задач с телефона запрещено. Релей: ${config.url}`
            : mode === 'project'
              ? `Владелец агента сможет выбирать подключённые окна и поручать отдельные задачи с правами pi. Без проверяемого исполнителя доступен только просмотр. Релей: ${config.url}`
              : `Владелец агента получит историю этой ветки и сможет ставить задачи с вашими правами pi. Релей: ${config.url}`
        ))
      )
        return;
      connect(await save(getAgentDir(), file, mode ? {...config, mode} : config));
    },
  });
  pi.registerCommand('bax-attach', {
    description: 'Выбрать регистрацию этого проекта без нового ключа',
    async handler(_, c) {
      if (!c.hasUI || !file) return;
      instructionSources(c.getSystemPromptOptions());
      if (managed) return c.ui.notify('Управляемое окно уже привязано к исходному проекту.', 'info');
      const bindings = await projectBindings(file);
      if (!bindings.length) {
        c.ui.notify('В этой папке пока нет регистрации. Используйте /bax-connect.', 'warning');
        return;
      }
      const labels = bindings.map(
        (v) =>
          `${v.agent} · ${v.mode === 'history' ? 'только просмотр' : v.mode === 'project' ? 'очередь проекта' : 'история и инструменты'}`
      );
      const agent = await c.ui.select('Какому агенту открыть этот разговор?', labels);
      const config = agent && bindings[labels.indexOf(agent)];
      if (config) connect(await save(getAgentDir(), file, config));
    },
  });
  pi.registerCommand('bax-status', {
    description: 'Связь с Баксом без обращения к модели',
    handler: async (_, c) =>
      c.ui.notify(
        `Бакс ${manifest.version} · ${project?.online ? (project.verified ? 'очередь подключена' : 'просмотр: исполнитель не подтверждён') : reader?.online ? 'просмотр подключён' : link?.send ? 'на связи' : 'нет связи'} · ${session}${connected() ? '' : ` · ${connectionText()}`}${lastReady ? ` · последнее соединение ${lastReady}` : ''}`,
        'info'
      ),
  });
  pi.registerCommand('bax-disconnect', {
    description: 'Забыть привязку этого разговора',
    async handler(_, c) {
      if (!file) return;
      const target = project ? file + '.project' : reader ? file + '.history' : file;
      const files = managed
        ? [target, ...['.managed', '.activated', '.claimed', '.resume', '.resuming'].map((s) => file + s)]
        : [target];
      const spawned = !!managedProof;
      managed = undefined;
      managedProof = undefined;
      stop();
      for (const path of files)
        try {
          await unlink(path);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        }
      c.ui.setStatus('bax', undefined);
      if (spawned) c.shutdown();
    },
  });
  pi.registerCommand('bax-answer', {
    description: 'Ответить в терминале на точный открытый вопрос (не разрешение инструмента)',
    async handler(_, c) {
      if (!c.hasUI) return;
      const entries = [...questions.values()],
        owner = identity,
        thread = session;
      if (!entries.length) {
        c.ui.notify('Нет открытых вопросов Бакса.', 'info');
        return;
      }
      const labels = entries.map((q, i) => `${i + 1}. ${q.text}`),
        label = await c.ui.select('Вопрос Бакса', labels);
      if (!label) return;
      const q = entries[labels.indexOf(label)];
      if (!q) return;
      const option = await c.ui.input(q.text, q.options?.join(' / '));
      if (!option?.trim() || owner !== identity || thread !== session || !questions.has(q.question_id))
        return;
      await frame(
        {type: 'answer', session, rid: randomUUID(), question_id: q.question_id, verdict: 'choice', option},
        (type: string, fields: any) => {
          if (type === 'error') c.ui.notify(fields.message, 'error');
        }
      );
    },
  });
  pi.registerCommand('bax-approvals', {
    description: 'Подтверждать каждый инструмент этого разговора с телефона',
    async handler(_, c) {
      if (!c.hasUI) return;
      if (!gates && !link?.send && !(await project?.executor())) {
        c.ui.notify('Сначала подключите Бакс.', 'warning');
        return;
      }
      if (
        await c.ui.confirm(
          'Разрешения Бакса',
          gates
            ? 'Выключить дополнительную проверку?'
            : 'Запрашивать однократное разрешение перед каждым инструментом, кроме инструментов Бакса? Без связи вызов будет заблокирован.'
        )
      ) {
        gates = !gates;
        pi.appendEntry('bax.pi.approvals', gates);
      }
    },
  });
  pi.on('tool_call', async (e, c) => {
    if (!gates || ['bax_status', 'bax_ask', 'bax_resolve_question', 'bax_publish'].includes(e.toolName))
      return;
    const denied = {block: true, reason: 'Бакс не подтвердил вызов инструмента.'};
    const owner = project,
      executor = await owner?.executor();
    if ((!link?.send && !executor) || owner !== project || approval || c.signal?.aborted) return denied;
    const preview = JSON.stringify(e.input);
    if (preview.length > 8000)
      return {block: true, reason: 'Вызов слишком длинный для полной проверки на телефоне.'};
    const q = {
      question_id: randomUUID(),
      kind: 'permission',
      tool: e.toolName,
      text: `Разрешить ${e.toolName}?`,
      input: {preview},
      remember: false,
      options: [],
    };
    const allowed = await new Promise<boolean>((done) => {
      const abort = () => finish(false);
      const timer = setTimeout(abort, 120000);
      function finish(value: boolean) {
        clearTimeout(timer);
        c.signal?.removeEventListener('abort', abort);
        approval = undefined;
        send('question.resolved', {question_id: q.question_id, delivery: 'accepted'});
        send('status', {state: state()});
        shown.delete(q.question_id);
        card();
        done(value);
      }
      approval = {card: q, finish, executor};
      c.signal?.addEventListener('abort', abort, {once: true});
      card();
      send('status', {state: 'waiting'});
    });
    if (!allowed) return denied;
  });
  let guardedWindow: ProjectWindow | undefined,
    proposedVoice: {rid: string; voice_client: string; coordinator_receipt: string; run: string} | undefined;
  function startNativeVoice(rid: string, client: string) {
    if (!runId || !uuid.test(rid) || !uuid.test(client)) return;
    if (voice.admit({rid, client_id: client, voice_job_id: rid})) voice.start(client, runId);
  }
  pi.on('before_provider_headers', (e, c) => guardedWindow?.inspectHeaders(e.headers, c));
  pi.on('before_provider_request', (_e, c) => {
    guardedWindow?.beforePayload(c);
  });
  pi.on('context', (e, c) => {
    const withheld = new Set(
      c.sessionManager
        .getBranch()
        .flatMap((row) =>
          row.type === 'custom' && row.customType === 'bax.pi.withheld' ? [(row.data as any)?.receipt] : []
        )
    );
    if (withheld.size)
      return {
        messages: e.messages.filter(
          (m) =>
            !(
              m.role === 'custom' &&
              m.customType === task &&
              withheld.has((m.details as any)?.coordinator_receipt ?? (m.details as any)?.choice_receipt)
            )
        ),
      };
  });
  pi.on('agent_start', () => {
    lastRun = runId = randomUUID();
    project?.changed();
    runTrace = `00-${randomUUID().replaceAll('-', '')}-${randomUUID().replaceAll('-', '').slice(0, 16)}-01`;
    view.start();
    failed = false;
    send('status', {state: 'busy'});
  });
  let streaming: {message_id: string; turn_id: string; effort: string} | undefined;
  pi.on('message_start', (e) => {
    const m = e.message;
    if (m.role === 'assistant' && identity)
      streaming = {
        message_id: `pi:${session}:a:${randomUUID()}`,
        turn_id: runId,
        effort: pi.getThinkingLevel(),
      };
    if (m.role !== 'custom' || m.customType !== task) return;
    const details = m.details as {rid?: string; answer?: string; voice_client?: string; traceparent?: string};
    if (project && ((m.details as any)?.coordinator_receipt || (m.details as any)?.choice_receipt)) {
      guardedWindow = project;
      project.offered(details);
    }
    if (details?.traceparent) runTrace = details.traceparent;
    if (!details?.rid || !uuid.test(details.rid)) return;
    pending.delete(details.rid);
    intents.delete(details.rid);
    if (details.answer) resolve(details.answer);
    if (details.voice_client && project && (m.details as any)?.coordinator_receipt)
      startNativeVoice(details.rid, details.voice_client);
    else if (details.voice_client) voice.start(details.voice_client, runId || undefined);
    else send('run.received', {rid: details.rid});
  });
  pi.on('message_end', async (e) => {
    if (e.message.role !== 'assistant') return;
    failed = e.message.stopReason === 'error';
    const meta = streaming,
      owner = identity;
    streaming = undefined;
    if (!meta || !owner) return;
    const images = await outputPictures(ctx.cwd, e.message.content);
    if (identity === owner)
      pi.appendEntry('bax.pi.assistant.meta', {
        ...meta,
        timestamp: e.message.timestamp,
        ...(images.length && {images}),
      });
  });
  pi.on('tool_execution_start', (e) => {
    if (runId) {
      view.steps.push({tool: e.toolName, state: 'running', id: e.toolCallId});
      if (view.steps.length > 12) view.steps.shift();
      pushView();
    }
  });
  pi.on('tool_execution_end', (e) => {
    const step = view.steps.find((s) => s.id === e.toolCallId);
    if (step) {
      step.state = e.isError ? 'failed' : 'done';
      pushView();
    }
  });
  pi.on('message_update', (e) => {
    const d = e.assistantMessageEvent;
    if (d.type === 'text_delta')
      send('delta', {
        ...(streaming ?? {message_id: `pi:${session}:a:${e.message.timestamp}`}),
        chunk: d.delta,
      });
  });
  pi.on('turn_start', () => {
    if (proposedVoice) {
      const p = proposedVoice;
      proposedVoice = undefined;
      if (
        runId === p.run &&
        branch().some(
          (e) =>
            e.type === 'custom_message' &&
            e.customType === task &&
            (e.details as any)?.coordinator_receipt === p.coordinator_receipt
        )
      )
        startNativeVoice(p.rid, p.voice_client);
    }
    reconcile();
    live();
  });
  pi.on('turn_end', async (e) => {
    reconcile();
    live();
    if (!runId || e.outcome !== 'completed' || ctx.signal?.aborted) return;
    const drafts = [];
    for (const m of corrections.values()) {
      if (m.proposed || m.run !== runId) continue;
      if (m.model !== modelID(ctx.model) || (m.answer && !questions.has(m.answer))) {
        corrections.delete(m.rid);
        discard(m);
        continue;
      }
      if (m.choiceGuard) {
        const window = project,
          route = await window?.address();
        if (
          !route ||
          window !== project ||
          m.run !== runId ||
          ctx.signal?.aborted ||
          route.branch !== m.choiceGuard.coordinator_branch ||
          route.executor !== m.choiceGuard.coordinator_executor
        ) {
          corrections.delete(m.rid);
          discard(m);
          continue;
        }
        guardedWindow = window;
        window!.offered(m.choiceGuard);
      }
      m.proposed = true;
      drafts.push({
        type: 'custom_message' as const,
        customType: task,
        content: m.content,
        display: true,
        details: details(m),
      });
    }
    if (project) {
      const window = project,
        original = runId;
      const msg = await window.correction(original);
      if (msg && project === window && original === runId && !ctx.signal?.aborted) {
        guardedWindow = window;
        window.offered(msg.details);
        if (msg.details.voice_client)
          proposedVoice = {...msg.details, voice_client: msg.details.voice_client, run: original};
        drafts.push({type: 'custom_message' as const, ...msg});
      }
    }
    if (drafts.length) return {entries: [...e.entries, ...drafts], continue: true};
  });
  pi.on('agent_end', closeRun);
  pi.on('agent_settled', async (e) => {
    live();
    const status = e.aborted ? 'interrupted' : failed ? 'failed' : 'completed';
    if (cancel) {
      pi.appendEntry('bax.pi.cancel', {...cancel, phase: status});
      live();
    }
    if (failed)
      send('error', {
        code: 'provider_error',
        operation: 'turn',
        turn_id: lastRun,
        message: 'pi не получил ответ модели. Проверьте сессию на компьютере.',
      });
    if (project) await project.recover().catch(() => 0);
    proposedVoice = undefined;
    if (!voice.finish(status))
      send('done', {status, turn_id: lastRun, ...(cancel && {turn_id: cancel.run, rid: cancel.rid})});
    cancel = undefined;
    send('status', {state: 'ready'});
    stats();
    if (pendingChoice()) send('model.settings', modelSettings(undefined, await applyChoice()));
    drainLater();
    guardedWindow = undefined;
    project?.settled();
    updater.schedule(ctx);
  });
  pi.on('model_select', () => {
    project?.changed();
    stats();
  });
  pi.on('thinking_level_select', stats);
  pi.registerTool({
    name: 'bax_status',
    label: 'Бакс',
    description: 'Состояние связи именно этого разговора и открытые вопросы.',
    parameters: Type.Object({}),
    async execute() {
      return result({
        connected: connected(),
        readonly: !!reader || (!!project && !project.verified),
        loaded_version: manifest.version,
        connection_state: connectionText(),
        last_connected_at: lastReady,
        thread_id: session,
        caller_thread_id: session,
        async_questions: [...questions.values()].map(({question_id, text}) => ({question_id, text})),
      });
    },
  });
  pi.registerTool({
    name: 'bax_ask',
    label: 'Вопрос в Баксе',
    description: 'Отправить асинхронный вопрос с вариантами на телефон.',
    parameters: Type.Object({
      text: Type.Optional(Type.String({minLength: 1, maxLength: 2000})),
      options: Type.Optional(Type.Array(Type.String({maxLength: 200}), {maxItems: 8})),
      questions: Type.Optional(
        Type.Array(
          Type.Object({
            text: Type.String({minLength: 1, maxLength: 2000}),
            options: Type.Array(Type.String({maxLength: 200}), {maxItems: 8}),
          }),
          {minItems: 1, maxItems: 8}
        )
      ),
    }),
    async execute(_, p) {
      if ((p.questions && (p.text || p.options)) || (!p.questions && !p.text?.trim()))
        throw Error('Нужен вопрос или группа вопросов.');
      const rows = p.questions ?? [{text: p.text!, options: p.options ?? []}],
        group = rows.length > 1 ? randomUUID() : undefined;
      const window = project,
        origin = identity,
        turn = runId,
        address = await window?.address();
      if (
        (!link?.send && (!address || project !== window)) ||
        identity !== origin ||
        runId !== turn ||
        questions.size + rows.length > 16
      )
        throw Error('Нет связи или очередь вопросов заполнена.');
      const cards = rows.map(({text, options}, index) => ({
        text,
        options,
        question_id: randomUUID(),
        kind: 'choice',
        tool: 'bax_ask',
        run: runId,
        ...(address && {address}),
        allow_custom_answer: true,
        ...(group && {group_id: group, index}),
      }));
      pi.appendEntry(group ? 'bax.pi.group' : 'bax.pi.question', group ? cards : cards[0]);
      const first = questions.size === 0;
      for (const q of cards) questions.set(q.question_id, q);
      if (first && !approval) card();
      return result(
        group
          ? {group_id: group, question_ids: cards.map((q) => q.question_id)}
          : {question_id: cards[0].question_id}
      );
    },
  });
  pi.registerTool({
    name: 'bax_resolve_question',
    label: 'Закрыть вопрос',
    description: 'Закрыть только конкретный уже отвеченный или ненужный вопрос, не разрешение.',
    parameters: Type.Object({question_id: Type.String()}),
    async execute(_, p) {
      return result({resolved: resolve(p.question_id)});
    },
  });
  pi.registerTool({
    name: 'bax_publish',
    label: 'Опубликовать в Поток',
    description:
      'Только по явному поручению: отправить текст в Поток Бакса. Для повторной попытки сохранить publication_key.',
    parameters: Type.Object({
      text: Type.String({minLength: 1, maxLength: 8000}),
      publication_key: Type.String({minLength: 1, maxLength: 120}),
    }),
    async execute(_, p) {
      if (!link?.send) throw Error('Бакс не подключён.');
      const rid = randomUUID(),
        turn_id = runId,
        traceparent = runTrace,
        owner = session;
      return result(
        await new Promise((done) => {
          const timer = setTimeout(() => finish({status: 'unknown'}), 10000);
          function finish(v: {
            published?: boolean;
            duplicate?: boolean;
            reason?: string;
            event_id?: string;
            status?: string;
          }) {
            clearTimeout(timer);
            if (!publications.delete(rid)) return;
            const status =
              v.published === true ? 'published' : v.published === false ? 'rejected' : 'unknown';
            const reason = [
              'stream_disabled',
              'publication_key_conflict',
              'invalid_text',
              'invalid_publication_key',
            ].includes(v.reason ?? '')
              ? v.reason
              : undefined;
            if (session === owner)
              pi.appendEntry('bax.pi.feed.receipt', {rid, turn_id, traceparent, status, reason});
            done({
              status,
              reason,
              ...(status === 'published' && {
                published: true,
                duplicate: v.duplicate === true,
                event_id: v.event_id,
              }),
            });
          }
          publications.set(rid, finish);
          if (!send('feed.publish', {rid, turn_id, traceparent, ...p})) finish({status: 'unknown'});
        })
      );
    },
  });
}
