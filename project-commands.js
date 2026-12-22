// Advertised only by a locally authorized, verified execution window (never by a reader).
export const windowControls = [
  'answer',
  'cancel',
  'model.get',
  'model.set',
  'skills.list',
  'files.list',
  'files.read',
  'context.get',
  'background.get',
  'background.stop',
  'session.status.get',
  'session.rename',
  'session.close',
];
export function windowTitle(value) {
  if (typeof value !== 'string' || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) return null;
  const title = value.trim();
  return title && Array.from(title).length <= 100 ? title : null;
}
export const projectLive = [
  'session.view',
  'delta',
  'message',
  'done',
  'status',
  'question',
  'question.resolved',
  'error',
  'model.settings',
  'stats',
];
