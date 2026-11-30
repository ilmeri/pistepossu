// Yhteiset push-apurit: VAPID-avaimet ja ilmoitusten lähetys perheenjäsenille.
import webpush from 'web-push';
import { redis } from './_redis.js';

const VKEY = 'pistepossu:vapid';
let vapid = null;
export async function getVapid(host) {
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

export const subsKey = (f) => `pistepossu:push:${f}`;
const clip = (s, n) => String(s ?? '').slice(0, n);

// Lähettää ilmoituksen kaikille laitteille, jotka on tilattu annetuille jäsenille. Poistaa vanhentuneet tilaukset.
export async function sendToMembers(family, members, msg) {
  const key = subsKey(family);
  const to = new Set((members || []).map(String));
  const all = (await redis(['HGETALL', key])) || [];
  const payload = JSON.stringify({ title: clip(msg.title, 80), body: clip(msg.body, 200), tag: clip(msg.tag, 60), url: '/' });
  let sent = 0, matched = 0;
  const failed = [], jobs = [];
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
  return { sent, matched, failed };
}
