/**
 * BluDV Play (bludvplay2.com) Torrent/Magnet Indexer for OmniStream BR
 * Extracts real-time magnet infoHashes from /links/<id>/ without CAPTCHA.
 */

const BASE_URL = 'https://bludvplay2.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function normalizeText(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchText(url, timeoutMs = 6000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, 'Referer': BASE_URL + '/' },
      signal: controller.signal
    });
    if (!res.ok) return null;
    return await res.text();
  } catch (e) {
    return null;
  } finally {
    clearTimeout(id);
  }
}

function pickBestResult(html, type, query, year) {
  const isTv = type === 'tv' || type === 'series';
  const expectedPrefix = isTv ? '/series/' : '/filmes/';
  const allMatches = [...new Set(html.match(/https:\/\/bludvplay2\.com\/(?:filmes|series)\/[^"'\s<>]+\//gi) || [])];
  const filtered = allMatches.filter(u => u.includes(expectedPrefix));
  const candidates = filtered.length > 0 ? filtered : allMatches;
  if (candidates.length === 0) return null;

  const words = normalizeText(query).split(' ').filter(w => w.length > 2);
  let bestUrl = candidates[0];
  let bestScore = -1;

  for (const url of candidates.slice(0, 12)) {
    const slug = normalizeText(url.split('/').filter(Boolean).pop() || '');
    let score = 0;
    if (year && slug.includes(String(year))) score += 5;
    for (const w of words) {
      if (slug.includes(w)) score += 2;
    }
    if (score > bestScore) {
      bestScore = score;
      bestUrl = url;
    }
  }
  return bestUrl;
}

function parseTorrentRows(html) {
  const rows = [];
  const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = rowRegex.exec(html)) !== null) {
    const rowHtml = m[1];
    const linkMatch = rowHtml.match(/https:\/\/bludvplay2\.com\/links\/([a-zA-Z0-9]+)\//i);
    if (!linkMatch) continue;

    const cells = [...rowHtml.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(c =>
      c[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    );
    rows.push({
      linkUrl: linkMatch[0],
      quality: cells[1] || 'HD',
      language: cells[2] || 'PT-BR',
      size: cells[3] || ''
    });
  }
  return rows;
}

function parseMagnet(html) {
  if (!html) return null;
  const decoded = html.replace(/&#038;|&amp;/g, '&');
  const magMatch = decoded.match(/magnet:\?xt=urn:btih:([a-zA-Z0-9]{32,40})([^"'\s<>]*)/i);
  if (!magMatch) return null;
  const infoHash = magMatch[1].toLowerCase();
  const query = magMatch[2] || '';
  const trackers = [...query.matchAll(/[?&]tr=([^&]+)/gi)].map(t => {
    try { return 'tracker:' + decodeURIComponent(t[1]); } catch { return null; }
  }).filter(Boolean);
  return { infoHash, sources: trackers };
}

async function getStreams(query, type = 'movie', season = 1, episode = 1, year = null) {
  try {
    if (!query || /^\d+$/.test(String(query))) return [];

    let searchUrl = `${BASE_URL}/?s=${encodeURIComponent(query)}`;
    let searchHtml = await fetchText(searchUrl, 5000);
    let pageUrl = searchHtml ? pickBestResult(searchHtml, type, query, year) : null;

    if (!pageUrl && String(query).includes(':')) {
      const shortQuery = String(query).split(':')[0].trim();
      searchUrl = `${BASE_URL}/?s=${encodeURIComponent(shortQuery)}`;
      searchHtml = await fetchText(searchUrl, 5000);
      pageUrl = searchHtml ? pickBestResult(searchHtml, type, shortQuery, year) : null;
    }
    if (!pageUrl) return [];

    const pageHtml = await fetchText(pageUrl, 5000);
    if (!pageHtml) return [];

    const rows = parseTorrentRows(pageHtml).slice(0, 5);
    if (rows.length === 0) return [];

    const resolved = await Promise.allSettled(
      rows.map(async (row) => {
        const linkHtml = await fetchText(row.linkUrl, 5000);
        const mag = parseMagnet(linkHtml);
        if (!mag) return null;

        const qNum = /2160|4k/i.test(row.quality) ? 2160 : /1080/i.test(row.quality) ? 1080 : 720;
        const sizeLabel = row.size ? ` • ${row.size}` : '';
        return {
          name: 'BluDV Play',
          title: `BluDV • ${row.quality}${sizeLabel} • ${row.language}`,
          infoHash: mag.infoHash,
          sources: mag.sources,
          quality: qNum,
          type: 'torrent',
          provider: 'bludv'
        };
      })
    );

    return resolved
      .filter(r => r.status === 'fulfilled' && r.value)
      .map(r => r.value);
  } catch (e) {
    return [];
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { getStreams };
}
if (typeof globalThis !== 'undefined') {
  globalThis.getStreams = getStreams;
}
