// Worker-side adapter. The caller supplies the *local* lease and verified route; neither
// a relay frame nor a model tool may supply them. No claim is made by reconciliation.
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {task, taskContent, materialize, message} from './conversation.js';
import {uuid} from './registration.js';
import {queuePayload, payloadDigest, dispatchProof} from './queue-payload.js';

// Proof of this dispatch is separate from the opaque executor/branch guards used
// before calling the model. No credential or second attachment copy in metadata.
function witness({client, digest, dispatch, address}) {
  if (!uuid.test(client) || !uuid.test(dispatch) || !/^[a-f0-9]{64}$/.test(digest) || !address) return null;
  const {session, branch, executor, kind, turn} = address;
  if (
    ![session, branch, executor].every((v) => typeof v === 'string' && v.length) ||
    !(kind === 'next' ? turn === null : kind === 'correction' && typeof turn === 'string' && turn.length)
  )
    return null;
  return dispatchProof({client, digest, dispatch, address});
}

// For an idle worker only. If the lease, branch or executor changed during a pull or file
// materialization, leave the claim uncertain. Never offer the payload on another turn.
export async function offerNativeNext(pi, worker, verifiedIdleRoute, uploadDirectory) {
  const msg = await prepareNative('next', worker, verifiedIdleRoute, uploadDirectory);
  if (!msg) return false;
  pi.sendMessage(msg, {triggerTurn: true, deliverAs: 'followUp'});
  return true;
}
export async function prepareNative(kind, worker, verifiedRoute, uploadDirectory) {
  const initial = await verifiedRoute();
  if (
    !initial ||
    (kind === 'next' ? initial.turn !== null : kind !== 'correction' || !initial.turn) ||
    ![initial.session, initial.branch, initial.executor].every((v) => typeof v === 'string' && v.length)
  )
    return false;
  const mail = await worker.claim(kind);
  if (!mail) return false;
  const key = witness(mail);
  const matches = (route) =>
    route && ['session', 'branch', 'executor', 'turn'].every((k) => mail.address[k] === route[k]);
  if (
    !key ||
    (mail.voiceJob !== null && !uuid.test(mail.voiceJob)) ||
    mail.address.kind !== kind ||
    !matches(initial) ||
    !matches(await verifiedRoute())
  )
    return false;
  if (payloadDigest(queuePayload(mail.text, mail.attachments, mail.voiceJob, mail.afterTurn)) !== mail.digest) return false;
  const content = await materialize(
    taskContent({
      rid: mail.client,
      text: mail.text,
      attachments: mail.attachments,
    }),
    uploadDirectory
  );
  if (!matches(await verifiedRoute())) return false;
  return {
    customType: task,
    content,
    display: true,
    details: {
      rid: mail.voiceJob ?? mail.client,
      ...(mail.voiceJob && {voice_client: mail.client}),
      coordinator_receipt: key,
      coordinator_executor: mail.address.executor,
      coordinator_branch: mail.address.branch,
    },
  }; // Offer, not a durable receipt.
}

function nativeMatch(entry, expected) {
  if (entry.type !== 'custom_message' || entry.customType !== task || typeof entry.id !== 'string' || !entry.id) return false;
  const key = entry.details?.coordinator_receipt;
  if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) return false;
  const intent = expected.get(payloadDigest(key));
  return (
    !!intent &&
    entry.details.rid === (intent.voiceJob ?? intent.client) &&
    (!intent.voiceJob || entry.details.voice_client === intent.client)
  );
}

// Match both the active native branch and the host's on-disk session. getBranch() alone
// can see an unflushed first turn. Conversely a disk scan alone would include siblings.
async function persisted(manager, expected) {
  const found = new Map(),
    file = manager.getSessionFile();
  if (!file || !expected.size) return found;
  const native = new Map(
    manager
      .getBranch()
      .filter((e) => nativeMatch(e, expected))
      .map((e) => [e.id, e.details.coordinator_receipt])
  );
  if (!native.size) return found;
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!(await handle.stat()).isFile()) return found;
    const stream = handle.createReadStream({autoClose: false});
    const lines = createInterface({input: stream, crlfDelay: Infinity});
    try {
      let header = true;
      for await (const line of lines) {
        if (header) {
          const e = JSON.parse(line);
          if (e.type !== 'session' || e.id !== manager.getSessionId()) return new Map();
          header = false;
        } else if (line.includes('coordinator_receipt')) {
          const e = JSON.parse(line);
          if (nativeMatch(e, expected) && native.get(e.id) === e.details.coordinator_receipt)
            found.set(e.details.coordinator_receipt, e.id);
        }
      }
    } finally {
      lines.close();
      stream.destroy();
    }
    return found;
  } catch {
    return new Map();
  } finally {
    await handle?.close();
  }
}

async function settleNative(manager, worker, row, proof) {
  if (!row.voiceJob) return worker.settle({...row, proof}, 'accepted');
  const state = manager
    .getBranch()
    .findLast(
      (e) =>
        e.type === 'custom' &&
        e.customType === 'bax.pi.voice' &&
        e.data?.job_id === row.voiceJob &&
        e.data?.client_id === row.client
    )?.data;
  if (!uuid.test(state?.turn_id)) return false;
  return worker.settle({...row, proof, turn_id: state.turn_id}, 'accepted');
}
// Re-read active branch after disk I/O. The coordinator independently rechecks the lease,
// address, digest and original dispatch generation. Missing evidence is *not* rejection.
export async function reconcileNative(manager, worker, isCurrent) {
  let after = 0,
    accepted = 0;
  while (await isCurrent()) {
    const batch = await worker.unconfirmed(after);
    if (!batch.length) break;
    const expected = new Map();
    for (const row of batch) {
      if (typeof row.verifier === 'string' && row.address.session === manager.getSessionId())
        expected.set(row.verifier, row);
    }
    const found = await persisted(manager, expected);
    for (const [key, id] of found) {
      if (!(await isCurrent())) return accepted;
      const locate = (entries) => entries.findIndex((e) => e.id === id && nativeMatch(e, expected) && e.details.coordinator_receipt === key);
      if (locate(manager.getBranch()) < 0 || !(await settleNative(manager, worker, expected.get(payloadDigest(key)), key))) continue;
      accepted++;
      // The first live message may have preceded disk persistence. Republish only
      // the same native entry, after the coordinator committed its acceptance.
      // The execution turn may already have changed while settle() returned.
      // A receipt belongs to the original session/entry and socket, not the next run.
      if (!worker.live || !worker.isCurrent() || manager.getSessionId() !== expected.get(payloadDigest(key)).address.session) continue;
      const entries = manager.getBranch(), index = locate(entries);
      if (index < 0) continue;
      const row = message(entries[index], index, manager.getSessionId());
      if (row) worker.live('message', row);
    }
    const next = batch.at(-1).seq;
    if (!Number.isSafeInteger(next) || next <= after) throw Error('Invalid reconciliation cursor');
    after = next;
    if (batch.length < 32) break;
  }
  return accepted;
}
