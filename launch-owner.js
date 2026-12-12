import {spawn} from 'node:child_process';
import {join, dirname, isAbsolute} from 'node:path';
import {access} from 'node:fs/promises';
export async function ownerProgram(entry) {
  if (!isAbsolute(entry) || typeof process.getuid !== 'function') throw Error('missing_owner');
  const program = join(dirname(entry), 'owner-process.js');
  await access(program);
  return program;
}
export function launchOwner(program, directory, config, identity) {
  const child = spawn(process.execPath, [program], {
    cwd: directory,
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    env: {PATH: process.env.PATH},
  });
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify({directory, config, identity}));
  child.unref();
}
