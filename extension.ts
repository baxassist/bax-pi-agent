import {randomUUID} from 'node:crypto';
import {unlink} from 'node:fs/promises';
import {getAgentDir, type ExtensionAPI, type ExtensionContext} from '@earendil-works/pi-coding-agent';
import {getSupportedThinkingLevels} from '@earendil-works/pi-ai/models';
import {Type} from 'typebox';
import manifest from './package.json';
import {Relay} from './relay.js';
import {bindingFile, load, parseRegistration, projectBindings, save, uuid} from './registration.js';
import {Voice} from './voice.js';
import {materialize, message, page, supports, task, taskContent} from './conversation.js';
import {files} from './project.js';
import {updates} from './updates';

type Reply = (type: string, fields: Record<string, unknown>) => unknown;
const problem = (e: unknown) => (e instanceof Error ? e.message : 'Не удалось обработать данные.');

export default function (pi: ExtensionAPI) {
  let ctx: ExtensionContext,
    session = '',
    file = '',
    link: Relay | undefined;
  let compacting = false,
    gates = false,
    cursor = 0;
  let approval: {card: any; finish: (allow: boolean) => void} | undefined;
  const questions = new Map<string, any>(),
    pending = new Set<string>();
  const publications = new Map<string, (result: any) => void>();
  const send = (type: string, fields = {}) => link?.send?.(type, {session, ...fields});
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
    busy: () => !!approval || !!(pending.size || questions.size || publications.size) || compacting,
    binding: () => (link?.send ? identity : undefined),
    live,
  });
  function stats() {
    const u = ctx.getContextUsage();
    send('stats', {
      model: modelID(ctx.model),
      effort: pi.getThinkingLevel(),
      context: u && {used: u.tokens, max: u.contextWindow},
    });
  }
  function restore() {
    questions.clear();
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
          typeof e.data.question_id === 'string'
        )
          questions.set(e.data.question_id, e.data);
        if (e.customType === 'bax.pi.resolved' && typeof e.data === 'string') questions.delete(e.data);
      }
  }
  function card(replay = false) {
    const q = approval?.card ?? questions.values().next().value;
    if (q) {
      const {run: _owner, ...fields} = q;
      send('question', {...fields, replay});
    }
  }
  function resolve(id: string) {
    if (!questions.delete(id)) return false;
    pi.appendEntry('bax.pi.resolved', id);
    send('question.resolved', {question_id: id, delivery: 'accepted'});
    card(true);
    updater.schedule(ctx);
    return true;
  }
  function live() {
    if (!link?.send) return;
    const entries = branch();
    for (let i = cursor; i < entries.length; i++) {
      const row = message(entries[i], i, session);
      if (row) send('message', row);
    }
    cursor = entries.length;
  }
  function selection() {
    send('caps', {mode: 'project', supports, remember: false, voice_jobs: true});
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
  let runId = '',
    branchEpoch = 0;
  const nextPrefix = /^\/bax-next(?:\s+|$)/;
  type Mail = {
    rid: string;
    content: any;
    client?: string;
    answer?: string;
    run: string;
    model: string;
    size: number;
    proposed?: boolean;
  };
  const corrections = new Map<string, Mail>(),
    later = new Map<string, Mail>();
  function canHold(size: number) {
    for (const list of [corrections, later]) for (const m of list.values()) size += m.size;
    return size <= 24 * 1024 * 1024;
  }
  function details(m: Mail) {
    return {rid: m.rid, ...(m.client && {voice_client: m.client}), ...(m.answer && {answer: m.answer})};
  }
  function discard(
    m: Mail,
    reason = 'Ход изменился до доставки. Сообщение не перенесено в следующую задачу.'
  ) {
    pending.delete(m.rid);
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
      if (m.answer) resolve(m.answer);
      if (m.client) voice.start(m.client, m.run);
      else send('run.received', {rid: m.rid});
      if (!corrections.size) break;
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
    const respond = (type: string, fields = {}) => reply(type, {session, ...fields});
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
      (!['subscribe', 'files.list', 'files.read', 'skills.list'].includes(f.type) || f.session) &&
      f.session !== session
    )
      return reject('Разговор изменился. Откройте его заново.');
    if (f.type === 'subscribe' || f.type === 'history') {
      if (f.type === 'subscribe') selection();
      const limit = Number.isSafeInteger(f.limit) ? Math.min(100, Math.max(1, f.limit)) : 50;
      const entries = branch();
      for (const row of page(entries, f.type === 'history' ? f.before : 0, limit, session))
        respond('message', {...row, history_rid: f.rid});
      if (f.type === 'subscribe') {
        cursor = entries.length;
        card(true);
      }
      respond('history.done', {history_rid: f.rid});
      return;
    }
    switch (f.type) {
      case 'run': {
        const next = typeof f.text === 'string' && nextPrefix.test(f.text);
        let content;
        try {
          content = taskContent(next ? {...f, text: f.text.replace(nextPrefix, '')} : f);
        } catch (e) {
          return reject(problem(e));
        }
        if (!ctx.model) return reject('Сначала выберите модель в pi.');
        if (
          branch().some(
            (e) =>
              e.type === 'custom_message' &&
              e.customType === task &&
              (e.details as {rid?: string} | undefined)?.rid === f.rid
          )
        )
          return respond('run.received', {rid: f.rid});
        if (pending.has(f.rid)) return;
        if (pending.size >= 32) return reject('Очередь pi заполнена.');
        const target = runId,
          model = modelID(ctx.model),
          epoch = branchEpoch;
        const size =
          Buffer.byteLength(f.text) +
          (f.attachments ?? []).reduce((sum: number, a: {data: string}) => sum + a.data.length, 0);
        if (compacting || (!target && (!ctx.isIdle() || pending.size)))
          return reject('Ход меняется. Проверьте состояние разговора.');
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
        try {
          const ready = await materialize(content, file + '.uploads');
          if (!owner || owner !== link?.send) {
            pending.delete(f.rid);
            if (f.voice_job_id && ownerLink === link) voice.discard(f.client_id);
            return;
          }
          const mail: Mail = {
            rid: f.rid,
            content: ready,
            client: f.voice_job_id ? f.client_id : undefined,
            run: target,
            model,
            size,
          };
          if (
            target !== runId ||
            epoch !== branchEpoch ||
            model !== modelID(ctx.model) ||
            (!target && !ctx.isIdle())
          )
            return discard(mail);
          if (target && !canHold(size))
            return discard(mail, 'Очередь вложений заполнена. Сообщение не доставлено.');
          if (target) (next ? later : corrections).set(mail.rid, mail);
          else queue(mail.rid, ready, details(mail));
        } catch {
          pending.delete(f.rid);
          if (f.voice_job_id) voice.discard(f.client_id);
          return reject('Не удалось передать вложение или задачу в pi.');
        }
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
          approval_policy: gates ? 'Бакс: каждый инструмент' : 'Правила pi',
          unavailable: ['account', 'limits'],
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
      case 'cancel':
        if (f.scope !== 'turn' || ctx.isIdle()) return reject('Нет активного хода pi.');
        ctx.abort();
        return;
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
        const models = ctx.scopedModels.length
          ? ctx.scopedModels.map((s) => s.model)
          : ctx.modelRegistry.getAvailable();
        if (f.type === 'model.set') {
          const m = models.find((m) => modelID(m) === f.model);
          if (!ctx.isIdle() || !m || !getSupportedThinkingLevels(m).includes(f.effort))
            return reject('Модель или уровень рассуждения сейчас недоступны.');
          if (!(await pi.setModel(m))) return reject('Для модели нет доступа.');
          pi.setThinkingLevel(f.effort);
        }
        respond('model.settings', {
          rid: f.rid,
          model: modelID(ctx.model),
          current_model: modelID(ctx.model),
          effort: pi.getThinkingLevel(),
          current_effort: pi.getThinkingLevel(),
          pending: false,
          models: models.map((m) => ({
            model: modelID(m),
            name: m.name,
            efforts: getSupportedThinkingLevels(m),
            default_effort: getSupportedThinkingLevels(m)[0],
          })),
        });
        return;
      }
      case 'files.list':
      case 'files.read': {
        const read = f.type === 'files.read';
        if (read && typeof f.path !== 'string') return reject('Нужен путь файла.');
        let data;
        try {
          data = await files(ctx.cwd, read ? f.path : undefined);
        } catch {
          data = {paths: [], error: 'Индекс Git недоступен.'};
        }
        respond(read ? 'file.text' : 'files', {path: f.path, ...data});
        return;
      }
      case 'answer': {
        if (approval?.card.question_id === f.question_id && approval) {
          if (f.remember || !['allow', 'deny'].includes(f.verdict)) return reject('Нужен однократный ответ.');
          approval.finish(f.verdict === 'allow');
          return;
        }
        const q = questions.get(f.question_id);
        if (
          !q ||
          f.verdict !== 'choice' ||
          typeof f.option !== 'string' ||
          !f.option.trim() ||
          f.option.length > 8000 ||
          !uuid.test(f.rid)
        )
          return reject('Нет такого открытого вопроса или ответа.');
        if (pending.has(f.rid)) return;
        if (pending.size >= 32) return reject('Очередь pi заполнена.');
        if (runId && q.run !== runId)
          return reject('Вопрос относится к другому ходу. Дождитесь окончания текущей задачи.');
        if ([...corrections.values()].some((m) => m.answer === q.question_id))
          return reject('Ответ уже ожидает доставки.');
        const content = `${q.text}\nОтвет: ${f.option}`;
        if (runId) {
          pending.add(f.rid);
          corrections.set(f.rid, {
            rid: f.rid,
            content,
            answer: q.question_id,
            run: runId,
            model: modelID(ctx.model),
            size: Buffer.byteLength(content),
          });
        } else if (ctx.isIdle()) queue(f.rid, content, {answer: q.question_id});
        else return reject('Ход меняется. Ответ не отправлен.');
        return;
      }
      default:
        reject('Эта команда не поддерживается плагином pi.', 'unsupported');
    }
  }
  function invalidateBranch() {
    branchEpoch++;
    closeRun();
    for (const m of later.values()) discard(m);
    later.clear();
  }
  function stop() {
    invalidateBranch();
    link?.stop();
    link = undefined;
    identity = undefined;
    approval?.finish(false);
    for (const finish of publications.values()) finish({status: 'unknown'});
  }
  function connect(config: ReturnType<typeof parseRegistration> & {install_id: string}) {
    stop();
    identity = {agent: config.agent, install_id: config.install_id};
    cursor = branch().length;
    link = new Relay(
      config,
      {session_id: session, path: ctx.cwd, agent_version: manifest.version},
      {
        status(s: string) {
          ctx.ui.setStatus('bax', `Бакс: ${s === 'ready' ? 'на связи' : s}`);
          if (s !== 'ready') approval?.finish(false);
        },
        ready() {
          selection();
          updater.ready(ctx);
        },
        frame,
      }
    );
    link.start();
  }
  pi.on('session_start', async (_, c) => {
    ctx = c;
    session = c.sessionManager.getSessionId();
    restore();
    updater.restore(c);
    if (!c.hasUI) return;
    file = await bindingFile(getAgentDir(), c.cwd, session);
    const v = await load(file);
    if (v) connect(v);
  });
  pi.on('session_shutdown', stop);
  pi.on('session_tree', () => {
    invalidateBranch();
    approval?.finish(false);
    restore();
    cursor = branch().length;
    if (link?.send) selection();
  });
  pi.registerCommand('bax-connect', {
    description: 'Подключить именно этот разговор к Баксу',
    async handler(_, c) {
      if (!c.hasUI || !file) return;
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
          `Владелец агента получит историю этой ветки и сможет ставить задачи с вашими правами pi. Релей: ${config.url}`
        ))
      )
        return;
      connect(await save(getAgentDir(), file, config));
    },
  });
  pi.registerCommand('bax-attach', {
    description: 'Выбрать регистрацию этого проекта без нового ключа',
    async handler(_, c) {
      if (!c.hasUI || !file) return;
      const bindings = await projectBindings(file);
      if (!bindings.length) {
        c.ui.notify('В этой папке пока нет регистрации. Используйте /bax-connect.', 'warning');
        return;
      }
      const agent = await c.ui.select(
        'Какому агенту открыть историю и инструменты этого разговора?',
        bindings.map((v) => v.agent)
      );
      const config = bindings.find((v) => v.agent === agent);
      if (config) connect(await save(getAgentDir(), file, config));
    },
  });
  pi.registerCommand('bax-status', {
    description: 'Связь с Баксом без обращения к модели',
    handler: async (_, c) =>
      c.ui.notify(`Бакс ${manifest.version} · ${link?.send ? 'на связи' : 'нет связи'} · ${session}`, 'info'),
  });
  pi.registerCommand('bax-disconnect', {
    description: 'Забыть привязку этого разговора',
    async handler(_, c) {
      if (!file) return;
      stop();
      try {
        await unlink(file);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
      c.ui.setStatus('bax', undefined);
    },
  });
  pi.registerCommand('bax-approvals', {
    description: 'Подтверждать каждый инструмент этого разговора с телефона',
    async handler(_, c) {
      if (!c.hasUI) return;
      if (!gates && !link?.send) {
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
    if (!link?.send || approval || c.signal?.aborted) return denied;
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
        card(true);
        done(value);
      }
      approval = {card: q, finish};
      c.signal?.addEventListener('abort', abort, {once: true});
      card();
      send('status', {state: 'waiting'});
    });
    if (!allowed) return denied;
  });
  pi.on('agent_start', () => {
    runId = randomUUID();
    failed = false;
    send('status', {state: 'busy'});
  });
  pi.on('message_start', (e) => {
    const m = e.message;
    if (m.role !== 'custom' || m.customType !== task) return;
    const details = m.details as {rid?: string; answer?: string; voice_client?: string};
    if (!details?.rid || !uuid.test(details.rid)) return;
    pending.delete(details.rid);
    if (details.answer) resolve(details.answer);
    if (details.voice_client) voice.start(details.voice_client, runId || undefined);
    else send('run.received', {rid: details.rid});
  });
  pi.on('message_end', (e) => {
    if (e.message.role === 'assistant') failed = e.message.stopReason === 'error';
  });
  pi.on('message_update', (e) => {
    const d = e.assistantMessageEvent;
    if (d.type === 'text_delta')
      send('delta', {message_id: `pi:${session}:a:${e.message.timestamp}`, chunk: d.delta});
  });
  pi.on('turn_start', () => {
    reconcile();
    live();
  });
  pi.on('turn_end', (e) => {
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
      m.proposed = true;
      drafts.push({
        type: 'custom_message' as const,
        customType: task,
        content: m.content,
        display: true,
        details: details(m),
      });
    }
    if (drafts.length) return {entries: [...e.entries, ...drafts], continue: true};
  });
  pi.on('agent_end', closeRun);
  pi.on('agent_settled', (e) => {
    live();
    const status = e.aborted ? 'interrupted' : failed ? 'failed' : 'completed';
    if (failed)
      send('error', {
        code: 'provider_error',
        message: 'pi не получил ответ модели. Проверьте сессию на компьютере.',
      });
    if (!voice.finish(status)) send('done', {status});
    send('status', {state: 'ready'});
    stats();
    for (const next of later.values()) {
      later.delete(next.rid);
      if (next.model !== modelID(ctx.model)) {
        discard(next, 'Модель изменилась. Отдельная задача не запущена.');
        continue;
      }
      queue(next.rid, next.content, details(next));
      break;
    }
  });
  pi.on('model_select', stats);
  pi.on('thinking_level_select', stats);
  pi.registerTool({
    name: 'bax_status',
    label: 'Бакс',
    description: 'Состояние связи именно этого разговора и открытые вопросы.',
    parameters: Type.Object({}),
    async execute() {
      return result({
        connected: !!link?.send,
        loaded_version: manifest.version,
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
      text: Type.String({minLength: 1, maxLength: 2000}),
      options: Type.Array(Type.String({maxLength: 200}), {maxItems: 8}),
    }),
    async execute(_, p) {
      if (!link?.send || questions.size >= 16) throw Error('Нет связи или очередь вопросов заполнена.');
      const q = {
        question_id: randomUUID(),
        kind: 'choice',
        tool: 'bax_ask',
        run: runId,
        allow_custom_answer: true,
        ...p,
      };
      pi.appendEntry('bax.pi.question', q);
      questions.set(q.question_id, q);
      if (questions.size === 1 && !approval) card();
      return result({question_id: q.question_id});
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
      const rid = randomUUID();
      return result(
        await new Promise((done) => {
          const timer = setTimeout(() => finish({status: 'unknown'}), 10000);
          function finish(v: unknown) {
            clearTimeout(timer);
            publications.delete(rid);
            done(v);
          }
          publications.set(rid, finish);
          send('feed.publish', {rid, ...p});
        })
      );
    },
  });
}
