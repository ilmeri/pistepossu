# Pistepossu

Perheen kotityö-, piste- ja viikkorahasovellus. Lapset merkitsevät tehtävät tehdyiksi, aikuiset tarkastavat, pisteet muuttuvat viikkorahaksi tai säästöiksi isompiin palkintoihin.

## Rakenne

- `index.html` – koko käyttöliittymä (ei build-vaihetta)
- `api/state.js` – Vercel-funktio, joka tallentaa perheen tiedot Upstash Redisiin
- `manifest.webmanifest` + kuvakkeet – voi lisätä puhelimen kotinäytölle

## Vercel-asennus

1. Vercel → Add New → Project → tuo tämä repo (ei asetuksia, Framework: Other).
2. Projektin **Storage**-välilehti → **Upstash for Redis** (ilmainen) → Connect. Vercel lisää ympäristömuuttujat `KV_REST_API_URL` ja `KV_REST_API_TOKEN`.
3. Redeploy.

Ilman tietokantaa sovellus toimii paikallisessa tilassa (tiedot vain yhden laitteen selaimessa).

## Perheen tiedot

Jokaisella perheellä on satunnainen perhekoodi. Liittymislinkki (`/?perhe=koodi`) löytyy aikuisen Asetuksista. Pidä linkki perheen sisällä – sillä pääsee perheen tietoihin.
