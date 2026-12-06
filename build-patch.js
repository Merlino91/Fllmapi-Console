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

const MINUTE_RATE_LIMIT_RE = /\\b(?:per[\\s-]?min(?:ute)?|per[\\s-]?sec(?:ond)?|rpm|tpm|requests?\\s+per\\s+min|tokens?\\s+per\\s+min)\\b/i;
const RPD_TPD_QUOTA_RE = /\\b(?:rpd|tpd)\\b/i;
const ACCOUNT_LONG_QUOTA_RE = /(?:monthly\\s+(?:quota|limit|cap|budget|allowance)|plan\\s+(?:usage\\s+)?limit\\s+(?:is\\s+)?reached|credit\\s+balance\\s+(?:is\\s+)?(?:empty|zero|too\\s+low|exhausted)|out\\s+of\\s+credits?|check\\s+your\\s+plan\\s+and\\s+billing|billing\\s+(?:hard\\s+)?limit|spending\\s+limit|free\\s+tier\\s+(?:quota|limit)\\s+(?:exhausted|reached)|monthly\\s+free\\s+credits?|quota\\s+exceeded\\s+for\\s+(?:this|the)\\s+month)/i;
const EXTENDED_WAIT_RE = /(?:please\\s+wait|wait\\s+(?:at\\s+least\\s+)?|resets?\\s+(?:in|after)|available\\s+again\\s+in|come\\s+back\\s+in)\\s+(\\d+(?:\\.\\d+)?)\\s*(ms|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?)\\b/i;
const JSON_RETRY_AFTER_RE = /["']?retry[_-]?after(?:_seconds)?["']?\\s*[:=]\\s*(\\d+(?:\\.\\d+)?)/i;
const ISO_RESET_TS_RE = /\\b(20\\d{2}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2}))\\b/;

function isAccountOrDailyQuotaExhausted(err) {
  if (isDailyQuotaExhaustedError(err)) return true;
  if (isPaymentRequiredError(err) || isAccountSuspendedError(err)) return true;
  if (typeof err?.retryAfterMs === 'number' && Number.isFinite(err.retryAfterMs) && err.retryAfterMs >= 600_000) {
    return true;
  }
  const msg = String(err?.message ?? '');
  if (ACCOUNT_LONG_QUOTA_RE.test(msg)) return true;
  if (MINUTE_RATE_LIMIT_RE.test(msg)) return false;
  return RPD_TPD_QUOTA_RE.test(msg) && /(?:limit|quota|exhaust|reach|exceed)/i.test(msg);
}

function parseExtendedUnitMs(amount, unit) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n < 0) return undefined;
  const u = unit.toLowerCase();
  if (u.startsWith('ms') || u.startsWith('milli')) return Math.round(n);
  if (u.startsWith('m')) return Math.round(n * 60_000);
  return Math.round(n * 1000);
}

function extractWaitDelayMs(err, inPlaceWaits, maxWaitMs) {
  if (typeof err?.retryAfterMs === 'number' && Number.isFinite(err.retryAfterMs) && err.retryAfterMs >= 0) {
    return { ms: err.retryAfterMs, explicit: true };
  }
  const msg = String(err?.message ?? '');
  const ext = EXTENDED_WAIT_RE.exec(msg);
  if (ext) {
    const ms = parseExtendedUnitMs(ext[1], ext[2]);
    if (ms !== undefined) return { ms, explicit: true };
  }
  const jsonRetry = JSON_RETRY_AFTER_RE.exec(msg);
  if (jsonRetry) {
    const secs = Number(jsonRetry[1]);
    if (Number.isFinite(secs) && secs >= 0) return { ms: Math.round(secs * 1000), explicit: true };
  }
  const isoMatch = ISO_RESET_TS_RE.exec(msg);
  if (isoMatch) {
    const when = Date.parse(isoMatch[1]);
    if (Number.isFinite(when) && when > Date.now()) {
      return { ms: when - Date.now(), explicit: true };
    }
  }
  const baseStep = Math.min(5000, Math.max(1000, maxWaitMs));
  return { ms: baseStep * (inPlaceWaits + 1), explicit: false };
}

async function sleepInterruptible(ms, isAborted) {
  const start = Date.now();
  const target = start + Math.max(0, ms);
  while (Date.now() < target) {
    if (isAborted?.()) {
      return { sleptMs: Date.now() - start, aborted: true };
    }
    const slice = Math.min(250, target - Date.now());
    if (slice > 0) await new Promise(r => setTimeout(r, slice));
  }
  return { sleptMs: Date.now() - start, aborted: Boolean(isAborted?.()) };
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

// 2. Inject initialPlatform & authorizedWaitMs tracking and compensate budget clocks
content = replaceExact(
  content,
  '  const startedAt = Date.now();',
  '  const startedAt = Date.now();\n  let authorizedWaitMs = 0;',
  'startedAt'
);

content = replaceExact(
  content,
  '  let lastError: any = null;',
  '  let lastError: any = null;\n  let initialPlatform: string | undefined;',
  'initialPlatform'
);

content = replaceExact(
  content,
  'if (attempt > 1 && baseBudgetMs > 0 && Date.now() - startedAt >= baseBudgetMs)',
  'if (attempt > 1 && baseBudgetMs > 0 && (Date.now() - startedAt - authorizedWaitMs) >= baseBudgetMs)',
  'baseBudgetCheck'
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

content = replaceExact(
  content,
  'if (attempt > 1 && budgetMs > 0 && Date.now() - startedAt >= budgetMs)',
  'if (attempt > 1 && budgetMs > 0 && (Date.now() - startedAt - authorizedWaitMs) >= budgetMs)',
  'routeBudgetCheck'
);

content = replaceExact(
  content,
  'const attemptStartedAt = Date.now();',
  'let attemptStartedAt = Date.now();',
  'attemptStartedAtLet'
);

content = replaceExact(
  content,
  'const remaining = budgetMs - (Date.now() - startedAt);',
  'const remaining = budgetMs - (Date.now() - startedAt - authorizedWaitMs);',
  'hedgeRemaining'
);

content = replaceExact(
  content,
  'const remaining = hedgeTimer ? budgetMs - (Date.now() - startedAt) : Infinity;',
  'const remaining = hedgeTimer ? budgetMs - (Date.now() - startedAt - authorizedWaitMs) : Infinity;',
  'silentRemaining'
);

// 3. Inject Pre-Flight TPM Check ONCE per selected route + open do { ... } while (retryInPlace) for true in-place retry
content = replaceExact(
  content,
  '    const settleSilentCap = () => {',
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

    const MAX_IN_PLACE_WAITS = 3;
    let inPlaceWaits = 0;
    let totalInPlaceWaitMs = 0;
    let retryInPlace = false;
    do {
      retryInPlace = false;
      attemptStartedAt = Date.now();
      silentCapFired = false;
      silentSettled = false;

    const settleSilentCap = () => {`,
  'preFlightAndInPlaceLoopOpen'
);

// Disarm hedge/silent timers immediately upon catching any dispatch error so they never fire during an in-place sleep
content = replaceExact(
  content,
  '    } catch (err: any) {',
  `    } catch (err: any) {
      disarmHedge();`,
  'disarmOnCatch'
);

// 4. Inject In-Place Wait & Retry (429 RPM/TPM) and Account/Daily Quota-Only Rotation
content = replaceExact(
  content,
  '      if (isRetryableError(err)) {',
  `      if (isRetryableError(err)) {
        const smartConfig = getSmartFallbackConfig();
        const isQuotaExhausted = isAccountOrDailyQuotaExhausted(err);
        const isRateLimit = isRateLimitSignal(err);

        // 1. In-Place Wait & Retry su 429 al minuto (RPM / TPM) sullo stesso identico route
        if (smartConfig.waitAndRetryRpm && isRateLimit && !isQuotaExhausted) {
          const maxWaitMs = (smartConfig.maxWaitSeconds || 15) * 1000;
          const maxTotalWaitMs = Math.max(maxWaitMs * 2, 45_000);
          const jitter = Math.max(0, smartConfig.jitterMs ?? 250);
          const delayInfo = extractWaitDelayMs(err, inPlaceWaits, maxWaitMs);
          const waitBaseMs = delayInfo.ms;
          const sleepMs = waitBaseMs + jitter;

          if (
            inPlaceWaits < MAX_IN_PLACE_WAITS &&
            waitBaseMs <= maxWaitMs &&
            (totalInPlaceWaitMs + sleepMs) <= maxTotalWaitMs
          ) {
            console.log(
              \`[SmartFallback] 429 RPM/TPM (#\${inPlaceWaits + 1}/\${MAX_IN_PLACE_WAITS}, \${delayInfo.explicit ? 'esplicito' : 'backoff'}) su \${route.platform}/\${route.modelId} (chiave \${route.keyId}). Pausa in-place di \${(sleepMs / 1000).toFixed(2)}s sulla stessa chiave...\`
            );
            const errorClass = classifyAttemptError(err);
            attempts.push({ platform: route.platform, modelId: route.modelId, keyOrdinal: keyOrdinal(route), errorClass });
            traceAttempt(errorClass, err);
            lastError = err;

            const sleepRes = await sleepInterruptible(sleepMs, () => hooks.clientGone?.());
            authorizedWaitMs += sleepRes.sleptMs;
            totalInPlaceWaitMs += sleepRes.sleptMs;

            if (sleepRes.aborted || hooks.clientGone?.()) {
              console.log(\`[SmartFallback] Client disconnesso durante attesa in-place su \${route.platform}/\${route.modelId} — interruzione immediata.\`);
              traceAttempt('client_abort', err);
              return;
            }

            inPlaceWaits++;
            retryInPlace = true;
            // Ripete il do/while sullo stesso identico route (stessa chiave, niente routeRequest/cooldown)
            continue;
          } else {
            const reason = inPlaceWaits >= MAX_IN_PLACE_WAITS
              ? \`raggiunto limite tentativi in-place (\${MAX_IN_PLACE_WAITS})\`
              : waitBaseMs > maxWaitMs
                ? \`attesa (\${(waitBaseMs / 1000).toFixed(1)}s) supera maxWaitSeconds (\${smartConfig.maxWaitSeconds}s)\`
                : \`attesa cumulativa (\${((totalInPlaceWaitMs + sleepMs) / 1000).toFixed(1)}s) supera cap (\${(maxTotalWaitMs / 1000).toFixed(1)}s)\`;
            console.warn(\`[SmartFallback] 429 RPM/TPM su \${route.platform}/\${route.modelId}: \${reason}.\`);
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

        // 2. Rotazione chiavi SOLO su Quota Giornaliera / Account Esaurito
        if (smartConfig.rotateOnlyOnDailyQuota && isRateLimit && !isQuotaExhausted) {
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

// Close do { ... } while (retryInPlace) right before finally { ... route.release?.(); }
content = replaceExact(
  content,
  `    traceAttempt(outcome === 'done' ? 'ok' : 'committed');\n    return;\n    } finally {`,
  `    traceAttempt(outcome === 'done' ? 'ok' : 'committed');\n    return;\n    } while (retryInPlace);\n    } finally {`,
  'inPlaceLoopClose'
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
