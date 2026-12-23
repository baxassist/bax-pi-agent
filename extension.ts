import {createHash, randomUUID} from 'node:crypto';
import {readdir, stat, unlink, readFile, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {projectLive, windowControls} from './project-commands.js';
import {ProjectWindow} from './project-window.js';
import {TerminalTasks} from './terminal-tasks.js';
import {ManagedWindows} from './managed-windows.js';
import {ticket, windowProfile, fingerprint} from './managed-admission.js';
import {renameNative} from './native-name.js';
import {OwnerReader} from './owner-reader.js';
import {
  createLocalBashOperations,
  SettingsManager,
  SessionManager,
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
  load,
  bindingFile,
  moveToProject,
  parseRegistration,
  registrationPaste,
  projectBindings,
  save,
  uuid,
} from './registration.js';
import {Voice} from './voice.js';
import {assistantMetadata, deliveredChoice, hasUnresolvedIntent, materialize, message, page, supports, task, taskContent, toolStep} from './conversation.js';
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
    const forwarded = window && (['delta', 'message', 'done', 'status'].includes(type) || (project && projectLive.includes(type)));
    const sent = forwarded ? window.live(type, fields) : link?.send?.(type, {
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
  type DirectConfig = ReturnType<typeof parseRegistration> & {install_id: string; mode?: string; title?: string; archived?: boolean};
  let directConfig: DirectConfig | undefined;
  let remoteSessionAction: {type: 'new' | 'select'; archived: boolean; rid: string; expected_session: string; target?: string; feed_prompt?: string} | undefined;
  let selectionReceipt: {rid: string; session: string} | undefined;
  let replacingSession = false;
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
    if (!link?.send && !(project?.online && project.verified)) return;
    // During replacement the old SDK context may already be disposed. Never
    // block history delivery or send the previous conversation's counters.
    let fields;
    try {
      if (ctx.sessionManager.getSessionId() !== session) return;
      const usage = ctx.getContextUsage();
      fields = {
        model: ctx.model && modelID(ctx.model),
        effort: pi.getThinkingLevel(),
        context: usage && {used: usage.tokens, max: usage.contextWindow},
      };
    } catch { return; }
    send('stats', fields);
  }
  const answerIntents = new Map<string, {rid: string; option: string}>();
  function restore() {
    questions.clear();
    answerIntents.clear();
    gates = false;
    voice.restore(branch());
    for (const e of branch()) {
      if (e.type === 'custom_message' && e.customType === task) {
        const answer = (e.details as {answer?: string})?.answer;
        if (answer) questions.delete(answer); // native admission may precede the resolved marker
      }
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
    const metadata = assistantMetadata(entries);
    for (let i = cursor; i < entries.length; i++) {
      const row = message(entries[i], i, session, metadata);
      if (row) send('message', row);
    }
    cursor = entries.length;
  }
  let power: PowerGuard | undefined;
  const capabilities = () => [
    ...supports,
    'sessions.list',
    'session.select', 'session.rename', 'session.close',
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
      const answer = answerIntents.get(q.question_id);
      if (answer && pending.has(answer.rid)) q.answer_queued = true;
    }
    return view.snapshot(
      {
        state: reportedState,
        question: q,
        supports: project ? ['sessions.list','session.select','subscribe','history','run', ...windowControls] : capabilities(),
        run: runId,
        queued: [...pending],
        canRun: pending.size < 32,
      },
      force
    );
  }
  function pushView() {
    if (project?.verified) {
      const s = snapshot();
      if (s) project.live('session.view', {view: s});
    } else if (viewEnabled && link?.send) {
      const s = snapshot();
      if (s) link.send('session.view', {session, view: s});
    }
  }
  function selection() {
    send('caps', {mode: 'project', supports: capabilities(), readonly: false, window_archive: true, remember: false, voice_jobs: true});
    const request = selectionReceipt?.session === session ? selectionReceipt : undefined;
    const acknowledged = send('session.changed', {title: directConfig?.title || 'Разговор pi', ...(request && {rid: request.rid})});
    if (acknowledged && request) {
      selectionReceipt = undefined;
      void unlink(file + '.selection').catch(() => undefined);
    }
    send('status', {state: state()});
    // session.changed clears client counters. Rebuild them even if the user
    // only opens the conversation and never sends another prompt.
    stats();
  }
  function canArchiveWindow() {
    return !terminals.running && ctx.isIdle() && !ctx.hasPendingMessages() && !runId && !settling &&
      !approval && !questions.size && !pending.size && !publications.size && !changingModel && !compacting;
  }
  function replacementIsSafe(c: ExtensionContext) {
    return c.sessionManager.getSessionId() === session && c.isIdle() && !c.hasPendingMessages() &&
      !runId && !pending.size && !later.size && !corrections.size && !questions.size && !approval &&
      !settling && !compacting && !changingModel && !hasUnresolvedIntent(branch()) &&
      ![...voice.jobs.values()].some((job: any) => ['queued', 'inProgress', 'unknown'].includes(job.status));
  }
  function sameBinding(b: any, config: DirectConfig, id: string) {
    return b && !b.mode && b.session_id === id && b.agent === config.agent &&
      b.install_id === config.install_id && b.key_id === config.key_id && b.url === config.url;
  }
  async function sessionItems(archived: boolean) {
    const config = directConfig;
    if (!config || !identity || config.mode) throw Error('Каталог доступен только для текущего прямого подключения pi.');
    const listed = await SessionManager.list(ctx.cwd, ctx.sessionManager.getSessionDir());
    const items = [] as Record<string, unknown>[];
    for (const info of listed) {
      const targetFile = await bindingFile(getAgentDir(), ctx.cwd, info.id);
      const bound = await load(targetFile);
      if (!sameBinding(bound, config, info.id) || (bound.archived === true) !== archived) continue;
      items.push({
        session: info.id,
        title: (bound.title || info.name || (info.messageCount && info.firstMessage) || 'Новый разговор').slice(0, 120),
        updated_at: Math.floor(info.modified.getTime() / 1000),
        entries: info.messageCount,
        current: info.id === session,
        can_archive: !archived && info.id !== session,
        state: info.id === session ? state() : 'ready',
        pending_questions: info.id === session ? questions.size : 0,
        unconfirmed: 0,
        archived,
      });
    }
    if (!archived && !items.some((item) => item.session === session)) items.push({
      session, title: config.title || ctx.sessionManager.getSessionName() || 'Новый разговор', updated_at: Math.floor(Date.now() / 1000),
      entries: branch().length, current: true, can_archive: false, state: state(), pending_questions: questions.size,
      unconfirmed: 0, archived: false,
    });
    items.sort((a, b) => Number(b.updated_at) - Number(a.updated_at));
    return items;
  }
  async function writeSelectionReceipt(targetFile: string, targetSession: string, rid: string) {
    await writeFile(targetFile + '.selection', JSON.stringify({session: targetSession, rid}), {flag: 'wx', mode: 0o600});
  }
  async function readSelectionReceipt(targetFile: string, targetSession: string) {
    const path = targetFile + '.selection';
    let value: any;
    try { value = JSON.parse(await readFile(path, 'utf8')); }
    catch (e: any) { if (e.code === 'ENOENT') return undefined; throw Error('Квитанция выбора сессии повреждена.'); }
    if (value?.session !== targetSession || !uuid.test(value?.rid)) throw Error('Квитанция выбора относится к другой сессии.');
    return {rid: value.rid, session: targetSession};
  }
  async function replaceSession(action: NonNullable<typeof remoteSessionAction>, c: import('@earendil-works/pi-coding-agent').ExtensionCommandContext) {
    const config = directConfig;
    if (!config || config.mode || !identity || action.expected_session !== session || !replacementIsSafe(c))
      throw Error('Разговор или доставка изменились. Новая сессия не создана.');
    if (action.type === 'new') {
      const feed = typeof action.feed_prompt === 'string' ? action.feed_prompt : '';
      if (feed.length > 32000) throw Error('Начальная инструкция агента слишком длинная; новая сессия не создана.');
      const result = await c.newSession({
        async setup(manager) {
          if (feed.trim()) manager.appendCustomEntry('bax.pi.feed-prompt', feed);
          // pi defers persistence until a user/assistant turn. Reopen the native
          // file so that the first turn appends rather than attempting wx again.
          const path = manager.getSessionFile(), header = manager.getHeader();
          if (!path || !header) throw Error('Для новой сессии нужно сохранение истории pi.');
          const lines = [header, ...manager.getEntries()].map(entry => JSON.stringify(entry));
          await writeFile(path, lines.join('\n') + '\n', {flag: 'wx', mode: 0o600});
          manager.setSessionFile(path);
        },
        async withSession(next) {
          const target = next.sessionManager.getSessionId();
          const targetFile = await bindingFile(getAgentDir(), next.cwd, target);
          if (await load(targetFile)) throw Error('Новая сессия уже имеет привязку; переключение остановлено.');
          await save(getAgentDir(), targetFile, {...config, session_id: target, title: undefined, archived: false});
          await writeSelectionReceipt(targetFile, target, action.rid);
          await next.sendUserMessage('/bax-remote-bind', {expandPromptTemplates: true});
        },
      });
      if (result.cancelled) throw Error('pi отменил создание сессии.');
      return;
    }
    const target = action.target;
    if (!target || target === session || !uuid.test(target)) throw Error('Нужен другой точный ID сессии.');
    const targetFile = await bindingFile(getAgentDir(), c.cwd, target);
    const bound = await load(targetFile);
    if (!sameBinding(bound, config, target) || (bound.archived === true) !== action.archived)
      throw Error('Эта сессия не подключена к тому же агенту pi.');
    const path = await SessionManager.findById(c.cwd, target, c.sessionManager.getSessionDir());
    if (!path) throw Error('Сохранённая сессия pi больше недоступна.');
    if (!replacementIsSafe(c) || directConfig !== config) throw Error('Разговор занят или изменился.');
    await writeSelectionReceipt(targetFile, target, action.rid);
    const result = await c.switchSession(path, {
      withSession: async (next) => {
        await next.sendUserMessage('/bax-remote-bind', {expandPromptTemplates: true});
      },
    });
    if (result.cancelled) {
      await unlink(targetFile + '.selection').catch(() => undefined);
      throw Error('pi отменил переключение сессии.');
    }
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
  let settling = false;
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
    // Only an already admitted, not-yet-handed-off item can be drained. This
    // also wakes it if pi's startup failed before emitting agent_settled.
    laterWake = setTimeout(() => {
      laterWake = undefined;
      drainLater();
      wakeLater();
    }, 250).unref();
  }
  function answerCurrent(m: Mail) {
    return !!m.answer && questions.get(m.answer)?.run === m.run && answerIntents.get(m.answer)?.rid === m.rid;
  }
  function discardWaitingAnswers() {
    for (const m of later.values()) {
      if (!m.answer) continue;
      later.delete(m.rid);
      discard(m, 'Задача прервана. Ответ на вопрос не передан.');
    }
  }
  const canDrain = () => ctx.isIdle() && !runId && !settling && !changingModel && !compacting && !ctx.hasPendingMessages();
  let checkingChoice = false;
  async function drainLater() {
    if (checkingChoice || !canDrain()) return;
    for (const next of later.values()) {
      // A project may change credentials or move its branch while waiting.
      // Keep the item visible to invalidation until the async route check ends.
      if (next.choiceGuard) {
        const window = project;
        checkingChoice = true;
        const route = await window?.address().catch(() => null);
        checkingChoice = false;
        if (later.get(next.rid) !== next || !canDrain()) return;
        if (!route || window !== project || route.session !== session ||
            route.branch !== next.choiceGuard.coordinator_branch || route.executor !== next.choiceGuard.coordinator_executor) {
          later.delete(next.rid);
          discard(next, 'Окно или исполнитель изменились. Ответ не передан.');
          continue;
        }
      }
      later.delete(next.rid);
      if (next.answer && !answerCurrent(next)) {
        discard(next, 'Вопрос изменился. Ответ не передан.');
        continue;
      }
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
        send('error', {operation: next.answer ? 'answer' : 'run', question_id: next.answer,
          rid: next.rid, code: 'delivery_uncertain', delivery: 'unknown',
          message: 'Не удалось проверить доставку в pi. Повтор не запущен.'});
      }
    }
  }
  function closeRun(completed = false) {
    reconcile();
    for (const m of corrections.values()) {
      // A regular message may arrive after the final turn_end hook. Only move
      // mail never handed to pi. A late choice keeps its original question
      // and cannot leave the queue until agent_settled confirms success.
      if (completed && !m.proposed && (!m.answer || answerCurrent(m))) later.set(m.rid, m);
      else discard(m);
    }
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
  async function frame(f: any, reply: any): Promise<any> {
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
        ...(['session.rename','session.select','session.close'].includes(f.type) && typeof f.session === 'string' && {session:f.session}),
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
    const selectCurrent = ['session.select', 'session.rename', 'session.close'].includes(f.type);
    if (selectCurrent && f.expected_session !== session) return reject('Разговор изменился. Обновите список.');
    if (selectCurrent && (typeof f.rid !== 'string' || typeof f.session !== 'string' ||
        ((f.type === 'session.select' || 'archived' in f) && typeof f.archived !== 'boolean')))
      return reject('Некорректный адрес запроса или признак архива.');
    if (replacingSession && ['session.rename','session.close','run','model.set','session.compact'].includes(f.type))
      return reject('Дождитесь завершения переключения.');
    const listCurrent = f.type === 'sessions.list' && (!f.session || f.session === session);
    if (
      !selectCurrent && !listCurrent &&
      ((!['subscribe', 'files.list', 'files.read', 'skills.list', 'power.get', 'power.set'].includes(f.type) || f.session) &&
        f.session !== session)
    ) return reject('Разговор изменился. Откройте его заново.');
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
        // Only this subscriber should receive the pending prefix, not every
        // open client, an older page or an unaddressed legacy reader.
        if (f.rid && streaming && prefix) respond('delta', {...streaming, history_rid: f.rid, chunk: prefix});
        card(true);
        for (const m of [...later.values(), ...corrections.values()]) queued(m);
      }
      respond('history.done', {history_rid: f.rid, view: snapshot(true)});
      return;
    }
    switch (f.type) {
      case 'sessions.list': {
        if (!directConfig || (f.rid !== undefined && (typeof f.rid !== 'string' || !uuid.test(f.rid)))) return reject('Каталог сессий недоступен.');
        if (typeof f.archived !== 'boolean') return reject('Не указан вид списка сессий.');
        if (f.cursor !== undefined && (typeof f.cursor !== 'string' || !/^[1-9]\d*$/.test(f.cursor))) return reject('Курсор списка сессий неверен.');
        try {
          const archived = f.archived;
          const rows = await sessionItems(archived);
          const offset = Number(f.cursor ?? 0);
          if (!Number.isSafeInteger(offset) || offset < 0 || offset > rows.length) return reject('Курсор списка сессий неверен.');
          const items = rows.slice(offset, offset + 50);
          respond('sessions', {rid: f.rid, items, archived,
            next_cursor: offset + items.length < rows.length ? String(offset + items.length) : null,
            append: offset > 0, selected: session});
        } catch (e) { reject(problem(e)); }
        return;
      }
      case 'session.rename':
      case 'session.close': {
        const config = directConfig, closing = f.type === 'session.close';
        if (!config || !uuid.test(f.rid) || !uuid.test(f.session)) return reject('Нужен точный ID сессии.');
        if (closing && f.session === session) return reject('Сначала переключитесь на другую сессию, затем отправьте эту в архив.');
        const title = typeof f.title === 'string' ? f.title.trim() : '';
        if (!closing && (!title || Array.from(title).length > 100 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(f.title))) return reject('Укажите название до 100 символов в одну строку.');
        replacingSession = true;
        try {
          const path = await bindingFile(getAgentDir(), ctx.cwd, f.session);
          const bound = await load(path);
          if (!sameBinding(bound, config, f.session) || directConfig !== config ||
              (bound.archived === true) !== (f.archived === true) || (closing && bound.archived))
            return reject('Сессия недоступна. Обновите список.');
          const updated = await save(getAgentDir(), path, closing ? {...bound, archived:true} : {...bound, title});
          if (f.session === session) directConfig = updated;
          if (!closing) respond('session.renamed', {session:f.session, rid:f.rid, title});
          else respond('session.changed', {rid:f.rid, title:config.title || 'Разговор pi'});
        } catch (e) { return reject(problem(e)); }
        finally { replacingSession = false; }
        return frame({type:'sessions.list', archived:f.archived === true}, reply);
      }
      case 'session.select': {
        if (!directConfig || directConfig.mode || !identity || (f.session === 'new' && f.archived === true) || !uuid.test(f.rid))
          return reject('Управление сессиями доступно только текущему прямому разговору pi.');
        if (replacingSession) return remoteSessionAction?.rid === f.rid ? undefined : reject('Дождитесь подтверждения текущего переключения.');
        if (f.session !== 'new' && (typeof f.session !== 'string' || !uuid.test(f.session)))
          return reject('Нужен точный ID сессии pi.');
        replacingSession = true;
        remoteSessionAction = {type: f.session === 'new' ? 'new' : 'select', rid: f.rid,
          expected_session: session, archived: f.archived === true, target: f.session === 'new' ? undefined : f.session,
          feed_prompt: typeof f.feed_prompt === 'string' ? f.feed_prompt : undefined};
        try { pi.sendUserMessage('/bax-remote-session', {expandPromptTemplates: true}); }
        catch (e) {
          remoteSessionAction = undefined; replacingSession = false;
          return reject(problem(e));
        }
        return;
      }
      case 'run': {
        const next = f.intent === 'next';
        if (('intent' in f || 'expected_turn' in f) &&
            (!next || typeof f.expected_turn !== 'string' || !f.expected_turn.trim()))
          return reject('Нужны способ отправки и идентификатор хода.');
        let content;
        try {
          content = taskContent(f);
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
              ...(next ? [f.intent, f.expected_turn] : []),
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
        if (next && f.expected_turn !== runId) return reject('Ход изменился. Проверьте разговор.');
        const target = runId,
          model = (changingModel || next || !target ? pendingChoice()?.model : undefined) ?? modelID(ctx.model),
          epoch = branchEpoch;
        const size =
          Buffer.byteLength(f.text) +
          (f.attachments ?? []).reduce((sum: number, a: {data: string}) => sum + a.data.length, 0);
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
            epoch !== branchEpoch ||
            (target && target !== runId && !next && (cancel || failed || ctx.signal?.aborted)) ||
            (model !== modelID(ctx.model) && model !== pendingChoice()?.model)
          )
            return discard(mail);
          const transition = changingModel || compacting || settling || target !== runId;
          if (transition || target || !ctx.isIdle() || runId || later.size || ctx.hasPendingMessages()) {
            if (!canHold(size)) return discard(mail, 'Очередь вложений заполнена. Сообщение не отправлено.');
            // No active target at admission: this is a new task, not a late correction.
            // pi starts it on the first safe boundary of the same session and model.
            const separate = next || !target || transition;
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
        const rid = f.rid;
        if (f.scope !== 'turn' || typeof rid !== 'string' || !uuid.test(rid) ||
            typeof f.expected_turn !== 'string' || !f.expected_turn)
          return reject('Нужны текущий ход и ID запроса отмены.');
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
          if (prior.run !== f.expected_turn) return reject('ID запроса относится к другому ходу.');
          if (!['interrupted', 'failed', 'completed'].includes(prior.phase))
            return respond('error', {rid, operation:'cancel', delivery:'unknown', code:'external_outcome_unknown',
              message:'Исход прежнего запроса остановки не подтверждён.'});
          return respond('cancel.result', {rid, turn_id: prior.run, outcome: 'requested'});
        }
        if (!runId || ctx.isIdle() || cancel || f.expected_turn !== runId)
          return reject('Нет такого активного хода или остановка уже запрошена.');
        cancel = {rid, run: runId};
        pi.appendEntry('bax.pi.cancel', {...cancel, phase: 'requested'});
        live();
        ctx.abort();
        return respond('cancel.result', {rid, turn_id: f.expected_turn, outcome: 'requested'});
      }
      case 'context.get':
        stats();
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
        if (f.remember !== false || typeof f.question_id !== 'string' || !uuid.test(f.question_id))
          return reject('Нужен однократный ответ с ID вопроса.');
        if (approval?.card.question_id === f.question_id && approval) {
          if (!['allow', 'deny'].includes(f.verdict) || (f.option !== undefined && f.option !== ''))
            return reject('Нужен однократный ответ.');
          approval.finish(f.verdict === 'allow');
          return;
        }
        const q = questions.get(f.question_id);
        // Legacy iOS identifies a choice by its card only. Use that card's own
        // UUID as the stable delivery id; never infer a question from selection.
        if (f.rid === undefined) f = {...f, rid: f.question_id};
        if (!q && typeof f.rid === 'string' && uuid.test(f.rid) && f.verdict === 'choice' &&
            typeof f.option === 'string' && f.option.trim() && f.option.length <= 8000 &&
            deliveredChoice(branch(), f.question_id, f.option)) {
          send('question.resolved', {question_id: f.question_id, delivery: 'accepted'});
          return;
        }
        if (
          !q ||
          f.verdict !== 'choice' ||
          typeof f.option !== 'string' ||
          !f.option.trim() ||
          f.option.length > 8000 ||
          typeof f.rid !== 'string' || !uuid.test(f.rid)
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
        const waitingAnswer = answerIntents.get(q.question_id);
        if (waitingAnswer) {
          if (!pending.has(waitingAnswer.rid))
            return respond('error', {operation: 'answer', rid: f.rid, question_id: q.question_id,
              code: 'delivery_uncertain', delivery: 'unknown', message: 'Доставка не подтверждена. Проверьте историю pi.'});
          if (waitingAnswer.option !== f.option)
            return reject('Для этого вопроса уже ожидает передачи другой ответ.', 'answer_conflict');
          if (viewEnabled || project?.verified) respond('session.view', {view: snapshot(true)});
          return;
        }
        if (pending.has(f.rid)) return reject('Этот ID уже занят другой отправкой.');
        if (pending.size >= 32) return reject('Очередь pi заполнена.');
        if (typeof q.run !== 'string' || !uuid.test(q.run)) return reject('Не подтверждён исходный ход вопроса.');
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
        const mail: Mail = {
          rid: f.rid, content, answer: q.question_id, run: q.run, choiceGuard,
          model: modelID(ctx.model), size: Buffer.byteLength(content),
        };
        if (!mail.model) return reject('Не подтверждена модель для ответа.');
        if (!canHold(mail.size)) return reject('Очередь pi заполнена.');
        answerIntents.set(q.question_id, {rid: f.rid, option: f.option});
        pending.add(f.rid);
        // Only the asking turn may receive a correction. For a still open
        // earlier question, start a separate continuation after a clean idle.
        const sameTurn = runId === mail.run;
        (sameTurn ? corrections : later).set(mail.rid, mail);
        pushView();
        if (!sameTurn) {
          drainLater();
          wakeLater();
        }
        return;
      }
      default:
        reject('Эта команда не поддерживается плагином pi.', 'unsupported');
    }
  }
  function invalidateBranch() {
    streaming = undefined;
    prefix = '';
    branchEpoch++;
    lastRun = '';
    viewEnabled = false;
    view = new SessionView();
    cancel = undefined;
    settling = false;
    closeRun();
    for (const m of later.values()) discard(m);
    later.clear();
    clearTimeout(laterWake);
    laterWake = undefined;
  }
  function stop() {
    directConfig = undefined;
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
    directConfig = config.mode ? undefined : config;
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
            return {...a, background: a?.background === true && nativeShell,
              archiveReady: canArchiveWindow(), questions: questions.size + (approval ? 1 : 0)};
          },
          expectedExecutor: managed?.executor,
          launchProof: managedProof,
          currentView: () => snapshot(true),
          historyState: () => ({view: snapshot(true), prefix: streaming && prefix ? {...streaming, chunk: prefix} : undefined}),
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
              const source = project;
              if (!source?.online || f.session !== session || !canArchiveWindow())
                return reply('error', {
                  session: f.session,
                  rid: f.rid,
                  operation: f.type,
                  code: 'busy',
                  delivery: 'rejected',
                  message: 'Разговор работает или ждёт подтверждения.',
                });
              const resumeProfile = await factory?.resumeProfile(managed?.feed ?? '');
              if (source !== project || !source.online || f.session !== session || !canArchiveWindow())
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
          // Keep the address until agent_settled supplies a final outcome. An
          // agent_end callback alone does not prove a successful completion.
          turn: () => runId || (settling ? lastRun : null),
          blocked: () => settling || changingModel || compacting || !!approval || !!questions.size || ctx.hasPendingMessages(),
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
          for (const m of [...later.values(), ...corrections.values()]) queued(m);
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
    if (v) {
      selectionReceipt = v.mode ? undefined : await readSelectionReceipt(file, session);
      if (v.archived === true && !v.mode) {
        v.archived = false;
        await save(getAgentDir(), file, v);
      }
      connect(v);
    }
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
    const feed = branch().reverse().find((entry) => entry.type === 'custom' && entry.customType === 'bax.pi.feed-prompt');
    if (feed?.type === 'custom' && typeof feed.data === 'string' && feed.data.trim())
      return {systemPrompt: e.systemPrompt + '\n\n' + feed.data};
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
          const installed = await save(getAgentDir(), target, {...cfg, session_id: thread}, () => idle() && !identity);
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
  pi.registerCommand('bax-remote-bind', {
    description: 'Восстановить связь pi после создания или выбора сессии',
    async handler(_, c) {
      if (!c.hasUI) return c.ui.notify('Новую связь pi не удалось подтвердить.', 'error');
      try {
        const current = c.sessionManager.getSessionId();
        const targetFile = await bindingFile(getAgentDir(), c.cwd, current);
        const config = await load(targetFile);
        if (!config || config.mode || config.session_id !== current)
          throw Error('Нет привязки для этого разговора.');
        ctx = c; session = current; file = targetFile;
        selectionReceipt = await readSelectionReceipt(targetFile, current);
        if (link && identity?.agent === config.agent && identity?.install_id === config.install_id) {
          if (link.send && selectionReceipt) selection();
          return;
        }
        connect(config);
      } catch (e) { c.ui.notify(`Новая связь pi не подтверждена: ${problem(e)}`, 'error'); }
    },
  });
  pi.registerCommand('bax-remote-session', {
    description: 'Создать или открыть сессию pi из Бакса',
    async handler(_, c) {
      const action = remoteSessionAction;
      remoteSessionAction = undefined;
      if (!action || !replacingSession) return c.ui.notify('Команда доступна только по запросу Бакса.', 'warning');
      ctx = c;
      try {
        await replaceSession(action, c);
      } catch (e) {
        selectionReceipt = undefined;
        if (link?.send && session === action.expected_session)
          send('error', {session: action.type === 'new' ? 'new' : action.target, rid: action.rid, operation: 'session.select',
            delivery: 'rejected', code: 'session_command_failed', message: problem(e)});
        else c.ui.notify(`Переключение сессии не подтверждено: ${problem(e)}`, 'error');
      } finally {
        replacingSession = false;
      }
    },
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
      connect(await save(getAgentDir(), file, {...config, mode: mode || undefined, session_id: session}));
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
      if (config) connect(await save(getAgentDir(), file, {...config, session_id: session, title: undefined, archived: false}));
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
        {type: 'answer', session, rid: randomUUID(), question_id: q.question_id, remember: false, verdict: 'choice', option},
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
  let streaming: {id: number; message_id: string; turn_id: string; effort: string} | undefined;
  let prefix = ''; // Only the visible text of this unfinished message, in memory.
  pi.on('message_start', (e) => {
    const m = e.message;
    if (m.role === 'assistant' && identity) {
      // Publish the committed prompt before the first chunk. This is a provisional
      // sort cursor only: the final row takes its real cursor from the journal.
      live();
      prefix = '';
      streaming = {
        id: (link?.send ? cursor : branch().length) + 1,
        message_id: `pi:${session}:a:${randomUUID()}`,
        turn_id: runId,
        effort: pi.getThinkingLevel(),
      };
    }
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
    if (!meta || !owner) return;
    const images = await outputPictures(ctx.cwd, e.message.content);
    if (streaming !== meta) return;
    streaming = undefined;
    prefix = '';
    if (identity === owner)
      pi.appendEntry('bax.pi.assistant.meta', {
        message_id: meta.message_id,
        turn_id: meta.turn_id,
        effort: meta.effort,
        ...(images.length && {images}),
      });
  });
  pi.on('tool_execution_start', (e) => {
    if (runId) {
      live(); // A visible intermediate answer must not wait for a long tool to finish.
      const step = toolStep(e.toolCallId, e.toolName, e.args);
      if (!step || view.steps.some((s) => s.id === step.id)) return;
      view.steps.push({...step, state: 'running'});
      if (view.steps.length > 12) view.steps.shift();
      pushView();
    }
  });
  pi.on('tool_execution_end', (e) => {
    const step = view.steps.find((s) => s.id === e.toolCallId);
    if (step && step.state === 'running' && typeof e.isError === 'boolean') {
      step.state = e.isError ? 'failed' : 'done';
      pushView();
    }
  });
  pi.on('message_update', (e) => {
    const d = e.assistantMessageEvent;
    // A delta without its start has no safe target. The final row still arrives via live().
    if (d.type === 'text_delta' && streaming) {
      prefix += d.delta;
      send('delta', {...streaming, chunk: d.delta});
    }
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
  pi.on('agent_end', () => {
    settling = true;
    const completed = !failed && !cancel && !ctx.signal?.aborted;
    closeRun(completed);
    if (!completed) discardWaitingAnswers();
  });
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
    const completedTurn = status === 'completed' && !cancel && !ctx.signal?.aborted ? lastRun : undefined;
    if (project) await project.recover().catch(() => 0);
    proposedVoice = undefined;
    if (!completedTurn) discardWaitingAnswers();
    if (!voice.finish(status))
      send('done', {status, turn_id: lastRun, ...(cancel && {turn_id: cancel.run, rid: cancel.rid})});
    cancel = undefined;
    send('status', {state: 'ready'});
    stats();
    if (pendingChoice()) send('model.settings', modelSettings(undefined, await applyChoice()));
    settling = false;
    drainLater();
    wakeLater();
    guardedWindow = undefined;
    project?.settled(completedTurn);
    updater.schedule(ctx);
  });
  pi.on('model_select', () => {
    project?.changed();
    stats();
  });
  pi.on('session_compact', stats);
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
      return result({resolved: !answerIntents.has(p.question_id) && resolve(p.question_id)});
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
