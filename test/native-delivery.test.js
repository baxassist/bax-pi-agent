import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID, randomBytes, createHmac} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {WebSocketServer} from 'ws';

async function until(get, reason) {
  for (let i = 0; i < 500; i++) {
    const value = get();
    if (value) return value;
    await delay(15);
  }
  assert.fail(reason);
}
test(
  'native coordinator: only a persisted custom_message settles after SIGKILL; no replay, second window or account substitution',
  {timeout: 60000},
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'bax-owned-native-')),
      dir = join(root, 'config');
    const A = randomUUID(),
      B = randomUUID(),
      first = randomUUID(),
      lost = randomUUID(),
      jobs = [],
      frames = [],
      children = [];
    const http = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      jobs.push({input: JSON.parse(Buffer.concat(chunks)), res}); // completion controlled by the test
    });
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    const server = new WebSocketServer({server: http}),
      port = http.address().port;
    const config = {
      agent: randomUUID(),
      install_id: randomUUID(),
      key_id: randomUUID(),
      secret: randomBytes(32).toString('base64url'),
      url: `ws://127.0.0.1:${port}/agent`,
    };
    let peer, owner;
    server.on('connection', (ws) => {
      peer = ws;
      ws.on('message', (raw) => {
        const f = JSON.parse(raw);
        frames.push(f);
        if (f.type === 'hello') wire('challenge', {nonce: 'fixture', ts: 42});
        if (f.type === 'auth') {
          assert.equal(
            f.sign,
            createHmac('sha256', config.secret)
              .update('fixture42' + config.key_id)
              .digest('hex')
          );
          wire('ready', {agent: config.agent});
        }
      });
    });
    function wire(type, fields) {
      peer.send(JSON.stringify({v: 1, type, ...fields}));
    }
    async function launchOwner() {
      const proc = spawn(process.execPath, [fileURLToPath(new URL('../owner-process.js', import.meta.url))], {
        cwd: root,
        env: {PATH: process.env.PATH},
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      const exit = once(proc, 'exit');
      let listening = false;
      owner = {
        stop: async (signal = 'SIGTERM') => {
          if (proc.exitCode === null && proc.signalCode === null) proc.kill(signal);
          await exit;
        },
      };
      createInterface({input: proc.stdout}).on('line', (line) => {
        listening = JSON.parse(line).listening === true;
      });
      proc.stdin.end(
        JSON.stringify({
          directory: root,
          config,
          identity: {path: root, agent_version: 'native-test', mode: 'queue'},
        })
      );
      await until(() => listening, 'owner elected');
    }
    async function launch(session, resume = false) {
      const proc = spawn(
        'pi',
        [
          '--agent-dir',
          dir,
          resume ? '--session' : '--session-id',
          session,
          '--mode',
          'rpc',
          '--offline',
          '--no-skills',
          '--no-extensions',
          '-e',
          fileURLToPath(new URL('../', import.meta.url)),
          '-e',
          fileURLToPath(new URL('../fixtures/native-worker.ts', import.meta.url)),
          '--model',
          'fixture/fixture',
        ],
        {cwd: root, env: {PATH: process.env.PATH, HOME: root, TERM: 'dumb'}, stdio: ['pipe', 'pipe', 'pipe']}
      );
      const exit = once(proc, 'exit'),
        events = [];
      children.push({proc, exit});
      proc.stderr.resume();
      createInterface({input: proc.stdout}).on('line', (line) => events.push(JSON.parse(line)));
      return {
        async cmd(arg, result) {
          const start = events.length;
          proc.stdin.write(JSON.stringify({type: 'prompt', message: '/fixture-window ' + arg}) + '\n');
          await until(
            () => events.slice(start).some((e) => e.method === 'notify' && e.message === 'fixture:' + result),
            'pi fixture command ' + arg + ' → ' + result
          );
        },
        async kill() {
          proc.kill('SIGKILL');
          await exit;
        },
        events,
      };
    }
    async function retry(session, rid, text, expected) {
      const start = frames.length;
      wire('run', {session, rid, text});
      return until(
        () =>
          frames
            .slice(start)
            .find((f) => f.session === session && f.rid === rid && (f.code || f.type) === expected),
        'retry: ' + expected
      );
    }
    // Barrier on the same relay socket, after the queue commit, before allowing pi to pull.
    async function enqueue(session, rid, text) {
      const from = frames.length;
      wire('run', {session, rid, text});
      wire('sessions.list', {archived: false});
      await until(() => frames.slice(from).some((f) => f.type === 'sessions'), 'enqueue barrier');
    }
    async function pick(from, to) {
      const rid = randomUUID();
      wire('session.select', {session: to, expected_session: from, archived:false, rid});
      await until(
        () => frames.find((f) => f.type === 'session.changed' && f.rid === rid && f.session === to),
        'select'
      );
    }
    try {
      await mkdir(dir);
      await writeFile(join(root, 'test-owner.json'), JSON.stringify(config), {mode: 0o600});
      await writeFile(
        join(dir, 'models.json'),
        JSON.stringify({
          providers: {
            fixture: {
              api: 'openai-completions',
              apiKey: 'fixture',
              baseUrl: `http://127.0.0.1:${port}/v1`,
              models: [{id: 'fixture', name: 'Fixture', reasoning: false, input: ['text']}],
            },
          },
        })
      );
      await launchOwner();
      const a = await launch(A),
        b = await launch(B);
      await a.cmd('bind account-A', 'bound');
      await b.cmd('bind account-B', 'bound');
      await until(() => frames.some((f) => f.type === 'session.changed' && f.session === A), 'relay ready');
      const invalid = await retry(A, randomUUID(), '   ', 'validation_error');
      assert.equal(invalid.delivery, 'rejected');
      await enqueue(A, first, '/bax-next Original A');
      await a.cmd('pull', 'offered:true');
      await until(() => jobs.length === 1, 'first request');
      assert.match(JSON.stringify(jobs[0].input.messages), /\/bax-next Original A/);
      assert.doesNotMatch(JSON.stringify(jobs[0].input.messages), /coordinator_receipt|account-A/);
      await a.cmd('recover', 'recovered:0'); // in memory, no user/assistant entry to flush yet
      assert.equal((await retry(A, first, '/bax-next Original A', 'delivery_uncertain')).delivery, 'unknown');
      const finish = (job) => {
        job.res.writeHead(200, {'Content-Type': 'text/event-stream'});
        job.res.end(
          'data: ' +
            JSON.stringify({
              id: 'stub',
              object: 'chat.completion.chunk',
              model: 'fixture',
              choices: [{index: 0, delta: {role: 'assistant', content: 'Done A'}, finish_reason: 'stop'}],
            }) +
            '\n\ndata: [DONE]\n\n'
        );
      };
      finish(jobs[0]);
      await until(() => a.events.some((e) => e.type === 'agent_end'), 'first native reply');
      await a.kill(); // receipt in native file, not yet reported to coordinator
      await owner.stop('SIGKILL');
      await launchOwner(); // uncertainty must survive both processes
      await b.cmd('bind account-B', 'bound');
      await b.cmd('recover', 'recovered:0');
      const again = await launch(A, true);
      await again.cmd('bind account-changed', 'bound');
      await again.cmd('recover', 'recovered:0');
      await again.cmd('bind account-A', 'bound');
      await again.cmd('recover', 'recovered:1');
      await retry(A, first, '/bax-next Original A', 'run.received');
      await retry(A, first, 'Different A', 'idempotency_conflict');
      await again.cmd('recover', 'recovered:0');
      await again.cmd('pull', 'offered:false');
      await pick(A, B);
      await enqueue(B, lost, 'Unflushed B');
      await b.cmd('pull', 'offered:true');
      await until(() => jobs.length === 2, 'second request');
      await b.cmd('recover', 'recovered:0');
      await b.kill();
      const fresh = await launch(B);
      await fresh.cmd('bind account-B', 'bound');
      await fresh.cmd('recover', 'recovered:0');
      await retry(B, lost, 'Unflushed B', 'delivery_uncertain');
      await fresh.cmd('pull', 'offered:false');
      assert.equal(jobs.length, 2);
      assert.equal(frames.filter((f) => f.type === 'run.received' && f.rid === lost).length, 0);
      await pick(B, A);
      await again.cmd('auto', 'auto');
      const third = randomUUID(),
        fourth = randomUUID();
      await enqueue(A, third, 'Automatic first');
      await until(() => jobs.length === 3, 'automatic wake');
      await enqueue(A, fourth, 'Automatic second');
      assert.doesNotMatch(JSON.stringify(jobs[2].input.messages), /Automatic second/);
      finish(jobs[2]);
      await until(() => jobs.length === 4, 'pull on actual agent_settled');
      assert.match(JSON.stringify(jobs[3].input.messages), /Automatic second/);
      finish(jobs[3]);
      for (const id of [third, fourth])
        await until(
          () => frames.some((f) => f.type === 'run.received' && f.rid === id && f.session === A),
          'automatic durable receipt'
        );
      assert.equal(jobs.length, 4);
    } finally {
      for (const {proc, exit} of children) {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
        await exit;
      }
      await owner?.stop();
      for (const ws of server.clients) ws.terminate();
      await new Promise((r) => server.close(r));
      http.closeAllConnections();
      await new Promise((r) => http.close(r));
      await rm(root, {recursive: true, force: true});
    }
  }
);
