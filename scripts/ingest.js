#!/usr/bin/env node
/**
 * ingest.js — Fetch URLs and save as structured markdown in raw/
 *
 * Usage:
 *   node scripts/ingest.js <url>                  # Single URL
 *   node scripts/ingest.js raw_source_list.txt     # Batch from file
 *   node scripts/ingest.js --dry-run <url>         # Test without API calls
 *   node scripts/ingest.js --refetch <url>         # Fetch again and overwrite an
 *                                                  # already-fetched source
 *   node scripts/ingest.js --no-replies <url>      # X posts: skip the replies
 *
 * Sources: X posts (X API v2, then ScrapeCreators, then Grok), Hacker News
 * items (Algolia API, with comments), GitHub issues and pull requests (GitHub
 * API, with comments; set GITHUB_TOKEN to raise the rate limit), GitHub repos
 * (README), PDFs (arxiv HTML or pdftotext) and other web pages.
 */

// kb-init's .env template used to ship placeholders such as
// `X_BEARER_TOKEN=<your-x-api-bearer-here>`. A placeholder is not a key: if
// it stayed set, it would be sent to the API (HTTP 401) and would stop a real
// value from loading, because neither dotenv nor the KB_ENV_FILE loader below
// overrides a variable that is already set. Treat `<...>` values as unset
// wherever they come from: the shell (cleared before dotenv runs), .env
// (cleared after) and the shared file (skipped in the loader).
const isPlaceholder = (value) => /^\s*<[^>]*>\s*$/.test(value || '');
const clearPlaceholders = () => {
  for (const key of ['X_BEARER_TOKEN', 'XAI_API_KEY', 'SCRAPECREATORS_API_KEY', 'GITHUB_TOKEN', 'GH_TOKEN', 'KB_ENV_FILE']) {
    if (isPlaceholder(process.env[key])) delete process.env[key];
  }
};
clearPlaceholders();
require('dotenv').config();
clearPlaceholders();

const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Optionally pull ingest credentials from an additional env file pointed at
// by KB_ENV_FILE. Useful when API tokens are stored alongside other project
// secrets in a shared file outside the repo. Only the allowlisted ingest
// secrets are loaded; other secrets in that file are ignored. Does not
// override existing env vars. Ingest only reads, so the write-capable
// X_CONSUMER_* / X_ACCESS_* credentials are deliberately not loaded. Neither
// is GITHUB_TOKEN, which often has write scopes: set it in .env or the shell.
const KB_ENV_ALLOWED = (key) =>
  key === 'X_BEARER_TOKEN' ||
  key === 'XAI_API_KEY' ||
  key === 'SCRAPECREATORS_API_KEY';

(function loadSharedIngestEnv() {
  const sharedEnvPath = process.env.KB_ENV_FILE;
  if (!sharedEnvPath || !fs.existsSync(sharedEnvPath)) return;
  try {
    const content = fs.readFileSync(sharedEnvPath, 'utf8');
    for (const line of content.split(/\r?\n/)) {
      // Tolerate shell-style whitespace around `=` (e.g. `X_BEARER_TOKEN = ...`)
      // that strict dotenv parsers reject — common in hand-edited shared env
      // files like devbox_shared/api.txt.
      const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!m) continue;
      const key = m[1];
      if (!KB_ENV_ALLOWED(key) || process.env[key]) continue;
      let value = m[2];
      if ((value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (isPlaceholder(value)) continue;
      process.env[key] = value;
    }
  } catch (err) {
    console.warn(`  ⚠ Could not read KB_ENV_FILE (${sharedEnvPath}): ${err.message}`);
  }
})();

const MANIFEST_PATH = path.join(__dirname, '..', 'ingest_manifest.json');
const RAW_DIR = path.join(__dirname, '..', 'raw');
const IMG_DIR = path.join(RAW_DIR, 'images');
const LOG_PATH = path.join(__dirname, '..', 'log.md');
const CACHE_DIR = path.join(__dirname, '..', '.raw_cache');

// Ensure directories exist
[RAW_DIR, IMG_DIR, CACHE_DIR].forEach(d => fs.mkdirSync(d, { recursive: true }));

// ── Helpers ──────────────────────────────────────────────────

function loadManifest() {
  try {
    return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  } catch { return {}; }
}

function saveManifest(manifest) {
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2));
}

function appendLog(message) {
  const ts = new Date().toISOString();
  fs.appendFileSync(LOG_PATH, `\n- **${ts}** — ${message}`);
}

function slugify(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
}

// Query parameters that only record how someone reached a page. They are left
// out of file names so a share link and a clean link map to the same file.
const TRACKING_PARAM = /^(utm_[a-z_]+|ref|ref_src|ref_url|s|t|si|fbclid|gclid|mc_cid|mc_eid)$/i;

// raw/ file name for a web page or PDF: host, path and, when there is one, the
// query string. Pages that differ only in their query (news.ycombinator.com
// /item?id=1 and ?id=2, a blog's ?p=123) used to get the same name, so each
// fetch overwrote the previous one. URLs without a query keep their old name.
function webRawFilename(url) {
  const u = new URL(url);
  const host = slugify(u.hostname.replace(/^www\./, ''));
  const pathSlug = slugify(u.pathname) || 'index';
  const query = [...u.searchParams]
    .filter(([key]) => !TRACKING_PARAM.test(key))
    .map(([, value]) => value)
    .join(' ');
  const querySlug = slugify(query).slice(0, 40).replace(/-$/, '');
  return `${host}-${pathSlug}${querySlug ? `-${querySlug}` : ''}.md`;
}

// Never let one source overwrite another source's file. Two URLs can still
// map to one name (slugs are cut at 60 characters), so when the file already
// holds a different `source:`, add a short hash of the URL to the name. A
// re-fetch of the same URL keeps its file.
function claimRawFilename(filename, url) {
  const filepath = path.join(RAW_DIR, filename);
  if (!fs.existsSync(filepath)) return filename;
  const head = fs.readFileSync(filepath, 'utf8').slice(0, 4000);
  const existing = head.match(/^source: (.*)$/m);
  if (existing && existing[1].trim() === url) return filename;
  const hash = crypto.createHash('sha1').update(url).digest('hex').slice(0, 8);
  const unique = filename.replace(/\.md$/, `-${hash}.md`);
  console.log(`  Note: raw/${filename} holds another source; saving as raw/${unique}`);
  return unique;
}

// Decode the HTML entities that APIs leave in text (Hacker News escapes `/`
// and `'` as &#x2F; and &#x27;). One pass, so `&amp;lt;` becomes `&lt;`.
function decodeHtmlEntities(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    if (entity[0] === '#') {
      const code = entity[1] === 'x' || entity[1] === 'X'
        ? parseInt(entity.slice(2), 16)
        : parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    const value = named[entity.toLowerCase()];
    return value === undefined ? match : value;
  });
}

function httpRequest(url, options = {}) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(url);
    const opts = {
      hostname: parsedUrl.hostname,
      path: parsedUrl.pathname + parsedUrl.search,
      method: options.method || 'GET',
      headers: options.headers || {},
    };
    const req = https.request(opts, res => {
      // Decode once, after concatenation: `body += chunk` decodes each network
      // chunk separately and turns any multi-byte character that straddles a
      // chunk boundary into U+FFFD.
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        // Web pages move. Callers opt in, because API requests carry auth
        // headers that must not follow a redirect to another host.
        const hops = options.followRedirects || 0;
        if (hops > 0 && REDIRECT_STATUSES.has(res.statusCode) && res.headers.location) {
          const next = new URL(res.headers.location, url);
          if (next.protocol === 'https:') {
            httpRequest(next.toString(), { ...options, followRedirects: hops - 1 }).then(resolve, reject);
            return;
          }
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve({ status: res.statusCode, body });
        } else {
          reject(new Error(`HTTP ${res.statusCode}: ${body.slice(0, 200)}`));
        }
      });
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

// ── Agent-Browser Fallback (for Cloudflare-blocked sites) ────

function fetchViaAgentBrowser(url) {
  return new Promise((resolve, reject) => {
    const { execSync } = require('child_process');
    try {
      // Open URL in headed browser to pass Cloudflare challenge
      execSync(`npx agent-browser --headed open "${url}"`, { timeout: 30000, stdio: 'pipe' });
      // Wait for page load
      execSync(`npx agent-browser wait 5000`, { timeout: 15000, stdio: 'pipe' });
      // Extract text content
      const text = execSync(`npx agent-browser get text "body"`, { timeout: 15000, encoding: 'utf8' });
      // Close browser
      execSync(`npx agent-browser close --all`, { timeout: 10000, stdio: 'pipe' });
      resolve(text.trim());
    } catch (err) {
      try { execSync(`npx agent-browser close --all`, { timeout: 5000, stdio: 'pipe' }); } catch {}
      reject(new Error(`agent-browser failed: ${err.message}`));
    }
  });
}

// Follow standard HTTP redirects (301/302/303/307/308) and resolve relative
// Location headers against the current URL (common on academic paper hosts
// that redirect /pdf/X → /download/paper.pdf without an absolute prefix).
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// Pipe a response stream to a file, cleaning up the partial file on any error
// from the request, response, or write side. Node's `pipe` does not reliably
// propagate `res` errors to the write stream's `error` handler, so we listen
// on both sources and unlink on either path.
function pipeResponseToFile(res, filepath) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(filepath);
    let settled = false;
    const cleanup = err => {
      if (settled) return;
      settled = true;
      file.destroy();
      fs.unlink(filepath, () => {});
      reject(err);
    };
    res.on('error', cleanup);
    file.on('error', cleanup);
    file.on('finish', () => {
      if (settled) return;
      settled = true;
      file.close();
      resolve(filepath);
    });
    res.pipe(file);
  });
}

function downloadImage(url, filepath) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      if (REDIRECT_STATUSES.has(res.statusCode) && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        downloadImage(next, filepath).then(resolve).catch(reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      pipeResponseToFile(res, filepath).then(resolve).catch(reject);
    }).on('error', reject);
  });
}

function downloadBinary(url, filepath) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      if (REDIRECT_STATUSES.has(res.statusCode) && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        downloadBinary(next, filepath).then(resolve).catch(reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      pipeResponseToFile(res, filepath).then(resolve).catch(reject);
    }).on('error', reject);
  });
}

// ── PDF extraction (pdftotext from poppler-utils) ────────────

function isPdfUrl(url) {
  try {
    const u = new URL(url);
    if (u.pathname.toLowerCase().endsWith('.pdf')) return true;
    // arxiv: /pdf/<id> with optional version suffix, no .pdf extension
    if (u.hostname.includes('arxiv.org') && /^\/pdf\/[\d.]+(v\d+)?$/.test(u.pathname)) return true;
    return false;
  } catch { return false; }
}

function arxivPdfToHtmlUrl(url) {
  // arxiv.org/pdf/2604.15034 or arxiv.org/pdf/2604.15034v1 → arxiv.org/html/2604.15034[v1]
  const m = url.match(/arxiv\.org\/pdf\/([\d.]+)(v\d+)?(?:\.pdf)?$/);
  if (!m) return null;
  return `https://arxiv.org/html/${m[1]}${m[2] || ''}`;
}

async function fetchViaPdftotext(url) {
  const { execSync } = require('child_process');
  const tmpPdf = path.join(CACHE_DIR, `pdf-${crypto.randomBytes(6).toString('hex')}.pdf`);
  // The download step is inside the try so its failure path also runs the
  // cleanup — otherwise a failed fetch leaves orphan pdf-*.pdf files in the
  // cache dir that accumulate over repeated retries.
  try {
    await downloadBinary(url, tmpPdf);
    // Note: `pdftotext -v` exits with a non-zero code on some builds (e.g. xpdf
    // fork prints version to stderr and exits 99), so we skip a preflight probe
    // and let extraction surface a useful error if the binary is missing.
    // Default reading-order mode (no -layout) — on 2-column academic PDFs it
    // produces a coherent column-by-column flow; -layout interleaves columns.
    return execSync(`pdftotext "${tmpPdf}" -`, {
      encoding: 'utf8',
      maxBuffer: 50 * 1024 * 1024,
    });
  } catch (err) {
    // ENOENT or 127 means the binary isn't on PATH
    const notFound = err.code === 'ENOENT' || err.status === 127 ||
      /not recognized|not found|command not found/i.test(err.message);
    if (notFound) {
      throw new Error(
        'pdftotext not installed on PATH.\n' +
        'Why: poppler-utils / xpdf provides the pdftotext binary used to extract text from PDFs.\n' +
        'Fix: Git-for-Windows already ships it at C:\\Program Files\\Git\\mingw64\\bin\\pdftotext.exe. ' +
        'Otherwise: macOS `brew install poppler`, Ubuntu `apt install poppler-utils`, MSYS2 `pacman -S mingw-w64-x86_64-poppler`.'
      );
    }
    throw err;
  } finally {
    try { fs.unlinkSync(tmpPdf); } catch {}
  }
}

// ── URL Classification ───────────────────────────────────────

function classifyUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return { type: 'invalid', reason: 'HTTPS only' };
    const host = parsed.hostname.toLowerCase();
    // Reject private/link-local IPs
    if (/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|127\.|169\.254\.)/.test(host)) {
      return { type: 'invalid', reason: 'Private IP rejected' };
    }
    if (host === 'x.com' || host === 'twitter.com' || host === 'www.x.com') {
      return { type: 'x_tweet', url };
    }
    if (host === 'github.com' || host === 'www.github.com') {
      if (extractGitHubIssue(url)) return { type: 'github_issue', url };
      return { type: 'github_repo', url };
    }
    if (host === 'news.ycombinator.com' && parsed.pathname === '/item' &&
        /^\d+$/.test(parsed.searchParams.get('id') || '')) {
      return { type: 'hn_item', url };
    }
    if (isPdfUrl(url)) {
      return { type: 'pdf_document', url };
    }
    return { type: 'web_article', url };
  } catch {
    return { type: 'invalid', reason: 'Malformed URL' };
  }
}

function extractTweetId(url) {
  const match = url.match(/status\/(\d+)/);
  return match ? match[1] : null;
}

// Tweet IDs are snowflakes: the top bits are ms since the Twitter epoch.
// Returns null for the sequential IDs used before snowflakes (2010).
function tweetIdMs(tweetId) {
  const ms = (BigInt(tweetId) >> 22n) + 1288834974657n;
  if (ms < 1288834974658n + 86400000n) return null;
  return Number(ms);
}

// The true post date, for when the source (Grok) does not return one.
function tweetIdDate(tweetId) {
  const ms = tweetIdMs(tweetId);
  return ms === null ? '' : new Date(ms).toISOString().slice(0, 10);
}

// X API v2 returns post text with &, < and > HTML-escaped. `&amp;` goes last
// so an escaped literal such as `&amp;lt;` decodes to `&lt;`, not `<`.
function decodeXEntities(text) {
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

// Replace t.co short links in post text with the URLs they point to.
function expandTcoLinks(text, urls) {
  let out = text;
  for (const u of urls || []) {
    const target = u && (u.unwound_url || u.expanded_url);
    if (u && u.url && target) out = out.split(u.url).join(target);
  }
  return out;
}

function mediaFilename(tweetId, m) {
  return `${tweetId}_${m.index}.${m.url.includes('.png') ? 'png' : 'jpg'}`;
}

// Download post images into raw/images/ and return the ones that were saved.
// Prefers the original size: the default rendition is downscaled, which makes
// charts and tables hard to read.
async function downloadPostImages(tweetId, media) {
  const saved = [];
  for (const m of media) {
    const name = mediaFilename(tweetId, m);
    const imgPath = path.join(IMG_DIR, name);
    try {
      try {
        await downloadImage(`${m.url}?name=orig`, imgPath);
      } catch {
        await downloadImage(m.url, imgPath);
      }
      console.log(`    ↓ Image saved: images/${name}${m.type === 'photo' ? '' : ` (${m.type} thumbnail)`}`);
      saved.push(m);
    } catch (err) {
      console.log(`    ⚠ Image download failed: ${m.url} — ${err.message}`);
    }
  }
  return saved;
}

function extractHandle(url) {
  const match = url.match(/(?:x\.com|twitter\.com)\/([^\/\?]+)/);
  return match ? match[1] : 'unknown';
}

// ── ScrapeCreators API ───────────────────────────────────────

async function fetchViaScrapeCreators(url) {
  const apiKey = process.env.SCRAPECREATORS_API_KEY;
  if (!apiKey) {
    throw new Error(
      'SCRAPECREATORS_API_KEY not set.\n' +
      'Why: The .env file is missing this key.\n' +
      'Fix: Add SCRAPECREATORS_API_KEY=<your-key> to .env'
    );
  }

  const apiUrl = `https://api.scrapecreators.com/v1/twitter/tweet?url=${encodeURIComponent(url)}`;
  const res = await httpRequest(apiUrl, {
    headers: { 'x-api-key': apiKey }
  });

  const data = JSON.parse(res.body);
  if (!data.success) {
    throw new Error(`ScrapeCreators error: ${data.message || data.error || 'unknown'}`);
  }

  // Cache raw response
  const tweetId = extractTweetId(url);
  fs.writeFileSync(path.join(CACHE_DIR, `${tweetId}.json`), res.body);

  return data;
}

function extractTweetContent(data) {
  const longText = data?.note_tweet?.note_tweet_results?.result?.text;
  const shortText = data?.legacy?.full_text;
  const text = longText || shortText || '';

  const author = data?.core?.user_results?.result?.core?.name || 'Unknown';
  const handle = data?.core?.user_results?.result?.core?.screen_name || 'unknown';
  const createdAt = data?.legacy?.created_at || '';
  const date = createdAt ? new Date(createdAt).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);

  // Engagement
  const likes = data?.legacy?.favorite_count || 0;
  const retweets = data?.legacy?.retweet_count || 0;
  const views = data?.views?.count || '0';

  // Media
  const media = (data?.legacy?.extended_entities?.media || []).map((m, i) => ({
    url: m.media_url_https,
    type: m.type,
    index: i
  }));

  // Links from entities
  const entityUrls = data?.note_tweet?.note_tweet_results?.result?.entity_set?.urls
    || data?.legacy?.entities?.urls || [];
  const links = entityUrls.map(u => u.expanded_url).filter(Boolean);

  return { text, author, handle, date, likes, retweets, views, media, links };
}

// ── X API v2 (authoritative source for every X post) ─────────

// The fields requested for a post and for reply searches. A response saved
// by someone else (--from-json) must be requested with the same fields, or
// parts of the post will be missing.
const X_POST_FIELDS = {
  'tweet.fields': 'created_at,public_metrics,text,lang,article,note_tweet,attachments,entities,author_id,conversation_id',
  'expansions': 'author_id,attachments.media_keys',
  'user.fields': 'username,name',
  'media.fields': 'url,preview_image_url,type',
};
const X_SEARCH_FIELDS = {
  'tweet.fields': 'author_id,created_at,conversation_id,in_reply_to_user_id,referenced_tweets,public_metrics,note_tweet,entities',
  'expansions': 'author_id,in_reply_to_user_id',
  'user.fields': 'username,name',
};

async function fetchViaXApi(url) {
  const bearer = process.env.X_BEARER_TOKEN;
  if (!bearer) {
    throw new Error(
      'X_BEARER_TOKEN not set. (XAI_API_KEY is a Grok key and does not work here.)\n' +
      'Why: X posts are read from X API v2, which needs an X app bearer token.\n' +
      'Fix: Add X_BEARER_TOKEN=<your-bearer> to .env, or add KB_ENV_FILE=<path to a\n' +
      '     dedicated X credentials file> to .env.'
    );
  }
  const tweetId = extractTweetId(url);
  if (!tweetId) throw new Error(`Cannot extract tweet ID from ${url}`);

  const params = new URLSearchParams(X_POST_FIELDS);
  const apiUrl = `https://api.x.com/2/tweets/${tweetId}?${params}`;
  const res = await httpRequest(apiUrl, {
    headers: { 'Authorization': `Bearer ${bearer}` }
  });
  return parseXApiPost(JSON.parse(res.body), url, tweetId);
}

// Turn the body of GET /2/tweets/:id into the post fields the markdown needs.
// Shared by live fetches and saved responses (--from-json).
function parseXApiPost(data, url, tweetId) {
  if (!data || !data.data) {
    throw new Error(`X API returned no data: ${JSON.stringify(data).slice(0, 300)}`);
  }
  const tweet = data.data;
  // article.plain_text (X Article long-form) > note_tweet.text (long post, no
  // truncation) > text (regular post; truncated only when note_tweet exists).
  const article = tweet.article;
  let plainText, sourceMethod;
  if (article && article.plain_text) {
    plainText = article.plain_text;
    sourceMethod = 'x_api_v2_article_plain_text';
  } else if (article) {
    // The tweet text of an Article post is only a link to it. Saving that
    // would look like a successful ingest of an empty source.
    throw new Error(`Tweet ${tweetId} is an X Article but the API returned no plain_text`);
  } else if (tweet.note_tweet && tweet.note_tweet.text) {
    plainText = decodeXEntities(tweet.note_tweet.text);
    sourceMethod = 'x_api_v2_note_tweet_text';
  } else if (tweet.text) {
    plainText = decodeXEntities(tweet.text);
    sourceMethod = 'x_api_v2_text';
  } else {
    throw new Error(`Tweet ${tweetId} has no article.plain_text, note_tweet.text or text`);
  }

  const user = (data.includes?.users || []).find(u => u.id === tweet.author_id) || {};
  const mediaByKey = new Map((data.includes?.media || []).map(m => [m.media_key, m]));
  const media = (tweet.attachments?.media_keys || [])
    .map((key, index) => {
      const m = mediaByKey.get(key);
      const mediaUrl = m && (m.url || m.preview_image_url);
      return mediaUrl ? { url: mediaUrl, type: m.type, index } : null;
    })
    .filter(Boolean);
  // Drop the post's links to its own media; keep everything it points out to.
  const links = [...(tweet.note_tweet?.entities?.urls || []), ...(tweet.entities?.urls || [])]
    .filter(u => !u.media_key)
    .map(u => u.unwound_url || u.expanded_url)
    .filter(Boolean);
  const m = tweet.public_metrics || {};
  return {
    title: (article && article.title) || '',
    text: plainText,
    sourceMethod,
    author: user.name || '',
    handle: user.username || extractHandle(url),
    date: tweet.created_at ? tweet.created_at.slice(0, 10) : tweetIdDate(tweetId),
    createdAt: tweet.created_at || '',
    authorId: tweet.author_id || '',
    conversationId: tweet.conversation_id || tweetId,
    metrics: m,
    likes: m.like_count || 0,
    retweets: m.retweet_count || 0,
    views: m.impression_count || 0,
    media,
    links: [...new Set(links)],
    isXArticle: Boolean(article),
  };
}

// ── X API v2 replies (conversation search) ───────────────────

// Replies kept per group. X bills each post a search returns. The cap applies
// to the author's replies and to everyone else's separately, so a busy thread
// cannot crowd out the author's own follow-ups. Search returns the newest
// posts first, so when the cap cuts a group off, its oldest replies are the
// ones missing. The cap counts posts, not pages: full-archive search can
// return a page with fewer posts than asked for and still give a next_token.
const X_REPLY_CAP = 100;
// Stops paging through near-empty full-archive pages forever.
const X_REPLY_MAX_PAGES = 10;
// Recent search covers the last 7 days; older posts need full-archive search,
// which allows 1 request per second.
const X_RECENT_SEARCH_MAX_AGE_MS = 6.5 * 24 * 3600 * 1000;
let lastFullArchiveCallMs = 0;

// Returns the raw response bodies, one per page.
async function xSearchPages(endpoint, query, bearer, startTime) {
  const pages = [];
  let nextToken = null, count = 0;
  do {
    // Ask only for what the cap leaves; search takes 10 to 100 per page, so a
    // group can end up to 9 posts over the cap.
    const want = Math.max(10, Math.min(100, X_REPLY_CAP - count));
    const params = new URLSearchParams({ query, max_results: String(want), ...X_SEARCH_FIELDS });
    if (nextToken) params.set('next_token', nextToken);
    // Full-archive search looks back only 30 days unless given a start time.
    if (startTime) params.set('start_time', startTime);
    if (endpoint === 'all') {
      const wait = lastFullArchiveCallMs + 1100 - Date.now();
      if (wait > 0) await new Promise(r => setTimeout(r, wait));
      lastFullArchiveCallMs = Date.now();
    }
    const res = await httpRequest(`https://api.x.com/2/tweets/search/${endpoint}?${params}`, {
      headers: { 'Authorization': `Bearer ${bearer}` }
    });
    const data = JSON.parse(res.body);
    pages.push(data);
    count += Array.isArray(data.data) ? data.data.length : 0;
    nextToken = data.meta?.next_token || null;
  } while (nextToken && count < X_REPLY_CAP && pages.length < X_REPLY_MAX_PAGES);
  return { pages, truncated: Boolean(nextToken), capped: Boolean(nextToken) && count >= X_REPLY_CAP };
}

// From raw search pages, the replies below a post: everything in its
// conversation that descends from it, oldest first. Shared by live fetches
// and saved responses (--from-json).
function replyItemsFromPages(post, tweetId, pages) {
  const conv = post.conversationId || tweetId;
  const users = new Map();
  const byId = new Map();
  for (const page of pages) {
    for (const t of page.data || []) byId.set(t.id, t);
    for (const u of page.includes?.users || []) users.set(u.id, u);
  }
  const parentOf = t => (t.referenced_tweets || []).find(r => r.type === 'replied_to')?.id || null;
  // A post that is itself a reply shares its conversation with its ancestors
  // and siblings: keep only what descends from it.
  const descends = t => {
    if (conv === tweetId) return true;
    const seen = new Set();
    for (let p = parentOf(t); p && !seen.has(p); p = parentOf(byId.get(p) || {})) {
      if (p === tweetId) return true;
      seen.add(p);
    }
    return false;
  };
  return [...byId.values()]
    .filter(t => t.id !== tweetId && (!t.conversation_id || t.conversation_id === conv) && descends(t))
    .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
    .map(t => {
      const user = users.get(t.author_id) || {};
      const parentId = parentOf(t);
      const parentAuthorId = t.in_reply_to_user_id || byId.get(parentId)?.author_id;
      const raw = t.note_tweet?.text || t.text || '';
      const urls = [...(t.note_tweet?.entities?.urls || []), ...(t.entities?.urls || [])];
      return {
        id: t.id,
        handle: user.username || 'unknown',
        name: user.name || '',
        createdAt: t.created_at || '',
        likes: t.public_metrics?.like_count || 0,
        parentId,
        parentHandle: users.get(parentAuthorId)?.username || '',
        byAuthor: t.author_id === post.authorId,
        text: expandTcoLinks(decodeXEntities(raw), urls),
      };
    });
}

// Fetch the replies below a post, with the author's own replies searched
// separately so a busy thread cannot crowd them out.
async function fetchXReplies(post, tweetId) {
  const bearer = process.env.X_BEARER_TOKEN;
  if (!bearer) throw new Error('X_BEARER_TOKEN not set');
  const postMs = Date.parse(post.createdAt || tweetIdDate(tweetId));
  const endpoint = Date.now() - postMs < X_RECENT_SEARCH_MAX_AGE_MS ? 'recent' : 'all';
  const conv = post.conversationId || tweetId;
  // No reply is older than the post it answers.
  const startTime = endpoint === 'all' && Number.isFinite(postMs)
    ? new Date(postMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
    : undefined;
  const own = await xSearchPages(endpoint, `conversation_id:${conv} from:${post.handle}`, bearer, startTime);
  const others = await xSearchPages(endpoint, `conversation_id:${conv} -from:${post.handle}`, bearer, startTime);
  return {
    endpoint,
    items: replyItemsFromPages(post, tweetId, [...own.pages, ...others.pages]),
    truncated: own.truncated || others.truncated,
    capped: own.capped || others.capped,
    replyCount: post.metrics?.reply_count,
    rootId: tweetId,
    fetchedOn: new Date().toISOString().slice(0, 10),
  };
}

// Write an X API post to raw/ (with its images and replies) and record it in
// the manifest.
async function saveXApiPost(url, post, tweetId, manifest, opts = {}) {
  post.media = await downloadPostImages(tweetId, post.media);
  // A saved response brings its own replies, if any: never call the API for it.
  if (opts.replies !== false && !post.savedBy) {
    try {
      post.replies = await fetchXReplies(post, tweetId);
      console.log(`    ↳ ${post.replies.items.length} replies (X API ${post.replies.endpoint} search)` +
        (post.replies.capped ? ' — stopped at the cap, so the oldest are missing'
          : post.replies.truncated ? ' — search still had more pages, so some may be missing' : ''));
    } catch (err) {
      // Replies are optional: the post itself is still saved.
      post.repliesError = err.message.split('\n')[0].slice(0, 200);
      console.log(`    ⚠ Replies not fetched: ${post.repliesError}`);
    }
  }
  const filename = `${post.handle}-${tweetId}.md`;
  const md = post.isXArticle
    ? articleToMarkdown(url, post.text, post.handle, post) + '\n' + mediaAndLinksMarkdown(tweetId, post)
    : tweetToMarkdown(url, post, tweetId);
  fs.writeFileSync(path.join(RAW_DIR, filename), md + repliesMarkdown(post));
  manifest[url] = {
    status: 'fetched',
    file: `raw/${filename}`,
    type: post.isXArticle ? 'x_article' : 'tweet',
    source_method: post.sourceMethod,
    links_found: post.links,
    fetched_at: new Date().toISOString(),
  };
  if (post.replies) manifest[url].replies_fetched = post.replies.items.length;
  if (post.repliesError) manifest[url].replies_error = post.repliesError;
  if (post.savedBy) {
    manifest[url].saved_by = post.savedBy;
    manifest[url].saved_at = post.savedAt;
    manifest[url].saved_response = post.savedResponse;
  }
  const label = post.isXArticle ? 'X Article' : 'tweet';
  const verb = opts.refetch ? 'Re-fetched' : 'Saved';
  const via = post.savedBy ? `${post.sourceMethod}, saved by ${post.savedBy}` : post.sourceMethod;
  console.log(`  ✓ ${verb} ${label} → raw/${filename} (${post.text.length} chars, ${post.media.length} images, ${via})`);
  appendLog(`${opts.refetch ? 'Re-fetched' : 'Ingested'} ${label} via ${via}: ${url} → raw/${filename}` +
    (post.replies ? ` (${post.replies.items.length} replies)` : ''));
}

// ── Saved X API responses (--from-json) ──────────────────────
//
// Builds a raw/ file from X API v2 responses that a contributor with their
// own X access fetched and saved, so this KB's token is not needed. The same
// parsing code runs as for a live fetch, the file records who saved the
// responses, and a copy of them goes to raw/json/ so the file can be rebuilt
// and compared. One JSON file per post:
//
//   {
//     "url":      "https://x.com/<handle>/status/<id>",
//     "saved_by": "<who fetched it, e.g. grok-scout>",
//     "saved_at": "<ISO time of the fetch>",
//     "post":     <body of GET /2/tweets/<id>, unmodified>,
//     "replies":  [<body of each GET /2/tweets/search/* page>, ...]   (optional)
//   }
//
// Request the post with X_POST_FIELDS and the replies with X_SEARCH_FIELDS
// (query "conversation_id:<id>"). Bodies must be saved exactly as X returned
// them: a rewritten or reconstructed body is not a source.

// Created times that disagree with the snowflake time in the ID mean the body
// was not saved as X returned it. X gives created_at to the second.
const SNOWFLAKE_TOLERANCE_MS = 1500;

function createdAtMismatch(t) {
  if (!t || typeof t.id !== 'string' || !/^\d+$/.test(t.id) || !t.created_at) return false;
  const idMs = tweetIdMs(t.id);
  const createdMs = Date.parse(t.created_at);
  if (idMs === null) return false;
  return !Number.isFinite(createdMs) || Math.abs(idMs - createdMs) > SNOWFLAKE_TOLERANCE_MS;
}

// Returns a list of problems; empty means the file can be used.
function validateSavedResponse(bundle) {
  const problems = [];
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) return ['not a JSON object'];
  const url = typeof bundle.url === 'string' ? bundle.url : '';
  const tweetId = extractTweetId(url);
  if (!url || classifyUrl(url).type !== 'x_tweet' || !tweetId) {
    problems.push('"url" must be an https://x.com/<handle>/status/<id> link');
  }
  // saved_by goes into YAML frontmatter, so keep it to plain characters.
  if (typeof bundle.saved_by !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/.test(bundle.saved_by)) {
    problems.push('"saved_by" must name who fetched it (letters, digits, space, . _ -; up to 60 characters)');
  }
  const savedMs = Date.parse(bundle.saved_at);
  if (typeof bundle.saved_at !== 'string' || !Number.isFinite(savedMs)) {
    problems.push('"saved_at" must be an ISO date-time');
  } else if (savedMs > Date.now() + 86400000) {
    problems.push('"saved_at" is in the future');
  }
  const t = bundle.post && bundle.post.data;
  if (!t || typeof t !== 'object') {
    problems.push('"post" must be the GET /2/tweets/<id> body, with a "data" object');
  } else {
    if (tweetId && t.id !== tweetId) problems.push(`"post.data.id" is ${JSON.stringify(t.id)}, but the URL is for ${tweetId}`);
    const missing = ['created_at', 'author_id', 'conversation_id'].filter(f => !t[f]);
    if (missing.length) problems.push(`"post.data" lacks ${missing.join(', ')}: request it with X_POST_FIELDS from ingest.js`);
    const author = (bundle.post.includes?.users || []).find(u => u && u.id === t.author_id);
    if (t.author_id && !author) {
      problems.push('"post.includes.users" lacks the author: request expansions=author_id');
    }
    // The username becomes the file name, and the name and article title go
    // into the frontmatter.
    if (author && (typeof author.username !== 'string' || !/^[A-Za-z0-9_]{1,50}$/.test(author.username))) {
      problems.push('the author\'s username is not an X username');
    }
    if ([author && author.name, t.article && t.article.title].some(s => typeof s === 'string' && /[\r\n]/.test(s))) {
      problems.push('the author\'s name or the article title contains a line break');
    }
    // Media is downloaded, so only from X's media host.
    const offHost = (bundle.post.includes?.media || [])
      .flatMap(m => [m && m.url, m && m.preview_image_url])
      .filter(u => u && !String(u).startsWith('https://pbs.twimg.com/'));
    if (offHost.length) problems.push(`media URLs must be on https://pbs.twimg.com/ (got ${String(offHost[0]).slice(0, 80)})`);
    if (createdAtMismatch(t)) problems.push('"post.data.created_at" disagrees with the time in the post ID');
    if (Number.isFinite(savedMs) && t.created_at && Date.parse(t.created_at) > savedMs) {
      problems.push('"saved_at" is earlier than the post');
    }
  }
  if (bundle.replies !== undefined) {
    if (!Array.isArray(bundle.replies) || bundle.replies.some(p => !p || typeof p !== 'object' || (p.data !== undefined && !Array.isArray(p.data)))) {
      problems.push('"replies" must be a list of GET /2/tweets/search/* bodies');
    } else {
      const bad = bundle.replies.flatMap(p => p.data || []).filter(createdAtMismatch).map(r => r.id);
      if (bad.length) problems.push(`created_at disagrees with the post ID for ${bad.length} replies (${bad.slice(0, 5).join(', ')})`);
    }
  }
  return problems;
}

// The manifest key already used for this post, if any: the same post is often
// listed under URLs that differ only in their query string.
function manifestKeyForTweet(manifest, url, tweetId) {
  if (manifest[url]?.status === 'fetched') return url;
  return Object.keys(manifest).find(k => manifest[k].status === 'fetched' &&
    classifyUrl(k).type === 'x_tweet' && extractTweetId(k) === tweetId) || url;
}

// The manifest key to use for a URL. An X post already fetched under another
// URL keeps that entry, so it is skipped (or, with --refetch, updated in
// place) instead of being fetched again under a second key.
function manifestKeyForUrl(manifest, url) {
  if (classifyUrl(url).type !== 'x_tweet') return url;
  const tweetId = extractTweetId(url);
  return tweetId ? manifestKeyForTweet(manifest, url, tweetId) : url;
}

// Returns 'fetched', 'skipped' or 'dry-run'; throws if the file is unusable.
async function ingestFromJson(file, manifest, opts = {}) {
  let text, bundle;
  try {
    text = fs.readFileSync(file, 'utf8');
    bundle = JSON.parse(text);
  } catch (err) {
    throw new Error(`not readable JSON: ${err.message}`);
  }
  const problems = validateSavedResponse(bundle);
  if (problems.length) throw new Error(problems.join('; '));

  const tweetId = extractTweetId(bundle.url);
  const key = manifestKeyForTweet(manifest, bundle.url, tweetId);
  if (manifest[key] && manifest[key].status === 'fetched' && !opts.refetch) {
    console.log(`  SKIP: Already fetched → ${manifest[key].file} (pass --refetch to replace it)`);
    return 'skipped';
  }

  const post = parseXApiPost(bundle.post, key, tweetId);
  post.savedBy = bundle.saved_by;
  post.savedAt = new Date(Date.parse(bundle.saved_at)).toISOString(); // normalized for the frontmatter
  post.fetchedOn = post.savedAt.slice(0, 10);
  if (opts.replies !== false && Array.isArray(bundle.replies)) {
    post.replies = {
      savedBy: bundle.saved_by,
      items: replyItemsFromPages(post, tweetId, bundle.replies),
      truncated: false,
      replyCount: post.metrics?.reply_count,
      rootId: tweetId,
      fetchedOn: post.fetchedOn,
    };
  }
  const name = `${post.handle}-${tweetId}.json`;
  post.savedResponse = `raw/json/${name}`;

  if (opts.dryRun) {
    console.log(`  DRY-RUN: valid. Would write raw/${post.handle}-${tweetId}.md ` +
      `(${post.isXArticle ? 'X Article' : 'tweet'}, ${post.text.length} chars, ${post.sourceMethod}, ` +
      `${post.media.length} images, ${post.replies ? `${post.replies.items.length} replies` : 'no replies'}, saved by ${post.savedBy})`);
    return 'dry-run';
  }
  // Keep the responses exactly as given, next to the file built from them.
  fs.mkdirSync(path.join(RAW_DIR, 'json'), { recursive: true });
  fs.writeFileSync(path.join(RAW_DIR, 'json', name), text);
  await saveXApiPost(key, post, tweetId, manifest, { ...opts, refetch: Boolean(manifest[key]) });
  return 'fetched';
}

// The .json files named on the command line; a folder means every .json in it.
function expandJsonInputs(inputs) {
  const files = [];
  for (const input of inputs) {
    if (fs.existsSync(input) && fs.statSync(input).isDirectory()) {
      files.push(...fs.readdirSync(input).filter(f => f.endsWith('.json')).sort().map(f => path.join(input, f)));
    } else {
      files.push(input);
    }
  }
  return files;
}

// ── xAI Grok API (for X Articles — last resort only) ────────

async function fetchViaXaiGrok(url) {
  const apiKey = process.env.XAI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'XAI_API_KEY not set.\n' +
      'Why: The .env file is missing this key. Needed for X Article fallback.\n' +
      'Fix: Add XAI_API_KEY=<your-key> to .env'
    );
  }

  const body = JSON.stringify({
    model: 'grok-4',
    tools: [{ type: 'x_search' }],
    input: `Reproduce the FULL content of the X post/article at ${url}. ` +
           `Include all text, sections, and details. Return the complete content.`
  });

  const res = await httpRequest('https://api.x.ai/v1/responses', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body
  });

  const data = JSON.parse(res.body);
  const output = data.output || [];
  const text = output
    .filter(o => o.type === 'message')
    .map(o => (o.content || []).filter(c => c.type === 'output_text').map(c => c.text).join(''))
    .join('\n');

  return text || '';
}

// ── GitHub README Fetcher ────────────────────────────────────

function extractGitHubInfo(url) {
  // https://github.com/owner/repo or https://github.com/owner/repo/...
  const match = url.match(/github\.com\/([^\/]+)\/([^\/\?#]+)/);
  if (!match) return null;
  return { owner: match[1], repo: match[2].replace(/\.git$/, '') };
}

async function fetchGitHubReadme(owner, repo) {
  // Try main, then master branch
  for (const branch of ['main', 'master']) {
    try {
      const readmeUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/README.md`;
      const res = await httpRequest(readmeUrl);
      return { content: res.body, branch };
    } catch {
      // Try next branch
    }
  }
  throw new Error(`No README.md found on main or master branch for ${owner}/${repo}`);
}

// ── GitHub Issues and Pull Requests ──────────────────────────

// github.com/<owner>/<repo>/issues/<n> or /pull/<n> (any trailing path, such
// as /files or #issuecomment-..., still names the same issue or PR).
function extractGitHubIssue(url) {
  const m = new URL(url).pathname.match(/^\/([^\/]+)\/([^\/]+)\/(issues|pull)\/(\d+)(?:\/|$)/);
  if (!m) return null;
  return { owner: m[1], repo: m[2], kind: m[3] === 'pull' ? 'pr' : 'issue', number: m[4] };
}

// GitHub's API refuses requests without a User-Agent. A token is optional:
// without one the API allows 60 requests an hour, enough for a few issues.
function githubApiHeaders() {
  const headers = {
    'User-Agent': 'kb-ingest',
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

const GITHUB_COMMENT_PAGES = 10; // 100 comments per page

// The issues endpoint serves pull requests too (the conversation, not the
// inline code-review comments, which live under /pulls/<n>/comments).
async function fetchGitHubIssue({ owner, repo, number }) {
  const base = `https://api.github.com/repos/${owner}/${repo}/issues/${number}`;
  const issue = JSON.parse((await httpRequest(base, { headers: githubApiHeaders() })).body);
  const comments = [];
  let truncated = false;
  if (issue.comments > 0) {
    for (let page = 1; page <= GITHUB_COMMENT_PAGES; page++) {
      const res = await httpRequest(`${base}/comments?per_page=100&page=${page}`, { headers: githubApiHeaders() });
      const batch = JSON.parse(res.body);
      comments.push(...batch);
      if (batch.length < 100) break;
      if (page === GITHUB_COMMENT_PAGES) truncated = true;
    }
  }
  return { issue, comments, truncated };
}

function githubIssueFilename({ owner, repo, kind, number }) {
  return `${slugify(`github.com ${owner} ${repo}`)}-${kind}-${number}.md`;
}

function githubIssueToMarkdown(url, ref, { issue, comments, truncated }) {
  const isPr = Boolean(issue.pull_request) || ref.kind === 'pr';
  const label = isPr ? 'Pull request' : 'Issue';
  const title = issue.title || `${ref.owner}/${ref.repo}#${ref.number}`;
  const author = issue.user ? issue.user.login : 'ghost';
  const opened = (issue.created_at || '').slice(0, 10);
  const state = isPr && issue.pull_request && issue.pull_request.merged_at ? 'merged' : issue.state;
  const today = new Date().toISOString().slice(0, 10);

  let md = `---\ntitle: "${title.replace(/"/g, '\\"')}"\n`;
  md += `source: ${url}\n`;
  md += `author: ${author}\n`;
  md += `date: ${opened || today}\n`;
  md += `fetched: ${today}\n`;
  md += `type: ${isPr ? 'github-pr' : 'github-issue'}\n`;
  md += `status: raw\n`;
  md += `source_method: github_api\n`;
  md += `issue_state: ${state}\n`;
  md += `comments_fetched: ${comments.length}\n`;
  md += `---\n\n`;
  md += `# ${title}\n\n`;
  md += `${label} ${ref.owner}/${ref.repo}#${ref.number}, opened by @${author} on ${opened} (state: ${state}).`;
  const labels = (issue.labels || []).map(l => (typeof l === 'string' ? l : l.name)).filter(Boolean);
  if (labels.length) md += ` Labels: ${labels.join(', ')}.`;
  md += `\n\n## ${label} body\n\n${issue.body || '_No description._'}\n`;
  if (comments.length) {
    md += `\n## Comments\n\nComments are their authors' own claims and have not been verified.\n`;
    for (const c of comments) {
      const who = c.user ? c.user.login : 'ghost';
      md += `\n### @${who} (${(c.created_at || '').slice(0, 10)}) · ${c.html_url}\n\n${c.body || ''}\n`;
    }
    if (truncated) md += `\nStopped after ${GITHUB_COMMENT_PAGES * 100} comments; later comments are missing.\n`;
  }
  if (isPr) md += `\nInline code-review comments are not included.\n`;
  return md;
}

// ── Hacker News ──────────────────────────────────────────────

const HN_MAX_QUOTE_DEPTH = 6; // deeper replies stay at the deepest quote level

async function fetchHnItem(id) {
  const res = await httpRequest(`https://hn.algolia.com/api/v1/items/${id}`);
  return JSON.parse(res.body);
}

// HN comment HTML to plain markdown: paragraphs, links as bare URLs, code
// blocks, italics.
function hnText(html) {
  return decodeHtmlEntities((html || '')
    .replace(/<p>/g, '\n\n')
    .replace(/<a [^>]*href="([^"]+)"[^>]*>[\s\S]*?<\/a>/g, '$1')
    .replace(/<pre><code>([\s\S]*?)<\/code><\/pre>/g, (_, code) => `\n\`\`\`\n${code}\n\`\`\`\n`)
    .replace(/<i>([\s\S]*?)<\/i>/g, '_$1_')
    .replace(/<[^>]+>/g, ''))
    .trim();
}

// Renders the comment tree depth-first, nesting shown as quote depth, each
// comment with its permalink. Deleted comments (no author) are skipped but
// their replies are kept.
function hnCommentLines(node, depth, lines) {
  if (!node.author) {
    (node.children || []).forEach(child => hnCommentLines(child, depth, lines));
    return;
  }
  const q = '> '.repeat(Math.min(depth, HN_MAX_QUOTE_DEPTH));
  lines.push(`${q}**${node.author}** (${(node.created_at || '').slice(0, 10)}, https://news.ycombinator.com/item?id=${node.id}):`);
  hnText(node.text).split('\n').forEach(line => lines.push(q + line));
  lines.push('');
  (node.children || []).forEach(child => hnCommentLines(child, depth + 1, lines));
}

function countHnComments(node) {
  return (node.children || []).reduce((n, child) => n + (child.author ? 1 : 0) + countHnComments(child), 0);
}

function hnToMarkdown(url, item) {
  const today = new Date().toISOString().slice(0, 10);
  const posted = (item.created_at || '').slice(0, 10);
  const isComment = item.type === 'comment';
  const title = item.title || (isComment ? `Hacker News comment by ${item.author}` : `Hacker News item ${item.id}`);
  const count = countHnComments(item);

  let md = `---\ntitle: "${decodeHtmlEntities(title).replace(/"/g, '\\"')}"\n`;
  md += `source: ${url}\n`;
  md += `author: ${item.author || 'unknown'}\n`;
  md += `date: ${posted || today}\n`;
  md += `fetched: ${today}\n`;
  md += `type: forum-thread\n`;
  md += `status: raw\n`;
  md += `source_method: hn_algolia_api\n`;
  if (typeof item.points === 'number') md += `points: ${item.points}\n`;
  if (item.url) md += `linked_url: ${item.url}\n`;
  md += `comments_fetched: ${count}\n`;
  md += `---\n\n`;
  md += `# ${decodeHtmlEntities(title)}\n\n`;
  md += isComment
    ? `Hacker News comment by ${item.author} on ${posted}, in the thread https://news.ycombinator.com/item?id=${item.story_id}.`
    : `Hacker News ${item.type || 'item'} posted by ${item.author} on ${posted}` +
      `${typeof item.points === 'number' ? ` (${item.points} points)` : ''}.`;
  if (item.url) md += ` Linked URL: ${item.url}`;
  md += `\n`;
  if (item.text) md += `\n## ${isComment ? 'Comment' : 'Post text'}\n\n${hnText(item.text)}\n`;
  if (count) {
    const lines = [];
    (item.children || []).forEach(child => hnCommentLines(child, 0, lines));
    md += `\n## Comments\n\n${count} comments. Comments are their authors' own claims and have not been verified. ` +
          `Nesting is shown as quote depth.\n\n${lines.join('\n')}\n`;
  }
  return { md, count };
}

function githubToMarkdown(url, owner, repo, readmeContent) {
  let md = `---\ntitle: "${owner}/${repo} — GitHub Repository"\n`;
  md += `source: ${url}\n`;
  md += `author: ${owner}\n`;
  md += `date: ${new Date().toISOString().slice(0, 10)}\n`;
  md += `fetched: ${new Date().toISOString().slice(0, 10)}\n`;
  md += `type: github\n`;
  md += `status: raw\n`;
  md += `---\n\n`;
  md += `# ${owner}/${repo}\n\n`;
  md += `**Repository:** ${url}\n\n`;
  md += `---\n\n`;
  md += readmeContent;
  return md;
}

// ── Markdown Generation ──────────────────────────────────────

function mediaAndLinksMarkdown(tweetId, { media, links }) {
  let md = '';
  if (media.length > 0) {
    md += `\n## Media\n`;
    media.forEach(m => {
      const alt = m.type && m.type !== 'photo' ? `${m.type} thumbnail` : 'image';
      md += `- ![${alt}](images/${mediaFilename(tweetId, m)})\n`;
    });
  }
  if (links.length > 0) {
    md += `\n## Links\n`;
    links.forEach(l => { md += `- ${l}\n`; });
  }
  return md;
}

// The replies section of an X post. Other accounts' replies are their claims,
// so the header says so; a reader compiling the source should attribute them.
function repliesMarkdown(post) {
  if (post.repliesError) {
    return `\n## Replies\n\nNot fetched: ${post.repliesError}\n`;
  }
  const r = post.replies;
  if (!r) return '';
  const search = r.endpoint === 'all' ? 'full-archive' : 'recent';
  const direct = r.items.filter(t => t.parentId === r.rootId).length;
  let md = `\n## Replies\n\n`;
  md += r.savedBy
    ? `${r.items.length} replies (${direct} direct) from X API search results saved by ${r.savedBy} on ${r.fetchedOn}`
    : `${r.items.length} replies (${direct} direct) fetched ${r.fetchedOn} through X API ${search} search`;
  if (typeof r.replyCount === 'number') md += `; X's reply count for the post was ${r.replyCount}`;
  md += r.capped
    ? `. Stopped at the ${X_REPLY_CAP}-post cap per group, so the oldest replies are missing.`
    : r.truncated
      ? `. Search still had more pages after ${X_REPLY_MAX_PAGES} requests per group, so some replies may be missing.`
      : '.';
  md += ` Search can miss replies, for example from protected accounts.` +
        ` Replies by other accounts are their own claims and have not been verified.\n`;
  const group = (title, items) => {
    if (items.length === 0) return '';
    let out = `\n### ${title}\n\n`;
    for (const t of items) {
      const when = t.createdAt ? `${t.createdAt.slice(0, 16).replace('T', ' ')} UTC` : '';
      const to = t.parentHandle ? `reply to @${t.parentHandle}` : 'reply';
      const meta = [when, `${t.likes} ${t.likes === 1 ? 'like' : 'likes'}`, to].filter(Boolean).join(' · ');
      out += `- **@${t.handle}**${t.name ? ` (${t.name})` : ''} · ${meta} · <https://x.com/${t.handle}/status/${t.id}>\n`;
      out += t.text.split(/\r?\n/).map(line => `  > ${line}`).join('\n') + '\n';
    }
    return out;
  };
  md += group(`By the author (@${post.handle})`, r.items.filter(t => t.byAuthor));
  md += group('By others', r.items.filter(t => !t.byAuthor));
  if (r.items.length === 0) md += `\nNo replies found.\n`;
  return md;
}

// Frontmatter lines for a file built from a saved response (--from-json).
function savedFrontmatter(post) {
  if (!post.savedBy) return '';
  return `saved_by: ${post.savedBy}\nsaved_at: ${post.savedAt}\nsaved_response: ${post.savedResponse}\n`;
}

function tweetToMarkdown(url, content, tweetId) {
  const { text, author, handle, date, likes, retweets, views, media, links } = content;

  let md = `---\ntitle: "${author} — ${slugify(text.slice(0, 50))}"\n`;
  md += `source: ${url}\n`;
  md += `author: ${author}\n`;
  md += `handle: ${handle}\n`;
  md += `date: ${date}\n`;
  md += `fetched: ${content.fetchedOn || new Date().toISOString().slice(0, 10)}\n`;
  md += `type: tweet\n`;
  md += `status: raw\n`;
  if (content.sourceMethod) md += `source_method: ${content.sourceMethod}\n`;
  md += savedFrontmatter(content);
  if (content.replies) md += `replies_fetched: ${content.replies.items.length}\n`;
  md += `---\n\n`;
  md += `# ${author} (@${handle})\n\n`;
  md += `${text}\n`;
  md += mediaAndLinksMarkdown(tweetId, { media, links });

  md += `\n## Engagement\n`;
  md += `- ${likes.toLocaleString()} likes | ${retweets.toLocaleString()} retweets | ${Number(views).toLocaleString()} views\n`;

  return md;
}

function articleToMarkdown(url, text, handle, meta = {}) {
  // An X Article has a title and structured long-form content; a note_tweet
  // is a long regular tweet with authoritative text but no article framing.
  // Frontmatter type follows the KB convention: `article` for X Articles,
  // `tweet` for note_tweets, so compile.js routes them the same way as other
  // tweets (read as tweet evidence, not article prose).
  const isXArticle = meta.isXArticle !== false;
  const titleStr = meta.title
    ? `"${meta.title.replace(/"/g, '\\"')}"`
    : isXArticle
      ? `"X Article by ${handle}"`
      : `"Long tweet by @${handle}"`;
  const date = meta.date || new Date().toISOString().slice(0, 10);

  let md = `---\ntitle: ${titleStr}\n`;
  md += `source: ${url}\n`;
  if (meta.author) md += `author: ${meta.author}\n`;
  md += `handle: ${handle}\n`;
  md += `date: ${date}\n`;
  md += `fetched: ${meta.fetchedOn || new Date().toISOString().slice(0, 10)}\n`;
  md += `type: ${isXArticle ? 'article' : 'tweet'}\n`;
  md += `status: raw\n`;
  if (meta.sourceMethod) md += `source_method: ${meta.sourceMethod}\n`;
  md += savedFrontmatter(meta);
  if (meta.sourceMethod === 'xai_grok_fallback') md += `verified: false\n`;
  if (meta.replies) md += `replies_fetched: ${meta.replies.items.length}\n`;
  md += `---\n\n`;

  if (meta.title) md += `# ${meta.title}\n\n`;
  if (meta.author) md += `**By ${meta.author} (@${handle}) — posted ${date}**\n`;
  if (meta.metrics && typeof meta.metrics.like_count === 'number') {
    const m = meta.metrics;
    md += `**Public metrics:** ${(m.like_count || 0).toLocaleString()} likes · ` +
          `${(m.retweet_count || 0).toLocaleString()} reposts · ` +
          `${(m.reply_count || 0).toLocaleString()} replies · ` +
          `${(m.quote_count || 0).toLocaleString()} quotes · ` +
          `${(m.bookmark_count || 0).toLocaleString()} bookmarks · ` +
          `${(m.impression_count || 0).toLocaleString()} impressions\n`;
  }
  if (meta.title || meta.author) md += '\n';
  md += text;
  return md;
}

// ── Main Ingest Logic ────────────────────────────────────────

// opts: { dryRun, refetch, replies }. With refetch, an already-fetched URL is
// fetched again; main() keeps the old manifest entry if that fails.
async function ingestUrl(url, manifest, opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  // Already fetched?
  if (manifest[url] && manifest[url].status === 'fetched' && !opts.refetch) {
    console.log(`  SKIP: Already fetched → ${manifest[url].file}`);
    return;
  }
  // Pending manual entries stay skipped unless --refetch is passed
  if (manifest[url] && manifest[url].status === 'pending_manual' && !opts.refetch) {
    console.log(`  SKIP: Pending manual fetch`);
    return;
  }

  const classified = classifyUrl(url);
  if (classified.type === 'invalid') {
    console.error(`  ERROR: ${classified.reason} — ${url}`);
    manifest[url] = { status: 'failed', error: classified.reason, fetched_at: new Date().toISOString() };
    return;
  }

  if (dryRun) {
    console.log(`  DRY-RUN: Would fetch ${classified.type} from ${url}`);
    return;
  }

  const tweetId = extractTweetId(url);
  const handle = extractHandle(url);

  if (classified.type === 'x_tweet') {
    // X API first: it is the source of record, returns every post kind in
    // full, and includes media. The rest of the chain runs only if it fails.
    let post = null;
    let xApiErr = null;
    try {
      console.log(`  Fetching via X API v2...`);
      post = await fetchViaXApi(url);
    } catch (err) {
      xApiErr = err;
      console.log(`  X API failed: ${err.message}`);
    }
    if (post) {
      await saveXApiPost(url, post, tweetId, manifest, opts);
      return;
    }
    if (opts.refetch) {
      // A re-fetch exists to replace a source with the authoritative text.
      // Falling back to ScrapeCreators or Grok could overwrite it with worse.
      console.error(`  ✗ Re-fetch needs the X API, which failed.`);
      return;
    }

    try {
      console.log(`  Fetching via ScrapeCreators...`);
      const data = await fetchViaScrapeCreators(url);
      const content = extractTweetContent(data);

      const isUrlOnly = /^\s*https?:\/\/\S+\s*$/.test(content.text);
      if (!content.text || content.text.length < 100 || isUrlOnly) {
        // Likely an X Article, and X API (the only authoritative source for
        // those) already failed above. Grok is the last resort.
        console.log(`  Short/empty content. Falling back to xAI Grok (may hallucinate)...`);
        const articleText = await fetchViaXaiGrok(url);
        const sourceMethod = 'xai_grok_fallback';
        const meta = { date: tweetIdDate(tweetId) };
        if (articleText) {
          meta.sourceMethod = sourceMethod;
          const filename = `${handle}-${tweetId}.md`;
          const filepath = path.join(RAW_DIR, filename);
          fs.writeFileSync(filepath, articleToMarkdown(url, articleText, handle, meta));
          manifest[url] = {
            status: 'fetched',
            file: `raw/${filename}`,
            type: 'x_article',
            source_method: sourceMethod,
            fetched_at: new Date().toISOString(),
          };
          console.log(`  ⚠ Saved UNVERIFIED Grok reconstruction → raw/${filename} (${articleText.length} chars, no images)`);
          appendLog(`Ingested UNVERIFIED via ${sourceMethod}: ${url} → raw/${filename}`);
          return;
        }
      }

      // Regular tweet
      const filename = `${content.handle}-${tweetId}.md`;
      const filepath = path.join(RAW_DIR, filename);
      fs.writeFileSync(filepath, tweetToMarkdown(url, content, tweetId));

      await downloadPostImages(tweetId, content.media);

      manifest[url] = {
        status: 'fetched',
        file: `raw/${filename}`,
        type: 'tweet',
        credits_used: 1,
        links_found: content.links,
        fetched_at: new Date().toISOString()
      };
      console.log(`  ✓ Saved tweet → raw/${filename} (${content.text.length} chars, ${content.media.length} images)`);
      appendLog(`Ingested tweet: ${url} → raw/${filename}`);

    } catch (err) {
      // X API and ScrapeCreators both failed. Grok only as last resort.
      console.log(`  ScrapeCreators failed: ${err.message}`);
      console.log(`  Falling back to xAI Grok (may hallucinate)...`);
      let articleText = '';
      let grokError = 'returned no text';
      try {
        articleText = await fetchViaXaiGrok(url);
      } catch (grokErr) {
        grokError = grokErr.message;
      }
      if (!articleText) {
        console.error(`  ✗ X API + ScrapeCreators + Grok all failed.`);
        manifest[url] = {
          status: 'failed',
          error: `XApi: ${xApiErr.message}; ScrapeCreators: ${err.message}; Grok: ${grokError}`,
          fetched_at: new Date().toISOString(),
        };
        return;
      }

      const sourceMethod = 'xai_grok_fallback';
      const filename = `${handle}-${tweetId}.md`;
      fs.writeFileSync(
        path.join(RAW_DIR, filename),
        articleToMarkdown(url, articleText, handle, { date: tweetIdDate(tweetId), sourceMethod })
      );
      manifest[url] = {
        status: 'fetched',
        file: `raw/${filename}`,
        type: 'x_article',
        source_method: sourceMethod,
        fetched_at: new Date().toISOString(),
      };
      console.log(`  ⚠ Saved UNVERIFIED Grok reconstruction → raw/${filename} (${articleText.length} chars, no images)`);
      appendLog(`Ingested UNVERIFIED via ${sourceMethod}: ${url} → raw/${filename}`);
    }
  } else if (classified.type === 'github_repo') {
    const info = extractGitHubInfo(url);
    if (!info) {
      console.error(`  ERROR: Could not parse GitHub owner/repo from ${url}`);
      manifest[url] = { status: 'failed', error: 'Could not parse GitHub URL', fetched_at: new Date().toISOString() };
      return;
    }
    try {
      console.log(`  Fetching GitHub README for ${info.owner}/${info.repo}...`);
      const { content, branch } = await fetchGitHubReadme(info.owner, info.repo);
      const filename = `${info.owner}-${info.repo}.md`;
      const filepath = path.join(RAW_DIR, filename);
      fs.writeFileSync(filepath, githubToMarkdown(url, info.owner, info.repo, content));
      manifest[url] = { status: 'fetched', file: `raw/${filename}`, type: 'github', branch, fetched_at: new Date().toISOString() };
      console.log(`  ✓ Saved GitHub README → raw/${filename} (${content.length} chars, ${branch} branch)`);
      appendLog(`Ingested GitHub: ${url} → raw/${filename}`);
    } catch (err) {
      console.error(`  ✗ GitHub fetch failed: ${err.message}`);
      manifest[url] = { status: 'failed', error: err.message, fetched_at: new Date().toISOString() };
    }
  } else if (classified.type === 'github_issue') {
    // Issues and pull requests: the API gives the body and every comment.
    // The repo README (what the github_repo path fetches) is not the source.
    const ref = extractGitHubIssue(url);
    try {
      console.log(`  Fetching GitHub ${ref.kind} ${ref.owner}/${ref.repo}#${ref.number} via the GitHub API...`);
      const data = await fetchGitHubIssue(ref);
      const filename = claimRawFilename(githubIssueFilename(ref), url);
      fs.writeFileSync(path.join(RAW_DIR, filename), githubIssueToMarkdown(url, ref, data));
      manifest[url] = {
        status: 'fetched', file: `raw/${filename}`, type: ref.kind === 'pr' ? 'github_pr' : 'github_issue',
        source_method: 'github_api', comments: data.comments.length, fetched_at: new Date().toISOString(),
      };
      console.log(`  ✓ Saved GitHub ${ref.kind} → raw/${filename} (${data.comments.length} comments)`);
      appendLog(`Ingested GitHub ${ref.kind}: ${url} → raw/${filename}`);
    } catch (err) {
      const hint = /HTTP 403|HTTP 429/.test(err.message) && !(process.env.GITHUB_TOKEN || process.env.GH_TOKEN)
        ? ' (unauthenticated GitHub API limit is 60 requests/hour; set GITHUB_TOKEN in .env)'
        : '';
      console.error(`  ✗ GitHub ${ref.kind} fetch failed: ${err.message.split('\n')[0]}${hint}`);
      manifest[url] = { status: 'failed', error: err.message, fetched_at: new Date().toISOString() };
    }
  } else if (classified.type === 'hn_item') {
    // Hacker News: the Algolia API returns the item with its whole comment
    // tree, which the HTML page flattens and the filename used to lose.
    const id = new URL(url).searchParams.get('id');
    try {
      console.log(`  Fetching Hacker News item ${id} via the Algolia API...`);
      const item = await fetchHnItem(id);
      const { md, count } = hnToMarkdown(url, item);
      const filename = claimRawFilename(`news-ycombinator-com-item-${id}.md`, url);
      fs.writeFileSync(path.join(RAW_DIR, filename), md);
      manifest[url] = {
        status: 'fetched', file: `raw/${filename}`, type: 'forum_thread',
        source_method: 'hn_algolia_api', comments: count, fetched_at: new Date().toISOString(),
      };
      console.log(`  ✓ Saved Hacker News item → raw/${filename} (${count} comments)`);
      appendLog(`Ingested Hacker News item: ${url} → raw/${filename}`);
    } catch (err) {
      console.error(`  ✗ Hacker News fetch failed: ${err.message.split('\n')[0]}`);
      manifest[url] = { status: 'failed', error: err.message, fetched_at: new Date().toISOString() };
    }
  } else if (classified.type === 'pdf_document') {
    // Strategy: for arxiv PDFs, try the HTML version first (better structure,
    // smaller). If no HTML version exists (common for very recent papers),
    // download the PDF and extract text via pdftotext (poppler-utils).
    const hostname = new URL(url).hostname.replace(/^www\./, '');
    const isArxiv = hostname.includes('arxiv.org');
    const htmlAlt = isArxiv ? arxivPdfToHtmlUrl(url) : null;

    // 1) Try arxiv HTML alternative
    if (htmlAlt) {
      try {
        console.log(`  Trying arxiv HTML version: ${htmlAlt}`);
        const res = await httpRequest(htmlAlt, { followRedirects: 5 });
        const html = res.body;
        const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
        const title = titleMatch ? titleMatch[1].trim() : hostname;
        let text = html
          .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
          .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
          .replace(/<nav[^>]*>[\s\S]*?<\/nav>/gi, '')
          .replace(/<footer[^>]*>[\s\S]*?<\/footer>/gi, '')
          .replace(/<header[^>]*>[\s\S]*?<\/header>/gi, '')
          .replace(/<[^>]*>/g, ' ')
          .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
          .replace(/\s+/g, ' ')
          .trim();
        if (text.length >= 500) {
          const filename = claimRawFilename(webRawFilename(htmlAlt), url);
          const filepath = path.join(RAW_DIR, filename);
          let md = `---\ntitle: "${title.replace(/"/g, '\\"')}"\n`;
          md += `source: ${url}\n`;
          md += `source_html: ${htmlAlt}\n`;
          md += `date: ${new Date().toISOString().slice(0, 10)}\n`;
          md += `fetched: ${new Date().toISOString().slice(0, 10)}\n`;
          md += `type: paper\n`;
          md += `status: raw\n`;
          md += `fetch_method: arxiv_html_alt\n`;
          md += `---\n\n# ${title}\n\n**Source:** ${url}\n\n---\n\n${text}`;
          fs.writeFileSync(filepath, md);
          manifest[url] = {
            status: 'fetched', file: `raw/${filename}`, type: 'paper',
            fetch_method: 'arxiv_html_alt', fetched_at: new Date().toISOString(),
          };
          console.log(`  ✓ Saved arxiv HTML → raw/${filename} (${text.length} chars)`);
          appendLog(`Ingested arxiv (HTML alt): ${url} → raw/${filename}`);
          return;
        }
        console.log(`  HTML version too short (${text.length} chars), falling back to pdftotext`);
      } catch (e) {
        console.log(`  HTML version unavailable: ${e.message.split('\n')[0]}`);
      }
    }

    // 2) Extract via pdftotext
    try {
      console.log(`  Downloading PDF and extracting via pdftotext...`);
      const text = await fetchViaPdftotext(url);
      if (!text || text.length < 200) {
        throw new Error(`Extracted text too short (${text.length} chars)`);
      }
      // Try to recover a title: first non-empty line before the first blank line cluster
      const firstLines = text.split('\n').map(l => l.trim()).filter(Boolean).slice(0, 20);
      const title = firstLines.find(l => l.length > 8 && l.length < 200) || hostname;

      const filename = claimRawFilename(webRawFilename(url), url);
      const filepath = path.join(RAW_DIR, filename);

      let md = `---\ntitle: "${title.replace(/"/g, '\\"')}"\n`;
      md += `source: ${url}\n`;
      md += `date: ${new Date().toISOString().slice(0, 10)}\n`;
      md += `fetched: ${new Date().toISOString().slice(0, 10)}\n`;
      md += `type: paper\n`;
      md += `status: raw\n`;
      md += `fetch_method: pdftotext\n`;
      md += `---\n\n# ${title}\n\n**Source:** ${url}\n\n---\n\n${text}`;
      fs.writeFileSync(filepath, md);
      manifest[url] = {
        status: 'fetched', file: `raw/${filename}`, type: 'paper',
        fetch_method: 'pdftotext', fetched_at: new Date().toISOString(),
      };
      console.log(`  ✓ Saved PDF text → raw/${filename} (${text.length} chars)`);
      appendLog(`Ingested PDF via pdftotext: ${url} → raw/${filename}`);
    } catch (err) {
      console.error(`  ✗ PDF extraction failed: ${err.message.split('\n')[0]}`);
      manifest[url] = {
        status: 'failed', error: err.message, fetched_at: new Date().toISOString(),
      };
    }
  } else if (classified.type === 'web_article') {
    // Fetch HTML, strip tags, save as markdown
    try {
      console.log(`  Fetching web article...`);
      const res = await httpRequest(url, { followRedirects: 5 });
      const html = res.body;

      // Extract title from <title> tag
      const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
      const title = titleMatch ? titleMatch[1].trim() : new URL(url).hostname;

      // Strip HTML tags and normalize whitespace
      let text = html
        .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
        .replace(/<nav[^>]*>[\s\S]*?<\/nav>/gi, '')
        .replace(/<footer[^>]*>[\s\S]*?<\/footer>/gi, '')
        .replace(/<header[^>]*>[\s\S]*?<\/header>/gi, '')
        .replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/\s+/g, ' ')
        .trim();

      if (text.length < 100) {
        console.log(`  ⚠ Web article content too short (${text.length} chars), may need manual fetch`);
        manifest[url] = { status: 'pending_manual', type: 'web_article', reason: 'content_too_short', fetched_at: new Date().toISOString() };
        return;
      }

      const hostname = new URL(url).hostname.replace(/^www\./, '');
      const filename = claimRawFilename(webRawFilename(url), url);
      const filepath = path.join(RAW_DIR, filename);

      // Determine type from URL
      const isArxiv = hostname.includes('arxiv.org');
      const docType = isArxiv ? 'paper' : 'article';

      let md = `---\ntitle: "${title.replace(/"/g, '\\"')}"\n`;
      md += `source: ${url}\n`;
      md += `date: ${new Date().toISOString().slice(0, 10)}\n`;
      md += `fetched: ${new Date().toISOString().slice(0, 10)}\n`;
      md += `type: ${docType}\n`;
      md += `status: raw\n`;
      md += `---\n\n`;
      md += `# ${title}\n\n`;
      md += `**Source:** ${url}\n\n`;
      md += `---\n\n`;
      md += text;

      fs.writeFileSync(filepath, md);
      manifest[url] = { status: 'fetched', file: `raw/${filename}`, type: docType, fetched_at: new Date().toISOString() };
      console.log(`  ✓ Saved web article → raw/${filename} (${text.length} chars)`);
      appendLog(`Ingested web article: ${url} → raw/${filename}`);

    } catch (err) {
      // HTTP fetch failed (e.g. 403 Cloudflare) — try agent-browser, then Grok
      console.log(`  Web fetch failed: ${err.message}`);

      // Fallback 1: agent-browser (headed browser, solves Cloudflare challenges)
      console.log(`  Falling back to agent-browser (headed)...`);
      try {
        const browserText = await fetchViaAgentBrowser(url);
        if (browserText && browserText.length > 200) {
          // Strip nav/footer boilerplate
          let cleaned = browserText
            .replace(/^[\s\S]*?(?=\w{3,}\s+\d{1,2},\s+\d{4})/m, '') // skip to first date-like line
            .replace(/Subscribe to our newsletter[\s\S]*$/m, '')
            .trim();
          if (cleaned.length < 200) cleaned = browserText; // fallback to full text

          const hostname = new URL(url).hostname.replace(/^www\./, '');
          const filename = claimRawFilename(webRawFilename(url), url);
          const filepath = path.join(RAW_DIR, filename);

          // Extract title from first substantial line
          const titleLine = cleaned.split('\n').find(l => l.trim().length > 10) || hostname;

          let md = `---\ntitle: "${titleLine.slice(0, 100).replace(/"/g, '\\"')}"\n`;
          md += `source: ${url}\n`;
          md += `date: ${new Date().toISOString().slice(0, 10)}\n`;
          md += `fetched: ${new Date().toISOString().slice(0, 10)}\n`;
          md += `type: article\n`;
          md += `status: raw\n`;
          md += `fetch_method: agent-browser\n`;
          md += `---\n\n`;
          md += cleaned;

          fs.writeFileSync(filepath, md);
          manifest[url] = { status: 'fetched', file: `raw/${filename}`, type: 'article', fetch_method: 'agent-browser', fetched_at: new Date().toISOString() };
          console.log(`  ✓ Saved via agent-browser → raw/${filename} (${cleaned.length} chars)`);
          appendLog(`Ingested via agent-browser: ${url} → raw/${filename}`);
          return;
        }
      } catch (browserErr) {
        console.log(`  agent-browser failed: ${browserErr.message}`);
      }

      // Fallback 2: xAI Grok — never for a re-fetch, whose point is to
      // replace a source with fetched text, not a model's reconstruction.
      if (opts.refetch) {
        console.error(`  ✗ Re-fetch failed; skipping the Grok fallback.`);
        manifest[url] = { status: 'failed', error: err.message, fetched_at: new Date().toISOString() };
        return;
      }
      console.log(`  Falling back to xAI Grok...`);
      try {
        const grokText = await fetchViaXaiGrok(url);
        if (grokText && grokText.length > 100) {
          const hostname = new URL(url).hostname.replace(/^www\./, '');
          const filename = claimRawFilename(webRawFilename(url), url);
          const filepath = path.join(RAW_DIR, filename);

          let md = `---\ntitle: "Article from ${hostname}"\n`;
          md += `source: ${url}\n`;
          md += `date: ${new Date().toISOString().slice(0, 10)}\n`;
          md += `fetched: ${new Date().toISOString().slice(0, 10)}\n`;
          md += `type: article\n`;
          md += `status: raw\n`;
          md += `fetch_method: grok_fallback\n`;
          md += `---\n\n`;
          md += grokText;

          fs.writeFileSync(filepath, md);
          manifest[url] = { status: 'fetched', file: `raw/${filename}`, type: 'article', fetch_method: 'grok_fallback', fetched_at: new Date().toISOString() };
          console.log(`  ✓ Saved via Grok fallback → raw/${filename} (${grokText.length} chars)`);
          appendLog(`Ingested via Grok fallback: ${url} → raw/${filename}`);
          return;
        }
      } catch (grokErr) {
        console.error(`  ✗ Grok fallback also failed: ${grokErr.message}`);
      }
      manifest[url] = { status: 'failed', error: err.message, fetched_at: new Date().toISOString() };
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  const FLAGS = ['--dry-run', '--refetch', '--no-replies', '--from-json'];
  const dryRun = args.includes('--dry-run');
  const refetch = args.includes('--refetch');
  const fromJson = args.includes('--from-json');
  const opts = { dryRun, refetch, replies: !args.includes('--no-replies') };
  const unknown = args.filter(a => a.startsWith('--') && !FLAGS.includes(a));
  const inputs = args.filter(a => !FLAGS.includes(a));

  if (inputs.length === 0 || unknown.length > 0) {
    if (unknown.length > 0) console.error(`Unknown option: ${unknown.join(' ')}`);
    console.error('Usage: node scripts/ingest.js [--dry-run] [--refetch] [--no-replies] <url-or-file>');
    console.error('       node scripts/ingest.js --from-json [--dry-run] [--refetch] [--no-replies] <file.json-or-folder>');
    console.error('  Single URL:  node scripts/ingest.js https://x.com/user/status/123');
    console.error('  Batch file:  node scripts/ingest.js raw_source_list.txt');
    console.error('  --refetch     fetch again and overwrite sources already fetched');
    console.error('  --no-replies  X posts: do not fetch the replies');
    console.error('  --from-json   build X post files from X API responses someone saved (format: see ingest.js)');
    process.exit(1);
  }

  const manifest = loadManifest();

  if (fromJson) {
    if (inputs.some(i => /^https?:\/\//i.test(i))) {
      console.error('With --from-json, give saved .json files or folders of them, not URLs.');
      process.exit(1);
    }
    const files = expandJsonInputs(inputs);
    console.log(`\nKB Ingest — ${files.length} saved X API response file(s)${dryRun ? ' [DRY RUN]' : ''}\n`);
    let fetched = 0, skipped = 0, failed = 0;
    for (let i = 0; i < files.length; i++) {
      console.log(`[${i + 1}/${files.length}] ${files[i]}`);
      try {
        const result = await ingestFromJson(files[i], manifest, opts);
        if (result === 'fetched') fetched++;
        if (result === 'skipped') skipped++;
      } catch (err) {
        console.error(`  ✗ Not used: ${err.message}`);
        failed++;
      }
      if (!dryRun) saveManifest(manifest);
    }
    console.log(`\nDone. Built: ${fetched} | Skipped: ${skipped} | Failed: ${failed}`);
    if (!dryRun) appendLog(`Saved-response ingest complete: ${fetched} built, ${skipped} skipped, ${failed} failed from ${files.length} files`);
    if (failed > 0) process.exitCode = 1;
    return;
  }
  let urls = [];

  for (const input of inputs) {
    if (fs.existsSync(input) && !input.startsWith('http')) {
      // Read URLs from file
      const lines = fs.readFileSync(input, 'utf8').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
      urls.push(...lines);
    } else {
      urls.push(input);
    }
  }

  console.log(`\nKB Ingest — ${urls.length} URL(s)${dryRun ? ' [DRY RUN]' : ''}\n`);

  let fetched = 0, skipped = 0, failed = 0;

  for (let i = 0; i < urls.length; i++) {
    console.log(`[${i + 1}/${urls.length}] ${urls[i]}`);
    const url = manifestKeyForUrl(manifest, urls[i]);
    if (url !== urls[i]) console.log(`  Same post as ${url}`);
    const previous = manifest[url];
    await ingestUrl(url, manifest, opts);
    const current = manifest[url];

    if (previous?.status === 'fetched' && !refetch) skipped++;
    else if (current !== previous && current?.status === 'fetched') fetched++;
    else if (refetch && previous?.status === 'fetched' && !dryRun) {
      // A failed re-fetch leaves the old file in place; keep its record too.
      manifest[url] = previous;
      console.log(`  Kept the existing ${previous.file}.`);
      failed++;
    } else if (current?.status === 'failed') failed++;

    // Save manifest after each URL (resume-from-failure)
    saveManifest(manifest);

    // Rate limiting: 500ms between API calls
    if (i < urls.length - 1 && !dryRun) {
      await new Promise(r => setTimeout(r, 500));
    }
  }

  console.log(`\nDone. Fetched: ${fetched} | Skipped: ${skipped} | Failed: ${failed}`);
  if (!dryRun) {
    appendLog(`Batch ingest complete: ${fetched} fetched, ${skipped} skipped, ${failed} failed from ${urls.length} URLs`);
  }
}

main().catch(err => {
  console.error(`Fatal error: ${err.message}`);
  process.exit(1);
});
