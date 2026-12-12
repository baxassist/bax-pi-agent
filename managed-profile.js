// Only a local pi invocation can supply this template. Never interpret a relay
// field as a program, argv, path, tool selection, credential or environment.
import {realpath, readFile} from 'node:fs/promises';
import {dirname, join, isAbsolute} from 'node:path';
import {uuid} from './registration.js';

const switches = new Set([
  '--offline',
  '--no-extensions',
  '--no-skills',
  '--no-prompt-templates',
  '--no-themes',
  '--no-tools',
  '--no-mcp',
]);
const keep = new Set([
  '--extension',
  '-e',
  '--tools',
  '--exclude-tools',
  '--models',
  '--skill',
  '--prompt-template',
  '--theme',
  '--system-prompt',
  '--append-system-prompt',
]);
const replace = new Set([
  '--session',
  '--session-id',
  '--session-dir',
  '--agent-dir',
  '--mode',
  '--model',
  '--provider',
  '--thinking',
  '--name',
]);
const fail = () => {
  throw Error('Нельзя воспроизвести параметры исходного pi. Новый процесс не запущен.');
};
export function localFlags(argv) {
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (switches.has(flag)) {
      args.push(flag);
      continue;
    }
    if (!(keep.has(flag) || replace.has(flag))) fail(); // in particular: trust, key override, positional prompt, --fork
    const value = argv[++i];
    if (typeof value !== 'string' || !value || value.startsWith('-') || value.includes('\0')) fail();
    if (flag === '--mode' && !['rpc', 'text'].includes(value)) fail();
    if (keep.has(flag)) args.push(flag, value);
  }
  return args;
}
export async function nativeCli(entry) {
  const cli = await realpath(entry);
  for (let root = dirname(cli), i = 0; i < 3; i++, root = dirname(root)) {
    try {
      const p = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      if (
        p.name === '@earendil-works/pi-coding-agent' &&
        typeof p.bin?.pi === 'string' &&
        (await realpath(join(root, p.bin.pi))) === cli
      )
        return cli;
    } catch {
      /* not the pi package root */
    }
  }
  return fail();
}
export function childArgs(profile, session) {
  if (
    !uuid.test(session) ||
    !isAbsolute(profile.agentDir) ||
    !isAbsolute(profile.sessionDir) ||
    !/^[\w.:-]+\/[\w./:-]+$/.test(profile.model) ||
    !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(profile.effort)
  )
    fail();
  return [
    ...profile.flags,
    '--agent-dir',
    profile.agentDir,
    '--session-dir',
    profile.sessionDir,
    '--mode',
    'rpc',
    '--session-id',
    session,
    '--model',
    profile.model,
    '--thinking',
    profile.effort,
  ];
}
