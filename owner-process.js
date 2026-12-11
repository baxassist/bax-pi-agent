// Local launcher input is a private pipe, never a command-line argument, environment
// variable or relay frame. No logging of registration, task content or provider state.
import {listenOwner} from './owner-socket.js';
import {parseRegistration, uuid} from './registration.js';

let service,
  closing = false;
async function stop() {
  if (closing) return;
  closing = true;
  try {
    await service?.close();
  } catch {
    process.exitCode = 1;
  }
}
try {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 16384) throw Error();
    chunks.push(chunk);
  }
  const {directory, config, identity} = JSON.parse(Buffer.concat(chunks).toString());
  if (
    !uuid.test(config.install_id) ||
    typeof identity.path !== 'string' ||
    typeof identity.agent_version !== 'string'
  )
    throw Error();
  const registration = parseRegistration(`${config.agent}:${config.key_id}:${config.secret} ${config.url}`);
  service = await listenOwner(
    directory,
    {...registration, install_id: config.install_id},
    {
      path: identity.path,
      agent_version: identity.agent_version,
      mode: identity.mode === 'history' ? 'history' : 'queue',
    },
    stop
  );
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  process.stdout.write(JSON.stringify({listening: true}) + '\n');
} catch {
  process.stderr.write('Не удалось запустить локального координатора Бакса.\n');
  process.exitCode = 1;
}
