// Stable across owner/worker and SQLite upgrades. Never include retry/trace fields.
import {createHash} from 'node:crypto';
export function queuePayload(text, files, voiceJob, afterTurn) {
  return Buffer.from(
    JSON.stringify({
      text,
      attachments: files.map(({name = null, mime, data}) => ({name, mime, data})),
      voiceJob,
      ...(afterTurn !== undefined && {afterTurn}),
    })
  );
}
export const payloadDigest = (bytes) => createHash('sha256').update(bytes).digest('hex');
// Returned once, to the worker receiving the actual payload. Recovery listings expose
// only hash(proof), so echoing a listing can never acknowledge an unseen message.
export function dispatchProof({client, digest, dispatch, address}) {
  const {session, branch, executor, kind, turn} = address;
  return payloadDigest(JSON.stringify([1, dispatch, client, digest, session, branch, executor, kind, turn]));
}
