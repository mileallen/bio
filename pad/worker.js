// =============================================================================
// Etherpad Lite — Cloudflare Worker backend
// -----------------------------------------------------------------------------
// Stores client-encrypted pads in a Cloudflare KV namespace.
//
//   GET    /api/health          -> {ok:true}                      (no auth)
//   GET    /api/pad/:id         -> ciphertext (text/plain)         (no auth)
//   PUT    /api/pad/:id?ttl=S   -> {ok,id,expiresAt}               (no auth)
//   DELETE /api/pad/:id         -> {ok,id}                         (admin only)
//   GET    /api/pads            -> {pads:[{id,exp}]}               (admin only)
//   GET    /api/admin-config    -> {encrypted}                    (no auth; ciphertext only)
//   PUT    /api/admin-config    -> {ok:true}                       (admin only)
//
// - Pads are encrypted in the browser; this worker only ever sees opaque
//   base64 ciphertext. The pad name never leaves the client (only its
//   SHA-256-derived id does).
// - Expiry: KV natively deletes keys after `expirationTtl` seconds (min 60s;
//   no 30-day cap). We also store `exp` (epoch ms) in metadata and the value
//   so the UI can display the exact expiry timestamp.
// - Admin auth: the client sends the admin token in the "X-Admin-Token"
//   header. The worker compares SHA-256(token) against the
//   ADMIN_TOKEN_SHA256 secret (set with `wrangler secret put`), so the
//   plaintext token is never stored server-side.
// =============================================================================

const ID_RE = /^[a-f0-9]{16,64}$/; // pad ids are hex (SHA-256 prefix)
const KV_MIN_TTL = 60; // KV minimum expirationTtl in seconds
const KV_MAX_TTL = 365 * 86400; // 31,536,000s (1 year)
const ADMIN_CONFIG_KEY = 'meta:admin_config';
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Token',
  'Access-Control-Expose-Headers': 'X-Pad-Expiry', // lets the browser read the expiry header cross-origin
  'Access-Control-Max-Age': '86400',
};

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return handleOptions();

    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean); // ["api", ...]

    try {
      if (parts[0] !== 'api') return notFound();
      if (parts[1] === 'health' && request.method === 'GET') {
        return json({ ok: true, service: 'etherpad-worker', time: new Date().toISOString() });
      }
      if (parts[1] === 'pad' && parts[2]) {
        const id = parts[2].toLowerCase();
        if (!ID_RE.test(id)) return text('Invalid pad id', 400);
        if (request.method === 'GET') return await getPad(env, id);
        if (request.method === 'PUT') return await putPad(request, env, id);
        if (request.method === 'DELETE') return await deletePad(request, env, id);
        return text('Method not allowed', 405);
      }
      if (parts[1] === 'pads' && request.method === 'GET') {
        return await listPads(request, env);
      }
      if (parts[1] === 'admin' && parts[2] === 'verify' && request.method === 'GET') {
        return (await requireAdmin(request, env)) || json({ ok: true, admin: true });
      }
      if (parts[1] === 'admin-config') {
        if (request.method === 'GET') return await getAdminConfig(env);
        if (request.method === 'PUT') return await putAdminConfig(request, env);
        return text('Method not allowed', 405);
      }
      return notFound();
    } catch (err) {
      return json({ error: err.message || 'Worker error' }, 500);
    }
  },
};

// ----------------------------------------------------------------------------
// Route handlers
// ----------------------------------------------------------------------------

async function getPad(env, id) {
  const raw = await env.PADS.get(key(id));
  if (raw === null) return text('Pad not found or expired', 404);

  const value = parseEnvelope(raw);
  const headers = {
    ...CORS_HEADERS,
    'Content-Type': 'text/plain;charset=UTF-8',
    'Cache-Control': 'no-store',
  };
  if (value.exp) headers['X-Pad-Expiry'] = String(value.exp);
  return new Response(value.data, { headers });
}

async function putPad(request, env, id) {
  const data = (await request.text()).trim();
  if (!data) return text('Empty pad body', 400);
  if (data.length > 1_000_000) return text('Pad too large (max ~1 MB)', 413);

  let ttl = parseInt(new URL(request.url).searchParams.get('ttl') || '', 10);
  if (!Number.isFinite(ttl) || ttl <= 0) ttl = 3600; // default: 1 hour
  ttl = Math.min(Math.max(ttl, KV_MIN_TTL), KV_MAX_TTL);

  const exp = Date.now() + ttl * 1000;
  const envelope = JSON.stringify({ v: 1, exp, data });

  await env.PADS.put(key(id), envelope, {
    expirationTtl: ttl,
    metadata: { exp },
  });
  return json({ ok: true, id, expiresAt: exp, ttlSeconds: ttl });
}

async function deletePad(request, env, id) {
  const err = await requireAdmin(request, env);
  if (err) return err;

  await env.PADS.delete(key(id));
  return json({ ok: true, id, deleted: true });
}

async function listPads(request, env) {
  const err = await requireAdmin(request, env);
  if (err) return err;

  const pads = [];
  let cursor;
  for (let page = 0; page < 20; page++) {
    const res = await env.PADS.list({ prefix: 'pad:', cursor, limit: 100 });
    for (const k of res.keys) {
      const id = k.name.slice('pad:'.length);
      const exp = k.metadata && k.metadata.exp ? k.metadata.exp : null;
      pads.push({ id, exp });
    }
    if (!res.list_complete) cursor = res.cursor;
    else break;
  }
  return json({ ok: true, pads });
}

async function getAdminConfig(env) {
  const encrypted = await env.PADS.get(ADMIN_CONFIG_KEY);
  return json({ ok: true, encrypted: encrypted || null });
}

async function putAdminConfig(request, env) {
  const err = await requireAdmin(request, env);
  if (err) return err;

  const body = await request.json().catch(() => ({}));
  const encrypted = typeof body.encrypted === 'string' ? body.encrypted.trim() : '';
  if (!encrypted) return json({ error: 'Missing encrypted payload' }, 400);
  if (encrypted.length > 50_000) return json({ error: 'Payload too large' }, 413);

  await env.PADS.put(ADMIN_CONFIG_KEY, encrypted);
  return json({ ok: true });
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

function key(id) {
  return `pad:${id}`;
}

function handleOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

function parseEnvelope(raw) {
  try {
    const obj = JSON.parse(raw);
    if (obj && typeof obj.data === 'string') {
      return { data: obj.data, exp: obj.exp || null };
    }
  } catch { /* not JSON — fall through */ }
  return { data: raw, exp: null };
}

async function requireAdmin(request, env) {
  const expected = env.ADMIN_TOKEN_SHA256;
  if (!expected) {
    return json({ error: 'Server misconfigured: ADMIN_TOKEN_SHA256 secret is not set' }, 500);
  }
  const token = request.headers.get('X-Admin-Token') || '';
  if (!token) return json({ error: 'Admin token required' }, 401);

  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  let diff = digest.length ^ expected.length;
  for (let i = 0; i < Math.max(digest.length, expected.length); i++) {
    diff |= (digest.charCodeAt(i) || 0) ^ (expected.charCodeAt(i) || 0);
  }
  if (diff !== 0) return json({ error: 'Invalid admin token' }, 403);
  return null;
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json;charset=UTF-8', 'Cache-Control': 'no-store' },
  });
}

function text(body, status = 200) {
  return new Response(body, {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'text/plain;charset=UTF-8', 'Cache-Control': 'no-store' },
  });
}

function notFound() {
  return text('Not found', 404);
}