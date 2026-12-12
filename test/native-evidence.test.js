import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm, writeFile, readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {CoordinatorQueue} from '../coordinator-queue.js';
import {offerNativeNext, reconcileNative} from '../native-delivery.js';
import {queuePayload, payloadDigest, dispatchProof} from '../queue-payload.js';

const address = {
  session: randomUUID(),
  executor: 'verified-test',
  branch: 'root-test',
  kind: 'next',
  turn: null,
};
const mail = {
  client: randomUUID(),
  text: 'original',
  attachments: [],
  voiceJob: null,
  dispatch: randomUUID(),
  address,
};
mail.digest = payloadDigest(queuePayload(mail.text, [], null));
test('native offer does not dispatch a modified payload or a claim returned across an invalidated route', async () => {
  let offers = 0,
    claims = 0;
  const pi = {
    sendMessage() {
      offers++;
    },
  };
  const worker = {
    claim: () => {
      claims++;
      return mail;
    },
  };
  assert.equal(await offerNativeNext(pi, worker, () => ({...address, executor: null})), false);
  assert.equal(claims, 0);
  assert.equal(await offerNativeNext(pi, {claim: () => ({...mail, text: 'modified'})}, () => address), false);
  let reads = 0;
  assert.equal(
    await offerNativeNext(pi, worker, () => (++reads < 3 ? address : {...address, executor: 'changed'})),
    false
  );
  assert.equal(offers, 0);
});
test('native recovery needs the active branch AND disk AND the exact original dispatch; v2 uncertainty stays blocked after upgrade', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bax-owned-witness-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const file = join(dir, 'native.jsonl'),
    proof = dispatchProof(mail);
  const row = {seq: 1, client: mail.client, address, digest: mail.digest, verifier: payloadDigest(proof)};
  const entry = {
    id: 'a1234567',
    type: 'custom_message',
    customType: 'bax.pi.task',
    details: {rid: mail.client, coordinator_receipt: proof},
  };
  let branch = [entry],
    observed = [],
    current = true;
  const manager = {getSessionId: () => address.session, getBranch: () => branch, getSessionFile: () => file};
  const worker = {
    unconfirmed: () => [row],
    settle: (r) => {
      observed.push(r);
      return true;
    },
  };
  const restore = () => reconcileNative(manager, worker, () => current);
  const disk = (session, ...entries) =>
    writeFile(
      file,
      [{type: 'session', id: session}, ...entries].map((e) => JSON.stringify(e)).join('\n') + '\n'
    );
  assert.equal(await restore(), 0); // absent file
  await disk(randomUUID(), entry);
  assert.equal(await restore(), 0);
  await disk(address.session, entry);
  branch = [];
  assert.equal(await restore(), 0); // sibling only
  branch = [entry];
  await disk(address.session, {...entry, id: 'b7654321'});
  assert.equal(await restore(), 0);
  await disk(address.session, {
    ...entry,
    details: {...entry.details, coordinator_receipt: dispatchProof({...mail, dispatch: randomUUID()})},
  });
  assert.equal(await restore(), 0);
  await disk(address.session, {...entry, type: 'custom', customType: 'bax.pi.intent'});
  assert.equal(await restore(), 0);
  await disk(address.session, entry);
  assert.equal(await restore(), 1);
  assert.deepEqual(observed, [{...row, proof}]);
  const registration = {agent: 'agent', key_id: 'key', install_id: 'install', url: 'test'};
  let q = new CoordinatorQueue(dir, registration);
  q.enqueue(address, mail);
  q.take(address);
  q.close();
  const namespace = (await readdir(dir)).find((name) => name.startsWith('queue-'));
  const db = new DatabaseSync(join(dir, namespace, 'delivery.sqlite'));
  db.exec('DROP TABLE dispatch');
  db.close(); // actual v2 schema
  q = new CoordinatorQueue(dir, registration);
  try {
    const [old] = q.unconfirmed(address);
    assert.equal(old.verifier, null);
    assert.equal(q.take(address), null);
    assert.equal(q.settle(address, old.client, old.digest, 'accepted', proof), false);
    assert.equal(q.enqueue(address, mail), 'uncertain');
  } finally {
    q.close();
  }
});
