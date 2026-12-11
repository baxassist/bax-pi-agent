import {isAbsolute, relative, resolve, basename} from 'node:path';
import {allowedPath, workingBytes} from './project.js';

const limit = 6 * 1024 * 1024,
  totalLimit = 8 * 1024 * 1024;
const unavailable = 'Изображение недоступно. Попросите агента приложить его заново.';
function mime(b) {
  const h = b.subarray(0, 12).toString('hex');
  return /^89504e470d0a1a0a/.test(h)
    ? 'image/png'
    : /^ffd8ff/.test(h)
      ? 'image/jpeg'
      : /^52494646........57454250/.test(h)
        ? 'image/webp'
        : /^47494638(?:3761|3961)/.test(h)
          ? 'image/gif'
          : null;
}
export function nativePictures(parts, entryID) {
  let budget = totalLimit;
  return parts
    .filter((p) => p?.type === 'image')
    .slice(0, 8)
    .map((p, i) => {
      const picture = {
        url: `bax-pi-image:${entryID}:${i}`,
        name: `Фото ${i + 1}`,
        filename: `photo-${i + 1}`,
      };
      if (typeof p.data === 'string' && p.data.length <= (limit * 4) / 3) {
        const bytes = Buffer.from(p.data, 'base64'),
          type = mime(bytes);
        if (type && type === p.mimeType && bytes.length <= budget && bytes.toString('base64') === p.data) {
          budget -= bytes.length;
          return {...picture, filename: `${picture.filename}.${type.slice(6)}`, mime: type, data: p.data};
        }
      }
      return {...picture, error: unavailable};
    });
}
// Only explicit Markdown image embeds in an assistant answer, never arbitrary tool
// results, URLs from plain text, or remote downloads. Snapshot once at finalization
// so reopening cannot silently return different bytes from the same filename.
export async function outputPictures(cwd, parts) {
  const result = [],
    seen = new Set();
  let budget = totalLimit;
  const text = parts
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join('\n')
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`/g, '');
  for (const match of text.matchAll(/!\[([^\]\n]*)\]\((?:<([^<>\r\n]+)>|([^\s)]+))\)/g)) {
    const url = match[2] ?? match[3];
    if (seen.has(url)) continue;
    seen.add(url);
    if (result.length >= 8) break;
    if (url.length > 2048 || url.startsWith('data:')) continue;
    const row = {url, name: match[1].slice(0, 200) || 'Изображение', filename: 'image'};
    try {
      const path = decodeURIComponent(url.replace(/^sandbox:(?=\/)/, ''));
      if (
        /^[a-z][\w+.-]*:|^\/\//i.test(path) ||
        path.split('/').includes('..') ||
        !/\.(?:png|jpe?g|gif|webp)$/i.test(path)
      )
        throw Error();
      const local = relative(cwd, resolve(cwd, path));
      if (!allowedPath(local) || isAbsolute(local)) throw Error();
      const bytes = await workingBytes(cwd, local, Math.min(limit, budget));
      const type = mime(bytes);
      if (!type) throw Error();
      budget -= bytes.length;
      result.push({...row, filename: basename(local), mime: type, data: bytes.toString('base64')});
    } catch {
      result.push({...row, error: unavailable});
    }
  }
  return result;
}
