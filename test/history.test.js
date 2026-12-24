import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {WebSocketServer} from 'ws';
import {Relay} from '../relay.js';
import {sendHistory} from '../history.js';

const row = (id, kind = 'tool') => ({id, kind, message_id: randomUUID(), text: 'same'});
test('330 steps: bounded batches keep every ID and never swallow a receipt', async () => {
  const rid = randomUUID(), rows = Array.from({length:330}, (_,i)=>row(i+1));
  rows.splice(140,0,{...row(400,'user'),rid:randomUUID()});
  const frames = [];
  assert.ok(await sendHistory({socket:{readyState:1,bufferedAmount:0},current:()=>true, fast:true, rid, rows,
    reply:(type,data)=>frames.push({type,...data}), finish:()=>frames.push({type:'history.done'})}));
  assert.equal(frames.pop().type,'history.done');
  assert.equal(frames.length,7);
  assert.ok(frames.every(f=>f.history_rid===rid));
  assert.deepEqual(frames.flatMap(({type,history_rid,...fields}) => {
    if(type==='message')return [fields];
    assert.equal(type,'history.tools');assert.ok(fields.items.length<=64);return fields.items;
  }),rows);
});

test('draining a page never resumes on a different socket or branch, or finishes a failed write', async () => {
  for(const change of ['socket','branch','failed']) {
    const socket={readyState:1,bufferedAmount:0}, rows=[row(1),row(2)], epoch=randomUUID();
    let selected=epoch, peer=socket, sent=0;
    const result=sendHistory({socket,rows,fast:false,rid:randomUUID(),current:()=>selected===epoch&&peer===socket,
      reply(){sent++;socket.bufferedAmount=8388700;return change!=='failed';},finish:()=>assert.fail('false completion')});
    assert.equal(sent,1);
    if(change==='socket')peer={...socket};
    if(change==='branch')selected=randomUUID();
    socket.bufferedAmount=0;
    assert.equal(await result,false);assert.equal(sent,1);
  }
});

test('real WebSocket: two 6 MiB payloads cannot break the page or block fast text', {timeout:20000}, async t => {
  const agent=randomUUID(), session=randomUUID(), server=new WebSocketServer({host:'127.0.0.1',port:0});
  await once(server,'listening');
  const bytes=Buffer.alloc(6*1024*1024);bytes.write('89504e470d0a1a0a',0,'hex');
  const data=bytes.toString('base64'), rows=Array.from({length:20},(_,i)=>({...row(i+1,'user'),
    ...(i<2 && {images:[{url:'fixture',mime:'image/png',data}]})}));
  const relay=new Relay({agent,install_id:randomUUID(),key_id:randomUUID(),secret:randomUUID(),
    url:`ws://127.0.0.1:${server.address().port}`},{session_id:session},{status(){},ready(){},frame(f,reply){
      const socket=relay.ws;
      return sendHistory({socket,rows,fast:f.history_format==='fast.v1',rid:f.rid,current:()=>socket===relay.ws,reply,
        finish:()=>reply('history.done',{history_rid:f.rid})});
    }});
  t.after(async()=>{relay.stop();for(const peer of server.clients)peer.terminate();await new Promise(r=>server.close(r));});
  const connected=once(server,'connection');relay.start();const [peer]=await connected;
  const send=fields=>peer.send(JSON.stringify({v:1,...fields}));
  const queue=[];let next;
  peer.on('message',raw=>{queue.push(JSON.parse(raw));next?.();});
  peer.on('close',()=>next?.());
  async function read(){
    if(!queue.length && peer.readyState===1)await new Promise(r=>{next=r;});
    next=undefined;assert.ok(queue.length,'socket closed before delivery');return queue.shift();
  }
  assert.equal((await read()).type,'hello');send({type:'challenge',nonce:'test',ts:42});
  assert.equal((await read()).type,'auth');send({type:'ready',agent});
  for(const fast of [false,true]){
    const rid=randomUUID(), ids=new Set();send({type:'subscribe',rid,...(fast&&{history_format:'fast.v1'})});
    for(const original of rows){
      const f=await read();assert.equal(f.type,'message');assert.equal(f.history_rid,rid);assert.equal(f.message_id,original.message_id);
      if(original.images){
        if(fast){assert.ok(f.media_id);ids.add(f.media_id);assert.equal(f.images[0].data,undefined);}
        else assert.ok(f.images[0].data===data);
      }
    }
    const done=await read();assert.equal(done.type,'history.done');assert.equal(done.history_rid,rid);
    if(fast){assert.equal(ids.size,2);for(let n=0;n<2;n++){
      const f=await read();assert.equal(f.type,'history.images');assert.ok(ids.delete(f.media_id));assert.ok(f.images[0].data===data);
    }}
  }
});
