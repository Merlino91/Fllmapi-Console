import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = parseInt(process.env.PORT || '3002', 10);
const CONFIG_PATH = process.env.FALLBACK_CONFIG_PATH || path.join(__dirname, 'fallback-config.json');
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'freellmapi.db');

// Session secret derived from env or generated securely
const SESSION_SECRET = process.env.SESSION_SECRET || process.env.ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
const MASTER_PASSWORD = process.env.CONSOLE_PASSWORD || null;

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

// Ensure default fallback-config.json and patch/fallback-loop.js exist in config dir
function ensureConfig() {
  const dir = path.dirname(CONFIG_PATH);
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  } catch {}

  try {
    if (!fs.existsSync(CONFIG_PATH)) {
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2), 'utf-8');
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
    return new Database(activePath, { readOnly: true, readonly: true });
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

function createSessionToken(email) {
  const payload = Buffer.from(JSON.stringify({
    email,
    exp: Date.now() + 7 * 24 * 3600 * 1000 // 7 days valid
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  if (sig !== expectedSig) return null;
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
  const cookieHeader = req.headers['cookie'];
  if (cookieHeader) {
    const match = cookieHeader.match(/fllm_console_session=([^;]+)/);
    if (match) return verifySessionToken(decodeURIComponent(match[1]));
  }
  return null;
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
  'kenari', 'kiosapi', 'tanod', 'longcat', 'volcengine',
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

function parseBudget(s) {
  const { tokens, perDay } = parseBudgetParts(s);
  return perDay ? tokens * 30 : tokens;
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

function parseOverriddenFields(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    return Object.keys(parsed).filter((k) => k !== 'catalogDefaults');
  } catch {
    return [];
  }
}

const MONTHLY_POOL_PLATFORMS = new Set([
  'mistral', 'iteracompute', 'freemodel', 'inferbase', 'jamai', 'meldport',
  'zhipu', 'router9', 'experiential', 'aclide', 'speka', 'nabh', 'sail',
  'cartesia', 'typecast', 'speechify', 'roboflow', 'gizmo', 'moondream', 'apify',
]);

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
  logfare: () => 'logfare::fair-use',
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

  const selDisplay = modelCols.has('display_name') ? 'm.display_name' : 'm.model_id AS display_name';
  const selBudget = modelCols.has('monthly_token_budget') ? 'm.monthly_token_budget' : "'' AS monthly_token_budget";
  const selIntel = modelCols.has('intelligence_rank') ? 'm.intelligence_rank' : '999 AS intelligence_rank';
  const selRpm = modelCols.has('rpm_limit') ? 'm.rpm_limit' : 'NULL AS rpm_limit';
  const selRpd = modelCols.has('rpd_limit') ? 'm.rpd_limit' : 'NULL AS rpd_limit';
  const selTpm = modelCols.has('tpm_limit') ? 'm.tpm_limit' : 'NULL AS tpm_limit';
  const selTpd = modelCols.has('tpd_limit') ? 'm.tpd_limit' : 'NULL AS tpd_limit';
  const selScope = modelCols.has('endpoint_scope') ? "COALESCE(m.endpoint_scope, '') AS endpoint_scope" : "'' AS endpoint_scope";
  const selOverrides = modelCols.has('overrides_json') ? "COALESCE(m.overrides_json, '{}') AS overrides_json" : "'{}' AS overrides_json";
  const whereEnabled = modelCols.has('enabled') ? 'm.enabled = 1' : '1 = 1';
  const orderIntel = modelCols.has('intelligence_rank') ? 'm.intelligence_rank ASC, ' : '';

  let rawModels = [];
  try {
    if (hasActiveProfile) {
      rawModels = db.prepare(`
        SELECT m.id AS model_db_id, m.platform, m.model_id, ${selDisplay}, ${selBudget},
               pm.priority, pm.enabled, ${selIntel}, ${selRpm}, ${selRpd}, ${selTpm}, ${selTpd}, ${selScope}, ${selOverrides}
        FROM profile_models pm
        JOIN models m ON m.id = pm.model_db_id
        WHERE pm.profile_id = ? AND ${whereEnabled}
        ORDER BY ${orderIntel}pm.priority ASC
      `).all(activeProfileId);
    } else {
      rawModels = db.prepare(`
        SELECT m.id AS model_db_id, m.platform, m.model_id, ${selDisplay}, ${selBudget},
               fc.priority, fc.enabled, ${selIntel}, ${selRpm}, ${selRpd}, ${selTpm}, ${selTpd}, ${selScope}, ${selOverrides}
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

  const keyCols = getTableColumns(db, 'api_keys');
  const keyCountMap = new Map();
  try {
    const statusFilter = keyCols.has('status') ? "AND status IN ('healthy', 'unknown')" : '';
    for (const k of db.prepare(`SELECT platform, COUNT(*) AS count FROM api_keys WHERE enabled = 1 ${statusFilter} GROUP BY platform`).all()) {
      keyCountMap.set(k.platform, Number(k.count ?? 0));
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
    if (m.platform === 'custom' && m.endpoint_scope) {
      return enabledCustomScopes.has(m.endpoint_scope);
    }
    return platformSet.has(m.platform);
  });

  const prelim = activeModels.map((m) => {
    const keys = m.platform === 'custom' && m.endpoint_scope
      ? Math.max(1, customScopeKeyCount.get(m.endpoint_scope) ?? 1)
      : Math.max(1, keyCountMap.get(m.platform) ?? 1);
    return {
      m,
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
    const modelSelectExpr = hasModelCol ? 'model_id' : "'' AS model_id";
    const groupByExpr = hasModelCol ? 'GROUP BY platform, model_id' : 'GROUP BY platform';
    const windowCaseSql = `CASE WHEN platform = 'google' THEN ? WHEN platform IN (${utcPlaceholders}) THEN ? WHEN platform = 'onomeo' THEN ? ELSE ? END`;

    const rluRows = db.prepare(`
      SELECT platform, ${modelSelectExpr},
             SUM(CASE WHEN kind = 'request' AND created_at_ms > (${windowCaseSql}) THEN 1 ELSE 0 END) AS rpd_used,
             SUM(CASE WHEN kind = 'tokens' AND created_at_ms > (${windowCaseSql}) THEN ${tokensColExpr} ELSE 0 END) AS tpd_used,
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
      oneMinuteAgo, oneMinuteAgo,
      fiveHoursAgo, dayAgo,
    );

    for (const r of rluRows) {
      const rpd = Number(r.rpd_used ?? 0);
      const tpd = Number(r.tpd_used ?? 0);
      const rpm = Number(r.rpm_used ?? 0);
      const tpm = Number(r.tpm_used ?? 0);
      if (rpd > 0) {
        rpdUsedByPlatform.set(r.platform, (rpdUsedByPlatform.get(r.platform) ?? 0) + rpd);
        if (r.model_id) rpdUsedByModel.set(`${r.platform}:${r.model_id}`, rpd);
      }
      if (tpd > 0) {
        tpdUsedByPlatform.set(r.platform, (tpdUsedByPlatform.get(r.platform) ?? 0) + tpd);
        if (r.model_id) tpdUsedByModel.set(`${r.platform}:${r.model_id}`, tpd);
      }
      if (rpm > 0) {
        rpmUsedByPlatform.set(r.platform, (rpmUsedByPlatform.get(r.platform) ?? 0) + rpm);
        if (r.model_id) rpmUsedByModel.set(`${r.platform}:${r.model_id}`, rpm);
      }
      if (tpm > 0) {
        tpmUsedByPlatform.set(r.platform, (tpmUsedByPlatform.get(r.platform) ?? 0) + tpm);
        if (r.model_id) tpmUsedByModel.set(`${r.platform}:${r.model_id}`, tpm);
      }
      if (r.oldest_req_24h != null) {
        const prev24 = oldest24hByPlatform.get(r.platform);
        if (prev24 === undefined || r.oldest_req_24h < prev24) oldest24hByPlatform.set(r.platform, r.oldest_req_24h);
      }
      if (r.oldest_req_5h != null) {
        const prev5 = oldest5hByPlatform.get(r.platform);
        if (prev5 === undefined || r.oldest_req_5h < prev5) oldest5hByPlatform.set(r.platform, r.oldest_req_5h);
      }
    }
  } catch {}

  const weeklyReqByPlatform = new Map();
  const weeklyTokByPlatform = new Map();
  const weeklyReqByModel = new Map();
  const weeklyTokByModel = new Map();
  try {
    const reqCols = getTableColumns(db, 'requests');
    if (reqCols.has('platform') && reqCols.has('model_id') && reqCols.has('created_at')) {
      const inExpr = reqCols.has('input_tokens') ? 'COALESCE(input_tokens, 0)' : '0';
      const outExpr = reqCols.has('output_tokens') ? 'COALESCE(output_tokens, 0)' : '0';
      for (const w of db.prepare(`
        SELECT platform, model_id,
               COUNT(*) AS reqs,
               SUM(${inExpr} + ${outExpr}) AS toks
        FROM requests
        WHERE datetime(created_at) >= datetime('now', '-7 days')
        GROUP BY platform, model_id
      `).all()) {
        const reqs = Number(w.reqs ?? 0);
        const toks = Number(w.toks ?? 0);
        weeklyReqByPlatform.set(w.platform, (weeklyReqByPlatform.get(w.platform) ?? 0) + reqs);
        weeklyTokByPlatform.set(w.platform, (weeklyTokByPlatform.get(w.platform) ?? 0) + toks);
        if (w.model_id) {
          weeklyReqByModel.set(`${w.platform}:${w.model_id}`, reqs);
          weeklyTokByModel.set(`${w.platform}:${w.model_id}`, toks);
        }
      }
    }
  } catch {}

  const monthlyResetIso = nextMonthUtcIso(now);

  const modelBudgets = prelim.map(({ m, budget }) => {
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
    const keys = m.platform === 'custom' && m.endpoint_scope
      ? Math.max(1, customScopeKeyCount.get(m.endpoint_scope) ?? 1)
      : Math.max(1, keyCountMap.get(m.platform) ?? 1);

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
    const rpdUsed = rpdUsedByModel.get(`${m.platform}:${m.model_id}`) ?? 0;
    const tpdUsed = tpdUsedByModel.get(`${m.platform}:${m.model_id}`) ?? 0;
    const rpmUsed = rpmUsedByModel.get(`${m.platform}:${m.model_id}`) ?? 0;
    const tpmUsed = tpmUsedByModel.get(`${m.platform}:${m.model_id}`) ?? 0;
    const weeklyReqUsed = weeklyReqByModel.get(`${m.platform}:${m.model_id}`) ?? 0;
    const weeklyTokUsed = weeklyTokByModel.get(`${m.platform}:${m.model_id}`) ?? 0;
    const monthlyUsed = usageByModel.get(`${m.platform}:${m.model_id}`) ?? 0;
    const monthlyBudgetKind = resolveMonthlyBudgetKind(m, resolvedBudget, resetCadence);
    const overrideFields = parseOverriddenFields(m.overrides_json);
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

    return {
      modelDbId: m.model_db_id,
      displayName: m.display_name || m.model_id,
      platform: m.platform,
      modelId: m.model_id,
      intelligenceRank: m.intelligence_rank,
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
    const existing = providerMap.get(p.platform);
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
      providerMap.set(p.platform, {
        platform: p.platform,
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
        rpdUsed: rpdUsedByPlatform.get(p.platform) ?? 0,
        rpdLimit: null,
        rpdRemaining: null,
        rpmUsed: rpmUsedByPlatform.get(p.platform) ?? 0,
        tpmUsed: tpmUsedByPlatform.get(p.platform) ?? 0,
        weeklyReqUsed: weeklyReqByPlatform.get(p.platform) ?? 0,
        weeklyTokUsed: weeklyTokByPlatform.get(p.platform) ?? 0,
        weeklyTokenBudget: 0,
        weeklyReqBudget: null,
        monthlyReqBudget: null,
        monthlyReqRemaining: null,
        tpdUsed: tpdUsedByPlatform.get(p.platform) ?? 0,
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
        activeCooldowns: activeCooldownsByPlatform.get(p.platform) ?? 0,
        totalKeys: totalKeysByPlatform.get(p.platform) ?? 0,
        healthyKeys: healthyKeysByPlatform.get(p.platform) ?? 0,
        rateLimitedKeys: rateLimitedKeysByPlatform.get(p.platform) ?? 0,
      });
    }
  }

  for (let i = 0; i < modelBudgets.length; i++) {
    const mb = modelBudgets[i];
    const summary = providerMap.get(mb.platform);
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
  const totalDailyTokenBudget = pools.reduce((s, p) => s + p.dailyTokenBudget, 0);
  const totalDailyTokenRemaining = pools.reduce((s, p) => s + p.dailyTokenRemaining, 0);
  const totalDailyTokenUsedCapped = pools.reduce((s, p) => s + p.dailyTokenCappedUsed, 0);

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

  const ttfbExpr = reqCols.has('ttfb_ms') ? 'CAST(ROUND(AVG(CASE WHEN ttfb_ms > 0 THEN ttfb_ms END)) AS INTEGER)' : 'NULL';
  const whereWindow = `datetime(created_at) >= datetime('now', '${sinceModifier}')`;

  try {
    const sumRow = db.prepare(`
      SELECT
        COUNT(*) AS totalRequests,
        COALESCE(SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END), 0) AS successCount,
        COALESCE(SUM(CASE WHEN status != 'success' THEN 1 ELSE 0 END), 0) AS failureCount,
        COALESCE(SUM(input_tokens), 0) AS inputTokens,
        COALESCE(SUM(output_tokens), 0) AS outputTokens,
        CAST(ROUND(COALESCE(AVG(NULLIF(latency_ms, 0)), 0)) AS INTEGER) AS avgLatencyMs,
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
        COALESCE(SUM(CASE WHEN status != 'success' THEN 1 ELSE 0 END), 0) AS failureCount,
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

    const byPlatform = db.prepare(`
      SELECT
        platform,
        COUNT(*) AS requests,
        COALESCE(SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END), 0) AS successCount,
        COALESCE(SUM(CASE WHEN status != 'success' THEN 1 ELSE 0 END), 0) AS failureCount,
        CAST(ROUND(COALESCE(AVG(NULLIF(latency_ms, 0)), 0)) AS INTEGER) AS avgLatencyMs,
        ${ttfbExpr} AS avgTtfbMs,
        COALESCE(SUM(input_tokens), 0) AS inputTokens,
        COALESCE(SUM(output_tokens), 0) AS outputTokens
      FROM requests
      WHERE ${whereWindow}
      GROUP BY platform
      ORDER BY requests DESC
      LIMIT 12
    `).all().map((r) => {
      const reqs = Number(r.requests ?? 0);
      const ok = Number(r.successCount ?? 0);
      return {
        platform: r.platform,
        requests: reqs,
        successCount: ok,
        failureCount: Number(r.failureCount ?? 0),
        successRate: reqs > 0 ? Math.round((ok / reqs) * 100) : 0,
        avgLatencyMs: Number(r.avgLatencyMs ?? 0),
        avgTtfbMs: r.avgTtfbMs != null ? Number(r.avgTtfbMs) : null,
        inputTokens: Number(r.inputTokens ?? 0),
        outputTokens: Number(r.outputTokens ?? 0),
      };
    });

    return {
      range: safeRange,
      summary: {
        totalRequests: totalReq,
        successCount: okCount,
        failureCount: Number(sumRow.failureCount ?? 0),
        successRate: totalReq > 0 ? Math.round((okCount / totalReq) * 100) : 0,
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
    };
  }
}

// Zero-dependency native HTTP server
const server = http.createServer((req, res) => {
  // CORS Headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  // Helper per rispondere JSON
  const sendJson = (status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  };

  // 1. Static Web Dashboard
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    const htmlPath = path.join(__dirname, 'public', 'index.html');
    if (fs.existsSync(htmlPath)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      fs.createReadStream(htmlPath).pipe(res);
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
      sendJson(200, { authenticated: true, email: user.email });
    } else {
      sendJson(200, { authenticated: false });
    }
    return;
  }

  // 4. Login (POST /api/auth/login)
  if (req.method === 'POST' && url.pathname === '/api/auth/login') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const { email, password } = JSON.parse(body || '{}');

        // Opzione A: Master Password via env
        if (MASTER_PASSWORD && password === MASTER_PASSWORD) {
          const token = createSessionToken(email || 'admin');
          console.log('[Console Auth] Accesso riuscito via CONSOLE_PASSWORD');
          sendJson(200, { success: true, token, email: email || 'admin' });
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
          if (email && email.trim()) {
            const q = db.prepare('SELECT id, email, password_hash FROM users WHERE email = ?');
            userRow = typeof q.get === 'function' ? q.get(email.trim().toLowerCase()) : null;
          } else {
            // Se l'utente inserisce solo la password, controlla il primo account unico
            const q = db.prepare('SELECT id, email, password_hash FROM users LIMIT 1');
            userRow = typeof q.get === 'function' ? q.get() : null;
          }
        } catch (e) {
          console.warn('[Console Auth] Query users table failed:', e.message);
        }

        if (typeof db.close === 'function') db.close();

        if (userRow && verifyPassword(password, userRow.password_hash)) {
          const token = createSessionToken(userRow.email);
          console.log(`[Console Auth] Login riuscito per ${userRow.email} usando credenziali FreeLLMAPI`);
          sendJson(200, { success: true, token, email: userRow.email });
          return;
        }

        console.warn(`[Console Auth] Tentativo di login fallito per email: ${email || 'unknown'}`);
        sendJson(401, { error: 'Email o password non validi' });
      } catch (err) {
        sendJson(500, { error: 'Errore interno', details: err.message });
      }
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
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body || '{}');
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
        fs.writeFileSync(CONFIG_PATH, JSON.stringify(updated, null, 2), 'utf-8');
        console.log(`[Console] Regole aggiornate da ${authUser.email}:`, updated);
        sendJson(200, { success: true, config: updated });
      } catch (err) {
        sendJson(500, { error: 'Errore durante il salvataggio', details: err.message });
      }
    });
    return;
  }

  // 7. GET /api/database (protetto)
  if (req.method === 'GET' && url.pathname === '/api/database') {
    const range = url.searchParams.get('range') || '24h';
    const tzOffsetMin = parseInt(url.searchParams.get('tzOffset') || '0', 10) || 0;
    sendJson(200, queryDatabase({ range, tzOffsetMin }));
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
  parseBudget,
  effectiveMonthlyBudget,
  effectiveDailyBudget,
  pacificMidnight,
  inferPoolForPlatform,
  resolveResetSchedule,
};
