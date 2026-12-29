import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { execFileSync, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_PATH = path.join(ROOT_DIR, 'server.js');
const HTML_PATH = path.join(ROOT_DIR, 'public', 'index.html');

// 1. Syntax check server.js
execFileSync(process.execPath, ['--check', SERVER_PATH], { stdio: 'inherit' });
console.log('[OK] node --check server.js');

// 2. Extract and syntax-check inline <script>s from public/index.html + UI/A11y invariants
const html = fs.readFileSync(HTML_PATH, 'utf8');
const scriptMatches = [...html.matchAll(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/gi)];
assert.equal(scriptMatches.length, 3, 'Expected early FOUC script + Tailwind CDN + main inline script');
new vm.Script(scriptMatches[0][1], { filename: 'public/index.html:head-theme' });
new vm.Script(scriptMatches[2][1], { filename: 'public/index.html:main' });
assert.ok(!/<html[^>]*\bclass="dark"/.test(html), 'Initial <html> should not hardcode class="dark"');
assert.ok(html.includes('Token Spesi') && html.includes('Residui / TPD'), 'Expected Token Spesi & Residui / TPD columns');
assert.ok(html.includes('dailyTokenRemaining'), 'Expected 24h stacked bar driven by daily token remaining');
assert.ok(html.includes('buildMonotonePath') && html.includes('stroke-linecap="round"'), 'Expected monotone spline chart helper');
assert.ok(html.includes('::-webkit-scrollbar') && html.includes('scrollbar-width: thin'), 'Expected sleek FreeLLMAPI scrollbar styling');
assert.ok(html.includes("font-feature-settings: 'ss02', 'ss03'") && html.includes('platformColor('), 'Expected Geist Mono features and dynamic platformColor');
assert.ok(html.includes('parseSqliteUtcMs') && html.includes('formatUtcToLocalTime'), 'Expected UTC timestamp normalization helpers');
assert.ok(html.includes('selectProviderFilter') && html.includes('toggleChainOnly') && html.includes('toggleModelSort') && html.includes('setAttemptFilter') && html.includes('manualRefresh'), 'Expected interactive filter, sort, and refresh helpers');
assert.ok(html.includes('Quote & Consumi Settimanali (7d)') && html.includes('weeklyTokUsed'), 'Expected 7d weekly quota view');
assert.ok(html.includes('id="tab-benchmarks"') && html.includes('renderBenchmarkBarChart') && html.includes('renderBenchmarkTable') && html.includes('renderBenchmarkScatterPlot') && html.includes('MAKER_PATHS'), 'Expected Benchmarks UI components');
assert.ok(html.includes('role="switch"') && html.includes('aria-selected=') && html.includes('aria-pressed=') && html.includes('aria-sort='), 'Expected ARIA switch/tab/pressed/sort attributes');
assert.ok(html.includes('aspect-[560/210]') && html.includes('aspect-[680/280]') && html.includes('const padL = 76'), 'Expected responsive SVG aspect ratios and left label padding');
assert.ok(html.includes('AbortController') && html.includes('fetchSeq') && html.includes('solo chiave') && !html.includes('off catena'), 'Expected AbortController polling guard and unified solo chiave badge');
assert.ok(html.includes('Errori mensili:') && html.includes('m.errorsMonthly'), 'Expected conditional monthly error breakdown in scatter tooltip');
assert.ok(html.includes('dailyTokenCapApplied') && html.includes('dailyRequestCapApplied') && html.includes('Key · Cap'), 'Expected provider daily cap badges and stacked bar handling');
assert.ok(html.includes('setScatterScale') && html.includes("scatterScale = localStorage.getItem('fllm_console_scatter_scale') || 'log'") && html.includes('Math.log10'), 'Expected Log | Lineare scatter scale toggle defaulting to log');
assert.ok(html.includes('setScatterMetric') && html.includes("scatterMetric = localStorage.getItem('fllm_console_scatter_metric') || 'total'") && html.includes('TTFB medio:'), 'Expected Totale | TTFB metric toggle and tooltip');
assert.ok(html.includes('computeParetoFrontierIndices') && html.includes('frontiera Pareto'), 'Expected subtle Pareto frontier in scatter plot');
assert.ok(!html.includes('Più veloce &amp; più capace'), 'Expected arrow+label removed from scatter plot');
assert.ok(html.includes("benchCategory = localStorage.getItem('fllm_console_bench_cat') || 'global'"), 'Expected Globale default category');
assert.ok(html.includes("const iconFill = hasBrand ? safeThemeBrandHex(dynamicMakerBrands[m.maker]?.hex || color) : color;"), 'Expected fallback bar icon to keep maker brand color');
assert.ok(html.includes('id="catalog-status-badge"') && html.includes('renderCatalogStatus'), 'Expected header catalog status badge');
assert.ok(html.includes('id="disabled-models-toggle"') && html.includes('aria-expanded="false"') && html.includes('renderDisabledModels'), 'Expected collapsed-by-default Spenti / Ritirati section');
assert.ok(html.includes('id="quota-show-all-switch"') && html.includes('toggleShowAllQuotaState') && html.includes('renderQuotaState'), 'Expected Quota Live Provider panel and switch');
assert.ok(html.includes('id="cache-status-badge"') && html.includes('renderCacheStatus'), 'Expected Response Cache panel');
assert.ok(html.includes('id="cache-enabled-switch"') && html.includes('toggleCacheEnabled') && html.includes('flushResponseCache'), 'Expected REST Admin cache controls');
assert.ok(html.includes('setModelEnabled(') && html.includes('pollKeyQuota(') && html.includes('runModelTest('), 'Expected REST Admin model enable, quota poll, and benchmark model test actions');
assert.ok(html.includes("QUOTA_PROBE_PLATFORMS = new Set(['openrouter', 'siliconflow', 'voidai'])") && html.includes('via header'), 'Expected Sonda restricted to quotaProbe-capable providers');
assert.ok(html.indexOf('Cache delle Risposte') < html.indexOf('Quota Live Provider') && html.indexOf('Quota Live Provider') < html.indexOf('Stato Chiavi per Provider'), 'Expected Cache above Quota Live above Stato Chiavi');
assert.ok(html.includes('toggleQuotaGroup') && html.includes('renderQuotaPoolRow'), 'Expected Quota Live metric merge and collapsible custom group');
assert.ok(
  html.indexOf('id="nav-tab-overview"') < html.indexOf('id="nav-tab-limits"')
  && html.indexOf('id="nav-tab-limits"') < html.indexOf('id="nav-tab-rules"'),
  'Expected Sync Limiti as 2nd tab right after Quote & Analytics',
);
assert.ok(
  html.includes('id="tab-limits"')
  && html.includes('id="limits-model-select"')
  && html.includes('id="limits-decision-switch"')
  && html.includes('id="limits-search-input"')
  && html.includes('data-lfilter="no_key"')
  && html.includes('data-lfilter="active"')
  && html.includes("useGrouping: 'always'")
  && html.includes('scroll-mt-20')
  && html.includes('resetModelOverrides(')
  && html.includes('undoLastLimitsApply()')
  && html.includes('applySelectedProposals()'),
  'Expected Sync Limiti classic UI, filters, search, uniform grouping, review editor, undo, and override reset',
);
assert.ok(
  html.includes('Incolla qui il testo o la tabella copiata dalla pagina limiti o dalla dashboard di questo provider')
  && !html.slice(html.indexOf('id="tab-limits"'), html.indexOf('id="tab-rules"')).includes('Google AI Studio')
  && !html.slice(html.indexOf('function renderLimitsProviders'), html.indexOf('async function runLimitsProposal')).includes('Google AI Studio'),
  'Expected provider-neutral textarea placeholder without Google AI Studio',
);
const bareLightContrast = html.match(/(?<!dark:)text-(?:amber|emerald)-[34]00/g);
assert.equal(bareLightContrast, null, `Unexpected bare dark-only text contrast classes: ${bareLightContrast}`);

// Wave 1 static HTML checks
assert.ok(!html.includes('py-0.2'), 'py-0.2 must not appear anywhere in public/index.html');
assert.ok(
  /<[^>]*\bid="catalog-status-badge"[^>]*\bclass="[^"]*\bhidden\b/.test(html),
  '#catalog-status-badge must have hidden class',
);
const renderCatalogStatusBlock = html.slice(
  html.indexOf('function renderCatalogStatus'),
  html.indexOf('function renderCatalogStatus') + 800,
);
const catalogBadgeStillUnhides = renderCatalogStatusBlock.includes("classList.remove('hidden')");
assert.ok(!/\b(?:alert|confirm)\s*\(/.test(html), 'public/index.html must not use alert() or confirm()');
const toggleThemeBlock = html.slice(
  html.indexOf('function toggleTheme()'),
  html.indexOf('function toggleTheme()') + 800,
);
assert.ok(toggleThemeBlock.includes('renderLimitsProviders'), 'toggleTheme must call renderLimitsProviders');

// 4. Static HTML checks for new enhancements
assert.ok(
  /function\s+autoSizeLimitsPaste\s*\(/.test(html)
    && html.includes('autoSizeLimitsPaste(this)')
    && html.includes('autoSizeLimitsPaste(el)')
    && /function\s+saveProviderManualText\s*\(/.test(html)
    && html.includes('Salva testo'),
  'autoSizeLimitsPaste and persistent Salva testo must be defined and used in public/index.html',
);
assert.ok(
  html.includes('+ Aggiungi URL') && html.includes('addLimitsUrlRow('),
  'Expected + Aggiungi URL button and addLimitsUrlRow helper in public/index.html',
);
assert.ok(
  html.includes('id="edit-monthly-budget-modal"')
    && html.includes('openEditMonthlyBudgetModal(')
    && html.includes('resetMonthlyBudgetOnly(')
    && html.includes('Budget Mensile'),
  'Expected edit-monthly-budget-modal, handlers, and Budget Mensile header in public/index.html',
);

const accordionRowIdx = html.indexOf('onclick="toggleLimitsProvider(');
assert.ok(accordionRowIdx !== -1, 'Expected toggleLimitsProvider accordion button in public/index.html');
const accordionBtnEndIdx = html.indexOf('</button>', accordionRowIdx);
assert.ok(accordionBtnEndIdx !== -1, 'Expected closing </button> for toggleLimitsProvider');
const accordionBtnSnippet = html.slice(accordionRowIdx, accordionBtnEndIdx);
assert.equal(
  /<a\b/i.test(accordionBtnSnippet),
  false,
  'Sync Limiti provider accordion <button> must NOT nest an <a> tag',
);

const safeHexMatch = html.match(/function safeThemeBrandHex\(hex\)\s*\{[\s\S]*?\n    \}/);
assert.ok(safeHexMatch, 'Expected safeThemeBrandHex definition in public/index.html');
const safeHexCtx = { document: { documentElement: { classList: { contains: () => false } } } };
vm.createContext(safeHexCtx);
const safeThemeBrandHex = vm.runInContext(`(${safeHexMatch[0]})`, safeHexCtx);
assert.equal(safeThemeBrandHex('invalid'), '#94a3b8');
assert.equal(safeThemeBrandHex('red;background:url(x)'), '#94a3b8');
assert.equal(safeThemeBrandHex(''), '#94a3b8');
assert.equal(safeThemeBrandHex(null), '#94a3b8');
assert.equal(safeThemeBrandHex('#10a37f'), '#10a37f');

console.log('[OK] public/index.html inline JS, A11y, colors, TTFB, Pareto frontier, Point 1 & Benchmarks UI verified');

const srv = await import('file:///' + SERVER_PATH.replace(/\\/g, '/'));
assert.equal(srv.parseBudget, undefined, 'Dead parseBudget must no longer be exported from server.js');
assert.equal(typeof srv.isSafeExternalHttpUrl, 'function', 'isSafeExternalHttpUrl must be exported from server.js');
assert.ok(
  fs.readFileSync(SERVER_PATH, 'utf8').includes("sendJson(error && !snapshot ? 502 : 200, { ...payload, stale, error, connected: dbData.connected, adminStatus: getAdminStatus(authUser) })"),
  'POST /api/benchmarks/refresh must include adminStatus in its response',
);

// SSRF URL validation unit tests
const blockedUrls = [
  'http://[::ffff:127.0.0.1]/',
  'http://[::ffff:7f00:1]/',
  'http://[fd00::1]/',
  'http://[fe80::1]/',
  'http://[::]/',
  'http://100.64.0.1/',
  'http://localhost/',
  'http://service.internal/',
  'http://169.254.169.254/latest/meta-data/',
];
for (const u of blockedUrls) {
  assert.equal(srv.isSafeExternalHttpUrl(u), false, `Expected SSRF URL to be blocked: ${u}`);
}
assert.equal(srv.isSafeExternalHttpUrl('https://docs.groq.com/rate-limits'), true);
// SPA soft-200 .md regression guards
assert.equal(typeof srv.looksLikeHtmlDocument, 'function', 'looksLikeHtmlDocument must be exported from server.js');
assert.equal(srv.looksLikeHtmlDocument('<!doctype html>\n<html lang="en"><head></head><body></body></html>'), true);
assert.equal(srv.looksLikeHtmlDocument('<html><head><title>App</title></head><body><div id="root"></div></body></html>'), true);
assert.equal(srv.looksLikeHtmlDocument('# Rate Limits\n\n| Model | RPM |\n| --- | --- |'), false);
const serverSrcForMdGuard = fs.readFileSync(SERVER_PATH, 'utf8');
assert.ok(
  serverSrcForMdGuard.includes('isSpeculativeMd')
  && serverSrcForMdGuard.includes('isHtmlResponse = ct.includes(\'html\') || looksLikeHtmlDocument(raw)'),
  'smartFetchDocText must reject HTML SPA shells on speculative .md probes',
);
console.log('[OK] isSafeExternalHttpUrl SSRF unit tests, SPA .md guard & export checks verified');

// inferPoolForPlatform & resolveResetSchedule unit tests
assert.equal(srv.inferPoolForPlatform('gonkabroker', 'any-model'), 'gonkabroker::monthly-free');
assert.equal(srv.inferPoolForPlatform('nagaai', 'any-model'), 'nagaai::daily-free');
assert.equal(srv.inferPoolForPlatform('voidai', 'any-model'), 'voidai::daily-credits');
assert.equal(srv.inferPoolForPlatform('replicavox', 'any-model'), 'replicavox::monthly-characters');
const emptyMap = new Map();
const fixedNow = Date.UTC(2026, 11, 26, 12, 0, 0);
for (const p of ['requesty', 'nagaai', 'navy']) {
  const sched = srv.resolveResetSchedule(p, `${p}::default`, fixedNow, emptyMap, emptyMap, emptyMap, emptyMap);
  assert.equal(sched.resetCadence, 'daily_utc', `Expected daily_utc reset schedule for ${p}, got ${sched.resetCadence}`);
}
console.log('[OK] inferPoolForPlatform & resolveResetSchedule unit tests verified');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fllmapi-console-test-'));

try {
  const dbPath = path.join(tmpDir, 'daily_tpd.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE profiles (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);
    CREATE TABLE models (
      id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, model_id TEXT, display_name TEXT,
      monthly_token_budget TEXT DEFAULT '', intelligence_rank INTEGER DEFAULT 999, size_label TEXT DEFAULT '',
      rpm_limit INTEGER, rpd_limit INTEGER, tpm_limit INTEGER, tpd_limit INTEGER,
      endpoint_scope TEXT DEFAULT '', enabled INTEGER DEFAULT 1
    );
    CREATE TABLE model_overrides (
      platform TEXT NOT NULL, model_id TEXT NOT NULL, overrides_json TEXT NOT NULL,
      PRIMARY KEY (platform, model_id)
    );
    CREATE TABLE fallback_config (model_db_id INTEGER PRIMARY KEY, priority INTEGER, enabled INTEGER);
    CREATE TABLE api_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, label TEXT, status TEXT DEFAULT 'healthy', enabled INTEGER DEFAULT 1, last_checked_at TEXT);
    CREATE TABLE model_monthly_usage (platform TEXT, model_id TEXT, month TEXT, tokens INTEGER);
    CREATE TABLE rate_limit_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, model_id TEXT, key_id INTEGER, kind TEXT, tokens INTEGER, created_at_ms INTEGER);
    CREATE TABLE requests (id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, model_id TEXT, input_tokens INTEGER, output_tokens INTEGER, latency_ms INTEGER, ttfb_ms INTEGER, status TEXT DEFAULT 'success', error TEXT, caller TEXT, success INTEGER DEFAULT 1, created_at TEXT);
    CREATE TABLE request_attempts (id INTEGER PRIMARY KEY AUTOINCREMENT, request_id INTEGER NOT NULL, ordinal INTEGER NOT NULL, platform TEXT NOT NULL, model_id TEXT NOT NULL, key_ordinal INTEGER NOT NULL DEFAULT 1, outcome TEXT NOT NULL, start_offset_ms INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE provider_quota_state (
      platform TEXT NOT NULL, key_id INTEGER NOT NULL, quota_pool_key TEXT NOT NULL, metric TEXT NOT NULL,
      limit_value INTEGER, remaining_value INTEGER, reset_at TEXT, reset_strategy TEXT NOT NULL DEFAULT 'unknown',
      source TEXT NOT NULL DEFAULT 'probe', confidence REAL NOT NULL DEFAULT 0, notes TEXT,
      observed_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (platform, key_id, quota_pool_key, metric)
    );
    CREATE TABLE response_cache (
      cache_key TEXT PRIMARY KEY, body_json TEXT NOT NULL, platform TEXT NOT NULL, model_id TEXT NOT NULL,
      key_id INTEGER, prompt_tokens INTEGER NOT NULL, completion_tokens INTEGER NOT NULL,
      hit_count INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL, last_hit_at_ms INTEGER, expires_at_ms INTEGER NOT NULL
    );
    CREATE TABLE catalog_model_tombstones (
      kind TEXT NOT NULL DEFAULT 'chat', platform TEXT NOT NULL, model_id TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'user', reason TEXT, catalog_ack INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (kind, platform, model_id)
    );
  `);

  const nowIso = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const futureResetIso = new Date(Date.now() + 6 * 60 * 60_000).toISOString().slice(0, 19).replace('T', ' ');
  const oldObsIso = new Date(Date.now() - 45 * 60_000).toISOString().slice(0, 19).replace('T', ' ');
  const liveNowMs = Date.now();
  db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)`).run('catalog_applied_tier', 'live');
  db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)`).run('catalog_applied_version', '2026.12.27.59a5031a');
  db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)`).run('catalog_last_sync_ms', String(liveNowMs - 60_000));
  db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)`).run('catalog_last_error', '');

  db.prepare(`INSERT INTO models (platform, model_id, display_name, monthly_token_budget, intelligence_rank, size_label, enabled) VALUES ('openrouter', 'disabled-cat-model:free', 'Disabled Catalog Model', '', 50, 'Medium', 0)`).run();
  db.prepare(`INSERT INTO models (platform, model_id, display_name, monthly_token_budget, intelligence_rank, size_label, enabled) VALUES ('google', 'gemini-1.5-flash-eol', 'Gemini 1.5 Flash EOL', '', 60, 'Medium', 0)`).run();
  db.prepare(`INSERT INTO catalog_model_tombstones (kind, platform, model_id, source, reason, catalog_ack) VALUES ('chat', 'google', 'gemini-1.5-flash-eol', 'upstream_eol', 'HTTP 410: model retired by Google', 1)`).run();
  db.prepare(`INSERT INTO catalog_model_tombstones (kind, platform, model_id, source, reason, catalog_ack) VALUES ('chat', 'groq', 'old-user-removed', 'user', NULL, 0)`).run();

  db.prepare(`INSERT INTO provider_quota_state (platform, key_id, quota_pool_key, metric, limit_value, remaining_value, reset_at, reset_strategy, source, confidence, notes, observed_at, updated_at) VALUES ('groq', 1, 'groq::account', 'requests', 100, 15, ?, 'rolling', 'header', 0.95, 'x-ratelimit-remaining-requests', ?, ?)`).run(futureResetIso, nowIso, nowIso);
  db.prepare(`INSERT INTO provider_quota_state (platform, key_id, quota_pool_key, metric, limit_value, remaining_value, reset_at, reset_strategy, source, confidence, notes, observed_at, updated_at) VALUES ('cerebras', 2, 'cerebras::shared', 'requests', 100, 40, ?, 'daily_utc', 'header', 0.9, NULL, ?, ?)`).run(futureResetIso, nowIso, nowIso);
  db.prepare(`INSERT INTO provider_quota_state (platform, key_id, quota_pool_key, metric, limit_value, remaining_value, reset_at, reset_strategy, source, confidence, notes, observed_at, updated_at) VALUES ('sambanova', 3, 'sambanova::shared', 'requests', 200, 150, ?, 'daily_utc', 'header', 0.9, NULL, ?, ?)`).run(futureResetIso, oldObsIso, oldObsIso);
  db.prepare(`INSERT INTO provider_quota_state (platform, key_id, quota_pool_key, metric, limit_value, remaining_value, reset_at, reset_strategy, source, confidence, notes, observed_at, updated_at) VALUES ('google', 4, 'google::project', 'requests', NULL, NULL, NULL, 'unknown', 'probe', 0, 'no header', ?, ?)`).run(nowIso, nowIso);
  // Seed 4 recent cerebras requests in last 10m (rate = 0.4/m -> remaining 40 -> exhaustion in 100m < 2h!)
  for (let i = 0; i < 4; i++) {
    db.prepare(`INSERT INTO rate_limit_usage (platform, model_id, key_id, kind, tokens, created_at_ms) VALUES ('cerebras', 'qwen-3-coder', 2, 'request', 1, ?)`).run(liveNowMs - (i + 1) * 60_000);
  }
  db.prepare(`INSERT INTO response_cache (cache_key, body_json, platform, model_id, key_id, prompt_tokens, completion_tokens, hit_count, created_at_ms, last_hit_at_ms, expires_at_ms) VALUES ('abcdef1234567890', '{"secret":"do-not-expose"}', 'groq', 'gpt-oss-20b', 1, 1000, 250, 3, ?, ?, ?)`).run(liveNowMs - 600_000, liveNowMs - 30_000, liveNowMs + 600_000);
  db.prepare(`INSERT INTO response_cache (cache_key, body_json, platform, model_id, key_id, prompt_tokens, completion_tokens, hit_count, created_at_ms, last_hit_at_ms, expires_at_ms) VALUES ('expired000000001', '{}', 'cerebras', 'qwen-3-coder', 2, 500, 100, 1, ?, ?, ?)`).run(liveNowMs - 900_000, liveNowMs - 700_000, liveNowMs - 60_000);

  db.exec(`
    INSERT INTO api_keys (platform, label, status, enabled, last_checked_at) VALUES
      ('groq', 'q1', 'healthy', 1, '2026-11-21 11:55:00'),
      ('cerebras', 'c1', 'healthy', 1, '2026-11-21 11:56:00'),
      ('sambanova', 's1', 'healthy', 1, '2026-11-21 11:57:00'),
      ('google', 'g1', 'healthy', 1, '2026-11-21 11:58:00');

    INSERT INTO models (platform, model_id, display_name, monthly_token_budget, intelligence_rank, size_label, rpm_limit, rpd_limit, tpm_limit, tpd_limit, enabled) VALUES
      ('groq', 'gpt-oss-20b', 'GPT-OSS 20B', '~6M', 10, 'Medium', 30, 14400, 8000, 200000, 1),
      ('cerebras', 'qwen-3-coder', 'Qwen3 Coder', '~30M', 5, 'Frontier', 30, NULL, 60000, 1000000, 1),
      ('sambanova', 'llama-3.3-70b', 'Llama 3.3 70B', '~6M', 15, 'Large', 20, NULL, NULL, 200000, 1),
      ('sambanova', 'qwen-3-32b', 'Qwen 3 32B', '~6M', 16, 'Medium', 20, NULL, NULL, 200000, 1),
      ('google', 'gemini-2.5-flash', 'Gemini 2.5 Flash', '~3M', 12, 'Medium', 10, 20, 250000, NULL, 1),
      ('google', 'gemini-3.8-flash', 'Gemini 3.8 Flash', 'free tier - recurring provider quota', 4, 'Large', 5, 20, 250000, NULL, 1);

    INSERT INTO model_overrides (platform, model_id, overrides_json) VALUES
      ('google', 'gemini-3.8-flash', '{"rpdLimit":20}');

    INSERT INTO fallback_config (model_db_id, priority, enabled)
      SELECT id, id * 10, CASE WHEN model_id = 'qwen-3-32b' THEN 0 ELSE 1 END FROM models;
  `);

  const nov21Ms = Date.UTC(2026, 10, 21, 12, 0, 0);
  db.prepare(`INSERT INTO rate_limit_usage (platform, model_id, key_id, kind, tokens, created_at_ms) VALUES ('groq', 'gpt-oss-20b', 1, 'tokens', 50000, ?)`).run(nov21Ms - 10_000);
  db.prepare(`INSERT INTO rate_limit_usage (platform, model_id, key_id, kind, tokens, created_at_ms) VALUES ('groq', 'gpt-oss-20b', 1, 'request', 1, ?)`).run(nov21Ms - 10_000);
  db.prepare(`INSERT INTO rate_limit_usage (platform, model_id, key_id, kind, tokens, created_at_ms) VALUES ('groq', 'gpt-oss-20b', 1, 'request', 1, ?)`).run(nov21Ms - 5_000);
  db.prepare(`INSERT INTO rate_limit_usage (platform, model_id, key_id, kind, tokens, created_at_ms) VALUES ('cerebras', 'qwen-3-coder', 2, 'tokens', 100000, ?)`).run(nov21Ms - 10_000);
  db.prepare(`INSERT INTO rate_limit_usage (platform, model_id, key_id, kind, tokens, created_at_ms) VALUES ('sambanova', 'llama-3.3-70b', 3, 'tokens', 25000, ?)`).run(nov21Ms - 10_000);

  // Real chat success with prior failed fallback hop (28420ms total, 420ms net attempt, 180ms ttfb)
  db.prepare(`INSERT INTO requests (platform, model_id, input_tokens, output_tokens, latency_ms, ttfb_ms, status, error, caller, success, created_at) VALUES ('groq', 'gpt-oss-20b', 12000, 3000, 28420, 180, 'success', NULL, 'http', 1, datetime('now', '-2 days'))`).run();
  const groqReqId = db.prepare(`SELECT last_insert_rowid() AS id`).get().id;
  db.prepare(`INSERT INTO request_attempts (request_id, ordinal, platform, model_id, outcome, duration_ms) VALUES (?, 0, 'sambanova', 'llama-3.3-70b', 'rate_limit', 350)`).run(groqReqId);
  db.prepare(`INSERT INTO request_attempts (request_id, ordinal, platform, model_id, outcome, duration_ms) VALUES (?, 1, 'groq', 'gpt-oss-20b', 'ok', 420)`).run(groqReqId);

  // Manual 'model-test' success + fast error rows (errors must be ignored by BOTH computeTokenUsage AND computeAnalytics latency/TTFB!)
  db.prepare(`INSERT INTO requests (platform, model_id, input_tokens, output_tokens, latency_ms, ttfb_ms, status, error, caller, success, created_at) VALUES ('groq', 'gpt-oss-20b', 16, 8, 620, 310, 'success', NULL, 'model-test', 1, datetime('now', '-1 days'))`).run();
  db.prepare(`INSERT INTO requests (platform, model_id, input_tokens, output_tokens, latency_ms, ttfb_ms, status, error, caller, success, created_at) VALUES ('groq', 'gpt-oss-20b', 0, 0, 45, 45, 'error', 'HTTP 429 Too Many Requests', 'http', 0, datetime('now', '-1 hours'))`).run();
  db.prepare(`INSERT INTO requests (platform, model_id, input_tokens, output_tokens, latency_ms, ttfb_ms, status, error, caller, success, created_at) VALUES ('sambanova', 'llama-3.3-70b', 0, 0, 35, 35, 'error', '404 Not Found', 'model-test', 0, datetime('now', '-1 hours'))`).run();
  db.prepare(`INSERT INTO requests (platform, model_id, input_tokens, output_tokens, latency_ms, ttfb_ms, status, error, caller, success, created_at) VALUES ('sambanova', 'llama-3.3-70b', 0, 0, 40, 40, 'error', '403 Forbidden', 'http', 0, datetime('now', '-1 hours'))`).run();
  db.prepare(`INSERT INTO requests (platform, model_id, input_tokens, output_tokens, latency_ms, ttfb_ms, status, error, caller, success, created_at) VALUES ('cerebras', 'qwen-3-coder', 40000, 10000, 310, 120, 'success', NULL, 'http', 1, datetime('now', '-1 days'))`).run();
  db.prepare(`INSERT INTO requests (platform, model_id, input_tokens, output_tokens, latency_ms, ttfb_ms, status, error, caller, success, created_at) VALUES ('google', 'gemini-2.5-flash', 20, 40, 800, 260, 'success', NULL, 'model-test', 1, datetime('now', '-1 days'))`).run();

  const tu = srv.computeTokenUsage(db, nov21Ms, {
    activeCooldownsByPlatform: new Map(),
    totalKeysByPlatform: new Map([['groq', 1], ['cerebras', 1], ['sambanova', 1], ['google', 1]]),
    healthyKeysByPlatform: new Map([['groq', 1], ['cerebras', 1], ['sambanova', 1], ['google', 1]]),
  });

  assert.equal(tu.providers[0].platform, 'cerebras');
  assert.equal(tu.daily.totalDailyTokenBudget, 1_500_000);
  assert.equal(tu.daily.totalDailyTokenUsedCapped, 175_000);
  assert.equal(tu.daily.totalDailyTokenRemaining, 1_325_000);

  const groqModel = tu.models.find((m) => m.modelId === 'gpt-oss-20b');
  assert.equal(groqModel.avgLatencyMs, 420, 'Chat-first net duration_ms ignores manual test & error');
  assert.equal(groqModel.avgTtfbMs, 180, 'Chat-first TTFB ignores manual test (310ms) & error (45ms)');
  assert.equal(groqModel.latencySource, 'chat');
  assert.equal(groqModel.avgTokensPerSec, 7143);
  assert.deepEqual(groqModel.errorsMonthly, [{ category: 'Rate Limited (429)', count: 1 }]);

  const gemFlash = tu.models.find((m) => m.modelId === 'gemini-2.5-flash');
  assert.equal(gemFlash.avgLatencyMs, 800);
  assert.equal(gemFlash.avgTtfbMs, 260);
  assert.equal(gemFlash.latencySource, 'test');

  const sambaModel = tu.models.find((m) => m.modelId === 'llama-3.3-70b');
  assert.equal(sambaModel.avgLatencyMs, null);
  assert.equal(sambaModel.avgTtfbMs, null);

  // Verify computeTokenUsage reads real model_overrides table
  const gem38 = tu.models.find((m) => m.modelId === 'gemini-3.8-flash');
  assert.deepEqual(gem38.overrideFields, ['rpdLimit'], 'Expected overrideFields from model_overrides table');
  assert.equal(gem38.isUserOverriddenLimit, true, 'Expected isUserOverriddenLimit === true from model_overrides');

  // Verify computeAnalytics excludes errors from avgLatencyMs and avgTtfbMs!
  const an = srv.computeAnalytics(db, { range: '7d', tzOffsetMin: 0 });
  const expectedOkLat = Math.round((28420 + 620 + 310 + 800) / 4);
  const expectedOkTtfb = Math.round((180 + 310 + 120 + 260) / 4);
  assert.equal(an.summary.avgLatencyMs, expectedOkLat, 'computeAnalytics summary avgLatencyMs must exclude errors');
  assert.equal(an.summary.avgTtfbMs, expectedOkTtfb, 'computeAnalytics summary avgTtfbMs must exclude errors');
  const anSamba = an.byPlatform.find((p) => p.platform === 'sambanova');
  assert.equal(anSamba.avgLatencyMs, 0, 'Platform with only errors must report 0ms latency instead of error ms');
  assert.equal(anSamba.avgTtfbMs, null, 'Platform with only errors must report null TTFB');
  const anGroq = an.byPlatform.find((p) => p.platform === 'groq');
  assert.equal(anGroq.avgLatencyMs, Math.round((28420 + 620) / 2));
  assert.equal(anGroq.avgTtfbMs, Math.round((180 + 310) / 2));

  // Verify computeAnalytics handles status = 'canceled'
  const cancelDb = new DatabaseSync(':memory:');
  cancelDb.exec(`
    CREATE TABLE requests (id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, model_id TEXT, input_tokens INTEGER, output_tokens INTEGER, latency_ms INTEGER, ttfb_ms INTEGER, status TEXT, created_at TEXT);
    INSERT INTO requests (platform, model_id, input_tokens, output_tokens, latency_ms, ttfb_ms, status, created_at) VALUES
      ('groq', 'm1', 100, 50, 200, 100, 'success', datetime('now', '-10 minutes')),
      ('groq', 'm1', 100, 50, 300, 150, 'success', datetime('now', '-5 minutes')),
      ('groq', 'm1', 0, 0, 50, 50, 'canceled', datetime('now', '-2 minutes'));
  `);
  const cancelAn = srv.computeAnalytics(cancelDb, { range: '24h', tzOffsetMin: 0 });
  cancelDb.close();
  assert.equal(cancelAn.summary.failureCount, 0, 'canceled row must be excluded from failureCount');
  assert.equal(cancelAn.byPlatform[0].failureCount, 0, 'canceled row must be excluded from byPlatform failureCount');
  const cancelSuccessRateBug = cancelAn.summary.successRate !== 100;

  // Grammatical normalization + dynamic vendor lookup + anti-collision tests
  const mockSnap = srv.buildBenchmarksSnapshot({
    modelsFull: [
      { model_id: 'qwen-3-coder', name: 'Qwen3 Coder', organization: 'Qwen', organization_id: 'qwen', swe_bench_verified_score: 0.72 },
      { model_id: 'gpt-oss-20b', name: 'GPT-OSS 20B', organization: 'OpenAI', organization_id: 'openai', gpqa_score: 0.58 },
      { model_id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', organization: 'Google', organization_id: 'google', mmmu_score: 0.797 },
      { model_id: 'nemotron-3.5-lightning-30b-a3b', name: 'Nemotron 3.5 Lightning (30B A3B)', organization: 'NVIDIA', organization_id: 'nvidia', gpqa_score: 0.71 },
      { model_id: 'command-r-plus-04-2024', name: 'Command R+', organization: 'Cohere', organization_id: 'cohere', mmlu_score: 0.75 },
      { model_id: 'anchor-a', name: 'Anchor A', organization_id: 'openai' },
      { model_id: 'anchor-b', name: 'Anchor B', organization_id: 'google' },
    ],
    compactIndexes: {
      general: {
        models: [
          { model_id: 'qwen-3-coder', conservative: 48 },
          { model_id: 'gpt-oss-20b', conservative: 30 },
          { model_id: 'gemini-2.5-flash', conservative: 40 },
          { model_id: 'nemotron-3.5-lightning-30b-a3b', conservative: 42 },
          { model_id: 'anchor-a', conservative: 20 },
          { model_id: 'anchor-b', conservative: 55 },
        ],
      },
      code: {
        models: [
          { model_id: 'qwen-3-coder', conservative: 52 },
          { model_id: 'gpt-oss-20b', conservative: 24 },
          { model_id: 'anchor-a', conservative: 18 },
          { model_id: 'anchor-b', conservative: 44 },
        ],
      },
    },
    epochCsvMap: {
      'epoch_capabilities_index/eci_scores.csv': [
        'Model,Display name,eci,Organization,Accessibility group',
        'qwen-3-coder,Qwen3 Coder,150,Qwen,Open weights',
        'gpt-oss-20b,GPT-OSS 20B,125,OpenAI,Open weights',
        'gemini-2.5-flash,Gemini 2.5 Flash,138,Google,Closed weights',
        'anchor-a,Anchor A,115,OpenAI,Closed weights',
        'anchor-b,Anchor B,160,Google,Closed weights',
        'Llama-3.3-70B-Instruct,Llama 3.3 70B Instruct,132,Meta,Open weights',
        'granite-4.0-micro,granite-4.0-micro,112,IBM,Open weights',
      ].join('\n'),
    },
  });
  assert.equal(mockSnap.calibration.global.method, 'ols_anchors', 'OLS calibration active on >=4 anchors');

  const extraCases = [
    ...tu.models,
    { platform: 'cloudflare', modelId: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', displayName: 'Llama 3.3 70B fp8-fast (CF)' },
    { platform: 'ovh', modelId: 'Meta-Llama-3_3-70B-Instruct', displayName: 'Llama 3.3 70B (OVH)' },
    { platform: 'inferbase', modelId: 'openai-gpt-oss-20b:fp8', displayName: 'GPT-OSS 20B (Inferbase)' },
    { platform: 'openrouter', modelId: 'nvidia/nemotron-3.5-lightning:free', displayName: 'Nemotron 3.5 Lightning (free)' },
    { platform: 'cloudflare', modelId: '@cf/ibm-granite/granite-4.0-h-micro', displayName: 'Granite 4.0 H Micro (CF)' },
    { platform: 'cohere', modelId: 'command-r-08-2024', displayName: 'Command R (08-2024)' },
    { platform: 'electronhub', modelId: 'llama-3.3-70b-gutenberg', displayName: 'Llama 3.3 70B Gutenberg' },
    { platform: 'zhipu', modelId: 'zhipu/custom-model', displayName: 'Custom Zhipu' },
    { platform: 'cohere', modelId: 'c4ai-aya-vision-32b', displayName: 'Aya Vision 32B' },
  ];
  const matchedBench = srv.matchModelsWithBenchmarks(extraCases, mockSnap);
  const byId = (id) => matchedBench.models.find((m) => m.modelId === id);
  assert.equal(byId('llama-3.3-70b').matched, true);
  assert.equal(byId('@cf/meta/llama-3.3-70b-instruct-fp8-fast').matched, true);
  assert.equal(byId('Meta-Llama-3_3-70B-Instruct').matched, true);
  assert.equal(byId('openai-gpt-oss-20b:fp8').matched, true);
  assert.equal(byId('nvidia/nemotron-3.5-lightning:free').matched, true);
  assert.equal(byId('@cf/ibm-granite/granite-4.0-h-micro').matched, true);
  assert.equal(byId('command-r-08-2024').matched, false, 'Command R+ must never steal Command R match');
  assert.equal(byId('llama-3.3-70b-gutenberg').matched, false, 'Trailing fine-tune must not inherit base model benchmark');
  assert.equal(byId('zhipu/custom-model').maker, 'zhipu');
  assert.equal(byId('c4ai-aya-vision-32b').maker, 'cohere');

  // 3c. Normalizer regression guards (GGUF/quant stripping + displayName capability preservation)
  assert.ok(srv.normalizeBenchmarkKeys('koboldcpp/LFM3-1.7B-Q8_0.gguf').includes('lfm3-1.7b'), 'Expected .gguf + Q8_0 stripped');
  assert.ok(srv.normalizeBenchmarkKeys('koboldcpp/Llama-3.2-3B-Instruct-Q4_K_M').includes('llama-3.2-3b-instruct'), 'Expected Q4_K_M stripped');
  const guardSnap = srv.buildBenchmarksSnapshot({
    modelsFull: [
      { model_id: 'nemotron-3-nano-30b-a3b', name: 'Nemotron 3 Nano (30B A3B)', organization: 'NVIDIA' },
      { model_id: 'anchor-a', name: 'Anchor A', organization: 'Org' },
      { model_id: 'anchor-b', name: 'Anchor B', organization: 'Org' },
      { model_id: 'anchor-c', name: 'Anchor C', organization: 'Org' },
      { model_id: 'anchor-d', name: 'Anchor D', organization: 'Org' },
      { model_id: 'llama-3.2-3b-instruct', name: 'Llama 3.2 3B Instruct', organization: 'Meta' },
      { model_id: 'lfm3-1.7b', name: 'LFM3-1.7B', organization: 'Liquid' },
    ],
    compactIndexes: {
      general: {
        models: [
          { model_id: 'nemotron-3-nano-30b-a3b', model_name: 'Nemotron 3 Nano', conservative: 40 },
          { model_id: 'anchor-a', model_name: 'Anchor A', conservative: 20 },
          { model_id: 'anchor-b', model_name: 'Anchor B', conservative: 40 },
          { model_id: 'anchor-c', model_name: 'Anchor C', conservative: 60 },
          { model_id: 'anchor-d', model_name: 'Anchor D', conservative: 80 },
          { model_id: 'llama-3.2-3b-instruct', model_name: 'Llama 3.2 3B Instruct', conservative: 30 },
          { model_id: 'lfm3-1.7b', model_name: 'LFM3-1.7B', conservative: 25 },
        ],
      },
      code: {
        models: [
          { model_id: 'anchor-a', model_name: 'Anchor A', conservative: 30 },
        ],
      },
    },
    benchlmModels: [
      { slug: 'anchor-a', canonicalModelKey: 'anchor-a', model: 'Anchor A', creator: 'Org', rankingEligible: true, displayScore: 20, scores: { displayCategoryScores: { coding: 10 }, verifiedDisplayCategoryScores: {} } },
      { slug: 'anchor-b', canonicalModelKey: 'anchor-b', model: 'Anchor B', creator: 'Org', rankingEligible: true, displayScore: 40, scores: { displayCategoryScores: { coding: 55 }, verifiedDisplayCategoryScores: {} } },
      { slug: 'anchor-c', canonicalModelKey: 'anchor-c', model: 'Anchor C', creator: 'Org', rankingEligible: true, displayScore: 60, scores: { displayCategoryScores: {}, verifiedDisplayCategoryScores: {} } },
      { slug: 'anchor-d', canonicalModelKey: 'anchor-d', model: 'Anchor D', creator: 'Org', rankingEligible: true, displayScore: 80, scores: { displayCategoryScores: {}, verifiedDisplayCategoryScores: {} } },
      { slug: 'nemotron-3-nano-omni-30b-a3b', canonicalModelKey: 'nemotron-3-nano-omni-30b-a3b', model: 'Nemotron 3 Nano Omni 30B A3B', creator: 'NVIDIA', rankingEligible: true, displayScore: 50, scores: { displayCategoryScores: { coding: 45 }, verifiedDisplayCategoryScores: {} } },
      { slug: 'blm-only-verified', canonicalModelKey: 'blm-only-verified', model: 'BLM Only Verified', creator: 'Test', rankingEligible: false, displayScore: null, scores: { verifiedDisplayScore: 70, displayCategoryScores: {}, verifiedDisplayCategoryScores: { reasoning: 65 } } },
    ],
  });
  assert.equal(guardSnap.calibration.global.benchlm.method, 'ols_anchors');
  assert.equal(guardSnap.calibration.global.benchlm.anchors, 4);
  const guardMatched = srv.matchModelsWithBenchmarks([
    { platform: 'openrouter', modelId: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', displayName: 'Nemotron 3 Nano 30B Reasoning (free)' },
    { platform: 'koboldcpp', modelId: 'koboldcpp/LFM3-1.7B-Q8_0.gguf', displayName: 'LFM3-1.7B-Q8_0.gguf' },
    { platform: 'koboldcpp', modelId: 'koboldcpp/Llama-3.2-3B-Instruct-Q4_K_M', displayName: 'Llama-3.2-3B-Instruct-Q4_K_M' },
    { platform: 'test', modelId: 'anchor-a', displayName: 'Anchor A' },
    { platform: 'test', modelId: 'anchor-b', displayName: 'Anchor B' },
    { platform: 'test', modelId: 'blm-only-verified', displayName: 'BLM Only Verified' },
  ], guardSnap);
  const gmById = (id) => guardMatched.models.find((x) => x.modelId === id);
  // Must match BenchLM Omni entry (not text-only Nemotron 3 Nano via sloppy displayName!)
  assert.equal(gmById('nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free').officialName, 'Nemotron 3 Nano Omni 30B A3B');
  assert.equal(gmById('nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free').scores.global, 50);
  // GGUF & quant suffix matches
  assert.equal(gmById('koboldcpp/LFM3-1.7B-Q8_0.gguf').officialName, 'LFM3-1.7B');
  assert.equal(gmById('koboldcpp/Llama-3.2-3B-Instruct-Q4_K_M').officialName, 'Llama 3.2 3B Instruct');
  // Existing LLM Stats scores stay untouched (no overwrite), while missing coding on anchor-b is filled by BenchLM
  assert.equal(gmById('anchor-a').scores.global, 0);
  assert.equal(gmById('anchor-a').scores.coding, 50);
  assert.match(gmById('anchor-a').scoreTooltip.coding, /LLM Stats/);
  assert.equal(gmById('anchor-b').scores.coding, 55);
  assert.match(gmById('anchor-b').scoreTooltip.coding, /BenchLM/);
  // BenchLM EXTENDED verified-only model gets calibrated global + tooltip attribution
  assert.equal(gmById('blm-only-verified').scores.global, 83.3);
  assert.match(gmById('blm-only-verified').scoreTooltip.global, /verified/);
  assert.match(gmById('blm-only-verified').scoreTooltip.global, /BenchLM\.ai/);

  // Sloppy displayName must NOT match text-only entry even when BenchLM lacks Omni
  const noOmniSnap = srv.buildBenchmarksSnapshot({
    modelsFull: [{ model_id: 'nemotron-3-nano-30b-a3b', name: 'Nemotron 3 Nano (30B A3B)', organization: 'NVIDIA' }],
    compactIndexes: { general: { models: [{ model_id: 'nemotron-3-nano-30b-a3b', model_name: 'Nemotron 3 Nano', conservative: 40 }] } },
  });
  const noOmniMatch = srv.matchModelsWithBenchmarks([
    { platform: 'openrouter', modelId: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', displayName: 'Nemotron 3 Nano 30B Reasoning (free)' },
  ], noOmniSnap);
  assert.equal(noOmniMatch.models[0].matched, false);
  console.log('[OK] Normalizer guards (GGUF/quant, omni capability) and BenchLM EXTENDED OLS fill-gaps verified');

  // 3a. Verify Point 1 read-only telemetry helpers (catalogStatus, quotaState, cacheStatus, disabledModels)
  const catSt = srv.computeCatalogStatus(db);
  assert.equal(catSt.tier, 'live');
  assert.equal(catSt.version, '2026.12.27.59a5031a');
  assert.ok(catSt.lastSyncMs > 0);
  assert.equal(catSt.lastError, null);

  const qs = srv.computeQuotaState(db, liveNowMs);
  assert.equal(qs.totalEntries, 4);
  assert.equal(qs.activeEntries, 2);
  assert.equal(qs.warningCount, 2);
  assert.equal(qs.staleCount, 1);
  assert.equal(qs.unknownCount, 1);
  const groqQs = qs.entries.find((e) => e.platform === 'groq');
  assert.equal(groqQs.keyLabel, 'q1');
  assert.equal(groqQs.remainingPct, 15);
  assert.equal(groqQs.warning, 'low_balance');
  const cbQs = qs.entries.find((e) => e.platform === 'cerebras');
  assert.equal(cbQs.recentRequests, 4);
  assert.equal(cbQs.ratePerMin, 0.4);
  assert.equal(cbQs.status, 'forecast');
  assert.equal(cbQs.warning, 'exhausting_soon');
  assert.ok(cbQs.estimatedExhaustionAt != null);
  const snQs = qs.entries.find((e) => e.platform === 'sambanova');
  assert.equal(snQs.stale, true);
  assert.equal(snQs.unavailableReason, 'stale_observation');
  const ggQs = qs.entries.find((e) => e.platform === 'google');
  assert.equal(ggQs.unavailableReason, 'quota_not_reported');

  // 3b. Verify computeLimitsInventory: ALL providers listed (active/disabled/missing) & dropdown ONLY servable active models
  const limDb = new DatabaseSync(':memory:');
  limDb.exec(`
    CREATE TABLE api_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, label TEXT, status TEXT DEFAULT 'healthy', enabled INTEGER DEFAULT 1);
    CREATE TABLE models (
      id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, model_id TEXT, display_name TEXT,
      monthly_token_budget TEXT DEFAULT '', size_label TEXT DEFAULT '',
      rpm_limit INTEGER, rpd_limit INTEGER, tpm_limit INTEGER, tpd_limit INTEGER,
      context_window INTEGER, supports_tools INTEGER DEFAULT 0, supports_vision INTEGER DEFAULT 0,
      enabled INTEGER DEFAULT 1
    );
    CREATE TABLE fallback_config (model_db_id INTEGER PRIMARY KEY, priority INTEGER, enabled INTEGER);
    CREATE TABLE catalog_model_tombstones (kind TEXT DEFAULT 'chat', platform TEXT, model_id TEXT, source TEXT);
    INSERT INTO api_keys (platform, label, status, enabled) VALUES
      ('alpha', 'a1', 'healthy', 1),
      ('beta', 'b1', 'healthy', 0),
      ('gamma', 'g1', 'invalid', 1);
    INSERT INTO models (platform, model_id, display_name, rpm_limit, enabled) VALUES
      ('alpha', 'alpha-active-ok', 'Alpha Active OK', 15, 1),
      ('alpha', 'alpha-off-chain', 'Alpha Off Chain', NULL, 1),
      ('alpha', 'alpha-eol-retired', 'Alpha EOL Retired', NULL, 1),
      ('beta', 'beta-disabled-key', 'Beta Disabled Key', NULL, 1),
      ('gamma', 'gamma-invalid-key', 'Gamma Invalid Key', NULL, 1),
      ('delta', 'delta-no-key', 'Delta No Key', NULL, 1);
    INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES
      (1, 10, 1),
      (2, 20, 0),
      (3, 30, 1),
      (4, 40, 1),
      (5, 50, 1),
      (6, 60, 1);
    INSERT INTO catalog_model_tombstones (kind, platform, model_id, source) VALUES
      ('chat', 'alpha', 'alpha-eol-retired', 'upstream_eol');
  `);
  const limInv = srv.computeLimitsInventory(limDb, {});
  assert.deepEqual(
    limInv.providers.map((p) => `${p.platform}:${p.keyStatus}`),
    ['alpha:active', 'beta:disabled', 'gamma:disabled', 'delta:missing'],
    'Expected ALL providers sorted active -> disabled -> missing',
  );
  assert.deepEqual(
    limInv.modelsForDropdown,
    ['alpha-active-ok'],
    'Expected extractor dropdown to include ONLY active, in-chain, non-retired models with valid enabled key',
  );
  assert.equal(limInv.summary.totalProviders, 4);
  assert.equal(limInv.summary.activeKeyProviders, 1);
  assert.equal(limInv.summary.disabledKeyProviders, 2);
  assert.equal(limInv.summary.missingKeyProviders, 1);
  assert.equal(limInv.summary.totalModels, 6);
  assert.equal(limInv.summary.missingLimitsModels, 5);
  assert.equal(limInv.summary.dropdownModelsCount, 1);
  assert.equal(limInv.providers[0].models.find((m) => m.modelId === 'alpha-off-chain').inChain, false);
  assert.equal(limInv.providers[0].models.find((m) => m.modelId === 'alpha-eol-retired').isRetired, true);
  limDb.close();
  console.log('[OK] computeLimitsInventory (all providers + strict extractor dropdown) verified');

  const cs = srv.computeCacheStatus(db, liveNowMs);
  assert.equal(cs.available, true);
  assert.equal(cs.totalEntries, 2);
  assert.equal(cs.activeEntries, 1);
  assert.equal(cs.expiredEntries, 1);
  assert.equal(cs.totalHits, 4);
  assert.equal(cs.savedPromptTokens, 3500);
  assert.equal(cs.savedCompletionTokens, 850);
  assert.equal(cs.savedTotalTokens, 4350);
  assert.equal(cs.topModels[0].modelId, 'gpt-oss-20b');
  assert.equal(JSON.stringify(cs).includes('do-not-expose'), false, 'body_json must never leak in cacheStatus');

  const dm = srv.computeDisabledModels(db);
  assert.equal(dm.total, 3);
  assert.deepEqual(dm.counts, { retiredUpstream: 1, catalogDisabled: 1, userDeleted: 1 });
  assert.equal(dm.items[0].category, 'retiredUpstream');
  assert.equal(dm.items[0].reason, 'HTTP 410: model retired by Google');
  assert.equal(dm.items[0].catalogAck, true);
  assert.equal(dm.items[1].category, 'catalogDisabled');
  assert.equal(dm.items[1].reason, null);
  assert.equal(dm.items[2].category, 'userDeleted');

  // Legacy tombstone table without source/reason/catalog_ack columns must work cleanly
  const legacyDb = new DatabaseSync(':memory:');
  legacyDb.exec(`
    CREATE TABLE models (id INTEGER PRIMARY KEY, platform TEXT, model_id TEXT, enabled INTEGER);
    CREATE TABLE catalog_model_tombstones (kind TEXT, platform TEXT, model_id TEXT, created_at TEXT);
    INSERT INTO catalog_model_tombstones VALUES ('chat', 'groq', 'legacy-gone', '2026-01-01 00:00:00');
  `);
  const legacyDm = srv.computeDisabledModels(legacyDb);
  assert.equal(legacyDm.total, 1);
  assert.equal(legacyDm.items[0].category, 'userDeleted');
  legacyDb.close();
  console.log('[OK] Point 1 read-only helpers (catalogStatus, quotaState, cacheStatus, disabledModels & legacy schema) verified');

  // 3a-bis. Verify computeLimitsInventory & sanitizeModelPatchPayload
  assert.deepEqual(
    srv.sanitizeModelPatchPayload({ rpmLimit: 10, rpdLimit: 100, tpmLimit: null, contextWindow: 1048576, supportsTools: true, supportsVision: false }).patch,
    { rpmLimit: 10, rpdLimit: 100, tpmLimit: null, contextWindow: 1048576, supportsTools: true, supportsVision: false },
  );
  assert.deepEqual(srv.sanitizeModelPatchPayload({ monthlyTokenBudget: '~30M' }), { patch: { monthlyTokenBudget: '~30M' } });
  assert.deepEqual(srv.sanitizeModelPatchPayload({ monthlyTokenBudget: '500K/day' }), { patch: { monthlyTokenBudget: '500K/day' } });
  assert.deepEqual(srv.sanitizeModelPatchPayload({ monthlyTokenBudget: '' }), { patch: { monthlyTokenBudget: '' } });
  assert.deepEqual(srv.sanitizeModelPatchPayload({ monthlyTokenBudget: 'unlimited' }), { patch: { monthlyTokenBudget: 'unlimited' } });
  assert.deepEqual(srv.sanitizeModelPatchPayload({ monthlyTokenBudget: ' ~3M ' }), { patch: { monthlyTokenBudget: '~3M' } });
  assert.deepEqual(srv.sanitizeModelPatchPayload({ monthlyTokenBudget: '30000000' }), { patch: { monthlyTokenBudget: '30M' } });
  assert.deepEqual(srv.sanitizeModelPatchPayload({ monthlyTokenBudget: '500000' }), { patch: { monthlyTokenBudget: '500K' } });
  assert.ok(srv.sanitizeModelPatchPayload({ monthlyTokenBudget: null }).error, 'null monthlyTokenBudget must be rejected');
  assert.ok(srv.sanitizeModelPatchPayload({ monthlyTokenBudget: 30000000 }).error, 'numeric monthlyTokenBudget must be rejected');
  assert.ok(srv.sanitizeModelPatchPayload({ monthlyTokenBudget: '0' }).error, '"0" monthlyTokenBudget must be rejected');
  assert.ok(srv.sanitizeModelPatchPayload({ monthlyTokenBudget: 'x'.repeat(81) }).error, 'monthlyTokenBudget >80 chars must be rejected');
  assert.ok(srv.sanitizeModelPatchPayload({ monthlyTokenBudget: '~3M\n' + 'bad' }).error, 'control chars in monthlyTokenBudget must be rejected');
  assert.ok(srv.sanitizeModelPatchPayload({ rpmLimit: -5 }).error);
  assert.ok(srv.sanitizeModelPatchPayload({ intelligenceRank: 1 }).error);
  const invDb = new DatabaseSync(':memory:');
  invDb.exec(`
    CREATE TABLE api_keys (id INTEGER PRIMARY KEY, platform TEXT, enabled INTEGER);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE models (id INTEGER PRIMARY KEY, platform TEXT, model_id TEXT, display_name TEXT, size_label TEXT, monthly_token_budget TEXT, rpm_limit INTEGER, rpd_limit INTEGER, tpm_limit INTEGER, tpd_limit INTEGER, context_window INTEGER, supports_tools INTEGER, supports_vision INTEGER, source TEXT DEFAULT 'catalog', key_id INTEGER, enabled INTEGER);
    CREATE TABLE model_overrides (platform TEXT NOT NULL, model_id TEXT NOT NULL, overrides_json TEXT NOT NULL, PRIMARY KEY (platform, model_id));
    INSERT INTO api_keys VALUES (1, 'google', 1);
    INSERT INTO settings VALUES ('catalog_applied_json', '{"models":[{"platform":"google","modelId":"gemini-3-legacy-ov","monthlyTokenBudget":"~3M","rpdLimit":20}]}');
    INSERT INTO models VALUES (10, 'google', 'gemini-3.1-flash-lite', 'Gemini 3.1 Flash-Lite', 'Large', 'Free tier dev note', 15, 500, 250000, NULL, 1048576, 1, 1, 'catalog', NULL, 1);
    INSERT INTO models VALUES (11, 'google', 'gemini-3-legacy-ov', 'Gemini 3 Legacy OV', 'Large', '~50M', 10, 20, 250000, NULL, 1048576, 1, 1, 'catalog', NULL, 1);
    INSERT INTO models VALUES (12, 'google', 'my-user-model', 'My User Model', 'Small', '~10M', 10, 100, NULL, NULL, 128000, 1, 0, 'user', NULL, 1);
    INSERT INTO models VALUES (13, 'custom', 'my-custom-model', 'My Custom Model', 'Small', '~20M', 10, 100, NULL, NULL, 128000, 1, 0, 'catalog', 99, 1);
    INSERT INTO model_overrides VALUES ('google', 'gemini-3.1-flash-lite', '{"rpdLimit":500,"monthlyTokenBudget":"~30M","catalogDefaults":{"rpdLimit":1000,"monthlyTokenBudget":"~3M"}}');
    INSERT INTO model_overrides VALUES ('google', 'gemini-3-legacy-ov', '{"monthlyTokenBudget":"~50M"}');
  `);
  const inv = srv.computeLimitsInventory(invDb, { google: { url: 'https://ai.google.dev/gemini-api/docs/rate-limits.md', updatedAt: '2026-12-28T00:00:00Z' } });
  const googleInv = inv.providers.find((p) => p.platform === 'google');
  assert.ok(googleInv);
  assert.equal(googleInv.overrideCount, 2);
  assert.equal(googleInv.savedUrl, 'https://ai.google.dev/gemini-api/docs/rate-limits.md');
  const liteModel = googleInv.models.find((m) => m.modelId === 'gemini-3.1-flash-lite');
  assert.equal(liteModel.monthlyTokenBudget, 'Free tier dev note');
  assert.equal(liteModel.isCatalogManaged, true);
  assert.deepEqual(liteModel.resettableFields, ['rpdLimit', 'monthlyTokenBudget']);
  assert.equal(liteModel.catalogDefaults.rpdLimit, 1000);
  assert.equal(liteModel.catalogDefaults.monthlyTokenBudget, '~3M');
  const legacyOvModel = googleInv.models.find((m) => m.modelId === 'gemini-3-legacy-ov');
  assert.equal(legacyOvModel.isCatalogManaged, true);
  assert.deepEqual(legacyOvModel.resettableFields, ['monthlyTokenBudget']);
  assert.equal(legacyOvModel.catalogDefaults.monthlyTokenBudget, '~3M', 'Must fall back to catalog_applied_json when catalogDefaults is absent');
  const userModel = googleInv.models.find((m) => m.modelId === 'my-user-model');
  assert.equal(userModel.isCatalogManaged, false);
  const customProvInv = inv.providers.find((p) => p.platform === 'custom' || p.isCustom);
  assert.equal(customProvInv.models[0].isCatalogManaged, false);
  invDb.close();
  console.log('[OK] Sync Limiti inventory, override defaults/reset metadata, and patch sanitizer verified');

  db.close();

  // 3b. Verify provider-wide daily_request_cap / daily_token_cap (per-key override, defaults, UTC boundary, partial cap)
  const capDbPath = path.join(tmpDir, 'daily_caps.db');
  const capDb = new DatabaseSync(capDbPath);
  capDb.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE profiles (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);
    CREATE TABLE models (
      id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, model_id TEXT, display_name TEXT,
      monthly_token_budget TEXT DEFAULT '', intelligence_rank INTEGER DEFAULT 999, size_label TEXT DEFAULT '',
      rpm_limit INTEGER, rpd_limit INTEGER, tpm_limit INTEGER, tpd_limit INTEGER,
      endpoint_scope TEXT DEFAULT '', enabled INTEGER DEFAULT 1
    );
    CREATE TABLE model_overrides (
      platform TEXT NOT NULL, model_id TEXT NOT NULL, overrides_json TEXT NOT NULL,
      PRIMARY KEY (platform, model_id)
    );
    CREATE TABLE fallback_config (model_db_id INTEGER PRIMARY KEY, priority INTEGER, enabled INTEGER);
    CREATE TABLE api_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, label TEXT, status TEXT DEFAULT 'healthy',
      enabled INTEGER DEFAULT 1, daily_request_cap INTEGER NOT NULL DEFAULT 0, daily_token_cap INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE model_monthly_usage (platform TEXT, model_id TEXT, month TEXT, tokens INTEGER);
    CREATE TABLE rate_limit_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, model_id TEXT, key_id INTEGER, kind TEXT, tokens INTEGER, created_at_ms INTEGER);

    INSERT INTO api_keys (platform, label, status, enabled, daily_request_cap, daily_token_cap) VALUES
      ('openrouter', 'or1', 'healthy', 1, 50, 0),
      ('openrouter', 'or2', 'healthy', 1, 0, 0),
      ('navy', 'nv1', 'healthy', 1, 0, 0),
      ('groq', 'gq1', 'healthy', 1, 0, 100000),
      ('cerebras', 'cb1', 'healthy', 1, 500, 0),
      ('cerebras', 'cb2', 'healthy', 1, 0, 0);

    INSERT INTO models (platform, model_id, display_name, monthly_token_budget, intelligence_rank, size_label, rpm_limit, rpd_limit, tpm_limit, tpd_limit, enabled) VALUES
      ('openrouter', 'model-a:free', 'OR A', '', 10, 'Medium', 20, 1000, 10000, NULL, 1),
      ('openrouter', 'model-b:free', 'OR B', '', 11, 'Medium', 20, 1000, 10000, NULL, 1),
      ('navy', 'navy-model', 'Navy', '', 12, 'Medium', 20, NULL, 10000, 1000000, 1),
      ('groq', 'groq-model', 'Groq', '', 13, 'Medium', 30, 14400, 8000, 200000, 1),
      ('cerebras', 'cb-model', 'Cerebras', '', 14, 'Medium', 30, 2000, 60000, NULL, 1);

    INSERT INTO fallback_config (model_db_id, priority, enabled) SELECT id, id * 10, 1 FROM models;
  `);

  const utcTestNow = Date.UTC(2026, 11, 26, 12, 0, 0);
  const beforeUtcMidnight = Date.UTC(2026, 11, 25, 23, 50, 0);
  const afterUtcMidnight = Date.UTC(2026, 11, 26, 1, 0, 0);
  capDb.prepare(`INSERT INTO rate_limit_usage (platform, model_id, key_id, kind, tokens, created_at_ms) VALUES ('openrouter', 'model-a:free', 1, 'request', 1, ?)`).run(beforeUtcMidnight);
  capDb.prepare(`INSERT INTO rate_limit_usage (platform, model_id, key_id, kind, tokens, created_at_ms) VALUES ('openrouter', 'model-a:free', 1, 'request', 1, ?)`).run(afterUtcMidnight);
  capDb.prepare(`INSERT INTO rate_limit_usage (platform, model_id, key_id, kind, tokens, created_at_ms) VALUES ('groq', 'groq-model', 4, 'tokens', 25000, ?)`).run(beforeUtcMidnight);
  capDb.prepare(`INSERT INTO rate_limit_usage (platform, model_id, key_id, kind, tokens, created_at_ms) VALUES ('groq', 'groq-model', 4, 'tokens', 40000, ?)`).run(afterUtcMidnight);
  capDb.prepare(`INSERT INTO rate_limit_usage (platform, model_id, key_id, kind, tokens, created_at_ms) VALUES ('navy', 'navy-model', 3, 'tokens', 50000, ?)`).run(afterUtcMidnight);

  const capRes = srv.computeTokenUsage(capDb, utcTestNow);
  const pByName = (name) => capRes.providers.find((p) => p.platform === name);
  // OpenRouter: key1 override 50 + key2 default 1000 = 1050 (beats shared pool 1000 * 2 = 2000), uses UTC midnight count (1, not 2)
  assert.equal(pByName('openrouter').dailyRequestCap, 1050);
  assert.equal(pByName('openrouter').dailyRequestCapSource, 'key');
  assert.equal(pByName('openrouter').dailyRequestCapApplied, true);
  assert.equal(pByName('openrouter').rpdLimit, 1050);
  assert.equal(pByName('openrouter').rpdUsed, 1);
  assert.equal(pByName('openrouter').rpdRemaining, 1049);
  // Navy: default 150,000 clamps model tpd_limit 1,000,000
  assert.equal(pByName('navy').dailyTokenCap, 150_000);
  assert.equal(pByName('navy').dailyTokenCapSource, 'default');
  assert.equal(pByName('navy').dailyTokenCapApplied, true);
  assert.equal(pByName('navy').tpdLimit, 150_000);
  assert.equal(pByName('navy').tpdUsed, 50_000);
  assert.equal(pByName('navy').tpdRemaining, 100_000);
  // Groq: key override 100,000 clamps model tpd_limit 200,000, uses UTC midnight tokens (40,000, not 65,000)
  assert.equal(pByName('groq').dailyTokenCap, 100_000);
  assert.equal(pByName('groq').dailyTokenCapSource, 'key');
  assert.equal(pByName('groq').dailyTokenCapApplied, true);
  assert.equal(pByName('groq').dailyTokenBudget, 100_000);
  assert.equal(pByName('groq').tpdUsed, 40_000);
  assert.equal(pByName('groq').dailyTokenRemaining, 60_000);
  // Totals match clamped providers (navy 150k + groq 100k = 250k)
  assert.equal(capRes.daily.totalDailyTokenBudget, 250_000);
  assert.equal(capRes.daily.totalDailyTokenRemaining, 160_000);
  assert.equal(capRes.daily.totalDailyTokenUsedCapped, 90_000);
  // Cerebras: partial per-key cap on platform without default does NOT clamp uncapped key
  assert.equal(pByName('cerebras').dailyRequestCapApplied, false);
  assert.equal(pByName('cerebras').rpdLimit, 4000);
  assert.deepEqual(pByName('cerebras').partialDailyRequestCap, { cappedKeys: 1, totalKeys: 2, capSum: 500 });
  capDb.close();
  console.log('[OK] Provider daily_request_cap / daily_token_cap (override, default, UTC boundary, partial) verified');

  console.log('[OK] Token usage, analytics error exclusion, TTFB, dynamic normalization & maker detection verified');

  // 4. Live local HTTP integration check
  const benchCachePath = path.join(tmpDir, 'benchmarks-cache.json');
  fs.writeFileSync(benchCachePath, JSON.stringify(mockSnap), 'utf8');

  const testPort = 34570;
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: {
      ...process.env,
      PORT: String(testPort),
      DB_PATH: dbPath,
      FALLBACK_CONFIG_PATH: path.join(tmpDir, 'fallback-config.json'),
      BENCHMARKS_CACHE_PATH: benchCachePath,
      CONSOLE_PASSWORD: 'test-password-123',
      SESSION_SECRET: 'test-secret-key',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Server startup timeout')), 5000);
    child.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('Server avviato')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error('Server exited prematurely with ' + code));
    });
  });

  try {
    const base = `http://127.0.0.1:${testPort}`;

    // Basic public/error HTTP routes
    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    const rootRes = await fetch(`${base}/`);
    assert.equal(rootRes.status, 200);
    assert.match(rootRes.headers.get('content-type') || '', /text\/html/i);

    // Malformed Host header -> 400 without crashing server
    const malformedHostStatus = await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: testPort });
      let raw = '';
      sock.on('connect', () => {
        sock.write('GET /api/health HTTP/1.1\r\nHost: bad host:with space\r\nConnection: close\r\n\r\n');
      });
      sock.on('data', (chunk) => { raw += chunk.toString('utf8'); });
      sock.on('end', () => {
        const m = raw.match(/^HTTP\/1\.[01]\s+(\d{3})/);
        resolve(m ? Number(m[1]) : 0);
      });
      sock.on('error', reject);
    });
    assert.equal(malformedHostStatus, 400, 'Malformed Host header must return 400');
    const healthAfterBadHost = await fetch(`${base}/api/health`);
    assert.equal(healthAfterBadHost.status, 200, 'Server must stay alive after malformed Host header');

    // /api/auth/me unauthenticated & tampered token
    const meUnauth = await fetch(`${base}/api/auth/me`);
    const meUnauthJson = await meUnauth.json();
    assert.equal(meUnauthJson.authenticated, false);
    const meTampered = await fetch(`${base}/api/auth/me`, {
      headers: { Authorization: 'Bearer tampered.token.value' },
    });
    const meTamperedJson = await meTampered.json();
    assert.equal(meTamperedJson.authenticated, false);
    const authMeUnauthStatus = meUnauth.status;
    const authMeTamperedStatus = meTampered.status;

    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@test.local', password: 'test-password-123' }),
    });
    const { token } = await loginRes.json();

    const meAuth = await fetch(`${base}/api/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(meAuth.status, 200);
    assert.equal((await meAuth.json()).authenticated, true);

    const notFoundRes = await fetch(`${base}/nonexistent-route`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(notFoundRes.status, 404);

    // GET /api/config & POST /api/config clamping
    const cfgGet = await fetch(`${base}/api/config`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(cfgGet.status, 200);
    const cfgPost = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxWaitSeconds: 999, maxInPlaceWaits: 99 }),
    });
    assert.equal(cfgPost.status, 200);
    const cfgPostJson = await cfgPost.json();
    assert.equal(cfgPostJson.config.maxWaitSeconds, 60, 'maxWaitSeconds must clamp to 60');
    assert.equal(cfgPostJson.config.maxInPlaceWaits, 10, 'maxInPlaceWaits must clamp to 10');

    // POST /api/admin/limits/propose warning when REST Admin is disconnected
    const discPropRes = await fetch(`${base}/api/admin/limits/propose`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'groq', pastedText: 'gpt-oss-20b | 10 | 100 | 8K | 200K' }),
    });
    assert.equal(discPropRes.status, 200);
    const discPropJson = await discPropRes.json();
    assert.ok(
      Array.isArray(discPropJson.warnings) && discPropJson.warnings.some((w) => /REST Admin non connessa/i.test(w)),
      'POST /api/admin/limits/propose must emit warning when REST Admin is disconnected',
    );

    const dbRes7d = await fetch(`${base}/api/database?range=7d&tzOffset=60`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(dbRes7d.status, 200);
    const dbJson7d = await dbRes7d.json();
    assert.equal(dbJson7d.analytics.summary.avgLatencyMs, expectedOkLat);
    assert.equal(dbJson7d.analytics.summary.avgTtfbMs, expectedOkTtfb);
    assert.equal(dbJson7d.catalogStatus.tier, 'live');
    assert.equal(dbJson7d.quotaState.totalEntries, 4);
    assert.equal(dbJson7d.cacheStatus.activeEntries, 1);
    assert.equal(dbJson7d.disabledModels.total, 3);
    assert.equal(dbJson7d.tokenUsage.models.some((m) => m.modelId === 'gemini-1.5-flash-eol' || m.modelId === 'disabled-cat-model:free'), false, 'Disabled/retired models must not leak into tokenUsage');

    const benchRes = await fetch(`${base}/api/benchmarks`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(benchRes.status, 200);
    const benchJson = await benchRes.json();
    assert.equal(benchJson.summary.withKey, 6);
    assert.equal(benchJson.summary.inChainCount, 5);
    assert.equal(benchJson.models.some((m) => m.modelId === 'gemini-1.5-flash-eol' || m.modelId === 'disabled-cat-model:free'), false, 'Disabled/retired models must not leak into /api/benchmarks');
    assert.equal(benchJson.models.find((m) => m.modelId === 'gpt-oss-20b').avgLatencyMs, 420);
    assert.equal(benchJson.models.find((m) => m.modelId === 'gpt-oss-20b').avgTtfbMs, 180);
    assert.equal(benchJson.models.find((m) => m.modelId === 'gemini-2.5-flash').avgTtfbMs, 260);

    // Invalid password -> 401 and rate-limit -> 429 after 10 failures (isolated IP & email at end)
    for (let i = 1; i <= 10; i++) {
      const failRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.77' },
        body: JSON.stringify({ email: 'rl-test@test.local', password: 'wrong-password' }),
      });
      assert.equal(failRes.status, 401, `Attempt ${i} with invalid password should return 401`);
    }
    const rlRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.77' },
      body: JSON.stringify({ email: 'rl-test@test.local', password: 'wrong-password' }),
    });
    assert.equal(rlRes.status, 429, '11th failed login attempt must return 429');
    console.log('[OK] End-to-end HTTP routes, config clamping, malformed Host, login rate-limit, /api/database and /api/benchmarks verified');
  } finally {
    await new Promise((resolve) => {
      child.once('exit', resolve);
      child.kill();
      setTimeout(resolve, 1000);
    });
  }

  // 5. End-to-end REST Admin Bridge test against a mock FreeLLMAPI Admin server
  const adminDbPath = path.join(tmpDir, 'admin_bridge.db');
  const adminDb = new DatabaseSync(adminDbPath);
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync('admin-secret-pw', salt, 64);
  const pwHash = `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
  adminDb.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE, password_hash TEXT);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE profiles (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);
    CREATE TABLE models (
      id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, model_id TEXT, display_name TEXT,
      monthly_token_budget TEXT DEFAULT '', intelligence_rank INTEGER DEFAULT 999, size_label TEXT DEFAULT '',
      rpm_limit INTEGER, rpd_limit INTEGER, tpm_limit INTEGER, tpd_limit INTEGER,
      endpoint_scope TEXT DEFAULT '', key_id INTEGER, enabled INTEGER DEFAULT 1
    );
    CREATE TABLE model_overrides (
      platform TEXT NOT NULL, model_id TEXT NOT NULL, overrides_json TEXT NOT NULL,
      PRIMARY KEY (platform, model_id)
    );
    CREATE TABLE fallback_config (model_db_id INTEGER PRIMARY KEY, priority INTEGER, enabled INTEGER);
    CREATE TABLE api_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, label TEXT, group_label TEXT, base_url TEXT, status TEXT DEFAULT 'healthy', enabled INTEGER DEFAULT 1, last_checked_at TEXT);
    CREATE TABLE model_monthly_usage (platform TEXT, model_id TEXT, month TEXT, tokens INTEGER);
    CREATE TABLE rate_limit_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, model_id TEXT, key_id INTEGER, kind TEXT, tokens INTEGER, created_at_ms INTEGER);
    CREATE TABLE requests (id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, model_id TEXT, input_tokens INTEGER, output_tokens INTEGER, latency_ms INTEGER, ttfb_ms INTEGER, status TEXT DEFAULT 'success', error TEXT, caller TEXT, success INTEGER DEFAULT 1, created_at TEXT);
    CREATE TABLE request_attempts (id INTEGER PRIMARY KEY AUTOINCREMENT, request_id INTEGER NOT NULL, ordinal INTEGER NOT NULL, platform TEXT NOT NULL, model_id TEXT NOT NULL, key_ordinal INTEGER NOT NULL DEFAULT 1, outcome TEXT NOT NULL, start_offset_ms INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE response_cache (cache_key TEXT PRIMARY KEY, body_json TEXT NOT NULL, platform TEXT NOT NULL, model_id TEXT NOT NULL, key_id INTEGER, prompt_tokens INTEGER NOT NULL, completion_tokens INTEGER NOT NULL, hit_count INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL, last_hit_at_ms INTEGER, expires_at_ms INTEGER NOT NULL);
    CREATE TABLE provider_quota_state (platform TEXT NOT NULL, key_id INTEGER NOT NULL, quota_pool_key TEXT NOT NULL, metric TEXT NOT NULL, limit_value INTEGER, remaining_value INTEGER, reset_at TEXT, reset_strategy TEXT NOT NULL DEFAULT 'unknown', source TEXT NOT NULL DEFAULT 'probe', confidence REAL NOT NULL DEFAULT 0, notes TEXT, observed_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (platform, key_id, quota_pool_key, metric));
    INSERT INTO api_keys (platform, label, group_label, base_url, status, enabled) VALUES
      ('groq', 'gq-main', NULL, NULL, 'healthy', 1),
      ('custom', 'inc-1', 'Inception Labs', 'https://api.inceptionlabs.ai/v1', 'healthy', 1);
    INSERT INTO models (platform, model_id, display_name, monthly_token_budget, intelligence_rank, size_label, endpoint_scope, key_id, enabled) VALUES
      ('groq', 'gpt-oss-20b', 'GPT-OSS 20B', '~6M', 10, 'Medium', '', NULL, 1),
      ('openrouter', 'particle-ai/particle-1:free', 'Particle 1 (free)', '', 50, 'Medium', '', NULL, 0),
      ('custom', 'mercury-2', 'Mercury 2', '', 20, 'Medium', 'https://api.inceptionlabs.ai/v1', 2, 1);
    INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (1, 10, 1);
  `);
  adminDb.prepare(`INSERT INTO users (email, password_hash) VALUES (?, ?)`).run('op@test.local', pwHash);
  adminDb.close();

  const mockAdminLog = [];
  let mockCacheEnabled = false;
  let mockLoggedOut = false;
  const mockAdminToken = 'flm_mock_session_secret_token_999';
  const mockAdminSrv = http.createServer((req, res) => {
    const send = (st, obj) => { res.writeHead(st, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      mockAdminLog.push(`${req.method} ${req.url}`);
      if (req.method === 'POST' && req.url === '/api/auth/login') {
        const p = JSON.parse(body || '{}');
        if (p.email === 'op@test.local' && p.password === 'admin-secret-pw') return send(200, { token: mockAdminToken, email: p.email });
        return send(401, { error: { message: 'Invalid credentials' } });
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        if (req.headers.authorization !== 'Bearer flm_unified_secret_key_never_leak') {
          return send(401, { error: { message: 'Invalid unified key' } });
        }
        const p = JSON.parse(body || '{}');
        assert.match(p.messages[0].content, /FREE TIER/i, 'Extraction system prompt must be in English');
        assert.equal(p.max_tokens, undefined, 'Extraction must omit fixed max_tokens so reasoning models do not hit finish_reason=length');
        assert.equal(p.temperature, undefined, 'Extraction must omit temperature so FreeLLMAPI/provider defaults apply');
        return send(200, {
          model: 'gemini-flash-lite-latest',
          choices: [{ message: { content: JSON.stringify({ proposals: [{ modelId: 'gpt-oss-20b', rpmLimit: 10, rpdLimit: 100, tpmLimit: 8000, tpdLimit: 200000, contextWindow: 131072, supportsTools: true, supportsVision: false, tierFound: 'free', scope: 'per_model', sourceUrl: null, quote: 'gpt-oss-20b | 10 | 100 | 8K | 200K', warning: null }] }) } }],
        });
      }
      if (req.headers.authorization !== `Bearer ${mockAdminToken}`) {
        return send(401, { error: { message: 'Authentication required' } });
      }
      if (req.method === 'POST' && req.url === '/api/auth/logout') {
        mockLoggedOut = true;
        return send(200, { success: true });
      }
      if (req.method === 'GET' && req.url === '/api/cache/stats') {
        return send(200, { enabled: mockCacheEnabled, ttlSeconds: 3600, maxEntries: 5000, maxTemperature: 1, entries: 4, totalHits: 9, estimatedRequestsSaved: 9, savedPromptTokens: 2000, savedCompletionTokens: 500, savedTokens: 2500, lookupHits: 9, lookupMisses: 3, hitRate: 0.75 });
      }
      if (req.method === 'PUT' && req.url === '/api/cache/config') {
        mockCacheEnabled = Boolean(JSON.parse(body || '{}').enabled);
        return send(200, { enabled: mockCacheEnabled });
      }
      if (req.method === 'DELETE' && req.url === '/api/cache') {
        return send(200, { cleared: 4 });
      }
      if (req.method === 'GET' && req.url === '/api/fallback/quota-forecast') {
        return send(200, {
          generatedAt: new Date().toISOString(), observationWindowMinutes: 10, minimumRequests: 3,
          pools: [
            { platform: 'agnes', pool: 'agnes::agnes-3.0-flash', limit: null, remaining: null, remainingPct: null, observedAt: null, resetAt: null, recentRequestCount: 2, ratePerMin: 0.2, estimatedExhaustionAt: null, unavailableReason: 'quota_not_reported', status: 'unknown', warning: null },
          ],
        });
      }
      if (req.method === 'PATCH' && req.url === '/api/models/2') {
        return send(200, { success: true, id: 2 });
      }
      if (req.method === 'PATCH' && req.url === '/api/models/1') {
        return send(200, { success: true, id: 1, body: JSON.parse(body || '{}') });
      }
      if (req.method === 'GET' && req.url === '/api/settings/api-key') {
        return send(200, { apiKey: 'flm_unified_secret_key_never_leak' });
      }
      if (req.method === 'GET' && req.url === '/api/decisions/models') {
        return send(200, [{ id: 9, platform: 'google', modelId: 'gemini-decision-1', displayName: 'Gemini Decision 1', enabled: true, healthyKeyCount: 1 }]);
      }
      if (req.method === 'POST' && req.url === '/api/decisions/try') {
        const p = JSON.parse(body || '{}');
        assert.ok(p.question && p.options.includes('solid_free_tier'));
        assert.ok(typeof p.state === 'string', 'Decision payload must include state string');
        assert.match(p.state, /"rpmLimit":10/, 'Decision state must contain proposed rpmLimit');
        assert.match(p.state, /"rpdLimit":100/, 'Decision state must contain proposed rpdLimit');
        assert.match(p.state, /"tpmLimit":8000/, 'Decision state must contain proposed tpmLimit');
        assert.match(p.state, /"tpdLimit":200000/, 'Decision state must contain proposed tpdLimit');
        assert.match(p.state, /"supportsTools":true/, 'Decision state must contain proposed supportsTools');
        assert.match(p.state, /"supportsVision":false/, 'Decision state must contain proposed supportsVision');
        return send(200, { model: 'gemini-decision-1', answers: { answer: { choice: 'solid_free_tier', confidence: 0.91 } } });
      }
      if (req.method === 'POST' && req.url === '/api/models/1/test') {
        return send(200, { success: true, modelId: 'gpt-oss-20b', latencyMs: 312 });
      }
      if (req.method === 'POST' && req.url === '/api/health/quota/1') {
        return send(200, { keyId: 1, recorded: true, quotaStates: [] });
      }
      send(404, { error: { message: 'Not found' } });
    });
  });

  await new Promise((r) => mockAdminSrv.listen(0, '127.0.0.1', r));
  const mockAdminPort = mockAdminSrv.address().port;
  const bridgePort = 34571;
  const bridgeChild = spawn(process.execPath, [SERVER_PATH], {
    env: {
      ...process.env,
      PORT: String(bridgePort),
      DB_PATH: adminDbPath,
      FALLBACK_CONFIG_PATH: path.join(tmpDir, 'bridge-fallback-config.json'),
      PROVIDER_SOURCES_PATH: path.join(tmpDir, 'bridge-provider-sources.json'),
      BENCHMARKS_CACHE_PATH: benchCachePath,
      FREELLMAPI_ADMIN_URL: `http://127.0.0.1:${mockAdminPort}`,
      CONSOLE_PASSWORD: '',
      SESSION_SECRET: 'bridge-test-secret',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Bridge server startup timeout')), 5000);
    bridgeChild.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('Server avviato')) { clearTimeout(timer); resolve(); }
    });
    bridgeChild.on('exit', (code) => { clearTimeout(timer); reject(new Error('Bridge exited ' + code)); });
  });

  try {
    const base = `http://127.0.0.1:${bridgePort}`;
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'op@test.local', password: 'admin-secret-pw' }),
    });
    assert.equal(loginRes.status, 200);
    const loginJson = await loginRes.json();
    assert.equal(loginJson.adminStatus.connected, true);
    assert.equal(JSON.stringify(loginJson).includes(mockAdminToken), false, 'FreeLLMAPI admin token must never leak to browser');
    const hdr = { Authorization: `Bearer ${loginJson.token}` };

    const dbRes = await fetch(`${base}/api/database`, { headers: hdr });
    assert.equal(dbRes.status, 200);
    const dbJson = await dbRes.json();
    assert.equal(dbJson.cacheStatus.live.enabled, false);
    assert.equal(dbJson.cacheStatus.live.hitRate, 0.75);
    assert.equal(dbJson.quotaState.source, 'rest_admin');
    assert.equal(dbJson.quotaState.entries.some((e) => e.platform === 'agnes' && e.recentRequests === 2), true, 'Agnes local-traffic pool must appear from quota-forecast');
    assert.equal(dbJson.disabledModels.items[0].modelDbId, 2);

    const cacheOnRes = await fetch(`${base}/api/admin/cache/config`, { method: 'PUT', headers: { ...hdr, 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true }) });
    assert.equal(cacheOnRes.status, 200);
    assert.equal((await cacheOnRes.json()).enabled, true);

    const clearRes = await fetch(`${base}/api/admin/cache`, { method: 'DELETE', headers: hdr });
    assert.equal(clearRes.status, 200);
    assert.equal((await clearRes.json()).cleared, 4);

    const enableRes = await fetch(`${base}/api/admin/models/2`, { method: 'PATCH', headers: { ...hdr, 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true }) });
    assert.equal(enableRes.status, 200);

    const testRes = await fetch(`${base}/api/admin/models/1/test`, { method: 'POST', headers: hdr });
    assert.equal(testRes.status, 200);
    assert.equal((await testRes.json()).latencyMs, 312);

    const pollRes = await fetch(`${base}/api/admin/quota/1/poll`, { method: 'POST', headers: hdr });
    assert.equal(pollRes.status, 200);
    assert.equal((await pollRes.json()).recorded, true);

    const benchRes = await fetch(`${base}/api/benchmarks`, { headers: hdr });
    const benchJson = await benchRes.json();
    assert.equal(benchJson.models[0].modelDbId, 1);

    // Sync Limiti routes: inventory, SSRF guard on URL save, Decision list, manual-paste propose + Decision check, and extended PATCH
    const limRes = await fetch(`${base}/api/limits`, { headers: hdr });
    assert.equal(limRes.status, 200);
    const limJson = await limRes.json();
    assert.equal(limJson.providers.some((p) => p.platform === 'groq'), true);

    const ssrfRes = await fetch(`${base}/api/limits/sources`, { method: 'PUT', headers: { ...hdr, 'Content-Type': 'application/json' }, body: JSON.stringify({ platform: 'groq', url: 'http://127.0.0.1:9999/secret' }) });
    assert.equal(ssrfRes.status, 400);

    const saveUrlRes = await fetch(`${base}/api/limits/sources`, { method: 'PUT', headers: { ...hdr, 'Content-Type': 'application/json' }, body: JSON.stringify({ platform: 'groq', url: 'https://console.groq.com/docs/rate-limits.md' }) });
    assert.equal(saveUrlRes.status, 200);

    // Multi-URL PUT /api/limits/sources tests
    const inceptionUrls = ['https://docs.inceptionlabs.ai/limits', 'https://docs.inceptionlabs.ai/models'];
    const saveMultiRes = await fetch(`${base}/api/limits/sources`, {
      method: 'PUT',
      headers: { ...hdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'custom:group:inception-labs', urls: inceptionUrls }),
    });
    assert.equal(saveMultiRes.status, 200);
    const limAfterMultiRes = await fetch(`${base}/api/limits`, { headers: hdr });
    assert.equal(limAfterMultiRes.status, 200);
    const limAfterMultiJson = await limAfterMultiRes.json();
    const incProv = limAfterMultiJson.providers.find((p) => p.platform === 'custom:group:inception-labs');
    assert.ok(incProv, 'Expected custom:group:inception-labs in GET /api/limits');
    assert.equal(incProv.savedUrls.length, 2, 'Expected 2 savedUrls for custom:group:inception-labs');
    assert.deepEqual(incProv.savedUrls, inceptionUrls);
    assert.equal(incProv.savedUrl, inceptionUrls[0], 'Expected savedUrl to equal first URL');

    const tooManyUrlsRes = await fetch(`${base}/api/limits/sources`, {
      method: 'PUT',
      headers: { ...hdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        platform: 'custom:group:inception-labs',
        urls: [
          'https://docs.inceptionlabs.ai/1',
          'https://docs.inceptionlabs.ai/2',
          'https://docs.inceptionlabs.ai/3',
          'https://docs.inceptionlabs.ai/4',
          'https://docs.inceptionlabs.ai/5',
          'https://docs.inceptionlabs.ai/6',
        ],
      }),
    });
    assert.equal(tooManyUrlsRes.status, 400, '6 URLs must return 400');

    const ssrfMultiRes = await fetch(`${base}/api/limits/sources`, {
      method: 'PUT',
      headers: { ...hdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        platform: 'custom:group:inception-labs',
        urls: ['https://docs.inceptionlabs.ai/limits', 'http://127.0.0.1:8080/internal'],
      }),
    });
    assert.equal(ssrfMultiRes.status, 400, 'SSRF URL inside urls array must return 400');

    // Save manualText independently while preserving existing savedUrls, and vice versa
    const saveUrlKeepTextRes = await fetch(`${base}/api/limits/sources`, {
      method: 'PUT',
      headers: { ...hdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        platform: 'custom:group:inception-labs',
        urls: ['https://docs.inceptionlabs.ai/limits'],
      }),
    });
    assert.equal(saveUrlKeepTextRes.status, 200);
    const saveTextRes = await fetch(`${base}/api/limits/sources`, {
      method: 'PUT',
      headers: { ...hdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        platform: 'custom:group:inception-labs',
        manualText: 'mercury-2 | 30 RPM | 200 RPD | 50K TPM',
      }),
    });
    assert.equal(saveTextRes.status, 200);
    const limWithTextJson = await (await fetch(`${base}/api/limits`, { headers: hdr })).json();
    const incProvWithText = limWithTextJson.providers.find((p) => p.platform === 'custom:group:inception-labs');
    assert.equal(incProvWithText.savedManualText, 'mercury-2 | 30 RPM | 200 RPD | 50K TPM');
    assert.deepEqual(incProvWithText.savedUrls, ['https://docs.inceptionlabs.ai/limits'], 'Saving manualText must preserve savedUrls');

    const tooLongTextRes = await fetch(`${base}/api/limits/sources`, {
      method: 'PUT',
      headers: { ...hdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'custom:group:inception-labs', manualText: 'x'.repeat(100_001) }),
    });
    assert.equal(tooLongTextRes.status, 400, 'manualText > 100k chars must return 400');

    const clearTextOnlyRes = await fetch(`${base}/api/limits/sources`, {
      method: 'PUT',
      headers: { ...hdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'custom:group:inception-labs', manualText: '' }),
    });
    assert.equal(clearTextOnlyRes.status, 200);
    const limAfterTextClear = await (await fetch(`${base}/api/limits`, { headers: hdr })).json();
    const incAfterTextClear = limAfterTextClear.providers.find((p) => p.platform === 'custom:group:inception-labs');
    assert.equal(incAfterTextClear.savedManualText, '');
    assert.deepEqual(incAfterTextClear.savedUrls, ['https://docs.inceptionlabs.ai/limits'], 'Clearing manualText must preserve savedUrls');

    const deleteMultiRes = await fetch(`${base}/api/limits/sources`, {
      method: 'PUT',
      headers: { ...hdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'custom:group:inception-labs', urls: [] }),
    });
    assert.equal(deleteMultiRes.status, 200, 'Empty urls array must delete saved entry');
    const limAfterDelJson = await (await fetch(`${base}/api/limits`, { headers: hdr })).json();
    const incProvAfterDel = limAfterDelJson.providers.find((p) => p.platform === 'custom:group:inception-labs');
    assert.deepEqual(incProvAfterDel.savedUrls, [], 'Expected savedUrls cleared after delete');
    assert.equal(incProvAfterDel.savedUrl, '', 'Expected savedUrl empty after delete');

    const decRes = await fetch(`${base}/api/admin/decisions/models`, { headers: hdr });
    assert.equal(decRes.status, 200);
    assert.equal((await decRes.json()).models[0].modelId, 'gemini-decision-1');

    const propRes = await fetch(`${base}/api/admin/limits/propose`, {
      method: 'POST',
      headers: { ...hdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'groq', model: 'gemini-flash-lite-latest', useDecision: true, decisionModel: 'gemini-decision-1', pastedText: 'gpt-oss-20b | 10 | 100 | 8K | 200K' }),
    });
    assert.equal(propRes.status, 200);
    const propJson = await propRes.json();
    assert.equal(JSON.stringify(propJson).includes('flm_unified_secret_key_never_leak'), false, 'Unified API key must never leak to browser');
    assert.equal(propJson.sourceUsed, 'manual_paste');
    assert.equal(propJson.proposals[0].proposed.rpmLimit, 10);
    assert.equal(propJson.proposals[0].proposed.rpdLimit, 100);
    assert.equal(propJson.proposals[0].decisionCheck.choice, 'solid_free_tier');
    assert.equal(propJson.proposals[0].decisionCheck.confidence, 0.91);

    const patchLimitsRes = await fetch(`${base}/api/admin/models/1`, {
      method: 'PATCH',
      headers: { ...hdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ rpmLimit: 10, rpdLimit: 100, supportsTools: true }),
    });
    assert.equal(patchLimitsRes.status, 200);

    const patchBudgetEmptyRes = await fetch(`${base}/api/admin/models/1`, {
      method: 'PATCH',
      headers: { ...hdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ monthlyTokenBudget: '' }),
    });
    assert.equal(patchBudgetEmptyRes.status, 200);
    assert.deepEqual((await patchBudgetEmptyRes.json()).body, { monthlyTokenBudget: '' });

    const patchBudgetNormRes = await fetch(`${base}/api/admin/models/1`, {
      method: 'PATCH',
      headers: { ...hdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ monthlyTokenBudget: '30000000' }),
    });
    assert.equal(patchBudgetNormRes.status, 200);
    assert.deepEqual((await patchBudgetNormRes.json()).body, { monthlyTokenBudget: '30M' });

    await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: hdr });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(mockLoggedOut, true);
    const afterLogout = await fetch(`${base}/api/admin/cache/stats`, { headers: hdr });
    assert.equal(afterLogout.status, 401);
    console.log('[OK] End-to-end REST Admin Bridge (auth isolation, live cache, quota forecast/Agnes, model enable/test, quota poll, logout) verified');
  } finally {
    await new Promise((resolve) => { bridgeChild.once('exit', resolve); bridgeChild.kill(); setTimeout(resolve, 1000); });
    await new Promise((resolve) => mockAdminSrv.close(resolve));
  }

  // 6. Custom provider grouping tests (isolated temp SQLite DB with real FreeLLMAPI columns)
  const customDbPath = path.join(tmpDir, 'custom_grouping.db');
  const customDb = new DatabaseSync(customDbPath);
  customDb.exec(`
    CREATE TABLE api_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT,
      label TEXT,
      group_label TEXT,
      base_url TEXT,
      status TEXT DEFAULT 'healthy',
      enabled INTEGER DEFAULT 1,
      last_checked_at TEXT
    );
    CREATE TABLE models (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT,
      model_id TEXT,
      display_name TEXT,
      monthly_token_budget TEXT DEFAULT '',
      intelligence_rank INTEGER DEFAULT 999,
      size_label TEXT DEFAULT '',
      rpm_limit INTEGER,
      rpd_limit INTEGER,
      tpm_limit INTEGER,
      tpd_limit INTEGER,
      context_window INTEGER,
      supports_tools INTEGER DEFAULT 0,
      supports_vision INTEGER DEFAULT 0,
      endpoint_scope TEXT DEFAULT '',
      key_id INTEGER,
      enabled INTEGER DEFAULT 1
    );
    CREATE TABLE model_overrides (
      platform TEXT NOT NULL,
      model_id TEXT NOT NULL,
      overrides_json TEXT NOT NULL,
      PRIMARY KEY (platform, model_id)
    );
    CREATE TABLE fallback_config (model_db_id INTEGER PRIMARY KEY, priority INTEGER, enabled INTEGER);
    CREATE TABLE model_monthly_usage (platform TEXT, model_id TEXT, month TEXT, tokens INTEGER);
    CREATE TABLE rate_limit_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, model_id TEXT, key_id INTEGER, kind TEXT, tokens INTEGER, created_at_ms INTEGER);
    CREATE TABLE requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT,
      model_id TEXT,
      model_db_id INTEGER,
      key_id INTEGER,
      input_tokens INTEGER,
      output_tokens INTEGER,
      latency_ms INTEGER,
      ttfb_ms INTEGER,
      status TEXT DEFAULT 'success',
      error TEXT,
      caller TEXT,
      success INTEGER DEFAULT 1,
      created_at TEXT
    );
    CREATE TABLE request_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id INTEGER NOT NULL,
      ordinal INTEGER NOT NULL,
      platform TEXT NOT NULL,
      model_id TEXT NOT NULL,
      key_ordinal INTEGER NOT NULL DEFAULT 1,
      outcome TEXT NOT NULL,
      start_offset_ms INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO api_keys (id, platform, label, group_label, base_url, status, enabled) VALUES
      (1, 'custom', 'inc-key-1', 'Inception Labs', 'https://api.inceptionlabs.ai/v1', 'healthy', 1),
      (2, 'custom', 'inc-key-2', 'Inception Labs', 'https://api.inceptionlabs.ai/v1', 'healthy', 1),
      (3, 'custom', 'MyRelay', NULL, 'https://api.myrelay.dev/v1', 'healthy', 1);
    INSERT INTO models (id, platform, model_id, display_name, rpm_limit, endpoint_scope, key_id, enabled) VALUES
      (1, 'custom', 'mercury-2', 'Mercury 2', 30, 'https://api.inceptionlabs.ai/v1', 1, 1),
      (2, 'custom', 'relay-fast', 'Relay Fast', 20, 'https://api.myrelay.dev/v1', 3, 1);
    INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES
      (1, 10, 1),
      (2, 20, 1);
    INSERT INTO requests (platform, model_id, model_db_id, key_id, input_tokens, output_tokens, latency_ms, ttfb_ms, status, caller, success, created_at) VALUES
      ('custom', 'mercury-2', 1, 1, 1000, 200, 300, 100, 'success', 'http', 1, datetime('now', '-2 hours')),
      ('custom', 'relay-fast', 2, 3, 500, 100, 200, 80, 'success', 'http', 1, datetime('now', '-1 hours'));
  `);

  const customInv = srv.computeLimitsInventory(customDb, {});
  const incInvProv = customInv.providers.find((p) => p.platform === 'custom:group:inception-labs');
  const relayInvProv = customInv.providers.find((p) => p.providerLabel === 'MyRelay');
  assert.ok(incInvProv, 'Expected Inception Labs grouped provider in computeLimitsInventory');
  assert.equal(incInvProv.activeKeys, 2);
  assert.equal(incInvProv.providerLabel, 'Inception Labs');
  assert.equal(incInvProv.apiKeyUrl, 'https://api.inceptionlabs.ai');
  assert.equal(incInvProv.isCustom, true);
  assert.ok(relayInvProv, 'Expected MyRelay custom provider in computeLimitsInventory');
  assert.equal(relayInvProv.activeKeys, 1);
  assert.equal(relayInvProv.isCustom, true);

  const customTu = srv.computeTokenUsage(customDb, Date.now(), {
    activeCooldownsByPlatform: new Map(),
    totalKeysByPlatform: new Map([['custom', 3]]),
    healthyKeysByPlatform: new Map([['custom', 3]]),
  });
  assert.equal(customTu.providers.length, 2, 'Expected tokenUsage.providers split into 2 custom providers');
  const incTuModel = customTu.models.find((m) => m.modelId === 'mercury-2');
  const relayTuModel = customTu.models.find((m) => m.modelId === 'relay-fast');
  assert.equal(incTuModel.scaledRpmLimit, 60, 'mercury-2 scaledRpmLimit must be 30 * 2 = 60');
  assert.equal(relayTuModel.scaledRpmLimit, 20, 'relay-fast scaledRpmLimit must be 20 * 1 = 20');

  const customAn = srv.computeAnalytics(customDb, { range: '7d', tzOffsetMin: 0 });
  assert.equal(customAn.byPlatform.length, 2, 'Expected analytics.byPlatform split into 2 custom providers');
  assert.ok(customAn.byPlatform.some((p) => p.platform === 'custom:group:inception-labs'), 'Expected Inception Labs in byPlatform');
  assert.ok(customAn.byPlatform.some((p) => p.providerLabel === 'MyRelay'), 'Expected MyRelay in byPlatform');
  customDb.close();
  console.log('[OK] Custom provider grouping (inventory, tokenUsage RPM scaling, analytics byPlatform) verified');

  // 7. Provider Directory metadata tests (moondream, novai, groq)
  const dirDb = new DatabaseSync(':memory:');
  dirDb.exec(`
    CREATE TABLE api_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, label TEXT, status TEXT DEFAULT 'healthy', enabled INTEGER DEFAULT 1);
    CREATE TABLE models (
      id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, model_id TEXT, display_name TEXT,
      monthly_token_budget TEXT DEFAULT '', size_label TEXT DEFAULT '',
      rpm_limit INTEGER, rpd_limit INTEGER, tpm_limit INTEGER, tpd_limit INTEGER,
      context_window INTEGER, supports_tools INTEGER DEFAULT 0, supports_vision INTEGER DEFAULT 0,
      enabled INTEGER DEFAULT 1
    );
    CREATE TABLE fallback_config (model_db_id INTEGER PRIMARY KEY, priority INTEGER, enabled INTEGER);
    INSERT INTO models (platform, model_id, display_name, enabled) VALUES
      ('moondream', 'moondream-2', 'Moondream 2', 1),
      ('novai', 'novai-chat', 'NovAI Chat', 1),
      ('groq', 'llama-3.1-8b-instant', 'Llama 3.1 8B', 1);
  `);
  const dirInv = srv.computeLimitsInventory(dirDb, {});
  const mdProv = dirInv.providers.find((p) => p.platform === 'moondream');
  const nvProv = dirInv.providers.find((p) => p.platform === 'novai');
  const gqProv = dirInv.providers.find((p) => p.platform === 'groq');
  assert.ok(mdProv.providerHint.includes('$5 shared monthly credits'), `moondream providerHint unexpected: ${mdProv.providerHint}`);
  assert.ok(mdProv.providerFullLabel.includes('$5 shared monthly credits'), `moondream providerFullLabel unexpected: ${mdProv.providerFullLabel}`);
  assert.equal(mdProv.apiKeyUrl, 'https://moondream.ai/c/cloud/api-keys');
  assert.ok(nvProv.providerHint.includes('daily free chat + video quota'), `novai providerHint unexpected: ${nvProv.providerHint}`);
  assert.equal(nvProv.apiKeyUrl, 'https://aiapi-pro.com');
  assert.equal(gqProv.apiKeyUrl, 'https://console.groq.com/keys');
  dirDb.close();
  console.log('[OK] Provider Directory metadata (moondream, novai, groq) verified');

  // 8. Provider Model Discovery & Custom Model unit tests
  // 8a. resolveFreeLlmEncryptionKey precedence
  const encKeyA = 'a'.repeat(64);
  const encKeyB = 'b'.repeat(64);
  const encKeyC = 'c'.repeat(64);
  const encTestDir = path.join(tmpDir, 'enc-key-test');
  fs.mkdirSync(encTestDir, { recursive: true });
  const encTestDbPath = path.join(encTestDir, 'freeapi.db');
  const encKeyFile = path.join(encTestDir, '.encryption-key');
  fs.writeFileSync(encKeyFile, encKeyC, 'utf8');

  assert.equal(
    srv.resolveFreeLlmEncryptionKey({ ENCRYPTION_KEY: encKeyA, SESSION_SECRET: encKeyB, NODE_ENV: 'development' }, encTestDbPath),
    encKeyA,
    'ENCRYPTION_KEY must take precedence over SESSION_SECRET and .encryption-key',
  );
  assert.equal(
    srv.resolveFreeLlmEncryptionKey({ ENCRYPTION_KEY: 'not-hex', SESSION_SECRET: encKeyB, NODE_ENV: 'development' }, encTestDbPath),
    encKeyB,
    '64-hex SESSION_SECRET must be used when ENCRYPTION_KEY is missing or invalid',
  );
  assert.equal(
    srv.resolveFreeLlmEncryptionKey({ ENCRYPTION_KEY: '', SESSION_SECRET: 'short', NODE_ENV: 'development' }, encTestDbPath),
    encKeyC,
    '.encryption-key file in dirname(DB_PATH) must be used in non-production when env vars are invalid/missing',
  );
  assert.equal(
    srv.resolveFreeLlmEncryptionKey({ ENCRYPTION_KEY: '', SESSION_SECRET: 'short', NODE_ENV: 'production' }, encTestDbPath),
    null,
    'Must return null in NODE_ENV=production when ENCRYPTION_KEY and SESSION_SECRET are missing/invalid (no .encryption-key fallback)',
  );
  assert.equal(
    srv.resolveFreeLlmEncryptionKey({ ENCRYPTION_KEY: 'zzzz', SESSION_SECRET: '', NODE_ENV: 'development' }, path.join(tmpDir, 'missing-dir', 'freeapi.db')),
    null,
    'Must return null when all sources are missing or invalid',
  );

  // 8b. decryptStoredApiKey round-trip & error safety
  const testKeyHex = crypto.randomBytes(32).toString('hex');
  const wrongKeyHex = crypto.randomBytes(32).toString('hex');
  const plainApiKey = 'sk-test-secret-never-leak-123456';
  const ivBuf = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(testKeyHex, 'hex'), ivBuf);
  let encryptedHex = cipher.update(plainApiKey, 'utf8', 'hex');
  encryptedHex += cipher.final('hex');
  const authTagBuf = cipher.getAuthTag();
  const validRow = {
    encrypted_key: encryptedHex,
    iv: ivBuf.toString('hex'),
    auth_tag: authTagBuf.toString('hex'),
  };
  assert.equal(srv.decryptStoredApiKey(validRow, testKeyHex), plainApiKey, 'Round-trip AES-256-GCM decrypt must match plaintext');
  assert.throws(
    () => srv.decryptStoredApiKey(validRow, wrongKeyHex),
    (err) => {
      assert.equal(err.message.includes(wrongKeyHex), false, 'Error must not leak wrong key');
      assert.equal(err.message.includes(testKeyHex), false, 'Error must not leak encryption key');
      assert.equal(err.message.includes(plainApiKey), false, 'Error must not leak plaintext API key');
      return true;
    },
    'Wrong key must be rejected without leaking secrets',
  );
  const tamperedTag = Buffer.from(authTagBuf);
  tamperedTag[0] ^= 0xff;
  assert.throws(
    () => srv.decryptStoredApiKey({ ...validRow, auth_tag: tamperedTag.toString('hex') }, testKeyHex),
    (err) => {
      assert.equal(err.message.includes(testKeyHex), false, 'Error must not leak encryption key');
      assert.equal(err.message.includes(plainApiKey), false, 'Error must not leak plaintext API key');
      return true;
    },
    'Tampered auth tag must be rejected without leaking secrets',
  );

  // 8c. sanitizeModelPatchPayload fallbackEnabled
  assert.deepEqual(srv.sanitizeModelPatchPayload({ fallbackEnabled: true }), { patch: { fallbackEnabled: true } });
  assert.deepEqual(srv.sanitizeModelPatchPayload({ fallbackEnabled: false }), { patch: { fallbackEnabled: false } });
  assert.ok(srv.sanitizeModelPatchPayload({ fallbackEnabled: 'true' }).error, 'Non-boolean fallbackEnabled must be rejected');
  assert.ok(srv.sanitizeModelPatchPayload({ fallbackEnabled: 1 }).error, 'Numeric fallbackEnabled must be rejected');

  // 8d. sanitizeCreateModelPayload
  assert.deepEqual(
    srv.sanitizeCreateModelPayload({ platform: 'groq', modelId: 'llama-3.3-70b-versatile' }),
    {
      payload: {
        platform: 'groq',
        modelId: 'llama-3.3-70b-versatile',
        supportsTools: true,
        supportsVision: false,
      },
    },
    'Valid built-in payload should default supportsTools=true and supportsVision=false',
  );
  assert.deepEqual(
    srv.sanitizeCreateModelPayload({
      platform: 'custom',
      modelId: 'my-model-1',
      keyId: 7,
      contextWindow: 128000,
      rpmLimit: 30,
      supportsTools: false,
      supportsVision: true,
    }),
    {
      payload: {
        platform: 'custom',
        modelId: 'my-model-1',
        keyId: 7,
        contextWindow: 128000,
        rpmLimit: 30,
        supportsTools: false,
        supportsVision: true,
      },
    },
    'Valid custom payload with keyId must pass',
  );
  assert.ok(srv.sanitizeCreateModelPayload({ platform: 'groq', modelId: 'm1', keyId: 1 }).error, 'Built-in with keyId must be rejected');
  assert.ok(srv.sanitizeCreateModelPayload({ platform: 'custom', modelId: 'm1' }).error, 'Custom without keyId must be rejected');
  assert.ok(srv.sanitizeCreateModelPayload({ platform: 'groq', modelId: '   ' }).error, 'Blank modelId must be rejected');
  assert.ok(srv.sanitizeCreateModelPayload({ platform: 'groq', modelId: 'm1', contextWindow: -100 }).error, 'Negative contextWindow must be rejected');
  assert.ok(srv.sanitizeCreateModelPayload({ platform: 'groq', modelId: 'm1', rpmLimit: 1.5 }).error, 'Non-integer rpmLimit must be rejected');
  assert.ok(srv.sanitizeCreateModelPayload({ platform: 'groq', modelId: 'm1', tpdLimit: 0 }).error, 'Zero tpdLimit must be rejected');

  // 8e. computeLimitsInventory (disabledModels, safe keys[], activeKeys>0 with 0 enabled models, summary.disabledModels)
  const invExtDb = new DatabaseSync(':memory:');
  invExtDb.exec(`
    CREATE TABLE api_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, label TEXT, group_label TEXT, base_url TEXT,
      encrypted_key TEXT, iv TEXT, auth_tag TEXT, status TEXT DEFAULT 'healthy', enabled INTEGER DEFAULT 1
    );
    CREATE TABLE models (
      id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, model_id TEXT, display_name TEXT,
      monthly_token_budget TEXT DEFAULT '', size_label TEXT DEFAULT '',
      rpm_limit INTEGER, rpd_limit INTEGER, tpm_limit INTEGER, tpd_limit INTEGER,
      context_window INTEGER, supports_tools INTEGER DEFAULT 0, supports_vision INTEGER DEFAULT 0,
      endpoint_scope TEXT DEFAULT '', key_id INTEGER, enabled INTEGER DEFAULT 1
    );
    CREATE TABLE fallback_config (model_db_id INTEGER PRIMARY KEY, priority INTEGER, enabled INTEGER);
    CREATE TABLE catalog_model_tombstones (kind TEXT DEFAULT 'chat', platform TEXT, model_id TEXT, source TEXT, reason TEXT, catalog_ack INTEGER DEFAULT 0);
    INSERT INTO api_keys (id, platform, label, group_label, base_url, encrypted_key, iv, auth_tag, status, enabled) VALUES
      (1, 'groq', 'gq-1', NULL, NULL, 'deadbeef', '00112233', '44556677', 'healthy', 1),
      (2, 'custom', 'empty-key', 'EmptyEndpoint', 'https://empty.example.com/v1', 'cafebabe', '8899aabb', 'ccddeeff', 'healthy', 1);
    INSERT INTO models (id, platform, model_id, display_name, enabled) VALUES
      (1, 'groq', 'gq-live', 'Groq Live', 1),
      (2, 'groq', 'gq-off', 'Groq Off', 0);
    INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (1, 10, 1);
    INSERT INTO catalog_model_tombstones (kind, platform, model_id, source, reason, catalog_ack) VALUES
      ('chat', 'groq', 'gq-eol', 'upstream_eol', 'Retired', 1);
  `);
  const invExt = srv.computeLimitsInventory(invExtDb, {});
  invExtDb.close();
  const invExtGroq = invExt.providers.find((p) => p.platform === 'groq');
  const invExtEmpty = invExt.providers.find((p) => p.providerLabel === 'EmptyEndpoint');
  assert.ok(invExtGroq, 'Expected groq provider');
  assert.equal(invExtGroq.disabledCount, 2, 'groq must count both models WHERE enabled=0 and catalog_model_tombstones');
  assert.deepEqual(
    invExtGroq.disabledModels.map((m) => m.modelId).sort(),
    ['gq-eol', 'gq-off'],
  );
  assert.equal(invExtGroq.keys.length, 1);
  assert.equal('encrypted_key' in invExtGroq.keys[0], false, 'keys[] must not expose encrypted_key');
  assert.equal('iv' in invExtGroq.keys[0], false, 'keys[] must not expose iv');
  assert.equal('auth_tag' in invExtGroq.keys[0], false, 'keys[] must not expose auth_tag');
  assert.equal(JSON.stringify(invExt).includes('deadbeef'), false, 'encrypted_key value must never leak in inventory');
  assert.equal(JSON.stringify(invExt).includes('cafebabe'), false, 'custom encrypted_key value must never leak in inventory');
  assert.ok(invExtEmpty, 'Provider/custom group with activeKeys > 0 and 0 enabled models must be included');
  assert.equal(invExtEmpty.activeKeys, 1);
  assert.equal(invExtEmpty.models.length, 0);
  assert.equal(invExt.summary.disabledModels, 2);

  // 8f. classifyDiscoveredModelKind & parseDiscoveredModelsPayload
  assert.equal(srv.classifyDiscoveredModelKind('text-embedding-3-small'), 'embedding');
  assert.equal(srv.classifyDiscoveredModelKind('whisper-large-v3'), 'transcription');
  assert.equal(srv.classifyDiscoveredModelKind('gpt-4o-mini'), 'chat');
  assert.equal(srv.classifyDiscoveredModelKind('gemini-embed', { supportedGenerationMethods: ['embedContent'] }), 'embedding');
  assert.equal(srv.classifyDiscoveredModelKind('gemini-pro', { supportedGenerationMethods: ['generateContent'] }), 'chat');

  const orParsed = srv.parseDiscoveredModelsPayload('openrouter', {
    data: [
      {
        id: 'vendor/free-vision:free',
        name: 'Free Vision',
        context_length: 131072,
        architecture: { input_modalities: ['text', 'image'] },
        pricing: { prompt: '0', completion: '0' },
      },
      {
        id: 'vendor/paid-chat',
        context_length: 65536,
        pricing: { prompt: '0.000001', completion: '0.000002' },
      },
    ],
  });
  assert.equal(orParsed.length, 2);
  assert.equal(orParsed[0].id, 'vendor/free-vision:free');
  assert.equal(orParsed[0].contextWindow, 131072);
  assert.equal(orParsed[0].vision, true);
  assert.equal(orParsed[0].isFree, true);
  assert.equal(orParsed[1].isFree, false);

  const googleParsed = srv.parseDiscoveredModelsPayload('google', {
    models: [
      { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', inputTokenLimit: 1048576, supportedGenerationMethods: ['generateContent'] },
      { name: 'models/text-embedding-004', displayName: 'Text Embedding 004', inputTokenLimit: 2048, supportedGenerationMethods: ['embedContent'] },
    ],
  });
  assert.equal(googleParsed.length, 2);
  assert.equal(googleParsed[0].id, 'gemini-2.5-flash', 'Google models/ prefix must be stripped');
  assert.equal(googleParsed[0].kind, 'chat');
  assert.equal(googleParsed[0].contextWindow, 1048576);
  assert.equal(googleParsed[1].id, 'text-embedding-004');
  assert.equal(googleParsed[1].kind, 'embedding');

  const cohereParsed = srv.parseDiscoveredModelsPayload('cohere', {
    models: [
      { name: 'command-a-03-2025', context_length: 256000, endpoints: ['chat'] },
      { name: 'embed-v4.0', context_length: 128000, endpoints: ['embed'] },
    ],
  });
  assert.equal(cohereParsed.length, 2);
  assert.equal(cohereParsed[0].id, 'command-a-03-2025');
  assert.equal(cohereParsed[0].kind, 'chat');
  assert.equal(cohereParsed[0].contextWindow, 256000);
  assert.equal(cohereParsed[1].kind, 'embedding');

  // 8g. buildDiscoveryCrossReference
  const xref = srv.buildDiscoveryCrossReference(
    [{ modelDbId: 1, platform: 'groq', modelId: 'active-live', displayName: 'Active Live' }, { modelDbId: 2, platform: 'groq', modelId: 'active-only-local', displayName: 'Active Only Local' }],
    [{ modelDbId: 3, platform: 'groq', modelId: 'disabled-live', displayName: 'Disabled Live', category: 'catalogDisabled' }],
    [
      { id: 'active-live', kind: 'chat' },
      { id: 'disabled-live', kind: 'chat' },
      { id: 'new-embed', kind: 'embedding' },
      { id: 'new-chat', kind: 'chat' },
    ],
    true,
  );
  assert.deepEqual(
    xref.items.map((i) => `${i.status}:${i.modelId}:${i.seenLive}`),
    [
      'disabled:disabled-live:true',
      'unregistered:new-chat:true',
      'unregistered:new-embed:true',
      'active:active-live:true',
      'active:active-only-local:false',
    ],
    'Cross-reference must order disabled+seenLive FIRST, then unregistered chat, unregistered non-chat, then active',
  );
  assert.deepEqual(xref.counts, {
    total: 5,
    active: 2,
    disabled: 1,
    disabledSeenLive: 1,
    unregistered: 2,
    unregisteredChat: 1,
  });
  console.log('[OK] Discovery & custom model unit tests verified');

  // 9. HTTP integration tests for catalog sync, create model, and discover-models (including upstream 401 vs session 401)
  const discDbPath = path.join(tmpDir, 'discovery_bridge.db');
  const discDb = new DatabaseSync(discDbPath);
  const discSalt = crypto.randomBytes(16);
  const discDerived = crypto.scryptSync('disc-secret-pw', discSalt, 64);
  const discPwHash = `scrypt$${discSalt.toString('hex')}$${discDerived.toString('hex')}`;
  discDb.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE, password_hash TEXT);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE profiles (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);
    CREATE TABLE models (
      id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, model_id TEXT, display_name TEXT,
      monthly_token_budget TEXT DEFAULT '', intelligence_rank INTEGER DEFAULT 999, size_label TEXT DEFAULT '',
      rpm_limit INTEGER, rpd_limit INTEGER, tpm_limit INTEGER, tpd_limit INTEGER,
      context_window INTEGER, supports_tools INTEGER DEFAULT 0, supports_vision INTEGER DEFAULT 0,
      endpoint_scope TEXT DEFAULT '', key_id INTEGER, enabled INTEGER DEFAULT 1
    );
    CREATE TABLE fallback_config (model_db_id INTEGER PRIMARY KEY, priority INTEGER, enabled INTEGER);
    CREATE TABLE api_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, label TEXT, group_label TEXT, base_url TEXT, status TEXT DEFAULT 'healthy', enabled INTEGER DEFAULT 1);
    INSERT INTO api_keys (id, platform, label, group_label, base_url, status, enabled) VALUES
      (1, 'custom', 'inc-1', 'Inception Labs', 'https://api.inceptionlabs.ai/v1', 'healthy', 1);
    INSERT INTO models (id, platform, model_id, display_name, endpoint_scope, key_id, enabled) VALUES
      (1, 'custom', 'mercury-2', 'Mercury 2', 'https://api.inceptionlabs.ai/v1', 1, 1);
    INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (1, 10, 1);
  `);
  discDb.prepare(`INSERT INTO users (email, password_hash) VALUES (?, ?)`).run('disc@test.local', discPwHash);
  discDb.close();

  const discToken = 'flm_disc_admin_token_001';
  let discDiscoverMode = 'ok';
  let syncCalls = 0;
  const mockDiscSrv = http.createServer((req, res) => {
    const send = (st, obj) => { res.writeHead(st, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/api/auth/login') {
        const p = JSON.parse(body || '{}');
        if (p.email === 'disc@test.local' && p.password === 'disc-secret-pw') return send(200, { token: discToken, email: p.email });
        return send(401, { error: { message: 'Invalid credentials' } });
      }
      if (req.headers.authorization !== `Bearer ${discToken}`) {
        return send(401, { error: { message: 'Authentication required' } });
      }
      if (req.method === 'POST' && req.url === '/api/premium/sync') {
        syncCalls += 1;
        return send(200, { synced: true, version: '2026.12.28.test' });
      }
      if (req.method === 'POST' && req.url === '/api/models') {
        const p = JSON.parse(body || '{}');
        if (p.modelId === 'duplicate-model') {
          return send(409, { error: { message: 'Already exists' } });
        }
        return send(201, { id: 99, ...p });
      }
      if (req.method === 'POST' && req.url === '/api/keys/custom/discover-models') {
        if (discDiscoverMode === 'upstream_401') {
          return send(401, { error: { type: 'upstream_error', message: 'bad key' } });
        }
        if (discDiscoverMode === 'session_401') {
          return send(401, { error: { message: 'Token expired' } });
        }
        return send(200, {
          models: [
            { id: 'mercury-2', displayName: 'Mercury 2', contextWindow: 128000 },
            { id: 'mercury-3-new', displayName: 'Mercury 3 New', contextWindow: 256000 },
          ],
        });
      }
      send(404, { error: { message: 'Not found' } });
    });
  });

  await new Promise((r) => mockDiscSrv.listen(0, '127.0.0.1', r));
  const mockDiscPort = mockDiscSrv.address().port;
  const discBridgePort = 34572;
  const discChild = spawn(process.execPath, [SERVER_PATH], {
    env: {
      ...process.env,
      PORT: String(discBridgePort),
      DB_PATH: discDbPath,
      FALLBACK_CONFIG_PATH: path.join(tmpDir, 'disc-fallback-config.json'),
      PROVIDER_SOURCES_PATH: path.join(tmpDir, 'disc-provider-sources.json'),
      BENCHMARKS_CACHE_PATH: benchCachePath,
      FREELLMAPI_ADMIN_URL: `http://127.0.0.1:${mockDiscPort}`,
      CONSOLE_PASSWORD: '',
      SESSION_SECRET: 'disc-bridge-secret',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Discovery bridge server startup timeout')), 5000);
    discChild.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('Server avviato')) { clearTimeout(timer); resolve(); }
    });
    discChild.on('exit', (code) => { clearTimeout(timer); reject(new Error('Discovery bridge exited ' + code)); });
  });

  try {
    const base = `http://127.0.0.1:${discBridgePort}`;
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'disc@test.local', password: 'disc-secret-pw' }),
    });
    assert.equal(loginRes.status, 200);
    const { token } = await loginRes.json();
    const hdr = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    // catalog/sync -> 200 forwarding POST /api/premium/sync
    const syncRes = await fetch(`${base}/api/admin/catalog/sync`, { method: 'POST', headers: hdr });
    assert.equal(syncRes.status, 200);
    assert.equal((await syncRes.json()).synced, true);
    assert.equal(syncCalls, 1);

    // POST /api/admin/models -> 201 created, 409 duplicate with Italian message
    const createRes = await fetch(`${base}/api/admin/models`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ platform: 'custom', modelId: 'mercury-3-new', keyId: 1 }),
    });
    assert.equal(createRes.status, 201);
    assert.equal((await createRes.json()).id, 99);

    const dupRes = await fetch(`${base}/api/admin/models`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ platform: 'custom', modelId: 'duplicate-model', keyId: 1 }),
    });
    assert.equal(dupRes.status, 409);
    const dupJson = await dupRes.json();
    assert.match(dupJson.error, /esiste già/i, 'Duplicate 409 must return clear Italian message');

    // discover-models runLive: false (local-only cross-ref)
    const localOnlyRes = await fetch(`${base}/api/admin/providers/discover-models`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ providerKey: 'custom:group:inception-labs', runLive: false }),
    });
    assert.equal(localOnlyRes.status, 200);
    const localOnlyJson = await localOnlyRes.json();
    assert.equal(localOnlyJson.checkedLive, false);
    assert.equal(localOnlyJson.counts.active, 1);

    // discover-models custom runLive: true delegating to POST /api/keys/custom/discover-models
    discDiscoverMode = 'ok';
    const liveOkRes = await fetch(`${base}/api/admin/providers/discover-models`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ providerKey: 'custom:group:inception-labs', runLive: true }),
    });
    assert.equal(liveOkRes.status, 200);
    const liveOkJson = await liveOkRes.json();
    assert.equal(liveOkJson.checkedLive, true);
    assert.equal(liveOkJson.counts.unregistered, 1);
    assert.equal(liveOkJson.counts.active, 1);

    // discover-models upstream 401 -> 200 with checkedLive: false, upstreamAuthError: true, PRESERVES session
    discDiscoverMode = 'upstream_401';
    const upAuthRes = await fetch(`${base}/api/admin/providers/discover-models`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ providerKey: 'custom:group:inception-labs', runLive: true }),
    });
    assert.equal(upAuthRes.status, 200);
    const upAuthJson = await upAuthRes.json();
    assert.equal(upAuthJson.checkedLive, false);
    assert.equal(upAuthJson.upstreamAuthError, true);

    const syncAfterUpstream401 = await fetch(`${base}/api/admin/catalog/sync`, { method: 'POST', headers: hdr });
    assert.equal(syncAfterUpstream401.status, 200, 'Admin session must stay valid after upstream 401');
    assert.equal(syncCalls, 2);

    // discover-models normal 401 (no upstream_error) -> expires admin session
    discDiscoverMode = 'session_401';
    const sess401Res = await fetch(`${base}/api/admin/providers/discover-models`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ providerKey: 'custom:group:inception-labs', runLive: true }),
    });
    assert.equal(sess401Res.status, 401);
    const sess401Json = await sess401Res.json();
    assert.equal(sess401Json.adminSessionExpired, true);
    console.log('[OK] HTTP integration tests (catalog/sync, models 201/409, discover-models local/live/upstream-401/session-401) verified');
  } finally {
    await new Promise((resolve) => { discChild.once('exit', resolve); discChild.kill(); setTimeout(resolve, 1000); });
    await new Promise((resolve) => mockDiscSrv.close(resolve));
  }

  // Surface Wave 1 assertion failures after running the full suite so all issues are reported in one run
  assert.equal(catalogBadgeStillUnhides, false, 'renderCatalogStatus must NOT call classList.remove(\'hidden\')');
  assert.equal(cancelSuccessRateBug, false, 'computeAnalytics successRate must NOT be lowered by status=\'canceled\' rows');
  console.log('[OK] All regression assertions (catalogBadge, canceled successRate, Decision payload, model_overrides, SSRF) verified');
} catch (err) {
  console.error('[FAIL]', err);
  process.exitCode = 1;
} finally {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}
