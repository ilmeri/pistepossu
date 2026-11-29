// Yhteinen Upstash Redis -yhteys API-funktioille (alaviivalla alkavat tiedostot eivät ole Vercel-reittejä).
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
export let URL_ = findEnv(['KV_REST_API_URL', 'UPSTASH_REDIS_REST_URL']);
export let TOKEN = findEnv(['KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_TOKEN']);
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
export const configured = () => Boolean(URL_ && TOKEN);

export async function redis(cmd) {
  const r = await fetch(URL_, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}

