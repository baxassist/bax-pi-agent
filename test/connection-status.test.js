import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn, execFileSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {randomUUID, randomBytes} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {WebSocketServer} from 'ws';
import {bindingFile, save} from '../registration.js';

test('local diagnostics: missing package, unloaded handler, network loss and busy conversation', {timeout: 60000}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'bax-test-status-'));
  const config = join(root, 'config'), cwd = join(root, 'project');
  const env = {PATH: process.env.PATH, HOME: root, TERM: 'dumb'};
  const source = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '');
  const session = randomUUID(), agent = randomUUID(), secret = randomBytes(32).toString('base64url');
  let child, exited, server, socket, occupied = false;
  const cli = (...args) => execFileSync('pi', ['--agent-dir', config, ...args], {cwd, env, encoding:'utf8',timeout:15000});
  function open(disabled) {
    child = spawn('pi',['--agent-dir', config, '--offline','--mode','rpc','--session-id',session,'--no-skills', ...(disabled ? ['--no-extensions'] : [])], {env,cwd,stdio:['pipe','pipe','ignore']});
    exited = once(child,'exit');
    const events = [];
    createInterface({input:child.stdout}).on('line', l => events.push(JSON.parse(l)));
    async function wait(fn) {
      for(let i=0;i<350;i++) {const result=events.find(fn); if(result)return result; await delay(20);}
      assert.fail('Expected local status event did not arrive');
    }
    function rpc(fields) {child.stdin.write(JSON.stringify(fields)+'\n');}
    return {wait, rpc, async status() {
      events.length=0; rpc({type:'prompt',message:'/bax-status'});
      const message=(await wait(e=>e.method==='notify')).message;
      assert.ok(!message.includes(secret)); return message;
    }};
  }
  async function stop() {if(child && child.exitCode===null && child.signalCode===null) child.kill(); if(exited) await exited;}
  try {
    await mkdir(cwd); await mkdir(config);
    assert.ok(!cli('list').includes(source));
    cli('install',source);
    assert.ok(cli('list').includes(source));
    const unloaded=open(true); unloaded.rpc({type:'get_commands', id:'commands'});
    assert.ok(!(await unloaded.wait(e=>e.id==='commands')).data.commands.some(c=>c.name==='bax-status'));
    await stop();
    server = new WebSocketServer({host:'127.0.0.1',port:0}); await once(server,'listening');
    server.on('connection', ws=>{socket=ws; ws.on('message', raw=>{const f=JSON.parse(raw); const send=fields=>ws.send(JSON.stringify({v:1,...fields}));
      if(f.type==='hello') send(occupied ? {type:'error',code:'agent_busy'} : {type:'challenge',ts:42,nonce:'status'});
      if(f.type==='auth') send({type:'ready',agent});
    });});
    await save(config, await bindingFile(config,cwd,session), {agent,secret,key_id:randomUUID(),url:`ws://127.0.0.1:${server.address().port}/agent`});
    const live=open(false); await live.wait(e=>e.statusText==='Бакс: на связи');
    const ready=await live.status(); assert.ok(ready.includes(session)); assert.match(ready,/Бакс \d+\.\d+\.\d+ · на связи/);
    const time=ready.match(/последнее соединение (\S+)$/)?.[1]; assert.ok(time && Number.isFinite(Date.parse(time)));
    occupied=true; socket.terminate();
    await live.wait(e=>e.statusText==='Бакс: offline' || e.statusText==='Бакс: нет соединения с релеем');
    assert.ok((await live.status()).includes(`нет соединения с релеем · последнее соединение ${time}`));
    await live.wait(e=>e.statusText==='Бакс: agent_busy' || e.statusText==='Бакс: другое окно уже подключено');
    assert.ok((await live.status()).includes(`другое окно уже подключено · последнее соединение ${time}`));
  } finally {await stop(); if(server) {for(const client of server.clients) client.terminate(); await new Promise(resolve=>server.close(resolve));} await rm(root,{recursive:true,force:true});}
});
