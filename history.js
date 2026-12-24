import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

// Only tool rows can be batched. In particular every user receipt must still
// cross the relay as a single message, not as an unverified nested field.
function* frames(rows, fast, media) {
  for (let i = 0; i < rows.length;) {
    const row = rows[i++];
    if (fast && row.kind === 'tool') {
      const items = [row];
      while (items.length < 64 && rows[i]?.kind === 'tool') items.push(rows[i++]);
      yield ['history.tools', {items}];
    } else if (fast && row.images?.some(image => typeof image.data === 'string')) {
      const {images, message_id, kind} = row;
      const media_id = randomUUID();
      media.push({message_id, kind, media_id, images});
      yield ['message', {...row, media_id, images: images.map(({data, ...preview}) =>
        data ? {...preview, error: 'Фото ещё не получено. Если загрузка прервалась, обновите историю.'} : preview)}];
    } else yield ['message', row];
  }
}

// Node WebSocket has no drain event. Leave headroom for a full 8 MiB image
// set in base64 and for live traffic. Never resume onto another socket/branch.
export async function sendHistory({socket, current, rows, fast, rid, reply, finish}) {
  const media = [];
  function* writes() {
    for (const [type, fields] of frames(rows, fast, media))
      yield () => reply(type, {...fields, history_rid: rid});
    yield finish;
    for (const fields of media) yield () => reply('history.images', fields);
  }
  for (const write of writes()) {
    let remaining = socket.bufferedAmount, progress = performance.now();
    while (socket.bufferedAmount > 1024 * 1024) {
      if (!current() || socket.readyState !== 1) return false;
      if (socket.bufferedAmount < remaining) {
        remaining = socket.bufferedAmount;
        progress = performance.now();
      }
      if (performance.now() - progress > 15000) {
        socket.close();
        return false;
      }
      await delay(10);
    }
    if (!current() || socket.readyState !== 1 || !write()) return false;
  }
  return true;
}
