import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, readFile, copyFile, rm, rename} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {once} from 'node:events';
import {randomUUID, createHmac} from 'node:crypto';
import {createInterface} from 'node:readline';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {WebSocketServer} from 'ws';
import {buildEntry} from '../build.mjs';

const exec = promisify(execFile);
test('shipped entry exactly matches the current sources and release version', () =>
  buildEntry(fileURLToPath(new URL('../', import.meta.url)), true));
for (const [projectLocal, coordinated] of [
  [false, false],
  [true, false],
  [false, true],
])
  test(
    `installed pi (${projectLocal ? 'project HTTPS' : 'user SSH'}${coordinated ? ' project window' : ''}): A → B reload authenticates the same conversation`,
    {timeout: 90000},
    async (t) => {
      const source = projectLocal
        ? 'git:github.com/baxassist/bax-pi-agent'
        : 'git:git@github.com:baxassist/bax-pi-agent.git';
      const root = await mkdtemp(join(tmpdir(), 'bax-update-'));
      t.after(() => rm(root, {recursive: true, force: true}));
      const upstream = join(root, 'upstream'),
        config = join(root, 'config'),
        project = join(root, 'project');
      await Promise.all([upstream, config, project].map((p) => mkdir(p)));
      const env = {
        PATH: process.env.PATH,
        HOME: root,
        TERM: 'dumb',
        PI_UPDATE_FIXTURE: 'synthetic-update',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: `url.file://${upstream}.insteadOf`,
        GIT_CONFIG_VALUE_0: projectLocal
          ? 'https://github.com/baxassist/bax-pi-agent'
          : 'git@github.com:baxassist/bax-pi-agent.git',
        GIT_ALLOW_PROTOCOL: 'file',
        npm_config_offline: 'true',
      };
      const git = (...args) => exec('git', args, {cwd: upstream, env});
      const base = fileURLToPath(new URL('../', import.meta.url));
      for (const name of [
        'extension.ts',
        'updates.ts',
        'recover.mjs',
        'registration.js',
        'model-catalog.js',
        'owner-reader.js',
        'project-window.js',
        'project-commands.js',
        'launch-owner.js',
        'owner-worker.js',
        'native-pump.js',
        'native-route.js',
        'native-name.js',
        'terminal-tasks.js',
        'managed-admission.js',
        'managed-host.js',
        'managed-profile.js',
        'managed-windows.js',
        'native-delivery.js',
        'owner-wire.js',
        'owner-process.js',
        'owner-socket.js',
        'owner-relay.js',
        'coordinator-queue.js',
        'queue-payload.js',
        'project-owner.js',
        'relay.js',
        'voice.js',
        'conversation.js',
        'project.js',
        'power.js',
        'pictures.js',
        'view.js',
        '.gitignore',
      ])
        await copyFile(join(base, name), join(upstream, name));
      const manifest = JSON.parse(await readFile(join(base, 'package.json')));
      const lock = JSON.parse(await readFile(join(base, 'package-lock.json')));
      const publish = async (version) => {
        lock.version = lock.packages[''].version = version;
        await writeFile(join(upstream, 'package-lock.json'), JSON.stringify(lock, null, 2) + '\n');
        await writeFile(
          join(upstream, 'package.json'),
          JSON.stringify({...manifest, version}, null, 2) + '\n'
        );
        await buildEntry(upstream);
        await git('add', '.');
        await git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-qm', version);
      };
      await git('init', ...(projectLocal ? [] : ['--object-format=sha256']), '-qb', 'main');
      await publish('8.0.1');
      await exec(
        'pi',
        ['--agent-dir', config, 'install', ...(projectLocal ? ['--local', '--approve'] : []), source],
        {cwd: project, env}
      );
      const session = randomUUID(),
        agent = randomUUID(),
        key = randomUUID(),
        secret = 'x'.repeat(43),
        frames = [],
        notices = [];
      let calls = 0,
        finishTurn;
      const model = createServer(async (req, res) => {
        for await (const _ of req) {
        }
        calls++;
        res.writeHead(200, {'Content-Type': 'text/event-stream'});
        const chunk = (delta, finish_reason = null) =>
          'data: ' +
          JSON.stringify({
            id: 's',
            object: 'chat.completion.chunk',
            model: 'fixture',
            choices: [{index: 0, delta, finish_reason}],
          }) +
          '\n\n';
        if (calls === 1) {
          const tools = ['bax_update', 'bax_update', ...(projectLocal ? ['bax_ask'] : [])].map(
            (name, index) => ({
              index,
              id: 'call' + index,
              type: 'function',
              function: {
                name,
                arguments:
                  name === 'bax_ask' ? JSON.stringify({text: 'Когда обновить?', options: ['Сейчас']}) : '{}',
              },
            })
          );
          res.end(
            chunk({role: 'assistant', tool_calls: tools}) + chunk({}, 'tool_calls') + 'data: [DONE]\n\n'
          );
        } else if (calls > 2)
          res.end(
            chunk({role: 'assistant', content: 'Ответ принят.'}) + chunk({}, 'stop') + 'data: [DONE]\n\n'
          );
        else {
          res.write(chunk({role: 'assistant', content: 'Текущая задача завершается.'}));
          finishTurn = () => res.end(chunk({}, 'stop') + 'data: [DONE]\n\n');
        }
      });
      model.listen(0, '127.0.0.1');
      await once(model, 'listening');
      const url = `127.0.0.1:${model.address().port}`,
        wss = new WebSocketServer({server: model});
      let peer,
        rejectedNewSocket = false;
      t.after(() => {
        for (const socket of wss.clients) socket.terminate();
        wss.close();
        model.closeAllConnections();
        model.close();
      });
      wss.on('connection', (ws) => {
        peer = ws;
        ws.on('message', (raw) => {
          const f = JSON.parse(raw);
          frames.push(f);
          if (f.type === 'hello') ws.send(JSON.stringify({v: 1, type: 'challenge', nonce: 'n', ts: 42}));
          if (f.type === 'auth') {
            assert.equal(
              f.sign,
              createHmac('sha256', secret)
                .update('n42' + key)
                .digest('hex')
            );
            if (
              projectLocal &&
              !rejectedNewSocket &&
              frames.filter((f) => f.type === 'hello').at(-1)?.agent_version === '8.0.2'
            ) {
              rejectedNewSocket = true;
              assert.ok(!notices.some((n) => n.includes('Бакс обновлён до 8.0.2')));
              ws.terminate();
              return;
            }
            ws.send(JSON.stringify({v: 1, type: 'ready', agent}));
          }
        });
      });
      await writeFile(
        join(config, 'models.json'),
        JSON.stringify({
          providers: {
            fixture: {
              api: 'openai-completions',
              apiKey: coordinated ? '$PI_UPDATE_FIXTURE' : 'fixture',
              authHeader: coordinated,
              baseUrl: `http://${url}/v1`,
              models: [{id: 'fixture', name: 'Fixture', reasoning: false}],
            },
          },
        })
      );
      // RPC has no interactive /reload. This independent host command uses the
      // same native ctx.reload(), even if the package has failed to load.
      const reloadCommand = join(root, 'local-reload.ts');
      await writeFile(
        reloadCommand,
        "export default pi=>{pi.registerCommand('fixture-local-reload',{handler:async(_,ctx)=>{await ctx.reload();}});pi.on('session_start',(e,c)=>c.ui.notify('fixture:runtime-start','info'));};"
      );
      const child = spawn(
        'pi',
        [
          '--agent-dir',
          config,
          ...(projectLocal ? ['--approve'] : []),
          ...(coordinated ? ['-e', reloadCommand] : []),
          '--session-id',
          session,
          '--mode',
          'rpc',
          '--model',
          'fixture/fixture',
        ],
        {cwd: project, env, stdio: ['pipe', 'pipe', 'pipe']}
      );
      const exited = once(child, 'exit');
      t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exited;
      });
      child.stderr.resume();
      const rpc = (message) => child.stdin.write(JSON.stringify({type: 'prompt', message}) + '\n');
      let inputs = 0;
      const responses = new Map();
      createInterface({input: child.stdout}).on('line', (line) => {
        const e = JSON.parse(line);
        if (e.type === 'response' && e.id) responses.set(e.id, e);
        if (e.type !== 'extension_ui_request') return;
        if (e.method === 'notify') notices.push(e.message);
        if (e.method === 'input') {
          inputs++;
          child.stdin.write(
            JSON.stringify({
              type: 'extension_ui_response',
              id: e.id,
              value: `${agent}:${key}:${secret} ws://${url}/agent`,
            }) + '\n'
          );
        }
        if (e.method === 'confirm')
          child.stdin.write(
            JSON.stringify({type: 'extension_ui_response', id: e.id, confirmed: true}) + '\n'
          );
      });
      const wait = async (fn, label) => {
        for (let i = 0; i < 500; i++) {
          if (fn()) return;
          if (child.exitCode !== null) break;
          await delay(25);
        }
        assert.fail(
          `${label}; hello versions=${frames.filter((f) => f.type === 'hello').map((f) => f.agent_version)}; notices=${notices.join(';')}`
        );
      };
      rpc(coordinated ? '/bax-connect project' : '/bax-connect');
      await wait(
        () =>
          frames.some((f) => f.type === 'session.changed') &&
          (!coordinated || frames.some((f) => f.type === 'caps' && f.readonly === false)),
        'A ready'
      );
      await publish('8.0.2');
      const rid = randomUUID();
      peer.send(JSON.stringify({v: 1, type: 'run', rid, session, text: 'Обнови плагин Бакс'}));
      await wait(() => !!finishTurn, 'model continued after update tool');
      assert.equal(frames.filter((f) => f.type === 'hello').length, 1);
      finishTurn();
      if (projectLocal) {
        await wait(
          () => frames.some((f) => f.type === 'done' && f.status === 'completed'),
          'original turn finished'
        );
        const question = frames.find((f) => f.type === 'question' && f.kind === 'choice');
        assert.ok(question);
        rpc('/bax-status');
        await wait(
          () => notices.some((n) => n.includes('8.0.1 · на связи')),
          'A remains active until answer'
        );
        peer.send(
          JSON.stringify({
            v: 1,
            type: 'answer',
            session,
            rid: randomUUID(),
            question_id: question.question_id,
            verdict: 'choice',
            remember: false,
            option: 'Сейчас',
          })
        );
        await wait(
          () => frames.some((f) => f.type === 'question.resolved' && f.question_id === question.question_id),
          'same question resolved'
        );
      }
      const notice = (text) =>
        frames.some((f) => f.type === 'message' && f.kind === 'event' && f.text.includes(text));
      await wait(() => notice('Бакс обновлён до 8.0.2'), 'B must confirm itself');
      const hellos = frames.filter((f) => f.type === 'hello');
      assert.deepEqual(
        hellos.map((f) => f.agent_version),
        projectLocal ? ['8.0.1', '8.0.2', '8.0.2'] : ['8.0.1', '8.0.2']
      );
      assert.ok(
        hellos.every(
          (f) => f.session_id === session && f.install_id === hellos[0].install_id && f.key_id === key
        )
      );
      const done = frames.findIndex((f) => f.type === 'done' && f.status === 'completed');
      assert.ok(done >= 0 && done < frames.indexOf(hellos[1]));
      assert.equal(inputs, 1);
      assert.equal(calls, projectLocal ? 3 : 2);
      const history = randomUUID();
      peer.send(JSON.stringify({v: 1, type: 'subscribe', session, rid: history}));
      await wait(
        () => frames.some((f) => f.type === 'history.done' && f.history_rid === history),
        'restored history'
      );
      const rows = frames.filter((f) => f.type === 'message' && f.history_rid === history);
      assert.equal(
        rows.filter((f) =>
          coordinated ? f.kind === 'user' && f.text === 'Обнови плагин Бакс' : f.rid === rid
        ).length,
        1
      );
      assert.equal(
        rows.filter((f) => f.kind === 'event' && f.text.includes('Бакс обновлён до 8.0.2')).length,
        1
      );
      rpc('/bax-update');
      await wait(() => notice('8.0.2 уже актуален'), 'no-op update');
      const workingHead = (await git('rev-parse', 'HEAD')).stdout.trim();
      await publish('8.0.3');
      await writeFile(join(upstream, 'bax-extension.ts'), 'throw Error("broken fixture")');
      await git('add', '.');
      await git(
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'user.name=Test',
        'commit',
        '-qm',
        'broken loader'
      );
      rpc('/bax-update');
      await wait(() => notice('Прежняя версия осталась'), 'failed candidate, do not replace B');
      const checkout = join(
        projectLocal ? join(project, '.pi') : config,
        'git',
        'github.com',
        'baxassist',
        'bax-pi-agent'
      );
      assert.equal(
        (await exec('git', ['-C', checkout, 'rev-parse', 'HEAD'], {env})).stdout.trim(),
        workingHead
      );
      const settings = join(projectLocal ? join(project, '.pi') : config, 'settings.json');
      const originalSettings = await readFile(settings, 'utf8');
      await writeFile(
        settings,
        JSON.stringify({...JSON.parse(originalSettings), packages: [source + '@' + workingHead]})
      );
      rpc('/bax-update');
      await wait(() => notice('Установка не найдена однозначно'), 'do not override a pin');
      await writeFile(settings, originalSettings);
      await rename(upstream, upstream + '-offline');
      rpc('/bax-update');
      await wait(() => notice('Не удалось проверить'), 'offline failure');
      assert.equal(frames.filter((f) => f.type === 'hello').length, hellos.length);
      if (coordinated) {
        await rename(upstream + '-offline', upstream);
        await publish('8.0.4');
        const entry = join(upstream, 'bax-extension.ts');
        await writeFile(
          entry,
          `if(process.env.PI_UPDATE_FIXTURE)throw Error('fixture-main-load');\n` +
            (await readFile(entry, 'utf8'))
        );
        await git('add', '.');
        await git(
          '-c',
          'user.email=test@example.invalid',
          '-c',
          'user.name=Test',
          'commit',
          '-qm',
          'loads in probe only'
        );
        const broken = (await git('rev-parse', 'HEAD')).stdout.trim(),
          starts = notices.filter((n) => n === 'fixture:runtime-start').length;
        rpc('/bax-update');
        await wait(() => notices.some((n) => n.includes('8.0.4 установлен. Ждём')), 'passed isolated probe');
        await wait(
          () => peer.readyState === 3 && notices.filter((n) => n === 'fixture:runtime-start').length > starts,
          'new host runtime started without the failed package'
        );
        const id = randomUUID();
        child.stdin.write(JSON.stringify({type: 'get_commands', id}) + '\n');
        await wait(() => responses.has(id), 'main commands readback');
        assert(!responses.get(id).data.commands.some((c) => c.name === 'bax-status'));
        const recovery = join(checkout, '.git', 'bax-update-recovery', 'recover.mjs');
        const restore = () => exec(process.execPath, [recovery, '--restore'], {env, cwd: project});
        const local = join(checkout, 'unrelated-local-edit');
        await writeFile(local, 'preserve me');
        await assert.rejects(restore());
        assert.equal(await readFile(local, 'utf8'), 'preserve me');
        assert.equal((await exec('git', ['-C', checkout, 'rev-parse', 'HEAD'], {env})).stdout.trim(), broken);
        await rm(local);
        await restore();
        assert.equal(
          (await exec('git', ['-C', checkout, 'rev-parse', 'HEAD'], {env})).stdout.trim(),
          workingHead
        );
        assert.equal(
          (await exec('git', ['-C', checkout, 'rev-parse', 'refs/heads/main'], {env})).stdout.trim(),
          broken
        );
        rpc('/fixture-local-reload');
        await wait(
          () =>
            frames.filter((f) => f.type === 'hello').length > hellos.length &&
            notice('Обновление не подтверждено.'),
          'restored A handler ready'
        );
        const restored = frames.filter((f) => f.type === 'hello').at(-1);
        assert.equal(restored.agent_version, '8.0.2');
        assert.equal(restored.session_id, session);
        assert.equal(restored.install_id, hellos[0].install_id);
        assert.equal(inputs, 1);
        assert.equal(calls, 2);
        assert(!notices.some((n) => n.includes('обновлён до 8.0.4')));
        rpc('/bax-update');
        await wait(() => notice('Эта ревизия уже не загрузилась'), 'no retry of failed candidate');
        const next = randomUUID();
        peer.send(JSON.stringify({v: 1, type: 'run', session, rid: next, text: 'После возврата'}));
        await wait(
          () => frames.some((f) => f.type === 'run.received' && f.rid === next),
          'old window can receive new task'
        );
        await wait(() => calls === 3, 'new task called model once');
        await publish('8.0.5');
        rpc('/bax-update');
        await wait(() => notice('Бакс обновлён до 8.0.5'), 'normal update after recovery');
        assert.equal(inputs, 1);
        assert.equal(calls, 3);
      }
    }
  );
