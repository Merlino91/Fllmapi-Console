import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_PATH = path.join(ROOT_DIR, 'server.js');

// Live integration smoke test: pulls FreeLLMAPI public catalog + LLM Stats + Epoch AI
const catRes = await fetch('https://api.freellmapi.co/v1/latest', { signal: AbortSignal.timeout(15000) });
assert.equal(catRes.status, 200, 'Expected public FreeLLMAPI catalog HTTP 200');
const catalog = await catRes.json();
const chatModels = (catalog.models || []).filter((m) => !m.modality || m.modality === 'text');
assert.ok(chatModels.length > 100, `Expected >100 chat models in live catalog, got ${chatModels.length}`);

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fllmapi-live-bench-'));
const dbPath = path.join(tmpDir, 'live.db');
const db = new DatabaseSync(dbPath);
db.exec(`
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE models (id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, model_id TEXT, display_name TEXT, size_label TEXT DEFAULT 'Large', intelligence_rank INTEGER DEFAULT 5, enabled INTEGER DEFAULT 1);
  CREATE TABLE fallback_config (model_db_id INTEGER PRIMARY KEY, priority INTEGER, enabled INTEGER);
  CREATE TABLE api_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, label TEXT, status TEXT DEFAULT 'healthy', enabled INTEGER DEFAULT 1);
  CREATE TABLE requests (id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, model_id TEXT, latency_ms INTEGER, ttfb_ms INTEGER, status TEXT DEFAULT 'success', created_at TEXT);
`);
const plats = [...new Set(chatModels.map((m) => m.platform))];
for (const p of plats) db.prepare("INSERT INTO api_keys (platform, label) VALUES (?, 'k1')").run(p);
chatModels.forEach((m, idx) => {
  const res = db.prepare('INSERT INTO models (platform, model_id, display_name, size_label, intelligence_rank) VALUES (?, ?, ?, ?, ?)').run(
    m.platform, m.modelId, m.displayName || m.modelId, m.sizeLabel || 'Medium', m.intelligenceRank || (idx % 20) + 1,
  );
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, ?)').run(
    res.lastInsertRowid, idx + 1, idx % 2 === 0 ? 1 : 0,
  );
  if (idx < 10) {
    db.prepare("INSERT INTO requests (platform, model_id, latency_ms, ttfb_ms, status, created_at) VALUES (?, ?, ?, ?, 'success', datetime('now', '-1 hours'))").run(m.platform, m.modelId, 350 + idx * 180, 140 + idx * 30);
  }
});
db.close();

const child = spawn(process.execPath, [SERVER_PATH], {
  env: {
    ...process.env,
    PORT: '34579',
    DB_PATH: dbPath,
    FALLBACK_CONFIG_PATH: path.join(tmpDir, 'fallback-config.json'),
    BENCHMARKS_CACHE_PATH: path.join(tmpDir, 'benchmarks-cache.json'),
    CONSOLE_PASSWORD: 'test-password-123',
    SESSION_SECRET: 'test-secret',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

try {
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), 5000);
    child.stdout.on('data', (c) => { if (c.toString().includes('Server avviato')) { clearTimeout(t); resolve(); } });
    child.on('exit', (code) => { clearTimeout(t); reject(new Error('exit ' + code)); });
  });

  const base = 'http://127.0.0.1:34579';
  const { token } = await (await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@test.local', password: 'test-password-123' }),
  })).json();

  const res = await fetch(`${base}/api/benchmarks/refresh`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.models.length, chatModels.length, 'Expected all models preserved even without benchmarks');
  assert.ok(data.summary.matchedCount / chatModels.length >= 0.62, `Expected >= 62% coverage on live FreeLLMAPI catalog, got ${data.summary.matchedCount}/${chatModels.length}`);
  assert.equal(data.models.find((m) => m.platform === 'cohere' && m.modelId === 'command-r-08-2024')?.matched, false);
  const omniRow = data.models.find((m) => m.platform === 'openrouter' && m.modelId === 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free');
  if (omniRow?.matched) {
    assert.match(String(omniRow.officialName || ''), /omni/i, 'Omni modelId must never match non-Omni record');
  }
  assert.ok(fs.existsSync(path.join(tmpDir, 'benchmarks-cache.json')));
  const cached = JSON.parse(fs.readFileSync(path.join(tmpDir, 'benchmarks-cache.json'), 'utf8'));
  console.log(`Live POST /api/benchmarks/refresh OK: ${data.summary.matchedCount}/${data.models.length} matched (BenchLM entries=${cached.benchlmCount || 0}, OLS global anchors=${data.calibration?.global?.anchors || 0}, BenchLM global anchors=${data.calibration?.global?.benchlm?.anchors || 0})`);
} finally {
  await new Promise((r) => { child.once('exit', r); child.kill(); setTimeout(r, 1000); });
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}
