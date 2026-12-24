import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, writeFile, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync, spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {randomUUID, createHmac} from 'node:crypto';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {WebSocketServer} from 'ws';
import {bindingFile, parseRegistration, save} from '../registration.js';
import {deliveredChoice, page, taskContent, hasUnresolvedIntent} from '../conversation.js';

test('session replacement requires exact string IDs in the native intent journal', () => {
  const rid = randomUUID();
  const intent = {type: 'custom', customType: 'bax.pi.intent', data: {rid}};
  const echo = {type: 'custom_message', customType: 'bax.pi.task', details: {rid}};
  const reject = {type: 'custom', customType: 'bax.pi.rejected', data: {rid}};
  for (const invalid of [undefined, null, [rid], 0, true, '']) {
    assert.equal(hasUnresolvedIntent([{...intent, data: {rid: invalid}}]), true);
    assert.equal(hasUnresolvedIntent([intent, {...echo, details: {rid: invalid}}]), true);
    assert.equal(hasUnresolvedIntent([intent, {...reject, data: {rid: invalid}}]), true);
  }
  assert.equal(hasUnresolvedIntent([intent, {...echo, details: {rid: randomUUID()}}]), true);
  assert.equal(hasUnresolvedIntent([intent, echo]), false);
  assert.equal(hasUnresolvedIntent([intent, reject]), false);
  assert.equal(hasUnresolvedIntent([echo, intent]), true);
});

test('manual resolution, a foreign entry or ambiguous evidence cannot acknowledge a choice', () => {
  const question_id = randomUUID();
  const q = {type: 'custom', customType: 'bax.pi.question', data: {question_id, text: 'Когда?'}};
  const closed = {type: 'custom', customType: 'bax.pi.resolved', data: question_id};
  const native = {type: 'custom_message', customType: 'bax.pi.task', details: {answer: question_id}, content: 'Когда?\nОтвет: Сейчас'};
  assert.equal(deliveredChoice([q, closed], question_id, 'Сейчас'), false);
  assert.equal(deliveredChoice([q, closed, {...native, details: {answer: randomUUID()}}], question_id, 'Сейчас'), false);
  assert.equal(deliveredChoice([q, native, native], question_id, 'Сейчас'), false);
  assert.equal(deliveredChoice([q, native], question_id, 'Сейчас'), true);
});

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
test('history links a voice message to its recording, never to the job receipt', () => {
  const rid = randomUUID(), client = randomUUID(), session = randomUUID();
  const row = details => page([{id:randomUUID(), type:'custom_message', customType:'bax.pi.task',
    details, content:'same'}], 0, 10, session)[0];
  assert.equal(row({rid}).rid, rid);
  assert.equal(row({rid, voice_client:client}).rid, client);
  for (const bad of [null, 1, '', 'not-a-uuid', [client]]) {
    assert.equal(Object.hasOwn(row({rid, voice_client:bad}), 'rid'), false);
    assert.equal(Object.hasOwn(row({rid:bad, voice_client:client}), 'rid'), false);
  }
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
test('steps survive pagination by call ID without arguments, private paths or output', () => {
  const call = (id, name, args) => ({type:'toolCall', id, name, arguments:args});
  const result = (id, toolName, isError=false) => ({type:'message', id:`result-${id}`,
    message:{role:'toolResult', toolCallId:id, toolName, isError, content:'PRIVATE OUTPUT'}});
  const calls = {type:'message',id:'calls',message:{role:'assistant',content:[
    call('a','read',{path:'/PRIVATE/First.swift'}), call('b','read',{path:'Second.swift'}),
    call('c','bash',{command:'git status -- PRIVATE'}), call('d','read',{path:'.env'}),
    call('e','edit',{path:'First.swift',edits:['PRIVATE']}), call('f','PRIVATE',{})]}};
  const entries = [calls,result('b','read'),result('a','read'),result('c','bash',true),
    result('d','read'),result('e','edit'),result('f','PRIVATE'),result(null,'read')];
  const rows = page(entries,0,20,'s');
  assert.deepEqual(rows.map(x=>x.text), ['Прочитан файл Second.swift','Прочитан файл First.swift',
    'Ошибка: проверка состояния Git','Прочитан файл','Изменён файл First.swift']);
  assert.ok(rows.every(x=>x.kind==='tool'));
  assert.ok(!JSON.stringify(rows).includes('PRIVATE'));
  assert.deepEqual(page(entries,rows[2].id,2,'s'),rows.slice(0,2));
  assert.deepEqual(page([calls,calls,result('a','read')],0,10,'s'),[]);
});
test('terminal steps use fixed activity names, never shell arguments, arbitrary program names or output', () => {
  const cases = [
    ['  python3 -m pytest PRIVATE', 'Запуск тестов Python'],
    ['python3 -m py_compile PRIVATE', 'Проверка синтаксиса Python'],
    ['node --test PRIVATE', 'Запуск тестов Node.js'],
    ['node PRIVATE', 'Запуск Node.js'],
    ['npm run build -- PRIVATE', 'Сборка проекта'],
    ['git diff -- PRIVATE', 'Просмотр изменений в Git'],
    ['rg PRIVATE', 'Поиск по коду'],
    ['cd /PRIVATE && node --check PRIVATE', 'Проверка синтаксиса JavaScript'],
    ['git -C PRIVATE log', 'Просмотр истории Git'],
    ['git\ndiff PRIVATE', 'Выполнена команда в терминале'],
    ['pytest-PRIVATE', 'Выполнена команда в терминале'],
    ['PRIVATE=1 npm test', 'Выполнена команда в терминале'],
    ['echo "git diff PRIVATE"', 'Выполнена команда в терминале'],
    ['PRIVATE', 'Ошибка при выполнении команды в терминале', true],
  ];
  const entries = cases.flatMap(([command,,isError = false], i) => [
    {type:'message',id:`a${i}`,message:{role:'assistant',content:[
      {type:'toolCall', id:`c${i}`,name:'bash',arguments:{command}}]}},
    {type:'message',id:`r${i}`,message:{role:'toolResult',toolName:'bash',toolCallId:`c${i}`,isError,content:'PRIVATE'}},
  ]);
  const rows = page(entries,0,20,'s');
  assert.deepEqual(rows.map(x=>x.text), cases.map(([,text])=>text));
  assert.equal(new Set(rows.map(x=>x.message_id)).size, cases.length);
  assert.ok(!JSON.stringify(rows).includes('PRIVATE'));
});
test('history limits count conversation messages, not steps or notices', () => {
  const entries = [];
  for (let i = 0; i < 41; ++i) {
    const role = i % 2 ? 'assistant' : 'user';
    entries.push({type:'message', id:`m${i}`, message:{role,content:`Message ${i}`}});
    const calls = Array.from({length:6}, (_,n)=>({type:'toolCall', id:`call-${i}-${n}`, name:'read', arguments:{path:'App.swift'}}));
    entries.push({type:'message',id:`calls${i}`,message:{role:'assistant',content:calls}});
    for (const call of calls) entries.push({type:'message',id:`result-${call.id}`,
      message:{role:'toolResult',toolCallId:call.id,toolName:call.name,isError:false,content:'PRIVATE'}});
  }
  entries.push({type:'custom',customType:'bax.pi.update.notice',id:'notice',data:'Updated'});
  const tail = page(entries,0,20,'s');
  const dialog = rows => rows.filter(r=>['user','assistant'].includes(r.kind));
  assert.equal(dialog(tail).length,20);
  assert.equal(tail[0].text,'Message 21');
  assert.equal(tail.filter(r=>r.kind==='tool').length,120);
  const older = page(entries,tail[0].id,30,'s');
  assert.equal(dialog(older).length,21);
  const all = [...older,...tail];
  assert.equal(all.length,41*7+1);
  assert.equal(new Set(all.map(r=>r.message_id)).size,all.length);
  assert.deepEqual(page(entries,older[0].id,20,'s'),[]);
  assert.ok(!JSON.stringify(all).includes('PRIVATE'));
});
test('colliding timestamps, compaction, interrupted message and a branch keep independent IDs', () => {
  const session = randomUUID(),
    ts = 1730000000000;
  const history = Array.from({length: 350}, (_, i) => ({
    type: 'message',
    id: `entry-${i}`,
    message: {role: 'assistant', content: 'Ответ ' + i, timestamp: ts},
    timestamp: new Date(ts).toISOString(),
  }));
  const stable = randomUUID(),
    marker = {
      type: 'custom',
      customType: 'bax.pi.assistant.meta',
      id: 'meta',
      data: {message_id: stable, turn_id: 't', effort: 'low', timestamp: ts},
    };
  const tail = {
    type: 'message',
    id: 'partial',
    parentId: marker.id,
    message: {role: 'assistant', model: 'original', timestamp: ts, content: 'часть', stopReason: 'aborted'},
  };
  const a = [...history, marker, tail, {type: 'compaction', id: 'c'}],
    b = [...history.slice(0, 200), marker, tail];
  let before = 0,
    rows = [];
  for (;;) {
    const batch = page(a, before, 23, session);
    if (!batch.length) break;
    rows = [...batch, ...rows];
    before = batch[0].id;
  }
  assert.equal(rows.length, 351);
  assert.equal(new Set(rows.map((r) => r.message_id)).size, 351);
  for (const key of ['message_id', 'turn_id', 'created_at', 'model', 'effort', 'text'])
    assert.equal(page(b, 0, 1, session)[0][key], rows.at(-1)[key]);
  assert.equal(rows.at(-1).message_id, stable);
  assert.equal(rows.at(-1).effort, 'low');
});
test('history uses entry and parent IDs, never the timestamp or adjacency', () => {
  const session = randomUUID(), stable = randomUUID();
  const entry = id => ({type:'message', id, message:{role:'assistant', content:'same', timestamp:33}});
  const first = entry('first'), second = entry('second');
  const pair = page([first, second], 0, 10, session);
  assert.equal(pair[0].message_id, page([first], 0, 1, session)[0].message_id);
  assert.equal(pair[1].message_id, page([second], 0, 1, session)[0].message_id);
  assert.notEqual(pair[0].message_id, pair[1].message_id);
  const marker = {type:'custom', customType:'bax.pi.assistant.meta', id:'meta',
    data:{message_id:stable, turn_id:'t', timestamp:123}};
  second.parentId = marker.id;
  const rows = page([marker, first, second], 0, 10, session);
  assert.equal(rows[1].message_id, stable);
  assert.equal(rows[0].message_id, pair[0].message_id);
  const anonymous = page([entry(undefined), entry(undefined)], 0, 10, session);
  assert.notEqual(anonymous[0].message_id, anonymous[1].message_id);
});
test('invalid attachments reject the whole task', () => {
  const f = {text: 'Hello', rid: randomUUID()};
  assert.throws(() => taskContent({...f, attachments: [{mime: 'image/png', data: 'AA=='}]}));
  assert.deepEqual(taskContent(f), [{type: 'text', text: 'Hello'}]);
});

test(
  'real pi: create an empty native session remotely, keep the old history, and return without a model call',
  {timeout: 30000},
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'bax-pi-session-create-')),
      configDir = join(root, 'config'), cwd = join(root, 'project');
    await mkdir(configDir); await mkdir(cwd);
    const oldSession = randomUUID(), frames = [], peers = [], requests = [];
    const stamp = new Date().toISOString(), safeCwd = cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-');
    const sessionDir = join(configDir, 'sessions', `--${safeCwd}--`);
    await mkdir(sessionDir, {recursive:true});
    const oldPath = join(sessionDir, `${stamp.replace(/[:.]/g,'-')}_${oldSession}.jsonl`);
    await writeFile(oldPath, [
      JSON.stringify({type:'session',version:3,id:oldSession,timestamp:stamp,cwd}),
      JSON.stringify({type:'message',id:'seed0001',parentId:null,timestamp:stamp,message:{role:'user',content:'Исходная история остаётся на месте',timestamp:Date.now()}}),
      '',
    ].join('\n'));
    const http = createServer(async (req, res) => {
      for await (const _ of req) {}
      requests.push(req.url); res.writeHead(500); res.end();
    });
    http.listen(0, '127.0.0.1'); await once(http, 'listening');
    const server = new WebSocketServer({server: http}), port = http.address().port;
    const pairing = `${randomUUID()}:${randomUUID()}:${'x'.repeat(43)}`;
    const config = parseRegistration(`${pairing} ws://127.0.0.1:${port}/agent`);
    const sourceFile = await bindingFile(configDir, cwd, oldSession);
    const saved = await save(configDir, sourceFile, {...config, session_id: oldSession});
    await writeFile(join(configDir, 'models.json'), JSON.stringify({providers:{fixture:{api:'openai-completions',apiKey:'synthetic',baseUrl:`http://127.0.0.1:${port}/v1`,models:[{id:'fixture',name:'Fixture',reasoning:false,input:['text']} ]}}}));
    let peer, busySession, returning = false;
    server.on('connection', ws => {
      peer = ws; peers.push(ws);
      let hello;
      ws.on('message', raw => {
        const f = JSON.parse(raw); frames.push(f);
        if (f.type === 'hello') {
          hello = f;
          ws.send(JSON.stringify({v:1,type:'challenge',nonce:'fixture',ts:42}));
        }
        if (f.type === 'auth') {
          if ((hello.session_id !== oldSession && !busySession) || (returning && hello.session_id === oldSession)) {
            busySession = hello.session_id;
            returning = false;
            ws.send(JSON.stringify({v:1,type:'error',source:'relay',scope:'connection',code:'agent_busy'}));
          } else ws.send(JSON.stringify({v:1,type:'ready',agent:saved.agent,user:'owner'}));
        }
      });
    });
    const child = spawn('pi',['--agent-dir',configDir,'--session',oldPath,'--offline','--mode','rpc','--no-extensions','--no-skills','-e',fileURLToPath(new URL('../',import.meta.url)),'--model','fixture/fixture'],{cwd,env:{PATH:process.env.PATH,HOME:root,TERM:'dumb'},stdio:['pipe','pipe','pipe']});
    const exit = once(child,'exit'), rpcEvents=[], stderr=[];
    child.stderr.on('data', chunk => stderr.push(chunk.toString()));
    t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill(); await exit; for(const ws of server.clients)ws.terminate();server.close();http.closeAllConnections();http.close();await rm(root,{recursive:true,force:true});});
    createInterface({input:child.stdout}).on('line',line=>{const event=JSON.parse(line);rpcEvents.push(event);if(event.type==='extension_ui_request') child.stdin.write(JSON.stringify({type:'extension_ui_response',id:event.id,value:event.options?.[0]})+'\n');});
    const wait = async fn => { for(let i=0;i<500;i++){const value=frames.find(fn);if(value)return value;if(child.exitCode!==null)break;await delay(20);} assert.fail('Missing relay frame: '+frames.map(f=>f.type).join(',')+'; errors='+JSON.stringify(frames.filter(f=>f.type==='error'))+'; rpc='+JSON.stringify(rpcEvents)+'; stderr='+stderr.join('').slice(-1800)); };
    await wait(f=>f.type==='session.changed'&&f.session===oldSession);
    const listRid=randomUUID(); peer.send(JSON.stringify({v:1,type:'sessions.list',archived:false,session:oldSession,rid:listRid}));
    const original=await wait(f=>f.type==='sessions'&&f.rid===listRid);
    assert.deepEqual(original.items.map(item=>item.session),[oldSession]);
    peer.send(JSON.stringify({v:1,type:'sessions.list',archived:false}));
    const iosList = await wait(f=>f.type==='sessions'&&!f.rid);
    assert.equal(iosList.selected,oldSession);
    const createRid=randomUUID().toUpperCase(); peer.send(JSON.stringify({v:1,type:'session.select',session:'new',expected_session:oldSession,archived:false,rid:createRid,feed_prompt:'Начальная инструкция'}));
    const changed=await wait(f=>f.type==='session.changed'&&f.rid===createRid);
    assert.notEqual(changed.session,oldSession);
    assert.equal(peers.length,3,'retry only the connection after a busy handoff');
    assert.equal(changed.session,busySession);
    assert.deepEqual(frames.filter(f=>f.type==='hello').map(f=>f.session_id),[oldSession,busySession,busySession]);
    assert.equal(frames.filter(f=>f.type==='auth').length,3);
    assert.equal(frames.filter(f=>f.type==='session.changed'&&f.rid===createRid).length,1);
    assert.equal(requests.length,0,'creating a session does not call the selected model');
    const obsolete = randomUUID();
    peer.send(JSON.stringify({v:1,type:'history',session:changed.session,rid:obsolete}));
    await wait(f => f.type === 'error' && f.rid === obsolete && f.operation === 'history');
    assert.ok(!frames.some(f => f.history_rid === obsolete && f.type === 'history.done'));
    const emptyRid=randomUUID(); peer.send(JSON.stringify({v:1,type:'history',history_format:'fast.v1',session:changed.session,rid:emptyRid}));
    await wait(f=>f.type==='history.done'&&f.history_rid===emptyRid);
    assert.equal(frames.filter(f=>f.type==='message'&&f.history_rid===emptyRid).length,0);
    const listAgain=randomUUID(); peer.send(JSON.stringify({v:1,type:'sessions.list',archived:false,session:changed.session,rid:listAgain}));
    const rows=await wait(f=>f.type==='sessions'&&f.rid===listAgain);
    assert.deepEqual(new Set(rows.items.map(item=>item.session)),new Set([oldSession,changed.session]));
    returning = true;
    const returnRid=randomUUID(); peer.send(JSON.stringify({v:1,type:'session.select',session:oldSession,expected_session:changed.session,archived:false,rid:returnRid}));
    const returned=await wait(f=>f.type==='session.changed'&&f.rid===returnRid);
    assert.equal(returned.session,oldSession);
    assert.equal(busySession,oldSession);
    assert.deepEqual(frames.filter(f=>f.type==='hello').map(f=>f.session_id),
      [oldSession,changed.session,changed.session,oldSession,oldSession]);
    assert.equal(frames.filter(f=>f.type==='session.changed'&&f.rid===returnRid).length,1);
    const restoredStats = await wait(f => f.type === 'stats' && f.session === oldSession && frames.indexOf(f) > frames.indexOf(returned));
    assert.ok(restoredStats.context.max > 0 && restoredStats.context.used > 0);
    async function command(type, fields = {}, response = 'sessions') {
      const rid = randomUUID();
      peer.send(JSON.stringify({v:1,type,rid,expected_session:oldSession,...fields}));
      const frame = await wait(f => f.rid === rid && [response,'error'].includes(f.type));
      assert.equal(frame.type, response, frame.message);
      return frame;
    }
    const target = {session:changed.session};
    const listed = await command('sessions.list',{archived:false});
    assert.ok(listed.items.some(row=>row.session===changed.session),'empty conversation survives leaving it');
    const refused=await command('session.rename',{...target,title:'Заметки',expected_session:changed.session},'error');
    assert.equal(refused.session,target.session);
    assert.equal(refused.operation,'session.rename');
    for (const invalid of [{},{archived:null},{archived:0},{archived:'false'},{archived:false,cursor:null},{archived:false,cursor:'0'}]) {
      const failure=await command('sessions.list',invalid,'error');
      assert.equal(failure.operation,'sessions.list');
    }
    await command('session.rename',{session:randomUUID(),title:'Чужая'},'error');
    await command('session.rename',{...target,title:'я'.repeat(101)},'error');
    for (const title of ['не\nстрока','имя\n','имя\u007f','имя\u0085','имя\u2028','имя\u2029'])
      await command('session.rename',{...target,title},'error');
    const limit = '😀'.repeat(100);
    assert.equal((await command('session.rename',{...target,title:`  ${limit}  `},'session.renamed')).title,limit);
    const renamed = await command('session.rename',{...target,title:'Заметки'},'session.renamed');
    assert.equal(renamed.session,changed.session);
    assert.equal(renamed.title,'Заметки');
    const more=await command('sessions.list',{archived:false,cursor:'1'});
    assert.equal(more.items.length,1);assert.equal(more.append,true);
    await command('session.close',{session:oldSession},'error');
    await command('session.close',target,'session.changed');
    assert.deepEqual((await command('sessions.list',{archived:false})).items.map(row=>row.session),[oldSession]);
    const archived = await command('sessions.list',{archived:true});
    assert.equal(archived.archived,true);
    assert.deepEqual(archived.items.map(row=>row.title),['Заметки']);
    const denied = await command('session.select',{...target,archived:false},'error');
    assert.equal(denied.operation,'session.select');
    assert.equal(denied.session,target.session);
    for (const archived of [undefined,null,0,'false']) {
      const invalid = await command('session.select',{...target,archived},'error');
      assert.equal(invalid.session,target.session);
      assert.notEqual(invalid.code,'session_command_failed','reject incomplete command before SDK');
    }
    const historyRid=randomUUID(); peer.send(JSON.stringify({v:1,type:'history',history_format:'fast.v1',session:oldSession,rid:historyRid}));
    await wait(f=>f.type==='history.done'&&f.history_rid===historyRid);
    assert.ok(frames.some(f=>f.type==='message'&&f.history_rid===historyRid&&f.text==='Исходная история остаётся на месте'));
    const reopened = await command('session.select',{...target,archived:true},'session.changed');
    assert.equal(reopened.session, changed.session);
    assert.equal(reopened.title, 'Заметки');
    assert.equal((await command('sessions.list',{archived:true})).items.length,0);
    assert.equal(requests.length,0);
  }
);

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
    await writeFile(join(cwd, 'AGENTS.md'), 'Instruction contents remain local to the model.');
    execFileSync('git', ['init', '-q', cwd]);
    await writeFile(join(cwd, 'notes.md'), 'из индекса');
    execFileSync('git', ['-C', cwd, 'add', 'notes.md']);
    await writeFile(join(cwd, 'notes.md'), 'текущая правка');
    const session = randomUUID(),
      rid = randomUUID(),
      received = [],
      requests = [];
    let nextTool, holdChoice = false, releaseChoice, refuseNext = false;
    let holdSummary;
    const finishFirst = Promise.withResolvers();
    t.after(() => finishFirst.resolve());
    const http = createServer(async (req, res) => {
      const chunks = [];
      for await (const part of req) chunks.push(part);
      requests.push(JSON.parse(Buffer.concat(chunks)));
      if (holdSummary) await holdSummary.promise;
      if (refuseNext) {
        refuseNext = false; // Historical text in a later summary is not another failure.
        res.writeHead(400, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({error: {message: 'fixture rejection', type: 'invalid_request_error'}}));
        return;
      }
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
        if (call.function.name === 'bax_ask' && holdChoice) {
          holdChoice = false;
          releaseChoice = Promise.withResolvers();
        }
        const intro = releaseChoice ? sse({role: 'assistant', content: 'Уточню время.'}) : '';
        res.end(intro + sse({role: 'assistant', tool_calls: [call]}) + sse({}, 'tool_calls') + 'data: [DONE]\n\n');
        return;
      }
      if (releaseChoice) await releaseChoice.promise;
      const finalInput = JSON.stringify(
        requests
          .at(-1)
          .messages.filter((m) => m.role === 'user')
          .at(-1)
      );
      const output = finalInput.includes('Новый ход после отмены')
        ? 'Результат\\n![Готово](result.png)\\n![Нет файла](absent.png)'.replaceAll('\\n', '\n')
        : 'Ответ стенда';
      if (requests.length === 1) {
        res.write(sse({role: 'assistant', content: 'Ответ '}));
        await finishFirst.promise;
        res.end(sse({content: 'стенда'}) + sse({}, 'stop') + 'data: [DONE]\n\n');
      } else res.end(sse({role: 'assistant', content: output}) + sse({}, 'stop') + 'data: [DONE]\n\n');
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
            models: [
              {id: 'fixture', name: 'Fixture', reasoning: false, input: ['text', 'image'], contextWindow: 96000},
              {id: 'other', name: 'Other fixture', reasoning: true},
            ],
          },
        },
      })
    );
    const send = (type, fields = {}) => peer.send(JSON.stringify({v: 1, type,
      ...(['subscribe','history'].includes(type) && {history_format:'fast.v1'}), ...fields}));
    server.on('connection', (ws) => {
      peer = ws;
      ws.on('message', (raw) => {
        const f = JSON.parse(raw);
        received.push(f);
        if (f.type === 'hello') send('challenge', {nonce: 'synthetic', ts: 42});
        if (f.type === 'auth') send('ready', {agent: cfg.agent, user: 'owner'});
        if (f.type === 'feed.publish') {
          if (f.publication_key === 'refused')
            send('feed.published', {rid: f.rid, published: false, reason: 'stream_disabled'});
          else ws.terminate();
        }
      });
    });
    const boundary = join(cwd, 'boundary.mjs');
    const entered = join(cwd, 'boundary-entered'), release = join(cwd, 'boundary-release');
    await writeFile(boundary, `import {stat, writeFile} from 'node:fs/promises';
      import {setTimeout as delay} from 'node:timers/promises';
      export default (pi) => {
        let once = false;
        pi.on('agent_end', async () => {
          if (once) return;
          once = true;
          await writeFile(${JSON.stringify(entered)}, '');
          for (let i=0; i<250; i++) {
            if (await stat(${JSON.stringify(release)}).catch(() => null)) return;
            await delay(20);
          }
          throw Error('Test did not release agent_end');
        });
      };`);
    const launch = (resume) =>
      spawn(
        'pi',
        [
          '--agent-dir',
          config,
          resume ? '--session' : '--session-id',
          session,
          '--offline',
          '--mode',
          'rpc',
          '--no-extensions',
          '--no-skills',
          '-e',
          fileURLToPath(new URL('../', import.meta.url)),
          ...(resume ? [] : ['--model', 'fixture/fixture', '-e', boundary]),
        ],
        {cwd, env: {PATH: process.env.PATH, HOME: root, TERM: 'dumb'}, stdio: ['pipe', 'pipe', 'pipe']}
      );
    let child = launch(false);
    const rpc = (f) => child.stdin.write(JSON.stringify(f) + '\n');
    const commands = [];
    createInterface({input: child.stdout}).on('line', (line) => {
      const e = JSON.parse(line);
      if (e.type === 'response') commands.push(e);
      if (e.type !== 'extension_ui_request') return;
      if (e.method === 'input')
        rpc({
          type: 'extension_ui_response',
          id: e.id,
          value: e.title === 'Когда?' ? 'Утром' : e.title.startsWith('Вставьте регистрацию') ? pairing : '',
        });
      if (e.method === 'select') rpc({type: 'extension_ui_response', id: e.id, value: e.options[0]});
      if (e.method === 'confirm') rpc({type: 'extension_ui_response', id: e.id, confirmed: true});
    });
    rpc({type: 'prompt', id: 'connect', message: '/bax-connect'});
    child.stderr.resume();
    let exit = once(child, 'exit');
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
    const firstChunk = await wait((f) => f.type === 'delta' && f.chunk === 'Ответ ');
    assert.ok(!received.some((f) => f.type === 'done'));
    assert.ok(Number.isSafeInteger(firstChunk.id) && firstChunk.id > 0, 'live reply needs a positive display cursor before the final message');
    const prompt = received.find(f => f.type === 'message' && f.kind === 'user' && f.rid === rid);
    assert.ok(prompt && firstChunk.id > prompt.id, 'echo before first text, not after the reply');
    send('subscribe', {rid: 'mid-stream', session});
    await wait(f => f.type === 'history.done' && f.history_rid === 'mid-stream');
    const partial = received.filter(f => f.type === 'delta' && f.history_rid === 'mid-stream');
    assert.deepEqual(partial.map(f => [f.message_id, f.chunk, f.id]), [[firstChunk.message_id, 'Ответ ', firstChunk.id]]);
    assert.equal(requests.length, 1);
    finishFirst.resolve();
    for (let i = 0; i < 150 && !(await stat(entered).catch(() => null)); i++) await delay(20);
    await stat(entered);
    const followups = [randomUUID(), randomUUID()];
    const texts = ['Сообщение на границе', 'Ответ с цитатой:\n> Ответ стенда\n\nПродолжим'];
    for (const [i, id] of followups.entries()) send('run', {rid: id, session, text: texts[i]});
    for (const id of followups) {
      const disposition = await wait((f) => f.rid === id && ['run.queued', 'error', 'run.received'].includes(f.type));
      assert.equal(disposition.type, 'run.queued', 'settling is a queue, not a validation error or a native receipt');
    }
    const boundaryVoice = randomUUID(), boundaryClient = randomUUID();
    const voiceFrame = {session, rid:boundaryVoice, client_id:boundaryClient, voice_job_id:boundaryVoice, text:'На границе голосом'};
    send('run', voiceFrame);
    const result = await wait(f => f.rid === boundaryVoice && ['voice.queued','error','voice.accepted'].includes(f.type));
    assert.equal(result.type, 'voice.queued', JSON.stringify(result));
    send('run', voiceFrame);
    const replayStart = received.length;
    send('run', {rid: followups[0], session, text: texts[0]});
    await wait((f, index) => index >= replayStart && f.rid === followups[0] && f.type === 'run.queued');
    const subscribeStart = received.length;
    send('subscribe', {rid: 'while-queued'});
    await wait((f) => f.type === 'history.done' && f.history_rid === 'while-queued');
    assert.deepEqual(received.slice(subscribeStart).filter((f) => f.type === 'run.queued').map((f) => f.rid), followups);
    assert.equal(requests.length, 1, 'a queued receipt does not claim that pi ran the message');
    await writeFile(release, '');
    for (const id of followups) await wait((f) => f.type === 'run.received' && f.rid === id);
    const boundaryStart = await wait(f => f.rid === boundaryVoice && f.type === 'voice.accepted');
    await wait(f => f.type === 'done' && f.turn_id === boundaryStart.turn_id);
    assert.equal(received.filter(f => f.type === 'voice.accepted' && f.rid === boundaryVoice).length, 1);
    assert.equal(requests.length, 4);
    assert.ok(!received.some((f) => followups.includes(f.rid) && f.type === 'error'));
    assert.ok(JSON.stringify(requests[0].messages).includes('Test request'));
    const final = await wait((f) => f.type === 'message' && f.kind === 'assistant');
    assert.equal(final.text, 'Ответ стенда');
    assert.equal(firstChunk.message_id, final.message_id);
    assert.equal(firstChunk.turn_id, final.turn_id);
    assert.equal(firstChunk.session, final.session);
    assert.equal(received.filter(f => f.type === 'message' && !f.history_rid && f.message_id === final.message_id).length, 1);
    const chunks = received.filter(f => f.type === 'delta' && !f.history_rid && f.message_id === final.message_id);
    assert.deepEqual(chunks.map(f => f.chunk), ['Ответ ', 'стенда']);
    assert.ok(chunks.every(f => f.id === firstChunk.id));
    assert.ok(received.indexOf(final) < received.findIndex(f => f.type === 'done' && f.turn_id === final.turn_id));
    send('run', {rid, session, text: 'Test request'});
    const contextStart = received.length;
    send('subscribe', {rid: 'history'});
    await wait((f) => f.type === 'history.done' && f.history_rid === 'history');
    assert.deepEqual(
      received.filter((f) => f.history_rid === 'history' && f.type === 'message').map((f) => f.text),
      ['Test request', 'Ответ стенда', texts[0], 'Ответ стенда', texts[1], 'Ответ стенда', voiceFrame.text, 'Ответ стенда']
    );
    assert.equal(requests.length, 4);
    const replay = received.slice(contextStart).filter(f => f.type === 'message' && f.history_rid === 'history' && f.message_id === final.message_id);
    assert.deepEqual(replay.map(f => [f.text, f.id]), [[final.text, final.id]]);
    const snapshot = received.slice(contextStart).find(f => f.type === 'stats' && f.session === session);
    assert.equal(snapshot?.context?.max, 96000, 'reopening the chat needs a fresh context frame');
    assert.ok(snapshot.context.used > 0);
    const reconnectStart = received.length;
    peer.terminate();
    await wait((f, index) => index >= reconnectStart && f.type === 'session.changed');
    const reconnected = await wait((f, index) => index >= reconnectStart && f.type === 'stats' && f.session === session);
    assert.deepEqual(reconnected.context, snapshot.context);
    const modelConfig = join(config, 'models.json');
    const updatedModels = JSON.parse(await readFile(modelConfig, 'utf8'));
    updatedModels.providers.fixture.models.push({id: 'new-between-opens', name: 'Updated model', reasoning: false});
    await writeFile(modelConfig, JSON.stringify(updatedModels));
    send('model.get', {session, rid: 'm'});
    const model = await wait((f) => f.type === 'model.settings' && f.rid === 'm');
    assert.equal(model.model, 'fixture/fixture');
    assert.ok(model.models.some((m) => m.model === 'fixture/new-between-opens'),
      'opening the model list must not reuse the original pi catalog');
    assert.equal(model.catalog_notice, undefined);
    const voice = randomUUID(),
      client = randomUUID();
    send('run', {session, rid: voice, client_id: client, voice_job_id: voice, text: 'Voice fixture'});
    const accepted = await wait((f) => f.type === 'voice.accepted' && f.rid === voice);
    assert.ok(accepted.turn_id);
    await wait((f) => f.type === 'done' && f.turn_id === accepted.turn_id);
    const liveVoice = received.filter(f => f.type === 'message' && f.kind === 'user' && f.rid === client);
    assert.equal(liveVoice.length, 1);
    const readVoice = randomUUID();
    send('subscribe', {session, rid:readVoice, view_protocol:1});
    await wait(f => f.type === 'history.done' && f.history_rid === readVoice);
    const historyVoice = received.filter(f => f.history_rid === readVoice && f.type === 'message' && f.rid === client);
    assert.deepEqual(historyVoice.map(f => f.message_id), [liveVoice[0].message_id]);
    assert.ok(!received.some(f => f.type === 'message' && f.rid === voice));
    send('voice.status', {session, rid: 'lookup', client_id: client, turn_id: 'untrusted'});
    const status = await wait((f) => f.type === 'voice.status' && f.rid === 'lookup');
    assert.equal(status.status, 'completed');
    assert.equal(status.turn_id, accepted.turn_id);
    assert.equal(requests.length, 5);
    send('voice.status', {session, rid: 'other', client_id: randomUUID(), turn_id: accepted.turn_id});
    assert.equal((await wait((f) => f.rid === 'other')).status, 'unknown');
    holdChoice = true;
    nextTool = {name: 'bax_ask', arguments: JSON.stringify({text: 'Когда?', options: ['Сейчас', 'Завтра']})};
    send('run', {session, rid: randomUUID(), text: 'Спроси'});
    const q = await wait((f) => f.type === 'question' && f.kind === 'choice');
    const intro = received.find(f => f.type === 'delta' && f.chunk === 'Уточню время.');
    assert.ok(intro && intro.id > 0);
    assert.ok(received.slice(0, received.indexOf(q)).some(f => f.type === 'message' &&
      f.message_id === intro.message_id && f.text === 'Уточню время.'), 'intermediate message before the tool asks');
    const blockedSelectRid = randomUUID(), framesBeforeBlockedSelection = received.length;
    send('session.select', {session: 'new', expected_session: session, archived:false, rid: blockedSelectRid});
    const blockedSelection = await wait((f) => f.type === 'error' && f.rid === blockedSelectRid);
    assert.equal(blockedSelection.delivery, 'rejected');
    assert.equal(blockedSelection.operation, 'session.select');
    assert.equal(blockedSelection.session, 'new');
    assert.ok(!received.slice(framesBeforeBlockedSelection).some((f) => f.type === 'session.changed' && f.rid === blockedSelectRid),
      'an unresolved question blocks replacing the pi session');
    // Released iOS sends the saved decision with a question_id, but without a rid.
    const mobileChoice = {
      session,
      question_id: q.question_id,
      remember: false,
      verdict: 'choice',
      option: 'Завтра',
    };
    const queuedAt = received.length;
    send('answer', mobileChoice);
    try {
      const pending = (f) => f.type === 'session.view' && f.view.question?.question_id === q.question_id &&
        f.view.question.answer_queued === true;
      await wait((f, i) => i >= queuedAt && pending(f));
      const again = received.length;
      send('answer', mobileChoice);
      await wait((f, i) => i >= again && pending(f));
      assert.ok(!received.slice(queuedAt).some(f => f.question_id === q.question_id &&
        ['error', 'question.resolved'].includes(f.type)), 'waiting for a tool is not a receipt or a refusal');
    } finally { releaseChoice.resolve(); releaseChoice = undefined; }
    const receipt = await wait((f) => f.question_id === q.question_id && ['error', 'question.resolved'].includes(f.type));
    assert.equal(receipt.type, 'question.resolved', 'a mobile choice without rid must be accepted');
    await wait((f) => f.type === 'message' && f.text === 'Когда?\nОтвет: Завтра');
    assert.equal(received.slice(queuedAt).filter(f => f.type === 'message' && f.rid === q.question_id).length, 1);
    const retryStart = received.length;
    send('answer', mobileChoice);
    const replayReceipt = await wait((f, i) => i >= retryStart && f.question_id === q.question_id &&
      ['error', 'question.resolved'].includes(f.type));
    assert.equal(replayReceipt.type, 'question.resolved', 'retry after a lost receipt must return the receipt');
    assert.equal(replayReceipt.delivery, 'accepted');
    assert.ok(!received.slice(retryStart).some(f => f.type === 'run.received' && f.rid === q.question_id));
    const mismatchStart = received.length;
    send('answer', {...mobileChoice, option: 'Сейчас'});
    await wait((f, i) => i >= mismatchStart && f.type === 'error' && f.question_id === q.question_id && f.delivery === 'rejected');
    rpc({type: 'prompt', id: 'gate', message: '/bax-approvals'});
    for (let i = 0; i < 100 && !commands.some((c) => c.id === 'gate'); i++) await delay(20);
    assert.ok(commands.some((c) => c.id === 'gate' && c.success));
    nextTool = {name: 'write', arguments: JSON.stringify({path: 'blocked.swift', content: 'must not run'})};
    send('run', {session, rid: randomUUID(), text: 'Controlled gate'});
    const gate = await wait((f) => f.type === 'question' && f.kind === 'permission');
    for (const extra of [{}, {remember:null}, {remember:0}, {remember:true}, {remember:false, option:'unexpected'}]) {
      const rid = randomUUID();
      send('answer', {session, rid, question_id: gate.question_id, verdict:'allow', ...extra});
      await wait(f => f.type === 'error' && f.rid === rid && f.question_id === gate.question_id && f.delivery === 'rejected');
      assert(!received.some(f => f.type === 'question.resolved' && f.question_id === gate.question_id));
    }
    send('answer', {session, rid: randomUUID(), question_id: gate.question_id, remember:false, verdict: 'deny'});
    await wait((f) => f.type === 'question.resolved' && f.question_id === gate.question_id);
    await assert.rejects(stat(join(cwd, 'blocked.swift')), {code: 'ENOENT'});
    const running = received.flatMap(f => f.view?.steps ?? []).find(s => s.file === 'blocked.swift' && s.state === 'running');
    assert.ok(running?.id && running.tool === 'write');
    assert.ok(!JSON.stringify(running).includes('must not run'));
    await wait(f => f.type === 'message' && f.kind === 'tool' && f.text === 'Не удалось записать файл blocked.swift');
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
      intent: 'next', expected_turn: (await here(f => f.view?.turn_id)).view.turn_id,
      text: 'Отдельная задача',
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
    send('answer', {session, rid: randomUUID(), question_id: gate.question_id, remember:false, verdict: 'allow'});
    await here((f) => f.type === 'error' && f.question_id === gate.question_id);
    assert.ok(
      !received
        .slice(begin)
        .some((f) => f.type === 'question.resolved' && f.question_id === paused.question_id)
    );
    const before = requests.length;
    send('answer', {session, rid: randomUUID(), question_id: paused.question_id, remember:false, verdict: 'deny'});
    await here((f) => f.type === 'run.received' && f.rid === correction);
    const bound = await here((f) => f.type === 'voice.accepted' && f.rid === spoken);
    await here((f) => f.type === 'done' && f.turn_id === bound.turn_id);
    const separate = await here((f) => f.type === 'voice.accepted' && f.rid === queued);
    assert.notEqual(separate.turn_id, bound.turn_id);
    await here((f) => f.type === 'done' && f.turn_id === separate.turn_id);
    await here((f) => f.type === 'message' && f.rid === queuedClient);
    await here((f) => f.type === 'message' && f.rid === voiceClient);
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
    assert.ok(!received.slice(begin).some(f => f.type === 'message' && [spoken, queued].includes(f.rid)));
    for (const id of [correction, voiceClient, queuedClient])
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
    const setID = randomUUID();
    send('model.set', {rid: setID, session, model: 'fixture/other', effort: 'low'});
    const deferred = await after((f) => f.type === 'model.settings' && f.rid === setID);
    assert.equal(deferred.pending, true);
    assert.equal(deferred.current_model, 'fixture/fixture');
    assert.equal(deferred.model, 'fixture/other');
    const active = await after((f) => f.type === 'session.view' && f.view.turn_id && f.view.actions.includes('cancel'));
    const expected_turn = active.view.turn_id;
    for (const fields of [{}, {expected_turn:randomUUID()}]) {
      const rid = randomUUID();
      send('cancel', {session, rid, scope: 'turn', ...fields});
      await after((f) => f.type === 'error' && f.delivery === 'rejected' && f.rid === rid);
    }
    const cancelID = randomUUID();
    send('cancel', {session, rid: cancelID, scope: 'turn', expected_turn});
    await after((f) => f.type === 'cancel.result' && f.rid === cancelID && f.turn_id === expected_turn && f.outcome === 'requested');
    await after((f) => f.type === 'error' && f.delivery === 'rejected' && f.rid === dropped);
    const terminal = await after(
      (f) => f.type === 'done' && f.rid === cancelID && f.status === 'interrupted'
    );
    const events = received.filter(
      (f) => f.type === 'message' && f.kind === 'event' && f.turn_id === terminal.turn_id
    );
    assert.deepEqual(
      events.map((f) => f.text),
      ['Остановка запрошена. Результат ещё не подтверждён.', 'pi подтвердил остановку хода.']
    );
    await after(
      (f) =>
        f.type === 'model.settings' &&
        !f.pending &&
        f.current_model === 'fixture/other' &&
        f.current_effort === 'low'
    );
    await writeFile(join(cwd, 'result.png'), Buffer.from(image, 'base64'));
    const finalRid = randomUUID();
    send('run', {session, rid: finalRid, text: 'Новый ход после отмены'});
    await after((f) => f.type === 'message' && f.rid === finalRid);
    const output = await after(
      (f) => f.type === 'message' && f.kind === 'assistant' && f.text.includes('![Готово]')
    );
    assert.equal(output.images[0].data, image);
    assert.equal(output.images[0].url, 'result.png');
    assert.ok(output.images[1].error);
    assert.ok(
      received.some(
        (f) => f.type === 'delta' && f.message_id === output.message_id && f.turn_id === output.turn_id
      )
    );
    const input = received.find((f) => f.type === 'message' && !f.history_rid && f.rid === correction);
    assert.equal(input.images[0].data, image);
    await writeFile(join(cwd, 'result.png'), 'Contents changed after turn');
    assert.ok(!JSON.stringify(requests).includes('Не переносить после отмены'));
    assert.ok(!received.some((f) => f.type === 'voice.accepted' && f.rid === dropped));
    assert.ok(!JSON.stringify(requests).includes(cfg.secret));
    const failure = fresh(received.length);
    refuseNext = true;
    send('run', {session, rid: randomUUID(), text: 'Стенд: отказ провайдера'});
    await failure((f) => f.type === 'done' && f.status === 'failed');
    const rx = randomUUID();
    send('subscribe', {session, rid: rx});
    const failedView = (await failure((f) => f.type === 'history.done' && f.history_rid === rx)).view;
    assert.ok(
      failedView.failures.some((f) => f.operation === 'turn' && f.code === 'provider_error' && f.turn_id)
    );
    const grouped = fresh(received.length),
      groupRun = randomUUID();
    nextTool = {
      name: 'bax_ask',
      arguments: JSON.stringify({
        questions: [
          {text: 'Где?', options: ['Дома']},
          {text: 'Когда?', options: ['Утром']},
        ],
      }),
    };
    send('run', {session, rid: groupRun, text: 'Группа вопросов'});
    const one = await grouped((f) => f.type === 'question' && f.text === 'Где?');
    await grouped((f) => f.type === 'done');
    const atGroup = requests.length;
    send('answer', {
      session,
      rid: randomUUID(),
      question_id: one.question_id,
      remember: false,
      verdict: 'choice',
      option: 'Дома',
    });
    const two = await grouped(
      (f) => f.type === 'question' && f.group_id === one.group_id && f.question_id !== one.question_id
    );
    assert.equal(two.replay, false);
    assert.equal(requests.length, atGroup);
    const checkView = randomUUID();
    send('subscribe', {session, rid: checkView});
    const beforeAnswer = (await grouped((f) => f.type === 'history.done' && f.history_rid === checkView))
      .view;
    assert.ok(!beforeAnswer.failures.some((f) => f.code === 'provider_error'));
    assert.equal(beforeAnswer.question.question_id, two.question_id);
    assert.ok(beforeAnswer.actions.includes('answer'));
    rpc({type: 'prompt', message: '/bax-answer'});
    await grouped((f) => f.type === 'question.resolved' && f.question_id === two.question_id);
    await grouped(
      (f) => f.type === 'message' && f.text?.includes('Где?\nОтвет: Дома\n\nКогда?\nОтвет: Утром')
    );
    assert.equal(requests.length, atGroup + 1);
    const cleared = await grouped(
      (f) => f.type === 'session.view' && f.view.revision > beforeAnswer.revision && !f.view.question
    );
    assert.equal(cleared.view.epoch, beforeAnswer.epoch);
    assert.ok(!cleared.view.actions.includes('answer'));
    // A mobile choice for an earlier, still open question is not a correction
    // to the unrelated work in progress. Hold that provider call until reload.
    const asking = fresh(received.length);
    nextTool = {name:'bax_ask', arguments:JSON.stringify({text:'Как выпустить?', options:['Только тесты', 'Выпуск']})};
    send('run', {session, rid:randomUUID(), text:'Оставь вопрос открытым'});
    const openQuestion = await asking(f => f.type === 'question' && f.kind === 'choice');
    await fresh(received.indexOf(openQuestion))(f => f.type === 'done');
    const choice = {session, rid:randomUUID(), question_id:openQuestion.question_id, remember:false,
      verdict:'choice', option:'Только тесты'};
    for (const outcome of ['interrupted', 'failed', 'completed']) {
      const start = received.length, during = fresh(start), before = requests.length;
      holdSummary = Promise.withResolvers();
      try {
        send('run', {session, rid:randomUUID(), text:'Занят другой задачей'});
        const working = await during(f => f.type === 'session.view' && f.view.state === 'busy' && f.view.turn_id);
        for (let n=0; n<200 && requests.length===before; n++) await delay(10);
        assert.equal(requests.length, before+1);
        const pending = f => f.type === 'session.view' && f.view.question?.question_id === choice.question_id &&
          f.view.question.answer_queued === true;
        send('answer', choice);
        const first = await during(f => pending(f) || (f.type==='error' && f.rid===choice.rid));
        assert.equal(first.type, 'session.view', first.message);
        const retry = fresh(received.length);
        send('answer', choice);
        await retry(pending);
        const conflict = randomUUID();
        send('answer', {...choice, rid:conflict, option:'Выпуск'});
        await retry(f => f.type === 'error' && f.rid === conflict && f.operation === 'answer' && f.delivery === 'rejected');
        const sub = randomUUID();
        send('subscribe', {session, rid:sub});
        const page = await during(f => f.type === 'history.done' && f.history_rid === sub);
        assert.equal(page.view.question.question_id, choice.question_id);
        assert.equal(page.view.question.answer_queued, true);
        assert.ok(!received.slice(start).some(f => f.type==='question.resolved' && f.question_id===choice.question_id));
        assert.equal(requests.length, before+1);
        if (outcome === 'interrupted') {
          const rid = randomUUID();
          send('cancel', {session, rid, scope:'turn', expected_turn:working.view.turn_id});
          await during(f => f.type === 'cancel.result' && f.rid === rid && f.outcome === 'requested');
        }
        refuseNext = outcome === 'failed';
      } finally { holdSummary.resolve(); holdSummary = undefined; }
      const done = await during(f => f.type === 'done');
      assert.equal(done.status, outcome);
      if (outcome !== 'completed') {
        await during(f => f.type === 'error' && f.rid === choice.rid && f.question_id === choice.question_id && f.delivery==='rejected');
        assert.equal(requests.length, before+1);
        assert.ok(!received.slice(start).some(f => f.type==='question.resolved' && f.question_id===choice.question_id));
        continue;
      }
      const ack = await during(f => f.type==='question.resolved' && f.question_id===choice.question_id);
      assert.equal(ack.delivery, 'accepted');
      assert.ok(received.indexOf(ack) > received.indexOf(done));
      await during(f => f.type==='done' && f.turn_id !== done.turn_id);
      assert.equal(requests.length, before+2);
      const echoes = received.slice(start).filter(f => f.type==='message' && f.rid===choice.rid && !f.history_rid);
      assert.deepEqual(echoes.map(f => f.text), ['Как выпустить?\nОтвет: Только тесты']);
      const missed = fresh(received.length);
      send('answer', choice);
      await missed(f => f.type==='question.resolved' && f.question_id===choice.question_id && f.delivery==='accepted');
      assert.equal(requests.length, before+2);
    }
    for (const key of ['refused', 'lost']) {
      const publications = fresh(received.length);
      nextTool = {
        name: 'bax_publish',
        arguments: JSON.stringify({text: 'Синтетическая публикация', publication_key: key}),
      };
      send('run', {session, rid: randomUUID(), text: 'Проверь квитанцию Потока'});
      const publication = await publications((f) => f.type === 'feed.publish');
      assert.ok(publication.turn_id);
      assert.match(publication.traceparent, /^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/);
      if (key === 'lost') await publications((f) => f.type === 'session.changed');
      else await publications((f) => f.type === 'done');
      const tools = requests.flatMap((r) => r.messages).filter((m) => m.role === 'tool');
      assert.ok(
        tools.some((m) => JSON.stringify(m).includes(key === 'refused' ? 'stream_disabled' : 'unknown'))
      );
      assert.equal(received.filter((f) => f.type === 'feed.publish' && f.publication_key === key).length, 1);
    }
    const power = async (type, fields = {}) => {
      const rid = randomUUID();
      send(type, {rid, ...fields});
      return wait((f) => f.type === 'power.settings' && f.rid === rid);
    };
    assert.equal((await power('power.get')).active, false);
    const interrupted = fresh(received.length),
      lost = randomUUID(),
      lostClient = randomUUID();
    nextTool = {name: 'write', arguments: JSON.stringify({path: 'never-written.txt', content: 'no'})};
    send('run', {session, rid: randomUUID(), text: 'Дождись разрешения перед перезапуском'});
    await interrupted((f) => f.type === 'question' && f.kind === 'permission');
    send('cancel', {session, rid: cancelID, scope: 'turn', expected_turn});
    await interrupted(
      (f) => f.type === 'cancel.result' && f.rid === cancelID && f.outcome === 'requested' && f.turn_id === terminal.turn_id
    );
    const nextModel = randomUUID();
    send('model.set', {session, rid: nextModel, model: 'fixture/fixture', effort: 'off'});
    await interrupted(
      (f) =>
        f.type === 'model.settings' && f.rid === nextModel && f.pending && f.current_model === 'fixture/other'
    );
    const infoID = randomUUID();
    send('session.status.get', {session, rid: infoID});
    const info = await interrupted((f) => f.type === 'session.details' && f.rid === infoID);
    assert.ok(info.instructions.some((p) => p.endsWith('/AGENTS.md')));
    assert.ok(info.unavailable.includes('limits') && !info.limits);
    assert.match(info.permissions, /не поддерживается/);
    assert.match(info.approval_policy, /однократно/);
    assert.ok(!JSON.stringify(received).includes('Instruction contents remain local to the model.'));
    for (const [source, text] of [
      ['index', 'из индекса'],
      ['working_tree', 'текущая правка'],
    ]) {
      const rx = randomUUID();
      send('files.read', {rid: rx, path: 'notes.md', source});
      const row = await interrupted((f) => f.type === 'file.text' && f.rid === rx);
      assert.equal(row.source, source);
      assert.equal(row.text, text);
    }
    const deniedCompact = randomUUID();
    send('session.compact', {session, expected_session: session, rid: deniedCompact});
    await interrupted(f => f.type === 'error' && f.rid === deniedCompact && f.operation === 'session.compact');
    const lostFrame = {
      session,
      rid: lost,
      voice_job_id: lost,
      client_id: lostClient,
      text: 'Незавершённая доставка',
    };
    send('run', lostFrame);
    await interrupted((f) => f.type === 'voice.queued' && f.rid === lost);
    if (process.platform === 'darwin') {
      const assertions = () => execFileSync('/usr/bin/pmset', ['-g', 'assertions'], {encoding: 'utf8'});
      async function guardPID() {
        for (let i = 0; i < 100; i++) {
          let matches = '';
          try {
            matches = execFileSync('/usr/bin/pgrep', ['-P', String(child.pid), '-x', 'caffeinate'], {
              encoding: 'utf8',
            }).trim();
          } catch {}
          if (
            matches &&
            new RegExp(`pid ${matches}\\(caffeinate\\).*PreventUserIdleSystemSleep`).test(assertions())
          )
            return Number(matches);
          await delay(25);
        }
        assert.fail('Expected a real idle sleep assertion owned by this pi child');
      }
      assert.equal((await power('power.set', {keep_awake: true})).active, true);
      const first = await guardPID();
      assert.equal((await power('power.set', {keep_awake: false})).active, false);
      assert.ok(!assertions().includes(`pid ${first}(caffeinate)`));
      assert.equal((await power('power.set', {keep_awake: true})).active, true);
      const guard = await guardPID();
      child.kill('SIGKILL');
      await exit;
      for (let i = 0; i < 120 && assertions().includes(`pid ${guard}(caffeinate)`); i++) await delay(25);
      assert.ok(!assertions().includes(`pid ${guard}(caffeinate)`), 'host death releases its own assertion');
    } else {
      assert.equal((await power('power.set', {keep_awake: true})).supported, false);
      child.kill();
      await exit;
    }
    const reopened = fresh(received.length),
      count = requests.length;
    // Leave enough old turns in this short synthetic session to summarize.
    const settingsPath = join(config, 'settings.json');
    const currentSettings = await readFile(settingsPath, 'utf8').then(JSON.parse, error => {
      if (error.code !== 'ENOENT') throw error;
      return {};
    });
    await writeFile(settingsPath, JSON.stringify({...currentSettings, compaction:{keepRecentTokens:64}}));
    child = launch(true);
    exit = once(child, 'exit');
    child.stdout.resume();
    child.stderr.resume();
    await reopened((f) => f.type === 'session.changed' && f.session === session);
    await reopened(
      (f) =>
        f.type === 'model.settings' &&
        !f.pending &&
        f.current_model === 'fixture/fixture' &&
        f.current_effort === 'off'
    );
    for (const [question_id, option] of [[q.question_id, mobileChoice.option], [one.question_id, 'Дома'], [two.question_id, 'Утром']]) {
      send('answer', {session, question_id, remember:false, verdict: 'choice', option});
      const replay = await reopened(f => f.question_id === question_id && ['error', 'question.resolved'].includes(f.type));
      assert.equal(replay.type, 'question.resolved');
      assert.equal(replay.delivery, 'accepted');
    }
    assert.equal(requests.length, count, 'a receipt replay never executes the answer');
    send('run', {rid, client_id: rid, session, text: 'Test request'});
    await reopened((f) => f.type === 'run.received' && f.rid === rid);
    send('run', {rid, client_id: rid, session, text: 'Changed after restart'});
    await reopened((f) => f.type === 'error' && f.rid === rid && f.code === 'idempotency_conflict');
    send('run', {rid: correction, client_id: correction, session, text: 'Поправка с фото', attachments: []});
    await reopened((f) => f.type === 'error' && f.rid === correction && f.code === 'idempotency_conflict');
    send('run', {
      session,
      rid: dropped,
      voice_job_id: dropped,
      client_id: droppedClient,
      text: 'Не переносить после отмены',
    });
    await reopened((f) => f.type === 'error' && f.rid === dropped && f.delivery === 'rejected');
    send('run', lostFrame);
    await reopened((f) => f.type === 'error' && f.rid === lost && f.delivery === 'unknown');
    const check = randomUUID();
    send('history', {session, rid: check});
    await reopened((f) => f.type === 'history.done' && f.history_rid === check);
    assert.equal(received.filter((f) => f.history_rid === check && f.rid === rid).length, 1);
    assert.equal(requests.length, count);
    const reopenedImage = received.find((f) => f.history_rid === check && f.message_id === output.message_id);
    assert.ok(reopenedImage.media_id);
    assert.equal(reopenedImage.created_at, output.created_at);
    assert.ok(received.find(f => f.history_rid === check && f.rid === correction).media_id);
    const flattened = received.filter(f => f.history_rid === check).flatMap(f =>
      f.type === 'history.tools' ? f.items : f.type === 'message' ? [f] : []);
    for (const event of events)
      assert.equal(
        flattened.filter(f => f.message_id === event.message_id && f.text === event.text).length,
        1
      );
    for (const type of ['subscribe', 'history']) {
      const read = randomUUID();
      send(type, {session, rid:read, history_format:'fast.v1'});
      const done = await reopened(f => f.type === 'history.done' && f.history_rid === read);
      assert.ok(received.some(f => f.type === 'caps' && f.supports.includes('history.fast.v1')));
      assert.ok(!done.view.actions.includes('history.fast.v1'));
      const rows = received.filter(f => f.type === 'message' && f.history_rid === read);
      for (const original of [input, output]) {
        const row = rows.find(f => f.message_id === original.message_id);
        assert.ok(row?.media_id, 'fast page must not block on image bytes');
        assert.ok(row.images.every(p => !('data' in p)));
        const media = await reopened(f => f.type === 'history.images' && f.media_id === row.media_id);
        assert.ok(received.indexOf(media) > received.indexOf(done));
        assert.equal(media.message_id, row.message_id);
        assert.equal(media.session, session);
        assert.equal(media.rid, undefined);
        assert.deepEqual(media.images, original.images);
      }
      assert.deepEqual(received.filter(f => f.history_rid === read).flatMap(f =>
        f.type === 'history.tools' ? f.items.map(r=>r.message_id) : f.type === 'message' ? [f.message_id] : []),
        flattened.map(f=>f.message_id));
    }
    // The restarted SDK, not a mock controller: reads are scoped, non-generative,
    // and a manual compaction must leave a new native journal entry.
    const control = async (type, response, fields = {}) => {
      const rid = randomUUID();
      send(type, {session, rid, ...fields});
      const result = await reopened(f => f.rid === rid && [response, 'error'].includes(f.type));
      assert.equal(result.type, response);
      assert.equal(result.session, session);
      return result;
    };
    const files = await control('files.list', 'files');
    assert.ok(files.paths.includes('notes.md'));
    const skills = await control('skills.list', 'skills');
    assert.deepEqual(skills.skills, []); // --no-skills
    const journal = await control('context.get', 'context.history', {expected_session:session});
    assert.equal(journal.available, true);
    assert.equal(journal.compacting, false);
    assert.ok(Array.isArray(journal.items));
    const wrong = randomUUID();
    send('session.compact', {session, rid:wrong, expected_session:randomUUID()});
    await reopened(f => f.type === 'error' && f.rid === wrong && f.operation === 'session.compact');
    assert.equal(requests.length, count);
    holdSummary = Promise.withResolvers();
    const pending = await control('session.compact', 'context.history', {expected_session:session});
    assert.equal(pending.compacting, true);
    const during = {rid:randomUUID(), session, text:'Не терять при сжатии', attachments:[{mime:'image/png', data:image}]};
    try {
      send('run', during);
      const disposition = await reopened(f => f.rid === during.rid && ['run.queued','error','run.received'].includes(f.type));
      assert.equal(disposition.type, 'run.queued', JSON.stringify(disposition));
      send('run', during);
      send('run', {...during, intent:'next', expected_turn:randomUUID()});
      await reopened(f => f.rid === during.rid && f.code === 'idempotency_conflict');
      assert.ok(!received.some(f => f.type === 'run.received' && f.rid === during.rid));
    } finally { holdSummary.resolve(); }
    const finished = await reopened(f => f.type === 'context.history' && f.rid === pending.rid && f.compacting === false);
    assert.equal(finished.error, undefined, `compaction failed after ${requests.length-count} synthetic provider requests`);
    assert.equal(finished.items.length, journal.items.length + 1);
    const latest = finished.items.at(-1);
    assert.ok(latest.id && !journal.items.some(item => item.id === latest.id));
    const refreshed = await control('context.get', 'context.history', {expected_session:session});
    assert.deepEqual(refreshed.items, finished.items);
    await reopened(f => f.type === 'run.received' && f.rid === during.rid);
    await reopened(f => f.type === 'message' && f.kind === 'user' && f.rid === during.rid);
    await reopened(f => f.type === 'done' && f.status === 'completed');
    assert.equal(received.filter(f => f.type === 'run.received' && f.rid === during.rid).length, 1);
    assert.ok(requests.length > count);
  }
);
