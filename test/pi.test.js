import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {randomUUID, createHmac} from 'node:crypto';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {WebSocketServer} from 'ws';
import {bindingFile, parseRegistration} from '../registration.js';
import {page, taskContent} from '../conversation.js';

const registration = () => `${randomUUID()}:${randomUUID()}:${'x'.repeat(43)}`;
test('credentials only go to TLS or loopback, and never into the URL', () => {
  const key = registration();
  for (const url of [
    'ws://remote.test/agent',
    'wss://u:p@relay.test/agent',
    'wss://relay.test/agent?key=x',
    'https://relay.test/agent',
  ])
    assert.throws(() => parseRegistration(`${key} ${url}`));
  assert.equal(parseRegistration(`${key} wss://relay.test/ws/agent`).url, 'wss://relay.test/ws/agent');
});
test('history pagination omits system prompts, reasoning and tool results', () => {
  const entries = ['system', 'user', 'toolResult', 'assistant', 'user'].map((role, i) => ({
    type: 'message',
    id: String(i),
    message: {
      role,
      timestamp: i,
      content: [
        {type: 'thinking', thinking: 'PRIVATE'},
        {type: 'text', text: String(i)},
      ],
    },
  }));
  const tail = page(entries, 0, 2, 's');
  assert.deepEqual(
    tail.map((x) => x.text),
    ['3', '4']
  );
  assert.deepEqual(
    page(entries, tail[0].id, 2, 's').map((x) => x.text),
    ['1']
  );
});
test('invalid attachments reject the whole task', () => {
  const f = {text: 'Hello', rid: randomUUID()};
  assert.throws(() => taskContent({...f, attachments: [{mime: 'image/png', data: 'AA=='}]}));
  assert.deepEqual(taskContent(f), [{type: 'text', text: 'Hello'}]);
});

test(
  'real pi: signed relay, targeted run → native message → streamed and final answer, replay and reconnect',
  {timeout: 30000},
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'bax-pi-test-'));
    t.after(() => rm(root, {recursive: true, force: true}));
    const config = join(root, 'config'),
      cwd = join(root, 'project');
    await mkdir(config);
    await mkdir(cwd);
    const session = randomUUID(),
      rid = randomUUID(),
      received = [],
      requests = [];
    let nextTool;
    const http = createServer(async (req, res) => {
      const chunks = [];
      for await (const part of req) chunks.push(part);
      requests.push(JSON.parse(Buffer.concat(chunks)));
      res.writeHead(200, {'Content-Type': 'text/event-stream'});
      const sse = (delta, finish_reason = null) =>
        'data: ' +
        JSON.stringify({
          id: 'stub',
          object: 'chat.completion.chunk',
          model: 'fixture',
          choices: [{index: 0, delta, finish_reason}],
        }) +
        '\n\n';
      if (nextTool) {
        const call = {index: 0, id: 'call_' + randomUUID(), type: 'function', function: nextTool};
        nextTool = undefined;
        res.end(sse({role: 'assistant', tool_calls: [call]}) + sse({}, 'tool_calls') + 'data: [DONE]\n\n');
        return;
      }
      res.end(sse({role: 'assistant', content: 'Ответ стенда'}) + sse({}, 'stop') + 'data: [DONE]\n\n');
    });
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    const port = http.address().port;
    const server = new WebSocketServer({server: http});
    let peer;
    t.after(() => {
      for (const ws of server.clients) ws.terminate();
      server.close();
      http.closeAllConnections();
      http.close();
    });
    const pairing = `${registration()} ws://127.0.0.1:${port}/agent`;
    const cfg = parseRegistration(pairing);
    const file = await bindingFile(config, cwd, session);
    await writeFile(
      join(config, 'models.json'),
      JSON.stringify({
        providers: {
          fixture: {
            api: 'openai-completions',
            apiKey: 'synthetic',
            baseUrl: `http://127.0.0.1:${port}/v1`,
            models: [{id: 'fixture', name: 'Fixture', reasoning: false, input: ['text', 'image']}],
          },
        },
      })
    );
    const send = (type, fields = {}) => peer.send(JSON.stringify({v: 1, type, ...fields}));
    server.on('connection', (ws) => {
      peer = ws;
      ws.on('message', (raw) => {
        const f = JSON.parse(raw);
        received.push(f);
        if (f.type === 'hello') send('challenge', {nonce: 'synthetic', ts: 42});
        if (f.type === 'auth') send('ready', {agent: cfg.agent, user: 'owner'});
      });
    });
    const child = spawn(
      'pi',
      [
        '--agent-dir',
        config,
        '--session-id',
        session,
        '--offline',
        '--mode',
        'rpc',
        '--no-extensions',
        '--no-skills',
        '-e',
        fileURLToPath(new URL('../', import.meta.url)),
        '--model',
        'fixture/fixture',
      ],
      {cwd, env: {PATH: process.env.PATH, HOME: root, TERM: 'dumb'}, stdio: ['pipe', 'pipe', 'pipe']}
    );
    const rpc = (f) => child.stdin.write(JSON.stringify(f) + '\n');
    const commands = [];
    createInterface({input: child.stdout}).on('line', (line) => {
      const e = JSON.parse(line);
      if (e.type === 'response') commands.push(e);
      if (e.type !== 'extension_ui_request') return;
      if (e.method === 'input') rpc({type: 'extension_ui_response', id: e.id, value: pairing});
      if (e.method === 'confirm') rpc({type: 'extension_ui_response', id: e.id, confirmed: true});
    });
    rpc({type: 'prompt', id: 'connect', message: '/bax-connect'});
    child.stderr.resume();
    const exit = once(child, 'exit');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exit;
    });
    async function wait(fn) {
      for (let i = 0; i < 350; i++) {
        const value = received.find(fn);
        if (value) return value;
        if (child.exitCode !== null) break;
        await delay(20);
      }
      assert.fail('Expected frame not received: ' + received.map((f) => f.type).join(','));
    }
    const selected = await wait((f) => f.type === 'session.changed');
    assert.equal(selected.session, session);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal(requests.length, 0);
    assert.equal(received[0].session_id, session);
    assert.equal(received[0].engine, 'pi_agent');
    assert.equal(
      received[1].sign,
      createHmac('sha256', cfg.secret)
        .update('synthetic42' + cfg.key_id)
        .digest('hex')
    );
    send('run', {rid, session: 'wrong', text: 'never'});
    assert.equal((await wait((f) => f.type === 'error')).delivery, 'rejected');
    send('run', {rid, session, text: 'Test request'});
    await wait((f) => f.type === 'run.received' && f.rid === rid);
    await wait((f) => f.type === 'done');
    assert.equal(requests.length, 1);
    assert.ok(JSON.stringify(requests[0].messages).includes('Test request'));
    const final = await wait((f) => f.type === 'message' && f.kind === 'assistant');
    assert.equal(final.text, 'Ответ стенда');
    assert.equal((await wait((f) => f.type === 'delta')).message_id, final.message_id);
    send('run', {rid, session, text: 'Test request'});
    send('subscribe', {rid: 'history'});
    await wait((f) => f.type === 'history.done' && f.history_rid === 'history');
    assert.deepEqual(
      received.filter((f) => f.history_rid === 'history' && f.type === 'message').map((f) => f.text),
      ['Test request', 'Ответ стенда']
    );
    assert.equal(requests.length, 1);
    peer.terminate();
    await wait(
      (f) => f.type === 'session.changed' && received.filter((x) => x.type === 'session.changed').length >= 3
    );
    send('model.get', {session, rid: 'm'});
    const model = await wait((f) => f.type === 'model.settings');
    assert.equal(model.model, 'fixture/fixture');
    const voice = randomUUID(),
      client = randomUUID();
    send('run', {session, rid: voice, client_id: client, voice_job_id: voice, text: 'Voice fixture'});
    const accepted = await wait((f) => f.type === 'voice.accepted' && f.rid === voice);
    assert.ok(accepted.turn_id);
    await wait((f) => f.type === 'done' && f.turn_id === accepted.turn_id);
    send('voice.status', {session, rid: 'lookup', client_id: client, turn_id: 'untrusted'});
    const status = await wait((f) => f.type === 'voice.status' && f.rid === 'lookup');
    assert.equal(status.status, 'completed');
    assert.equal(status.turn_id, accepted.turn_id);
    assert.equal(requests.length, 2);
    send('voice.status', {session, rid: 'other', client_id: randomUUID(), turn_id: accepted.turn_id});
    assert.equal((await wait((f) => f.rid === 'other')).status, 'unknown');
    nextTool = {name: 'bax_ask', arguments: JSON.stringify({text: 'Когда?', options: ['Сейчас', 'Завтра']})};
    send('run', {session, rid: randomUUID(), text: 'Спроси'});
    const q = await wait((f) => f.type === 'question' && f.kind === 'choice');
    send('answer', {
      session,
      rid: randomUUID(),
      question_id: q.question_id,
      verdict: 'choice',
      option: 'Завтра',
    });
    await wait((f) => f.type === 'question.resolved' && f.question_id === q.question_id);
    await wait((f) => f.type === 'message' && f.text === 'Когда?\nОтвет: Завтра');
    rpc({type: 'prompt', id: 'gate', message: '/bax-approvals'});
    for (let i = 0; i < 100 && !commands.some((c) => c.id === 'gate'); i++) await delay(20);
    assert.ok(commands.some((c) => c.id === 'gate' && c.success));
    nextTool = {name: 'write', arguments: JSON.stringify({path: 'blocked.txt', content: 'must not run'})};
    send('run', {session, rid: randomUUID(), text: 'Controlled gate'});
    const gate = await wait((f) => f.type === 'question' && f.kind === 'permission');
    send('answer', {session, rid: randomUUID(), question_id: gate.question_id, verdict: 'deny'});
    await wait((f) => f.type === 'question.resolved' && f.question_id === gate.question_id);
    await assert.rejects(stat(join(cwd, 'blocked.txt')), {code: 'ENOENT'});
    const fresh = (start) => (predicate) => wait((f, i) => i >= start && predicate(f));
    const begin = received.length,
      here = fresh(begin);
    nextTool = {name: 'write', arguments: JSON.stringify({path: 'never-written.txt', content: 'no'})};
    send('run', {session, rid: randomUUID(), text: 'Начальная задача'});
    const paused = await here((f) => f.type === 'question' && f.kind === 'permission');
    const correction = randomUUID(),
      spoken = randomUUID(),
      voiceClient = randomUUID(),
      queued = randomUUID();
    const image =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
    const queuedClient = randomUUID();
    send('run', {
      session,
      rid: queued,
      voice_job_id: queued,
      client_id: queuedClient,
      text: '/bax-next Отдельная задача',
      attachments: [{mime: 'image/png', data: image}],
    });
    send('run', {
      session,
      rid: correction,
      text: 'Поправка с фото',
      attachments: [{mime: 'image/png', data: image}],
    });
    send('run', {
      session,
      rid: spoken,
      voice_job_id: spoken,
      client_id: voiceClient,
      text: 'Голосовое уточнение',
    });
    send('answer', {session, rid: randomUUID(), question_id: gate.question_id, verdict: 'allow'});
    await here((f) => f.type === 'error' && f.question_id === gate.question_id);
    assert.ok(
      !received
        .slice(begin)
        .some((f) => f.type === 'question.resolved' && f.question_id === paused.question_id)
    );
    const before = requests.length;
    send('answer', {session, rid: randomUUID(), question_id: paused.question_id, verdict: 'deny'});
    await here((f) => f.type === 'run.received' && f.rid === correction);
    const bound = await here((f) => f.type === 'voice.accepted' && f.rid === spoken);
    await here((f) => f.type === 'done' && f.turn_id === bound.turn_id);
    const separate = await here((f) => f.type === 'voice.accepted' && f.rid === queued);
    assert.notEqual(separate.turn_id, bound.turn_id);
    await here((f) => f.type === 'done' && f.turn_id === separate.turn_id);
    await here((f) => f.type === 'message' && f.rid === queued);
    assert.equal(requests.length, before + 2);
    const resumed = JSON.stringify(requests[before].messages);
    assert.ok(resumed.includes('Поправка с фото'), 'same-turn text');
    assert.ok(resumed.includes('Голосовое уточнение'), 'same-turn voice');
    assert.ok(resumed.includes(image), 'same-turn image bytes');
    assert.ok(!resumed.includes('Отдельная задача'));
    const lastUser = requests[before + 1].messages.filter((m) => m.role === 'user').at(-1);
    assert.ok(
      JSON.stringify(lastUser).includes('Отдельная задача') && JSON.stringify(lastUser).includes(image)
    );
    const replayId = randomUUID();
    send('history', {session, rid: replayId});
    await wait((f) => f.type === 'history.done' && f.history_rid === replayId);
    for (const id of [correction, spoken, queued])
      assert.equal(received.filter((f) => f.history_rid === replayId && f.rid === id).length, 1);
    const after = fresh(received.length),
      dropped = randomUUID(),
      droppedClient = randomUUID();
    nextTool = {name: 'write', arguments: JSON.stringify({path: 'never-written.txt', content: 'no'})};
    send('run', {session, rid: randomUUID(), text: 'Прерываемая задача'});
    await after((f) => f.type === 'question' && f.kind === 'permission');
    send('run', {
      session,
      rid: dropped,
      voice_job_id: dropped,
      client_id: droppedClient,
      text: 'Не переносить после отмены',
    });
    await after((f) => f.type === 'voice.queued' && f.rid === dropped);
    send('cancel', {session, rid: randomUUID(), scope: 'turn'});
    await after((f) => f.type === 'error' && f.delivery === 'rejected' && f.rid === dropped);
    await after((f) => f.type === 'done' && f.status === 'interrupted');
    const finalRid = randomUUID();
    send('run', {session, rid: finalRid, text: 'Новый ход после отмены'});
    await after((f) => f.type === 'message' && f.rid === finalRid);
    assert.ok(!JSON.stringify(requests).includes('Не переносить после отмены'));
    assert.ok(!received.some((f) => f.type === 'voice.accepted' && f.rid === dropped));
    assert.ok(!JSON.stringify(requests).includes(cfg.secret));
  }
);
