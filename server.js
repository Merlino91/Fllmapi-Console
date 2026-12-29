import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import dns from 'node:dns';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = parseInt(process.env.PORT || '3002', 10);
const CONFIG_PATH = process.env.FALLBACK_CONFIG_PATH || path.join(__dirname, 'fallback-config.json');
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'freellmapi.db');
const BENCHMARKS_CACHE_PATH = process.env.BENCHMARKS_CACHE_PATH || path.join(path.dirname(CONFIG_PATH), 'benchmarks-cache.json');
const PROVIDER_SOURCES_PATH = process.env.PROVIDER_SOURCES_PATH || path.join(path.dirname(CONFIG_PATH), 'provider-sources.json');
const BENCHMARKS_TTL_MS = 24 * 60 * 60 * 1000; // 24h cache TTL

// Session secret derived from env or generated securely
const SESSION_SECRET = process.env.SESSION_SECRET || process.env.ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
const MASTER_PASSWORD = process.env.CONSOLE_PASSWORD || null;
const FREELLMAPI_ADMIN_URL = (process.env.FREELLMAPI_ADMIN_URL || process.env.FREELLMAPI_URL || '').trim().replace(/\/+$/, '');

// Server-side-only FreeLLMAPI dashboard session tokens (keyed by Console session sid; never sent to browser)
const ADMIN_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const ADMIN_MAP_MAX_ENTRIES = 200;
const adminSessions = new Map();
const adminLastError = new Map();

function pruneAdminMaps(now = Date.now()) {
  for (const [k, v] of adminSessions) {
    if (!v?.createdAt || (now - v.createdAt) > ADMIN_SESSION_TTL_MS) {
      adminSessions.delete(k);
    }
  }
  while (adminSessions.size > ADMIN_MAP_MAX_ENTRIES) {
    const oldestKey = adminSessions.keys().next().value;
    if (oldestKey === undefined) break;
    adminSessions.delete(oldestKey);
  }
  for (const [k, v] of adminLastError) {
    const at = typeof v === 'object' && v !== null ? v.at : 0;
    if (!at || (now - at) > ADMIN_SESSION_TTL_MS) {
      adminLastError.delete(k);
    }
  }
  while (adminLastError.size > ADMIN_MAP_MAX_ENTRIES) {
    const oldestKey = adminLastError.keys().next().value;
    if (oldestKey === undefined) break;
    adminLastError.delete(oldestKey);
  }
}

function setAdminSession(sid, entry) {
  if (!sid) return;
  pruneAdminMaps();
  adminSessions.delete(sid);
  adminSessions.set(sid, { ...entry, createdAt: entry?.createdAt || Date.now() });
  adminLastError.delete(sid);
}

function setAdminLastError(sid, message) {
  if (!sid) return;
  pruneAdminMaps();
  adminLastError.delete(sid);
  adminLastError.set(sid, { message: String(message || ''), at: Date.now() });
}

function getAdminLastErrorMessage(sid) {
  if (!sid) return null;
  const v = adminLastError.get(sid);
  if (!v) return null;
  if (typeof v === 'string') return v;
  if ((Date.now() - (v.at || 0)) > ADMIN_SESSION_TTL_MS) {
    adminLastError.delete(sid);
    return null;
  }
  return v.message || null;
}

function getAdminStatus(authUser) {
  if (!FREELLMAPI_ADMIN_URL) {
    return { urlConfigured: false, connected: false, reason: 'FREELLMAPI_ADMIN_URL non configurata (modalità sola lettura SQLite)' };
  }
  const sid = authUser?.sid;
  if (sid && adminSessions.has(sid)) {
    const entry = adminSessions.get(sid);
    if (entry?.createdAt && (Date.now() - entry.createdAt) <= ADMIN_SESSION_TTL_MS) {
      return { urlConfigured: true, connected: true, reason: null };
    }
    adminSessions.delete(sid);
  }
  const lastErr = sid ? getAdminLastErrorMessage(sid) : null;
  return {
    urlConfigured: true,
    connected: false,
    reason: lastErr || 'Effettua login con email e password FreeLLMAPI per abilitare la REST Admin',
  };
}

async function loginFreeLlmApiAdmin(email, password) {
  if (!FREELLMAPI_ADMIN_URL || !email || !password) {
    return { ok: false, error: 'URL o credenziali mancanti' };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const res = await fetch(`${FREELLMAPI_ADMIN_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
      signal: ctrl.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.token) {
      return { ok: true, token: String(data.token) };
    }
    return { ok: false, error: data?.error?.message || data?.error || `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, error: err?.name === 'AbortError' ? 'Timeout connessione REST Admin' : String(err?.message || err) };
  } finally {
    clearTimeout(timer);
  }
}

async function logoutFreeLlmApiAdmin(sid) {
  if (!sid) return;
  const entry = adminSessions.get(sid);
  adminSessions.delete(sid);
  adminLastError.delete(sid);
  if (!entry?.token || !FREELLMAPI_ADMIN_URL) return;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5_000);
  try {
    await fetch(`${FREELLMAPI_ADMIN_URL}/api/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${entry.token}` },
      signal: ctrl.signal,
    });
  } catch {} finally {
    clearTimeout(timer);
  }
}

async function adminFetch(authUser, method, apiPath, body = null, timeoutMs = 15_000) {
  if (!FREELLMAPI_ADMIN_URL) {
    return { ok: false, status: 503, error: 'FREELLMAPI_ADMIN_URL non configurata' };
  }
  const sid = authUser?.sid;
  const entry = sid ? adminSessions.get(sid) : null;
  if (!entry?.token) {
    return { ok: false, status: 401, adminSessionExpired: true, error: 'Sessione REST Admin non attiva. Rifai login con email e password FreeLLMAPI.' };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const opts = {
      method,
      headers: { Authorization: `Bearer ${entry.token}` },
      signal: ctrl.signal,
    };
    if (body !== null && body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(`${FREELLMAPI_ADMIN_URL}${apiPath}`, opts);
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      if (data?.error?.type === 'upstream_error') {
        return {
          ok: false,
          status: 401,
          upstreamAuthError: true,
          error: data?.error?.message || 'Credenziali provider rifiutate (401 upstream)',
          data,
        };
      }
      adminSessions.delete(sid);
      setAdminLastError(sid, 'Sessione FreeLLMAPI scaduta. Rifai login.');
      return { ok: false, status: 401, adminSessionExpired: true, error: 'Sessione FreeLLMAPI scaduta. Rifai login.' };
    }
    if (!res.ok) {
      return { ok: false, status: res.status, error: data?.error?.message || data?.error || `HTTP ${res.status}`, data };
    }
    return { ok: true, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 502, error: err?.name === 'AbortError' ? 'Timeout richiesta verso FreeLLMAPI' : String(err?.message || err) };
  } finally {
    clearTimeout(timer);
  }
}

const DEFAULT_CONFIG = {
  waitAndRetryRpm: true,
  maxWaitSeconds: 15,
  jitterMs: 250,
  maxInPlaceWaits: 3,
  fallbackBackoffSeconds: 5,
  rotateOnlyOnDailyQuota: true,
  preFlightTpmCheck: true,
  strictSingleProvider: true,
};

function clampConfigNumber(raw, fallback, min, max) {
  if (raw === '' || raw == null) return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(Math.round(num), min), max);
}

function writeFileAtomicSync(filePath, content) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, content, 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

// Ensure default fallback-config.json and patch/fallback-loop.js exist in config dir
function ensureConfig() {
  const dir = path.dirname(CONFIG_PATH);
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  } catch {}

  try {
    if (!fs.existsSync(CONFIG_PATH)) {
      writeFileAtomicSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2));
    }
  } catch {}

  // Also ensure /config/fallback-loop.js is populated so freellmapi can mount or copy it
  try {
    const localPatch = path.join(__dirname, 'patch', 'fallback-loop.js');
    const targetPatch = path.join(dir, 'fallback-loop.js');
    if (fs.existsSync(localPatch)) {
      fs.copyFileSync(localPatch, targetPatch);
      console.log('[Console Patch] fallback-loop.js sincronizzato in', targetPatch);
    }
  } catch (err) {
    console.warn('[Console Patch] Impossibile copiare fallback-loop.js:', err.message);
  }
}
// Config & patch sync helper (executed on server startup)

function getConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      return { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8')) };
    }
  } catch (err) {
    console.error('[Console] Errore lettura config:', err.message);
  }
  return { ...DEFAULT_CONFIG };
}

// Support native SQLite (node:sqlite) or better-sqlite3 gracefully
let Database = null;
try {
  const sqlite = await import('node:sqlite');
  Database = sqlite.DatabaseSync;
  console.log('[Console DB] Modulo nativo node:sqlite caricato con successo');
} catch (err) {
  console.warn('[Console DB] node:sqlite non caricabile:', err.message);
  try {
    const bSqlite = await import('better-sqlite3');
    Database = bSqlite.default;
  } catch {}
}

function findActiveDbPath() {
  // 1. If DB_PATH is explicitly set and exists as a file, return it
  if (DB_PATH && fs.existsSync(DB_PATH) && fs.statSync(DB_PATH).isFile()) {
    return DB_PATH;
  }

  // 2. Direct candidate file paths (checking both freeapi.db and freellmapi.db)
  const candidateFiles = [
    DB_PATH,
    '/app/server/data/freeapi.db',
    '/app/server/data/freellmapi.db',
    '/data/freeapi.db',
    '/data/freellmapi.db',
    path.join(__dirname, '..', 'server', 'data', 'freeapi.db'),
    path.join(__dirname, '..', 'server', 'data', 'freellmapi.db'),
    path.join(__dirname, 'freeapi.db'),
    path.join(__dirname, 'freellmapi.db'),
  ];
  const foundFile = candidateFiles.find(p => p && fs.existsSync(p) && fs.statSync(p).isFile());
  if (foundFile) return foundFile;

  // 3. Scan candidate directories for ANY .db file (e.g. if DB_PATH was a directory or named differently)
  const candidateDirs = [
    DB_PATH ? (fs.existsSync(DB_PATH) && fs.statSync(DB_PATH).isDirectory() ? DB_PATH : path.dirname(DB_PATH)) : null,
    '/app/server/data',
    '/data',
  ].filter(Boolean);

  for (const dir of candidateDirs) {
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        const files = fs.readdirSync(dir);
        console.log(`[Console DB] Ispezione cartella ${dir}:`, files);
        const match = files.find(f => f.endsWith('.db') && !f.includes('journal') && !f.includes('wal'));
        if (match) {
          const matchedPath = path.join(dir, match);
          console.log(`[Console DB] Trovato file database: ${matchedPath}`);
          return matchedPath;
        }
      }
    } catch (e) {
      console.warn(`[Console DB] Impossibile leggere directory ${dir}:`, e.message);
    }
  }

  return null;
}

function getDbInstance() {
  if (!Database) {
    console.warn('[Console DB] Driver SQLite non disponibile');
    return null;
  }
  const activePath = findActiveDbPath();
  if (!activePath) {
    console.warn('[Console DB] Nessun database trovato nei percorsi candidati (cercato freeapi.db / freellmapi.db)');
    return null;
  }
  try {
    const db = new Database(activePath, { readOnly: true, readonly: true });
    try {
      if (typeof db.exec === 'function') db.exec('PRAGMA busy_timeout = 3000;');
      else if (typeof db.pragma === 'function') db.pragma('busy_timeout = 3000');
    } catch {}
    return db;
  } catch (err) {
    console.error('[Console DB] Errore apertura database SQLite (' + activePath + '):', err.message);
    return null;
  }
}

// ── Auth & Password Verification (Same scrypt algorithm as FreeLLMAPI) ───
function verifyPassword(password, stored) {
  if (!password || !stored || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1], 'hex');
  const expected = Buffer.from(parts[2], 'hex');
  let actual;
  try {
    actual = crypto.scryptSync(password, salt, expected.length);
  } catch {
    return false;
  }
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function createSessionToken(email, sid = null) {
  const obj = {
    email,
    exp: Date.now() + 7 * 24 * 3600 * 1000 // 7 days valid
  };
  if (sid) obj.sid = sid;
  const payload = Buffer.from(JSON.stringify(obj)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function timingSafeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  if (!timingSafeEqualStrings(sig, expectedSig)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8'));
    if (Date.now() > data.exp) return null;
    return data;
  } catch {
    return null;
  }
}

function getAuthUser(req) {
  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return verifySessionToken(authHeader.slice(7).trim());
  }
  return null;
}

// Login failure rate-limiter (per IP / per email): 10 failed attempts / 15 min window
const LOGIN_RL_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_RL_MAX_FAILURES = 10;
const LOGIN_RL_MAX_KEYS = 500;
const loginFailures = new Map();

function pruneLoginFailures(now = Date.now()) {
  if (loginFailures.size <= LOGIN_RL_MAX_KEYS) return;
  for (const [k, v] of loginFailures) {
    if (!v || (now - v.firstAt) > LOGIN_RL_WINDOW_MS) {
      loginFailures.delete(k);
    }
  }
  while (loginFailures.size > LOGIN_RL_MAX_KEYS) {
    const oldestKey = loginFailures.keys().next().value;
    if (oldestKey === undefined) break;
    loginFailures.delete(oldestKey);
  }
}

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function checkLoginRateLimit(keys, now = Date.now()) {
  let maxRetrySec = 0;
  for (const key of keys) {
    const entry = loginFailures.get(key);
    if (!entry) continue;
    if ((now - entry.firstAt) > LOGIN_RL_WINDOW_MS) {
      loginFailures.delete(key);
      continue;
    }
    if (entry.count >= LOGIN_RL_MAX_FAILURES) {
      const retrySec = Math.max(1, Math.ceil((LOGIN_RL_WINDOW_MS - (now - entry.firstAt)) / 1000));
      if (retrySec > maxRetrySec) maxRetrySec = retrySec;
    }
  }
  return maxRetrySec > 0 ? { limited: true, retryAfterSec: maxRetrySec } : { limited: false, retryAfterSec: 0 };
}

function recordLoginFailure(keys, now = Date.now()) {
  pruneLoginFailures(now);
  for (const key of keys) {
    const entry = loginFailures.get(key);
    if (!entry || (now - entry.firstAt) > LOGIN_RL_WINDOW_MS) {
      loginFailures.set(key, { count: 1, firstAt: now });
    } else {
      entry.count += 1;
    }
  }
}

function clearLoginFailures(keys) {
  for (const key of keys) loginFailures.delete(key);
}

function readJsonBody(req, { maxBytes = 64_000 } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        settled = true;
        const err = new Error('Payload troppo grande');
        err.statusCode = 413;
        req.resume();
        reject(err);
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        const err = new Error('JSON non valido');
        err.statusCode = 400;
        err.details = e.message;
        reject(err);
      }
    });
    req.on('error', (e) => {
      if (settled) return;
      settled = true;
      const err = new Error(e?.message || 'Errore lettura richiesta');
      err.statusCode = 400;
      reject(err);
    });
  });
}

// ── Token Budget, Quota Pools & Refresh Schedule Helpers (FreeLLMAPI-compatible) ──
const TOKEN_USAGE_DAY_MS = 86_400_000;
const TOKEN_USAGE_FIVE_HOUR_MS = 5 * 3_600_000;

const PER_MODEL_BUDGET_PLATFORMS = new Set([
  'google', 'groq', 'cerebras', 'llmtr', 'septor', 'gizmo', 'lucidity', 'custom',
]);

const UTC_DAILY_PLATFORMS = new Set([
  'cloudflare', 'openrouter', 'anyapi', 'modelscope', 'zro', 'novai', 'apinex',
  'freeinference', 'septor', 'clod', 'blaze', 'lucidity', 'airforce', 'radeon',
  'kenari', 'kiosapi', 'tanod', 'longcat', 'volcengine', 'requesty', 'nagaai', 'navy',
]);

const ROLLING_24H_PLATFORMS = new Set([
  'groq', 'cerebras', 'dreamprompting', 'llmtr', 'simplellm', 'tokenharbor',
  'kilo', 'ovh', 'llm7',
]);

const CREDIT_BALANCE_PLATFORMS = new Set([
  'varosity', 'nvidia', 'cohere', 'reka', 'hetzner', 'aihorde',
]);

const pacificDateFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: 'numeric', day: 'numeric',
});
const pacificHourFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles', hour: 'numeric', hourCycle: 'h23',
});

function pacificMidnight(now, dayOffset = 0) {
  const parts = pacificDateFmt.formatToParts(now);
  const part = (name) => Number(parts.find((p) => p.type === name)?.value ?? 0);
  const candidate = Date.UTC(part('year'), part('month') - 1, part('day') + dayOffset, 8);
  return candidate - Number(pacificHourFmt.format(candidate)) * 3_600_000;
}

function parseBudgetParts(s) {
  if (!s) return { tokens: 0, perDay: false };
  const label = String(s).toLowerCase();
  const head = label.replace(/\([^)]*\)/g, '').trim();
  const m = head.match(/~?([\d.]+)(?:-([\d.]+))?([mk])(?![a-z])/);
  if (!m) return { tokens: 0, perDay: false };
  const high = parseFloat(m[2] ?? m[1]);
  if (Number.isNaN(high)) return { tokens: 0, perDay: false };
  const tail = head.slice((m.index ?? 0) + m[0].length);
  if (/^\s*(?:rpd|rpm|rph|rps|req|requests?|calls?|messages?|prompts?|neurons?)\b/.test(tail)) {
    return { tokens: 0, perDay: false };
  }
  const tokens = high * (m[3] === 'm' ? 1_000_000 : 1_000);
  const period = tail.split(/[,·;]/)[0];
  const perDay = /\b(?:per\s*)?days?\b|\bdaily\b|\b24\s*h(?:rs?|ours?)?\b/.test(period);
  return { tokens, perDay };
}

function effectiveMonthlyBudget(m, daysInMonth = 30) {
  if (m.tpd_limit != null && m.tpd_limit > 0) return Number(m.tpd_limit) * daysInMonth;
  const { tokens, perDay } = parseBudgetParts(m.monthly_token_budget ?? '');
  if (perDay && tokens > 0) return tokens * daysInMonth;
  if (tokens > 0) return tokens;
  return 0;
}

function effectiveDailyBudget(m) {
  if (m.tpd_limit != null && m.tpd_limit > 0) return Number(m.tpd_limit);
  const { tokens, perDay } = parseBudgetParts(m.monthly_token_budget ?? '');
  return perDay ? tokens : 0;
}

function parseOverrideDetails(raw) {
  if (!raw) return { overrideFields: [], catalogDefaults: {} };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { overrideFields: [], catalogDefaults: {} };
    }
    const overrideFields = Object.keys(parsed).filter((k) => k !== 'catalogDefaults');
    const catalogDefaults = (parsed.catalogDefaults && typeof parsed.catalogDefaults === 'object' && !Array.isArray(parsed.catalogDefaults))
      ? parsed.catalogDefaults
      : {};
    return { overrideFields, catalogDefaults };
  } catch {
    return { overrideFields: [], catalogDefaults: {} };
  }
}

const MAX_PROVIDER_DOC_URLS = 5;

function normalizeSavedUrls(entry) {
  if (!entry || typeof entry !== 'object') return [];
  const rawList = Array.isArray(entry.urls)
    ? entry.urls
    : (typeof entry.url === 'string' && entry.url.trim() ? [entry.url] : []);
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const u = String(item || '').trim();
    if (!u || seen.has(u)) continue;
    seen.add(u);
    out.push(u);
    if (out.length >= MAX_PROVIDER_DOC_URLS) break;
  }
  return out;
}

// Mirror of C:\Antigravity\freellmapi-main\client\src\components\keys\shared.tsx (PLATFORMS lines 48–170)
const PROVIDER_DIRECTORY = {
  aclide: { fullLabel: 'ACLIDE (shared monthly credits)', url: 'https://aclide.com/en/dashboard/api-keys', keyless: false },
  speka: { fullLabel: 'Speka (paid credits)', url: 'https://speka.me/dashboard/keys', keyless: false },
  kenari: { fullLabel: 'Kenari (shared daily free chat and images)', url: 'https://kenari.id', keyless: false },
  kiosapi: { fullLabel: 'KiosAPI (shared daily free chat)', url: 'https://kiosapi.id/dashboard/keys', keyless: false },
  beatapi: { fullLabel: 'BeatAPI (JEV decisions; temporary free offer)', url: 'https://beatapi.io', keyless: false },
  halx: { fullLabel: 'HAL-X (keyless decisions)', url: 'https://hal-x.ai', keyless: true },
  aisense: { fullLabel: 'AI SENSE (keyless decisions)', url: 'https://www.aisense.no/free-public-api-decide-api-endpoint', keyless: true },
  classifierdev: { fullLabel: 'classifier.dev (keyless decisions)', url: 'https://classifier.dev/developers', keyless: true },
  tanod: { fullLabel: 'Tanod (keyless, shared daily calls)', url: 'https://tanod.dev/pricing/', keyless: true },
  nutrient: { fullLabel: 'Nutrient (use Free with paid overages off)', url: 'https://dashboard.nutrient.io', keyless: false },
  apinex: { fullLabel: 'APINex (shared daily free chat and decisions)', url: 'https://apinex.bond/keys', keyless: false },
  onomeo: { fullLabel: 'onomeo (30 free calls / 5 hours, shared)', url: 'https://onomeo.com/dashboard', keyless: false },
  iteracompute: { fullLabel: 'IteraCompute (free offer ended)', url: 'https://iteracompute.com/free/', keyless: false },
  typhoon: { fullLabel: 'Typhoon (free research API)', url: 'https://playground.opentyphoon.ai', keyless: false },
  plugsky: { fullLabel: 'Plugsky (free chat aliases)', url: 'https://plugsky.com/dashboard', keyless: false },
  inferbase: { fullLabel: 'Inferbase (shared monthly and daily allowance)', url: 'https://inferbase.ai', keyless: false },
  simplellm: { fullLabel: 'SimpleLLM (shared hourly and daily free quota)', url: 'https://app.simplellm.eu', keyless: false },
  llmtr: { fullLabel: 'LLMTR (daily free-model quotas)', url: 'https://llmtr.com', keyless: false },
  gizmo: { fullLabel: 'Gizmo (monthly free-model requests)', url: 'https://gizmoplatforms.com/developers', keyless: false },
  blockrun: { fullLabel: 'BlockRun (zero-priced models)', url: 'https://user.blockrun.ai/dashboard/keys', keyless: false },
  moondream: { fullLabel: 'Moondream ($5 shared monthly credits)', url: 'https://moondream.ai/c/cloud/api-keys', keyless: false },
  jamai: { fullLabel: 'JamAI Base (monthly ELLM allowance)', url: 'https://cloud.jamaibase.com', keyless: false },
  nabh: { fullLabel: 'nabh.cloud (50 shared monthly credits)', url: 'https://app.nabh.cloud', keyless: false },
  zro: { fullLabel: 'Zro / MoonMath.ai (shared daily free usage)', url: 'https://zro.moonmath.ai/api-keys', keyless: false },
  novai: { fullLabel: 'NovAI (daily free chat + video quota)', url: 'https://aiapi-pro.com', keyless: false },
  apify: { fullLabel: 'Apify (Free plan · shared monthly credit for video, images and embeddings)', url: 'https://console.apify.com/settings/integrations', keyless: false },
  varosity: { fullLabel: 'Varosity (one-time $1.50 starter credit)', url: 'https://varosity.ai/app/keys/api-keys', keyless: false },
  cloudinary: { fullLabel: 'Cloudinary (image generation)', url: 'https://console.cloudinary.com/', keyless: false },
  nyckel: { fullLabel: 'Nyckel (sentiment only)', url: 'https://www.nyckel.com/console/', keyless: false },
  apiverve: { fullLabel: 'APIVerve (embeddings and sentiment)', url: 'https://dashboard.apiverve.com/', keyless: false },
  speechflow: { fullLabel: 'SpeechFlow (file transcription)', url: 'https://speechflow.io', keyless: false },
  sttai: { fullLabel: 'STT.ai (file transcription, optional key)', url: 'https://stt.ai/account/#tab-api', keyless: true },
  '60db': { fullLabel: '60db (Free plan · shared monthly chat, speech and decision credits)', url: 'https://60db.ai', keyless: false },
  meldport: { fullLabel: 'Meldport (monthly free tokens)', url: 'https://console.meldport.com', keyless: false },
  numes: { fullLabel: 'Numes (free routes only)', url: 'https://numes.ai', keyless: false },
  pinecone: { fullLabel: 'Pinecone (embeddings and reranking)', url: 'https://app.pinecone.io/organizations/-/keys', keyless: false },
  mixlayer: { fullLabel: 'Mixlayer (free model only)', url: 'https://console.mixlayer.com', keyless: false },
  gonkabroker: { fullLabel: 'Gonka Broker (1M shared tokens/month)', url: 'https://gonkabroker.com', keyless: false },
  nagaai: { fullLabel: 'NagaAI (free models only, 100 requests/day)', url: 'https://naga.ac/dashboard/api-keys', keyless: false },
  rime: { fullLabel: 'Rime (shared monthly TTS / transcription credits)', url: 'https://app.rime.ai', keyless: false },
  typecast: { fullLabel: 'Typecast (15K credits/month; non-commercial, attribution required)', url: 'https://studio.typecast.ai/developers/api', keyless: false },
  cartesia: { fullLabel: 'Cartesia (20K shared credits/month; non-commercial Free plan)', url: 'https://play.cartesia.ai/keys', keyless: false },
  silvr: { fullLabel: 'SilvR AI ($3.50 shared daily allowance)', url: 'https://dashboard.silvrai.net', keyless: false },
  replicavox: { fullLabel: 'Replicavox (personal TTS only; local, explicit model)', url: 'https://www.replicavox.com/', keyless: false },
  freetts: { fullLabel: 'FreeTTS (personal use only; watermarked TTS)', url: 'https://freetts.org/dashboard?section=api-keys', keyless: false },
  voidai: { fullLabel: 'VoidAI (daily credits; verified Discord required)', url: 'https://voidai.app/dashboard/settings', keyless: false },
  meganova: { fullLabel: 'MegaNova (interactive only; turn off paid overages)', url: 'https://console.meganova.ai', keyless: false },
  kado: { fullLabel: 'Kado (opt-in interactive chat; responses may include sponsors; use one client profile per user)', url: 'https://kado.so/dashboard/keys', keyless: false },
  munito: { fullLabel: 'Munito AI (daily free chat; use an unfunded, phone-verified account)', url: 'https://console.munito.ai/keys', keyless: false },
  freeinference: { fullLabel: 'FreeInference (research; requests logged)', url: 'https://freeinference.org', keyless: false },
  freemodel: { fullLabel: 'FreeModel (monthly allowance; Telegram verification)', url: 'https://freemodel.in/dashboard', keyless: false },
  google: { fullLabel: 'Google AI Studio', url: 'https://aistudio.google.com/apikey', keyless: false },
  groq: { fullLabel: 'Groq', url: 'https://console.groq.com/keys', keyless: false },
  cerebras: { fullLabel: 'Cerebras', url: 'https://cloud.cerebras.ai', keyless: false },
  sail: { fullLabel: 'Sail Research ($5 monthly with payment method)', url: 'https://app.sailresearch.com', keyless: false },
  electronhub: { fullLabel: 'ElectronHub (shared weekly credits)', url: 'https://app.electronhub.ai', keyless: false },
  experiential: { fullLabel: 'Experiential Labs (shared monthly credits)', url: 'https://platform.experientiallabs.ai', keyless: false },
  router9: { fullLabel: 'Router9 (shared monthly credits)', url: 'https://www.router9.com', keyless: false },
  septor: { fullLabel: 'Septor Labs (daily free-model quota)', url: 'https://septorlabs.com/dashboard', keyless: false },
  clod: { fullLabel: 'CLōD (shared daily free requests)', url: 'https://app.clod.io', keyless: false },
  speechify: { fullLabel: 'Speechify (monthly free TTS characters)', url: 'https://platform.speechify.ai', keyless: false },
  freeai: { fullLabel: 'Free.ai (speech, transcription and embeddings)', url: 'https://free.ai/account/#api-keys', keyless: false },
  roboflow: { fullLabel: 'Roboflow (CLIP embeddings; shared monthly credits)', url: 'https://app.roboflow.com', keyless: false },
  blaze: { fullLabel: 'BlazeAPI (daily free tokens; Discord verification)', url: 'https://blazeapi.org/dashboard', keyless: false },
  lucidity: { fullLabel: 'Lucidity Composite (daily free-model requests)', url: 'https://composite.lucidity.sh', keyless: false },
  airforce: { fullLabel: 'Api.Airforce (daily free requests; 1 per minute)', url: 'https://api.airforce', keyless: false },
  dreamprompting: { fullLabel: 'DreamPrompting (rolling 24h free tokens and requests)', url: 'https://dreamprompting.com', keyless: false },
  waterfall: { fullLabel: 'Waterfall (community free models)', url: 'https://getwaterfall.org', keyless: false },
  bai: { fullLabel: 'B.AI (promotional free model)', url: 'https://b.ai', keyless: false },
  radeon: { fullLabel: 'AMD Radeon Cloud (free shared models)', url: 'https://developer.amd.com.cn/radeon/tokenfactory', keyless: false },
  nvidia: { fullLabel: 'NVIDIA NIM', url: 'https://build.nvidia.com/settings/api-keys', keyless: false },
  mistral: { fullLabel: 'Mistral', url: 'https://console.mistral.ai/api-keys/', keyless: false },
  openrouter: { fullLabel: 'OpenRouter', url: 'https://openrouter.ai/keys', keyless: false },
  cohere: { fullLabel: 'Cohere', url: 'https://dashboard.cohere.com/api-keys', keyless: false },
  cloudflare: { fullLabel: 'Cloudflare Workers AI', url: 'https://dash.cloudflare.com', keyless: false },
  zhipu: { fullLabel: 'Zhipu AI (Z.ai)', url: 'https://z.ai/manage-apikey/apikey-list', keyless: false },
  ollama: { fullLabel: 'Ollama Cloud', url: 'https://ollama.com/settings/keys', keyless: false },
  kilo: { fullLabel: 'Kilo Gateway (no key needed)', url: 'https://app.kilo.ai', keyless: true },
  pollinations: { fullLabel: 'Pollinations', url: 'https://enter.pollinations.ai', keyless: false },
  ovh: { fullLabel: 'OVH AI Endpoints (no key needed)', url: 'https://endpoints.ai.cloud.ovh.net', keyless: true },
  llm7: { fullLabel: 'LLM7 (anon ok)', url: 'https://llm7.io', keyless: false },
  huggingface: { fullLabel: 'HuggingFace Router', url: 'https://huggingface.co/settings/tokens', keyless: false },
  hfspaces: { fullLabel: 'Hugging Face Spaces (image and video · shared daily GPU time)', url: 'https://huggingface.co/settings/tokens', keyless: true },
  opencode: { fullLabel: 'OpenCode Zen (paid models only)', url: 'https://opencode.ai/auth', keyless: false },
  agnes: { fullLabel: 'Agnes AI (free key)', url: 'https://platform.agnes-ai.com', keyless: false },
  reka: { fullLabel: 'Reka (prepaid credits)', url: 'https://platform.reka.ai', keyless: false },
  siliconflow: { fullLabel: 'SiliconFlow (image + TTS)', url: 'https://siliconflow.com', keyless: false },
  routeway: { fullLabel: 'Routeway (free key)', url: 'https://routeway.ai', keyless: false },
  bazaarlink: { fullLabel: 'BazaarLink (free key)', url: 'https://bazaarlink.ai', keyless: false },
  ainative: { fullLabel: 'AINative Studio (paid credits)', url: 'https://ainative.studio', keyless: false },
  aion: { fullLabel: 'Aion Labs (free key)', url: 'https://www.aionlabs.ai', keyless: false },
  requesty: { fullLabel: 'Requesty (free key)', url: 'https://www.requesty.ai', keyless: false },
  navy: { fullLabel: 'NavyAI (free key)', url: 'https://api.navy', keyless: false },
  nara: { fullLabel: 'NaraRouter (free key)', url: 'https://router.bynara.id', keyless: false },
  sealion: { fullLabel: 'SEA-LION (free key)', url: 'https://sea-lion.ai', keyless: false },
  orcarouter: { fullLabel: 'OrcaRouter (free key)', url: 'https://www.orcarouter.ai', keyless: false },
  unorouter: { fullLabel: 'UnoRouter (free key)', url: 'https://unorouter.com', keyless: false },
  xkiro: { fullLabel: 'xKiro (free key)', url: 'https://xkiro.com', keyless: false },
  anyapi: { fullLabel: 'AnyAPI (free key)', url: 'https://anyapi.ai', keyless: false },
  powertokens: { fullLabel: 'PowerTokens (free: glm-4.7-flash)', url: 'https://www.powertokens.ai', keyless: false },
  puter: { fullLabel: 'Puter (use a dedicated free account token)', url: 'https://puter.com/dashboard', keyless: false },
  cheapllm: { fullLabel: 'cheapllm.shop (free key)', url: 'https://cheapllm.shop/signup', keyless: false },
  llmkiwi: { fullLabel: 'LLM.kiwi (free: auto router)', url: 'https://llm.kiwi/dashboard', keyless: false },
  tokenreply: { fullLabel: 'TokenReply (free models)', url: 'https://www.tokenreply.com/console/token', keyless: false },
  modelscope: { fullLabel: 'ModelScope (free key, needs Aliyun cn binding)', url: 'https://modelscope.cn/my/myaccesstoken', keyless: false },
  aihorde: { fullLabel: 'AI Horde (no key needed, slow)', url: 'https://aihorde.net/register', keyless: true },
  qianfan: { fullLabel: 'Baidu Qianfan (paid, needs cn real-name)', url: 'https://console.bce.baidu.com/qianfan/overview', keyless: false },
  volcengine: { fullLabel: 'Volcengine Ark (free daily, needs cn real-name)', url: 'https://console.volcengine.com/ark', keyless: false },
};

function getProviderDirectoryEntry(platform) {
  const key = String(platform || '').trim().toLowerCase();
  const entry = PROVIDER_DIRECTORY[key];
  if (!entry) {
    return {
      fullLabel: String(platform || ''),
      shortName: String(platform || ''),
      hint: '',
      url: '',
      keyless: false,
    };
  }
  const fullLabel = entry.fullLabel || String(platform || '');
  const m = fullLabel.match(/^([^(]+?)\s*\(([^)]+)\)\s*$/);
  const shortName = m ? m[1].trim() : fullLabel.trim();
  const hint = m ? m[2].trim() : '';
  return {
    fullLabel,
    shortName,
    hint,
    url: entry.url || '',
    keyless: Boolean(entry.keyless),
  };
}

function slugifyGroupPart(s) {
  const raw = String(s || '');
  const slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/g, '');
  if (slug) return slug;
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
}

function hostOfUrl(u) {
  const raw = String(u || '').trim();
  if (!raw) return '';
  try {
    return new URL(raw).hostname || '';
  } catch {
    return '';
  }
}

function originOfUrl(u) {
  const raw = String(u || '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

function buildCustomGroupResolver(db) {
  const byKeyId = new Map();
  const byEndpointScope = new Map();
  const byModelDbId = new Map();
  const customModelToProviderKey = new Map();
  const groupMeta = new Map();

  const makeCustomInfo = (providerKey, providerLabel, endpointHost, endpointUrl) => ({
    providerKey,
    rawPlatform: 'custom',
    isCustom: true,
    providerLabel,
    endpointHost: endpointHost || '',
    endpointUrl: endpointUrl || '',
  });

  const deriveGroupForKey = (baseUrl, groupLabel, label) => {
    const endpointScope = normalizeBaseUrl(baseUrl || '');
    const grp = String(groupLabel || '').trim();
    const keyLbl = String(label || '').trim();
    const host = endpointScope ? hostOfUrl(endpointScope) : '';
    const origin = endpointScope ? originOfUrl(endpointScope) : '';
    let providerKey;
    let providerLabel;
    if (grp) {
      providerKey = `custom:group:${slugifyGroupPart(grp)}`;
      providerLabel = grp;
    } else if (endpointScope) {
      providerKey = `custom:ep:${slugifyGroupPart(endpointScope.replace(/^https?:\/\//i, ''))}`;
      providerLabel = (keyLbl && keyLbl.toLowerCase() !== 'custom') ? keyLbl : (host || endpointScope);
    } else {
      providerKey = 'custom';
      providerLabel = 'Custom';
    }
    let meta = groupMeta.get(providerKey);
    if (!meta) {
      meta = makeCustomInfo(providerKey, providerLabel, host, origin);
      groupMeta.set(providerKey, meta);
    } else {
      if (!meta.endpointHost && host) meta.endpointHost = host;
      if (!meta.endpointUrl && origin) meta.endpointUrl = origin;
    }
    return { endpointScope, info: meta };
  };

  if (db) {
    try {
      const keyCols = getTableColumns(db, 'api_keys');
      if (keyCols.has('platform')) {
        const selId = keyCols.has('id') ? 'id' : 'NULL AS id';
        const selLabel = keyCols.has('label') ? "COALESCE(label, '') AS label" : "'' AS label";
        const selBaseUrl = keyCols.has('base_url') ? "COALESCE(base_url, '') AS base_url" : "'' AS base_url";
        const selGroupLabel = keyCols.has('group_label') ? "COALESCE(group_label, '') AS group_label" : "'' AS group_label";
        const selEnabled = keyCols.has('enabled') ? 'COALESCE(enabled, 0) AS enabled' : '1 AS enabled';
        const selStatus = keyCols.has('status') ? "LOWER(COALESCE(status, '')) AS status" : "'' AS status";
        const selDailyReqCap = keyCols.has('daily_request_cap') ? 'COALESCE(daily_request_cap, 0) AS daily_request_cap' : '0 AS daily_request_cap';
        const selDailyTokCap = keyCols.has('daily_token_cap') ? 'COALESCE(daily_token_cap, 0) AS daily_token_cap' : '0 AS daily_token_cap';
        const rows = db.prepare(`
          SELECT ${selId}, ${selLabel}, ${selBaseUrl}, ${selGroupLabel}, ${selEnabled}, ${selStatus}, ${selDailyReqCap}, ${selDailyTokCap}
          FROM api_keys
          WHERE platform = 'custom'
        `).all();
        for (const k of rows) {
          const { endpointScope, info } = deriveGroupForKey(k.base_url, k.group_label, k.label);
          if (k.id != null) byKeyId.set(Number(k.id), info);
          if (endpointScope && !byEndpointScope.has(endpointScope)) {
            byEndpointScope.set(endpointScope, info);
          }
        }
      }
    } catch {}

    try {
      const modelCols = getTableColumns(db, 'models');
      if (modelCols.has('platform') && modelCols.has('model_id')) {
        const selId = modelCols.has('id') ? 'id' : 'NULL AS id';
        const selScope = modelCols.has('endpoint_scope') ? "COALESCE(endpoint_scope, '') AS endpoint_scope" : "'' AS endpoint_scope";
        const selKeyId = modelCols.has('key_id') ? 'key_id' : 'NULL AS key_id';
        const rows = db.prepare(`
          SELECT ${selId}, model_id, ${selScope}, ${selKeyId}
          FROM models
          WHERE platform = 'custom'
        `).all();
        for (const m of rows) {
          const info = resolveForModel('custom', m.endpoint_scope, m.key_id);
          if (m.id != null) byModelDbId.set(Number(m.id), info);
          if (m.model_id && !customModelToProviderKey.has(String(m.model_id))) {
            customModelToProviderKey.set(String(m.model_id), info.providerKey);
          }
        }
      }
    } catch {}
  }

  function resolveForModel(platform, endpointScope, keyId) {
    const rawPlatform = String(platform || '');
    if (rawPlatform !== 'custom') {
      const dir = getProviderDirectoryEntry(rawPlatform);
      return {
        providerKey: rawPlatform,
        rawPlatform,
        isCustom: false,
        providerLabel: dir.shortName || rawPlatform,
        endpointHost: '',
        endpointUrl: '',
        ...dir,
      };
    }
    const normScope = normalizeBaseUrl(endpointScope || '');
    if (normScope && byEndpointScope.has(normScope)) {
      return byEndpointScope.get(normScope);
    }
    if (keyId != null && byKeyId.has(Number(keyId))) {
      return byKeyId.get(Number(keyId));
    }
    if (normScope) {
      const synthKey = `custom:ep:${slugifyGroupPart(normScope.replace(/^https?:\/\//i, ''))}`;
      const existing = groupMeta.get(synthKey);
      if (existing) return existing;
      const host = hostOfUrl(normScope);
      const origin = originOfUrl(normScope);
      const info = makeCustomInfo(synthKey, host || normScope, host, origin);
      groupMeta.set(synthKey, info);
      return info;
    }
    return makeCustomInfo('custom', 'Custom', '', '');
  }

  function resolveForKey(platform, keyId, baseUrl, groupLabel, label) {
    const rawPlatform = String(platform || '');
    if (rawPlatform !== 'custom') {
      const dir = getProviderDirectoryEntry(rawPlatform);
      return {
        providerKey: rawPlatform,
        rawPlatform,
        isCustom: false,
        providerLabel: dir.shortName || rawPlatform,
        endpointHost: '',
        endpointUrl: '',
        ...dir,
      };
    }
    if (keyId != null && byKeyId.has(Number(keyId))) {
      return byKeyId.get(Number(keyId));
    }
    const normScope = normalizeBaseUrl(baseUrl || '');
    if (normScope && byEndpointScope.has(normScope)) {
      return byEndpointScope.get(normScope);
    }
    const { info } = deriveGroupForKey(baseUrl, groupLabel, label);
    return info;
  }

  function resolveForHistoricalRow(platform, keyId, modelDbId, modelId) {
    const rawPlatform = String(platform || '');
    if (rawPlatform !== 'custom') return rawPlatform;
    if (keyId != null && byKeyId.has(Number(keyId))) {
      return byKeyId.get(Number(keyId)).providerKey;
    }
    if (modelDbId != null && byModelDbId.has(Number(modelDbId))) {
      return byModelDbId.get(Number(modelDbId)).providerKey;
    }
    if (modelId && customModelToProviderKey.has(String(modelId))) {
      return customModelToProviderKey.get(String(modelId));
    }
    return 'custom';
  }

  return {
    byKeyId,
    byEndpointScope,
    byModelDbId,
    customModelToProviderKey,
    groupMeta,
    resolveForModel,
    resolveForKey,
    resolveForHistoricalRow,
  };
}

function getProviderSources() {
  try {
    if (fs.existsSync(PROVIDER_SOURCES_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(PROVIDER_SOURCES_PATH, 'utf-8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    }
  } catch {}
  return {};
}

function saveProviderSources(sources) {
  writeFileAtomicSync(PROVIDER_SOURCES_PATH, JSON.stringify(sources, null, 2));
}

function isBlockedIpv4(ip) {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a >= 224) return true; // multicast & reserved 224.0.0.0/4+
  return false;
}

function isBlockedIpv6(rawIp) {
  const ip = String(rawIp || '').toLowerCase().split('%')[0];
  if (!ip) return true;
  if (ip === '::' || ip === '::1') return true;
  // IPv4-mapped IPv6 dotted-quad form: ::ffff:a.b.c.d
  const v4Dotted = ip.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (v4Dotted) return isBlockedIpv4(v4Dotted[1]);
  // IPv4-mapped IPv6 hex form: ::ffff:7f00:1 (or 0:0:0:0:0:ffff:xxxx:xxxx)
  const v4Hex = ip.match(/^(?:(?:0*:)+|::)ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (v4Hex) {
    const hi = parseInt(v4Hex[1], 16);
    const lo = parseInt(v4Hex[2], 16);
    const v4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
    return isBlockedIpv4(v4);
  }
  const firstHextet = ip.split(':')[0];
  const first = firstHextet ? parseInt(firstHextet, 16) : 0;
  if (Number.isFinite(first)) {
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  }
  return false;
}

function isBlockedIp(addr) {
  const ip = String(addr || '').replace(/^\[|\]$/g, '').trim();
  const ver = net.isIP(ip);
  if (ver === 4) return isBlockedIpv4(ip);
  if (ver === 6) return isBlockedIpv6(ip);
  return true;
}

function isSafeExternalHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  let u;
  try { u = new URL(rawUrl.trim()); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return false;
  }
  if (net.isIP(host)) return !isBlockedIp(host);
  return true;
}

async function assertSafeExternalUrl(rawUrl) {
  if (!isSafeExternalHttpUrl(rawUrl)) {
    throw new Error('URL non valido o non consentito');
  }
  const u = new URL(rawUrl.trim());
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    if (isBlockedIp(host)) throw new Error('Indirizzo IP non consentito');
    return u;
  }
  let records;
  try {
    records = await dns.promises.lookup(host, { all: true });
  } catch {
    throw new Error('Impossibile risolvere l\'host richiesto');
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('Host senza record DNS validi');
  }
  for (const rec of records) {
    if (!rec?.address || isBlockedIp(rec.address)) {
      throw new Error('Indirizzo di destinazione bloccato');
    }
  }
  return u;
}

const EDITABLE_LIMIT_FIELDS = new Set([
  'rpmLimit', 'rpdLimit', 'tpmLimit', 'tpdLimit', 'contextWindow', 'supportsTools', 'supportsVision',
]);
const RESETTABLE_LIMIT_FIELDS = new Set([...EDITABLE_LIMIT_FIELDS, 'monthlyTokenBudget']);

function resolveFreeLlmEncryptionKey(envObj = process.env, dbPath = DB_PATH) {
  const isHex64 = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v.trim());
  if (isHex64(envObj?.ENCRYPTION_KEY)) {
    return envObj.ENCRYPTION_KEY.trim().toLowerCase();
  }
  if (isHex64(envObj?.SESSION_SECRET)) {
    return envObj.SESSION_SECRET.trim().toLowerCase();
  }
  if (envObj?.NODE_ENV !== 'production' && dbPath) {
    try {
      const keyFile = path.join(path.dirname(dbPath), '.encryption-key');
      if (fs.existsSync(keyFile)) {
        const raw = fs.readFileSync(keyFile, 'utf8').trim();
        if (isHex64(raw)) return raw.toLowerCase();
      }
    } catch {}
  }
  return null;
}

function decryptStoredApiKey(row, keyHex) {
  if (!row || typeof row !== 'object') {
    throw new Error('Riga chiave API non valida per la decifratura');
  }
  if (typeof keyHex !== 'string' || !/^[0-9a-f]{64}$/i.test(keyHex)) {
    throw new Error('Chiave di cifratura non valida (richiesti 64 caratteri hex)');
  }
  const { encrypted_key: encryptedKey, iv, auth_tag: authTag } = row;
  if (typeof encryptedKey !== 'string' || !encryptedKey || typeof iv !== 'string' || !iv || typeof authTag !== 'string' || !authTag) {
    throw new Error('Campi crittografici mancanti sulla chiave API');
  }
  const keyBuf = Buffer.from(keyHex, 'hex');
  const ivBuf = Buffer.from(iv, 'hex');
  const tagBuf = Buffer.from(authTag, 'hex');
  if (keyBuf.length !== 32) {
    throw new Error('Lunghezza chiave di cifratura non valida');
  }
  if (ivBuf.length === 0) {
    throw new Error('IV non valido per la decifratura');
  }
  if (tagBuf.length !== 16) {
    throw new Error('Auth tag AES-GCM non valido (richiesti 16 byte)');
  }
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, ivBuf);
    decipher.setAuthTag(tagBuf);
    let decrypted = decipher.update(encryptedKey, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    if (!decrypted) {
      throw new Error('Valore decifrato vuoto');
    }
    return decrypted;
  } catch {
    throw new Error('Decifratura chiave API fallita (chiave di cifratura o tag non corrispondenti)');
  }
}

function normalizeMonthlyBudgetPatchValue(rawValue) {
  if (typeof rawValue !== 'string') {
    return { error: 'Campo `monthlyTokenBudget` deve essere una stringa (usa "" per rimuovere il tetto mensile)' };
  }
  const trimmed = rawValue.trim();
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return { error: 'Campo `monthlyTokenBudget` contiene caratteri non validi' };
  }
  if (trimmed.length > 80) {
    return { error: 'Campo `monthlyTokenBudget` non può superare 80 caratteri' };
  }
  if (trimmed === '') {
    return { value: '' };
  }
  if (/^\d[\d,_ ]*$/.test(trimmed)) {
    const n = Number(trimmed.replace(/[,_ ]/g, ''));
    if (!Number.isFinite(n) || n <= 0) {
      return { error: 'Campo `monthlyTokenBudget` deve essere maggiore di 0 oppure vuoto' };
    }
    const short = (x) => String(parseFloat(x.toFixed(3)));
    const normalized = n >= 1_000_000 ? `${short(n / 1_000_000)}M` : `${short(n / 1_000)}K`;
    return { value: normalized };
  }
  return { value: trimmed };
}

function sanitizeModelPatchPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'Payload non valido' };
  }
  const patch = {};
  if (Object.prototype.hasOwnProperty.call(raw, 'enabled')) {
    if (typeof raw.enabled !== 'boolean') return { error: 'Campo `enabled` deve essere boolean' };
    patch.enabled = raw.enabled;
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'fallbackEnabled')) {
    if (typeof raw.fallbackEnabled !== 'boolean') return { error: 'Campo `fallbackEnabled` deve essere boolean' };
    patch.fallbackEnabled = raw.fallbackEnabled;
  }
  for (const field of ['rpmLimit', 'rpdLimit', 'tpmLimit', 'tpdLimit', 'contextWindow']) {
    if (!Object.prototype.hasOwnProperty.call(raw, field)) continue;
    const v = raw[field];
    if (v === null) {
      patch[field] = null;
    } else if (typeof v === 'number' && Number.isInteger(v) && v > 0) {
      patch[field] = v;
    } else {
      return { error: `Campo \`${field}\` deve essere un intero positivo o null` };
    }
  }
  for (const field of ['supportsTools', 'supportsVision']) {
    if (!Object.prototype.hasOwnProperty.call(raw, field)) continue;
    if (typeof raw[field] !== 'boolean') return { error: `Campo \`${field}\` deve essere boolean` };
    patch[field] = raw[field];
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'monthlyTokenBudget')) {
    const normalized = normalizeMonthlyBudgetPatchValue(raw.monthlyTokenBudget);
    if (normalized.error) return { error: normalized.error };
    patch.monthlyTokenBudget = normalized.value;
  }
  if (Object.keys(patch).length === 0) {
    return { error: 'Nessun campo valido da aggiornare' };
  }
  return { patch };
}

function sanitizeCreateModelPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'Payload non valido' };
  }
  const platform = typeof raw.platform === 'string' ? raw.platform.trim().toLowerCase() : '';
  if (!platform || platform.length > 50) {
    return { error: 'Campo `platform` obbligatorio (1-50 caratteri)' };
  }
  const modelId = typeof raw.modelId === 'string' ? raw.modelId.trim() : '';
  if (!modelId || modelId.length > 200) {
    return { error: 'Campo `modelId` obbligatorio (1-200 caratteri)' };
  }
  const payload = { platform, modelId };

  if (raw.displayName !== undefined && raw.displayName !== null) {
    if (typeof raw.displayName !== 'string') {
      return { error: 'Campo `displayName` deve essere una stringa' };
    }
    const displayName = raw.displayName.trim();
    if (displayName.length > 200) {
      return { error: 'Campo `displayName` non può superare 200 caratteri' };
    }
    if (displayName) payload.displayName = displayName;
  }

  for (const field of ['contextWindow', 'rpmLimit', 'rpdLimit', 'tpmLimit', 'tpdLimit']) {
    if (!Object.prototype.hasOwnProperty.call(raw, field)) continue;
    const v = raw[field];
    if (v === undefined || v === '') continue;
    if (v === null) {
      payload[field] = null;
    } else if (typeof v === 'number' && Number.isInteger(v) && v > 0) {
      payload[field] = v;
    } else {
      return { error: `Campo \`${field}\` deve essere un intero positivo o null` };
    }
  }

  if (raw.monthlyTokenBudget !== undefined && raw.monthlyTokenBudget !== null) {
    if (typeof raw.monthlyTokenBudget !== 'string') {
      return { error: 'Campo `monthlyTokenBudget` deve essere una stringa' };
    }
    const budget = raw.monthlyTokenBudget.trim();
    if (budget.length > 80) {
      return { error: 'Campo `monthlyTokenBudget` non può superare 80 caratteri' };
    }
    if (budget) payload.monthlyTokenBudget = budget;
  }

  if (Object.prototype.hasOwnProperty.call(raw, 'supportsTools') && raw.supportsTools !== undefined) {
    if (typeof raw.supportsTools !== 'boolean') {
      return { error: 'Campo `supportsTools` deve essere boolean' };
    }
    payload.supportsTools = raw.supportsTools;
  } else {
    payload.supportsTools = true;
  }

  if (Object.prototype.hasOwnProperty.call(raw, 'supportsVision') && raw.supportsVision !== undefined) {
    if (typeof raw.supportsVision !== 'boolean') {
      return { error: 'Campo `supportsVision` deve essere boolean' };
    }
    payload.supportsVision = raw.supportsVision;
  } else {
    payload.supportsVision = false;
  }

  const hasKeyId = Object.prototype.hasOwnProperty.call(raw, 'keyId') && raw.keyId !== undefined && raw.keyId !== null && raw.keyId !== '';
  if (platform === 'custom') {
    if (!hasKeyId || typeof raw.keyId !== 'number' || !Number.isInteger(raw.keyId) || raw.keyId <= 0) {
      return { error: 'Seleziona una chiave endpoint personalizzata.' };
    }
    payload.keyId = raw.keyId;
  } else if (hasKeyId) {
    return { error: 'Il campo keyId è consentito solo per provider custom.' };
  }

  return { payload };
}

export function computeLimitsInventory(db, sourcesMap = getProviderSources()) {
  const empty = {
    providers: [],
    modelsForDropdown: [],
    summary: {
      totalProviders: 0,
      activeKeyProviders: 0,
      disabledKeyProviders: 0,
      missingKeyProviders: 0,
      totalModels: 0,
      disabledModels: 0,
      missingLimitsModels: 0,
      overrideModels: 0,
      dropdownModelsCount: 0,
    },
  };
  if (!db) return empty;
  const modelCols = getTableColumns(db, 'models');
  if (!modelCols.has('id') || !modelCols.has('platform') || !modelCols.has('model_id')) return empty;

  const customResolver = buildCustomGroupResolver(db);
  const keyCols = getTableColumns(db, 'api_keys');
  const hasApiKeysTable = keyCols.has('platform');
  const keyStatsByProviderKey = new Map();
  const keysByProviderKey = new Map();
  const providerMetaByKey = new Map();
  if (hasApiKeysTable) {
    try {
      const selKeyId = keyCols.has('id') ? 'id' : 'NULL AS id';
      const selKeyLabel = keyCols.has('label') ? "COALESCE(label, '') AS label" : "'' AS label";
      const selKeyBaseUrl = keyCols.has('base_url') ? "COALESCE(base_url, '') AS base_url" : "'' AS base_url";
      const selKeyGroupLabel = keyCols.has('group_label') ? "COALESCE(group_label, '') AS group_label" : "'' AS group_label";
      const selKeyEnabled = keyCols.has('enabled') ? 'COALESCE(enabled, 0) AS enabled' : '1 AS enabled';
      const selKeyStatus = keyCols.has('status') ? "LOWER(COALESCE(status, '')) AS status" : "'' AS status";
      const selKeyHasProxy = keyCols.has('proxy_encrypted')
        ? "CASE WHEN proxy_encrypted IS NOT NULL AND proxy_encrypted <> '' THEN 1 ELSE 0 END AS has_proxy"
        : '0 AS has_proxy';
      const keyRows = db.prepare(`SELECT ${selKeyId}, platform, ${selKeyLabel}, ${selKeyBaseUrl}, ${selKeyGroupLabel}, ${selKeyEnabled}, ${selKeyStatus}, ${selKeyHasProxy} FROM api_keys`).all();
      for (const kr of keyRows) {
        const resolved = customResolver.resolveForKey(kr.platform, kr.id, kr.base_url, kr.group_label, kr.label);
        const pk = resolved.providerKey;
        if (!providerMetaByKey.has(pk)) providerMetaByKey.set(pk, resolved);
        const isActive = Number(kr.enabled) === 1 && String(kr.status) !== 'invalid';
        const st = keyStatsByProviderKey.get(pk) || { totalKeys: 0, activeKeys: 0 };
        st.totalKeys += 1;
        if (isActive) {
          st.activeKeys += 1;
        }
        keyStatsByProviderKey.set(pk, st);
        if (!keysByProviderKey.has(pk)) keysByProviderKey.set(pk, []);
        keysByProviderKey.get(pk).push({
          id: Number(kr.id),
          label: String(kr.label || ''),
          baseUrl: String(kr.base_url || ''),
          hasProxy: Boolean(kr.has_proxy),
          status: String(kr.status || ''),
          enabled: Number(kr.enabled) === 1,
          isActive,
        });
      }
    } catch {}
  }

  let hasChainTable = false;
  const inChainModelDbIds = new Set();
  try {
    let activeProfileId = null;
    let hasActiveProfile = false;
    const settingsCols = getTableColumns(db, 'settings');
    const profilesCols = getTableColumns(db, 'profiles');
    if (settingsCols.has('key') && settingsCols.has('value') && profilesCols.has('id')) {
      const settingRow = db.prepare("SELECT value FROM settings WHERE key = 'active_profile_id'").get();
      activeProfileId = settingRow ? (parseInt(settingRow.value, 10) || null) : null;
      if (activeProfileId) {
        hasActiveProfile = Boolean(db.prepare('SELECT id FROM profiles WHERE id = ?').get(activeProfileId));
      }
    }
    const pmCols = getTableColumns(db, 'profile_models');
    const fcCols = getTableColumns(db, 'fallback_config');
    if (hasActiveProfile && pmCols.has('profile_id') && pmCols.has('model_db_id') && pmCols.has('enabled')) {
      hasChainTable = true;
      for (const cr of db.prepare('SELECT model_db_id FROM profile_models WHERE profile_id = ? AND enabled = 1').all(activeProfileId)) {
        inChainModelDbIds.add(Number(cr.model_db_id));
      }
    } else if (fcCols.has('model_db_id') && fcCols.has('enabled')) {
      hasChainTable = true;
      for (const cr of db.prepare('SELECT model_db_id FROM fallback_config WHERE enabled = 1').all()) {
        inChainModelDbIds.add(Number(cr.model_db_id));
      }
    }
  } catch {}

  const retiredKeys = new Set();
  try {
    const tombCols = getTableColumns(db, 'catalog_model_tombstones');
    if (tombCols.has('platform') && tombCols.has('model_id') && tombCols.has('source')) {
      const whereKind = tombCols.has('kind') ? "kind = 'chat' AND " : '';
      for (const tr of db.prepare(`SELECT platform, model_id FROM catalog_model_tombstones WHERE ${whereKind}source = 'upstream_eol'`).all()) {
        retiredKeys.add(`${tr.platform}\0${tr.model_id}`);
      }
    }
  } catch {}

  const overrideByKey = new Map();
  try {
    const moCols = getTableColumns(db, 'model_overrides');
    if (moCols.has('platform') && moCols.has('model_id') && moCols.has('overrides_json')) {
      for (const r of db.prepare('SELECT platform, model_id, overrides_json FROM model_overrides').all()) {
        overrideByKey.set(`${r.platform}\0${r.model_id}`, r.overrides_json);
      }
    }
  } catch {}

  const cachedCatalogByKey = new Map();
  try {
    const settingsCols = getTableColumns(db, 'settings');
    if (settingsCols.has('key') && settingsCols.has('value')) {
      const catRow = db.prepare("SELECT value FROM settings WHERE key = 'catalog_applied_json'").get();
      if (catRow?.value) {
        const parsedCat = JSON.parse(String(catRow.value));
        if (parsedCat && Array.isArray(parsedCat.models)) {
          for (const cm of parsedCat.models) {
            if (!cm || !cm.platform || !cm.modelId) continue;
            cachedCatalogByKey.set(`${cm.platform}\0${cm.modelId}`, {
              rpmLimit: cm.rpmLimit ?? null,
              rpdLimit: cm.rpdLimit ?? null,
              tpmLimit: cm.tpmLimit ?? null,
              tpdLimit: cm.tpdLimit ?? null,
              contextWindow: cm.contextWindow ?? null,
              supportsTools: cm.supportsTools !== undefined ? Boolean(cm.supportsTools) : undefined,
              supportsVision: cm.supportsVision !== undefined ? Boolean(cm.supportsVision) : undefined,
              monthlyTokenBudget: cm.monthlyTokenBudget != null ? String(cm.monthlyTokenBudget) : '',
            });
          }
        }
      }
    }
  } catch {}

  const selDisplay = modelCols.has('display_name') ? 'display_name' : 'model_id AS display_name';
  const selBudget = modelCols.has('monthly_token_budget') ? 'monthly_token_budget' : "'' AS monthly_token_budget";
  const selSize = modelCols.has('size_label') ? "COALESCE(size_label, '') AS size_label" : "'' AS size_label";
  const selContext = modelCols.has('context_window') ? 'context_window' : 'NULL AS context_window';
  const selVision = modelCols.has('supports_vision') ? 'COALESCE(supports_vision, 0) AS supports_vision' : '0 AS supports_vision';
  const selTools = modelCols.has('supports_tools') ? 'COALESCE(supports_tools, 0) AS supports_tools' : '0 AS supports_tools';
  const selRpm = modelCols.has('rpm_limit') ? 'rpm_limit' : 'NULL AS rpm_limit';
  const selRpd = modelCols.has('rpd_limit') ? 'rpd_limit' : 'NULL AS rpd_limit';
  const selTpm = modelCols.has('tpm_limit') ? 'tpm_limit' : 'NULL AS tpm_limit';
  const selTpd = modelCols.has('tpd_limit') ? 'tpd_limit' : 'NULL AS tpd_limit';
  const selOverrides = modelCols.has('overrides_json') ? "COALESCE(overrides_json, '{}') AS overrides_json" : "'{}' AS overrides_json";
  const selEndpointScope = modelCols.has('endpoint_scope') ? "COALESCE(endpoint_scope, '') AS endpoint_scope" : "'' AS endpoint_scope";
  const selModelKeyId = modelCols.has('key_id') ? 'key_id' : 'NULL AS key_id';
  const selSource = modelCols.has('source') ? "COALESCE(source, 'catalog') AS source" : "'catalog' AS source";
  const whereEnabled = modelCols.has('enabled') ? 'enabled = 1' : '1 = 1';

  let rows = [];
  try {
    rows = db.prepare(`
      SELECT id, platform, model_id, ${selDisplay}, ${selBudget}, ${selSize},
             ${selContext}, ${selVision}, ${selTools}, ${selRpm}, ${selRpd}, ${selTpm}, ${selTpd},
             ${selOverrides}, ${selEndpointScope}, ${selModelKeyId}, ${selSource}
      FROM models
      WHERE ${whereEnabled}
      ORDER BY platform ASC, display_name ASC
    `).all();
  } catch {
    return empty;
  }

  // Disabled models + tombstones merged with same semantics as computeDisabledModels
  const disabledMerged = new Map();
  if (modelCols.has('enabled')) {
    try {
      const disabledRows = db.prepare(`
        SELECT id AS model_db_id, platform, model_id, ${selDisplay}, ${selSize},
               ${selContext}, ${selEndpointScope}, ${selModelKeyId}, ${selSource}
        FROM models
        WHERE enabled = 0
        ORDER BY platform ASC, model_id ASC
      `).all();
      for (const dr of disabledRows) {
        const rawPlatform = String(dr.platform);
        const modelId = String(dr.model_id);
        const resolved = customResolver.resolveForModel(rawPlatform, dr.endpoint_scope, dr.key_id);
        if (!providerMetaByKey.has(resolved.providerKey)) providerMetaByKey.set(resolved.providerKey, resolved);
        const key = `${rawPlatform}\0${modelId}`;
        disabledMerged.set(key, {
          modelDbId: dr.model_db_id != null ? Number(dr.model_db_id) : null,
          platform: rawPlatform,
          providerKey: resolved.providerKey,
          modelId,
          displayName: String(dr.display_name || modelId),
          sizeLabel: dr.size_label ? String(dr.size_label) : null,
          contextWindow: dr.context_window != null ? Number(dr.context_window) : null,
          category: 'catalogDisabled',
          source: dr.source ? String(dr.source) : 'catalog',
          reason: null,
          catalogAck: false,
          tombstonedAt: null,
          presentInModelsTable: true,
        });
      }
    } catch {}
  }

  try {
    const tombCols = getTableColumns(db, 'catalog_model_tombstones');
    if (tombCols.has('platform') && tombCols.has('model_id')) {
      const whereKind = tombCols.has('kind') ? "WHERE kind = 'chat'" : '';
      const selTombSource = tombCols.has('source') ? 'source' : "'user' AS source";
      const selTombReason = tombCols.has('reason') ? 'reason' : 'NULL AS reason';
      const selTombAck = tombCols.has('catalog_ack') ? 'catalog_ack' : '0 AS catalog_ack';
      const selTombCreated = tombCols.has('created_at') ? 'created_at' : 'NULL AS created_at';
      const tombRows = db.prepare(`
        SELECT platform, model_id, ${selTombSource}, ${selTombReason}, ${selTombAck}, ${selTombCreated}
        FROM catalog_model_tombstones
        ${whereKind}
      `).all();
      for (const tr of tombRows) {
        const rawPlatform = String(tr.platform);
        const modelId = String(tr.model_id);
        const key = `${rawPlatform}\0${modelId}`;
        const source = tr.source ? String(tr.source) : 'user';
        const category = source === 'upstream_eol' ? 'retiredUpstream' : 'userDeleted';
        const prev = disabledMerged.get(key);
        const resolved = prev
          ? null
          : customResolver.resolveForModel(rawPlatform, '', null);
        const providerKey = prev?.providerKey || resolved.providerKey;
        if (resolved && !providerMetaByKey.has(providerKey)) providerMetaByKey.set(providerKey, resolved);
        disabledMerged.set(key, {
          modelDbId: prev?.modelDbId ?? null,
          platform: rawPlatform,
          providerKey,
          modelId,
          displayName: prev?.displayName || modelId,
          sizeLabel: prev?.sizeLabel || null,
          contextWindow: prev?.contextWindow ?? null,
          category,
          source,
          reason: tr.reason ? String(tr.reason).trim() || null : null,
          catalogAck: Boolean(Number(tr.catalog_ack ?? 0)),
          tombstonedAt: tr.created_at ? String(tr.created_at) : null,
          presentInModelsTable: Boolean(prev?.presentInModelsTable),
        });
      }
    }
  } catch {}

  const disabledByProviderKey = new Map();
  const catRank = { retiredUpstream: 0, catalogDisabled: 1, userDeleted: 2 };
  for (const item of disabledMerged.values()) {
    const pk = item.providerKey;
    if (!disabledByProviderKey.has(pk)) disabledByProviderKey.set(pk, []);
    disabledByProviderKey.get(pk).push(item);
  }
  for (const list of disabledByProviderKey.values()) {
    list.sort((a, b) =>
      (catRank[a.category] ?? 9) - (catRank[b.category] ?? 9)
      || String(a.displayName || a.modelId).localeCompare(String(b.displayName || b.modelId)));
  }

  const byProviderKey = new Map();
  const dropdownSet = new Set();
  for (const r of rows) {
    const rawPlatform = String(r.platform);
    const modelId = String(r.model_id);
    const modelDbId = Number(r.id);
    const resolved = customResolver.resolveForModel(rawPlatform, r.endpoint_scope, r.key_id);
    const providerKey = resolved.providerKey;
    if (!providerMetaByKey.has(providerKey)) providerMetaByKey.set(providerKey, resolved);
    const keyStats = keyStatsByProviderKey.get(providerKey) || { totalKeys: 0, activeKeys: 0 };
    const isRetired = retiredKeys.has(`${rawPlatform}\0${modelId}`);
    const inChain = hasChainTable ? inChainModelDbIds.has(modelDbId) : true;
    const rawOv = overrideByKey.get(`${rawPlatform}\0${modelId}`) ?? r.overrides_json;
    const { overrideFields, catalogDefaults } = parseOverrideDetails(rawOv);
    const sourceStr = String(r.source || 'catalog');
    const isCatalogManaged = sourceStr !== 'user' && rawPlatform !== 'custom' && r.key_id == null;
    const mergedCatalogDefaults = { ...catalogDefaults };
    if (isCatalogManaged) {
      const cached = cachedCatalogByKey.get(`${rawPlatform}\0${modelId}`);
      if (cached) {
        for (const f of overrideFields) {
          if (
            RESETTABLE_LIMIT_FIELDS.has(f)
            && !Object.prototype.hasOwnProperty.call(mergedCatalogDefaults, f)
            && cached[f] !== undefined
          ) {
            mergedCatalogDefaults[f] = cached[f];
          }
        }
      }
    }
    const resettableFields = isCatalogManaged
      ? overrideFields.filter((f) => RESETTABLE_LIMIT_FIELDS.has(f) && Object.prototype.hasOwnProperty.call(mergedCatalogDefaults, f))
      : [];
    const modelItem = {
      modelDbId,
      platform: rawPlatform,
      providerKey,
      providerLabel: resolved.providerLabel,
      isCustom: resolved.isCustom,
      endpointHost: resolved.endpointHost || '',
      modelId,
      displayName: String(r.display_name || modelId),
      sizeLabel: String(r.size_label || ''),
      monthlyTokenBudget: String(r.monthly_token_budget || ''),
      source: sourceStr,
      isCatalogManaged,
      rpmLimit: r.rpm_limit != null ? Number(r.rpm_limit) : null,
      rpdLimit: r.rpd_limit != null ? Number(r.rpd_limit) : null,
      tpmLimit: r.tpm_limit != null ? Number(r.tpm_limit) : null,
      tpdLimit: r.tpd_limit != null ? Number(r.tpd_limit) : null,
      contextWindow: r.context_window != null ? Number(r.context_window) : null,
      supportsTools: Boolean(r.supports_tools),
      supportsVision: Boolean(r.supports_vision),
      inChain,
      isRetired,
      overrideFields,
      catalogDefaults: mergedCatalogDefaults,
      resettableFields,
    };
    if (!byProviderKey.has(providerKey)) byProviderKey.set(providerKey, []);
    byProviderKey.get(providerKey).push(modelItem);

    // Extractor dropdown: ONLY servable models (active valid key, enabled in active chain, not EOL-retired)
    const hasServableKey = hasApiKeysTable ? keyStats.activeKeys > 0 : true;
    if (hasServableKey && inChain && !isRetired) {
      dropdownSet.add(modelId);
    }
  }

  // Ensure any providerKey with activeKeys > 0 is included even with 0 active models
  for (const [pk, st] of keyStatsByProviderKey.entries()) {
    if (st.activeKeys > 0 && !byProviderKey.has(pk)) {
      byProviderKey.set(pk, []);
    }
  }

  const statusOrder = { active: 0, disabled: 1, missing: 2 };
  const providers = Array.from(byProviderKey.entries()).map(([providerKey, models]) => {
    const meta = providerMetaByKey.get(providerKey) || customResolver.resolveForModel(providerKey, '', null);
    const rawPlatform = meta.rawPlatform || providerKey;
    const isCustom = Boolean(meta.isCustom);
    const endpointHost = meta.endpointHost || '';
    const endpointUrl = meta.endpointUrl || '';
    let providerLabel;
    let providerFullLabel;
    let providerHint;
    let apiKeyUrl;
    let isKeyless = false;
    if (isCustom) {
      providerLabel = meta.providerLabel || 'Custom';
      providerFullLabel = endpointHost ? `${providerLabel} (Custom · ${endpointHost})` : `${providerLabel} (Custom)`;
      providerHint = endpointHost ? `Endpoint custom: ${endpointHost}` : 'Provider custom OpenAI-compatibile';
      apiKeyUrl = isSafeExternalHttpUrl(endpointUrl) ? endpointUrl : '';
      isKeyless = false;
    } else {
      const dir = getProviderDirectoryEntry(rawPlatform);
      providerLabel = dir.shortName || rawPlatform;
      providerFullLabel = dir.fullLabel || rawPlatform;
      providerHint = dir.hint || '';
      apiKeyUrl = dir.url || '';
      isKeyless = Boolean(dir.keyless);
    }
    const keyStats = keyStatsByProviderKey.get(providerKey) || { totalKeys: 0, activeKeys: 0 };
    const keyStatus = keyStats.activeKeys > 0
      ? 'active'
      : keyStats.totalKeys > 0
        ? 'disabled'
        : 'missing';
    const disabledModels = disabledByProviderKey.get(providerKey) || [];
    const missingLimitsCount = models.filter(
      (m) => m.rpmLimit == null && m.rpdLimit == null && m.tpmLimit == null && m.tpdLimit == null,
    ).length;
    const overrideCount = models.filter((m) => m.overrideFields.length > 0).length;
    const src = sourcesMap[providerKey] ?? (providerKey === 'custom' ? sourcesMap.custom : undefined);
    const savedUrls = normalizeSavedUrls(src);
    const savedManualText = typeof src?.manualText === 'string' ? src.manualText : '';
    return {
      platform: providerKey,
      rawPlatform,
      providerKey,
      providerLabel,
      providerFullLabel,
      providerHint,
      apiKeyUrl,
      isKeyless,
      isCustom,
      endpointHost,
      endpointUrl,
      keyStatus,
      totalKeys: keyStats.totalKeys,
      activeKeys: keyStats.activeKeys,
      hasActiveKey: keyStats.activeKeys > 0,
      keys: keysByProviderKey.get(providerKey) || [],
      modelCount: models.length,
      disabledCount: disabledModels.length,
      missingLimitsCount,
      overrideCount,
      savedUrls,
      savedUrl: savedUrls[0] || '',
      savedUrlUpdatedAt: src?.updatedAt || null,
      savedManualText,
      supportsPublicApi: rawPlatform === 'openrouter' || rawPlatform === 'sambanova',
      models,
      disabledModels,
    };
  }).sort((a, b) => {
    const ordDiff = (statusOrder[a.keyStatus] ?? 9) - (statusOrder[b.keyStatus] ?? 9);
    return ordDiff !== 0 ? ordDiff : a.providerLabel.localeCompare(b.providerLabel) || a.platform.localeCompare(b.platform);
  });

  const modelsForDropdown = Array.from(dropdownSet).sort((a, b) => a.localeCompare(b));
  const summary = {
    totalProviders: providers.length,
    activeKeyProviders: providers.filter((p) => p.keyStatus === 'active').length,
    disabledKeyProviders: providers.filter((p) => p.keyStatus === 'disabled').length,
    missingKeyProviders: providers.filter((p) => p.keyStatus === 'missing').length,
    totalModels: providers.reduce((s, p) => s + p.modelCount, 0),
    disabledModels: providers.reduce((s, p) => s + p.disabledCount, 0),
    missingLimitsModels: providers.reduce((s, p) => s + p.missingLimitsCount, 0),
    overrideModels: providers.reduce((s, p) => s + p.overrideCount, 0),
    dropdownModelsCount: modelsForDropdown.length,
  };

  return { providers, modelsForDropdown, summary };
}

const NON_DISCOVERABLE_PLATFORMS = new Set([
  'cloudflare', 'aihorde', 'puter', 'hfspaces', 'apify', 'nutrient', 'sail',
  'moondream', 'roboflow', 'elevenlabs', 'speechify', 'rime', 'cartesia',
  'typecast', 'speechflow', 'sttai', 'freetts', 'silvr', 'cloudinary',
  'nyckel', 'apiverve', 'replicavox', 'halx', 'aisense', 'classifierdev',
  'tanod', 'tavily', 'exa', 'firecrawl', 'linkup', 'parallel', 'keenable',
  'outcrawl', 'tinyfish', 'serpapi', 'serpsearch', 'brave',
]);

const VALID_MODEL_KINDS = new Set(['chat', 'embedding', 'image', 'audio', 'transcription', 'video', 'other']);

function classifyDiscoveredModelKind(id, entry = null) {
  if (entry && typeof entry.kind === 'string' && VALID_MODEL_KINDS.has(entry.kind)) {
    return entry.kind;
  }
  if (entry && Array.isArray(entry.supportedGenerationMethods)) {
    const methods = entry.supportedGenerationMethods.map((m) => String(m));
    if (!methods.includes('generateContent')) {
      return methods.includes('embedContent') ? 'embedding' : 'other';
    }
  }
  if (entry && Array.isArray(entry.endpoints)) {
    const eps = entry.endpoints.map((e) => String(e).toLowerCase());
    if (!eps.includes('chat') && !eps.includes('generate')) {
      return eps.includes('embed') ? 'embedding' : 'other';
    }
  }
  const s = String(id || '');
  if (/embed|bge-|text-embedding|jina-embeddings|e5-/i.test(s)) return 'embedding';
  if (/whisper|transcri|stt|asr/i.test(s)) return 'transcription';
  if (/tts|speech|voice|audio-gen/i.test(s)) return 'audio';
  if (/imagen|dall-e|flux|stable-diffusion|sdxl|midjourney|image-gen|diffusion/i.test(s)) return 'image';
  if (/veo|sora|video|kling|runway|luma/i.test(s)) return 'video';
  return 'chat';
}

function parseDiscoveredModelsPayload(rawPlatform, jsonData) {
  const plat = String(rawPlatform || '').toLowerCase();
  const seen = new Set();
  const results = [];
  const pushModel = (item) => {
    const id = String(item?.id || '').trim();
    if (!id || seen.has(id) || results.length >= 500) return;
    seen.add(id);
    results.push({
      id,
      displayName: item.displayName ? String(item.displayName).trim() : null,
      ownedBy: item.ownedBy ? String(item.ownedBy).trim() : null,
      contextWindow: (typeof item.contextWindow === 'number' && Number.isFinite(item.contextWindow) && item.contextWindow > 0)
        ? Math.round(item.contextWindow)
        : null,
      vision: typeof item.vision === 'boolean' ? item.vision : false,
      isFree: typeof item.isFree === 'boolean' ? item.isFree : null,
      priceNote: item.priceNote ? String(item.priceNote).trim() : null,
      kind: VALID_MODEL_KINDS.has(item.kind) ? item.kind : 'chat',
    });
  };

  if (plat === 'google') {
    const list = Array.isArray(jsonData?.models) ? jsonData.models : [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const rawName = String(entry.name || entry.id || '').trim();
      const id = rawName.replace(/^models\//i, '').trim();
      if (!id) continue;
      const kind = classifyDiscoveredModelKind(id, entry);
      const cw = Number(entry.inputTokenLimit ?? entry.context_length ?? entry.contextWindow);
      const vision = kind === 'chat' && /gemini|gemma-3|gemma-4|vision/i.test(id);
      pushModel({
        id,
        displayName: entry.displayName || null,
        ownedBy: 'google',
        contextWindow: Number.isFinite(cw) && cw > 0 ? cw : null,
        vision,
        isFree: null,
        priceNote: null,
        kind,
      });
    }
    return results;
  }

  if (plat === 'cohere') {
    const list = Array.isArray(jsonData?.models) ? jsonData.models : (Array.isArray(jsonData?.data) ? jsonData.data : []);
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const id = String(entry.name || entry.id || '').trim();
      if (!id) continue;
      const kind = classifyDiscoveredModelKind(id, entry);
      const cw = Number(entry.context_length ?? entry.contextWindow);
      pushModel({
        id,
        displayName: entry.display_name || entry.displayName || null,
        ownedBy: 'cohere',
        contextWindow: Number.isFinite(cw) && cw > 0 ? cw : null,
        vision: /vision/i.test(id),
        isFree: null,
        priceNote: null,
        kind,
      });
    }
    return results;
  }

  const list = Array.isArray(jsonData?.data)
    ? jsonData.data
    : (Array.isArray(jsonData?.models) ? jsonData.models : (Array.isArray(jsonData) ? jsonData : []));

  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const id = String(entry.id || entry.name || '').trim();
    if (!id) continue;
    const kind = classifyDiscoveredModelKind(id, entry);
    const rawCw = entry.context_length ?? entry.context_window ?? entry.max_model_len ?? entry.input_token_limit ?? entry.top_provider?.context_length ?? entry.contextWindow;
    const cw = rawCw != null ? Number(rawCw) : NaN;

    let vision = false;
    if (typeof entry.vision === 'boolean') {
      vision = entry.vision;
    } else if (Array.isArray(entry.architecture?.input_modalities)) {
      vision = entry.architecture.input_modalities.some((m) => String(m).toLowerCase() === 'image');
    } else if (typeof entry.architecture?.modality === 'string') {
      vision = /image/i.test(entry.architecture.modality.split('->')[0] || '');
    } else if (Array.isArray(entry.modalities)) {
      vision = entry.modalities.some((m) => String(m).toLowerCase() === 'image');
    } else if (kind === 'chat') {
      vision = /(?:^|[-/_:])(?:vl|vision|pixtral|llava|gemma-3|gemma-4|gemini|gpt-4o|claude-3|claude-4|omni)(?:$|[-/_:\d])/i.test(id);
    }

    let isFree = null;
    let priceNote = null;
    if (entry.pricing && typeof entry.pricing === 'object') {
      const pPrompt = String(entry.pricing.prompt ?? '');
      const pComp = String(entry.pricing.completion ?? '');
      if (pPrompt !== '' && pComp !== '') {
        if (Number(pPrompt) === 0 && Number(pComp) === 0) {
          isFree = true;
          priceNote = 'free ($0)';
        } else {
          isFree = false;
          priceNote = `in:${pPrompt} out:${pComp}`;
        }
      }
    } else if (/:free$|-free$/i.test(id)) {
      isFree = true;
      priceNote = ':free';
    }

    pushModel({
      id,
      displayName: entry.display_name || entry.displayName || null,
      ownedBy: entry.owned_by || entry.ownedBy || null,
      contextWindow: Number.isFinite(cw) && cw > 0 ? cw : null,
      vision,
      isFree,
      priceNote,
      kind,
    });
  }
  return results;
}

async function fetchBuiltinProviderModels({ rawPlatform, apiUrl, apiKey, timeoutMs = 20_000 }) {
  const plat = String(rawPlatform || '').toLowerCase();
  let currentUrl;
  const headers = { Accept: 'application/json' };
  if (plat === 'google') {
    currentUrl = 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000';
    if (apiKey && apiKey !== 'no-key') {
      headers['x-goog-api-key'] = apiKey;
    }
  } else {
    const base = String(apiUrl || '').trim().replace(/\/+$/, '');
    if (!base) {
      return { ok: false, status: 400, error: 'URL base API non disponibile per questo provider.' };
    }
    currentUrl = /\/models$/i.test(base) ? base : `${base}/models`;
    if (apiKey && apiKey !== 'no-key') {
      headers.Authorization = `Bearer ${apiKey}`;
    }
  }

  let initialOrigin;
  try {
    const u = await assertSafeExternalUrl(currentUrl);
    initialOrigin = u.origin;
  } catch (err) {
    return { ok: false, status: 400, error: err?.message || 'URL provider non consentito' };
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    let hops = 0;
    while (true) {
      await assertSafeExternalUrl(currentUrl);
      const res = await fetch(currentUrl, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: ctrl.signal,
      });

      if ([301, 302, 303, 307, 308].includes(res.status)) {
        if (hops >= 3) {
          return { ok: false, status: 502, error: 'Troppi redirect dal provider (max 3).' };
        }
        const location = res.headers.get('location');
        if (!location) {
          return { ok: false, status: 502, error: `Redirect HTTP ${res.status} privo di header Location.` };
        }
        const nextUrl = new URL(location, currentUrl).toString();
        const nextParsed = await assertSafeExternalUrl(nextUrl);
        if (nextParsed.origin !== initialOrigin) {
          delete headers.Authorization;
          delete headers['x-goog-api-key'];
        }
        currentUrl = nextParsed.toString();
        hops += 1;
        continue;
      }

      const text = await readResponseTextCapped(res, 10_000_000);
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          status: 401,
          upstreamAuthError: true,
          error: `Credenziali provider rifiutate (HTTP ${res.status}).`,
        };
      }
      if (!res.ok) {
        return { ok: false, status: res.status, error: `Provider HTTP ${res.status}: ${text.slice(0, 180)}` };
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        return { ok: false, status: 502, error: 'Risposta provider non JSON valida.' };
      }
      return { ok: true, models: parseDiscoveredModelsPayload(plat, parsed) };
    }
  } catch (err) {
    return {
      ok: false,
      status: err?.name === 'AbortError' ? 504 : 502,
      error: err?.name === 'AbortError' ? 'Timeout interrogazione provider' : (err?.message || String(err)),
    };
  } finally {
    clearTimeout(timer);
  }
}

function buildDiscoveryCrossReference(localActive = [], localDisabled = [], liveModels = [], checkedLive = false) {
  const activeById = new Map();
  for (const m of localActive) {
    if (m?.modelId) activeById.set(String(m.modelId), m);
  }
  const disabledById = new Map();
  for (const m of localDisabled) {
    if (m?.modelId) disabledById.set(String(m.modelId), m);
  }
  const liveById = new Map();
  if (checkedLive) {
    for (const lm of liveModels) {
      if (lm?.id) liveById.set(String(lm.id), lm);
    }
  }

  const allIds = new Set([...activeById.keys(), ...disabledById.keys(), ...liveById.keys()]);
  const items = [];
  for (const modelId of allIds) {
    const act = activeById.get(modelId) || null;
    const dis = disabledById.get(modelId) || null;
    const live = liveById.get(modelId) || null;
    const seenLive = Boolean(checkedLive && live);

    if (act) {
      items.push({
        status: 'active',
        modelDbId: act.modelDbId ?? null,
        platform: act.platform || null,
        modelId,
        displayName: act.displayName || live?.displayName || modelId,
        sizeLabel: act.sizeLabel || null,
        contextWindow: act.contextWindow ?? live?.contextWindow ?? null,
        supportsVision: Boolean(act.supportsVision),
        supportsTools: Boolean(act.supportsTools),
        source: act.source || 'catalog',
        inChain: Boolean(act.inChain),
        isRetired: Boolean(act.isRetired),
        disabledCategory: null,
        reason: null,
        catalogAck: false,
        presentInModelsTable: true,
        seenLive,
        kind: live?.kind || classifyDiscoveredModelKind(modelId, live),
        isFree: live?.isFree ?? null,
        priceNote: live?.priceNote ?? null,
        ownedBy: live?.ownedBy ?? null,
      });
    } else if (dis) {
      items.push({
        status: 'disabled',
        modelDbId: dis.modelDbId ?? null,
        platform: dis.platform || null,
        modelId,
        displayName: dis.displayName || live?.displayName || modelId,
        sizeLabel: dis.sizeLabel || null,
        contextWindow: dis.contextWindow ?? live?.contextWindow ?? null,
        supportsVision: Boolean(live?.vision),
        supportsTools: false,
        source: dis.source || null,
        inChain: false,
        isRetired: dis.category === 'retiredUpstream',
        disabledCategory: dis.category || 'catalogDisabled',
        reason: dis.reason || null,
        catalogAck: Boolean(dis.catalogAck),
        presentInModelsTable: Boolean(dis.presentInModelsTable),
        seenLive,
        kind: live?.kind || classifyDiscoveredModelKind(modelId, live),
        isFree: live?.isFree ?? null,
        priceNote: live?.priceNote ?? null,
        ownedBy: live?.ownedBy ?? null,
      });
    } else if (live) {
      items.push({
        status: 'unregistered',
        modelDbId: null,
        platform: null,
        modelId,
        displayName: live.displayName || modelId,
        sizeLabel: null,
        contextWindow: live.contextWindow ?? null,
        supportsVision: Boolean(live.vision),
        supportsTools: false,
        source: null,
        inChain: false,
        isRetired: false,
        disabledCategory: null,
        reason: null,
        catalogAck: false,
        presentInModelsTable: false,
        seenLive: true,
        kind: live.kind || classifyDiscoveredModelKind(modelId, live),
        isFree: live.isFree ?? null,
        priceNote: live.priceNote ?? null,
        ownedBy: live.ownedBy ?? null,
      });
    }
  }

  const groupRank = (item) => {
    if (item.status === 'disabled' && item.seenLive) return 0;
    if (item.status === 'unregistered' && item.kind === 'chat') return 1;
    if (item.status === 'unregistered' && item.kind !== 'chat') return 2;
    if (item.status === 'active') return 3;
    return 4;
  };
  items.sort((a, b) =>
    groupRank(a) - groupRank(b)
    || String(a.displayName || a.modelId).localeCompare(String(b.displayName || b.modelId)));

  const counts = {
    total: items.length,
    active: items.filter((i) => i.status === 'active').length,
    disabled: items.filter((i) => i.status === 'disabled').length,
    disabledSeenLive: items.filter((i) => i.status === 'disabled' && i.seenLive).length,
    unregistered: items.filter((i) => i.status === 'unregistered').length,
    unregisteredChat: items.filter((i) => i.status === 'unregistered' && i.kind === 'chat').length,
  };

  return { counts, items };
}

function stripHtmlToText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\/?(?:tr|p|div|li|h[1-6]|br|table|thead|tbody)[^>]*>/gi, '\n')
    .replace(/<\/?(?:td|th)[^>]*>/gi, ' | ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

async function readResponseTextCapped(res, maxBytes = 1_500_000) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const ab = await res.arrayBuffer();
    const buf = Buffer.from(ab);
    return buf.subarray(0, Math.min(buf.length, maxBytes)).toString('utf8');
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
      const remaining = maxBytes - total;
      if (remaining <= 0) {
        await reader.cancel().catch(() => {});
        break;
      }
      if (buf.length > remaining) {
        chunks.push(buf.subarray(0, remaining));
        total += remaining;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(buf);
      total += buf.length;
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function fetchExternalWithSafeRedirects(rawUrl, { timeoutMs = 10_000, headers = {}, maxRedirects = 3 } = {}) {
  let currentUrl = rawUrl;
  const deadline = Date.now() + timeoutMs;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    await assertSafeExternalUrl(currentUrl);
    const remainingMs = Math.max(1000, deadline - Date.now());
    const res = await fetch(currentUrl, {
      redirect: 'manual',
      signal: AbortSignal.timeout(remainingMs),
      headers,
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc || hop === maxRedirects) {
        throw new Error('Troppi redirect o Location mancante');
      }
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }
    return { res, finalUrl: currentUrl };
  }
  throw new Error('Troppi redirect');
}

function sanitizeUrlForJina(rawUrl) {
  const u = new URL(rawUrl);
  u.username = '';
  u.password = '';
  const sensitiveParams = ['key', 'token', 'api_key', 'apikey', 'secret'];
  for (const param of sensitiveParams) {
    for (const k of Array.from(u.searchParams.keys())) {
      if (k.toLowerCase() === param) u.searchParams.delete(k);
    }
  }
  return u.toString();
}

function looksLikeHtmlDocument(text) {
  const head = String(text || '').trimStart().slice(0, 512).toLowerCase();
  if (!head) return false;
  if (head.startsWith('<!doctype html') || head.startsWith('<html')) return true;
  if (head.startsWith('<?xml') && head.includes('<html')) return true;
  if (head.includes('<meta charset=')) return true;
  if (head.includes('<head') && head.includes('<body')) return true;
  return false;
}

async function smartFetchDocText(rawUrl) {
  if (!isSafeExternalHttpUrl(rawUrl)) {
    return { ok: false, error: 'URL non valido o non consentito', text: '', sourceUrl: rawUrl };
  }
  const cleanUrl = rawUrl.trim();
  let parsedBase;
  try {
    parsedBase = await assertSafeExternalUrl(cleanUrl);
  } catch (err) {
    return { ok: false, error: err?.message || 'URL non valido o non consentito', text: '', sourceUrl: cleanUrl };
  }
  const candidates = [{ url: cleanUrl, isSpeculativeMd: false }];
  if (!/\.(?:md|txt|json)(?:[?#]|$)/i.test(cleanUrl) && parsedBase.pathname && parsedBase.pathname !== '/') {
    const noQuery = cleanUrl.split('#')[0].split('?')[0].replace(/\/+$/, '');
    candidates.unshift({ url: `${noQuery}.md`, isSpeculativeMd: true });
  }
  for (const candidate of candidates) {
    try {
      const { res, finalUrl } = await fetchExternalWithSafeRedirects(candidate.url, {
        timeoutMs: 10_000,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; FLLMAPIConsole/1.0)' },
        maxRedirects: 3,
      });
      if (!res.ok) continue;
      const ct = String(res.headers.get('content-type') || '').toLowerCase();
      const raw = await readResponseTextCapped(res, 1_500_000);
      const isHtmlResponse = ct.includes('html') || looksLikeHtmlDocument(raw);
      if (candidate.isSpeculativeMd) {
        if (isHtmlResponse) continue;
        if (raw.trim().length >= 200) {
          return { ok: true, text: raw.slice(0, 28_000), sourceUrl: finalUrl, method: 'direct_md' };
        }
        continue;
      }
      if (!isHtmlResponse && (ct.includes('markdown') || ct.includes('text/plain') || ct.includes('application/json') || finalUrl.endsWith('.md') || finalUrl.endsWith('.txt'))) {
        if (raw.trim().length >= 200) {
          return { ok: true, text: raw.slice(0, 28_000), sourceUrl: finalUrl, method: 'direct_md' };
        }
      } else {
        const plain = stripHtmlToText(raw);
        if (plain.length >= 400 && /(rpm|rpd|tpm|tpd|rate limit|requests per|tokens per|context)/i.test(plain)) {
          return { ok: true, text: plain.slice(0, 28_000), sourceUrl: finalUrl, method: 'direct_html' };
        }
      }
    } catch {}
  }
  // Fallback: r.jina.ai reader (credentials & sensitive query params stripped)
  try {
    const safeForJina = sanitizeUrlForJina(cleanUrl);
    const jinaUrl = `https://r.jina.ai/${safeForJina}`;
    const { res } = await fetchExternalWithSafeRedirects(jinaUrl, {
      timeoutMs: 12_000,
      maxRedirects: 3,
    });
    if (res.ok) {
      const raw = await readResponseTextCapped(res, 1_500_000);
      const trimmed = raw.trim();
      const isChallengeOr404 = trimmed.length < 600 && /(just a moment\.\.\.|target url returned error 404|attention required! \| cloudflare)/i.test(trimmed);
      if (!looksLikeHtmlDocument(trimmed) && !isChallengeOr404 && trimmed.length >= 200 && /(rpm|rpd|tpm|tpd|rate limit|requests per|tokens per|context|quota|limit|pricing|models?|free)/i.test(trimmed)) {
        return { ok: true, text: raw.slice(0, 28_000), sourceUrl: cleanUrl, method: 'jina_ai' };
      }
    }
  } catch {}
  return { ok: false, error: 'Impossibile estrarre testo utile dalla pagina (prova a incollare la tabella manualmente)', text: '', sourceUrl: cleanUrl };
}

async function fetchPublicStructuredSpecs(platform, models) {
  const map = new Map();
  if (platform === 'openrouter') {
    const res = await fetch('https://openrouter.ai/api/v1/models', { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return { ok: false, error: `OpenRouter API HTTP ${res.status}`, specs: map };
    const data = await res.json();
    const index = new Map((data?.data || []).map((m) => [String(m.id), m]));
    for (const m of models) {
      const entry = index.get(m.modelId);
      if (!entry) continue;
      const inputMods = Array.isArray(entry?.architecture?.input_modalities) ? entry.architecture.input_modalities : [];
      const params = Array.isArray(entry?.supported_parameters) ? entry.supported_parameters : [];
      map.set(m.modelId, {
        contextWindow: Number.isInteger(entry.context_length) && entry.context_length > 0 ? entry.context_length : null,
        supportsVision: inputMods.includes('image'),
        supportsTools: params.includes('tools') || params.includes('tool_choice'),
        sourceUrl: 'https://openrouter.ai/api/v1/models',
      });
    }
    return { ok: true, specs: map, sourceUrl: 'https://openrouter.ai/api/v1/models' };
  }
  if (platform === 'sambanova') {
    const res = await fetch('https://api.sambanova.ai/v1/models', { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return { ok: false, error: `SambaNova API HTTP ${res.status}`, specs: map };
    const data = await res.json();
    const index = new Map((data?.data || []).map((m) => [String(m.id), m]));
    for (const m of models) {
      const entry = index.get(m.modelId);
      if (!entry) continue;
      map.set(m.modelId, {
        contextWindow: Number.isInteger(entry.context_length) && entry.context_length > 0 ? entry.context_length : null,
        sourceUrl: 'https://api.sambanova.ai/v1/models',
      });
    }
    return { ok: true, specs: map, sourceUrl: 'https://api.sambanova.ai/v1/models' };
  }
  return { ok: false, error: null, specs: map };
}

async function getUnifiedKeyViaAdmin(authUser) {
  const r = await adminFetch(authUser, 'GET', '/api/settings/api-key', null, 8_000);
  if (!r.ok || !r.data?.apiKey) return { ok: false, error: r.error || 'Impossibile leggere la unified API key' };
  return { ok: true, apiKey: String(r.data.apiKey) };
}

async function callFreeLlmWebSearch(unifiedApiKey, query) {
  try {
    const res = await fetch(`${FREELLMAPI_ADMIN_URL}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${unifiedApiKey}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'web_search', arguments: { query, max_results: 5 } },
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return { ok: false, error: `MCP web_search HTTP ${res.status}`, results: [] };
    const raw = await res.text();
    let rpc = null;
    if (raw.trim().startsWith('{')) {
      rpc = JSON.parse(raw);
    } else {
      const dataLine = raw.split('\n').find((l) => l.startsWith('data:'));
      if (dataLine) rpc = JSON.parse(dataLine.slice(5).trim());
    }
    const text = rpc?.result?.content?.find((c) => c.type === 'text')?.text;
    const payload = text ? JSON.parse(text) : null;
    return { ok: true, results: Array.isArray(payload?.results) ? payload.results : [], engine: payload?.engine || null };
  } catch (err) {
    return { ok: false, error: String(err?.message || err), results: [] };
  }
}

function parseJsonObjectLenient(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  try { return JSON.parse(trimmed); } catch {}
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try { return JSON.parse(fenced[1].trim()); } catch {}
  }
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try { return JSON.parse(trimmed.slice(first, last + 1)); } catch {}
  }
  return null;
}

const LIMITS_EXTRACTION_SYSTEM_PROMPT = [
  'You extract FREE TIER API rate limits and model capabilities from provider documentation.',
  'STRICT RULES:',
  '- Extract ONLY free tier / $0 no-card / free trial limits. NEVER copy paid, Developer, Pro, Enterprise, or BYOK limits.',
  '- If a value is not explicitly stated in the provided sources, return null for that field.',
  '- Distinguish actual executable RPM from higher burst/public RPM when both appear; prefer executable and note the difference in `warning`.',
  '- Distinguish account-shared daily caps from per-model caps in `scope` ("per_model" | "account_shared" | "unknown").',
  '- Always include a short verbatim `quote` (<= 160 chars) and `sourceUrl` from the input sources.',
  '- If two sources conflict, explain the conflict clearly in `warning`.',
  '- Skip models not mentioned in the sources unless documenting an explicit paid_only or conflict warning.',
  '- Respond with valid JSON ONLY matching the requested schema.',
].join('\n');

async function runLimitsExtractionLlm(unifiedApiKey, model, platform, targetModels, sourceText, defaultSourceUrl) {
  const modelList = targetModels.map((m) => `- ${m.modelId} (display: ${m.displayName})`).join('\n');
  const userPrompt = [
    `Provider: ${platform}`,
    `Default source URL: ${defaultSourceUrl || 'manual paste'}`,
    'Target models:',
    modelList,
    '',
    'Return JSON with this exact shape:',
    '{"proposals":[{"modelId":"exact target modelId","rpmLimit":number|null,"rpdLimit":number|null,"tpmLimit":number|null,"tpdLimit":number|null,"contextWindow":number|null,"supportsTools":boolean|null,"supportsVision":boolean|null,"tierFound":"free|free_trial|dynamic|paid_only|not_listed","scope":"per_model|account_shared|unknown","sourceUrl":string|null,"quote":string|null,"warning":string|null}]}',
    '',
    '--- SOURCES ---',
    sourceText.slice(0, 32_000),
    '--- END SOURCES ---',
  ].join('\n');

  const chosenModel = model || 'auto';
  const res = await fetch(`${FREELLMAPI_ADMIN_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${unifiedApiKey}`,
    },
    body: JSON.stringify({
      // Send only { model, messages } so FreeLLMAPI manages max_tokens, reasoning,
      // and temperature defaults per provider (resolveMaxTokens / platform policies).
      model: chosenModel,
      messages: [
        { role: 'system', content: LIMITS_EXTRACTION_SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
      ],
    }),
    signal: AbortSignal.timeout(120_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const rawMsg = data?.error?.message || `Chat completion HTTP ${res.status}`;
    const isEmpty = /empty[_ ]completion/i.test(rawMsg);
    const hint = isEmpty && chosenModel !== 'auto'
      ? ' (Suggerimento: usa "auto" oppure un modello non-reasoning/veloce per l\'estrazione JSON.)'
      : '';
    return { ok: false, error: `${rawMsg}${hint}` };
  }
  const choice = data?.choices?.[0];
  const msg = choice?.message;
  const content = msg?.content || '';
  const parsed = parseJsonObjectLenient(content);
  if (!parsed || !Array.isArray(parsed.proposals)) {
    const reason = choice?.finish_reason ? `, finish_reason=${choice.finish_reason}` : '';
    const reasoningOnly = !String(content).trim() && Boolean(msg?.reasoning_content || msg?.reasoning);
    const detail = reasoningOnly ? ` (solo reasoning senza JSON${reason})` : reason ? ` (${reason.slice(2)})` : '';
    return { ok: false, error: `Risposta modello non è un JSON valido con campo proposals${detail}` };
  }
  return { ok: true, modelUsed: data?.model || chosenModel, proposals: parsed.proposals };
}

async function runDecisionVerification(authUser, decisionModel, sourceText, modelRow, proposal) {
  const p = proposal?.proposed || proposal || {};
  const proposedSummary = {
    rpmLimit: p.rpmLimit ?? null,
    rpdLimit: p.rpdLimit ?? null,
    tpmLimit: p.tpmLimit ?? null,
    tpdLimit: p.tpdLimit ?? null,
    contextWindow: p.contextWindow ?? null,
    supportsTools: p.supportsTools ?? null,
    supportsVision: p.supportsVision ?? null,
    tierFound: proposal.tierFound,
    scope: proposal.scope,
    quote: proposal.quote,
  };
  const currentSummary = {
    rpmLimit: modelRow.rpmLimit,
    rpdLimit: modelRow.rpdLimit,
    tpmLimit: modelRow.tpmLimit,
    tpdLimit: modelRow.tpdLimit,
    contextWindow: modelRow.contextWindow,
    supportsTools: modelRow.supportsTools,
    supportsVision: modelRow.supportsVision,
  };
  const state = [
    `Provider: ${modelRow.platform}`,
    `Model: ${modelRow.modelId}`,
    `Current DB values: ${JSON.stringify(currentSummary)}`,
    `Proposed update: ${JSON.stringify(proposedSummary)}`,
    `Source excerpt:\n${sourceText.slice(0, 8_000)}`,
  ].join('\n\n');
  const body = {
    ...(decisionModel && decisionModel !== 'auto' ? { model: decisionModel } : {}),
    state,
    question: 'Evaluate whether the proposed update accurately reflects the FREE TIER (not paid, Developer, Pro, BYOK, or outdated code example) executable limits for this exact provider and model based on the source excerpt.',
    options: ['solid_free_tier', 'ambiguous_or_conflicting', 'wrong_tier_or_unverified'],
  };
  const r = await adminFetch(authUser, 'POST', '/api/decisions/try', body, 20_000);
  if (!r.ok) {
    return {
      error: r.error || `Errore verifica Decision (HTTP ${r.status || 'unknown'})`,
      adminSessionExpired: Boolean(r.adminSessionExpired),
    };
  }
  const ans = r.data?.answers?.answer || {};
  return {
    choice: ans.choice || null,
    confidence: typeof ans.confidence === 'number' ? ans.confidence : null,
    model: r.data?.model || decisionModel || 'auto',
  };
}

const MONTHLY_POOL_PLATFORMS = new Set([
  'mistral', 'iteracompute', 'freemodel', 'inferbase', 'jamai', 'meldport',
  'zhipu', 'router9', 'experiential', 'aclide', 'speka', 'nabh', 'sail',
  'cartesia', 'typecast', 'speechify', 'roboflow', 'gizmo', 'moondream', 'apify',
]);

// Mirror FreeLLMAPI server/src/services/ratelimit.ts defaults (UTC-midnight shared account caps)
const DEFAULT_PROVIDER_DAILY_REQUEST_CAPS = {
  openrouter: 1000,
  modelscope: 100,
  requesty: 180,
  nagaai: 90,
};

const DEFAULT_PROVIDER_DAILY_TOKEN_CAPS = {
  navy: 150_000,
};

function resolveDefaultDailyCap(prefix, platform, defaultsMap) {
  const envRaw = process.env[`${prefix}${String(platform || '').toUpperCase()}`];
  if (envRaw !== undefined && String(envRaw).trim() !== '') {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n >= 0) {
      return n === 0 ? { cap: null, source: 'env_disabled' } : { cap: n, source: 'env' };
    }
  }
  const def = defaultsMap[platform];
  return def != null ? { cap: def, source: 'default' } : { cap: null, source: null };
}

function resolveMonthlyBudgetKind(m, resolvedBudget, cadence) {
  if (!resolvedBudget || resolvedBudget <= 0) return 'none';
  if (m.platform === 'custom' && (!m.tpd_limit || m.tpd_limit <= 0)) return 'monthly_real';
  const { perDay } = parseBudgetParts(m.monthly_token_budget ?? '');
  if (perDay || (m.tpd_limit != null && m.tpd_limit > 0)) return 'daily_projected';
  const label = String(m.monthly_token_budget ?? '').toLowerCase();
  const explicitMonthly = /\b(?:per\s*)?(?:mo|month|monthly)\b/.test(label);
  if (explicitMonthly || MONTHLY_POOL_PLATFORMS.has(m.platform) || cadence === 'monthly' || cadence === 'credits') {
    return 'monthly_real';
  }
  return 'catalog_est';
}

function normalizeBaseUrl(raw) {
  return String(raw || '').trim().replace(/\/+$/, '');
}

function endpointScopeForBaseUrl(baseUrl) {
  return baseUrl ? normalizeBaseUrl(baseUrl) : '';
}

const SHARED_PLATFORM_POOLS = {
  openrouter: (id) => (id.endsWith(':free') ? 'openrouter::free' : 'openrouter::account'),
  google: () => 'google::project',
  groq: () => 'groq::account',
  cerebras: () => 'cerebras::shared',
  sail: () => 'sail::monthly-credit',
  aclide: () => 'aclide::monthly-credit',
  speka: () => 'speka::monthly-credit',
  nabh: () => 'nabh::monthly-credit',
  zro: () => 'zro::daily-free',
  novai: () => 'novai::daily-free',
  varosity: () => 'varosity::account-credit',
  rime: () => 'rime::monthly-credit',
  typecast: () => 'typecast::monthly-credit',
  cartesia: () => 'cartesia::monthly-credit',
  silvr: () => 'silvr::daily-free',
  freetts: () => 'freetts::monthly-characters',
  freeinference: () => 'freeinference::daily-free',
  freemodel: () => 'freemodel::account-free',
  apinex: () => 'apinex::daily-free',
  onomeo: () => 'onomeo::five-hour-free',
  iteracompute: () => 'iteracompute::monthly-free',
  plugsky: () => 'plugsky::fair-use',
  inferbase: () => 'inferbase::managed-free',
  simplellm: () => 'simplellm::free',
  electronhub: (id) => (id.endsWith(':free') ? 'electronhub::daily-free' : 'electronhub::weekly-credit'),
  experiential: () => 'experiential::monthly-credit',
  router9: () => 'router9::monthly-credit',
  septor: () => 'septor::daily-free',
  clod: () => 'clod::daily-free',
  speechify: () => 'speechify::monthly-characters',
  roboflow: () => 'roboflow::monthly-credits',
  blaze: () => 'blaze::daily-free',
  lucidity: () => 'lucidity::daily-free',
  airforce: () => 'airforce::daily-free',
  dreamprompting: () => 'dreamprompting::daily-free',
  waterfall: () => 'waterfall::community-free',
  replicavox: () => 'replicavox::monthly-characters',
  voidai: () => 'voidai::daily-credits',
  meganova: (id) => `meganova::${id || 'unknown'}`,
  munito: (id) => `munito::${id || 'unknown'}`,
  pinecone: (id) => `pinecone::${id || 'unknown'}`,
  gonkabroker: () => 'gonkabroker::monthly-free',
  nagaai: () => 'nagaai::daily-free',
  bai: () => 'bai::promo',
  radeon: () => 'radeon::daily-free',
  sambanova: () => 'sambanova::shared',
  nvidia: () => 'nvidia::credit-pool',
  mistral: () => 'mistral::experiment-pool',
  cohere: () => 'cohere::trial-pool',
  cloudflare: () => 'cloudflare::account',
  zhipu: () => 'zhipu::account',
  ollama: () => 'ollama::cloud',
  kilo: () => 'kilo::anonymous',
  pollinations: () => 'pollinations::account',
  llm7: () => 'llm7::anonymous',
  aihorde: () => 'aihorde::anonymous',
  huggingface: () => 'huggingface::router',
  opencode: () => 'opencode::promo',
  routeway: () => 'routeway::free',
  bazaarlink: () => 'bazaarlink::free',
  ainative: () => 'ainative::account',
  aion: () => 'aion::free',
  requesty: () => 'requesty::free',
  navy: () => 'navy::free',
  nara: () => 'nara::free',
  sealion: () => 'sealion::free',
  orcarouter: () => 'orcarouter::free',
  unorouter: () => 'unorouter::free',
  xkiro: () => 'xkiro::free',
  anyapi: () => 'anyapi::free',
  powertokens: () => 'powertokens::account',
  puter: () => 'puter::account',
  cheapllm: () => 'cheapllm::account',
  llmkiwi: () => 'llmkiwi::account',
  modelscope: () => 'modelscope::account',
};

function inferPoolForPlatform(platform, modelId) {
  const normalizedModelId = String(modelId ?? '').trim();
  const mapper = SHARED_PLATFORM_POOLS[platform];
  if (mapper) return mapper(normalizedModelId);
  return normalizedModelId ? `${platform}::${normalizedModelId}` : `${platform}::account`;
}

function nextUtcMidnightIso(now) {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString();
}

function nextMonthUtcIso(now) {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString();
}

function nextMondayUtcIso(now) {
  const d = new Date(now);
  const daysUntilMon = ((8 - d.getUTCDay()) % 7) || 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + daysUntilMon)).toISOString();
}

function normalizeResetIso(raw) {
  if (!raw || !String(raw).trim()) return null;
  const s = String(raw).trim();
  const normalized = s.includes('T') ? s : `${s.replace(' ', 'T')}Z`;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function resolveResetSchedule(
  platform,
  poolKey,
  now,
  liveResetByPool,
  liveResetByPlatform,
  oldest24hByPlatform,
  oldest5hByPlatform,
) {
  const live = liveResetByPool.get(poolKey) ?? liveResetByPlatform.get(platform);
  if (live) return { resetAt: live, resetCadence: 'live_header' };
  if (platform === 'google') {
    return { resetAt: new Date(pacificMidnight(now, 1)).toISOString(), resetCadence: 'daily_pt' };
  }
  if (UTC_DAILY_PLATFORMS.has(platform) || poolKey === 'electronhub::daily-free') {
    return { resetAt: nextUtcMidnightIso(now), resetCadence: 'daily_utc' };
  }
  if (platform === 'onomeo') {
    const oldest = oldest5hByPlatform.get(platform);
    return {
      resetAt: oldest != null ? new Date(oldest + TOKEN_USAGE_FIVE_HOUR_MS).toISOString() : null,
      resetCadence: 'rolling_5h',
    };
  }
  if (ROLLING_24H_PLATFORMS.has(platform)) {
    const oldest = oldest24hByPlatform.get(platform);
    return {
      resetAt: oldest != null ? new Date(oldest + TOKEN_USAGE_DAY_MS).toISOString() : null,
      resetCadence: 'rolling_24h',
    };
  }
  if (poolKey === 'electronhub::weekly-credit') {
    return { resetAt: nextMondayUtcIso(now), resetCadence: 'weekly' };
  }
  if (CREDIT_BALANCE_PLATFORMS.has(platform)) {
    return { resetAt: null, resetCadence: 'credits' };
  }
  return { resetAt: nextMonthUtcIso(now), resetCadence: 'monthly' };
}

function getTableColumns(db, tableName) {
  const cols = new Set();
  try {
    const stmt = db.prepare(`PRAGMA table_info(${tableName})`);
    const rows = typeof stmt.all === 'function' ? stmt.all() : [];
    for (const r of rows) cols.add(r.name);
  } catch {}
  return cols;
}

function computeTokenUsage(db, now, context = {}) {
  const {
    activeCooldownsByPlatform = new Map(),
    totalKeysByPlatform = new Map(),
    healthyKeysByPlatform = new Map(),
    rateLimitedKeysByPlatform = new Map(),
  } = context;

  const dNow = new Date(now);
  const daysInMonth = new Date(Date.UTC(dNow.getUTCFullYear(), dNow.getUTCMonth() + 1, 0)).getUTCDate();
  const dayOfMonth = dNow.getUTCDate();
  const remainingFutureDays = Math.max(0, daysInMonth - dayOfMonth);

  const empty = {
    totalBudget: 0,
    totalRemaining: 0,
    totalExpired: 0,
    totalUsed: 0,
    cappedUsed: 0,
    monthlyResetAt: nextMonthUtcIso(now),
    calendar: {
      year: dNow.getUTCFullYear(),
      month: dNow.getUTCMonth() + 1,
      dayOfMonth,
      daysInMonth,
      remainingFutureDays,
      remainingDaysInclusive: 1 + remainingFutureDays,
    },
    daily: {
      totalRpdLimit: 0,
      totalRpdUsedCapped: 0,
      totalRpdUsedAll: 0,
      totalRpdRemaining: 0,
      totalTpdLimit: 0,
      totalTpdUsedCapped: 0,
      totalTpdUsedAll: 0,
      totalTpdRemaining: 0,
      totalDailyTokenBudget: 0,
      totalDailyTokenRemaining: 0,
      totalDailyTokenUsedCapped: 0,
    },
    weekly: {
      totalTokenBudget: 0,
      totalTokensUsedAll: 0,
      totalReqBudget: 0,
      totalReqUsedAll: 0,
    },
    models: [],
    pools: [],
    providers: [],
  };

  let platformSet = new Set();
  try {
    const rows = db.prepare('SELECT DISTINCT ak.platform FROM api_keys ak WHERE ak.enabled = 1').all();
    platformSet = new Set(rows.map((r) => r.platform));
  } catch {
    return empty;
  }

  let activeProfileId = null;
  let hasActiveProfile = false;
  try {
    const settingRow = db.prepare("SELECT value FROM settings WHERE key = 'active_profile_id'").get();
    activeProfileId = settingRow ? (parseInt(settingRow.value, 10) || null) : null;
    if (activeProfileId) {
      const prof = db.prepare('SELECT id FROM profiles WHERE id = ?').get(activeProfileId);
      hasActiveProfile = Boolean(prof);
    }
  } catch {}

  const modelCols = getTableColumns(db, 'models');
  if (!modelCols.has('platform') || !modelCols.has('model_id')) return empty;

  const overrideByKey = new Map();
  try {
    const moCols = getTableColumns(db, 'model_overrides');
    if (moCols.has('platform') && moCols.has('model_id') && moCols.has('overrides_json')) {
      for (const r of db.prepare('SELECT platform, model_id, overrides_json FROM model_overrides').all()) {
        overrideByKey.set(`${r.platform}\0${r.model_id}`, r.overrides_json);
      }
    }
  } catch {}

  const customResolver = buildCustomGroupResolver(db);
  const keyCols = getTableColumns(db, 'api_keys');
  const resolvedTotalKeysByPlatform = new Map();
  const resolvedHealthyKeysByPlatform = new Map();
  const resolvedRateLimitedKeysByPlatform = new Map();
  const enabledProviderKeys = new Set();
  if (keyCols.has('platform')) {
    try {
      const selId = keyCols.has('id') ? 'id' : 'NULL AS id';
      const selLabel = keyCols.has('label') ? "COALESCE(label, '') AS label" : "'' AS label";
      const selBaseUrl = keyCols.has('base_url') ? "COALESCE(base_url, '') AS base_url" : "'' AS base_url";
      const selGroupLabel = keyCols.has('group_label') ? "COALESCE(group_label, '') AS group_label" : "'' AS group_label";
      const selEnabled = keyCols.has('enabled') ? 'COALESCE(enabled, 0) AS enabled' : '1 AS enabled';
      const selStatus = keyCols.has('status') ? "LOWER(COALESCE(status, '')) AS status" : "'' AS status";
      for (const k of db.prepare(`SELECT ${selId}, platform, ${selLabel}, ${selBaseUrl}, ${selGroupLabel}, ${selEnabled}, ${selStatus} FROM api_keys`).all()) {
        const resolved = customResolver.resolveForKey(k.platform, k.id, k.base_url, k.group_label, k.label);
        const pk = resolved.providerKey;
        resolvedTotalKeysByPlatform.set(pk, (resolvedTotalKeysByPlatform.get(pk) ?? 0) + 1);
        const isEnabled = Number(k.enabled) === 1;
        if (isEnabled) enabledProviderKeys.add(pk);
        if (isEnabled && k.status !== 'invalid') {
          resolvedHealthyKeysByPlatform.set(pk, (resolvedHealthyKeysByPlatform.get(pk) ?? 0) + 1);
        }
        if (isEnabled && k.status === 'rate_limited') {
          resolvedRateLimitedKeysByPlatform.set(pk, (resolvedRateLimitedKeysByPlatform.get(pk) ?? 0) + 1);
        }
      }
    } catch {}
  }

  const resolvedCooldownsByPlatform = new Map();
  try {
    const cdCols = getTableColumns(db, 'rate_limit_cooldowns');
    if (cdCols.has('platform') && cdCols.has('expires_at_ms')) {
      const selCdKeyId = cdCols.has('key_id') ? 'key_id' : 'NULL AS key_id';
      const selCdModelId = cdCols.has('model_id') ? 'model_id' : "'' AS model_id";
      for (const cd of db.prepare(`SELECT platform, ${selCdKeyId}, ${selCdModelId} FROM rate_limit_cooldowns WHERE expires_at_ms > ?`).all(now)) {
        const pk = customResolver.resolveForHistoricalRow(cd.platform, cd.key_id, null, cd.model_id);
        resolvedCooldownsByPlatform.set(pk, (resolvedCooldownsByPlatform.get(pk) ?? 0) + 1);
      }
    }
  } catch {
    for (const [k, v] of activeCooldownsByPlatform.entries()) {
      resolvedCooldownsByPlatform.set(k, v);
    }
  }

  const selDisplay = modelCols.has('display_name') ? 'm.display_name' : 'm.model_id AS display_name';
  const selBudget = modelCols.has('monthly_token_budget') ? 'm.monthly_token_budget' : "'' AS monthly_token_budget";
  const selIntel = modelCols.has('intelligence_rank') ? 'm.intelligence_rank' : '999 AS intelligence_rank';
  const selSizeLabel = modelCols.has('size_label') ? "COALESCE(m.size_label, '') AS size_label" : "'' AS size_label";
  const selContext = modelCols.has('context_window') ? 'm.context_window' : 'NULL AS context_window';
  const selVision = modelCols.has('supports_vision') ? 'COALESCE(m.supports_vision, 0) AS supports_vision' : '0 AS supports_vision';
  const selTools = modelCols.has('supports_tools') ? 'COALESCE(m.supports_tools, 0) AS supports_tools' : '0 AS supports_tools';
  const selRpm = modelCols.has('rpm_limit') ? 'm.rpm_limit' : 'NULL AS rpm_limit';
  const selRpd = modelCols.has('rpd_limit') ? 'm.rpd_limit' : 'NULL AS rpd_limit';
  const selTpm = modelCols.has('tpm_limit') ? 'm.tpm_limit' : 'NULL AS tpm_limit';
  const selTpd = modelCols.has('tpd_limit') ? 'm.tpd_limit' : 'NULL AS tpd_limit';
  const selScope = modelCols.has('endpoint_scope') ? "COALESCE(m.endpoint_scope, '') AS endpoint_scope" : "'' AS endpoint_scope";
  const selKeyId = modelCols.has('key_id') ? 'm.key_id' : 'NULL AS key_id';
  const selOverrides = modelCols.has('overrides_json') ? "COALESCE(m.overrides_json, '{}') AS overrides_json" : "'{}' AS overrides_json";
  const whereEnabled = modelCols.has('enabled') ? 'm.enabled = 1' : '1 = 1';
  const orderIntel = modelCols.has('intelligence_rank') ? 'm.intelligence_rank ASC, ' : '';

  let rawModels = [];
  try {
    if (hasActiveProfile) {
      rawModels = db.prepare(`
        SELECT m.id AS model_db_id, m.platform, m.model_id, ${selDisplay}, ${selBudget},
               pm.priority, pm.enabled, ${selIntel}, ${selSizeLabel}, ${selContext}, ${selVision}, ${selTools},
               ${selRpm}, ${selRpd}, ${selTpm}, ${selTpd}, ${selScope}, ${selKeyId}, ${selOverrides}
        FROM profile_models pm
        JOIN models m ON m.id = pm.model_db_id
        WHERE pm.profile_id = ? AND ${whereEnabled}
        ORDER BY ${orderIntel}pm.priority ASC
      `).all(activeProfileId);
    } else {
      rawModels = db.prepare(`
        SELECT m.id AS model_db_id, m.platform, m.model_id, ${selDisplay}, ${selBudget},
               fc.priority, fc.enabled, ${selIntel}, ${selSizeLabel}, ${selContext}, ${selVision}, ${selTools},
               ${selRpm}, ${selRpd}, ${selTpm}, ${selTpd}, ${selScope}, ${selKeyId}, ${selOverrides}
        FROM fallback_config fc
        JOIN models m ON m.id = fc.model_db_id
        WHERE ${whereEnabled}
        ORDER BY ${orderIntel}fc.priority ASC
      `).all();
    }
  } catch {
    return empty;
  }

  const usageByModel = new Map();
  try {
    const usageRows = db.prepare(`
      SELECT platform, model_id, tokens AS used
      FROM model_monthly_usage
      WHERE month = strftime('%Y-%m', 'now')
    `).all();
    for (const r of usageRows) usageByModel.set(`${r.platform}:${r.model_id}`, Number(r.used ?? 0));
  } catch {}

  const keyCountMap = new Map();
  const keyDailyCapByPlatform = new Map();
  try {
    const statusFilter = keyCols.has('status') ? "AND status IN ('healthy', 'unknown')" : '';
    const hasDailyReqCapCol = keyCols.has('daily_request_cap');
    const hasDailyTokCapCol = keyCols.has('daily_token_cap');
    const selKeyId = keyCols.has('id') ? 'id' : 'NULL AS id';
    const selKeyLabel = keyCols.has('label') ? "COALESCE(label, '') AS label" : "'' AS label";
    const selKeyBaseUrl = keyCols.has('base_url') ? "COALESCE(base_url, '') AS base_url" : "'' AS base_url";
    const selKeyGroupLabel = keyCols.has('group_label') ? "COALESCE(group_label, '') AS group_label" : "'' AS group_label";
    const reqCapExpr = hasDailyReqCapCol ? 'COALESCE(daily_request_cap, 0) AS daily_request_cap' : '0 AS daily_request_cap';
    const tokCapExpr = hasDailyTokCapCol ? 'COALESCE(daily_token_cap, 0) AS daily_token_cap' : '0 AS daily_token_cap';
    for (const k of db.prepare(`SELECT ${selKeyId}, platform, ${selKeyLabel}, ${selKeyBaseUrl}, ${selKeyGroupLabel}, ${reqCapExpr}, ${tokCapExpr} FROM api_keys WHERE enabled = 1 ${statusFilter}`).all()) {
      const resolved = customResolver.resolveForKey(k.platform, k.id, k.base_url, k.group_label, k.label);
      const pk = resolved.providerKey;
      keyCountMap.set(pk, (keyCountMap.get(pk) ?? 0) + 1);
      let entry = keyDailyCapByPlatform.get(pk);
      if (!entry) {
        entry = {
          healthyKeys: 0,
          reqDefault: resolveDefaultDailyCap('PROVIDER_DAILY_REQUEST_CAP_', k.platform, DEFAULT_PROVIDER_DAILY_REQUEST_CAPS),
          tokDefault: resolveDefaultDailyCap('PROVIDER_DAILY_TOKEN_CAP_', k.platform, DEFAULT_PROVIDER_DAILY_TOKEN_CAPS),
          reqAllCapped: true,
          reqSum: 0,
          reqOverrideCount: 0,
          reqOverrideSum: 0,
          reqUsedEnv: false,
          tokAllCapped: true,
          tokSum: 0,
          tokOverrideCount: 0,
          tokOverrideSum: 0,
          tokUsedEnv: false,
        };
        keyDailyCapByPlatform.set(k.platform, entry);
      }
      entry.healthyKeys += 1;
      const kReqCap = Number(k.daily_request_cap ?? 0);
      if (Number.isFinite(kReqCap) && kReqCap > 0) {
        entry.reqSum += kReqCap;
        entry.reqOverrideCount += 1;
        entry.reqOverrideSum += kReqCap;
      } else if (entry.reqDefault.cap != null) {
        entry.reqSum += entry.reqDefault.cap;
        if (entry.reqDefault.source === 'env') entry.reqUsedEnv = true;
      } else {
        entry.reqAllCapped = false;
      }
      const kTokCap = Number(k.daily_token_cap ?? 0);
      if (Number.isFinite(kTokCap) && kTokCap > 0) {
        entry.tokSum += kTokCap;
        entry.tokOverrideCount += 1;
        entry.tokOverrideSum += kTokCap;
      } else if (entry.tokDefault.cap != null) {
        entry.tokSum += entry.tokDefault.cap;
        if (entry.tokDefault.source === 'env') entry.tokUsedEnv = true;
      } else {
        entry.tokAllCapped = false;
      }
    }
  } catch {}

  const enabledCustomScopes = new Set();
  const customScopeKeyCount = new Map();
  const customScopeTokenCap = new Map();
  if (keyCols.has('base_url')) {
    try {
      const capSelect = keyCols.has('monthly_token_cap') ? 'COALESCE(monthly_token_cap, 0) AS monthly_token_cap' : '0 AS monthly_token_cap';
      const statusSelect = keyCols.has('status') ? 'status' : "'healthy' AS status";
      for (const row of db.prepare(`
        SELECT base_url, ${statusSelect}, ${capSelect}
        FROM api_keys
        WHERE platform = 'custom' AND enabled = 1 AND base_url IS NOT NULL
      `).all()) {
        const scope = endpointScopeForBaseUrl(row.base_url);
        if (!scope) continue;
        enabledCustomScopes.add(scope);
        if (row.status === 'healthy' || row.status === 'unknown') {
          customScopeKeyCount.set(scope, (customScopeKeyCount.get(scope) ?? 0) + 1);
          if (row.monthly_token_cap > 0) {
            customScopeTokenCap.set(scope, (customScopeTokenCap.get(scope) ?? 0) + Number(row.monthly_token_cap));
          }
        }
      }
    } catch {}
  }

  const activeModels = rawModels.filter((m) => {
    if (m.platform === 'custom') {
      if (m.endpoint_scope) return enabledCustomScopes.has(m.endpoint_scope);
      const resolved = customResolver.resolveForModel(m.platform, m.endpoint_scope, m.key_id);
      return enabledProviderKeys.has(resolved.providerKey);
    }
    return platformSet.has(m.platform);
  });

  const prelim = activeModels.map((m) => {
    const resolved = customResolver.resolveForModel(m.platform, m.endpoint_scope, m.key_id);
    const keys = m.platform === 'custom' && m.endpoint_scope
      ? Math.max(1, customScopeKeyCount.get(m.endpoint_scope) ?? (keyCountMap.get(resolved.providerKey) ?? 0))
      : Math.max(1, keyCountMap.get(resolved.providerKey) ?? 0);
    return {
      m,
      resolved,
      budget: effectiveMonthlyBudget(m, daysInMonth) * keys,
    };
  });

  const uncappedCountByScope = new Map();
  for (const { m, budget } of prelim) {
    if (budget === 0 && m.platform === 'custom' && m.endpoint_scope && (customScopeTokenCap.get(m.endpoint_scope) ?? 0) > 0) {
      uncappedCountByScope.set(m.endpoint_scope, (uncappedCountByScope.get(m.endpoint_scope) ?? 0) + 1);
    }
  }
  const seenUncappedByScope = new Map();

  const googleFlashSibling = activeModels.find(
    (m) => m.platform === 'google' && /^gemini-[\d.]+-flash(?!-lite)/i.test(m.model_id),
  )?.model_id;
  const googleFlashLiteSibling = activeModels.find(
    (m) => m.platform === 'google' && /^gemini-[\d.]+-flash-lite/i.test(m.model_id),
  )?.model_id;

  const isDeduplicatedGoogleAlias = (platform, modelId) => {
    if (platform !== 'google') return false;
    if (modelId === 'gemini-flash-latest' && googleFlashSibling) return true;
    if (modelId === 'gemini-flash-lite-latest' && googleFlashLiteSibling) return true;
    return false;
  };

  const resolvePoolKeyForModel = (platform, modelId, endpointScope) => {
    if (platform === 'custom') return `custom::${endpointScope || 'default'}::${modelId}`;
    if (platform === 'google') {
      if (modelId === 'gemini-flash-latest' && googleFlashSibling) {
        return `google::model::${googleFlashSibling}`;
      }
      if (modelId === 'gemini-flash-lite-latest' && googleFlashLiteSibling) {
        return `google::model::${googleFlashLiteSibling}`;
      }
      return `google::model::${modelId}`;
    }
    if (PER_MODEL_BUDGET_PLATFORMS.has(platform)) {
      return `${platform}::model::${modelId}`;
    }
    return inferPoolForPlatform(platform, modelId);
  };

  const liveResetByPool = new Map();
  const liveResetByPlatform = new Map();
  try {
    const pqsCols = getTableColumns(db, 'provider_quota_state');
    if (pqsCols.has('reset_at') && pqsCols.has('platform')) {
      const poolCol = pqsCols.has('quota_pool_key') ? 'quota_pool_key' : 'platform';
      for (const qs of db.prepare(`SELECT platform, ${poolCol} AS quota_pool_key, reset_at FROM provider_quota_state WHERE reset_at IS NOT NULL`).all()) {
        const iso = normalizeResetIso(qs.reset_at);
        if (!iso || Date.parse(iso) <= now) continue;
        const poolKey = qs.quota_pool_key || qs.platform;
        const prevPool = liveResetByPool.get(poolKey);
        if (!prevPool || iso < prevPool) liveResetByPool.set(poolKey, iso);
        const prevPlat = liveResetByPlatform.get(qs.platform);
        if (!prevPlat || iso < prevPlat) liveResetByPlatform.set(qs.platform, iso);
      }
    }
  } catch {}

  const ptStartMs = pacificMidnight(now, 0);
  const utcStartMs = Date.UTC(dNow.getUTCFullYear(), dNow.getUTCMonth(), dNow.getUTCDate());
  const oneMinuteAgo = now - 60_000;
  const fiveHoursAgo = now - TOKEN_USAGE_FIVE_HOUR_MS;
  const dayAgo = now - TOKEN_USAGE_DAY_MS;
  const utcPlatforms = [...UTC_DAILY_PLATFORMS, 'electronhub'];
  const utcPlaceholders = utcPlatforms.map(() => '?').join(', ');

  const rpdUsedByPlatform = new Map();
  const tpdUsedByPlatform = new Map();
  const rpdUsedUtcByPlatform = new Map();
  const tpdUsedUtcByPlatform = new Map();
  const rpmUsedByPlatform = new Map();
  const tpmUsedByPlatform = new Map();
  const rpdUsedByModel = new Map();
  const tpdUsedByModel = new Map();
  const rpmUsedByModel = new Map();
  const tpmUsedByModel = new Map();
  const oldest24hByPlatform = new Map();
  const oldest5hByPlatform = new Map();

  try {
    const rluCols = getTableColumns(db, 'rate_limit_usage');
    const tokensColExpr = rluCols.has('tokens') ? 'COALESCE(tokens, 0)' : '0';
    const hasModelCol = rluCols.has('model_id');
    const hasKeyIdCol = rluCols.has('key_id');
    const hasModelDbIdCol = rluCols.has('model_db_id');
    const modelSelectExpr = hasModelCol ? 'model_id' : "'' AS model_id";
    const keyIdSelectExpr = hasKeyIdCol ? 'key_id' : 'NULL AS key_id';
    const modelDbIdSelectExpr = hasModelDbIdCol ? 'model_db_id' : 'NULL AS model_db_id';
    const groupCols = ['platform'];
    if (hasModelCol) groupCols.push('model_id');
    if (hasKeyIdCol) groupCols.push('key_id');
    if (hasModelDbIdCol) groupCols.push('model_db_id');
    const groupByExpr = `GROUP BY ${groupCols.join(', ')}`;
    const windowCaseSql = `CASE WHEN platform = 'google' THEN ? WHEN platform IN (${utcPlaceholders}) THEN ? WHEN platform = 'onomeo' THEN ? ELSE ? END`;
    const queryFloorMs = Math.min(dayAgo, utcStartMs, ptStartMs);

    const rluRows = db.prepare(`
      SELECT platform, ${modelSelectExpr}, ${keyIdSelectExpr}, ${modelDbIdSelectExpr},
             SUM(CASE WHEN kind = 'request' AND created_at_ms > (${windowCaseSql}) THEN 1 ELSE 0 END) AS rpd_used,
             SUM(CASE WHEN kind = 'tokens' AND created_at_ms > (${windowCaseSql}) THEN ${tokensColExpr} ELSE 0 END) AS tpd_used,
             SUM(CASE WHEN kind = 'request' AND created_at_ms > ? THEN 1 ELSE 0 END) AS rpd_used_utc,
             SUM(CASE WHEN kind = 'tokens' AND created_at_ms > ? THEN ${tokensColExpr} ELSE 0 END) AS tpd_used_utc,
             SUM(CASE WHEN kind = 'request' AND created_at_ms > ? THEN 1 ELSE 0 END) AS rpm_used,
             SUM(CASE WHEN kind = 'tokens' AND created_at_ms > ? THEN ${tokensColExpr} ELSE 0 END) AS tpm_used,
             MIN(CASE WHEN kind = 'request' THEN created_at_ms END) AS oldest_req_24h,
             MIN(CASE WHEN kind = 'request' AND created_at_ms > ? THEN created_at_ms END) AS oldest_req_5h
      FROM rate_limit_usage
      WHERE created_at_ms > ?
      ${groupByExpr}
    `).all(
      ptStartMs, ...utcPlatforms, utcStartMs, fiveHoursAgo, dayAgo,
      ptStartMs, ...utcPlatforms, utcStartMs, fiveHoursAgo, dayAgo,
      utcStartMs, utcStartMs,
      oneMinuteAgo, oneMinuteAgo,
      fiveHoursAgo, queryFloorMs,
    );

    for (const r of rluRows) {
      const pk = customResolver.resolveForHistoricalRow(r.platform, r.key_id, r.model_db_id, r.model_id);
      const rpd = Number(r.rpd_used ?? 0);
      const tpd = Number(r.tpd_used ?? 0);
      const rpdUtc = Number(r.rpd_used_utc ?? 0);
      const tpdUtc = Number(r.tpd_used_utc ?? 0);
      const rpm = Number(r.rpm_used ?? 0);
      const tpm = Number(r.tpm_used ?? 0);
      if (rpd > 0) {
        rpdUsedByPlatform.set(pk, (rpdUsedByPlatform.get(pk) ?? 0) + rpd);
        if (r.model_id) rpdUsedByModel.set(`${pk}:${r.model_id}`, (rpdUsedByModel.get(`${pk}:${r.model_id}`) ?? 0) + rpd);
      }
      if (tpd > 0) {
        tpdUsedByPlatform.set(pk, (tpdUsedByPlatform.get(pk) ?? 0) + tpd);
        if (r.model_id) tpdUsedByModel.set(`${pk}:${r.model_id}`, (tpdUsedByModel.get(`${pk}:${r.model_id}`) ?? 0) + tpd);
      }
      if (rpdUtc > 0) {
        rpdUsedUtcByPlatform.set(pk, (rpdUsedUtcByPlatform.get(pk) ?? 0) + rpdUtc);
      }
      if (tpdUtc > 0) {
        tpdUsedUtcByPlatform.set(pk, (tpdUsedUtcByPlatform.get(pk) ?? 0) + tpdUtc);
      }
      if (rpm > 0) {
        rpmUsedByPlatform.set(pk, (rpmUsedByPlatform.get(pk) ?? 0) + rpm);
        if (r.model_id) rpmUsedByModel.set(`${pk}:${r.model_id}`, (rpmUsedByModel.get(`${pk}:${r.model_id}`) ?? 0) + rpm);
      }
      if (tpm > 0) {
        tpmUsedByPlatform.set(pk, (tpmUsedByPlatform.get(pk) ?? 0) + tpm);
        if (r.model_id) tpmUsedByModel.set(`${pk}:${r.model_id}`, (tpmUsedByModel.get(`${pk}:${r.model_id}`) ?? 0) + tpm);
      }
      if (r.oldest_req_24h != null) {
        const prev24 = oldest24hByPlatform.get(pk);
        if (prev24 === undefined || r.oldest_req_24h < prev24) oldest24hByPlatform.set(pk, r.oldest_req_24h);
      }
      if (r.oldest_req_5h != null) {
        const prev5 = oldest5hByPlatform.get(pk);
        if (prev5 === undefined || r.oldest_req_5h < prev5) oldest5hByPlatform.set(pk, r.oldest_req_5h);
      }
    }
  } catch {}

  const weeklyReqByPlatform = new Map();
  const weeklyTokByPlatform = new Map();
  const weeklyReqByModel = new Map();
  const weeklyTokByModel = new Map();
  const latencyByModel = new Map();
  const errorsByModel = new Map();
  try {
    const reqCols = getTableColumns(db, 'requests');
    if (reqCols.has('platform') && reqCols.has('model_id') && reqCols.has('created_at')) {
      const inExpr = reqCols.has('input_tokens') ? 'COALESCE(input_tokens, 0)' : '0';
      const outExpr = reqCols.has('output_tokens') ? 'COALESCE(output_tokens, 0)' : '0';
      const hasReqKeyId = reqCols.has('key_id');
      const hasReqModelDbId = reqCols.has('model_db_id');
      const reqKeyIdExpr = hasReqKeyId ? 'key_id' : 'NULL AS key_id';
      const reqModelDbIdExpr = hasReqModelDbId ? 'model_db_id' : 'NULL AS model_db_id';
      const wGroupCols = ['platform', 'model_id'];
      if (hasReqKeyId) wGroupCols.push('key_id');
      if (hasReqModelDbId) wGroupCols.push('model_db_id');
      for (const w of db.prepare(`
        SELECT platform, model_id, ${reqKeyIdExpr}, ${reqModelDbIdExpr},
               COUNT(*) AS reqs,
               SUM(${inExpr} + ${outExpr}) AS toks
        FROM requests
        WHERE datetime(created_at) >= datetime('now', '-7 days')
        GROUP BY ${wGroupCols.join(', ')}
      `).all()) {
        const pk = customResolver.resolveForHistoricalRow(w.platform, w.key_id, w.model_db_id, w.model_id);
        const reqs = Number(w.reqs ?? 0);
        const toks = Number(w.toks ?? 0);
        weeklyReqByPlatform.set(pk, (weeklyReqByPlatform.get(pk) ?? 0) + reqs);
        weeklyTokByPlatform.set(pk, (weeklyTokByPlatform.get(pk) ?? 0) + toks);
        if (w.model_id) {
          weeklyReqByModel.set(`${pk}:${w.model_id}`, (weeklyReqByModel.get(`${pk}:${w.model_id}`) ?? 0) + reqs);
          weeklyTokByModel.set(`${pk}:${w.model_id}`, (weeklyTokByModel.get(`${pk}:${w.model_id}`) ?? 0) + toks);
        }
      }

      const hasStatus = reqCols.has('status');
      const hasCaller = reqCols.has('caller');
      const hasOutputTokens = reqCols.has('output_tokens');
      const raCols = getTableColumns(db, 'request_attempts');
      const hasAttemptsJoin = reqCols.has('id') && raCols.has('request_id')
        && raCols.has('platform') && raCols.has('model_id')
        && raCols.has('outcome') && raCols.has('duration_ms');
      const latAcc = new Map();
      const emptyBucket = () => ({ sumMs: 0, samples: 0, tpsOut: 0, tpsMs: 0 });
      const addLatSample = (platform, modelId, isTest, sumMs, samples, tpsOut, tpsMs) => {
        if (!platform || !modelId || !(sumMs > 0) || !(samples > 0)) return;
        const k = `${platform}:${modelId}`;
        const prev = latAcc.get(k) || { chat: emptyBucket(), test: emptyBucket() };
        const bucket = Number(isTest) === 1 ? prev.test : prev.chat;
        bucket.sumMs += Number(sumMs);
        bucket.samples += Number(samples);
        if (Number(tpsOut) > 0 && Number(tpsMs) > 0) {
          bucket.tpsOut += Number(tpsOut);
          bucket.tpsMs += Number(tpsMs);
        }
        latAcc.set(k, prev);
      };
      const isTestExpr = hasCaller ? "CASE WHEN r.caller = 'model-test' THEN 1 ELSE 0 END" : '0';

      // 1. Prefer net single-attempt duration_ms from request_attempts for proxied calls
      //    (excludes prior fallback hops, backoff sleeps, and failed attempts).
      if (hasAttemptsJoin) {
        try {
          for (const ar of db.prepare(`
            SELECT a.platform, a.model_id,
                   ${isTestExpr} AS is_test,
                   SUM(a.duration_ms) AS sum_ms,
                   COUNT(*) AS samples,
                   ${hasOutputTokens ? 'SUM(CASE WHEN COALESCE(r.output_tokens, 0) > 0 THEN r.output_tokens ELSE 0 END)' : '0'} AS tps_out,
                   ${hasOutputTokens ? 'SUM(CASE WHEN COALESCE(r.output_tokens, 0) > 0 THEN a.duration_ms ELSE 0 END)' : '0'} AS tps_ms
            FROM request_attempts a
            JOIN requests r ON r.id = a.request_id
            WHERE datetime(r.created_at) >= datetime('now', '-30 days')
              ${hasStatus ? "AND r.status = 'success'" : ''}
              AND a.outcome IN ('ok', 'committed')
              AND a.duration_ms > 0
            GROUP BY a.platform, a.model_id, is_test
          `).all()) {
            addLatSample(ar.platform, ar.model_id, ar.is_test, ar.sum_ms, ar.samples, ar.tps_out, ar.tps_ms);
          }
        } catch {}
      }

      // 2. Include successful direct requests not traced in request_attempts (e.g. manual 'model-test'
      //    probes or custom endpoint checks), strictly excluding failed requests (status != 'success').
      if (reqCols.has('latency_ms')) {
        const ptrExpr = reqCols.has('attempts_request_id') ? 'COALESCE(r.attempts_request_id, r.id)' : 'r.id';
        const notTracedClause = hasAttemptsJoin
          ? `AND NOT EXISTS (
               SELECT 1 FROM request_attempts a
               WHERE a.request_id = ${ptrExpr}
                 AND a.outcome IN ('ok', 'committed')
                 AND a.duration_ms > 0
             )`
          : '';
        try {
          for (const lr of db.prepare(`
            SELECT r.platform, r.model_id,
                   ${isTestExpr} AS is_test,
                   SUM(r.latency_ms) AS sum_ms,
                   COUNT(*) AS samples,
                   ${hasOutputTokens ? 'SUM(CASE WHEN COALESCE(r.output_tokens, 0) > 0 THEN r.output_tokens ELSE 0 END)' : '0'} AS tps_out,
                   ${hasOutputTokens ? 'SUM(CASE WHEN COALESCE(r.output_tokens, 0) > 0 THEN r.latency_ms ELSE 0 END)' : '0'} AS tps_ms
            FROM requests r
            WHERE datetime(r.created_at) >= datetime('now', '-30 days')
              ${hasStatus ? "AND r.status = 'success'" : ''}
              AND r.latency_ms > 0
              ${notTracedClause}
            GROUP BY r.platform, r.model_id, is_test
          `).all()) {
            addLatSample(lr.platform, lr.model_id, lr.is_test, lr.sum_ms, lr.samples, lr.tps_out, lr.tps_ms);
          }
        } catch {}
      }

      // Hierarchical separation: real chat calls first; manual 'model-test' only as fallback when no chat exists.
      const ttfbAcc = new Map();
      if (reqCols.has('ttfb_ms')) {
        try {
          for (const tr of db.prepare(`
            SELECT r.platform, r.model_id,
                   ${isTestExpr} AS is_test,
                   SUM(r.ttfb_ms) AS sum_ttfb,
                   COUNT(*) AS samples
            FROM requests r
            WHERE datetime(r.created_at) >= datetime('now', '-30 days')
              ${hasStatus ? "AND r.status = 'success'" : ''}
              AND r.ttfb_ms > 0
            GROUP BY r.platform, r.model_id, is_test
          `).all()) {
            const sumTtfb = Number(tr.sum_ttfb ?? 0);
            const samples = Number(tr.samples ?? 0);
            if (!tr.platform || !tr.model_id || !(sumTtfb > 0) || !(samples > 0)) continue;
            const k = `${tr.platform}:${tr.model_id}`;
            const prev = ttfbAcc.get(k) || { chat: { sum: 0, samples: 0 }, test: { sum: 0, samples: 0 } };
            const bucket = Number(tr.is_test) === 1 ? prev.test : prev.chat;
            bucket.sum += sumTtfb;
            bucket.samples += samples;
            ttfbAcc.set(k, prev);
          }
        } catch {}
      }

      for (const [key, acc] of latAcc) {
        const useChat = acc.chat.samples > 0;
        const primary = useChat ? acc.chat : acc.test;
        if (primary.samples > 0 && primary.sumMs > 0) {
          const tpsRaw = primary.tpsMs > 0 && primary.tpsOut > 0 ? (primary.tpsOut / (primary.tpsMs / 1000)) : null;
          const avgTokensPerSec = tpsRaw != null ? (tpsRaw >= 10 ? Math.round(tpsRaw) : Math.round(tpsRaw * 10) / 10) : null;
          const ttfbEntry = ttfbAcc.get(key);
          const ttfbBucket = ttfbEntry ? (useChat ? ttfbEntry.chat : ttfbEntry.test) : null;
          const avgTtfbMs = (ttfbBucket && ttfbBucket.samples > 0 && ttfbBucket.sum > 0)
            ? Math.round(ttfbBucket.sum / ttfbBucket.samples)
            : null;
          latencyByModel.set(key, {
            avgLatencyMs: Math.round(primary.sumMs / primary.samples),
            latencySamples: primary.samples,
            latencySource: useChat ? 'chat' : 'test',
            avgTokensPerSec,
            avgTtfbMs,
            ttfbSamples: ttfbBucket ? ttfbBucket.samples : 0,
            testSamples: acc.test.samples,
            testLatencyMs: acc.test.samples > 0 && acc.test.sumMs > 0 ? Math.round(acc.test.sumMs / acc.test.samples) : null,
          });
        }
      }

      // 3. Monthly error counts per model grouped with FreeLLMAPI analytics.ts categories (only when > 0).
      if (hasStatus) {
        const errExpr = reqCols.has('error')
          ? `CASE
               WHEN lower(COALESCE(error, '')) LIKE '%429%' OR lower(COALESCE(error, '')) LIKE '%rate limit%' OR lower(COALESCE(error, '')) LIKE '%too many%' OR lower(COALESCE(error, '')) LIKE '%quota%' THEN 'Rate Limited (429)'
               WHEN lower(COALESCE(error, '')) LIKE '%401%' OR lower(COALESCE(error, '')) LIKE '%unauthorized%' OR lower(COALESCE(error, '')) LIKE '%invalid api key%' OR lower(COALESCE(error, '')) LIKE '%invalid_api_key%' OR lower(COALESCE(error, '')) LIKE '%incorrect api key%' THEN 'Auth Error (401)'
               WHEN lower(COALESCE(error, '')) LIKE '%403%' OR lower(COALESCE(error, '')) LIKE '%forbidden%' THEN 'Forbidden (403)'
               WHEN lower(COALESCE(error, '')) LIKE '%404%' OR lower(COALESCE(error, '')) LIKE '%not found%' THEN 'Not Found (404)'
               WHEN lower(COALESCE(error, '')) LIKE '%timeout%' OR lower(COALESCE(error, '')) LIKE '%timed out%' OR lower(COALESCE(error, '')) LIKE '%etimedout%' OR lower(COALESCE(error, '')) LIKE '%econnrefused%' THEN 'Timeout/Connection'
               WHEN lower(COALESCE(error, '')) LIKE '%500%' OR lower(COALESCE(error, '')) LIKE '%internal server%' THEN 'Server Error (500)'
               WHEN lower(COALESCE(error, '')) LIKE '%503%' OR lower(COALESCE(error, '')) LIKE '%unavailable%' THEN 'Unavailable (503)'
               ELSE 'Other'
             END`
          : "'Other'";
        try {
          for (const er of db.prepare(`
            SELECT platform, model_id,
                   ${errExpr} AS error_category,
                   COUNT(*) AS cnt
            FROM requests
            WHERE status = 'error'
              AND datetime(created_at) >= datetime('now', '-30 days')
            GROUP BY platform, model_id, error_category
            ORDER BY cnt DESC, error_category ASC
          `).all()) {
            const cnt = Number(er.cnt ?? 0);
            if (!er.platform || !er.model_id || cnt <= 0) continue;
            const k = `${er.platform}:${er.model_id}`;
            if (!errorsByModel.has(k)) errorsByModel.set(k, []);
            errorsByModel.get(k).push({ category: er.error_category, count: cnt });
          }
        } catch {}
      }
    }
  } catch {}

  const TIER_VALUE = { Frontier: 4, Large: 3, Medium: 2, Small: 1 };
  const intelComposites = prelim.map(({ m }) => {
    const tierVal = TIER_VALUE[m.size_label] ?? 0;
    const rank = Number(m.intelligence_rank ?? 999);
    if (tierVal === 0 && rank >= 999) return null;
    return tierVal * 1000 - Math.sqrt(Math.max(1, rank)) * 31;
  });
  const validComps = intelComposites.filter((v) => v != null);
  const minIntelComp = validComps.length > 0 ? Math.min(...validComps) : 0;
  const maxIntelComp = validComps.length > 0 ? Math.max(...validComps) : 0;

  const monthlyResetIso = nextMonthUtcIso(now);

  const modelBudgets = prelim.map(({ m, resolved, budget }, idxModel) => {
    const providerKey = resolved.providerKey;
    let resolvedBudget = budget;
    if (resolvedBudget === 0 && m.platform === 'custom' && m.endpoint_scope) {
      const cap = customScopeTokenCap.get(m.endpoint_scope) ?? 0;
      const count = uncappedCountByScope.get(m.endpoint_scope) ?? 0;
      if (cap > 0 && count > 0) {
        const idx = seenUncappedByScope.get(m.endpoint_scope) ?? 0;
        seenUncappedByScope.set(m.endpoint_scope, idx + 1);
        resolvedBudget = Math.floor(cap / count) + (idx === 0 ? cap % count : 0);
      }
    }
    const rawKeys = m.platform === 'custom' && m.endpoint_scope
      ? (customScopeKeyCount.get(m.endpoint_scope) ?? (keyCountMap.get(providerKey) ?? 0))
      : (keyCountMap.get(providerKey) ?? 0);
    const keys = Math.max(1, rawKeys);

    const poolKey = resolvePoolKeyForModel(m.platform, m.model_id, m.endpoint_scope);
    const { resetAt, resetCadence } = resolveResetSchedule(
      m.platform, poolKey, now, liveResetByPool, liveResetByPlatform, oldest24hByPlatform, oldest5hByPlatform,
    );
    const modelMonthlyCadence = CREDIT_BALANCE_PLATFORMS.has(m.platform) ? 'credits' : 'monthly';
    const modelMonthlyResetAt = modelMonthlyCadence === 'credits' ? null : monthlyResetIso;
    const isAliasDuplicate = isDeduplicatedGoogleAlias(m.platform, m.model_id);
    const isSharedPool = !PER_MODEL_BUDGET_PLATFORMS.has(m.platform);

    const perKeyTpd = effectiveDailyBudget(m);
    const scaledTpdLimit = perKeyTpd > 0 ? perKeyTpd * keys : null;
    const scaledRpdLimit = (m.rpd_limit != null && m.rpd_limit > 0) ? m.rpd_limit * keys : null;
    const scaledRpmLimit = (m.rpm_limit != null && m.rpm_limit > 0) ? m.rpm_limit * keys : null;
    const scaledTpmLimit = (m.tpm_limit != null && m.tpm_limit > 0) ? m.tpm_limit * keys : null;
    const rpdUsed = rpdUsedByModel.get(`${providerKey}:${m.model_id}`) ?? 0;
    const tpdUsed = tpdUsedByModel.get(`${providerKey}:${m.model_id}`) ?? 0;
    const rpmUsed = rpmUsedByModel.get(`${providerKey}:${m.model_id}`) ?? 0;
    const tpmUsed = tpmUsedByModel.get(`${providerKey}:${m.model_id}`) ?? 0;
    const weeklyReqUsed = weeklyReqByModel.get(`${providerKey}:${m.model_id}`) ?? 0;
    const weeklyTokUsed = weeklyTokByModel.get(`${providerKey}:${m.model_id}`) ?? 0;
    const monthlyUsed = usageByModel.get(`${m.platform}:${m.model_id}`) ?? 0;
    const monthlyBudgetKind = resolveMonthlyBudgetKind(m, resolvedBudget, resetCadence);
    const rawOv = overrideByKey.get(`${m.platform}\0${m.model_id}`) ?? m.overrides_json;
    const { overrideFields } = parseOverrideDetails(rawOv);
    const isUserOverriddenLimit = overrideFields.some((f) =>
      f === 'tpdLimit' || f === 'rpdLimit' || f === 'tpmLimit' || f === 'rpmLimit' || f === 'monthlyTokenBudget',
    );

    let monthlyRemaining = 0;
    let monthlyExpired = 0;
    if (resolvedBudget > 0) {
      if (monthlyBudgetKind === 'daily_projected' && scaledTpdLimit != null && scaledTpdLimit > 0) {
        monthlyRemaining = Math.max(0, scaledTpdLimit - tpdUsed) + (remainingFutureDays * scaledTpdLimit);
        monthlyExpired = Math.max(0, resolvedBudget - monthlyRemaining - Math.min(resolvedBudget, monthlyUsed));
      } else {
        monthlyRemaining = Math.max(0, resolvedBudget - monthlyUsed);
      }
    }

    const monthlyReqBudget = scaledRpdLimit != null ? scaledRpdLimit * daysInMonth : null;
    const monthlyReqRemaining = scaledRpdLimit != null
      ? Math.max(0, scaledRpdLimit - rpdUsed) + (remainingFutureDays * scaledRpdLimit)
      : null;
    const theoreticalDailyTokens = (scaledRpdLimit != null && m.tpm_limit != null && m.tpm_limit > 0)
      ? scaledRpdLimit * m.tpm_limit
      : null;

    let dailyTokenBudget = 0;
    let dailyTokenKind = 'none';
    if (scaledTpdLimit != null && scaledTpdLimit > 0) {
      dailyTokenBudget = scaledTpdLimit;
      dailyTokenKind = 'tpd_real';
    } else if (resolvedBudget > 0 && monthlyBudgetKind === 'monthly_real') {
      dailyTokenBudget = Math.round(resolvedBudget / daysInMonth);
      dailyTokenKind = 'monthly_paced';
    } else if (resolvedBudget > 0 && monthlyBudgetKind === 'catalog_est') {
      dailyTokenBudget = Math.round(resolvedBudget / daysInMonth);
      dailyTokenKind = 'catalog_est_daily';
    }
    const dailyTokenRemaining = dailyTokenBudget > 0 ? Math.max(0, dailyTokenBudget - tpdUsed) : 0;
    const weeklyTokenBudget = dailyTokenBudget > 0 ? dailyTokenBudget * 7 : 0;
    const weeklyReqBudget = scaledRpdLimit != null ? scaledRpdLimit * 7 : null;

    const compVal = intelComposites[idxModel];
    let freellmapiIntel = null;
    if (compVal != null) {
      freellmapiIntel = maxIntelComp > minIntelComp
        ? Math.round(((compVal - minIntelComp) / (maxIntelComp - minIntelComp)) * 1000) / 10
        : 100;
    }
    const latInfo = latencyByModel.get(`${m.platform}:${m.model_id}`) || null;
    const errorsMonthly = errorsByModel.get(`${m.platform}:${m.model_id}`) || [];

    return {
      modelDbId: m.model_db_id,
      displayName: m.display_name || m.model_id,
      platform: m.platform,
      providerKey,
      providerLabel: resolved.providerLabel,
      isCustom: resolved.isCustom,
      endpointHost: resolved.endpointHost || '',
      modelId: m.model_id,
      priority: m.priority ?? 999,
      intelligenceRank: m.intelligence_rank,
      sizeLabel: m.size_label || '',
      freellmapiIntel,
      contextWindow: m.context_window != null ? Number(m.context_window) : null,
      supportsVision: Boolean(m.supports_vision),
      supportsTools: Boolean(m.supports_tools),
      avgLatencyMs: latInfo ? latInfo.avgLatencyMs : null,
      latencySamples: latInfo ? latInfo.latencySamples : 0,
      latencySource: latInfo ? latInfo.latencySource : null,
      avgTokensPerSec: latInfo ? latInfo.avgTokensPerSec : null,
      avgTtfbMs: latInfo ? latInfo.avgTtfbMs : null,
      ttfbSamples: latInfo ? latInfo.ttfbSamples : 0,
      testSamples: latInfo ? latInfo.testSamples : 0,
      testLatencyMs: latInfo ? latInfo.testLatencyMs : null,
      errorsMonthly,
      hasKey: rawKeys > 0,
      budget: resolvedBudget,
      monthlyRemaining,
      monthlyExpired,
      monthlyBudgetKind,
      dailyTokenBudget,
      dailyTokenRemaining,
      dailyTokenKind,
      weeklyTokenBudget,
      weeklyTokUsed,
      weeklyReqBudget,
      weeklyReqUsed,
      rawCatalogBudgetText: m.monthly_token_budget || '',
      overrideFields,
      isUserOverriddenLimit,
      used: monthlyUsed,
      enabled: m.enabled === 1,
      inChain: m.enabled === 1,
      activeKeys: keys,
      rpmLimit: m.rpm_limit ?? null,
      scaledRpmLimit,
      rpmUsed,
      rpdLimit: m.rpd_limit ?? null,
      scaledRpdLimit,
      rpdUsed,
      monthlyReqBudget,
      monthlyReqRemaining,
      tpmLimit: m.tpm_limit ?? null,
      scaledTpmLimit,
      tpmUsed,
      theoreticalDailyTokens,
      tpdLimit: perKeyTpd > 0 ? perKeyTpd : null,
      scaledTpdLimit,
      tpdUsed,
      isAliasDuplicate,
      isSharedPool,
      resetAt,
      resetCadence,
      monthlyResetAt: modelMonthlyResetAt,
      monthlyResetCadence: modelMonthlyCadence,
      poolKey,
    };
  });

  const poolMap = new Map();
  for (let i = 0; i < modelBudgets.length; i++) {
    const mb = modelBudgets[i];
    const poolKey = mb.poolKey;
    const existing = poolMap.get(poolKey);
    if (existing) {
      existing.budget = Math.max(existing.budget, mb.budget);
      existing.used += mb.used;
      existing.tpdLimit = Math.max(existing.tpdLimit ?? 0, mb.scaledTpdLimit ?? 0) || null;
      existing.tpdUsed += mb.tpdUsed;
      existing.rpdLimit = Math.max(existing.rpdLimit ?? 0, mb.scaledRpdLimit ?? 0) || null;
      existing.modelCount += 1;
      if (existing.monthlyBudgetKind !== 'daily_projected' && mb.monthlyBudgetKind === 'daily_projected') {
        existing.monthlyBudgetKind = 'daily_projected';
      } else if (existing.monthlyBudgetKind !== 'monthly_real' && mb.monthlyBudgetKind === 'monthly_real' && existing.monthlyBudgetKind !== 'daily_projected') {
        existing.monthlyBudgetKind = 'monthly_real';
      }
      if (mb.resetAt && (!existing.resetAt || mb.resetAt < existing.resetAt)) {
        existing.resetAt = mb.resetAt;
        existing.resetCadence = mb.resetCadence;
      }
    } else {
      poolMap.set(poolKey, {
        poolKey,
        platform: mb.platform,
        providerKey: mb.providerKey,
        providerLabel: mb.providerLabel,
        isCustom: mb.isCustom,
        endpointHost: mb.endpointHost,
        budget: mb.budget,
        remaining: 0,
        expired: 0,
        dailyTokenBudget: 0,
        dailyTokenRemaining: 0,
        dailyTokenCappedUsed: 0,
        dailyTokenKind: 'none',
        monthlyBudgetKind: mb.monthlyBudgetKind,
        used: mb.used,
        tpdLimit: mb.scaledTpdLimit ?? null,
        tpdUsed: mb.tpdUsed,
        rpdLimit: mb.scaledRpdLimit ?? null,
        modelCount: 1,
        resetAt: mb.resetAt,
        resetCadence: mb.resetCadence,
        monthlyResetAt: mb.monthlyResetAt,
        monthlyResetCadence: mb.monthlyResetCadence,
      });
    }
  }
  for (const p of poolMap.values()) {
    if (p.budget <= 0) {
      p.remaining = 0;
      p.expired = 0;
    } else if (p.monthlyBudgetKind === 'daily_projected' && p.tpdLimit != null && p.tpdLimit > 0) {
      p.remaining = Math.max(0, p.tpdLimit - p.tpdUsed) + (remainingFutureDays * p.tpdLimit);
      p.expired = Math.max(0, p.budget - p.remaining - Math.min(p.budget, p.used));
    } else {
      p.remaining = Math.max(0, p.budget - p.used);
      p.expired = 0;
    }

    if (p.tpdLimit != null && p.tpdLimit > 0) {
      p.dailyTokenBudget = p.tpdLimit;
      p.dailyTokenKind = 'tpd_real';
    } else if (p.budget > 0 && p.monthlyBudgetKind === 'monthly_real') {
      p.dailyTokenBudget = Math.round(p.budget / daysInMonth);
      p.dailyTokenKind = 'monthly_paced';
    } else if (p.budget > 0 && p.monthlyBudgetKind === 'catalog_est') {
      p.dailyTokenBudget = Math.round(p.budget / daysInMonth);
      p.dailyTokenKind = 'catalog_est_daily';
    } else {
      p.dailyTokenBudget = 0;
      p.dailyTokenKind = 'none';
    }
    p.dailyTokenCappedUsed = p.dailyTokenBudget > 0 ? Math.min(p.dailyTokenBudget, p.tpdUsed) : 0;
    p.dailyTokenRemaining = p.dailyTokenBudget > 0 ? Math.max(0, p.dailyTokenBudget - p.tpdUsed) : 0;
  }
  const pools = [...poolMap.values()].sort(
    (a, b) => b.budget - a.budget || a.poolKey.localeCompare(b.poolKey),
  );

  const providerMap = new Map();
  for (const p of pools) {
    const pk = p.providerKey;
    const existing = providerMap.get(pk);
    const poolCappedUsed = p.budget > 0 ? Math.min(p.budget, p.used) : 0;
    const isSharedPool = !PER_MODEL_BUDGET_PLATFORMS.has(p.platform);
    if (existing) {
      existing.budget += p.budget;
      existing.used += poolCappedUsed;
      existing.remaining += p.remaining;
      existing.expired += p.expired;
      existing.dailyTokenBudget += p.dailyTokenBudget;
      existing.dailyTokenRemaining += p.dailyTokenRemaining;
      existing.dailyTokenCappedUsed += p.dailyTokenCappedUsed;
      if (p.tpdLimit != null && p.tpdLimit > 0) {
        existing.tpdLimit = (existing.tpdLimit ?? 0) + p.tpdLimit;
      }
      if (existing.dailyTokenKind !== 'tpd_real' && p.dailyTokenKind === 'tpd_real') {
        existing.dailyTokenKind = 'tpd_real';
      } else if (existing.dailyTokenKind === 'none' && p.dailyTokenKind !== 'none') {
        existing.dailyTokenKind = p.dailyTokenKind;
      } else if (existing.dailyTokenKind === 'catalog_est_daily' && p.dailyTokenKind === 'monthly_paced') {
        existing.dailyTokenKind = 'monthly_paced';
      }
      if (existing.monthlyBudgetKind === 'none' && p.monthlyBudgetKind !== 'none') {
        existing.monthlyBudgetKind = p.monthlyBudgetKind;
      } else if (existing.monthlyBudgetKind !== 'monthly_real' && p.monthlyBudgetKind === 'monthly_real') {
        existing.monthlyBudgetKind = 'monthly_real';
      } else if (existing.monthlyBudgetKind === 'catalog_est' && p.monthlyBudgetKind === 'daily_projected') {
        existing.monthlyBudgetKind = 'daily_projected';
      }
      if (p.resetAt && (!existing.resetAt || p.resetAt < existing.resetAt || (p.resetCadence === 'live_header' && existing.resetCadence !== 'live_header'))) {
        existing.resetAt = p.resetAt;
        existing.resetCadence = p.resetCadence;
      }
    } else {
      providerMap.set(pk, {
        platform: pk,
        providerKey: pk,
        rawPlatform: p.platform,
        providerLabel: p.providerLabel,
        isCustom: p.isCustom,
        endpointHost: p.endpointHost,
        budget: p.budget,
        monthlyBudgetKind: p.monthlyBudgetKind,
        used: poolCappedUsed,
        allUsed: 0,
        remaining: p.remaining,
        expired: p.expired,
        dailyTokenBudget: p.dailyTokenBudget,
        dailyTokenRemaining: p.dailyTokenRemaining,
        dailyTokenCappedUsed: p.dailyTokenCappedUsed,
        dailyTokenKind: p.dailyTokenKind,
        modelCount: 0,
        unpublishedCount: 0,
        rpdUsed: rpdUsedByPlatform.get(pk) ?? 0,
        rpdLimit: null,
        rpdRemaining: null,
        rpmUsed: rpmUsedByPlatform.get(pk) ?? 0,
        tpmUsed: tpmUsedByPlatform.get(pk) ?? 0,
        weeklyReqUsed: weeklyReqByPlatform.get(pk) ?? 0,
        weeklyTokUsed: weeklyTokByPlatform.get(pk) ?? 0,
        weeklyTokenBudget: 0,
        weeklyReqBudget: null,
        monthlyReqBudget: null,
        monthlyReqRemaining: null,
        tpdUsed: tpdUsedByPlatform.get(pk) ?? 0,
        tpdLimit: p.tpdLimit ?? null,
        tpdRemaining: null,
        rpmMax: null,
        tpmMax: null,
        hasUserOverrides: false,
        resetAt: p.resetAt,
        resetCadence: p.resetCadence,
        monthlyResetAt: p.monthlyResetAt,
        monthlyResetCadence: p.monthlyResetCadence,
        isSharedPool,
        activeCooldowns: resolvedCooldownsByPlatform.get(pk) ?? activeCooldownsByPlatform.get(pk) ?? 0,
        totalKeys: resolvedTotalKeysByPlatform.get(pk) ?? totalKeysByPlatform.get(pk) ?? 0,
        healthyKeys: resolvedHealthyKeysByPlatform.get(pk) ?? healthyKeysByPlatform.get(pk) ?? 0,
        rateLimitedKeys: resolvedRateLimitedKeysByPlatform.get(pk) ?? rateLimitedKeysByPlatform.get(pk) ?? 0,
      });
    }
  }

  for (let i = 0; i < modelBudgets.length; i++) {
    const mb = modelBudgets[i];
    const summary = providerMap.get(mb.providerKey);
    if (!summary) continue;
    summary.modelCount += 1;
    summary.allUsed += mb.used;
    if (mb.budget <= 0) summary.unpublishedCount += 1;
    if (mb.isUserOverriddenLimit) summary.hasUserOverrides = true;
    if (mb.rpmLimit != null && mb.rpmLimit > 0) {
      summary.rpmMax = Math.max(summary.rpmMax ?? 0, mb.rpmLimit);
    }
    if (mb.tpmLimit != null && mb.tpmLimit > 0) {
      summary.tpmMax = Math.max(summary.tpmMax ?? 0, mb.tpmLimit);
    }
    if (mb.scaledRpdLimit != null && mb.scaledRpdLimit > 0 && !mb.isAliasDuplicate) {
      if (summary.isSharedPool) {
        summary.rpdLimit = Math.max(summary.rpdLimit ?? 0, mb.scaledRpdLimit);
      } else {
        summary.rpdLimit = (summary.rpdLimit ?? 0) + mb.scaledRpdLimit;
      }
    }
  }

  for (const summary of providerMap.values()) {
    const capInfo = keyDailyCapByPlatform.get(summary.platform);
    const rpdUsedUtc = rpdUsedUtcByPlatform.get(summary.platform) ?? 0;
    const tpdUsedUtc = tpdUsedUtcByPlatform.get(summary.platform) ?? 0;

    summary.dailyRequestCap = null;
    summary.dailyRequestCapSource = null;
    summary.dailyRequestCapApplied = false;
    summary.partialDailyRequestCap = null;
    summary.dailyRequestCapKeys = capInfo ? capInfo.reqOverrideCount : 0;

    summary.dailyTokenCap = null;
    summary.dailyTokenCapSource = null;
    summary.dailyTokenCapApplied = false;
    summary.partialDailyTokenCap = null;
    summary.dailyTokenCapKeys = capInfo ? capInfo.tokOverrideCount : 0;

    summary.hasDailyCapOverride = Boolean(capInfo && (capInfo.reqOverrideCount > 0 || capInfo.tokOverrideCount > 0));
    summary.rpdUsedUtc = rpdUsedUtc;
    summary.tpdUsedUtc = tpdUsedUtc;

    if (capInfo && capInfo.healthyKeys > 0) {
      if (capInfo.reqAllCapped && capInfo.reqSum > 0) {
        summary.dailyRequestCap = capInfo.reqSum;
        summary.dailyRequestCapSource = capInfo.reqOverrideCount > 0 ? 'key' : (capInfo.reqUsedEnv ? 'env' : 'default');
        const binds = summary.rpdLimit == null || summary.rpdLimit <= 0 || capInfo.reqSum <= summary.rpdLimit;
        if (binds) {
          summary.rpdLimit = capInfo.reqSum;
          summary.rpdUsed = rpdUsedUtc;
          summary.dailyRequestCapApplied = true;
        }
      } else if (capInfo.reqOverrideCount > 0) {
        summary.partialDailyRequestCap = {
          cappedKeys: capInfo.reqOverrideCount,
          totalKeys: capInfo.healthyKeys,
          capSum: capInfo.reqOverrideSum,
        };
      }

      if (capInfo.tokAllCapped && capInfo.tokSum > 0) {
        summary.dailyTokenCap = capInfo.tokSum;
        summary.dailyTokenCapSource = capInfo.tokOverrideCount > 0 ? 'key' : (capInfo.tokUsedEnv ? 'env' : 'default');
        const bindsTpd = summary.tpdLimit == null || summary.tpdLimit <= 0 || capInfo.tokSum <= summary.tpdLimit;
        const bindsBudget = summary.dailyTokenBudget <= 0 || capInfo.tokSum < summary.dailyTokenBudget;
        if (bindsTpd) {
          summary.tpdLimit = capInfo.tokSum;
          summary.tpdUsed = tpdUsedUtc;
          summary.dailyTokenCapApplied = true;
        }
        if (bindsTpd || bindsBudget) {
          summary.dailyTokenBudget = capInfo.tokSum;
          summary.dailyTokenCappedUsed = Math.min(capInfo.tokSum, tpdUsedUtc);
          summary.dailyTokenRemaining = Math.max(0, capInfo.tokSum - tpdUsedUtc);
          summary.dailyTokenKind = 'tpd_real';
          summary.dailyTokenCapApplied = true;
        }
      } else if (capInfo.tokOverrideCount > 0) {
        summary.partialDailyTokenCap = {
          cappedKeys: capInfo.tokOverrideCount,
          totalKeys: capInfo.healthyKeys,
          capSum: capInfo.tokOverrideSum,
        };
      }
    }

    summary.rpdRemaining = summary.rpdLimit != null ? Math.max(0, summary.rpdLimit - summary.rpdUsed) : null;
    summary.tpdRemaining = summary.tpdLimit != null ? Math.max(0, summary.tpdLimit - summary.tpdUsed) : null;
    summary.weeklyTokenBudget = summary.dailyTokenBudget > 0 ? summary.dailyTokenBudget * 7 : 0;
    if (summary.rpdLimit != null && summary.rpdLimit > 0) {
      summary.monthlyReqBudget = summary.rpdLimit * daysInMonth;
      summary.monthlyReqRemaining = Math.max(0, summary.rpdLimit - summary.rpdUsed) + (remainingFutureDays * summary.rpdLimit);
      summary.weeklyReqBudget = summary.rpdLimit * 7;
    }
  }

  const providers = [...providerMap.values()].sort(
    (a, b) => (b.dailyTokenBudget ?? 0) - (a.dailyTokenBudget ?? 0) || (b.rpdLimit ?? 0) - (a.rpdLimit ?? 0) || b.modelCount - a.modelCount || a.platform.localeCompare(b.platform),
  );

  const totalBudget = pools.reduce((s, p) => s + p.budget, 0);
  const totalRemaining = pools.reduce((s, p) => s + p.remaining, 0);
  const totalExpired = pools.reduce((s, p) => s + p.expired, 0);
  const totalUsed = modelBudgets.reduce((s, m) => s + m.used, 0);
  const cappedUsed = pools.filter((p) => p.budget > 0).reduce((s, p) => s + Math.min(p.budget, p.used), 0);
  const totalDailyTokenBudget = providers.reduce((s, p) => s + p.dailyTokenBudget, 0);
  const totalDailyTokenRemaining = providers.reduce((s, p) => s + p.dailyTokenRemaining, 0);
  const totalDailyTokenUsedCapped = providers.reduce((s, p) => s + p.dailyTokenCappedUsed, 0);

  let totalRpdLimit = 0;
  let totalRpdUsedCapped = 0;
  let totalRpdUsedAll = 0;
  let totalTpdLimit = 0;
  let totalTpdUsedCapped = 0;
  let totalTpdUsedAll = 0;
  for (const p of providers) {
    totalRpdUsedAll += p.rpdUsed;
    totalTpdUsedAll += p.tpdUsed;
    if (p.rpdLimit != null && p.rpdLimit > 0) {
      totalRpdLimit += p.rpdLimit;
      totalRpdUsedCapped += Math.min(p.rpdLimit, p.rpdUsed);
    }
    if (p.tpdLimit != null && p.tpdLimit > 0) {
      totalTpdLimit += p.tpdLimit;
      totalTpdUsedCapped += Math.min(p.tpdLimit, p.tpdUsed);
    }
  }

  return {
    totalBudget,
    totalRemaining,
    totalExpired,
    totalUsed,
    cappedUsed,
    monthlyResetAt: monthlyResetIso,
    calendar: {
      year: dNow.getUTCFullYear(),
      month: dNow.getUTCMonth() + 1,
      dayOfMonth,
      daysInMonth,
      remainingFutureDays,
      remainingDaysInclusive: 1 + remainingFutureDays,
    },
    daily: {
      totalRpdLimit,
      totalRpdUsedCapped,
      totalRpdUsedAll,
      totalRpdRemaining: Math.max(0, totalRpdLimit - totalRpdUsedCapped),
      totalTpdLimit,
      totalTpdUsedCapped,
      totalTpdUsedAll,
      totalTpdRemaining: Math.max(0, totalTpdLimit - totalTpdUsedCapped),
      totalDailyTokenBudget,
      totalDailyTokenRemaining,
      totalDailyTokenUsedCapped,
    },
    weekly: {
      totalTokenBudget: totalDailyTokenBudget * 7,
      totalTokensUsedAll: providers.reduce((s, p) => s + p.weeklyTokUsed, 0),
      totalReqBudget: totalRpdLimit * 7,
      totalReqUsedAll: providers.reduce((s, p) => s + p.weeklyReqUsed, 0),
    },
    models: modelBudgets,
    pools,
    providers,
  };
}

function computeAnalytics(db, { range = '24h', tzOffsetMin = 0 } = {}) {
  const safeRange = range === '7d' || range === '30d' ? range : '24h';
  const offsetInt = Number.isFinite(Number(tzOffsetMin))
    ? Math.max(-720, Math.min(840, Math.trunc(Number(tzOffsetMin))))
    : 0;
  const tzModifier = `${offsetInt >= 0 ? '+' : ''}${offsetInt} minutes`;
  const sinceModifier = safeRange === '24h' ? '-24 hours' : safeRange === '7d' ? '-7 days' : '-30 days';
  const bucketExpr = safeRange === '24h'
    ? "strftime('%Y-%m-%dT%H:00:00', datetime(created_at, ?))"
    : "strftime('%Y-%m-%d', datetime(created_at, ?))";

  const empty = {
    range: safeRange,
    summary: {
      totalRequests: 0,
      successCount: 0,
      failureCount: 0,
      successRate: 0,
      inputTokens: 0,
      outputTokens: 0,
      avgLatencyMs: 0,
      avgTtfbMs: null,
    },
    timeline: [],
    byPlatform: [],
  };

  const reqCols = getTableColumns(db, 'requests');
  if (!reqCols.has('platform') || !reqCols.has('status') || !reqCols.has('created_at')) {
    return empty;
  }

  const avgLatExpr = "CAST(ROUND(COALESCE(AVG(CASE WHEN status = 'success' AND latency_ms > 0 THEN latency_ms END), 0)) AS INTEGER)";
  const ttfbExpr = reqCols.has('ttfb_ms')
    ? "CAST(ROUND(AVG(CASE WHEN status = 'success' AND ttfb_ms > 0 THEN ttfb_ms END)) AS INTEGER)"
    : 'NULL';
  const whereWindow = `datetime(created_at) >= datetime('now', '${sinceModifier}')`;

  try {
    const sumRow = db.prepare(`
      SELECT
        COUNT(*) AS totalRequests,
        COALESCE(SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END), 0) AS successCount,
        COALESCE(SUM(CASE WHEN status != 'success' AND status != 'canceled' THEN 1 ELSE 0 END), 0) AS failureCount,
        COALESCE(SUM(input_tokens), 0) AS inputTokens,
        COALESCE(SUM(output_tokens), 0) AS outputTokens,
        ${avgLatExpr} AS avgLatencyMs,
        ${ttfbExpr} AS avgTtfbMs
      FROM requests
      WHERE ${whereWindow}
    `).get() || {};

    const totalReq = Number(sumRow.totalRequests ?? 0);
    const okCount = Number(sumRow.successCount ?? 0);

    const timeline = db.prepare(`
      SELECT
        ${bucketExpr} AS timestamp,
        COALESCE(SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END), 0) AS successCount,
        COALESCE(SUM(CASE WHEN status != 'success' AND status != 'canceled' THEN 1 ELSE 0 END), 0) AS failureCount,
        COALESCE(SUM(input_tokens), 0) AS inputTokens,
        COALESCE(SUM(output_tokens), 0) AS outputTokens
      FROM requests
      WHERE ${whereWindow}
      GROUP BY timestamp
      ORDER BY timestamp ASC
    `).all(tzModifier).map((r) => ({
      timestamp: r.timestamp,
      successCount: Number(r.successCount ?? 0),
      failureCount: Number(r.failureCount ?? 0),
      inputTokens: Number(r.inputTokens ?? 0),
      outputTokens: Number(r.outputTokens ?? 0),
    }));

    const customResolver = buildCustomGroupResolver(db);
    const hasReqKeyId = reqCols.has('key_id');
    const hasReqModelDbId = reqCols.has('model_db_id');
    const hasReqModelId = reqCols.has('model_id');
    const hasReqTtfb = reqCols.has('ttfb_ms');
    const hasReqLat = reqCols.has('latency_ms');
    const hasReqInTok = reqCols.has('input_tokens');
    const hasReqOutTok = reqCols.has('output_tokens');
    const selKeyId = hasReqKeyId ? 'key_id' : 'NULL AS key_id';
    const selModelDbId = hasReqModelDbId ? 'model_db_id' : 'NULL AS model_db_id';
    const selModelId = hasReqModelId ? 'model_id' : "'' AS model_id";
    const selLat = hasReqLat ? 'latency_ms' : '0 AS latency_ms';
    const selTtfb = hasReqTtfb ? 'ttfb_ms' : 'NULL AS ttfb_ms';
    const selInTok = hasReqInTok ? 'COALESCE(input_tokens, 0) AS input_tokens' : '0 AS input_tokens';
    const selOutTok = hasReqOutTok ? 'COALESCE(output_tokens, 0) AS output_tokens' : '0 AS output_tokens';

    const byPlatformAcc = new Map();
    const rawPlatRows = db.prepare(`
      SELECT
        platform, ${selKeyId}, ${selModelDbId}, ${selModelId}, status,
        ${selLat}, ${selTtfb}, ${selInTok}, ${selOutTok}
      FROM requests
      WHERE ${whereWindow}
    `).all();
    for (const r of rawPlatRows) {
      const rawPlatform = String(r.platform || '');
      const providerKey = customResolver.resolveForHistoricalRow(rawPlatform, r.key_id, r.model_db_id, r.model_id);
      let acc = byPlatformAcc.get(providerKey);
      if (!acc) {
        let providerLabel;
        let isCustom = false;
        if (rawPlatform === 'custom') {
          isCustom = true;
          const meta = customResolver.groupMeta.get(providerKey)
            || customResolver.byModelDbId.get(Number(r.model_db_id))
            || customResolver.byKeyId.get(Number(r.key_id));
          providerLabel = meta?.providerLabel || (providerKey === 'custom' ? 'Custom' : providerKey);
        } else {
          providerLabel = getProviderDirectoryEntry(rawPlatform).shortName || rawPlatform;
        }
        acc = {
          platform: providerKey,
          providerKey,
          rawPlatform,
          providerLabel,
          isCustom,
          requests: 0,
          successCount: 0,
          failureCount: 0,
          latSum: 0,
          latCount: 0,
          ttfbSum: 0,
          ttfbCount: 0,
          inputTokens: 0,
          outputTokens: 0,
        };
        byPlatformAcc.set(providerKey, acc);
      }
      acc.requests += 1;
      const isOk = r.status === 'success';
      const isCanceled = r.status === 'canceled';
      if (isOk) acc.successCount += 1;
      else if (!isCanceled) acc.failureCount += 1;
      if (isOk && Number(r.latency_ms) > 0) {
        acc.latSum += Number(r.latency_ms);
        acc.latCount += 1;
      }
      if (isOk && r.ttfb_ms != null && Number(r.ttfb_ms) > 0) {
        acc.ttfbSum += Number(r.ttfb_ms);
        acc.ttfbCount += 1;
      }
      acc.inputTokens += Number(r.input_tokens ?? 0);
      acc.outputTokens += Number(r.output_tokens ?? 0);
    }

    const byPlatform = Array.from(byPlatformAcc.values())
      .sort((a, b) => b.requests - a.requests || a.platform.localeCompare(b.platform))
      .slice(0, 12)
      .map((acc) => {
        const rated = acc.successCount + acc.failureCount;
        return {
          platform: acc.providerKey,
          providerKey: acc.providerKey,
          rawPlatform: acc.rawPlatform,
          providerLabel: acc.providerLabel,
          isCustom: acc.isCustom,
          requests: acc.requests,
          successCount: acc.successCount,
          failureCount: acc.failureCount,
          successRate: rated > 0 ? Math.round((acc.successCount / rated) * 100) : 0,
          avgLatencyMs: acc.latCount > 0 ? Math.round(acc.latSum / acc.latCount) : 0,
          avgTtfbMs: acc.ttfbCount > 0 ? Math.round(acc.ttfbSum / acc.ttfbCount) : null,
          inputTokens: acc.inputTokens,
          outputTokens: acc.outputTokens,
        };
      });

    const failCount = Number(sumRow.failureCount ?? 0);
    const ratedTotal = okCount + failCount;
    return {
      range: safeRange,
      summary: {
        totalRequests: totalReq,
        successCount: okCount,
        failureCount: failCount,
        successRate: ratedTotal > 0 ? Math.round((okCount / ratedTotal) * 100) : 0,
        inputTokens: Number(sumRow.inputTokens ?? 0),
        outputTokens: Number(sumRow.outputTokens ?? 0),
        avgLatencyMs: Number(sumRow.avgLatencyMs ?? 0),
        avgTtfbMs: sumRow.avgTtfbMs != null ? Number(sumRow.avgTtfbMs) : null,
      },
      timeline,
      byPlatform,
    };
  } catch {
    return empty;
  }
}

const QUOTA_OBSERVATION_WINDOW_MIN = 10;
const QUOTA_OBSERVATION_WINDOW_MS = QUOTA_OBSERVATION_WINDOW_MIN * 60_000;
const QUOTA_MIN_FORECAST_REQUESTS = 3;
const QUOTA_WARNING_REMAINING_RATIO = 0.2;
const QUOTA_WARNING_EXHAUSTION_MS = 2 * 60 * 60_000;

function estimateQuotaExhaustionIso(remaining, ratePerMin, resetIso, nowMs) {
  if (ratePerMin == null || !Number.isFinite(ratePerMin) || ratePerMin <= 0) return null;
  if (remaining == null || !Number.isFinite(remaining) || remaining <= 0) return null;
  const minutesUntilEmpty = remaining / ratePerMin;
  const ms = nowMs + Math.ceil(minutesUntilEmpty * 60) * 1000;
  const resetMs = resetIso ? Date.parse(resetIso) : Infinity;
  if (!Number.isFinite(ms) || Number.isNaN(resetMs) || ms >= resetMs || ms <= nowMs) return null;
  return new Date(ms).toISOString();
}

export function computeCatalogStatus(db) {
  const empty = { tier: null, version: null, lastSyncMs: null, lastError: null };
  try {
    const cols = getTableColumns(db, 'settings');
    if (!cols.has('key') || !cols.has('value')) return empty;
    const rows = db.prepare(`
      SELECT key, value FROM settings
      WHERE key IN ('catalog_applied_tier', 'catalog_applied_version', 'catalog_last_sync_ms', 'catalog_last_error')
    `).all();
    const map = new Map(rows.map((r) => [r.key, r.value]));
    const rawSync = map.get('catalog_last_sync_ms');
    const syncNum = rawSync != null && String(rawSync).trim() !== '' ? Number(rawSync) : NaN;
    const rawTier = map.get('catalog_applied_tier');
    const rawVersion = map.get('catalog_applied_version');
    const rawError = map.get('catalog_last_error');
    return {
      tier: rawTier ? String(rawTier).trim() || null : null,
      version: rawVersion ? String(rawVersion).trim() || null : null,
      lastSyncMs: Number.isFinite(syncNum) && syncNum > 0 ? Math.round(syncNum) : null,
      lastError: rawError ? String(rawError).trim() || null : null,
    };
  } catch {
    return empty;
  }
}

function rankAndSummarizeQuotaEntries(entries) {
  let activeEntries = 0;
  let warningCount = 0;
  let staleCount = 0;
  let unknownCount = 0;
  for (const e of entries) {
    if (e.unavailableReason === 'quota_not_reported') unknownCount += 1;
    else if (e.unavailableReason === 'stale_observation') staleCount += 1;
    else activeEntries += 1;
    if (e.warning) warningCount += 1;
  }
  const statusRank = (e) => {
    if (e.warning) return 0;
    if (e.status === 'exhausted') return 0;
    if (e.unavailableReason === null) return 1;
    if (e.unavailableReason === 'reset_not_reported' || e.unavailableReason === 'low_confidence') return 2;
    if (e.unavailableReason === 'stale_observation') return 3;
    return 4;
  };
  entries.sort((a, b) =>
    statusRank(a) - statusRank(b)
    || (a.remainingPct ?? 101) - (b.remainingPct ?? 101)
    || (b.recentRequests ?? 0) - (a.recentRequests ?? 0)
    || a.platform.localeCompare(b.platform)
    || a.quotaPoolKey.localeCompare(b.quotaPoolKey)
    || a.metric.localeCompare(b.metric));
  return {
    totalEntries: entries.length,
    activeEntries,
    warningCount,
    staleCount,
    unknownCount,
  };
}

export function computeQuotaState(db, nowMs = Date.now()) {
  const empty = {
    windowMinutes: QUOTA_OBSERVATION_WINDOW_MIN,
    minForecastRequests: QUOTA_MIN_FORECAST_REQUESTS,
    totalEntries: 0,
    activeEntries: 0,
    warningCount: 0,
    staleCount: 0,
    unknownCount: 0,
    entries: [],
  };
  const pqsCols = getTableColumns(db, 'provider_quota_state');
  if (!pqsCols.has('platform') || !pqsCols.has('quota_pool_key') || !pqsCols.has('metric')) {
    return empty;
  }

  const keyLabels = new Map();
  try {
    const keyCols = getTableColumns(db, 'api_keys');
    if (keyCols.has('id')) {
      const selLabel = keyCols.has('label') ? 'label' : "'' AS label";
      for (const k of db.prepare(`SELECT id, ${selLabel} FROM api_keys`).all()) {
        keyLabels.set(Number(k.id), k.label || null);
      }
    }
  } catch {}

  // Recent 10m request counts per platform::pool (mirrors FreeLLMAPI quota-outlook.ts pool aggregation)
  const recentByPlatformPool = new Map();
  const localPoolMeta = new Map();
  try {
    const rluCols = getTableColumns(db, 'rate_limit_usage');
    if (rluCols.has('platform') && rluCols.has('kind') && rluCols.has('created_at_ms')) {
      const sinceMs = nowMs - QUOTA_OBSERVATION_WINDOW_MS;
      const selModel = rluCols.has('model_id') ? 'model_id' : "'' AS model_id";
      const rows = db.prepare(`
        SELECT platform, ${selModel}, COUNT(*) AS cnt
        FROM rate_limit_usage
        WHERE kind = 'request' AND created_at_ms > ? AND created_at_ms <= ?
        GROUP BY platform${rluCols.has('model_id') ? ', model_id' : ''}
      `).all(sinceMs, nowMs);
      for (const r of rows) {
        const cnt = Number(r.cnt ?? 0);
        if (!cnt) continue;
        const pool = inferPoolForPlatform(r.platform, r.model_id);
        const ppKey = `${r.platform}\0${pool}`;
        recentByPlatformPool.set(ppKey, (recentByPlatformPool.get(ppKey) ?? 0) + cnt);
        localPoolMeta.set(ppKey, { platform: String(r.platform), pool });
      }
    }
  } catch {}
  // Also include recent successful calls from requests (covers platforms like agnes outside rate_limit_usage headers)
  try {
    const reqCols = getTableColumns(db, 'requests');
    if (reqCols.has('platform') && reqCols.has('created_at') && reqCols.has('status')) {
      const sqliteUtc = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
      const sinceSql = sqliteUtc(nowMs - QUOTA_OBSERVATION_WINDOW_MS);
      const nowSql = sqliteUtc(nowMs);
      const selModel = reqCols.has('model_id') ? 'model_id' : "'' AS model_id";
      const rows = db.prepare(`
        SELECT platform, ${selModel}, COUNT(*) AS cnt
        FROM requests
        WHERE created_at >= ? AND datetime(created_at) >= ? AND datetime(created_at) <= ?
          AND status = 'success'
        GROUP BY platform${reqCols.has('model_id') ? ', model_id' : ''}
      `).all(sinceSql, sinceSql, nowSql);
      for (const r of rows) {
        const cnt = Number(r.cnt ?? 0);
        if (!cnt) continue;
        const pool = inferPoolForPlatform(r.platform, r.model_id);
        const ppKey = `${r.platform}\0${pool}`;
        const prev = recentByPlatformPool.get(ppKey) ?? 0;
        if (cnt > prev) recentByPlatformPool.set(ppKey, cnt);
        localPoolMeta.set(ppKey, { platform: String(r.platform), pool });
      }
    }
  } catch {}

  const selKeyId = pqsCols.has('key_id') ? 'key_id' : 'NULL AS key_id';
  const selLimit = pqsCols.has('limit_value') ? 'limit_value' : 'NULL AS limit_value';
  const selRem = pqsCols.has('remaining_value') ? 'remaining_value' : 'NULL AS remaining_value';
  const selReset = pqsCols.has('reset_at') ? 'reset_at' : 'NULL AS reset_at';
  const selStrategy = pqsCols.has('reset_strategy') ? 'reset_strategy' : "'unknown' AS reset_strategy";
  const selSource = pqsCols.has('source') ? 'source' : "'probe' AS source";
  const selConf = pqsCols.has('confidence') ? 'confidence' : '0 AS confidence';
  const selNotes = pqsCols.has('notes') ? 'notes' : 'NULL AS notes';
  const selObserved = pqsCols.has('observed_at') ? 'observed_at' : 'NULL AS observed_at';

  let rawRows = [];
  try {
    rawRows = db.prepare(`
      SELECT platform, ${selKeyId}, quota_pool_key, metric, ${selLimit}, ${selRem},
             ${selReset}, ${selStrategy}, ${selSource}, ${selConf}, ${selNotes}, ${selObserved}
      FROM provider_quota_state
      ORDER BY platform ASC, quota_pool_key ASC, metric ASC
    `).all();
  } catch {
    return empty;
  }

  let activeEntries = 0;
  let warningCount = 0;
  let staleCount = 0;
  let unknownCount = 0;

  const entries = rawRows.map((row) => {
    const keyId = row.key_id != null ? Number(row.key_id) : null;
    const keyLabel = keyId != null ? (keyLabels.get(keyId) ?? null) : null;
    const limitValue = row.limit_value != null && Number.isFinite(Number(row.limit_value)) ? Number(row.limit_value) : null;
    const remainingValue = row.remaining_value != null && Number.isFinite(Number(row.remaining_value)) ? Number(row.remaining_value) : null;
    const confidence = row.confidence != null && Number.isFinite(Number(row.confidence)) ? Number(row.confidence) : 0;
    const observedAt = normalizeResetIso(row.observed_at);
    const resetAt = normalizeResetIso(row.reset_at);
    const obsMs = observedAt ? Date.parse(observedAt) : NaN;
    const resetMs = resetAt ? Date.parse(resetAt) : NaN;
    const ageMin = Number.isFinite(obsMs) && obsMs <= nowMs ? Math.round(((nowMs - obsMs) / 60_000) * 10) / 10 : null;

    const validBounds = limitValue != null && limitValue > 0 && remainingValue != null && remainingValue >= 0 && remainingValue <= limitValue;
    const isStale = !Number.isFinite(obsMs) || obsMs > nowMs || (nowMs - obsMs) > QUOTA_OBSERVATION_WINDOW_MS || (Number.isFinite(resetMs) && resetMs <= nowMs);
    let unavailableReason = null;
    if (!validBounds) unavailableReason = 'quota_not_reported';
    else if (isStale) unavailableReason = 'stale_observation';
    else if (confidence < 0.7) unavailableReason = 'low_confidence';
    else if (!Number.isFinite(resetMs)) unavailableReason = 'reset_not_reported';

    const poolKey = String(row.quota_pool_key || '');
    const ppKey = `${row.platform}\0${poolKey}`;
    const recentRequests = recentByPlatformPool.get(ppKey) ?? 0;
    const isReqMetric = row.metric === 'requests';
    const ratePerMin = isReqMetric ? Math.round((recentRequests / QUOTA_OBSERVATION_WINDOW_MIN) * 100) / 100 : null;

    const canForecast = isReqMetric && unavailableReason === null && recentRequests >= QUOTA_MIN_FORECAST_REQUESTS && remainingValue > 0;
    const estimatedExhaustionAt = canForecast ? estimateQuotaExhaustionIso(remainingValue, ratePerMin, resetAt, nowMs) : null;

    let status = 'unknown';
    if (unavailableReason === 'quota_not_reported') status = 'unknown';
    else if (unavailableReason === 'stale_observation') status = 'stale';
    else if (unavailableReason) status = 'unavailable';
    else if (remainingValue === 0) status = 'exhausted';
    else if (!isReqMetric) status = 'observed';
    else if (recentRequests < QUOTA_MIN_FORECAST_REQUESTS) status = 'insufficient_data';
    else status = estimatedExhaustionAt ? 'forecast' : 'resets_first';

    let warning = null;
    if (unavailableReason === null && validBounds) {
      if (remainingValue / limitValue < QUOTA_WARNING_REMAINING_RATIO) warning = 'low_balance';
      else if (estimatedExhaustionAt && (Date.parse(estimatedExhaustionAt) - nowMs) <= QUOTA_WARNING_EXHAUSTION_MS) warning = 'exhausting_soon';
    }

    const remainingPct = validBounds ? Math.round((remainingValue / limitValue) * 100) : null;

    if (unavailableReason === 'quota_not_reported') unknownCount += 1;
    else if (unavailableReason === 'stale_observation') staleCount += 1;
    else activeEntries += 1;
    if (warning) warningCount += 1;

    return {
      platform: String(row.platform),
      keyId,
      keyLabel,
      quotaPoolKey: poolKey,
      metric: String(row.metric),
      limitValue,
      remainingValue,
      remainingPct,
      resetAt,
      resetStrategy: String(row.reset_strategy || 'unknown'),
      source: String(row.source || 'probe'),
      confidence,
      notes: row.notes ? String(row.notes) : null,
      observedAt,
      ageMin,
      stale: isStale,
      unavailableReason,
      recentRequests,
      ratePerMin,
      estimatedExhaustionAt,
      status,
      warning,
    };
  });

  // Add local-traffic-only pools (e.g. Agnes AI) that have no row in provider_quota_state
  const seenRequestPools = new Set(entries.filter((e) => e.metric === 'requests').map((e) => `${e.platform}\0${e.quotaPoolKey}`));
  for (const [ppKey, meta] of localPoolMeta.entries()) {
    if (seenRequestPools.has(ppKey)) continue;
    const cnt = recentByPlatformPool.get(ppKey) ?? 0;
    if (cnt <= 0) continue;
    unknownCount += 1;
    entries.push({
      platform: meta.platform,
      keyId: null,
      keyLabel: null,
      quotaPoolKey: meta.pool,
      metric: 'requests',
      limitValue: null,
      remainingValue: null,
      remainingPct: null,
      resetAt: null,
      resetStrategy: 'unknown',
      source: 'local_traffic',
      confidence: 0,
      notes: 'Solo traffico locale negli ultimi 10m (il provider non espone header quota)',
      observedAt: null,
      ageMin: null,
      stale: false,
      unavailableReason: 'quota_not_reported',
      recentRequests: cnt,
      ratePerMin: Math.round((cnt / QUOTA_OBSERVATION_WINDOW_MIN) * 100) / 100,
      estimatedExhaustionAt: null,
      status: 'unknown',
      warning: null,
    });
  }

  const summary = rankAndSummarizeQuotaEntries(entries);

  return {
    source: 'sqlite',
    generatedAt: null,
    windowMinutes: QUOTA_OBSERVATION_WINDOW_MIN,
    minForecastRequests: QUOTA_MIN_FORECAST_REQUESTS,
    ...summary,
    entries,
  };
}

export function mergeQuotaOutlook(quotaState, outlook, nowMs = Date.now()) {
  if (!quotaState || !outlook || !Array.isArray(outlook.pools)) return quotaState;
  const entries = quotaState.entries.map((e) => ({ ...e }));
  const byPool = new Map();
  for (const e of entries) {
    if (e.metric === 'requests') {
      const k = `${e.platform}\0${e.quotaPoolKey}`;
      if (!byPool.has(k)) byPool.set(k, []);
      byPool.get(k).push(e);
    }
  }
  for (const pool of outlook.pools) {
    if (!pool?.platform || !pool?.pool) continue;
    const k = `${pool.platform}\0${pool.pool}`;
    const matches = byPool.get(k);
    if (matches && matches.length > 0) {
      for (const e of matches) {
        if (pool.recentRequestCount != null) e.recentRequests = Number(pool.recentRequestCount);
        if (pool.ratePerMin != null) e.ratePerMin = Number(pool.ratePerMin);
        if (pool.estimatedExhaustionAt !== undefined) e.estimatedExhaustionAt = pool.estimatedExhaustionAt;
        if (pool.status && e.unavailableReason === null) e.status = pool.status;
        if (pool.warning !== undefined && e.unavailableReason === null) e.warning = pool.warning;
      }
    } else {
      const observedAt = pool.observedAt ? normalizeResetIso(pool.observedAt) : null;
      const obsMs = observedAt ? Date.parse(observedAt) : NaN;
      const ageMin = Number.isFinite(obsMs) && obsMs <= nowMs ? Math.round(((nowMs - obsMs) / 60_000) * 10) / 10 : null;
      entries.push({
        platform: String(pool.platform),
        keyId: null,
        keyLabel: null,
        quotaPoolKey: String(pool.pool),
        metric: 'requests',
        limitValue: pool.limit != null ? Number(pool.limit) : null,
        remainingValue: pool.remaining != null ? Number(pool.remaining) : null,
        remainingPct: pool.remainingPct != null ? Number(pool.remainingPct) : null,
        resetAt: pool.resetAt ? normalizeResetIso(pool.resetAt) : null,
        resetStrategy: 'unknown',
        source: pool.limit != null ? 'quota_outlook' : 'local_traffic',
        confidence: pool.limit != null ? 0.9 : 0,
        notes: pool.limit != null ? 'Da /api/fallback/quota-forecast' : 'Nessun header quota esposto dal provider',
        observedAt,
        ageMin,
        stale: pool.unavailableReason === 'stale_observation',
        unavailableReason: pool.unavailableReason ?? null,
        recentRequests: Number(pool.recentRequestCount ?? 0),
        ratePerMin: pool.ratePerMin != null ? Number(pool.ratePerMin) : 0,
        estimatedExhaustionAt: pool.estimatedExhaustionAt ?? null,
        status: String(pool.status || 'unknown'),
        warning: pool.warning ?? null,
      });
    }
  }
  const summary = rankAndSummarizeQuotaEntries(entries);
  return {
    source: 'rest_admin',
    generatedAt: outlook.generatedAt || null,
    windowMinutes: Number(outlook.observationWindowMinutes ?? quotaState.windowMinutes ?? QUOTA_OBSERVATION_WINDOW_MIN),
    minForecastRequests: Number(outlook.minimumRequests ?? quotaState.minForecastRequests ?? QUOTA_MIN_FORECAST_REQUESTS),
    ...summary,
    entries,
  };
}

export function computeCacheStatus(db, nowMs = Date.now()) {
  const empty = {
    available: false,
    totalEntries: 0,
    activeEntries: 0,
    expiredEntries: 0,
    totalHits: 0,
    savedPromptTokens: 0,
    savedCompletionTokens: 0,
    savedTotalTokens: 0,
    topModels: [],
    topEntries: [],
  };
  const cols = getTableColumns(db, 'response_cache');
  if (!cols.has('cache_key') || !cols.has('platform') || !cols.has('model_id')) {
    return empty;
  }

  const promptExpr = cols.has('prompt_tokens') ? 'COALESCE(prompt_tokens, 0)' : '0';
  const compExpr = cols.has('completion_tokens') ? 'COALESCE(completion_tokens, 0)' : '0';
  const hitExpr = cols.has('hit_count') ? 'COALESCE(hit_count, 0)' : '0';
  const expExpr = cols.has('expires_at_ms') ? 'COALESCE(expires_at_ms, 0)' : '0';
  const createdExpr = cols.has('created_at_ms') ? 'created_at_ms' : 'NULL';
  const lastHitExpr = cols.has('last_hit_at_ms') ? 'last_hit_at_ms' : 'NULL';

  try {
    const agg = db.prepare(`
      SELECT
        COUNT(*) AS total_entries,
        SUM(CASE WHEN ${expExpr} > ? THEN 1 ELSE 0 END) AS active_entries,
        SUM(${hitExpr}) AS total_hits,
        SUM(${hitExpr} * ${promptExpr}) AS saved_prompt_tokens,
        SUM(${hitExpr} * ${compExpr}) AS saved_completion_tokens
      FROM response_cache
    `).get(nowMs);

    const totalEntries = Number(agg?.total_entries ?? 0);
    const activeEntries = Number(agg?.active_entries ?? 0);
    const totalHits = Number(agg?.total_hits ?? 0);
    const savedPromptTokens = Number(agg?.saved_prompt_tokens ?? 0);
    const savedCompletionTokens = Number(agg?.saved_completion_tokens ?? 0);

    const topModels = db.prepare(`
      SELECT
        platform,
        model_id,
        COUNT(*) AS entries,
        SUM(CASE WHEN ${expExpr} > ? THEN 1 ELSE 0 END) AS active_entries,
        SUM(${hitExpr}) AS hits,
        SUM(${hitExpr} * ${promptExpr}) AS saved_prompt_tokens,
        SUM(${hitExpr} * ${compExpr}) AS saved_completion_tokens,
        MAX(${lastHitExpr}) AS last_hit_at_ms
      FROM response_cache
      GROUP BY platform, model_id
      ORDER BY hits DESC, (saved_prompt_tokens + saved_completion_tokens) DESC, entries DESC
      LIMIT 12
    `).all(nowMs).map((r) => {
      const sp = Number(r.saved_prompt_tokens ?? 0);
      const sc = Number(r.saved_completion_tokens ?? 0);
      return {
        platform: String(r.platform),
        modelId: String(r.model_id),
        entries: Number(r.entries ?? 0),
        activeEntries: Number(r.active_entries ?? 0),
        hits: Number(r.hits ?? 0),
        savedPromptTokens: sp,
        savedCompletionTokens: sc,
        savedTotalTokens: sp + sc,
        lastHitAtMs: r.last_hit_at_ms != null ? Number(r.last_hit_at_ms) : null,
      };
    });

    const topEntries = db.prepare(`
      SELECT
        cache_key,
        platform,
        model_id,
        ${promptExpr} AS prompt_tokens,
        ${compExpr} AS completion_tokens,
        ${hitExpr} AS hit_count,
        ${createdExpr} AS created_at_ms,
        ${lastHitExpr} AS last_hit_at_ms,
        ${expExpr} AS expires_at_ms
      FROM response_cache
      ORDER BY hit_count DESC, COALESCE(${lastHitExpr}, ${createdExpr}, 0) DESC
      LIMIT 10
    `).all().map((r) => {
      const expMs = Number(r.expires_at_ms ?? 0);
      return {
        cacheKeyShort: String(r.cache_key || '').slice(0, 10),
        platform: String(r.platform),
        modelId: String(r.model_id),
        promptTokens: Number(r.prompt_tokens ?? 0),
        completionTokens: Number(r.completion_tokens ?? 0),
        hitCount: Number(r.hit_count ?? 0),
        createdAtMs: r.created_at_ms != null ? Number(r.created_at_ms) : null,
        lastHitAtMs: r.last_hit_at_ms != null ? Number(r.last_hit_at_ms) : null,
        expiresAtMs: expMs > 0 ? expMs : null,
        isExpired: expMs <= nowMs,
      };
    });

    return {
      available: true,
      totalEntries,
      activeEntries,
      expiredEntries: Math.max(0, totalEntries - activeEntries),
      totalHits,
      savedPromptTokens,
      savedCompletionTokens,
      savedTotalTokens: savedPromptTokens + savedCompletionTokens,
      topModels,
      topEntries,
    };
  } catch {
    return empty;
  }
}

export function computeDisabledModels(db) {
  const empty = {
    total: 0,
    counts: { retiredUpstream: 0, catalogDisabled: 0, userDeleted: 0 },
    items: [],
  };

  const merged = new Map();

  try {
    const modelCols = getTableColumns(db, 'models');
    if (modelCols.has('platform') && modelCols.has('model_id') && modelCols.has('enabled')) {
      const selId = modelCols.has('id') ? 'id AS model_db_id' : 'NULL AS model_db_id';
      const selDisplay = modelCols.has('display_name') ? 'display_name' : 'model_id AS display_name';
      const selSize = modelCols.has('size_label') ? 'size_label' : "'' AS size_label";
      const disabledRows = db.prepare(`
        SELECT ${selId}, platform, model_id, ${selDisplay}, ${selSize}
        FROM models
        WHERE enabled = 0
        ORDER BY platform ASC, model_id ASC
      `).all();
      for (const r of disabledRows) {
        const key = `${r.platform}\0${r.model_id}`;
        merged.set(key, {
          modelDbId: r.model_db_id != null ? Number(r.model_db_id) : null,
          platform: String(r.platform),
          modelId: String(r.model_id),
          displayName: String(r.display_name || r.model_id),
          sizeLabel: r.size_label ? String(r.size_label) : null,
          category: 'catalogDisabled',
          source: null,
          reason: null,
          catalogAck: false,
          tombstonedAt: null,
          presentInModelsTable: true,
        });
      }
    }
  } catch {}

  try {
    const tombCols = getTableColumns(db, 'catalog_model_tombstones');
    if (tombCols.has('platform') && tombCols.has('model_id')) {
      const whereKind = tombCols.has('kind') ? "WHERE kind = 'chat'" : '';
      const selSource = tombCols.has('source') ? 'source' : "'user' AS source";
      const selReason = tombCols.has('reason') ? 'reason' : 'NULL AS reason';
      const selAck = tombCols.has('catalog_ack') ? 'catalog_ack' : '0 AS catalog_ack';
      const selCreated = tombCols.has('created_at') ? 'created_at' : 'NULL AS created_at';
      const tombRows = db.prepare(`
        SELECT platform, model_id, ${selSource}, ${selReason}, ${selAck}, ${selCreated}
        FROM catalog_model_tombstones
        ${whereKind}
      `).all();
      for (const r of tombRows) {
        const key = `${r.platform}\0${r.model_id}`;
        const source = r.source ? String(r.source) : 'user';
        const category = source === 'upstream_eol' ? 'retiredUpstream' : 'userDeleted';
        const prev = merged.get(key);
        merged.set(key, {
          modelDbId: prev?.modelDbId ?? null,
          platform: String(r.platform),
          modelId: String(r.model_id),
          displayName: prev?.displayName || String(r.model_id),
          sizeLabel: prev?.sizeLabel || null,
          category,
          source,
          reason: r.reason ? String(r.reason).trim() || null : null,
          catalogAck: Boolean(Number(r.catalog_ack ?? 0)),
          tombstonedAt: r.created_at ? String(r.created_at) : null,
          presentInModelsTable: Boolean(prev?.presentInModelsTable),
        });
      }
    }
  } catch {}

  const items = Array.from(merged.values());
  const catRank = { retiredUpstream: 0, catalogDisabled: 1, userDeleted: 2 };
  items.sort((a, b) =>
    (catRank[a.category] ?? 9) - (catRank[b.category] ?? 9)
    || a.platform.localeCompare(b.platform)
    || a.modelId.localeCompare(b.modelId));

  const counts = { retiredUpstream: 0, catalogDisabled: 0, userDeleted: 0 };
  for (const item of items) {
    if (counts[item.category] != null) counts[item.category] += 1;
  }

  return {
    total: items.length,
    counts,
    items,
  };
}

export function queryDatabase(options = {}) {
  const db = getDbInstance();
  if (!db) {
    return {
      connected: false,
      message: 'Database SQLite non ancora rilevato su disco',
      summary: { totalKeys: 0, healthyKeys: 0, activeCooldowns: 0, totalLoggedAttempts: 0, inPlaceRecoveries: 0 },
      cooldowns: [],
      activeCooldownsByPlatform: {},
      keys: [],
      recentAttempts: [],
      tokenUsage: null,
      analytics: null,
      catalogStatus: { tier: null, version: null, lastSyncMs: null, lastError: null },
      quotaState: { windowMinutes: QUOTA_OBSERVATION_WINDOW_MIN, minForecastRequests: QUOTA_MIN_FORECAST_REQUESTS, totalEntries: 0, activeEntries: 0, warningCount: 0, staleCount: 0, unknownCount: 0, entries: [] },
      cacheStatus: { available: false, totalEntries: 0, activeEntries: 0, expiredEntries: 0, totalHits: 0, savedPromptTokens: 0, savedCompletionTokens: 0, savedTotalTokens: 0, topModels: [], topEntries: [] },
      disabledModels: { total: 0, counts: { retiredUpstream: 0, catalogDisabled: 0, userDeleted: 0 }, items: [] },
    };
  }

  try {
    let cooldowns = [];
    let keys = [];
    let recentAttempts = [];

    try {
      const q = db.prepare('SELECT platform, model_id, key_id, expires_at_ms, created_at FROM rate_limit_cooldowns ORDER BY expires_at_ms DESC LIMIT 50');
      cooldowns = typeof q.all === 'function' ? q.all() : [];
    } catch {}

    try {
      const q = db.prepare('SELECT id, platform, label, status, enabled, last_checked_at FROM api_keys ORDER BY id ASC');
      keys = typeof q.all === 'function' ? q.all() : [];
    } catch {}

    let inPlaceRecoveries = 0;
    try {
      const attemptCols = new Set();
      try {
        const colStmt = db.prepare('PRAGMA table_info(request_attempts)');
        const cols = typeof colStmt.all === 'function' ? colStmt.all() : [];
        for (const c of cols) attemptCols.add(c.name);
      } catch {}
      const hasKeyLabelCol = attemptCols.has('key_label');
      const hasErrorSummaryCol = attemptCols.has('error_summary');
      const sameTerminalKeySql = `
        r.key_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM request_attempts t
          WHERE t.request_id = a.request_id
            AND t.ordinal = (SELECT MAX(t2.ordinal) FROM request_attempts t2 WHERE t2.request_id = a.request_id)
            AND t.platform = r.platform
            AND t.model_id = r.model_id
            AND t.platform = a.platform
            AND t.model_id = a.model_id
            AND t.key_ordinal = a.key_ordinal
        )
      `;
      const q = db.prepare(`
        SELECT a.id, a.request_id, a.ordinal, a.platform, a.model_id, a.key_ordinal, a.outcome, a.duration_ms,
               r.created_at, r.status as req_status,
               (SELECT COUNT(*) FROM request_attempts cnt WHERE cnt.request_id = a.request_id) AS total_hops,
               CASE WHEN ${sameTerminalKeySql} THEN r.key_id ELSE NULL END AS resolved_key_id,
               CASE
                 WHEN ${sameTerminalKeySql} THEN ${hasKeyLabelCol ? "COALESCE(NULLIF(a.key_label, ''), NULLIF(k.label, ''))" : "NULLIF(k.label, '')"}
                 ELSE ${hasKeyLabelCol ? "NULLIF(a.key_label, '')" : 'NULL'}
               END AS key_label,
               ${hasErrorSummaryCol ? 'a.error_summary' : 'NULL'} AS error_summary,
               CASE
                 WHEN a.outcome IN ('ok', 'committed') AND EXISTS (
                   SELECT 1 FROM request_attempts prev
                   WHERE prev.request_id = a.request_id
                     AND prev.ordinal < a.ordinal
                     AND prev.platform = a.platform
                     AND prev.model_id = a.model_id
                     AND prev.key_ordinal = a.key_ordinal
                     AND prev.outcome = 'rate_limit'
                 ) THEN 1 ELSE 0
               END AS recovered_in_place
        FROM request_attempts a
        LEFT JOIN requests r ON a.request_id = r.id
        LEFT JOIN api_keys k ON k.id = r.key_id
        ORDER BY a.id DESC LIMIT 40
      `);
      recentAttempts = typeof q.all === 'function' ? q.all() : [];
    } catch {}

    try {
      const qCount = db.prepare(`
        SELECT COUNT(*) AS cnt
        FROM request_attempts a
        WHERE a.outcome IN ('ok', 'committed')
          AND EXISTS (
            SELECT 1 FROM request_attempts prev
            WHERE prev.request_id = a.request_id
              AND prev.ordinal < a.ordinal
              AND prev.platform = a.platform
              AND prev.model_id = a.model_id
              AND prev.key_ordinal = a.key_ordinal
              AND prev.outcome = 'rate_limit'
          )
      `);
      const row = typeof qCount.get === 'function' ? qCount.get() : null;
      inPlaceRecoveries = Number(row?.cnt ?? 0);
    } catch {}

    const nowMs = Date.now();
    const activeCooldownsByPlatform = new Map();
    let totalActiveCooldowns = 0;
    try {
      const cdCounts = db.prepare(
        'SELECT platform, COUNT(*) AS cnt FROM rate_limit_cooldowns WHERE expires_at_ms > ? GROUP BY platform',
      ).all(nowMs);
      for (const row of cdCounts) {
        const cnt = Number(row.cnt ?? 0);
        if (cnt > 0) {
          activeCooldownsByPlatform.set(row.platform, cnt);
          totalActiveCooldowns += cnt;
        }
      }
    } catch {
      for (const c of cooldowns) {
        if (c.expires_at_ms > nowMs) {
          activeCooldownsByPlatform.set(c.platform, (activeCooldownsByPlatform.get(c.platform) ?? 0) + 1);
          totalActiveCooldowns += 1;
        }
      }
    }

    const totalKeysByPlatform = new Map();
    const healthyKeysByPlatform = new Map();
    const rateLimitedKeysByPlatform = new Map();
    for (const k of keys) {
      totalKeysByPlatform.set(k.platform, (totalKeysByPlatform.get(k.platform) ?? 0) + 1);
      if (k.enabled && k.status !== 'invalid') {
        healthyKeysByPlatform.set(k.platform, (healthyKeysByPlatform.get(k.platform) ?? 0) + 1);
      }
      if (k.enabled && k.status === 'rate_limited') {
        rateLimitedKeysByPlatform.set(k.platform, (rateLimitedKeysByPlatform.get(k.platform) ?? 0) + 1);
      }
    }

    const tokenUsage = computeTokenUsage(db, nowMs, {
      activeCooldownsByPlatform,
      totalKeysByPlatform,
      healthyKeysByPlatform,
      rateLimitedKeysByPlatform,
    });
    const analytics = computeAnalytics(db, options);
    const catalogStatus = computeCatalogStatus(db);
    const quotaState = computeQuotaState(db, nowMs);
    const cacheStatus = computeCacheStatus(db, nowMs);
    const disabledModels = computeDisabledModels(db);

    if (typeof db.close === 'function') db.close();

    const activeCooldowns = totalActiveCooldowns;
    const healthyKeys = keys.filter(k => k.enabled && k.status !== 'invalid').length;

    return {
      connected: true,
      summary: {
        totalKeys: keys.length,
        healthyKeys,
        activeCooldowns,
        totalLoggedAttempts: recentAttempts.length,
        inPlaceRecoveries,
      },
      cooldowns: cooldowns.map(c => ({
        ...c,
        isExpired: c.expires_at_ms <= nowMs,
        remainingSec: Math.max(0, Math.ceil((c.expires_at_ms - nowMs) / 1000)),
      })),
      activeCooldownsByPlatform: Object.fromEntries(activeCooldownsByPlatform),
      keys,
      recentAttempts,
      tokenUsage,
      analytics,
      catalogStatus,
      quotaState,
      cacheStatus,
      disabledModels,
    };
  } catch (err) {
    if (db && typeof db.close === 'function') db.close();
    return {
      connected: false,
      error: err.message,
      summary: { totalKeys: 0, healthyKeys: 0, activeCooldowns: 0, totalLoggedAttempts: 0, inPlaceRecoveries: 0 },
      cooldowns: [],
      activeCooldownsByPlatform: {},
      keys: [],
      recentAttempts: [],
      tokenUsage: null,
      analytics: null,
      catalogStatus: { tier: null, version: null, lastSyncMs: null, lastError: null },
      quotaState: { windowMinutes: QUOTA_OBSERVATION_WINDOW_MIN, minForecastRequests: QUOTA_MIN_FORECAST_REQUESTS, totalEntries: 0, activeEntries: 0, warningCount: 0, staleCount: 0, unknownCount: 0, entries: [] },
      cacheStatus: { available: false, totalEntries: 0, activeEntries: 0, expiredEntries: 0, totalHits: 0, savedPromptTokens: 0, savedCompletionTokens: 0, savedTotalTokens: 0, topModels: [], topEntries: [] },
      disabledModels: { total: 0, counts: { retiredUpstream: 0, catalogDisabled: 0, userDeleted: 0 }, items: [] },
    };
  }
}

// ── External Benchmarks Sync & Cross-Provider Normalization (Read-Only) ──────
const BENCHMARK_CATEGORIES = ['global', 'agentic', 'coding', 'reasoning', 'knowledge', 'multimodal'];

// Only true non-lexical renames that cannot be inferred from tokens/grammar.
const BENCHMARK_ALIAS_MAP = {
  'openai-fast': 'gpt-oss-20b',
};

const PACKAGING_TOKEN_RE = /^(?:free|latest|cloud|fast|turbo|nitro|online|exacto|extended|lora|fp\d+(?:e\d+)?|bf\d+|int\d+|i?q\d+(?:_[a-z0-9]+)?|awq|gptq|gguf|nvfp\d+|\d{4}free|\d{8}|\d{4}|\d{2}-202\d)$/;
const ROLE_SUFFIX_TOKEN_RE = /^(?:instruct|it|chat|versatile|instant|preview|exp|thinking|reasoning)$/;
const TIER_OR_SIZE_FAMILY_GUARD_RE = /^(?:v?\d|small|medium|large|mini|micro|tiny|nano|flash|pro|lite|plus|ultra|max|turbo|chat|code|coder|instruct|reasoning|thinking)$/;
const PARAM_SIZE_TOKEN_RE = /^(?:\d+(?:\.\d+)?[bm]|a\d+(?:\.\d+)?b)$/;
const CAPABILITY_QUALIFIER_RE = /^(?:flash|flashx|lite|pro|mini|micro|tiny|nano|small|medium|large|plus|super|ultra|max|omni|vl|vision|coder|code|math|guard|safeguard|nemoguard|audio|tts|fim|robotics|ocr|distill|air|airx|bolt|lightning|spark|earth|fire|water|arabic|opus|sonnet|haiku)$/;

function stripPathEnvelope(raw) {
  let s = String(raw || '').toLowerCase().trim();
  if (!s) return '';
  // Strip provider/repo path prefixes only when separated by `/` without spaces.
  s = s.replace(/^(?:[^/\s]+\/)+/, '');
  return s.trim();
}

function registerVendorVariants(set, rawVendor) {
  const clean = String(rawVendor || '').toLowerCase().trim().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!clean || clean.length < 2) return;
  set.add(clean);
  const noOrg = clean.replace(/-(?:org|ai|labs)$/, '');
  if (noOrg.length >= 2) set.add(noOrg);
  if (noOrg.endsWith('ai') && noOrg.length > 4) set.add(noOrg.slice(0, -2));
  if (clean === 'zai' || clean === 'zai-org' || clean === 'z-ai') {
    set.add('zai');
    set.add('z-ai');
  }
}

function extractDynamicVendorTokens(entries = [], dbModels = []) {
  const vendors = new Set();
  for (const e of entries || []) {
    registerVendorVariants(vendors, e?.organizationId);
    const orgWord = String(e?.organization || '').split(/[\/,(]/)[0]?.trim();
    if (orgWord && !orgWord.includes(' ')) registerVendorVariants(vendors, orgWord);
    const idRaw = String(e?.canonicalId || '').trim();
    if (idRaw.includes('/')) {
      for (const seg of idRaw.split('/').slice(0, -1)) registerVendorVariants(vendors, seg);
    }
  }
  for (const m of dbModels || []) {
    const idRaw = String(m?.modelId || '').trim();
    if (idRaw.includes('/')) {
      for (const seg of idRaw.split('/').slice(0, -1)) {
        if (seg && !seg.startsWith('@') && seg !== 'accounts' && seg !== 'models') {
          registerVendorVariants(vendors, seg);
        }
      }
    }
  }
  return vendors;
}

function tokenizeModelGrammar(rawSegment) {
  let s = String(rawSegment || '').toLowerCase().trim();
  if (!s) return [];
  s = s
    .replace(/\.gguf$/i, '')
    .replace(/\+/g, '-plus')
    .replace(/_/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-(i?q\d+)-(?:k(?:-[a-z0-9]+)?|xs|xxs|s|m|l|\d+)(?=-|$)/g, '-$1')
    .replace(/v(\d+)p(\d+)/g, '$1.$2')
    .replace(/llama-v(\d+)/g, 'llama-$1')
    .replace(/\b(llama|gemma|qwen|mistral|deepseek|gemini|claude|gpt|glm)(\d)/g, '$1-$2');
  // Rejoin hyphenated version sub-segments (e.g. llama-3-3-70b -> llama-3.3-70b, qwen-3-5-35b -> qwen-3.5-35b)
  // while leaving size/arch numbers intact.
  s = s.replace(/(?<=\b(?:llama|gemma|qwen|mistral|deepseek|gemini|claude|gpt|glm|granite|cogito|nemotron|minimax|devstral|v)-?)(\d+)-(\d+)(?=-|$)/g, '$1.$2');
  return s.split(/-+/).filter(Boolean);
}

function stripEdgePackagingTokens(tokens) {
  const arr = [...tokens];
  while (arr.length > 1 && PACKAGING_TOKEN_RE.test(arr[arr.length - 1])) arr.pop();
  while (arr.length > 1 && (arr[0] === 'free' || arr[0] === 'latest')) arr.shift();
  // Re-check YYYY-MM-DD / MM-YYYY style trailing date pairs
  if (arr.length > 3 && /^\d{4}$/.test(arr[arr.length - 3]) && /^\d{2}$/.test(arr[arr.length - 2]) && /^\d{2}$/.test(arr[arr.length - 1])) {
    arr.splice(arr.length - 3, 3);
  }
  if (arr.length > 2 && /^\d{2}$/.test(arr[arr.length - 2]) && /^202\d$/.test(arr[arr.length - 1])) {
    arr.splice(arr.length - 2, 2);
  }
  while (arr.length > 1 && PACKAGING_TOKEN_RE.test(arr[arr.length - 1])) arr.pop();
  return arr;
}

function stripRoleSuffixTokens(tokens) {
  const arr = [...tokens];
  while (arr.length > 1 && ROLE_SUFFIX_TOKEN_RE.test(arr[arr.length - 1])) arr.pop();
  return arr;
}

function withoutLeadingVendorToken(tokens, vendorTokens) {
  if (!vendorTokens || tokens.length < 2) return null;
  let dropCount = 0;
  if (tokens.length >= 3 && vendorTokens.has(`${tokens[0]}-${tokens[1]}`)) {
    dropCount = 2;
  } else if (vendorTokens.has(tokens[0])) {
    dropCount = 1;
  }
  if (dropCount === 0 || tokens.length - dropCount < 2) return null;
  const next = tokens[dropCount];
  if (TIER_OR_SIZE_FAMILY_GUARD_RE.test(next) || !/[a-z]{2,}/.test(next)) return null;
  return tokens.slice(dropCount);
}

function normalizeBenchmarkKeys(raw, vendorTokens = null) {
  const s0 = stripPathEnvelope(raw);
  if (!s0) return [];

  const bases = [s0];
  const noParens = s0.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  if (noParens && noParens !== s0) bases.push(noParens);

  // Grammatical `:` classification: parameter-size `:671b` stays bound; channel/quant `:fp8` emits both bound and stripped.
  const expanded = [];
  for (const b of bases) {
    const mapped = BENCHMARK_ALIAS_MAP[b] || b;
    expanded.push(mapped);
    const colonIdx = mapped.lastIndexOf(':');
    if (colonIdx > 0) {
      const head = mapped.slice(0, colonIdx).trim();
      const tail = mapped.slice(colonIdx + 1).trim();
      if (head && !/^\d+(?:\.\d+)?[bm]$/i.test(tail)) {
        expanded.push(BENCHMARK_ALIAS_MAP[head] || head);
      }
    }
  }

  const primary = [];
  const secondary = [];
  const pushForm = (target, str) => {
    if (!str || str.length < 3) return;
    target.push(str);
    const dotCompact = str.replace(/[^a-z0-9.]/g, '');
    const alphaCompact = str.replace(/[^a-z0-9]/g, '');
    if (dotCompact.length >= 3) target.push(dotCompact);
    if (alphaCompact.length >= 3) target.push(alphaCompact);
  };

  for (const item of expanded) {
    const toks = tokenizeModelGrammar(item.replace(/:/g, '-'));
    if (!toks.length) continue;

    const exact = toks.join('-');
    pushForm(primary, BENCHMARK_ALIAS_MAP[exact] || exact);

    const noPkg = stripEdgePackagingTokens(toks);
    const noPkgStr = noPkg.join('-');
    pushForm(primary, BENCHMARK_ALIAS_MAP[noPkgStr] || noPkgStr);

    const noRole = stripRoleSuffixTokens(noPkg);
    pushForm(secondary, noRole.join('-'));

    const noMoe = noRole.filter((t, idx) => idx === 0 || !/^a\d+(?:\.\d+)?b$/.test(t));
    pushForm(secondary, noMoe.join('-'));

    // Dynamic vendor prefix fallback (only when vendorTokens are available and guard passes)
    const strippedVendor = withoutLeadingVendorToken(noPkg, vendorTokens);
    if (strippedVendor) {
      const vStr = strippedVendor.join('-');
      pushForm(secondary, BENCHMARK_ALIAS_MAP[vStr] || vStr);
      const vNoRole = stripRoleSuffixTokens(strippedVendor);
      pushForm(secondary, vNoRole.join('-'));
    }
  }

  const dedup = new Set();
  for (const k of primary) dedup.add(k);
  for (const k of secondary) dedup.add(k);
  return [...dedup];
}

function buildCoreSignature(raw, vendorTokens = null) {
  const s0 = stripPathEnvelope(raw).replace(/\([^)]*\)/g, ' ').trim();
  if (!s0) return null;
  const colonIdx = s0.lastIndexOf(':');
  const trimmed = (colonIdx > 0 && !/^\d+(?:\.\d+)?[bm]$/i.test(s0.slice(colonIdx + 1).trim()))
    ? s0.slice(0, colonIdx).trim()
    : s0;
  let toks = stripRoleSuffixTokens(stripEdgePackagingTokens(tokenizeModelGrammar(trimmed.replace(/:/g, '-'))));
  const vStripped = withoutLeadingVendorToken(toks, vendorTokens);
  if (vStripped) toks = vStripped;
  if (toks.length < 2) return null;

  const caps = new Set();
  const sizes = new Set();
  for (const t of toks) {
    if (CAPABILITY_QUALIFIER_RE.test(t)) caps.add(t);
    if (PARAM_SIZE_TOKEN_RE.test(t)) sizes.add(t);
  }
  return { toks, caps, sizes };
}

function isOrderedSubsequence(shorter, longer) {
  let i = 0;
  const skipped = [];
  for (let j = 0; j < longer.length; j++) {
    if (i < shorter.length && longer[j] === shorter[i]) {
      i++;
    } else {
      skipped.push({
        tok: longer[j],
        idx: j,
        prev: j > 0 ? longer[j - 1] : null,
        isTrailing: i === shorter.length,
      });
    }
  }
  return i === shorter.length ? skipped : null;
}

function findUniqueStructuralMatch(rawId, scoredSignatures, vendorTokens) {
  const qSig = buildCoreSignature(rawId, vendorTokens);
  if (!qSig || qSig.toks.length < 2) return null;

  const matches = [];
  for (const { entry, sig } of scoredSignatures) {
    if (!sig || sig.toks[0] !== qSig.toks[0]) continue;
    // Strict invariant: identical capability/tier qualifiers (flash, lite, pro, mini, guard, vl, etc.)
    if (qSig.caps.size !== sig.caps.size) continue;
    let capsEqual = true;
    for (const c of qSig.caps) if (!sig.caps.has(c)) { capsEqual = false; break; }
    if (!capsEqual) continue;

    // Direction A: query omits trailing/MoE parameter sizes present on the benchmark record (e.g. nemotron-3.5-lightning vs ...-30b-a3b)
    if (qSig.toks.length < sig.toks.length) {
      const skipped = isOrderedSubsequence(qSig.toks, sig.toks);
      if (skipped && skipped.every((x) => PARAM_SIZE_TOKEN_RE.test(x.tok)) && qSig.sizes.size === 0) {
        matches.push(entry);
        continue;
      }
    }

    // Direction B: query includes only an interior single-letter arch modifier (granite-4.0-h-micro)
    // or an interior vendor/base-arch infix (hermes-3-llama-3.1-405b). Never ignore trailing fine-tune names.
    if (qSig.toks.length > sig.toks.length) {
      const skipped = isOrderedSubsequence(sig.toks, qSig.toks);
      if (skipped) {
        const safeSkip = skipped.every((x) => {
          if (x.isTrailing) return false;
          if (CAPABILITY_QUALIFIER_RE.test(x.tok) || PARAM_SIZE_TOKEN_RE.test(x.tok)) return false;
          if (/^[a-z]$/.test(x.tok)) return true; // interior single arch letter like 'h'
          if (vendorTokens && vendorTokens.has(x.tok)) return true;
          if (x.prev && /^[a-z]{3,}$/.test(x.prev) && x.prev !== qSig.toks[0]) return true; // embedded base version (llama 3.1)
          return false;
        });
        if (safeSkip) matches.push(entry);
      }
    }
  }

  return matches.length === 1 ? matches[0] : null;
}

function inferModelMaker(platform, modelId, organizationId) {
  const org = String(organizationId || '').toLowerCase().trim();
  if (org) {
    if (org.includes('google')) return 'google';
    if (org.includes('anthropic')) return 'anthropic';
    if (org.includes('openai')) return 'openai';
    if (org.includes('meta') || org.includes('facebook')) return 'meta';
    if (org.includes('qwen') || org.includes('alibaba')) return 'qwen';
    if (org.includes('deepseek')) return 'deepseek';
    if (org.includes('mistral')) return 'mistral';
    if (org.includes('nvidia')) return 'nvidia';
    if (org.includes('moonshot') || org.includes('kimi')) return 'moonshot';
    if (org.includes('minimax')) return 'minimax';
    if (org.includes('zhipu') || org.includes('z-ai') || org.includes('zai') || org.includes('glm')) return 'zhipu';
    if (org.includes('cohere')) return 'cohere';
    if (org.includes('baidu')) return 'baidu';
    if (org.includes('perplexity')) return 'perplexity';
    if (org.includes('microsoft')) return 'microsoft';
    if (org.includes('tencent')) return 'tencent';
    if (org.includes('ibm')) return 'ibm';
    if (org.includes('ai21')) return 'ai21';
    if (org.includes('thinking')) return 'thinkingmachines';
    if (org.includes('xai') || org.includes('x-ai')) return 'xai';
  }
  const id = String(modelId || '').toLowerCase();
  if (/gemini|gemma|google\//.test(id)) return 'google';
  if (/claude|anthropic\//.test(id)) return 'anthropic';
  if (/^gpt-|openai\/|gpt-oss/.test(id) || id === 'openai-fast') return 'openai';
  if (/llama|meta-llama|meta\//.test(id)) return 'meta';
  if (/qwen/.test(id)) return 'qwen';
  if (/deepseek/.test(id)) return 'deepseek';
  if (/mistral|ministral|codestral|devstral|magistral/.test(id)) return 'mistral';
  if (/nemotron|nvidia\//.test(id)) return 'nvidia';
  if (/kimi|moonshot/.test(id)) return 'moonshot';
  if (/minimax/.test(id)) return 'minimax';
  if (/glm-|z-ai|zai-|zhipu\//.test(id)) return 'zhipu';
  if (/command-|c4ai-|(?:tiny|c4ai)-aya-|cohere\//.test(id)) return 'cohere';
  if (/ernie|qianfan/.test(id)) return 'baidu';
  if (/grok|xai\/|x-ai\//.test(id)) return 'xai';
  if (/sonar|perplexity\//.test(id)) return 'perplexity';
  if (/phi-|phi\d|wizardlm|orca|microsoft\//.test(id)) return 'microsoft';
  if (/hunyuan|tencent\//.test(id)) return 'tencent';
  if (/granite|ibm\//.test(id)) return 'ibm';
  if (/jamba|ai21\//.test(id)) return 'ai21';
  if (/inkling/.test(id)) return 'thinkingmachines';
  return platform || 'unknown';
}

function readZipCsvMap(buf, wantedSet) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error('Archivio ZIP non valido o troncato');
  }
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('ZIP centrale non trovato in benchmark_data.zip');
  const cdSize = buf.readUInt32LE(eocd + 12);
  let ptr = buf.readUInt32LE(eocd + 16);
  const cdEnd = ptr + cdSize;
  if (ptr > buf.length || cdEnd > buf.length) {
    throw new Error('Directory centrale ZIP fuori dai limiti');
  }
  const out = {};
  while (ptr + 46 <= cdEnd && ptr + 46 <= buf.length) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const compMethod = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localOffset = buf.readUInt32LE(ptr + 42);
    const nameEnd = ptr + 46 + nameLen;
    if (nameEnd > buf.length) break;
    const name = buf.toString('utf8', ptr + 46, nameEnd);
    ptr += 46 + nameLen + extraLen + commentLen;
    if (!wantedSet.has(name)) continue;
    if (localOffset + 30 > buf.length) continue;
    const lhNameLen = buf.readUInt16LE(localOffset + 26);
    const lhExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataStart > buf.length || dataEnd > buf.length || dataEnd < dataStart) continue;
    const raw = buf.subarray(dataStart, dataEnd);
    if (compMethod === 0) out[name] = raw.toString('utf8');
    else if (compMethod === 8) out[name] = zlib.inflateRawSync(raw, { maxOutputLength: 25 * 1024 * 1024 }).toString('utf8');
  }
  return out;
}

function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      continue;
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function linearFit(xs, ys) {
  if (xs.length < 4) return null;
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    num += dx * (ys[i] - my);
    den += dx * dx;
  }
  if (den <= 1e-9) return null;
  const slope = num / den;
  if (!(slope > 0)) return null;
  return { slope, intercept: my - slope * mx, anchors: n };
}

const clampPct = (v) => Math.round(Math.max(0, Math.min(100, v)) * 10) / 10;
const avgNums = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);

function buildBenchmarksSnapshot({ modelsFull = [], compactIndexes = {}, epochCsvMap = {}, benchlmModels = [], syncedAt = new Date().toISOString() }) {
  const byCanon = new Map();
  const aliasIndex = new Map();

  function getOrCreateRecord(rawId, meta = {}) {
    const keys = normalizeBenchmarkKeys(rawId);
    let rec = null;
    for (const k of keys) {
      if (aliasIndex.has(k)) {
        rec = aliasIndex.get(k);
        break;
      }
    }
    if (!rec) {
      rec = {
        canonicalId: keys[0] || String(rawId || '').toLowerCase(),
        displayName: meta.displayName || String(rawId || ''),
        organization: meta.organization || '',
        organizationId: meta.organizationId || '',
        accessibility: '',
        params: null,
        context: null,
        multimodal: false,
        releaseDate: '',
        statsRaw: {},
        statsTests: {},
        epochRaw: {},
        epochTests: {},
        benchlmRaw: null,
        benchlmMeta: null,
      };
      byCanon.set(rec.canonicalId, rec);
    } else {
      if (meta.displayName && (!rec.displayName || rec.displayName === rec.canonicalId)) rec.displayName = meta.displayName;
      if (meta.organization && !rec.organization) rec.organization = meta.organization;
      if (meta.organizationId && !rec.organizationId) rec.organizationId = meta.organizationId;
    }
    for (const k of keys) {
      if (!aliasIndex.has(k)) aliasIndex.set(k, rec);
    }
    return rec;
  }

  // 1. Ingest LLM Stats /leaderboard/models/full
  for (const m of modelsFull) {
    if (!m?.model_id) continue;
    const rec = getOrCreateRecord(m.model_id, {
      displayName: m.name || m.model_id,
      organization: m.organization || '',
      organizationId: m.organization_id || '',
    });
    if (m.params != null) rec.params = Number(m.params);
    if (m.context != null) rec.context = Number(m.context);
    if (m.multimodal != null) rec.multimodal = rec.multimodal || Boolean(m.multimodal);
    if (m.release_date && !rec.releaseDate) rec.releaseDate = m.release_date;
    if (m.license && !rec.accessibility) {
      rec.accessibility = m.license === 'proprietary' ? 'Closed' : `Open (${m.license})`;
    }
    const rawMap = {
      gpqa: m.gpqa_score,
      hle: m.hle_score,
      aime_2025: m.aime_2025_score,
      swe_bench: m.swe_bench_verified_score,
      swe_pro: m.swe_bench_pro_score,
      scicode: m.scicode_score,
      mmmu: m.mmmu_score,
      mmmu_pro: m.mmmu_pro_score,
      simpleqa: m.simpleqa_score,
      mmmlu: m.mmmlu_score,
      osworld: m.osworld_score,
      terminal_bench: m.terminal_bench_score,
      toolathlon: m.toolathlon_score,
      apex_agents: m.apex_agents_score,
    };
    for (const [tk, tv] of Object.entries(rawMap)) {
      if (tv != null && Number.isFinite(Number(tv))) {
        const valPct = Number(tv) <= 1.05 ? Number(tv) * 100 : Number(tv);
        rec.statsTests[tk] = Math.round(valPct * 10) / 10;
      }
    }
  }

  // 2. Ingest LLM Stats TrueSkill category scores
  const TS_CATS = ['general', 'agents', 'tool_calling', 'code', 'reasoning', 'math', 'knowledge', 'science', 'vision', 'multimodal'];
  for (const cat of TS_CATS) {
    const arr = compactIndexes?.[cat]?.models || [];
    for (const row of arr) {
      if (!row?.model_id || row.conservative == null) continue;
      const rec = getOrCreateRecord(row.model_id, {
        displayName: row.model_name || row.model_id,
        organization: row.organization_name || '',
        organizationId: row.organization_id || '',
      });
      rec.statsRaw[cat] = Number(row.conservative);
    }
  }

  // 3. Ingest Epoch AI CSVs
  function ingestEpochCsv(fname, modelColOpts, scoreColOpts, targetField, isDirectPct = true) {
    const txt = epochCsvMap[fname];
    if (!txt) return;
    const rows = parseCsvRows(txt);
    if (rows.length < 2) return;
    const hdr = rows[0].map((h) => h.trim());
    let mi = -1;
    for (const c of modelColOpts) {
      mi = hdr.indexOf(c);
      if (mi >= 0) break;
    }
    if (mi < 0) mi = hdr.findIndex((h) => /^model/i.test(h));
    let si = -1;
    for (const c of scoreColOpts) {
      si = hdr.indexOf(c);
      if (si >= 0) break;
    }
    if (mi < 0 || si < 0) return;
    const orgIdx = hdr.indexOf('Organization');
    const nameIdx = hdr.indexOf('Display name');
    const accIdx = hdr.indexOf('Accessibility group');

    const parsedRows = [];
    let maxScore = 0;
    for (let i = 1; i < rows.length; i++) {
      const modelStr = rows[i]?.[mi]?.trim();
      const val = Number(rows[i]?.[si]);
      if (!modelStr || !Number.isFinite(val)) continue;
      if (val > maxScore) maxScore = val;
      parsedRows.push({
        modelStr,
        val,
        org: orgIdx >= 0 ? rows[i]?.[orgIdx]?.trim() : '',
        displayName: nameIdx >= 0 ? rows[i]?.[nameIdx]?.trim() : '',
        acc: accIdx >= 0 ? rows[i]?.[accIdx]?.trim() : '',
      });
    }
    const mult = isDirectPct && maxScore > 0 && maxScore <= 1.05 ? 100 : 1;
    for (const pr of parsedRows) {
      const rec = getOrCreateRecord(pr.modelStr, {
        displayName: pr.displayName || pr.modelStr,
        organization: pr.org || '',
      });
      if (pr.acc && !rec.accessibility) rec.accessibility = pr.acc;
      const v = pr.val * mult;
      if (rec.epochTests[targetField] == null || v > rec.epochTests[targetField]) {
        rec.epochTests[targetField] = Math.round(v * 10) / 10;
      }
    }
  }

  ingestEpochCsv('epoch_capabilities_index/eci_scores.csv', ['Model', 'Display name'], ['eci'], 'eci', false);
  ingestEpochCsv('swe_bench_verified.csv', ['Model version'], ['Best score (across scorers)'], 'swe_bench');
  ingestEpochCsv('aider_polyglot_external.csv', ['Model version'], ['Percent correct', 'Score'], 'aider');
  ingestEpochCsv('terminalbench_external.csv', ['Model version'], ['Accuracy'], 'terminal_bench');
  ingestEpochCsv('osworld_2_external.csv', ['Model version'], ['Accuracy'], 'osworld_2');
  ingestEpochCsv('gpqa_diamond.csv', ['Model version'], ['Best score (across scorers)'], 'gpqa');
  ingestEpochCsv('math_level_5.csv', ['Model version'], ['Best score (across scorers)'], 'math_5');
  ingestEpochCsv('mmlu_external.csv', ['Model version'], ['EM'], 'mmlu');
  ingestEpochCsv('simpleqa_verified.csv', ['Model version'], ['Best score (across scorers)'], 'simpleqa');
  ingestEpochCsv('video_mme_external.csv', ['Model version'], ['Overall (no subtitles)', 'Accuracy'], 'videomme');
  ingestEpochCsv('live_bench_external.csv', ['Model version'], ['Coding average'], 'lb_coding');
  ingestEpochCsv('live_bench_external.csv', ['Model version'], ['Reasoning average'], 'lb_reasoning');
  ingestEpochCsv('live_bench_external.csv', ['Model version'], ['Mathematics average'], 'lb_math');
  ingestEpochCsv('live_bench_external.csv', ['Model version'], ['Language average'], 'lb_language');
  ingestEpochCsv('live_bench_external.csv', ['Model version'], ['Global average'], 'lb_global');

  // Also capture MMLU / SimpleQA / MMMU rows from processed_data_for_eci.csv if present
  if (epochCsvMap['epoch_capabilities_index/processed_data_for_eci.csv']) {
    const pRows = parseCsvRows(epochCsvMap['epoch_capabilities_index/processed_data_for_eci.csv']);
    const hdr = (pRows[0] || []).map((h) => h.trim());
    const bIdx = hdr.indexOf('benchmark');
    const mIdx = hdr.indexOf('Model') >= 0 ? hdr.indexOf('Model') : hdr.indexOf('model_version');
    const perfIdx = hdr.indexOf('performance');
    if (bIdx >= 0 && mIdx >= 0 && perfIdx >= 0) {
      const mapBench = {
        'MMLU': 'mmlu',
        'SimpleQA Verified': 'simpleqa',
        'GPQA diamond': 'gpqa',
        'SWE-bench verified': 'swe_bench',
      };
      for (let i = 1; i < pRows.length; i++) {
        const key = mapBench[pRows[i]?.[bIdx]?.trim()];
        const modelStr = pRows[i]?.[mIdx]?.trim();
        const perf = Number(pRows[i]?.[perfIdx]);
        if (!key || !modelStr || !Number.isFinite(perf)) continue;
        const rec = getOrCreateRecord(modelStr, {});
        const v = perf <= 1.05 ? perf * 100 : perf;
        if (rec.epochTests[key] == null || v > rec.epochTests[key]) {
          rec.epochTests[key] = Math.round(v * 10) / 10;
        }
      }
    }
  }

  // 3b. Ingest BenchLM EXTENDED (models.json): rankingEligible displayScore + verifiedDisplayScore + categories
  let benchlmCount = 0;
  for (const it of (Array.isArray(benchlmModels) ? benchlmModels : [])) {
    if (!it || (!it.slug && !it.canonicalModelKey && !it.model)) continue;
    const cat = it.scores?.displayCategoryScores || {};
    const vcat = it.scores?.verifiedDisplayCategoryScores || {};
    const rankedScore = it.rankingEligible === true && it.displayScore != null && Number.isFinite(Number(it.displayScore))
      ? Number(it.displayScore)
      : null;
    const verifiedScore = it.scores?.verifiedDisplayScore != null && Number.isFinite(Number(it.scores.verifiedDisplayScore))
      ? Number(it.scores.verifiedDisplayScore)
      : null;
    const globalRaw = rankedScore ?? verifiedScore;
    const pickCat = (key) => {
      const vv = vcat[key];
      if (vv != null && Number.isFinite(Number(vv))) return Number(vv);
      const cv = cat[key];
      if (cv != null && Number.isFinite(Number(cv))) return Number(cv);
      return null;
    };
    const blmRaw = {
      global: globalRaw,
      agentic: pickCat('agentic'),
      coding: pickCat('coding'),
      reasoning: pickCat('reasoning'),
      knowledge: pickCat('knowledge'),
      multimodal: pickCat('multimodalGrounded'),
    };
    if (!BENCHMARK_CATEGORIES.some((k) => blmRaw[k] != null)) continue;

    const primaryId = it.canonicalModelKey || it.slug || it.model;
    const rec = getOrCreateRecord(primaryId, {
      displayName: it.model || primaryId,
      organization: it.creator || '',
      organizationId: it.creator ? String(it.creator).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') : '',
    });
    if (it.model) {
      for (const k of normalizeBenchmarkKeys(it.model)) {
        if (!aliasIndex.has(k)) aliasIndex.set(k, rec);
      }
    }
    if (it.releaseDate && !rec.releaseDate) rec.releaseDate = it.releaseDate;
    if (blmRaw.multimodal != null) rec.multimodal = true;
    if (!rec.accessibility && it.sourceType) {
      rec.accessibility = /open/i.test(String(it.sourceType)) ? 'Open weights' : String(it.sourceType);
    }
    // Prefer ranked entries over unranked siblings sharing the same canonical record
    const isRanked = rankedScore != null;
    if (!rec.benchlmRaw || (isRanked && !rec.benchlmMeta?.ranked)) {
      rec.benchlmRaw = blmRaw;
      rec.benchlmMeta = {
        ranked: isRanked,
        verified: verifiedScore != null,
        evidenceStatus: it.evidenceStatus || null,
        slug: it.slug || null,
      };
      benchlmCount++;
    } else if (rec.benchlmRaw) {
      for (const k of BENCHMARK_CATEGORIES) {
        if (rec.benchlmRaw[k] == null && blmRaw[k] != null) rec.benchlmRaw[k] = blmRaw[k];
      }
    }
  }

  // 4. Compute raw per-category values for both providers and normalize onto unified 0-100 scale
  const allRecords = [...byCanon.values()];
  for (const r of allRecords) {
    const ts = r.statsRaw;
    const stT = r.statsTests;
    const epT = r.epochTests;

    r.statsCatRaw = {
      global: ts.general ?? null,
      agentic: avgNums([ts.agents, ts.tool_calling].filter((v) => v != null)),
      coding: ts.code ?? null,
      reasoning: avgNums([ts.reasoning, ts.math].filter((v) => v != null)),
      // Keep TrueSkill (knowledge/science) strictly on TrueSkill scale; raw MMMLU/SimpleQA blend cleanly on % scale below
      knowledge: avgNums([ts.knowledge, ts.science].filter((v) => v != null)),
      multimodal: avgNums([ts.vision, ts.multimodal].filter((v) => v != null)),
    };

    const knowledgePctDirect = avgNums([stT.mmmlu, stT.simpleqa, epT.mmlu, epT.simpleqa, epT.lb_language].filter((v) => v != null));
    r.epochCatRaw = {
      global: epT.eci ?? null,
      agentic: avgNums([epT.terminal_bench, epT.osworld_2].filter((v) => v != null)),
      coding: avgNums([epT.swe_bench, epT.aider, epT.lb_coding].filter((v) => v != null)),
      reasoning: avgNums([epT.gpqa, epT.math_5, epT.lb_reasoning, epT.lb_math].filter((v) => v != null)),
      knowledge: knowledgePctDirect,
      multimodal: epT.videomme ?? null,
    };
  }

  const calibration = {};
  for (const cat of BENCHMARK_CATEGORIES) {
    const statsVals = allRecords.map((r) => r.statsCatRaw[cat]).filter((v) => v != null);
    const minS = statsVals.length ? Math.min(...statsVals) : 0;
    const maxS = statsVals.length ? Math.max(...statsVals) : 100;
    const spanS = maxS - minS;

    // Normalize LLM Stats category onto [5..98] or [0..100] linear scale
    for (const r of allRecords) {
      const sv = r.statsCatRaw[cat];
      if (!r.statsNorm) r.statsNorm = {};
      r.statsNorm[cat] = sv != null
        ? (spanS > 1e-6 ? clampPct(((sv - minS) / spanS) * 100) : 50)
        : null;
    }

    // Fit OLS linear regression from Epoch raw -> LLM Stats [0..100] using shared anchor models
    const xs = [];
    const ys = [];
    for (const r of allRecords) {
      if (r.statsNorm[cat] != null && r.epochCatRaw[cat] != null) {
        xs.push(r.epochCatRaw[cat]);
        ys.push(r.statsNorm[cat]);
      }
    }
    const fit = linearFit(xs, ys);
    const epochVals = allRecords.map((r) => r.epochCatRaw[cat]).filter((v) => v != null);
    const minE = epochVals.length ? Math.min(...epochVals) : 0;
    const maxE = epochVals.length ? Math.max(...epochVals) : 100;
    const spanE = maxE - minE;

    calibration[cat] = fit
      ? { method: 'ols_anchors', anchors: fit.anchors, slope: Math.round(fit.slope * 1000) / 1000, intercept: Math.round(fit.intercept * 100) / 100 }
      : { method: cat === 'global' ? 'minmax' : 'direct_pct', anchors: xs.length };

    for (const r of allRecords) {
      if (!r.scores) r.scores = {};
      if (!r.scoreSource) r.scoreSource = {};
      if (!r.scoreTooltip) r.scoreTooltip = {};

      const sn = r.statsNorm[cat];
      const er = r.epochCatRaw[cat];
      let en = null;
      if (er != null) {
        if (fit) {
          en = clampPct(fit.slope * er + fit.intercept);
        } else if (cat === 'global' && spanE > 1e-6) {
          en = clampPct(((er - minE) / spanE) * 100);
        } else {
          en = clampPct(er);
        }
      }

      if (sn != null && en != null) {
        r.scores[cat] = clampPct(0.65 * sn + 0.35 * en);
        r.scoreSource[cat] = 'both';
      } else if (sn != null) {
        r.scores[cat] = sn;
        r.scoreSource[cat] = 'llmstats';
      } else if (en != null) {
        r.scores[cat] = en;
        r.scoreSource[cat] = 'epoch';
      } else {
        r.scores[cat] = null;
        r.scoreSource[cat] = 'none';
      }

      // Build human-readable tooltip breakdown
      const tipParts = [];
      if (sn != null) tipParts.push(`LLM Stats (${sn}/100 norm)`);
      if (en != null) tipParts.push(`Epoch AI (${en}/100 cal.)`);
      if (cat === 'global' && r.epochTests.eci != null) tipParts.push(`ECI: ${r.epochTests.eci}`);
      if (cat === 'coding') {
        const sw = r.statsTests.swe_bench ?? r.epochTests.swe_bench;
        if (sw != null) tipParts.push(`SWE-bench: ${sw}%`);
        if (r.epochTests.aider != null) tipParts.push(`Aider: ${r.epochTests.aider}%`);
        if (r.epochTests.lb_coding != null) tipParts.push(`LiveBench Code: ${r.epochTests.lb_coding}`);
      } else if (cat === 'agentic') {
        const tb = r.statsTests.terminal_bench ?? r.epochTests.terminal_bench;
        if (tb != null) tipParts.push(`Terminal-Bench: ${tb}%`);
        if (r.statsTests.osworld != null || r.epochTests.osworld_2 != null) tipParts.push(`OSWorld: ${r.statsTests.osworld ?? r.epochTests.osworld_2}%`);
        if (r.statsTests.toolathlon != null) tipParts.push(`Toolathlon: ${r.statsTests.toolathlon}%`);
      } else if (cat === 'reasoning') {
        const gp = r.statsTests.gpqa ?? r.epochTests.gpqa;
        if (gp != null) tipParts.push(`GPQA Diamond: ${gp}%`);
        if (r.statsTests.hle != null) tipParts.push(`HLE: ${r.statsTests.hle}%`);
        if (r.epochTests.math_5 != null) tipParts.push(`MATH L5: ${r.epochTests.math_5}%`);
      } else if (cat === 'knowledge') {
        const sq = r.statsTests.simpleqa ?? r.epochTests.simpleqa;
        if (sq != null) tipParts.push(`SimpleQA: ${sq}%`);
        const mm = r.statsTests.mmmlu ?? r.epochTests.mmlu;
        if (mm != null) tipParts.push(`MMLU: ${mm}%`);
      } else if (cat === 'multimodal') {
        if (r.statsTests.mmmu != null) tipParts.push(`MMMU: ${r.statsTests.mmmu}%`);
        if (r.statsTests.mmmu_pro != null) tipParts.push(`MMMU-Pro: ${r.statsTests.mmmu_pro}%`);
        if (r.epochTests.videomme != null) tipParts.push(`Video-MME: ${r.epochTests.videomme}%`);
      }
      r.scoreTooltip[cat] = tipParts.join(' · ');
    }
  }

  // 5. Calibrate BenchLM EXTENDED via OLS onto the unified LLM Stats + Epoch AI [0..100] scale
  //    and use it STRICTLY to fill missing scores/categories without altering existing values.
  for (const cat of BENCHMARK_CATEGORIES) {
    const bXs = [];
    const bYs = [];
    for (const r of allRecords) {
      if (r.scores?.[cat] != null && r.benchlmRaw?.[cat] != null) {
        bXs.push(r.benchlmRaw[cat]);
        bYs.push(r.scores[cat]);
      }
    }
    const bFit = linearFit(bXs, bYs);
    if (calibration[cat]) {
      calibration[cat].benchlm = bFit
        ? { method: 'ols_anchors', anchors: bFit.anchors, slope: Math.round(bFit.slope * 1000) / 1000, intercept: Math.round(bFit.intercept * 100) / 100 }
        : { method: 'direct_pct', anchors: bXs.length };
    }
    for (const r of allRecords) {
      if (r.scores[cat] != null || r.benchlmRaw?.[cat] == null) continue;
      const rawVal = r.benchlmRaw[cat];
      const calVal = bFit ? clampPct(bFit.slope * rawVal + bFit.intercept) : clampPct(rawVal);
      r.scores[cat] = calVal;
      r.scoreSource[cat] = 'benchlm';
      const kindLbl = (cat === 'global' && r.benchlmMeta?.ranked) ? 'ranked' : 'verified';
      r.scoreTooltip[cat] = `BenchLM (${kindLbl}: ${Math.round(rawVal * 10) / 10} → ${calVal}/100 cal.) · Data from BenchLM.ai`;
    }
  }

  const entries = allRecords.map((r) => ({
    canonicalId: r.canonicalId,
    displayName: r.displayName,
    organization: r.organization,
    organizationId: r.organizationId,
    accessibility: r.accessibility,
    params: r.params,
    context: r.context,
    multimodal: r.multimodal,
    releaseDate: r.releaseDate,
    scores: r.scores,
    scoreSource: r.scoreSource,
    scoreTooltip: r.scoreTooltip,
  }));

  return {
    syncedAt,
    ttlMs: BENCHMARKS_TTL_MS,
    statsCount: modelsFull.length,
    epochCount: epochCsvMap ? Object.keys(epochCsvMap).length : 0,
    benchlmCount,
    totalEntries: entries.length,
    calibration,
    entries,
  };
}

let inMemoryBenchmarks = null;
let benchmarksRefreshPromise = null;

function loadBenchmarksCacheFromDisk() {
  if (inMemoryBenchmarks) return inMemoryBenchmarks;
  try {
    if (fs.existsSync(BENCHMARKS_CACHE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(BENCHMARKS_CACHE_PATH, 'utf8'));
      if (parsed && Array.isArray(parsed.entries)) {
        inMemoryBenchmarks = parsed;
        return parsed;
      }
    }
  } catch (err) {
    console.warn('[Benchmarks] Lettura cache su disco fallita:', err.message);
  }
  return null;
}

const SIMPLE_ICON_SLUGS = {
  google: 'siGooglegemini',
  anthropic: 'siAnthropic',
  meta: 'siMeta',
  qwen: 'siQwen',
  deepseek: 'siDeepseek',
  mistral: 'siMistralai',
  nvidia: 'siNvidia',
  moonshot: 'siKimi',
  minimax: 'siMinimax',
  baidu: 'siBaidu',
  perplexity: 'siPerplexity',
};

async function fetchSimpleIconsBrands() {
  const brands = {};
  try {
    const res = await fetch('https://cdn.jsdelivr.net/npm/simple-icons@16.31.0/index.mjs', {
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return brands;
    const txt = await res.text();
    for (const [maker, symbol] of Object.entries(SIMPLE_ICON_SLUGS)) {
      const idx = txt.indexOf(`${symbol}={`);
      if (idx < 0) continue;
      const slice = txt.slice(idx, idx + 8000).split(/,(?=si[A-Z])|;export /)[0];
      const hexM = slice.match(/hex:"([^"]+)"/);
      const pathM = slice.match(/path:"([^"]+)"/);
      const validHex = hexM && /^[0-9a-f]{3,6}$/i.test(hexM[1]) ? `#${hexM[1].toLowerCase()}` : null;
      const validPath = pathM && /^[MmLlHhVvCcSsQqTtAaZz0-9.,\s+-]+$/.test(pathM[1]) ? pathM[1] : null;
      if (validHex || validPath) {
        brands[maker] = {
          hex: validHex,
          path: validPath,
        };
      }
    }
  } catch (err) {
    console.warn('[Benchmarks] Impossibile scaricare brand colors/icons da simple-icons:', err.message);
  }
  return brands;
}

async function fetchLiveBenchmarksSnapshot() {
  const WANTED_EPOCH_FILES = new Set([
    'epoch_capabilities_index/eci_scores.csv',
    'epoch_capabilities_index/processed_data_for_eci.csv',
    'swe_bench_verified.csv',
    'aider_polyglot_external.csv',
    'terminalbench_external.csv',
    'osworld_2_external.csv',
    'gpqa_diamond.csv',
    'math_level_5.csv',
    'mmlu_external.csv',
    'simpleqa_verified.csv',
    'video_mme_external.csv',
    'live_bench_external.csv',
  ]);

  const [fullRes, compactRes, epochRes, benchlmRes, makerBrands] = await Promise.all([
    fetch('https://api.llm-stats.com/leaderboard/models/full', { signal: AbortSignal.timeout(25000) }).catch((err) => {
      console.warn('[Benchmarks] LLM Stats full non raggiungibile:', err.message);
      return null;
    }),
    fetch('https://api.llm-stats.com/leaderboard/indexes/compact', { signal: AbortSignal.timeout(25000) }).catch((err) => {
      console.warn('[Benchmarks] LLM Stats compact non raggiungibile:', err.message);
      return null;
    }),
    fetch('https://epoch.ai/data/benchmark_data.zip', { signal: AbortSignal.timeout(35000) }).catch((err) => {
      console.warn('[Benchmarks] Epoch AI ZIP non raggiungibile:', err.message);
      return null;
    }),
    fetch('https://benchlm.ai/data/models.json', {
      signal: AbortSignal.timeout(25000),
      headers: { 'User-Agent': 'FLLMAPI-Console/1.0' },
    }).catch((err) => {
      console.warn('[Benchmarks] BenchLM non raggiungibile (fallback senza 3ª fonte):', err.message);
      return null;
    }),
    fetchSimpleIconsBrands(),
  ]);

  let modelsFull = [];
  if (fullRes && fullRes.ok) {
    try { modelsFull = await fullRes.json(); } catch (err) {
      console.warn('[Benchmarks] Parsing LLM Stats full fallito:', err.message);
    }
  }
  let compactIndexes = {};
  if (compactRes && compactRes.ok) {
    try { compactIndexes = await compactRes.json(); } catch (err) {
      console.warn('[Benchmarks] Parsing LLM Stats compact fallito:', err.message);
    }
  }
  let epochCsvMap = {};
  if (epochRes && epochRes.ok) {
    try {
      const zipBuf = Buffer.from(await epochRes.arrayBuffer());
      epochCsvMap = readZipCsvMap(zipBuf, WANTED_EPOCH_FILES);
    } catch (err) {
      console.warn('[Benchmarks] Lettura Epoch AI ZIP fallita:', err.message);
    }
  }
  let benchlmModels = [];
  if (benchlmRes && benchlmRes.ok) {
    try {
      const blmJson = await benchlmRes.json();
      benchlmModels = Array.isArray(blmJson?.items) ? blmJson.items : [];
    } catch (err) {
      console.warn('[Benchmarks] Parsing BenchLM models.json fallito:', err.message);
    }
  }
  if (!modelsFull.length && !Object.keys(epochCsvMap).length && !benchlmModels.length) {
    throw new Error('Impossibile recuperare i dati da LLM Stats, Epoch AI e BenchLM');
  }

  const snapshot = buildBenchmarksSnapshot({ modelsFull, compactIndexes, epochCsvMap, benchlmModels });
  if (makerBrands && Object.keys(makerBrands).length > 0) {
    snapshot.makerBrands = makerBrands;
  }
  inMemoryBenchmarks = snapshot;
  try {
    writeFileAtomicSync(BENCHMARKS_CACHE_PATH, JSON.stringify(snapshot));
  } catch (err) {
    console.warn('[Benchmarks] Impossibile salvare benchmarks-cache.json:', err.message);
  }
  return snapshot;
}

async function ensureBenchmarksSnapshot(force = false) {
  if (!force) {
    const cached = loadBenchmarksCacheFromDisk();
    if (cached) {
      const ageMs = Date.now() - Date.parse(cached.syncedAt || 0);
      if (Number.isFinite(ageMs) && ageMs > BENCHMARKS_TTL_MS && !benchmarksRefreshPromise) {
        benchmarksRefreshPromise = fetchLiveBenchmarksSnapshot().finally(() => { benchmarksRefreshPromise = null; });
        benchmarksRefreshPromise.catch((e) => console.warn('[Benchmarks] Refresh background fallito:', e.message));
      }
      return { snapshot: cached, stale: ageMs > BENCHMARKS_TTL_MS, error: null };
    }
  }
  if (!benchmarksRefreshPromise) {
    benchmarksRefreshPromise = fetchLiveBenchmarksSnapshot().finally(() => { benchmarksRefreshPromise = null; });
  }
  try {
    const snapshot = await benchmarksRefreshPromise;
    return { snapshot, stale: false, error: null };
  } catch (err) {
    const fallback = loadBenchmarksCacheFromDisk();
    return { snapshot: fallback, stale: true, error: err.message };
  }
}

function hasAnyBenchmarkScore(entry) {
  const s = entry?.scores;
  if (!s) return false;
  return BENCHMARK_CATEGORIES.some((cat) => s[cat] != null);
}

function matchModelsWithBenchmarks(dbModels, snapshot) {
  const scoredEntries = (snapshot?.entries || []).filter(hasAnyBenchmarkScore);
  const vendorTokens = extractDynamicVendorTokens(scoredEntries, dbModels);

  const index = new Map();
  for (const entry of scoredEntries) {
    for (const k of normalizeBenchmarkKeys(entry.canonicalId, vendorTokens)) {
      if (!index.has(k)) index.set(k, entry);
    }
    if (entry.displayName) {
      for (const k of normalizeBenchmarkKeys(entry.displayName, vendorTokens)) {
        if (!index.has(k)) index.set(k, entry);
      }
    }
  }

  const scoredSignatures = scoredEntries.map((entry) => ({
    entry,
    sig: buildCoreSignature(entry.canonicalId, vendorTokens) || buildCoreSignature(entry.displayName, vendorTokens),
  }));

  const models = (dbModels || []).map((m) => {
    const idCaps = new Set(
      tokenizeModelGrammar(stripPathEnvelope(m.modelId).replace(/:/g, '-'))
        .filter((t) => CAPABILITY_QUALIFIER_RE.test(t)),
    );
    const preservesIdCaps = (entry) => {
      if (!entry || idCaps.size === 0) return true;
      const eToks = new Set([
        ...tokenizeModelGrammar(stripPathEnvelope(entry.canonicalId).replace(/:/g, '-')),
        ...tokenizeModelGrammar(stripPathEnvelope(entry.displayName).replace(/:/g, '-')),
      ]);
      for (const c of idCaps) {
        if (!eToks.has(c)) return false;
      }
      return true;
    };

    let matched = null;
    for (const k of normalizeBenchmarkKeys(m.modelId, vendorTokens)) {
      if (index.has(k)) {
        matched = index.get(k);
        break;
      }
    }
    if (!matched && m.displayName) {
      for (const k of normalizeBenchmarkKeys(m.displayName, vendorTokens)) {
        if (index.has(k) && preservesIdCaps(index.get(k))) {
          matched = index.get(k);
          break;
        }
      }
    }
    if (!matched) {
      const sMatch = findUniqueStructuralMatch(m.modelId, scoredSignatures, vendorTokens);
      if (sMatch) {
        matched = sMatch;
      } else if (m.displayName) {
        const dMatch = findUniqueStructuralMatch(m.displayName, scoredSignatures, vendorTokens);
        if (dMatch && preservesIdCaps(dMatch)) matched = dMatch;
      }
    }

    const maker = inferModelMaker(m.platform, m.modelId, matched?.organizationId || matched?.organization);
    const scores = {
      freellmapi: m.freellmapiIntel ?? null,
      global: matched?.scores?.global ?? null,
      agentic: matched?.scores?.agentic ?? null,
      coding: matched?.scores?.coding ?? null,
      reasoning: matched?.scores?.reasoning ?? null,
      knowledge: matched?.scores?.knowledge ?? null,
      multimodal: matched?.scores?.multimodal ?? null,
    };
    const scoreTooltip = {
      freellmapi: `FreeLLMAPI: fascia ${m.sizeLabel || 'N/D'} · rank #${m.intelligenceRank ?? '?'}` + (m.freellmapiIntel != null ? ` (${m.freellmapiIntel}%)` : ''),
      ...(matched?.scoreTooltip || {}),
    };

    return {
      modelDbId: m.modelDbId ?? null,
      platform: m.platform,
      modelId: m.modelId,
      displayName: m.displayName || matched?.displayName || m.modelId,
      officialName: matched?.displayName || null,
      maker,
      organization: matched?.organization || null,
      inChain: Boolean(m.inChain),
      hasKey: m.hasKey !== false,
      priority: m.priority ?? 999,
      sizeLabel: m.sizeLabel || '',
      intelligenceRank: m.intelligenceRank ?? 999,
      contextWindow: m.contextWindow || matched?.context || null,
      params: matched?.params || null,
      multimodal: Boolean(m.supportsVision || matched?.multimodal),
      supportsTools: Boolean(m.supportsTools),
      accessibility: matched?.accessibility || null,
      avgLatencyMs: m.avgLatencyMs ?? null,
      latencySamples: m.latencySamples ?? 0,
      latencySource: m.latencySource ?? null,
      avgTokensPerSec: m.avgTokensPerSec ?? null,
      avgTtfbMs: m.avgTtfbMs ?? null,
      ttfbSamples: m.ttfbSamples ?? 0,
      testSamples: m.testSamples ?? 0,
      testLatencyMs: m.testLatencyMs ?? null,
      errorsMonthly: Array.isArray(m.errorsMonthly) ? m.errorsMonthly : [],
      matched: Boolean(matched),
      scoreSource: matched?.scoreSource || {},
      scoreTooltip,
      scores,
    };
  });

  const withKey = models.length;
  const inChainCount = models.filter((m) => m.inChain).length;
  const matchedCount = models.filter((m) => m.matched).length;
  return {
    syncedAt: snapshot?.syncedAt || null,
    totalEntries: snapshot?.totalEntries || 0,
    calibration: snapshot?.calibration || {},
    makerBrands: snapshot?.makerBrands || {},
    summary: { withKey, inChainCount, matchedCount },
    models,
  };
}

// Zero-dependency native HTTP server
const server = http.createServer((req, res) => {
  // CORS Headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Helper per rispondere JSON
  const sendJson = (status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  };

  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    sendJson(400, { error: 'Bad Request: URL o header Host non valido' });
    return;
  }

  // 1. Static Web Dashboard
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    const htmlPath = path.join(__dirname, 'public', 'index.html');
    if (fs.existsSync(htmlPath)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      const stream = fs.createReadStream(htmlPath);
      stream.on('error', (err) => {
        console.error('[Console] Errore lettura index.html:', err.message);
        if (!res.headersSent) {
          sendJson(500, { error: 'Errore lettura dashboard' });
        } else {
          res.end();
        }
      });
      stream.pipe(res);
      return;
    }
  }

  // 2. Healthcheck (pubblico)
  if (req.method === 'GET' && url.pathname === '/api/health') {
    sendJson(200, { status: 'ok', uptime: process.uptime() });
    return;
  }

  // 3. Verifica stato Auth corrente (GET /api/auth/me)
  if (req.method === 'GET' && url.pathname === '/api/auth/me') {
    const user = getAuthUser(req);
    if (user) {
      sendJson(200, { authenticated: true, email: user.email, adminStatus: getAdminStatus(user) });
    } else {
      sendJson(200, { authenticated: false, adminStatus: { urlConfigured: Boolean(FREELLMAPI_ADMIN_URL), connected: false, reason: null } });
    }
    return;
  }

  // 3b. Logout (POST /api/auth/logout)
  if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
    const user = getAuthUser(req);
    if (user?.sid) {
      logoutFreeLlmApiAdmin(user.sid).catch(() => {});
    }
    sendJson(200, { success: true });
    return;
  }

  // 4. Login (POST /api/auth/login)
  if (req.method === 'POST' && url.pathname === '/api/auth/login') {
    (async () => {
      const { email, password } = await readJsonBody(req, { maxBytes: 64_000 });
      const clientIp = getClientIp(req);
      const normEmail = typeof email === 'string' && email.trim() ? email.trim().toLowerCase() : '';
      const rlKeys = [`ip:${clientIp}`];
      if (normEmail) rlKeys.push(`email:${normEmail}`);

      const rl = checkLoginRateLimit(rlKeys);
      if (rl.limited) {
        res.setHeader('Retry-After', String(rl.retryAfterSec));
        sendJson(429, { error: 'Troppi tentativi di accesso falliti. Riprova più tardi.' });
        return;
      }

      // Opzione A: Master Password via env (modalità sola lettura SQLite)
      if (MASTER_PASSWORD && typeof password === 'string' && timingSafeEqualStrings(password, MASTER_PASSWORD)) {
        clearLoginFailures(rlKeys);
        const token = createSessionToken(email || 'admin');
        console.log('[Console Auth] Accesso riuscito via CONSOLE_PASSWORD');
        sendJson(200, {
          success: true,
          token,
          email: email || 'admin',
          adminStatus: {
            urlConfigured: Boolean(FREELLMAPI_ADMIN_URL),
            connected: false,
            reason: FREELLMAPI_ADMIN_URL ? 'Accesso via CONSOLE_PASSWORD: REST Admin non autenticata' : 'FREELLMAPI_ADMIN_URL non configurata (sola lettura SQLite)',
          },
        });
        return;
      }

      // Opzione B: Verifica credenziali contro la tabella users di FreeLLMAPI
      const db = getDbInstance();
      if (!db) {
        sendJson(503, { error: 'Database FreeLLMAPI non ancora collegato. Riprova tra poco.' });
        return;
      }

      let userRow = null;
      try {
        if (normEmail) {
          const q = db.prepare('SELECT id, email, password_hash FROM users WHERE email = ?');
          userRow = typeof q.get === 'function' ? q.get(normEmail) : null;
        } else {
          // Se l'utente inserisce solo la password, controlla il primo account unico
          const q = db.prepare('SELECT id, email, password_hash FROM users LIMIT 1');
          userRow = typeof q.get === 'function' ? q.get() : null;
        }
      } catch (e) {
        console.warn('[Console Auth] Query users table failed:', e.message);
      } finally {
        if (typeof db.close === 'function') db.close();
      }

      if (userRow && verifyPassword(password, userRow.password_hash)) {
        clearLoginFailures(rlKeys);
        let sid = null;
        let adminStatus = {
          urlConfigured: Boolean(FREELLMAPI_ADMIN_URL),
          connected: false,
          reason: 'FREELLMAPI_ADMIN_URL non configurata (modalità sola lettura SQLite)',
        };
        if (FREELLMAPI_ADMIN_URL) {
          sid = crypto.randomBytes(16).toString('hex');
          const loginRes = await loginFreeLlmApiAdmin(userRow.email, password);
          if (loginRes.ok) {
            setAdminSession(sid, { token: loginRes.token, email: userRow.email, createdAt: Date.now() });
            adminStatus = { urlConfigured: true, connected: true, reason: null };
            console.log(`[Console Admin] Sessione REST Admin collegata per ${userRow.email}`);
          } else {
            setAdminLastError(sid, loginRes.error || 'Login REST Admin non riuscito');
            adminStatus = { urlConfigured: true, connected: false, reason: loginRes.error || 'Login REST Admin non riuscito' };
            console.warn(`[Console Admin] Impossibile collegare REST Admin: ${loginRes.error}`);
          }
        }
        const token = createSessionToken(userRow.email, sid);
        console.log(`[Console Auth] Login riuscito per ${userRow.email} usando credenziali FreeLLMAPI`);
        sendJson(200, { success: true, token, email: userRow.email, adminStatus });
        return;
      }

      recordLoginFailure(rlKeys);
      console.warn(`[Console Auth] Tentativo di login fallito per email: ${normEmail || 'unknown'}`);
      sendJson(401, { error: 'Email o password non validi' });
    })().catch((err) => {
      const code = err?.statusCode || 500;
      sendJson(code, { error: err?.message || 'Errore interno', ...(err?.details ? { details: err.details } : {}) });
    });
    return;
  }

  // ── ROTTE PROTETTE DA AUTENTICAZIONE ─────────────────────────────────────
  const authUser = getAuthUser(req);
  if (!authUser) {
    sendJson(401, { error: 'Accesso negato. Effettua prima il login.', authenticated: false });
    return;
  }

  // 5. GET /api/config (protetto)
  if (req.method === 'GET' && url.pathname === '/api/config') {
    sendJson(200, getConfig());
    return;
  }

  // 6. POST /api/config (protetto)
  if (req.method === 'POST' && url.pathname === '/api/config') {
    (async () => {
      const parsed = await readJsonBody(req, { maxBytes: 64_000 });
      const current = getConfig();
      const updated = {
        waitAndRetryRpm: Boolean(parsed.waitAndRetryRpm ?? current.waitAndRetryRpm),
        maxWaitSeconds: clampConfigNumber(parsed.maxWaitSeconds, current.maxWaitSeconds ?? 15, 1, 60),
        jitterMs: clampConfigNumber(parsed.jitterMs, current.jitterMs ?? 250, 0, 2000),
        maxInPlaceWaits: clampConfigNumber(parsed.maxInPlaceWaits, current.maxInPlaceWaits ?? 3, 1, 10),
        fallbackBackoffSeconds: clampConfigNumber(parsed.fallbackBackoffSeconds, current.fallbackBackoffSeconds ?? 5, 1, 30),
        rotateOnlyOnDailyQuota: Boolean(parsed.rotateOnlyOnDailyQuota ?? current.rotateOnlyOnDailyQuota),
        preFlightTpmCheck: Boolean(parsed.preFlightTpmCheck ?? current.preFlightTpmCheck),
        strictSingleProvider: Boolean(parsed.strictSingleProvider ?? current.strictSingleProvider),
        updatedAt: new Date().toISOString(),
      };
      writeFileAtomicSync(CONFIG_PATH, JSON.stringify(updated, null, 2));
      console.log(`[Console] Regole aggiornate da ${authUser.email}:`, updated);
      sendJson(200, { success: true, config: updated });
    })().catch((err) => {
      const code = err?.statusCode || 500;
      sendJson(code, { error: err?.message || 'Errore durante il salvataggio', ...(err?.details ? { details: err.details } : {}) });
    });
    return;
  }

  // 7. GET /api/database (protetto, arricchito con REST Admin se connessa)
  if (req.method === 'GET' && url.pathname === '/api/database') {
    const range = url.searchParams.get('range') || '24h';
    const tzOffsetMin = parseInt(url.searchParams.get('tzOffset') || '0', 10) || 0;
    (async () => {
      const payload = queryDatabase({ range, tzOffsetMin });
      let adminStatus = getAdminStatus(authUser);
      if (adminStatus.connected) {
        const [cacheRes, outlookRes] = await Promise.allSettled([
          adminFetch(authUser, 'GET', '/api/cache/stats', null, 3000),
          adminFetch(authUser, 'GET', '/api/fallback/quota-forecast', null, 3000),
        ]);
        if (cacheRes.status === 'fulfilled' && cacheRes.value.ok) {
          payload.cacheStatus = { ...payload.cacheStatus, live: cacheRes.value.data };
        }
        if (outlookRes.status === 'fulfilled' && outlookRes.value.ok) {
          payload.quotaState = mergeQuotaOutlook(payload.quotaState, outlookRes.value.data);
        }
        adminStatus = getAdminStatus(authUser);
      }
      sendJson(200, { ...payload, adminStatus });
    })().catch((err) => sendJson(500, { error: 'Errore database', details: err.message }));
    return;
  }

  // 7b. REST Admin Bridge: Cache Stats / Toggle / Flush
  if (req.method === 'GET' && url.pathname === '/api/admin/cache/stats') {
    (async () => {
      const r = await adminFetch(authUser, 'GET', '/api/cache/stats');
      if (!r.ok) return sendJson(r.status, { error: r.error, adminSessionExpired: Boolean(r.adminSessionExpired) });
      sendJson(200, r.data);
    })().catch((err) => sendJson(500, { error: err.message }));
    return;
  }
  if (req.method === 'PUT' && url.pathname === '/api/admin/cache/config') {
    (async () => {
      const parsed = await readJsonBody(req, { maxBytes: 64_000 });
      if (typeof parsed.enabled !== 'boolean' && parsed.enabled !== null) {
        sendJson(400, { error: 'Campo `enabled` richiesto (boolean o null)' });
        return;
      }
      const r = await adminFetch(authUser, 'PUT', '/api/cache/config', { enabled: parsed.enabled });
      if (!r.ok) return sendJson(r.status, { error: r.error, adminSessionExpired: Boolean(r.adminSessionExpired) });
      sendJson(200, r.data);
    })().catch((err) => {
      const code = err?.statusCode || 400;
      sendJson(code, { error: err?.message || 'JSON non valido', ...(err?.details ? { details: err.details } : {}) });
    });
    return;
  }
  if (req.method === 'DELETE' && url.pathname === '/api/admin/cache') {
    (async () => {
      const r = await adminFetch(authUser, 'DELETE', '/api/cache');
      if (!r.ok) return sendJson(r.status, { error: r.error, adminSessionExpired: Boolean(r.adminSessionExpired) });
      sendJson(200, r.data);
    })().catch((err) => sendJson(500, { error: err.message }));
    return;
  }

  // 7c. REST Admin Bridge: Update allowed model fields (PATCH /api/models/:id)
  const adminModelMatch = url.pathname.match(/^\/api\/admin\/models\/(\d+)$/);
  if (req.method === 'PATCH' && adminModelMatch) {
    const modelId = Number(adminModelMatch[1]);
    (async () => {
      const parsed = await readJsonBody(req, { maxBytes: 64_000 });
      const { patch, error } = sanitizeModelPatchPayload(parsed);
      if (error) {
        sendJson(400, { error });
        return;
      }
      const r = await adminFetch(authUser, 'PATCH', `/api/models/${modelId}`, patch);
      if (!r.ok) return sendJson(r.status, { error: r.error, adminSessionExpired: Boolean(r.adminSessionExpired) });
      sendJson(200, r.data);
    })().catch((err) => {
      const code = err?.statusCode || 400;
      sendJson(code, { error: err?.message || 'JSON non valido', ...(err?.details ? { details: err.details } : {}) });
    });
    return;
  }

  // 7c-bis. REST Admin Bridge: Create model (POST /api/models)
  if (req.method === 'POST' && url.pathname === '/api/admin/models') {
    (async () => {
      const parsed = await readJsonBody(req, { maxBytes: 64_000 });
      const { payload, error } = sanitizeCreateModelPayload(parsed);
      if (error) {
        sendJson(400, { error });
        return;
      }
      const r = await adminFetch(authUser, 'POST', '/api/models', payload, 20_000);
      if (r.status === 409) {
        return sendJson(409, { error: 'Questo modello esiste già nel database per questo provider (controlla i modelli attivi o spenti).' });
      }
      if (!r.ok) return sendJson(r.status, { error: r.error, adminSessionExpired: Boolean(r.adminSessionExpired) });
      sendJson(201, r.data);
    })().catch((err) => {
      const code = err?.statusCode || 400;
      sendJson(code, { error: err?.message || 'JSON non valido', ...(err?.details ? { details: err.details } : {}) });
    });
    return;
  }

  // 7c-ter. REST Admin Bridge: Sync catalog (POST /api/premium/sync)
  if (req.method === 'POST' && url.pathname === '/api/admin/catalog/sync') {
    (async () => {
      const r = await adminFetch(authUser, 'POST', '/api/premium/sync', null, 30_000);
      if (!r.ok) return sendJson(r.status, { error: r.error, adminSessionExpired: Boolean(r.adminSessionExpired) });
      sendJson(200, r.data);
    })().catch((err) => sendJson(500, { error: err.message }));
    return;
  }

  // 7c-quater. Provider model discovery & cross-reference (read-only SQLite + optional live probe)
  if (req.method === 'POST' && url.pathname === '/api/admin/providers/discover-models') {
    (async () => {
      const input = await readJsonBody(req, { maxBytes: 64_000 });
      const providerKey = String(input?.providerKey || '').trim().toLowerCase();
      if (!providerKey) return sendJson(400, { error: 'Campo `providerKey` obbligatorio' });
      const requestedKeyId = (input?.keyId !== undefined && input?.keyId !== null && input?.keyId !== '')
        ? Number(input.keyId)
        : null;
      const runLive = Boolean(input?.runLive);

      const db = getDbInstance();
      if (!db) return sendJson(503, { error: 'Database SQLite non disponibile' });
      let inv;
      try { inv = computeLimitsInventory(db); } finally { if (typeof db.close === 'function') db.close(); }

      const prov = inv.providers.find((p) => p.providerKey === providerKey || p.platform === providerKey);
      if (!prov) return sendJson(404, { error: `Provider "${providerKey}" non trovato` });

      const discoverySupported = prov.isCustom || !NON_DISCOVERABLE_PLATFORMS.has(prov.rawPlatform);
      const warnings = [];
      let checkedLive = false;
      let liveModels = [];
      let liveError = null;
      let upstreamAuthError = false;
      let usedKeyId = null;

      if (runLive) {
        if (!discoverySupported) {
          liveError = `La discovery live non è supportata per il provider "${prov.rawPlatform}".`;
        } else if (prov.isCustom) {
          const activeKeys = (prov.keys || []).filter((k) => k.isActive);
          let chosen = null;
          if (requestedKeyId != null && Number.isInteger(requestedKeyId) && requestedKeyId > 0) {
            chosen = activeKeys.find((k) => k.id === requestedKeyId) || null;
            if (!chosen) {
              liveError = 'Chiave custom selezionata non attiva o non valida per questo provider.';
            }
          } else {
            chosen = activeKeys[0] || null;
            if (!chosen) {
              liveError = 'Nessuna chiave custom attiva disponibile per la discovery.';
            }
          }
          if (chosen) {
            usedKeyId = chosen.id;
            const r = await adminFetch(authUser, 'POST', '/api/keys/custom/discover-models', { keyId: chosen.id }, 35_000);
            if (r.adminSessionExpired) {
              return sendJson(401, { error: r.error, adminSessionExpired: true });
            }
            if (!r.ok) {
              liveError = r.error || 'Discovery custom fallita';
              upstreamAuthError = Boolean(r.upstreamAuthError);
            } else {
              const rawModels = Array.isArray(r.data?.models) ? r.data.models : [];
              liveModels = rawModels
                .filter((m) => m && typeof m.id === 'string' && m.id.trim())
                .map((m) => ({
                  id: m.id.trim(),
                  displayName: m.displayName ? String(m.displayName).trim() : null,
                  ownedBy: m.ownedBy ? String(m.ownedBy).trim() : null,
                  contextWindow: (typeof m.contextWindow === 'number' && Number.isFinite(m.contextWindow) && m.contextWindow > 0)
                    ? Math.round(m.contextWindow)
                    : null,
                  vision: Boolean(m.vision),
                  isFree: typeof m.isFree === 'boolean' ? m.isFree : null,
                  priceNote: m.priceNote ? String(m.priceNote).trim() : null,
                  kind: classifyDiscoveredModelKind(m.id, m),
                }));
              checkedLive = true;
            }
          }
        } else {
          // Built-in provider live discovery
          const keysRes = await adminFetch(authUser, 'GET', '/api/keys', null, 15_000);
          if (keysRes.adminSessionExpired) {
            return sendJson(401, { error: keysRes.error, adminSessionExpired: true });
          }
          if (!keysRes.ok) {
            liveError = keysRes.error || 'Impossibile leggere i metadati delle chiavi via REST Admin.';
          } else {
            const adminKeys = Array.isArray(keysRes.data)
              ? keysRes.data
              : (Array.isArray(keysRes.data?.keys) ? keysRes.data.keys : []);
            const activeLocalKeys = (prov.keys || []).filter((k) => k.isActive);
            let chosenLocal = null;
            if (requestedKeyId != null && Number.isInteger(requestedKeyId) && requestedKeyId > 0) {
              chosenLocal = activeLocalKeys.find((k) => k.id === requestedKeyId) || null;
              if (!chosenLocal) liveError = 'Chiave selezionata non attiva o non valida per questo provider.';
            } else {
              chosenLocal = activeLocalKeys[0] || null;
              if (!chosenLocal) liveError = 'Nessuna chiave attiva disponibile per questo provider.';
            }

            if (chosenLocal) {
              usedKeyId = chosenLocal.id;
              const adminMeta = adminKeys.find((k) => Number(k?.id) === chosenLocal.id)
                || adminKeys.find((k) => String(k?.platform || '').toLowerCase() === prov.rawPlatform && k?.enabled !== false && k?.status !== 'invalid');
              const apiUrl = String(adminMeta?.apiUrl || adminMeta?.baseUrl || chosenLocal.baseUrl || '').trim();
              const keyHex = resolveFreeLlmEncryptionKey();
              if (!keyHex) {
                liveError = 'ENCRYPTION_KEY non configurata o non valida (richiesti 64 caratteri hex) per decifrare la chiave built-in.';
              } else {
                const dbKey = getDbInstance();
                if (!dbKey) {
                  liveError = 'Database SQLite non disponibile per leggere la chiave.';
                } else {
                  let keyRow = null;
                  try {
                    const kc = getTableColumns(dbKey, 'api_keys');
                    const selProxy = kc.has('proxy_encrypted')
                      ? "CASE WHEN proxy_encrypted IS NOT NULL AND proxy_encrypted <> '' THEN 1 ELSE 0 END AS has_proxy"
                      : '0 AS has_proxy';
                    keyRow = dbKey.prepare(`SELECT id, platform, encrypted_key, iv, auth_tag, ${selProxy} FROM api_keys WHERE id = ?`).get(chosenLocal.id);
                  } catch {
                    keyRow = null;
                  } finally {
                    if (typeof dbKey.close === 'function') dbKey.close();
                  }

                  if (!keyRow) {
                    liveError = 'Riga chiave API non trovata nel database.';
                  } else {
                    if (keyRow.has_proxy) {
                      warnings.push('Questa chiave ha un proxy configurato in FreeLLMAPI: la richiesta live diretta dalla Console non lo utilizza.');
                    }
                    let decryptedKey = null;
                    try {
                      decryptedKey = decryptStoredApiKey(keyRow, keyHex);
                    } catch (err) {
                      liveError = err?.message || 'Decifratura chiave API fallita.';
                    }
                    if (decryptedKey !== null) {
                      const probe = await fetchBuiltinProviderModels({
                        rawPlatform: prov.rawPlatform,
                        apiUrl,
                        apiKey: decryptedKey,
                        timeoutMs: 20_000,
                      });
                      decryptedKey = null;
                      if (!probe.ok) {
                        liveError = probe.error || 'Discovery built-in fallita';
                        upstreamAuthError = Boolean(probe.upstreamAuthError);
                      } else {
                        liveModels = probe.models || [];
                        checkedLive = true;
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }

      const crossRef = buildDiscoveryCrossReference(prov.models, prov.disabledModels, liveModels, checkedLive);
      sendJson(200, {
        providerKey: prov.providerKey,
        rawPlatform: prov.rawPlatform,
        providerLabel: prov.providerLabel,
        isCustom: prov.isCustom,
        keyId: usedKeyId,
        keys: prov.keys || [],
        discoverySupported,
        checkedLive,
        liveCount: checkedLive ? liveModels.length : 0,
        liveError,
        upstreamAuthError,
        usedKeyId,
        warnings,
        counts: crossRef.counts,
        items: crossRef.items,
      });
    })().catch((err) => {
      const code = err?.statusCode || 500;
      sendJson(code, { error: err?.statusCode ? err.message : 'Errore durante discovery modelli' });
    });
    return;
  }

  // 7f. Limits Sync tab: read inventory + saved provider doc URLs
  if (req.method === 'GET' && url.pathname === '/api/limits') {
    const db = getDbInstance();
    if (!db) {
      sendJson(200, {
        connected: false,
        adminStatus: getAdminStatus(authUser),
        providers: [],
        modelsForDropdown: [],
        summary: {
          totalProviders: 0,
          activeKeyProviders: 0,
          disabledKeyProviders: 0,
          missingKeyProviders: 0,
          totalModels: 0,
          disabledModels: 0,
          missingLimitsModels: 0,
          overrideModels: 0,
          dropdownModelsCount: 0,
        },
      });
      return;
    }
    try {
      const inv = computeLimitsInventory(db);
      sendJson(200, { connected: true, adminStatus: getAdminStatus(authUser), ...inv });
    } catch (err) {
      sendJson(500, { error: 'Errore lettura inventario limiti', details: err.message });
    } finally {
      if (typeof db.close === 'function') db.close();
    }
    return;
  }

  // 7g. Save/delete manual priority documentation URLs & pasted text per provider (provider-sources.json, never writes SQLite)
  if (req.method === 'PUT' && url.pathname === '/api/limits/sources') {
    (async () => {
      const body = await readJsonBody(req, { maxBytes: 250_000 });
      const plat = String(body.platform || '').trim().toLowerCase();
      if (!plat || !/^[a-z0-9][a-z0-9_.:-]{0,119}$/.test(plat)) {
        sendJson(400, { error: 'Provider non valido' });
        return;
      }
      const sources = getProviderSources();
      const existing = sources[plat] && typeof sources[plat] === 'object' ? sources[plat] : {};
      const hasUrlsField = Object.prototype.hasOwnProperty.call(body, 'urls') || Object.prototype.hasOwnProperty.call(body, 'url');
      const hasManualTextField = Object.prototype.hasOwnProperty.call(body, 'manualText');

      let cleanUrls = normalizeSavedUrls(existing);
      if (hasUrlsField) {
        const rawUrls = Array.isArray(body.urls)
          ? body.urls
          : (typeof body.url === 'string' ? [body.url] : []);
        const seen = new Set();
        cleanUrls = [];
        for (const item of rawUrls) {
          const u = String(item || '').trim();
          if (!u || seen.has(u)) continue;
          seen.add(u);
          cleanUrls.push(u);
        }
        if (cleanUrls.length > MAX_PROVIDER_DOC_URLS) {
          sendJson(400, { error: `Massimo ${MAX_PROVIDER_DOC_URLS} URL per provider` });
          return;
        }
        for (const u of cleanUrls) {
          if (!isSafeExternalHttpUrl(u)) {
            sendJson(400, { error: `URL non valido (richiesto http/https pubblico): ${u}` });
            return;
          }
        }
      }

      let cleanText = typeof existing.manualText === 'string' ? existing.manualText : '';
      if (hasManualTextField) {
        if (body.manualText === null) {
          cleanText = '';
        } else if (typeof body.manualText !== 'string') {
          sendJson(400, { error: 'Campo `manualText` deve essere testo o null' });
          return;
        } else {
          cleanText = body.manualText.trim();
          if (cleanText.length > 100_000) {
            sendJson(400, { error: 'Testo troppo lungo (massimo 100.000 caratteri)' });
            return;
          }
        }
      }

      if (cleanUrls.length === 0 && !cleanText) {
        delete sources[plat];
      } else {
        const nextEntry = { updatedAt: new Date().toISOString() };
        if (cleanUrls.length > 0) {
          nextEntry.urls = cleanUrls;
          nextEntry.url = cleanUrls[0];
        }
        if (cleanText) {
          nextEntry.manualText = cleanText;
        }
        sources[plat] = nextEntry;
      }
      saveProviderSources(sources);
      sendJson(200, {
        success: true,
        platform: plat,
        urls: cleanUrls,
        url: cleanUrls[0] || '',
        manualText: cleanText,
      });
    })().catch((err) => {
      const code = err?.statusCode || 400;
      sendJson(code, { error: err?.message || 'JSON non valido', ...(err?.details ? { details: err.details } : {}) });
    });
    return;
  }

  // 7h. List Decision models via REST Admin for dropdown
  if (req.method === 'GET' && url.pathname === '/api/admin/decisions/models') {
    (async () => {
      const r = await adminFetch(authUser, 'GET', '/api/decisions/models', null, 10_000);
      if (!r.ok) return sendJson(r.status, { error: r.error, adminSessionExpired: Boolean(r.adminSessionExpired) });
      sendJson(200, { models: Array.isArray(r.data) ? r.data : [] });
    })().catch((err) => sendJson(500, { error: err.message }));
    return;
  }

  // 7i. Propose limit/capability updates for one provider (Propose -> Review -> Apply; never writes DB)
  if (req.method === 'POST' && url.pathname === '/api/admin/limits/propose') {
    (async () => {
      const input = await readJsonBody(req, { maxBytes: 250_000 });
      const platform = String(input.platform || '').trim().toLowerCase();
      if (!platform) return sendJson(400, { error: 'Provider mancante' });

      const db = getDbInstance();
      if (!db) return sendJson(503, { error: 'Database SQLite non disponibile' });
      let inv;
      try { inv = computeLimitsInventory(db); } finally { if (typeof db.close === 'function') db.close(); }
      const prov = inv.providers.find((p) => p.providerKey === platform || p.platform === platform);
      if (!prov) return sendJson(404, { error: `Nessun modello attivo trovato per "${platform}"` });
      if (prov.models.length === 0) return sendJson(400, { error: 'Nessun modello attivo su cui estrarre limiti per questo provider.' });

      const modelFilter = input.model ? String(input.model).trim() : 'auto';
      const useDecision = Boolean(input.useDecision);
      const decisionModel = input.decisionModel ? String(input.decisionModel).trim() : 'auto';
      const pastedText = typeof input.pastedText === 'string'
        ? input.pastedText.trim().slice(0, 100_000)
        : (typeof prov.savedManualText === 'string' ? prov.savedManualText.trim().slice(0, 100_000) : '');
      let targetUrls = [];
      if (Array.isArray(input.customUrls)) {
        const seen = new Set();
        for (const u of input.customUrls) {
          const clean = String(u || '').trim();
          if (!clean || seen.has(clean)) continue;
          seen.add(clean);
          targetUrls.push(clean);
          if (targetUrls.length >= MAX_PROVIDER_DOC_URLS) break;
        }
      } else if (typeof input.customUrl === 'string' && input.customUrl.trim()) {
        targetUrls = [input.customUrl.trim()];
      } else {
        targetUrls = Array.isArray(prov.savedUrls) ? prov.savedUrls : [];
      }

      const warnings = [];
      let sourceUsed = null;
      let sourceUrl = null;
      let sourceUrls = [];
      let sourceText = '';
      let structuredSpecs = new Map();

      // Always fetch deterministic public structured API specs when available (zero LLM hallucinations for context/tools/vision)
      if (prov.supportsPublicApi && !pastedText) {
        const pub = await fetchPublicStructuredSpecs(prov.rawPlatform || platform, prov.models);
        if (pub.ok) {
          structuredSpecs = pub.specs;
        } else if (pub.error) {
          warnings.push(pub.error);
        }
      }

      // Resolve text source priority: 1) pastedText, 2) custom/saved URLs, 3) web_search MCP
      let unifiedKey = null;
      const needLlm = Boolean(pastedText || targetUrls.length > 0 || input.useWebSearch !== false);
      const adminConnected = getAdminStatus(authUser).connected;
      if (!adminConnected) {
        warnings.push('REST Admin non connessa: estrazione LLM e verifica Decision disabilitate.');
      } else if (needLlm) {
        const kr = await getUnifiedKeyViaAdmin(authUser);
        if (kr.ok) unifiedKey = kr.apiKey;
        else warnings.push(`Estrazione LLM non disponibile: ${kr.error}`);
      }

      if (pastedText) {
        sourceUsed = 'manual_paste';
        sourceUrl = null;
        sourceUrls = [];
        sourceText = pastedText;
      } else if (targetUrls.length > 0) {
        const results = await Promise.all(targetUrls.map((u) => smartFetchDocText(u)));
        const okList = [];
        for (const r of results) {
          if (r.ok) okList.push(r);
          else warnings.push(`${r.sourceUrl}: ${r.error || 'Impossibile leggere URL'}`);
        }
        if (okList.length === 1) {
          sourceUsed = okList[0].method;
          sourceUrl = okList[0].sourceUrl;
          sourceUrls = [okList[0].sourceUrl];
          sourceText = okList[0].text;
        } else if (okList.length > 1) {
          const perDocBudget = Math.floor(36_000 / okList.length);
          sourceUsed = 'multi_url';
          sourceUrl = okList[0].sourceUrl;
          sourceUrls = okList.map((r) => r.sourceUrl);
          sourceText = okList
            .map((r, i) => `=== SOURCE ${i + 1}: ${r.sourceUrl} ===\n${r.text.slice(0, perDocBudget)}`)
            .join('\n\n');
        }
      } else if (unifiedKey && input.useWebSearch !== false) {
        const searchQuery = prov.isCustom
          ? `${prov.providerLabel}${prov.endpointHost ? ' ' + prov.endpointHost : ''} api free tier rate limits rpm rpd tpm tpd docs`
          : `${prov.providerLabel || prov.platform} api free tier rate limits rpm rpd tpm tpd docs`;
        const searchRes = await callFreeLlmWebSearch(unifiedKey, searchQuery);
        if (searchRes.ok && searchRes.results.length > 0) {
          const topUrl = searchRes.results[0]?.url;
          if (topUrl) {
            const fetched = await smartFetchDocText(topUrl);
            if (fetched.ok) {
              sourceUsed = `${fetched.method}+search`;
              sourceUrl = fetched.sourceUrl;
              sourceUrls = [fetched.sourceUrl];
              sourceText = fetched.text;
            }
          }
          if (!sourceText) {
            sourceUsed = 'web_search_snippets';
            sourceUrl = searchRes.results[0]?.url || null;
            sourceUrls = sourceUrl ? [sourceUrl] : [];
            sourceText = searchRes.results.map((r) => `[Source: ${r.url}]\n${r.title}\n${r.content || ''}`).join('\n\n');
          }
        } else {
          warnings.push(searchRes.error || 'Nessun risultato dal web search');
        }
      }

      // Run LLM extraction if we have text + unified key
      const llmByModel = new Map();
      let llmModelUsed = null;
      if (sourceText && unifiedKey) {
        const llmProviderName = prov.isCustom && prov.endpointHost
          ? `${prov.providerLabel} (${prov.endpointHost})`
          : (prov.providerLabel || prov.platform);
        const ext = await runLimitsExtractionLlm(unifiedKey, modelFilter, llmProviderName, prov.models, sourceText, sourceUrl);
        if (ext.ok) {
          llmModelUsed = ext.modelUsed;
          for (const p of ext.proposals) {
            if (p?.modelId) llmByModel.set(String(p.modelId), p);
          }
        } else {
          warnings.push(`Estrazione LLM fallita: ${ext.error}`);
        }
      }

      // Merge current model rows + deterministic public API + LLM extraction into reviewable proposals
      const proposals = [];
      const toVerify = [];
      for (const m of prov.models) {
        const pub = structuredSpecs.get(m.modelId) || null;
        const llm = llmByModel.get(m.modelId) || null;
        if (!pub && !llm) continue;

        const toIntOrNull = (v) => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null);
        const toBoolOrNull = (v) => (typeof v === 'boolean' ? v : null);

        const proposed = {
          rpmLimit: toIntOrNull(llm?.rpmLimit),
          rpdLimit: toIntOrNull(llm?.rpdLimit),
          tpmLimit: toIntOrNull(llm?.tpmLimit),
          tpdLimit: toIntOrNull(llm?.tpdLimit),
          contextWindow: pub?.contextWindow ?? toIntOrNull(llm?.contextWindow),
          supportsTools: pub?.supportsTools !== undefined ? pub.supportsTools : toBoolOrNull(llm?.supportsTools),
          supportsVision: pub?.supportsVision !== undefined ? pub.supportsVision : toBoolOrNull(llm?.supportsVision),
        };
        const proposedDiff = {};
        for (const f of EDITABLE_LIMIT_FIELDS) {
          if (proposed[f] !== null && proposed[f] !== m[f]) {
            proposedDiff[f] = proposed[f];
          }
        }
        const item = {
          modelDbId: m.modelDbId,
          platform: m.platform,
          modelId: m.modelId,
          displayName: m.displayName,
          current: {
            rpmLimit: m.rpmLimit, rpdLimit: m.rpdLimit, tpmLimit: m.tpmLimit, tpdLimit: m.tpdLimit,
            contextWindow: m.contextWindow, supportsTools: m.supportsTools, supportsVision: m.supportsVision,
          },
          proposed,
          hasDiff: Object.keys(proposedDiff).length > 0,
          changedFields: Object.keys(proposedDiff),
          tierFound: llm?.tierFound || (pub ? 'public_api' : 'not_listed'),
          scope: llm?.scope || 'unknown',
          sourceUrl: llm?.sourceUrl || pub?.sourceUrl || sourceUrl || null,
          quote: llm?.quote || (pub ? `Official public API (${pub.sourceUrl})` : null),
          warning: llm?.warning || null,
          structuredApplied: Boolean(pub),
          decisionCheck: null,
        };
        proposals.push(item);
        if (useDecision && item.hasDiff && llm && sourceText && getAdminStatus(authUser).connected) {
          toVerify.push({ item, modelRow: m });
        }
      }

      if (toVerify.length > 0) {
        const CONCURRENCY = 3;
        let nextIdx = 0;
        let decisionSessionExpired = false;
        const worker = async () => {
          while (nextIdx < toVerify.length && !decisionSessionExpired) {
            const { item, modelRow } = toVerify[nextIdx++];
            const dc = await runDecisionVerification(authUser, decisionModel, sourceText, modelRow, item);
            if (dc?.error) {
              warnings.push(`Verifica Decision fallita (${item.modelId}): ${dc.error}`);
              if (dc.adminSessionExpired) decisionSessionExpired = true;
              item.decisionCheck = null;
            } else {
              item.decisionCheck = dc;
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, toVerify.length) }, () => worker()));
      }

      if (proposals.length === 0 && warnings.length === 0) {
        warnings.push('Nessuna proposta estratta per i modelli attivi di questo provider.');
      }

      const publicApiUrl = structuredSpecs.size > 0
        ? `https://${(prov.rawPlatform || platform) === 'openrouter' ? 'openrouter.ai' : 'api.sambanova.ai'}/api/v1/models`
        : null;
      sendJson(200, {
        platform,
        sourceUsed: sourceUsed || (structuredSpecs.size > 0 ? 'public_api' : 'none'),
        sourceUrl: sourceUrl || publicApiUrl,
        sourceUrls: sourceUrls.length > 0 ? sourceUrls : (publicApiUrl ? [publicApiUrl] : []),
        modelUsed: llmModelUsed,
        decisionUsed: useDecision,
        warnings,
        proposals,
      });
    })().catch((err) => {
      const code = err?.statusCode || 500;
      sendJson(code, { error: err?.statusCode ? err.message : 'Errore durante analisi limiti', details: err?.details || err?.message });
    });
    return;
  }

  // 7d. REST Admin Bridge: Single model test (POST /api/models/:id/test)
  const adminModelTestMatch = url.pathname.match(/^\/api\/admin\/models\/(\d+)\/test$/);
  if (req.method === 'POST' && adminModelTestMatch) {
    const modelId = Number(adminModelTestMatch[1]);
    (async () => {
      const r = await adminFetch(authUser, 'POST', `/api/models/${modelId}/test`, null, 60_000);
      if (!r.ok) return sendJson(r.status, { error: r.error, adminSessionExpired: Boolean(r.adminSessionExpired) });
      sendJson(200, r.data);
    })().catch((err) => sendJson(500, { error: err.message }));
    return;
  }

  // 7e. REST Admin Bridge: Force key quota poll (POST /api/health/quota/:keyId)
  const adminQuotaPollMatch = url.pathname.match(/^\/api\/admin\/quota\/(\d+)\/poll$/);
  if (req.method === 'POST' && adminQuotaPollMatch) {
    const keyId = Number(adminQuotaPollMatch[1]);
    (async () => {
      const r = await adminFetch(authUser, 'POST', `/api/health/quota/${keyId}`, null, 20_000);
      if (!r.ok) return sendJson(r.status, { error: r.error, adminSessionExpired: Boolean(r.adminSessionExpired) });
      sendJson(200, r.data);
    })().catch((err) => sendJson(500, { error: err.message }));
    return;
  }

  // 8. GET /api/benchmarks (protetto)
  if (req.method === 'GET' && url.pathname === '/api/benchmarks') {
    (async () => {
      const dbData = queryDatabase({ range: '30d' });
      const dbModels = dbData.tokenUsage?.models || [];
      const { snapshot, stale, error } = await ensureBenchmarksSnapshot(false);
      const payload = matchModelsWithBenchmarks(dbModels, snapshot);
      sendJson(200, { ...payload, stale, error, connected: dbData.connected, adminStatus: getAdminStatus(authUser) });
    })().catch((err) => sendJson(500, { error: 'Errore benchmarks', details: err.message }));
    return;
  }

  // 9. POST /api/benchmarks/refresh (protetto)
  if (req.method === 'POST' && url.pathname === '/api/benchmarks/refresh') {
    (async () => {
      const dbData = queryDatabase({ range: '30d' });
      const dbModels = dbData.tokenUsage?.models || [];
      const { snapshot, stale, error } = await ensureBenchmarksSnapshot(true);
      const payload = matchModelsWithBenchmarks(dbModels, snapshot);
      sendJson(error && !snapshot ? 502 : 200, { ...payload, stale, error, connected: dbData.connected, adminStatus: getAdminStatus(authUser) });
    })().catch((err) => sendJson(500, { error: 'Errore aggiornamento benchmarks', details: err.message }));
    return;
  }

  // 404 Fallback
  sendJson(404, { error: 'Endpoint non trovato' });
});

const isMainModule = (() => {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === __filename;
  }
})();
if (isMainModule) {
  ensureConfig();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[FLLMAPI Console] Server avviato con successo su http://0.0.0.0:${PORT}`);
    console.log(`[FLLMAPI Console] Protezione attiva: autenticazione sincronizzata con account FreeLLMAPI`);
  });
}

export {
  computeTokenUsage,
  computeAnalytics,
  effectiveMonthlyBudget,
  effectiveDailyBudget,
  pacificMidnight,
  inferPoolForPlatform,
  resolveResetSchedule,
  normalizeBenchmarkKeys,
  inferModelMaker,
  buildBenchmarksSnapshot,
  matchModelsWithBenchmarks,
  normalizeMonthlyBudgetPatchValue,
  sanitizeModelPatchPayload,
  sanitizeCreateModelPayload,
  resolveFreeLlmEncryptionKey,
  decryptStoredApiKey,
  classifyDiscoveredModelKind,
  parseDiscoveredModelsPayload,
  buildDiscoveryCrossReference,
  isSafeExternalHttpUrl,
  looksLikeHtmlDocument,
  smartFetchDocText,
};
