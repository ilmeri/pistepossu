// Pistepossu – perheen tila Upstash Redisissä (Vercel Marketplace -integraatio).
// GET  /api/state?family=KOODI  -> { state, rev }
// PUT  /api/state?family=KOODI  body { state, rev } -> { rev } | 409 { state, rev }
// Tunnistaa Vercelin Upstash-integraation muuttujat myös etuliitteen kanssa (esim. STORAGE_KV_REST_API_URL),
// ja tarvittaessa johtaa REST-osoitteen redis(s)://-yhteysosoitteesta.
function findEnv(suffixes) {
  for (const sfx of suffixes) {
    if (process.env[sfx]) return process.env[sfx];
    const k = Object.keys(process.env).find((k) => k.endsWith('_' + sfx));
    if (k && process.env[k]) return process.env[k];
  }
  return '';
}
let URL_ = findEnv(['KV_REST_API_URL', 'UPSTASH_REDIS_REST_URL']);
let TOKEN = findEnv(['KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_TOKEN']);
if (!URL_ || !TOKEN) {
  const conn = findEnv(['KV_URL', 'REDIS_URL']);
  try {
    const u = new URL(conn);
    if (u.hostname.endsWith('upstash.io') && u.password) {
      URL_ = `https://${u.hostname}`;
      TOKEN = decodeURIComponent(u.password);
    }
  } catch {}
}
const MAX = 900_000;

async function redis(cmd) {
  const r = await fetch(URL_, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}

const CAS = `local cur = redis.call('HGET', KEYS[1], 'rev') or '0'
if cur ~= ARGV[1] then return {0, cur} end
local n = tonumber(cur) + 1
redis.call('HSET', KEYS[1], 'rev', n, 'data', ARGV[2], 'ts', ARGV[3])
return {1, tostring(n)}`;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!URL_ || !TOKEN) return res.status(503).json({ error: 'storage-not-configured', seen: Object.keys(process.env).filter((k) => /REDIS|KV_|UPSTASH/.test(k)) });
  const family = String(req.query.family || '');
  if (!/^[a-z0-9]{10,40}$/.test(family)) return res.status(400).json({ error: 'bad-family' });
  const key = `pistepossu:family:${family}`;
  try {
    if (req.method === 'GET') {
      const [rev, data] = await redis(['HMGET', key, 'rev', 'data']);
      if (!data) return res.status(404).json({ error: 'not-found' });
      return res.status(200).json({ rev: Number(rev), state: JSON.parse(data) });
    }
    if (req.method === 'PUT') {
      const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
      if (!body || typeof body.state !== 'object' || !Array.isArray(body.state.members)) return res.status(400).json({ error: 'bad-state' });
      const data = JSON.stringify(body.state);
      if (data.length > MAX) return res.status(413).json({ error: 'too-large' });
      const [ok, rev] = await redis(['EVAL', CAS, '1', key, String(Number(body.rev) || 0), data, String(Date.now())]);
      if (ok === 1) return res.status(200).json({ rev: Number(rev) });
      const [r2, d2] = await redis(['HMGET', key, 'rev', 'data']);
      return res.status(409).json({ rev: Number(r2), state: d2 ? JSON.parse(d2) : null });
    }
    res.setHeader('Allow', 'GET, PUT');
    return res.status(405).end();
  } catch (e) {
    return res.status(500).json({ error: String(e.message || e) });
  }
}
