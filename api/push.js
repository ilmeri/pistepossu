// Pistepossu – push-ilmoitukset.
// GET  /api/push                                   -> { publicKey }
// POST /api/push { action:'subscribe', family, member, sub }
// POST /api/push { action:'unsubscribe', family, endpoint }
// POST /api/push { action:'notify', family, to:[memberId], title, body, tag }
// VAPID-avaimet luodaan automaattisesti ensimmäisellä kerralla ja tallennetaan Redisiin
// (tai luetaan ympäristömuuttujista VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY, jos ne on asetettu).
import { createHash } from 'node:crypto';
import { redis, configured } from './_redis.js';
import { getVapid, subsKey, sendToMembers } from './_webpush.js';

const famOk = (f) => /^[a-z0-9]{10,40}$/.test(String(f || ''));
const idOf = (endpoint) => createHash('sha256').update(String(endpoint)).digest('hex').slice(0, 24);
const clip = (s, n) => String(s ?? '').slice(0, n);

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!configured()) return res.status(503).json({ error: 'storage-not-configured' });
  try {
    const v = await getVapid(req.headers['x-forwarded-host'] || req.headers.host);
    if (req.method === 'GET') return res.status(200).json({ publicKey: v.publicKey });
    if (req.method !== 'POST') return res.status(405).end();
    const b = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    if (!famOk(b.family)) return res.status(400).json({ error: 'bad-family' });
    const exists = await redis(['EXISTS', `pistepossu:family:${b.family}`]);
    if (!exists) return res.status(404).json({ error: 'not-found' });
    const key = subsKey(b.family);

    if (b.action === 'subscribe') {
      const sub = b.sub;
      if (!sub || typeof sub.endpoint !== 'string' || !sub.keys) return res.status(400).json({ error: 'bad-sub' });
      await redis(['HSET', key, idOf(sub.endpoint), JSON.stringify({ member: clip(b.member, 40), sub, ts: Date.now() })]);
      return res.status(200).json({ ok: true });
    }
    if (b.action === 'unsubscribe') {
      await redis(['HDEL', key, idOf(b.endpoint)]);
      return res.status(200).json({ ok: true });
    }
    if (b.action === 'notify') {
      const r = await sendToMembers(b.family, Array.isArray(b.to) ? b.to : [], { title: b.title, body: b.body, tag: b.tag });
      return res.status(200).json(r);
    }
    return res.status(400).json({ error: 'bad-action' });
  } catch (e) {
    return res.status(500).json({ error: String(e.message || e) });
  }
}
