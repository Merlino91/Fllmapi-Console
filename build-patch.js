import fs from 'node:fs';
import path from 'node:path';
import esbuild from 'esbuild';

const candidatePaths = [
  path.resolve('..', 'freellmapi-main', 'server', 'src', 'lib', 'fallback-loop.ts'),
  path.resolve('..', 'FreeLLMAPI', 'server', 'src', 'lib', 'fallback-loop.ts'),
  path.resolve('..', 'freellmapi', 'server', 'src', 'lib', 'fallback-loop.ts'),
  path.resolve('..', 'FreeLLMAPI-Old Version', 'server', 'src', 'lib', 'fallback-loop.ts'),
];
const srcFile = candidatePaths.find(p => fs.existsSync(p));
if (!srcFile) {
  console.error('[Build Error] Impossibile trovare il file sorgente fallback-loop.ts nei percorsi candidati.');
  process.exit(1);
}
console.log(`[Build] Utilizzo file sorgente: ${srcFile}`);
let content = fs.readFileSync(srcFile, 'utf8');

// 1. Add fs import, getSmartFallbackConfig and getModelTpmLimit helpers near top
const helperCode = `
import fs from 'node:fs';

let cachedSmartConfig = null;
let lastSmartConfigRead = 0;
function getSmartFallbackConfig() {
  const now = Date.now();
  if (cachedSmartConfig && (now - lastSmartConfigRead < 2000)) return cachedSmartConfig;
  const configPath = process.env.FALLBACK_CONFIG_PATH || '/config/fallback-config.json';
  try {
    if (fs.existsSync(configPath)) {
      cachedSmartConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      lastSmartConfigRead = now;
      return cachedSmartConfig;
    }
  } catch {}
  return {
    waitAndRetryRpm: true,
    maxWaitSeconds: 15,
    jitterMs: 250,
    rotateOnlyOnDailyQuota: true,
    preFlightTpmCheck: true,
    strictSingleProvider: true,
  };
}

const tpmLimitCache = new Map();
function getModelTpmLimit(modelDbId) {
  if (modelDbId == null) return null;
  const now = Date.now();
  const cached = tpmLimitCache.get(modelDbId);
  if (cached && (now - cached.at < 5000)) return cached.limit;
  try {
    const row = getDb().prepare('SELECT tpm_limit FROM models WHERE id = ?').get(modelDbId);
    const limit = row?.tpm_limit ?? null;
    tpmLimitCache.set(modelDbId, { limit, at: now });
    return limit;
  } catch {
    return null;
  }
}
`;

content = helperCode + '\n' + content;

function replaceExact(source, target, replacement, label) {
  const next = source.replace(target, replacement);
  if (next === source) {
    console.error(`[Build Error] Anchor "${label}" non trovato nel sorgente!`);
    process.exit(1);
  }
  return next;
}

// 2. Inject initialPlatform tracking for strictSingleProvider
content = replaceExact(
  content,
  '  let lastError: any = null;',
  '  let lastError: any = null;\n  let initialPlatform: string | undefined;',
  'initialPlatform'
);

// Inject strictSingleProvider check INSIDE the try { ... } finally { route.release?.(); } block
// so route.release?.() is always called on early return, and use onExhausted() for annotateBlock().
const budgetAnchor = /^[ \t]*const budgetMs = attempt > 1/m;
content = replaceExact(
  content,
  budgetAnchor,
  `    if (attempt === 0) {
      initialPlatform = route.platform;
    } else {
      const smartCfg = getSmartFallbackConfig();
      if (smartCfg.strictSingleProvider && initialPlatform && route.platform !== initialPlatform) {
        console.warn(\`[SmartFallback] Strict Single-Provider: bloccato cambio provider da \${initialPlatform} a \${route.platform}\`);
        const exhaustion = exhaustedRetryError(lastError, maxRetries, { attempts });
        onExhausted(exhaustion, { attempts, timedOut: false });
        return;
      }
    }

    const budgetMs = attempt > 1`,
  'strictSingleProvider'
);

// 3. Inject Pre-Flight TPM Check right before dispatch (inside try/finally)
content = replaceExact(
  content,
  '    let outcome: DispatchOutcome;',
  `    // ── Smart Fallback: Pre-Flight TPM / Context Check ──
    const preFlightCfg = getSmartFallbackConfig();
    if (preFlightCfg.preFlightTpmCheck) {
      const estimatedTokens = Math.max(
        fallbackRoutingTokens(hooks.state, 0, 0),
        hooks.state.estimatedTotalTokens ?? 0,
      );
      const tpmLimit = (route as any).tpmLimit ?? getModelTpmLimit(route.modelDbId);
      if (tpmLimit && tpmLimit > 0 && estimatedTokens > tpmLimit) {
        console.warn(\`[SmartFallback] Pre-Flight Check: la richiesta stima circa \${estimatedTokens} token, ma il modello \${route.modelId} ha un limite di \${tpmLimit} TPM. Richiesta bloccata prima della chiamata.\`);
        const preFlightErr: any = new Error(\`Pre-Flight TPM Check: la richiesta stima circa \${estimatedTokens} token, superando il limite di \${tpmLimit} TPM configurato per \${route.modelId}.\`);
        preFlightErr.status = 413;
        traceAttempt('context_too_large', preFlightErr);
        hooks.onFatal(route, preFlightErr, attempt);
        return;
      }
    }

    let outcome: DispatchOutcome;`,
  'preFlightTpmCheck'
);

// 4. Inject In-Place Wait & Retry (429 RPM/TPM) and Daily-Only Rotation
content = replaceExact(
  content,
  '      if (isRetryableError(err)) {',
  `      if (isRetryableError(err)) {
        const smartConfig = getSmartFallbackConfig();
        const isDailyExhausted = isDailyQuotaExhaustedError(err);
        const isRateLimit = isRateLimitSignal(err);

        // 1. In-Place Wait & Retry su 429 al minuto (RPM / TPM)
        if (smartConfig.waitAndRetryRpm && isRateLimit && !isDailyExhausted) {
          const statedWaitMs = err?.retryAfterMs ?? 5000;
          const waitMs = statedWaitMs + (smartConfig.jitterMs ?? 250);
          const maxWaitMs = (smartConfig.maxWaitSeconds || 15) * 1000;

          if (waitMs <= maxWaitMs) {
            console.log(\`[SmartFallback] 429 RPM/TPM rilevato su \${route.platform}/\${route.modelId} (chiave \${route.keyId}). Pausa in-place di \${(waitMs / 1000).toFixed(1)}s sulla stessa chiave...\`);
            await new Promise(r => setTimeout(r, waitMs));
            if (hooks.clientGone?.()) {
              traceAttempt('client_abort', err);
              return;
            }
            const errorClass = classifyAttemptError(err);
            attempts.push({ platform: route.platform, modelId: route.modelId, keyOrdinal: keyOrdinal(route), errorClass });
            traceAttempt(errorClass, err);
            lastError = err;
            if (stopIfBreakerTripped()) return;
            // Riprova sulla stessa chiave senza ruotare
            continue;
          } else {
            console.warn(\`[SmartFallback] 429 RPM/TPM su \${route.platform}/\${route.modelId}: attesa (\${(waitMs / 1000).toFixed(1)}s) supera maxWaitSeconds (\${smartConfig.maxWaitSeconds}s).\`);
            if (smartConfig.rotateOnlyOnDailyQuota) {
              console.warn(\`[SmartFallback] Policy Anti-Burning attiva: rotazione chiavi bloccata su 429 del minuto. Termino la richiesta.\`);
              const errorClass = classifyAttemptError(err);
              attempts.push({ platform: route.platform, modelId: route.modelId, keyOrdinal: keyOrdinal(route), errorClass });
              traceAttempt(errorClass, err);
              const exhaustion = exhaustedRetryError(err, maxRetries, { attempts });
              onExhausted(exhaustion, { attempts, timedOut: false });
              return;
            }
          }
        }

        // 2. Rotazione chiavi SOLO su Quota Giornaliera
        if (smartConfig.rotateOnlyOnDailyQuota && isRateLimit && !isDailyExhausted) {
          console.warn(\`[SmartFallback] Rotazione chiavi negata su 429 del minuto per proteggere le quote rimanenti.\`);
          const errorClass = classifyAttemptError(err);
          attempts.push({ platform: route.platform, modelId: route.modelId, keyOrdinal: keyOrdinal(route), errorClass });
          traceAttempt(errorClass, err);
          const exhaustion = exhaustedRetryError(err, maxRetries, { attempts });
          onExhausted(exhaustion, { attempts, timedOut: false });
          return;
        }`,
  'waitAndRetryRpm'
);

// Transpile with esbuild
const result = await esbuild.transform(content, {
  loader: 'ts',
  target: 'es2022',
  format: 'esm',
});

const patchDir = path.resolve('patch');
if (!fs.existsSync(patchDir)) fs.mkdirSync(patchDir, { recursive: true });
const targetFile = path.join(patchDir, 'fallback-loop.js');
fs.writeFileSync(targetFile, result.code, 'utf8');

console.log(`[Build] patch/fallback-loop.js generato con successo (${result.code.length} bytes)!`);
