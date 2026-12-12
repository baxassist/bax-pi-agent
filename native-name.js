// Rename via pi, not by rewriting its JSONL. Confirm the appended metadata on the
// same file before acknowledging; an empty in-memory session is not a saved name.
import {openSync, fstatSync, readSync, closeSync, constants} from 'node:fs';
import {windowTitle} from './project-commands.js';

export function renameNative(pi, manager, session, raw) {
  const title = windowTitle(raw), file = manager.getSessionFile();
  if (!title || !file || session !== manager.getSessionId()) return false;
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid() || st.nlink !== 1 || !st.size) return false;
    pi.setSessionName(title);
    const bytes = fstatSync(fd).size - st.size;
    if (bytes <= 0 || bytes > 8192 || manager.getSessionFile() !== file || manager.getSessionId() !== session || pi.getSessionName() !== title) return false;
    const tail = Buffer.alloc(bytes);
    if (readSync(fd, tail, 0, bytes, st.size) !== bytes) return false;
    const entry = JSON.parse(tail.toString('utf8'));
    return entry.type === 'session_info' && entry.name === title;
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
}
