const express = require('express');
const cors = require('cors');
const path = require('path');
const https = require('https');

// Carrega os provedores atualizados diretamente
const megaembedProvider = require('./providers/megaembed');
const redeflixProvider = require('./providers/redeflix');
const fshdProvider = require('./providers/fshd');
const pomfyProvider = require('./providers/pomfy');
const embedmoviesProvider = require('./providers/embedmovies');
const bludvProvider = require('./providers/bludv');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());

app.use((req, res, next) => {
  console.log(`[HTTP] ${req.method} ${req.url}`);
  next();
});

// Serve arquivos de provedores diretamente se solicitado via HTTP
app.use('/providers', express.static(path.join(__dirname, 'providers')));

// Manifest do Addon Stremio / Repositório Nuvio
const manifest = require('./manifest.json');

app.get('/', (req, res) => {
  res.json(manifest);
});

app.get('/manifest.json', (req, res) => {
  res.json(manifest);
});



/**
 * Converte IMDb ID -> { tmdbId, name, year } usando Cinemeta
 */
function getMetaFromCinemeta(type, imdbId) {
  return new Promise((resolve) => {
    if (!imdbId.startsWith('tt')) return resolve({ tmdbId: imdbId, name: null, year: null });

    const mediaType = type === 'series' ? 'series' : 'movie';
    const url = `https://v3-cinemeta.strem.io/meta/${mediaType}/${imdbId}.json`;

    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (json && json.meta) {
            const tmdbId = json.meta.moviedb_id ? String(json.meta.moviedb_id) : null;
            const name = json.meta.name || null;
            const year = json.meta.releaseInfo ? String(json.meta.releaseInfo).slice(0, 4) : null;
            console.log(`✅ [IMDb -> Cinemeta]: ${imdbId} -> tmdb:${tmdbId}, "${name}" (${year})`);
            return resolve({ tmdbId, name, year });
          }
        } catch (e) {}
        resolve({ tmdbId: null, name: null, year: null });
      });
    }).on('error', () => {
      resolve({ tmdbId: null, name: null, year: null });
    });
  });
}

function withTimeout(promise, ms = 4000) {
  return Promise.race([
    promise,
    new Promise(resolve => setTimeout(() => resolve([]), ms))
  ]);
}

function getPtBrTitleFromTmdb(type, tmdbId) {
  return new Promise((resolve) => {
    const apiKey = process.env.TMDB_API_KEY;
    if (!apiKey || !tmdbId) return resolve(null);

    const mediaType = type === 'series' ? 'tv' : 'movie';
    const url = `https://api.themoviedb.org/3/${mediaType}/${tmdbId}?api_key=${encodeURIComponent(apiKey)}&language=pt-BR`;

    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          const title = json.title || json.name || null;
          const date = json.release_date || json.first_air_date || '';
          const year = date ? date.slice(0, 4) : null;
          if (title) console.log(`✅ [TMDB PT-BR]: ${tmdbId} -> "${title}" (${year})`);
          return resolve(title ? { name: title, year } : null);
        } catch (e) {}
        resolve(null);
      });
    }).on('error', () => {
      resolve(null);
    });
  });
}

// Endpoint de Streams Multi-Provedor para Filmes e Séries
app.get(['/stream/:type/:id.json', '/stream/:type/:id'], async (req, res) => {
  const { type, id } = req.params;
  const cleanId = id.replace(/\.json$/, '');
  const parts = cleanId.split(':');
  let rawId = parts[0].replace('tmdb:', '');
  const season = parts[1] || '1';
  const episode = parts[2] || '1';
  const repoType = type === 'series' ? 'tv' : 'movie';

  let tmdbNumericId = rawId.replace('tt', '');
  let metaName = null;
  let metaYear = null;
  if (rawId.startsWith('tt')) {
    const meta = await getMetaFromCinemeta(type, rawId);
    if (meta.tmdbId) tmdbNumericId = meta.tmdbId;
    metaName = meta.name;
    metaYear = meta.year;
  }

  const ptMeta = await getPtBrTitleFromTmdb(type, tmdbNumericId);
  if (ptMeta && ptMeta.name) {
    metaName = ptMeta.name;
    if (ptMeta.year) metaYear = ptMeta.year;
  }

  console.log(`🎯 [STREAM SOLICITADO] Tipo: ${type} | ID: ${cleanId} (TMDB: ${tmdbNumericId}, s:${season}, e:${episode})`);

  const allRawStreams = [];

  const providerMap = {
    megaembed: { name: 'MegaEmbed', module: megaembedProvider },
    redeflix: { name: 'RedeFlix', module: redeflixProvider },
    fshd: { name: 'FSHD', module: fshdProvider },
    pomfy: { name: 'Pomfy', module: pomfyProvider },
    embedmovies: { name: 'EmbedMovies', module: embedmoviesProvider },
    bludv: { name: 'BluDV Play', module: bludvProvider, useTitle: true }
  };

  const promises = (manifest.scrapers || [])
    .filter(s => s.enabled !== false && providerMap[s.id])
    .map(s => {
      const entry = providerMap[s.id];
      const call = entry.useTitle
        ? entry.module.getStreams(metaName, repoType, season, episode, metaYear)
        : entry.module.getStreams(tmdbNumericId, repoType, season, episode);
      return call
        .then(res => { console.log(`${entry.name} found:`, res?.length); return res; })
        .catch(err => { console.error(`${entry.name} err:`, err.message); return []; });
    });

  const results = await Promise.allSettled(promises);
  for (const r of results) {
    if (r.status === 'fulfilled' && Array.isArray(r.value)) {
      allRawStreams.push(...r.value);
    }
  }

  const streams = [];
  let optionCount = 1;

  for (const s of allRawStreams) {
    if (s && (s.url || s.infoHash)) {
      const providerName = s.name || s.provider || "OmniStream";
      const titleLabel = s.title || `▶ ${providerName} Opção ${optionCount}`;

      if (s.infoHash) {
        streams.push({
          name: `${providerName}`,
          title: `${titleLabel}`,
          infoHash: s.infoHash,
          sources: Array.isArray(s.sources) ? s.sources : undefined
        });
      } else {
        const behaviorHints = {
          notWebReady: Boolean(s.headers && Object.keys(s.headers).length > 0)
        };
        if (s.headers && Object.keys(s.headers).length > 0) {
          behaviorHints.proxyHeaders = { request: s.headers };
        }

        streams.push({
          name: `${providerName}`,
          title: `${titleLabel}`,
          url: s.url,
          behaviorHints
        });
      }
      optionCount++;
    }
  }



  console.log(`⚡ [RESPOSTA NUVIO] Retornando ${streams.length} opção(ões) de stream.`);
  res.json({ streams });
});

if (process.env.NODE_ENV !== 'production' || !process.env.VERCEL) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Servidor do Addon OmniStream BR rodando na porta ${PORT}`);
    console.log(`📌 Adicione no Nuvio: http://localhost:${PORT}/manifest.json`);
  });
}

module.exports = app;
