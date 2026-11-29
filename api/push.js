// Pistepossu – push-ilmoitukset.
// GET  /api/push                                   -> { publicKey }
// POST /api/push { action:'subscribe', family, member, sub }
// POST /api/push { action:'unsubscribe', family, endpoint }
// POST /api/push { action:'notify', family, to:[memberId], title, body, tag }
// VAPID-avaimet luodaan automaattisesti ensimmäisellä kerralla ja tallennetaan Redisiin
// (tai luetaan ympäristömuuttujista VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY, jos ne on asetettu).
import webpush from 'web-push';
import { createHash } from 'node:crypto';
import { redis, configured } from './_redis.js';

const VKEY = 'pistepossu:vapid';
let vapid = null;
async function getVapid(host) {
  if (vapid) return vapid;
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    vapid = { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  } else {
    let [pub, priv] = await redis(['HMGET', VKEY, 'pub', 'priv']);
    if (!pub || !priv) {
      const k = webpush.generateVAPIDKeys();
      await redis(['HSETNX', VKEY, 'pub', k.publicKey]);
      await redis(['HSETNX', VKEY, 'priv', k.privateKey]);
      [pub, priv] = await redis(['HMGET', VKEY, 'pub', 'priv']);
    }
    vapid = { publicKey: pub, privateKey: priv };
  }
  // Apple hylkää ilmoitukset, jos subject ei ole kelvollinen mailto: tai https:-osoite.
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || `https://${host || 'pistepossu.vercel.app'}`, vapid.publicKey, vapid.privateKey);
  return vapid;
}

const famOk = (f) => /^[a-z0-9]{10,40}$/.test(String(f || ''));
const subsKey = (f) => `pistepossu:push:${f}`;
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
      const to = new Set((Array.isArray(b.to) ? b.to : []).map((x) => String(x)));
      const all = (await redis(['HGETALL', key])) || [];
      const payload = JSON.stringify({ title: clip(b.title, 80), body: clip(b.body, 200), tag: clip(b.tag, 60), url: '/' });
      let sent = 0, matched = 0;
      const failed = [];
      const jobs = [];
      for (let i = 0; i < all.length; i += 2) {
        let rec;
        try { rec = JSON.parse(all[i + 1]); } catch { continue; }
        if (!to.has(rec.member)) continue;
        matched++;
        const field = all[i];
        jobs.push(
          webpush.sendNotification(rec.sub, payload, { TTL: 60 * 60 * 24, urgency: 'high' })
            .then(() => { sent++; })
            .catch((e) => {
              failed.push({ status: e.statusCode || 0, body: clip(e.body || e.message, 200), host: (() => { try { return new URL(rec.sub.endpoint).host; } catch { return ''; } })() });
              if (e.statusCode === 404 || e.statusCode === 410) return redis(['HDEL', key, field]);
            })
        );
      }
      await Promise.all(jobs);
      return res.status(200).json({ sent, matched, failed });
    }
    return res.status(400).json({ error: 'bad-action' });
  } catch (e) {
    return res.status(500).json({ error: String(e.message || e) });
  }
}
