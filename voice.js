// The relay's job UUID is not a turn ID. Only a native pi message-start can
// bind a client to an execution. Persist that binding in the native branch.
import {uuid} from './registration.js';
const entry = 'bax.pi.voice';
export class Voice {
  constructor(append, send) {
    this.append = append;
    this.send = send;
    this.jobs = new Map();
  }
  restore(branch) {
    this.jobs.clear();
    for (const e of branch)
      if (e.type === 'custom' && e.customType === entry && uuid.test(e.data?.client_id)) {
        const job = {...e.data};
        // Never rerun or claim an in-flight turn survived a process replacement.
        if (['queued', 'inProgress'].includes(job.status)) job.status = 'unknown';
        this.jobs.set(job.client_id, job);
      }
  }
  record(job) {
    this.jobs.set(job.client_id, job);
    this.append(entry, job);
  }
  admit(f) {
    if (!uuid.test(f.client_id) || f.voice_job_id !== f.rid || !uuid.test(f.rid))
      throw Error('Неверные идентификаторы голосовой задачи.');
    if (this.jobs.has(f.client_id)) return false;
    this.record({client_id: f.client_id, job_id: f.rid, status: 'queued'});
    this.send('voice.queued', {client_id: f.client_id, rid: f.rid});
    return true;
  }
  discard(client_id) {
    const prior = this.jobs.get(client_id);
    if (prior?.status === 'queued') this.record({...prior, status: 'failed'});
  }
  /** @param {string} client_id @param {string} [turn_id] */
  start(client_id, turn_id) {
    if (typeof turn_id !== 'string' || !turn_id.trim()) return;
    const prior = this.jobs.get(client_id);
    if (prior?.status !== 'queued') return;
    const job = {...prior, status: 'inProgress', turn_id};
    this.record(job);
    this.send('voice.accepted', {rid: job.job_id, client_id, turn_id: job.turn_id});
  }
  finish(status) {
    const finished = new Set();
    for (const job of this.jobs.values())
      if (job.status === 'inProgress') {
        this.record({...job, status});
        finished.add(job.turn_id);
      }
    for (const turn_id of finished) this.send('done', {status, turn_id});
    return finished.size > 0;
  }
  lookup(f) {
    const job = this.jobs.get(f.client_id);
    return {
      rid: f.rid,
      client_id: f.client_id,
      status: job?.status ?? 'unknown',
      turn_id: job?.turn_id ?? '',
    };
  }
}
