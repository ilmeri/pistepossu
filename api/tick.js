// Pistepossu – automaattiset tehtävämuistutukset.
// QStash kutsuu tätä 5 minuutin välein (ajastus luodaan automaattisesti: POST /api/tick?ensure=1).
// GET  /api/tick?status=1  -> { qstash, scheduled }
// POST /api/tick?ensure=1  -> luo QStash-ajastuksen, jos sitä ei vielä ole
// POST /api/tick           -> (QStash) lähettää erääntyneet muistutukset; vaatii x-tick-key -otsakkeen
import { randomBytes } from 'node:crypto';
import { redis, configured } from './_redis.js';
import { getVapid, sendToMembers } from './_webpush.js';

const TKEY = 'pistepossu:tick';
const FAMS = 'pistepossu:remfams';
// Vercelin Upstash-integraatio voi lisätä muuttujiin etuliitteen (esim. STORAGE_QSTASH_TOKEN).
const envAny = (name) => process.env[name] || process.env[Object.keys(process.env).find((k) => k.endsWith('_' + name)) || ''] || '';
const QURL = (envAny('QSTASH_URL') || 'https://qstash.upstash.io').replace(/\/$/, '');
const QTOKEN = envAny('QSTASH_TOKEN');
const WINDOW = 90; // minuuttia muistutusajan jälkeen, jonka sisällä muistutus vielä lähetetään

const CAS = `local cur = redis.call('HGET', KEYS[1], 'rev') or '0'
if cur ~= ARGV[1] then return {0, cur} end
local n = tonumber(cur) + 1
redis.call('HSET', KEYS[1], 'rev', n, 'data', ARGV[2], 'ts', ARGV[3])
return {1, tostring(n)}`;

// --- päivämääräapurit (samat säännöt kuin sovelluksessa) ---
function localNow(tz) {
  let parts;
  try { parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date()); }
  catch { return localNow('Europe/Helsinki'); }
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, min: +p.hour * 60 + +p.minute };
}
const parse = (s) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
const iso = (t) => new Date(t).toISOString().slice(0, 10);
const addDays = (s, n) => iso(parse(s) + n * 864e5);
const dow = (s) => (new Date(parse(s)).getUTCDay() + 6) % 7; // 0 = maanantai
const weekOf = (s) => addDays(s, -dow(s));
const between = (a, b) => Math.round((parse(b) - parse(a)) / 864e5);
// Palauttaa jakson tunnisteen, jos tehtävästä muistutetaan tänään (viikkotehtävä sunnuntaina, harvemmin tehtävä määräpäivänä).
function reminderPeriod(tk, d) {
  switch (tk.st) {
    case 'daily': return d;
    case 'days': return (tk.days || []).includes(dow(d)) ? d : null;
    case 'once': return tk.date === d ? d : null;
    case 'weekly': return dow(d) === 6 ? weekOf(d) : null;
    case 'every': {
      if (!tk.start || !tk.every) return null;
      const x = between(tk.start, d); if (x < 0) return null;
      const p = addDays(tk.start, Math.floor(x / tk.every) * tk.every);
      return addDays(p, tk.every - 1) === d ? p : null;
    }
  }
  return null;
}

async function ensureSchedule(host) {
  if (!QTOKEN) return { configured: false };
  const cur = await redis(['HMGET', TKEY, 'id', 'host']);
  if (cur[0] && cur[1] === host) return { configured: true, scheduled: true };
  const k = randomBytes(18).toString('hex');
  const dest = `https://${host}/api/tick`;
  const r = await fetch(`${QURL}/v2/schedules/${dest}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${QTOKEN}`, 'Upstash-Cron': '*/5 * * * *', 'Upstash-Forward-X-Tick-Key': k, 'Content-Type': 'application/json' },
    body: '{}',
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.scheduleId) return { configured: true, scheduled: false, error: `${r.status} ${JSON.stringify(j).slice(0, 200)}` };
  if (cur[0] && cur[0] !== j.scheduleId) await fetch(`${QURL}/v2/schedules/${cur[0]}`, { method: 'DELETE', headers: { Authorization: `Bearer ${QTOKEN}` } }).catch(() => {});
  await redis(['HSET', TKEY, 'id', j.scheduleId, 'k', k, 'host', host]);
  return { configured: true, scheduled: true };
}

async function runTick(host) {
  await getVapid(host);
  const fams = (await redis(['SMEMBERS', FAMS])) || [];
  let sent = 0, checked = 0;
  for (const fam of fams) {
    const key = `pistepossu:family:${fam}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const [rev, data] = await redis(['HMGET', key, 'rev', 'data']);
      if (!data) { await redis(['SREM', FAMS, fam]); break; }
      const S = JSON.parse(data);
      const { date, min } = localNow(S.settings?.tz || 'Europe/Helsinki');
      const changes = [];
      for (const tk of S.tasks || []) {
        if (!tk.remindAt || tk.active === false || tk.kind === 'extra') continue;
        const [h, mm] = String(tk.remindAt).split(':').map(Number);
        const at = h * 60 + mm;
        if (!(min >= at && min <= at + WINDOW)) continue;
        const p = reminderPeriod(tk, date);
        if (!p) continue;
        for (const m of tk.who || []) {
          checked++;
          const ik = `${tk.id}|${m}|${p}`;
          const st = S.inst?.[ik]?.status || 'open';
          if (st !== 'open') continue;
          changes.push({ tk, m, p, ik });
        }
      }
      if (!changes.length) break;
      // kirjataan muistutukset tehtäviin (näkyvät sovelluksessa), sitten lähetetään ilmoitukset
      for (const c of changes) {
        const i = (S.inst ||= {})[c.ik] ||= { k: c.ik, t: c.tk.id, m: c.m, p: c.p, status: 'open' };
        (i.rem ||= []).push({ ts: Date.now(), by: 'auto', text: `${c.tk.title} ${c.tk.emoji || ''} on vielä tekemättä`.replace(/\s+/g, ' ') });
      }
      // estetään tuplalähetys: merkitään lähetetyksi ennen kirjoitusta
      const fresh = [];
      for (const c of changes) {
        const ok = await redis(['SET', `pistepossu:rem:${fam}:${c.ik}`, '1', 'NX', 'EX', '172800']);
        if (ok) fresh.push(c);
      }
      if (!fresh.length) break;
      const [ok] = await redis(['EVAL', CAS, '1', key, String(Number(rev) || 0), JSON.stringify(S), String(Date.now())]);
      if (!ok && attempt === 0) { for (const c of fresh) await redis(['DEL', `pistepossu:rem:${fam}:${c.ik}`]); continue; }
      for (const c of fresh) {
        const r = await sendToMembers(fam, [c.m], { title: `🔔 ${c.tk.title}`, body: `Muistutus: ${c.tk.emoji || ''} ${c.tk.title} on vielä tekemättä. Hoida se nyt, niin pisteet ovat sinun!`.replace(/\s+/g, ' '), tag: `rem-${c.tk.id}` });
        sent += r.sent;
      }
      break;
    }
  }
  return { families: fams.length, checked, sent };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!configured()) return res.status(503).json({ error: 'storage-not-configured' });
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  try {
    if (req.query.status) {
      const id = await redis(['HGET', TKEY, 'id']);
      return res.status(200).json({ qstash: Boolean(QTOKEN), scheduled: Boolean(id) });
    }
    if (req.query.ensure) return res.status(200).json(await ensureSchedule(host));
    if (req.method !== 'POST') return res.status(405).end();
    const k = await redis(['HGET', TKEY, 'k']);
    if (!k || req.headers['x-tick-key'] !== k) return res.status(401).json({ error: 'unauthorized' });
    return res.status(200).json(await runTick(host));
  } catch (e) {
    return res.status(500).json({ error: String(e.message || e) });
  }
}
