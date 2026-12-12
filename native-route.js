// An executor is a credential scope, NOT a provider name or an inferred billing account.
// Compare the SDK's effective bearer at admission AND the request-time header on the same
// OpenAI-compatible transport. No auth-file reads, credential cache, user IDs or key logs.
import {createHmac, randomUUID} from 'node:crypto';
import {open} from 'node:fs/promises';
import {constants} from 'node:fs';
const anchor = 'bax.pi.branch.lease';
export function nativeBranch(pi, manager, moved = false) {
  // Fork may copy custom entries verbatim. It cannot inherit the parent session's lease.
  const session = manager.getSessionId(),
    path = manager.getBranch();
  const prior = path.findLast((e) => e.type === 'custom' && e.customType === anchor);
  if (!moved && prior?.data?.session === session && typeof prior.data.id === 'string') {
    // A branch made outside this extension may have inherited the same anchor. Do
    // not resume its queued mail if the path from the anchor has a sibling anywhere.
    const parents = new Set(path.slice(path.indexOf(prior)).map((e) => e.id));
    const active = new Set(path.map((e) => e.id));
    if (!manager.getEntries().some((e) => parents.has(e.parentId) && !active.has(e.id))) return prior.data.id;
  }
  const id = randomUUID();
  pi.appendEntry(anchor, {session, id});
  return id;
}
function fixedModel(ctx) {
  const m = ctx.model,
    registry = ctx.modelRegistry;
  if (
    !m ||
    m.api !== 'openai-completions' ||
    registry.getRegisteredProviderIds().includes(m.provider) ||
    registry.isUsingOAuth(m)
  )
    return null;
  const status = registry.getProviderAuthStatus(m.provider);
  // Do not invoke configured key commands, refresh OAuth, or interpret ambient cloud auth.
  if (!status.configured || status.source !== 'environment' || !/^[A-Z_][A-Z_0-9]*$/.test(status.label ?? ''))
    return null;
  let url;
  try {
    url = new URL(m.baseUrl);
  } catch {
    return null;
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    )
  )
    return null;
  return m;
}
export function headerExecutor(secret, model, headers) {
  if (
    !model ||
    !headers ||
    ['OPENAI_ORG_ID', 'OPENAI_PROJECT_ID', 'OPENAI_CUSTOM_HEADERS', 'OPENAI_ADMIN_KEY'].some(
      (k) => process.env[k]
    )
  )
    return null;
  const fields = new Map();
  for (const [raw, value] of Object.entries(headers)) {
    const k = raw.toLowerCase();
    if (fields.has(k) || typeof value !== 'string') return null;
    fields.set(k, value);
  }
  if (!/^Bearer [^\s]+$/i.test(fields.get('authorization') ?? '')) return null;
  return createHmac('sha256', secret)
    .update(
      JSON.stringify([
        'pi.native.bearer.v1',
        model.provider,
        model.api,
        model.id,
        model.baseUrl,
        [...fields].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      ])
    )
    .digest('hex');
}
export function requestExecutor(secret, ctx, headers) {
  try {
    return headerExecutor(secret, fixedModel(ctx), headers);
  } catch {
    return null;
  }
}
export async function sdkExecutor(secret, ctx, modelsFile) {
  try {
    const model = fixedModel(ctx);
    if (!model) return null;
    // Do not call getApiKeyAndHeaders just to check the route: it may run a header
    // command or refresh credentials. Accept only the explicit, non-executable env
    // binding which the SDK reports for the selected provider. Never read auth.json.
    const handle = await open(modelsFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let declared;
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.size > 1024 * 1024 || st.uid !== process.getuid() || st.mode & 0o022)
        return null;
      declared = JSON.parse(await handle.readFile('utf8')).providers?.[model.provider];
    } finally {
      await handle.close();
    }
    if (
      !declared ||
      declared.authHeader !== true ||
      declared.baseUrl !== model.baseUrl ||
      declared.headers ||
      declared.modelOverrides ||
      !Array.isArray(declared.models) ||
      !declared.models.some((m) => m.id === model.id) ||
      declared.models.some((m) => m.headers) ||
      Object.keys(model.headers ?? {}).length
    )
      return null;
    const label = ctx.modelRegistry.getProviderAuthStatus(model.provider).label;
    if (model !== ctx.model || (declared.apiKey !== '$' + label && declared.apiKey !== '${' + label + '}'))
      return null;
    const key = process.env[label];
    if (!key || /\s/.test(key)) return null;
    return headerExecutor(secret, model, {authorization: `Bearer ${key}`});
  } catch {
    return null;
  }
}
