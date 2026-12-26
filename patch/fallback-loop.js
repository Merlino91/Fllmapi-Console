import fs from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
const retryHintAls = new AsyncLocalStorage();
const SMART_FETCH_HOOK_KEY = /* @__PURE__ */ Symbol.for("fllmapi.smartRateLimitFetchHook");
let cachedSmartConfig = null;
let lastSmartConfigRead = 0;
function getSmartFallbackConfig() {
  const now = Date.now();
  if (cachedSmartConfig && now - lastSmartConfigRead < 2e3) return cachedSmartConfig;
  const configPath = process.env.FALLBACK_CONFIG_PATH || "/config/fallback-config.json";
  const defaults = {
    waitAndRetryRpm: true,
    maxWaitSeconds: 15,
    jitterMs: 250,
    maxInPlaceWaits: 3,
    fallbackBackoffSeconds: 5,
    rotateOnlyOnDailyQuota: true,
    preFlightTpmCheck: true,
    strictSingleProvider: true
  };
  try {
    if (fs.existsSync(configPath)) {
      cachedSmartConfig = { ...defaults, ...JSON.parse(fs.readFileSync(configPath, "utf8")) };
      lastSmartConfigRead = now;
      return cachedSmartConfig;
    }
  } catch {
  }
  return defaults;
}
const tpmLimitCache = /* @__PURE__ */ new Map();
function getModelTpmLimit(modelDbId) {
  if (modelDbId == null) return null;
  const now = Date.now();
  const cached = tpmLimitCache.get(modelDbId);
  if (cached && now - cached.at < 5e3) return cached.limit;
  try {
    const row = getDb().prepare("SELECT tpm_limit FROM models WHERE id = ?").get(modelDbId);
    const limit = row?.tpm_limit ?? null;
    tpmLimitCache.set(modelDbId, { limit, at: now });
    return limit;
  } catch {
    return null;
  }
}
const MINUTE_RATE_LIMIT_RE = /\b(?:per[\s-]?min(?:ute)?|per[\s-]?sec(?:ond)?|rpm|tpm|requests?\s+per\s+min|tokens?\s+per\s+min)\b/i;
const RPD_TPD_QUOTA_RE = /\b(?:rpd|tpd)\b/i;
const ACCOUNT_LONG_QUOTA_RE = /(?:monthly\s+(?:quota|limit|cap|budget|allowance)|plan\s+(?:usage\s+)?limit\s+(?:is\s+)?reached|credit\s+balance\s+(?:is\s+)?(?:empty|zero|too\s+low|exhausted)|out\s+of\s+credits?|check\s+your\s+plan\s+and\s+billing|billing\s+(?:hard\s+)?limit|spending\s+limit|free\s+tier\s+(?:quota|limit)\s+(?:exhausted|reached)|monthly\s+free\s+credits?|quota\s+exceeded\s+for\s+(?:this|the)\s+month)/i;
const EXTENDED_WAIT_RE = /(?:please\s+wait|wait\s+(?:at\s+least\s+)?|resets?\s+(?:in|after)|available\s+again\s+in|come\s+back\s+in)\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?)\b/i;
const JSON_RETRY_AFTER_RE = /["']?retry[_-]?after(?:_seconds)?["']?\s*[:=]\s*(\d+(?:\.\d+)?)/i;
const ISO_RESET_TS_RE = /\b(20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\b/;
function isAccountOrDailyQuotaExhausted(err) {
  if (isDailyQuotaExhaustedError(err)) return true;
  if (isPaymentRequiredError(err) || isAccountSuspendedError(err)) return true;
  if (typeof err?.retryAfterMs === "number" && Number.isFinite(err.retryAfterMs) && err.retryAfterMs >= 6e5) {
    return true;
  }
  const msg = String(err?.message ?? "");
  if (ACCOUNT_LONG_QUOTA_RE.test(msg)) return true;
  if (MINUTE_RATE_LIMIT_RE.test(msg)) return false;
  return RPD_TPD_QUOTA_RE.test(msg) && /(?:limit|quota|exhaust|reach|exceed)/i.test(msg);
}
function parseExtendedUnitMs(amount, unit) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n < 0) return void 0;
  const u = unit.toLowerCase();
  if (u.startsWith("ms") || u.startsWith("milli")) return Math.round(n);
  if (u.startsWith("m")) return Math.round(n * 6e4);
  return Math.round(n * 1e3);
}
const MAX_HEADER_DELAY_MS = 24 * 60 * 60 * 1e3;
const HEADER_GO_DURATION_PART_RE = /(\d+(?:\.\d+)?)\s*(ms|h|m|s)/gi;
function parseHeaderResetDelayMs(raw) {
  if (!raw || typeof raw !== "string") return void 0;
  const trimmed = raw.trim();
  if (!trimmed) return void 0;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0) return void 0;
    if (num >= 1e12) return Math.min(Math.max(0, num - Date.now()), MAX_HEADER_DELAY_MS);
    if (num >= 1e9) return Math.min(Math.max(0, num * 1e3 - Date.now()), MAX_HEADER_DELAY_MS);
    return Math.min(Math.round(num * 1e3), MAX_HEADER_DELAY_MS);
  }
  if (/^(?:\s*\d+(?:\.\d+)?\s*(?:ms|h|m|s))+\s*$/i.test(trimmed)) {
    let total = 0;
    let matched = false;
    HEADER_GO_DURATION_PART_RE.lastIndex = 0;
    let part;
    while ((part = HEADER_GO_DURATION_PART_RE.exec(trimmed)) !== null) {
      matched = true;
      const val = Number(part[1]);
      const unit = part[2].toLowerCase();
      if (unit === "ms") total += val;
      else if (unit === "s") total += val * 1e3;
      else if (unit === "m") total += val * 6e4;
      else if (unit === "h") total += val * 36e5;
    }
    if (matched && Number.isFinite(total) && total >= 0) {
      return Math.min(Math.round(total), MAX_HEADER_DELAY_MS);
    }
  }
  const when = Date.parse(trimmed);
  if (Number.isFinite(when)) {
    return Math.min(Math.max(0, when - Date.now()), MAX_HEADER_DELAY_MS);
  }
  return void 0;
}
function captureRateLimitHeaders(res, hintBox) {
  if (!res || !res.headers || !hintBox || res.status !== 429) return;
  try {
    const retryMsRaw = res.headers.get("retry-after-ms");
    if (retryMsRaw && /^\d+(?:\.\d+)?$/.test(retryMsRaw.trim())) {
      const ms = Math.round(Number(retryMsRaw.trim()));
      if (Number.isFinite(ms) && ms >= 0) hintBox.retryAfterMsHeader = Math.min(ms, MAX_HEADER_DELAY_MS);
    }
    const reqReset = parseHeaderResetDelayMs(res.headers.get("x-ratelimit-reset-requests"));
    if (reqReset !== void 0 && reqReset > 0) hintBox.requestsResetMs = reqReset;
    const tokReset = parseHeaderResetDelayMs(res.headers.get("x-ratelimit-reset-tokens"));
    if (tokReset !== void 0 && tokReset > 0) hintBox.tokensResetMs = tokReset;
    const genericRaw = res.headers.get("x-ratelimit-reset-after") || res.headers.get("ratelimit-reset") || res.headers.get("x-ratelimit-reset") || res.headers.get("x-retry-after");
    const genericReset = parseHeaderResetDelayMs(genericRaw);
    if (genericReset !== void 0 && genericReset > 0) hintBox.genericResetMs = genericReset;
  } catch {
  }
}
function ensureRateLimitHeaderHook() {
  const g = globalThis;
  if (typeof g.fetch !== "function" || g.fetch === g[SMART_FETCH_HOOK_KEY]) return;
  const origFetch = g.fetch;
  const wrappedFetch = async function smartRateLimitFetch(...args) {
    const res = await origFetch.apply(this, args);
    const hintBox = retryHintAls.getStore();
    if (hintBox && res && res.status === 429) {
      captureRateLimitHeaders(res, hintBox);
    }
    return res;
  };
  g[SMART_FETCH_HOOK_KEY] = wrappedFetch;
  g.fetch = wrappedFetch;
}
function selectHeaderHintMs(err, hintBox) {
  if (!hintBox) return void 0;
  if (hintBox.retryAfterMsHeader !== void 0) return hintBox.retryAfterMsHeader;
  const msg = String(err?.message ?? "").toLowerCase();
  if (/\b(?:token|tokens|tpm)\b/.test(msg) && hintBox.tokensResetMs !== void 0) {
    return hintBox.tokensResetMs;
  }
  if (/\b(?:request|requests|rpm)\b/.test(msg) && hintBox.requestsResetMs !== void 0) {
    return hintBox.requestsResetMs;
  }
  const candidates = [hintBox.requestsResetMs, hintBox.tokensResetMs, hintBox.genericResetMs].filter((v) => typeof v === "number" && Number.isFinite(v) && v > 0);
  return candidates.length > 0 ? Math.max(...candidates) : void 0;
}
function extractWaitDelayMs(err, inPlaceWaits, maxWaitMs, backoffBaseMs, hintBox) {
  if (typeof err?.retryAfterMs === "number" && Number.isFinite(err.retryAfterMs) && err.retryAfterMs >= 0) {
    return { ms: err.retryAfterMs, explicit: true, source: "retry-after" };
  }
  const headerHintMs = selectHeaderHintMs(err, hintBox);
  if (headerHintMs !== void 0) {
    return { ms: headerHintMs, explicit: true, source: "ratelimit-header" };
  }
  const msg = String(err?.message ?? "");
  const ext = EXTENDED_WAIT_RE.exec(msg);
  if (ext) {
    const ms = parseExtendedUnitMs(ext[1], ext[2]);
    if (ms !== void 0) return { ms, explicit: true, source: "body-hint" };
  }
  const jsonRetry = JSON_RETRY_AFTER_RE.exec(msg);
  if (jsonRetry) {
    const secs = Number(jsonRetry[1]);
    if (Number.isFinite(secs) && secs >= 0) return { ms: Math.round(secs * 1e3), explicit: true, source: "body-hint" };
  }
  const isoMatch = ISO_RESET_TS_RE.exec(msg);
  if (isoMatch) {
    const when = Date.parse(isoMatch[1]);
    if (Number.isFinite(when) && when > Date.now()) {
      return { ms: when - Date.now(), explicit: true, source: "iso-reset" };
    }
  }
  const baseStep = Math.min(Math.max(1e3, backoffBaseMs || 5e3), Math.max(1e3, maxWaitMs));
  return { ms: baseStep * (inPlaceWaits + 1), explicit: false, source: "backoff" };
}
async function sleepInterruptible(ms, isAborted) {
  const start = Date.now();
  const target = start + Math.max(0, ms);
  while (Date.now() < target) {
    if (isAborted?.()) {
      return { sleptMs: Date.now() - start, aborted: true };
    }
    const slice = Math.min(250, target - Date.now());
    if (slice > 0) await new Promise((r) => setTimeout(r, slice));
  }
  return { sleptMs: Date.now() - start, aborted: Boolean(isAborted?.()) };
}
import { nextMonthResetAt } from "../services/key-budget.js";
import { benchCloudflareAccount } from "../services/cloudflare-daily-quota.js";
import {
  recordRateLimitHit,
  recordModelFailure,
  recordSuccess,
  hasOtherUsableKey,
  routableKeyIdsForModel,
  formatResetEta,
  formatPausedKeysMessage,
  isProviderMomentAttributionEnabled,
  NO_KEY_QUEUE
} from "../services/router.js";
import { safeHeaderValue } from "./header-value.js";
import { logVisionBlocked } from "./vision-gate.js";
import { blockCause } from "./block-cause.js";
import {
  recordRequest,
  recordTokens,
  setCooldown,
  capCooldownMs,
  getActiveCooldownsForKeys,
  getCooldownDecisionForLimit,
  getSoonestCooldownExpiry,
  getPausedKeysSummary,
  summarizePausedRoutes,
  getPaymentRequiredCooldownMs,
  getModelForbiddenCooldownMs,
  learnLimitFromError,
  learnContextWindowFromError,
  pacificMidnight,
  MAX_KEY_CONCURRENCY_WAIT_MS
} from "../services/ratelimit.js";
import {
  isRetryableError,
  isRateLimitSignal,
  isKeyAuthError,
  isClientAbortError,
  isHedgeAbortError,
  isDailyQuotaExhaustedError,
  isPaymentRequiredError,
  isModelNotFoundError,
  isModelAccessForbiddenError,
  isBareForbiddenError,
  isAccountSuspendedError,
  isProviderBadRequestError,
  isProviderDegradedError,
  isProviderLevelError,
  isModelScopedOverloadError,
  isProviderMomentFailure,
  isContextTooLargeError,
  isBodySizeLimitError,
  isTimeoutErrorText,
  isStreamTruncatedError,
  isMethodNotAllowedError,
  isHostConnectionError,
  isKeyScopedFailure,
  isAccountScopedModelNotFound
} from "./error-classify.js";
import { sanitizeProviderErrorMessage, summarizeAttemptError } from "./error-redaction.js";
import { benchForTools, clearToolRejections, noteToolRejection, toolCapabilityKey } from "./tool-capability.js";
import { parseProviderReportedSize } from "./provider-size-parser.js";
import { checkKeyHealth, markKeyHealthyFromRequest } from "../services/health.js";
import { noteModelRetirementSignal } from "../services/model-retirement.js";
import { providerLog } from "./server-logs.js";
import { getDb, getSetting } from "../db/index.js";
import { customEndpointKeyIds } from "../services/custom-endpoint.js";
import { newBreaker, recordBreakerFailure, getFallbackMaxAttempts, DEFAULT_FALLBACK_MAX_ATTEMPTS } from "./guardrails.js";
import { getRequestTrace, newRequestTrace, runWithRequestTrace } from "./attempt-trace.js";
import { logRequest, persistRequestAttempts } from "./request-log.js";
import { withKeyProxy, withModelEgress } from "./proxy.js";
import { runWithUpstreamWatch } from "./upstream-watch.js";
import { getEndpointTimeBudgetMs } from "./ttfb-budget.js";
import { learnOutputCapFromError, learnedOutputCap } from "./output-cap.js";
const FALLBACK_MAX_RETRIES = DEFAULT_FALLBACK_MAX_ATTEMPTS;
const MODEL_FAILURE_WINDOW_MS = 15 * 60 * 1e3;
const MODEL_FAILURE_THRESHOLD = 3;
const MODEL_FAILURE_COOLDOWN_MS = 10 * 60 * 1e3;
const modelFailureTimestamps = /* @__PURE__ */ new Map();
function noteModelFailure(route, now) {
  const window = (modelFailureTimestamps.get(route.modelDbId) ?? []).filter((t) => now - t < MODEL_FAILURE_WINDOW_MS);
  window.push(now);
  modelFailureTimestamps.set(route.modelDbId, window);
  if (window.length < MODEL_FAILURE_THRESHOLD) return;
  const keyIds = routableKeyIdsForModel(route.modelDbId);
  const targets = keyIds.length > 0 ? keyIds : [route.keyId];
  const benchUntil = now + MODEL_FAILURE_COOLDOWN_MS;
  const active = getActiveCooldownsForKeys(targets, now);
  for (const keyId of targets) {
    const current = active.get(keyId)?.find((c) => c.platform === route.platform && c.modelId === route.modelId);
    if (current && current.expiresAtMs >= benchUntil) continue;
    setCooldown(route.platform, route.modelId, keyId, MODEL_FAILURE_COOLDOWN_MS, "heuristic");
  }
  modelFailureTimestamps.delete(route.modelDbId);
}
function clearModelFailure(route) {
  modelFailureTimestamps.delete(route.modelDbId);
}
function benchKeyAcrossPlatform(route, durationMs, source, skipKeys, reason) {
  let modelIds = [];
  try {
    const db = getDb();
    const ownerIds = route.platform === "custom" ? [...customEndpointKeyIds(db, route.keyId)] : [route.keyId];
    modelIds = db.prepare(
      `SELECT model_id FROM models WHERE platform = ? AND enabled = 1 AND (key_id IS NULL OR key_id IN (${ownerIds.map(() => "?").join(", ")}))`
    ).all(route.platform, ...ownerIds).map((r) => r.model_id);
  } catch (dbErr) {
    console.warn(`[FallbackLoop] could not list ${route.platform} models to bench key ${route.keyId}: ${dbErr?.message ?? dbErr}`);
    return;
  }
  let benched = 0;
  for (const modelId of modelIds) {
    if (modelId === route.modelId) continue;
    setCooldown(route.platform, modelId, route.keyId, durationMs, source);
    skipKeys.add(`${route.platform}:${modelId}:${route.keyId}`);
    benched++;
  }
  console.warn(`[FallbackLoop] ${route.platform} key ${route.keyId} ${reason}; benched it on ${benched + 1} model(s) for ${durationMs < 12e4 ? `${Math.round(durationMs / 1e3)}s` : `${Math.round(durationMs / 6e4)}min`}`);
}
function isSharedWallet402Platform(platform) {
  return platform === "huggingface";
}
function shouldBenchPaymentRequiredAcrossPlatform(route, err) {
  return isApinexCheckinRequired(route.platform, err) || isSharedWallet402Platform(route.platform);
}
const KEY_STREAK_WINDOW_MS = 60 * 60 * 1e3;
const KEY_STREAK_MIN_ERRORS = 5;
const KEY_STREAK_MIN_MODELS = 3;
const KEY_STREAK_MIN_SPAN_MS = 10 * 60 * 1e3;
const keyCreditStreaks = /* @__PURE__ */ new Map();
const keyForbiddenStreaks = /* @__PURE__ */ new Map();
function noteKeyStreakFailure(streaks, route, decision, skipKeys, now) {
  const streak = (streaks.get(route.keyId) ?? []).filter((e) => now - e.at < KEY_STREAK_WINDOW_MS);
  streak.push({ at: now, modelId: route.modelId });
  streaks.set(route.keyId, streak);
  if (streak.length < KEY_STREAK_MIN_ERRORS) return;
  const models = new Set(streak.map((e) => e.modelId)).size;
  if (models < KEY_STREAK_MIN_MODELS) return;
  if (now - streak[0].at < KEY_STREAK_MIN_SPAN_MS) return;
  streaks.delete(route.keyId);
  const [verdict, status] = streaks === keyCreditStreaks ? ["is out of credits", "402"] : ["looks banned", "bare 403"];
  benchKeyAcrossPlatform(
    route,
    decision.durationMs,
    decision.source,
    skipKeys,
    `${verdict} (${streak.length} x ${status} on ${models} models, no success)`
  );
}
function clearKeyStreaks(keyId) {
  keyCreditStreaks.delete(keyId);
  keyForbiddenStreaks.delete(keyId);
}
function resetKeyStreaks() {
  keyCreditStreaks.clear();
  keyForbiddenStreaks.clear();
}
function applyCooldownForError(route, err, skipKeys, now = Date.now()) {
  const decision = cooldownDecisionForError(route, err);
  setCooldown(route.platform, route.modelId, route.keyId, decision.durationMs, decision.source);
  if (route.platform === "cloudflare") benchCloudflareAccount(route.apiKey, err, decision.durationMs, decision.source);
  if (isAccountSuspendedError(err)) {
    benchKeyAcrossPlatform(route, decision.durationMs, decision.source, skipKeys, "reports the account suspended");
  } else if (isPaymentRequiredError(err) && shouldBenchPaymentRequiredAcrossPlatform(route, err)) {
    benchKeyAcrossPlatform(
      route,
      decision.durationMs,
      decision.source,
      skipKeys,
      isApinexCheckinRequired(route.platform, err) ? "requires daily website check-in" : "is out of credits (402)"
    );
  } else if (isPaymentRequiredError(err) && decision.source === "credit") {
    noteKeyStreakFailure(keyCreditStreaks, route, decision, skipKeys, now);
  } else if (isBareForbiddenError(err)) {
    noteKeyStreakFailure(keyForbiddenStreaks, route, decision, skipKeys, now);
  }
  return decision;
}
const DEFAULT_FALLBACK_TIME_BUDGET_MS = 45e3;
const REASONING_HOLD_MAX_MS = 15e3;
const HEDGE_BENCH_MIN_SILENT_FRACTION = 0.75;
const FALLBACK_TIME_BUDGET_SETTING = "fallback_time_budget_ms";
function getFallbackTimeBudgetMs() {
  let stored;
  try {
    stored = getSetting(FALLBACK_TIME_BUDGET_SETTING);
  } catch {
    stored = void 0;
  }
  const candidates = [stored, process.env.FALLBACK_TIME_BUDGET_MS];
  for (const raw of candidates) {
    if (raw === void 0 || raw.trim() === "") continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return DEFAULT_FALLBACK_TIME_BUDGET_MS;
}
const DEFAULT_ATTEMPT_SILENT_MS = 6e4;
const STANDARD_FIRST_BYTE_PATIENCE_MS = 6e4;
const ATTEMPT_SILENT_SETTING = "fallback_attempt_silent_ms";
function getAttemptSilentMs() {
  let stored;
  try {
    stored = getSetting(ATTEMPT_SILENT_SETTING);
  } catch {
    stored = void 0;
  }
  const candidates = [stored, process.env.FALLBACK_ATTEMPT_SILENT_MS];
  for (const raw of candidates) {
    if (raw === void 0 || raw.trim() === "") continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return DEFAULT_ATTEMPT_SILENT_MS;
}
function fallbackRoutingTokens(state, estimatedTotal, outputReserve) {
  return Math.max(
    estimatedTotal,
    state.observedTotalTokens ?? 0,
    state.observedInputTokens == null ? 0 : state.observedInputTokens + Math.max(0, outputReserve)
  );
}
function newFallbackState() {
  return { skipKeys: /* @__PURE__ */ new Set(), skipModels: /* @__PURE__ */ new Set(), skipPlatforms: /* @__PURE__ */ new Set(), modelNotFoundPlatforms: /* @__PURE__ */ new Map() };
}
const MODEL_NOT_FOUND_PLATFORM_LIMIT = 3;
function msUntilNextUtcMidnight(now = Date.now()) {
  const d = new Date(now);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return Math.max(next - now, 6e4);
}
function msUntilNextPacificMidnight(now = Date.now()) {
  return Math.max(pacificMidnight(now, 1) - now, 6e4);
}
function cooldownForError(route, err) {
  return cooldownDecisionForError(route, err).durationMs;
}
const APINEX_CHECKIN_URL = "https://apinex.bond/";
const APINEX_CHECKIN_MESSAGE = `APINex Free requires a daily website visit. Open ${APINEX_CHECKIN_URL} and sign in to claim the daily check-in. FreeLLMAPI will retry after a short cooldown, or you can resume the APINex key in the Keys dashboard after visiting.`;
function isApinexCheckinRequired(platform, err) {
  return platform === "apinex" && err?.status === 402 && /daily check-?in required/i.test(String(err?.message ?? ""));
}
function cooldownDecisionForError(route, err) {
  if (isApinexCheckinRequired(route.platform, err)) return { durationMs: 15 * 6e4, source: "checkin" };
  if (isPaymentRequiredError(err)) return { durationMs: getPaymentRequiredCooldownMs(), source: "credit" };
  if (isKeyAuthError(err)) return { durationMs: AUTH_FAILURE_COOLDOWN_MS, source: "heuristic" };
  if (isAccountSuspendedError(err)) return { durationMs: getPaymentRequiredCooldownMs(), source: "credit" };
  if (isModelAccessForbiddenError(err)) return { durationMs: getModelForbiddenCooldownMs(), source: "tier" };
  if (isDailyQuotaExhaustedError(err)) {
    if (route.platform === "google") {
      return { durationMs: Math.max(msUntilNextPacificMidnight(), err?.retryAfterMs ?? 0), source: "authoritative" };
    }
    return { durationMs: err?.retryAfterMs ?? msUntilNextUtcMidnight(), source: "authoritative" };
  }
  return getCooldownDecisionForLimit(
    route.platform,
    route.modelId,
    route.keyId,
    { rpd: route.rpdLimit, tpd: route.tpdLimit },
    err?.retryAfterMs,
    // Only a real 429/rate-limit error may feed the null-limits exhaustion
    // heuristic; a timeout or 5xx is retryable but says nothing about quota,
    // so it stays on the short transient bench instead of the ladder (#592).
    { quotaSignal: isRateLimitSignal(err) }
  );
}
const TRUNCATION_STREAK_LIMIT = 3;
const TRUNCATION_BENCH_MS = 5 * 60 * 1e3;
const truncationStreaks = /* @__PURE__ */ new Map();
function resetTruncationStreaks() {
  truncationStreaks.clear();
}
const EMPTY_COMPLETION_STREAK_LIMIT = 3;
const emptyCompletionStreaks = /* @__PURE__ */ new Map();
function resetEmptyCompletionStreaks() {
  emptyCompletionStreaks.clear();
}
const MODEL_NOT_FOUND_STREAK_LIMIT = 3;
const MODEL_NOT_FOUND_BENCH_MS = 24 * 60 * 60 * 1e3;
const modelNotFoundStreaks = /* @__PURE__ */ new Map();
const keySuccessSeq = /* @__PURE__ */ new Map();
function resetModelNotFoundStreaks() {
  modelNotFoundStreaks.clear();
  keySuccessSeq.clear();
}
function isRequestShapeNotFoundError(err) {
  return /no endpoints found (?:that|matching)\b/i.test(String(err?.message ?? ""));
}
const STATED_MISSING_STATUS = /\bapi error (?:404|410)\b|\(http (?:404|410)\)/i;
const MODEL_MISSING_WORDING = /\b(?:model not found|no model found|unknown model|model does not exist|no such model|no endpoints found for)\b/i;
function isModelMissingEvidence(err) {
  if (!isModelNotFoundError(err) || isRequestShapeNotFoundError(err)) return false;
  if (err?.status === 404 || err?.status === 410) return true;
  const msg = String(err?.message ?? "");
  return STATED_MISSING_STATUS.test(msg) || MODEL_MISSING_WORDING.test(msg);
}
function noteModelNotFound(route, err, retiredNow) {
  const nk = `${route.platform}:${route.modelId}:${route.keyId}`;
  if (retiredNow || !isModelMissingEvidence(err)) {
    modelNotFoundStreaks.delete(nk);
    return;
  }
  const keySeq = keySuccessSeq.get(route.keyId) ?? 0;
  const streak = modelNotFoundStreaks.get(nk) ?? { count: 0, keySuccessSeq: keySeq };
  streak.count++;
  modelNotFoundStreaks.set(nk, streak);
  if (streak.count < MODEL_NOT_FOUND_STREAK_LIMIT) return;
  if (keySeq <= streak.keySuccessSeq) return;
  modelNotFoundStreaks.delete(nk);
  const durationMs = capCooldownMs(MODEL_NOT_FOUND_BENCH_MS);
  setCooldown(route.platform, route.modelId, route.keyId, durationMs, "heuristic");
  providerLog(
    "warn",
    `[FallbackLoop] ${route.platform} ${route.modelId} key ${route.keyId}: model not found ${streak.count} times in a row while the key serves other requests; benched this key on the model for ${Math.round(durationMs / 6e4)} min`,
    { provider: route.platform, model: route.modelId, event: "model_not_found_bench" }
  );
}
function resetModelFailureWindows() {
  modelFailureTimestamps.clear();
}
function clearModelFailureWindows() {
  const count = modelFailureTimestamps.size;
  modelFailureTimestamps.clear();
  resetKeyStreaks();
  modelNotFoundStreaks.clear();
  return count;
}
function consumeSkipBenchExemption(route, err) {
  const key = `${route.platform}:${route.modelId}:${route.keyId}`;
  if (err?.skipBench !== true) {
    emptyCompletionStreaks.delete(key);
    return false;
  }
  if (err?.skipModelForRequest === true && err?.reasoningOnly !== true) return true;
  const streak = (emptyCompletionStreaks.get(key) ?? 0) + 1;
  emptyCompletionStreaks.set(key, streak);
  return streak < EMPTY_COMPLETION_STREAK_LIMIT;
}
function skipEntranceForRequest(route, state) {
  if (route.endpointScope) {
    state.skipModels.add(route.modelDbId);
    try {
      const sameRelay = getDb().prepare("SELECT id FROM models WHERE platform = ? AND endpoint_scope = ?").all(route.platform, route.endpointScope);
      for (const row of sameRelay) state.skipModels.add(row.id);
    } catch (dbErr) {
      console.warn(`[FallbackLoop] could not list ${route.platform} models for endpoint ${route.endpointScope}: ${dbErr?.message ?? dbErr}`);
    }
  } else if (route.platform === "custom") {
    state.skipModels.add(route.modelDbId);
  } else {
    state.skipPlatforms.add(route.platform);
  }
}
function recordRetryableFailure(route, err, state, now = Date.now()) {
  if (isModelNotFoundError(err) && !isAccountScopedModelNotFound(err) || isModelAccessForbiddenError(err) && !isKeyScopedFailure(err) || isContextTooLargeError(err) || isModelScopedOverloadError(err) || err?.skipModelForRequest === true) {
    state.skipModels.add(route.modelDbId);
  }
  if (isModelNotFoundError(err) && !isAccountScopedModelNotFound(err) && !route.endpointScope) {
    const seen = state.modelNotFoundPlatforms.get(route.platform) ?? /* @__PURE__ */ new Set();
    seen.add(route.modelDbId);
    state.modelNotFoundPlatforms.set(route.platform, seen);
    if (seen.size >= MODEL_NOT_FOUND_PLATFORM_LIMIT) {
      state.skipPlatforms.add(route.platform);
    }
  }
  const retiredNow = noteModelRetirementSignal(route, err, getRequestTrace());
  if ((isContextTooLargeError(err) || isProviderBadRequestError(err)) && !isBodySizeLimitError(err)) {
    const reported = parseProviderReportedSize(route.platform, err?.message);
    if (reported != null) {
      const field = reported.kind === "input" ? "observedInputTokens" : "observedTotalTokens";
      state[field] = Math.max(state[field] ?? 0, reported.tokens);
    }
  }
  state.skipKeys.add(`${route.platform}:${route.modelId}:${route.keyId}`);
  if (isProviderLevelError(err) && route.platform !== "custom") {
    state.skipPlatforms.add(route.platform);
  }
  if (isMethodNotAllowedError(err)) {
    skipEntranceForRequest(route, state);
    return true;
  }
  if (err?.providerRejection === "request" || err?.providerRejection === "model") {
    state.skipModels.add(route.modelDbId);
    return false;
  }
  if (isContextTooLargeError(err)) {
    if (isBodySizeLimitError(err)) skipEntranceForRequest(route, state);
    learnLimitFromError(route.modelDbId, err);
    const refusedTokens = Math.max(state.estimatedTotalTokens ?? 0, state.observedTotalTokens ?? 0, state.observedInputTokens ?? 0);
    learnContextWindowFromError(route.modelDbId, err, refusedTokens > 0 ? refusedTokens : void 0);
    return false;
  }
  const capBefore = learnedOutputCap(route.platform, route.modelId, route.endpointScope);
  const ceiling = learnOutputCapFromError(route, err);
  if (ceiling != null) {
    if (capBefore == null || ceiling < capBefore) {
      state.skipKeys.delete(`${route.platform}:${route.modelId}:${route.keyId}`);
    } else {
      state.skipModels.add(route.modelDbId);
    }
    return false;
  }
  if (consumeSkipBenchExemption(route, err)) return true;
  const decision = applyCooldownForError(route, err, state.skipKeys, now);
  if (isStreamTruncatedError(err)) {
    const tk = `${route.platform}:${route.modelId}:${route.keyId}`;
    const streak = (truncationStreaks.get(tk) ?? 0) + 1;
    if (streak >= TRUNCATION_STREAK_LIMIT) {
      truncationStreaks.delete(tk);
      setCooldown(route.platform, route.modelId, route.keyId, TRUNCATION_BENCH_MS, "heuristic");
      console.warn(`[FallbackLoop] ${route.platform} ${route.modelId} key ${route.keyId}: ${streak} consecutive truncated streams \u2014 benching the route for ${Math.round(TRUNCATION_BENCH_MS / 1e3)}s`);
    } else {
      truncationStreaks.set(tk, streak);
    }
  } else {
    truncationStreaks.delete(`${route.platform}:${route.modelId}:${route.keyId}`);
  }
  noteModelNotFound(route, err, retiredNow);
  if (state.wantsTools === true && classifyAttemptError(err) === "provider_bad_request") {
    const tk = toolCapabilityKey(route.platform, route.modelId, route.endpointScope);
    const seen = state.toolRejects ??= /* @__PURE__ */ new Set();
    if (!seen.has(tk)) {
      seen.add(tk);
      noteToolRejection(tk, now);
    }
  }
  if (isAccountSuspendedError(err)) {
    if (route.platform !== "custom") {
      state.skipPlatforms.add(route.platform);
    }
  } else if (!isPaymentRequiredError(err) && isHostConnectionError(err) && route.platform !== "custom") {
    benchKeyAcrossPlatform(
      route,
      decision.durationMs,
      decision.source,
      state.skipKeys,
      `could not connect (${summarizeAttemptError(err?.message) || "network error"})`
    );
  }
  const notModelEvidence = isKeyScopedFailure(err) || isApinexCheckinRequired(route.platform, err) || isProviderMomentAttributionEnabled() && isProviderMomentFailure(err);
  if (!notModelEvidence) {
    noteModelFailure(route, now);
  }
  if (!notModelEvidence && !hasOtherUsableKey(route.modelDbId, route.keyId, state.skipKeys)) {
    if (isRateLimitSignal(err)) {
      recordRateLimitHit(route.modelDbId);
    } else {
      recordModelFailure(route.modelDbId);
    }
  }
  learnLimitFromError(route.modelDbId, err);
  return false;
}
const AUTH_FAILURE_COOLDOWN_MS = 5 * 60 * 1e3;
const REVALIDATION_DEDUPE_MS = 3e4;
const lastRevalidation = /* @__PURE__ */ new Map();
function triggerKeyRevalidation(platform, keyId) {
  const now = Date.now();
  const last = lastRevalidation.get(keyId) ?? 0;
  if (now - last < REVALIDATION_DEDUPE_MS) return;
  lastRevalidation.set(keyId, now);
  console.warn(`[FallbackLoop] Upstream 401 from ${platform} key ${keyId}; revalidating it now instead of waiting for the health cycle`);
  void checkKeyHealth(keyId).catch((err) => {
    console.error(`[FallbackLoop] Immediate revalidation of key ${keyId} failed:`, err?.message);
  });
}
function recordAuthFailure(route, state) {
  state.skipKeys.add(`${route.platform}:${route.modelId}:${route.keyId}`);
  setCooldown(route.platform, route.modelId, route.keyId, AUTH_FAILURE_COOLDOWN_MS);
  triggerKeyRevalidation(route.platform, route.keyId);
}
function recordUpstreamSuccess(route, rateLimitTokens, state) {
  if (state?.wantsTools === true) {
    const winner = toolCapabilityKey(route.platform, route.modelId, route.endpointScope);
    clearToolRejections(winner);
    for (const tk of state.toolRejects ?? []) if (tk !== winner) benchForTools(tk);
  }
  recordRequest(route.platform, route.modelId, route.keyId);
  recordTokens(route.platform, route.modelId, route.keyId, rateLimitTokens);
  recordSuccess(route.modelDbId);
  emptyCompletionStreaks.delete(`${route.platform}:${route.modelId}:${route.keyId}`);
  truncationStreaks.delete(`${route.platform}:${route.modelId}:${route.keyId}`);
  modelNotFoundStreaks.delete(`${route.platform}:${route.modelId}:${route.keyId}`);
  keySuccessSeq.set(route.keyId, (keySuccessSeq.get(route.keyId) ?? 0) + 1);
  clearModelFailure(route);
  clearKeyStreaks(route.keyId);
  markKeyHealthyFromRequest(route.keyId);
}
function classifyAttemptError(err) {
  if (isKeyAuthError(err)) return "auth";
  if (isPaymentRequiredError(err)) return "out_of_credits";
  if (isAccountSuspendedError(err)) return "forbidden";
  if (isDailyQuotaExhaustedError(err)) return "daily_quota_exhausted";
  if (isModelNotFoundError(err)) return "model_not_found";
  if (isModelAccessForbiddenError(err)) return "forbidden";
  if (isContextTooLargeError(err)) return "context_too_large";
  if (isProviderDegradedError(err)) return "upstream_error";
  if (isMethodNotAllowedError(err)) return "method_not_allowed";
  if (isProviderBadRequestError(err)) return "provider_bad_request";
  const msg = (err?.message ?? "").toLowerCase();
  if (msg.includes("empty completion")) return "empty_completion";
  if (msg.includes("ignored response_format") || msg.includes("truncated json")) return "format_ignored";
  if (msg.includes("invalid tool arguments")) return "invalid_tool_arguments";
  if (isTimeoutErrorText(msg)) return "timeout";
  if (msg.includes("429") || msg.includes("rate limit") || msg.includes("too many requests") || msg.includes("quota")) return "rate_limited";
  const status = typeof err?.status === "number" ? err.status : 0;
  if (status >= 500 || msg.includes("500") || msg.includes("502") || msg.includes("503") || msg.includes("unavailable") || msg.includes("internal server error")) return "upstream_error";
  return "error";
}
const TRAIL_MAX_SHOWN = 10;
const TRAIL_HEADER_MAX_LENGTH = 1024;
const EXPOSE_FALLBACK_DETAIL_SETTING = "expose_fallback_detail_header";
const DETAIL_HEADER_MAX_LENGTH = 2048;
const DETAIL_SUMMARY_MAX_LENGTH = 120;
function isFallbackDetailHeaderEnabled() {
  let stored;
  try {
    stored = getSetting(EXPOSE_FALLBACK_DETAIL_SETTING);
  } catch {
    stored = void 0;
  }
  for (const raw of [stored, process.env.FALLBACK_DETAIL_HEADER]) {
    if (raw === void 0 || raw.trim() === "") continue;
    const value = raw.trim().toLowerCase();
    return value === "1" || value === "true";
  }
  return false;
}
function formatAttemptDetail(records) {
  const shown = records.slice(0, TRAIL_MAX_SHOWN).map((r) => {
    const parts = [
      `${r.platform}/${r.modelId}`,
      `key${r.keyOrdinal}=${r.outcome}`,
      `t=${r.startOffsetMs}+${r.durationMs}ms`
    ];
    if (r.errorSummary) {
      parts.push(`msg=${r.errorSummary.slice(0, DETAIL_SUMMARY_MAX_LENGTH).replace(/;/g, ",")}`);
    }
    return parts.join(" ");
  });
  const extra = records.length - shown.length;
  return shown.join("; ") + (extra > 0 ? `; +${extra} more` : "");
}
function formatAttemptTrail(attempts) {
  const shown = attempts.slice(0, TRAIL_MAX_SHOWN).map((a) => `${a.platform}/${a.modelId} key${a.keyOrdinal}: ${a.errorClass}`);
  const extra = attempts.length - shown.length;
  return shown.join("; ") + (extra > 0 ? `; +${extra} more` : "");
}
function setFallbackHeaders(res, failedAttempts, trail) {
  if (res.headersSent) return;
  if (failedAttempts > 0) res.setHeader("X-Fallback-Attempts", String(failedAttempts));
  if (trail && trail.length > 0) {
    const value = trail.slice(0, TRAIL_MAX_SHOWN).map((a) => `${a.platform}/${a.modelId} key${a.keyOrdinal}=${a.errorClass}`).join("; ") + (trail.length > TRAIL_MAX_SHOWN ? `; +${trail.length - TRAIL_MAX_SHOWN} more` : "");
    res.setHeader("X-Fallback-Trail", safeHeaderValue(value, TRAIL_HEADER_MAX_LENGTH));
  }
  const records = getRequestTrace()?.records;
  if (records && records.length > 0 && isFallbackDetailHeaderEnabled()) {
    res.setHeader("X-Fallback-Detail", safeHeaderValue(formatAttemptDetail(records), DETAIL_HEADER_MAX_LENGTH));
  }
}
function exhaustionErrorPayload(body) {
  const payload = {
    message: body.message,
    type: body.type
  };
  if (body.code) payload.code = body.code;
  if (body.retryAtMs != null) payload.retryAtMs = body.retryAtMs;
  if (body.pausedKeyCount != null) payload.pausedKeyCount = body.pausedKeyCount;
  if (body.allReturnSameMinute != null) payload.allReturnSameMinute = body.allReturnSameMinute;
  if (body.cause) payload.cause = body.cause;
  if (body.causeDetail) payload.cause_detail = body.causeDetail;
  return payload;
}
function setExhaustionHeaders(res, body, now = Date.now()) {
  if (res.headersSent) return;
  if (body.cause) res.setHeader("X-Block-Cause", body.cause);
  if (body.causeDetail) res.setHeader("X-Block-Cause-Detail", body.causeDetail);
  if (body.retryAtMs == null) return;
  res.setHeader("Retry-After", String(Math.max(0, Math.ceil((body.retryAtMs - now) / 1e3))));
}
function pausedKeysFor(routes) {
  if (routes) {
    const paused2 = summarizePausedRoutes(routes);
    return { paused: paused2, retryAtMs: paused2.soonestResumeAtMs ?? void 0 };
  }
  const paused = getPausedKeysSummary();
  return { paused, retryAtMs: paused.soonestResumeAtMs ?? getSoonestCooldownExpiry() ?? void 0 };
}
const UNAVAILABLE_UNTIL_KNOWN_TIME = /* @__PURE__ */ new Set([
  "rate_limited",
  "daily_quota_exhausted",
  "out_of_credits",
  "forbidden"
]);
function exhaustedRetryError(lastError, maxRetries, ctx) {
  const safeLastError = sanitizeProviderErrorMessage(lastError?.message);
  const attempts = ctx?.attempts ?? [];
  const trail = attempts.length > 0 ? ` Attempt trail: ${formatAttemptTrail(attempts)}.` : "";
  const budgetNote = ctx?.timedOut ? ` (stopped early: retry time budget ${Math.round((ctx.budgetMs ?? 0) / 1e3)}s exceeded)` : "";
  const everyAttempt = (cls) => attempts.length > 0 && attempts.every((a) => cls instanceof Set ? cls.has(a.errorClass) : a.errorClass === cls);
  if (isApinexCheckinRequired("apinex", lastError) && attempts.length > 0 && attempts.every((a) => a.platform === "apinex" && a.errorClass === "out_of_credits")) {
    return {
      kind: "rate_limit",
      status: 429,
      type: "rate_limit_error",
      code: "provider_checkin_required",
      message: `${APINEX_CHECKIN_MESSAGE}${budgetNote}${trail}`
    };
  }
  if (everyAttempt("auth")) {
    return {
      kind: "auth",
      status: 502,
      type: "provider_error",
      code: "provider_authentication_failed",
      message: `All ${attempts.length} attempted provider key(s) failed authentication${budgetNote}. The configured upstream API key(s) look invalid or expired; they are being revalidated now and will be marked invalid automatically. Check the provider keys in the dashboard.${trail} Last error: ${safeLastError}`
    };
  }
  if (everyAttempt("context_too_large")) {
    return {
      kind: "context_too_large",
      status: 413,
      type: "invalid_request_error",
      code: "context_length_exceeded",
      message: `The request is too large for every routed candidate: all ${attempts.length} attempt(s) were rejected as over the model's context/size limit${budgetNote}. Shorten the prompt or history, or add keys from more providers in Keys.${trail} Last error: ${safeLastError}`
    };
  }
  if (everyAttempt("model_not_found")) {
    return {
      kind: "model_not_found",
      status: 404,
      type: "invalid_request_error",
      code: "model_not_found",
      message: `Every routed provider reports the model as not found or removed upstream (${attempts.length} attempt(s))${budgetNote}. The catalog entry looks stale; pick another model or call /v1/models for the available list.${trail} Last error: ${safeLastError}`
    };
  }
  if (isProviderDegradedError(lastError)) {
    return {
      kind: "unavailable",
      status: 503,
      type: "service_unavailable",
      code: "provider_degraded",
      message: `The routed provider reported the model's hosted deployment as temporarily degraded${budgetNote}. This is a provider-side condition; retry later or route to another provider.${trail} Last error: ${safeLastError}`
    };
  }
  if (isProviderBadRequestError(lastError) && (attempts.length === 0 || everyAttempt("provider_bad_request"))) {
    return {
      kind: "bad_request",
      status: 400,
      type: "invalid_request_error",
      code: "provider_rejected_request",
      message: `All routed providers rejected the request as invalid${budgetNote}.${trail} Last error: ${safeLastError}`
    };
  }
  if (everyAttempt("method_not_allowed")) {
    return {
      kind: "upstream",
      status: 502,
      type: "provider_error",
      code: "upstream_failed",
      message: `All ${attempts.length} routed attempt(s) were refused with HTTP 405 (Method Not Allowed) by their upstream entrance${budgetNote}. The relay's chat endpoint or a gateway in front of it does not accept this POST (a login/WAF page or a wrong base path), not a problem with the request payload. Switch the relay or check its base URL.${trail} Last error: ${safeLastError}`
    };
  }
  if (ctx?.breakerFails) {
    const breakerEta = formatResetEta(getSoonestCooldownExpiry());
    const breakerEtaNote = breakerEta ? ` Soonest cooldown reset ${breakerEta}.` : "";
    return {
      kind: "unavailable",
      status: 503,
      type: "service_unavailable",
      code: "upstream_unhealthy",
      message: `Failover stopped early by the circuit-breaker guardrail: ${ctx.breakerFails} consecutive upstream failure${ctx.breakerFails === 1 ? "" : "s"} (max_consecutive_upstream_fails). The enabled pool looks unhealthy right now, so the remaining candidates were skipped instead of burning quota on them.${breakerEtaNote}${trail} Last error: ${safeLastError}`
    };
  }
  if (attempts.length === 0 || everyAttempt(UNAVAILABLE_UNTIL_KNOWN_TIME)) {
    const { paused, retryAtMs } = pausedKeysFor(ctx?.pausedRoutes);
    const message = formatPausedKeysMessage(paused.pausedKeyCount, retryAtMs, {
      timedOut: ctx?.timedOut,
      budgetMs: ctx?.budgetMs,
      allReturnSameMinute: paused.allReturnSameMinute
    });
    return {
      kind: "rate_limit",
      status: 429,
      type: "rate_limit_error",
      code: "rate_limit_exceeded",
      ...retryAtMs != null ? { retryAtMs } : {},
      ...paused.pausedKeyCount > 0 ? { pausedKeyCount: paused.pausedKeyCount, allReturnSameMinute: paused.allReturnSameMinute } : {},
      message
    };
  }
  const breakdown = formatClassBreakdown(attempts);
  const someBadRequest = attempts.some((a) => a.errorClass === "provider_bad_request");
  const verdict = someBadRequest ? "Most of these failures are provider-side (stale models, exhausted credits or quotas), but some providers also rejected the request shape. Check the attempt trail before changing your request." : "This is a provider-side failure, not a problem with your request. Retry or check provider status.";
  return {
    kind: "upstream",
    status: 502,
    type: "provider_error",
    code: "upstream_failed",
    message: `All ${attempts.length} routed attempt(s) failed with upstream provider errors${breakdown}${budgetNote}. ${verdict}${trail} Last error: ${safeLastError}`
  };
}
function formatClassBreakdown(attempts) {
  if (attempts.length === 0) return "";
  const counts = /* @__PURE__ */ new Map();
  for (const a of attempts) counts.set(a.errorClass, (counts.get(a.errorClass) ?? 0) + 1);
  const parts = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([cls, n]) => `${cls} \xD7${n}`);
  return ` (${parts.join(", ")})`;
}
function classifyRoutingDiagLine(line) {
  const l = line.toLowerCase();
  if (l.endsWith(": no vision support")) return "no_vision";
  if (l.endsWith(": no tool-calling support")) return "no_tools";
  if (l.endsWith(": platform drops response_format")) return "no_structured";
  if (l.includes("< estimated")) return "too_large";
  const monthlyReasons = l.match(/key\(s\) — (.*)$/)?.[1];
  if (monthlyReasons?.split(", ").every((reason) => /^monthly-budget-cap:\d+$/.test(reason))) return "monthly_budget";
  if (monthlyReasons?.split(", ").some((reason) => TIME_BOUND_REASON.test(reason) && !reason.startsWith("monthly-budget-cap"))) return "time_bound";
  if (/no provider registered|no enabled\+healthy key|no usable key|decrypt-error|no-resolved-provider/.test(l)) return "config";
  if (TIME_BOUND_REASON.test(l)) return "time_bound";
  return "other";
}
const TIME_BOUND_REASON = /cooldown|rpm|rpd|tpm|tpd|provider-daily-cap|provider-minute-cap|provider-daily-token-cap|key-concurrency|monthly-budget-cap/;
function failoverDeadEndNote(routeErr, strictPinnedModel) {
  const raw = typeof routeErr?.message === "string" ? routeErr.message.trim() : "";
  const summary = raw.replace(/^All models exhausted[:.]?\s*/i, "").replace(/\s*Add more API keys or wait for rate limits to reset\.\s*/i, " ").trim();
  const reason = summary ? `: ${/[.!?]$/.test(summary) ? summary : `${summary}.`}` : ".";
  const pin = strictPinnedModel ? ` The request pinned model '${sanitizeProviderErrorMessage(strictPinnedModel)}', so failover only uses providers that serve that model; send model "auto" to let a different model take over.` : "";
  return ` Failover stopped because no other route could take the request${reason}${pin}`;
}
function noProviderKeyError() {
  const mayRecover = getDb().prepare("SELECT 1 FROM api_keys WHERE enabled = 1 AND (status = 'error' OR (status = 'invalid' AND last_healthy_at IS NOT NULL)) LIMIT 1").get() !== void 0;
  return mayRecover ? { kind: "unavailable", status: 503, type: "service_unavailable", code: "no_providers_configured" } : { kind: "bad_request", status: 400, type: "invalid_request_error", code: "no_providers_configured" };
}
function skippedVisionModelsNote(classes) {
  const count = (cls) => classes.filter((c) => c === cls).length;
  const reasons = [
    [count("no_tools"), "without tool support"],
    [count("no_structured"), "without JSON output support"],
    [count("too_large"), "too small for this request"]
  ].filter(([n]) => n > 0);
  if (reasons.length === 0) return void 0;
  const total = reasons.reduce((sum, [n]) => sum + n, 0);
  return `${total} other vision model${total === 1 ? " was" : "s were"} skipped: ${reasons.map(([n, why]) => `${n} ${why}`).join(", ")}.`;
}
function routingExhaustionBody(routeErr) {
  const diag = Array.isArray(routeErr?.diagnostics) ? routeErr.diagnostics : [];
  const message = routeErr?.message ?? "No model available to route this request";
  const classes = diag.map(classifyRoutingDiagLine);
  if (diag.length > 0 && diag.every(
    (line) => /^apinex\//i.test(line) && /checkin-required:\d+/.test(line) && !/\b(?:cooldown|provider-minute-cap|rpm\/rpd-limit|tpm\/tpd-limit):\d+/.test(line)
  )) {
    return {
      kind: "rate_limit",
      status: 429,
      type: "rate_limit_error",
      code: "provider_checkin_required",
      message: APINEX_CHECKIN_MESSAGE
    };
  }
  if (diag.length === 0 || classes.every((c) => c === "config")) {
    return {
      ...noProviderKeyError(),
      message: diag.length === 0 ? "No provider key or enabled model is set up for this request yet. Add keys from more providers in Keys." : "No provider key is set up for any provider that has this model. Add keys from more providers in Keys."
    };
  }
  if (classes.includes("no_vision") && classes.every((c) => c === "no_vision" || c === "config")) {
    const skipped = classes.filter((c) => c === "no_vision").length;
    return {
      kind: "bad_request",
      status: 422,
      type: "invalid_request_error",
      code: "no_vision_model",
      message: `This request includes an image, but none of your available models support vision (${skipped} text-only model${skipped === 1 ? "" : "s"} skipped). Add keys from more providers in Keys or remove the image.`
    };
  }
  if (classes.includes("no_tools") && classes.every((c) => c === "no_tools" || c === "config")) {
    return {
      kind: "bad_request",
      status: 422,
      type: "invalid_request_error",
      code: "no_tools_model",
      message: "This request needs tool calling, but none of your available models support tools. Add keys from more providers in Keys."
    };
  }
  if (classes.includes("no_structured") && classes.every((c) => c === "no_structured" || c === "config")) {
    return {
      kind: "bad_request",
      status: 422,
      type: "invalid_request_error",
      code: "routing_exhausted",
      message: "This request needs structured JSON output, but none of your available providers support it. Add keys from more providers in Keys."
    };
  }
  if (classes.every((c) => c === "too_large" || c === "config") && classes.includes("too_large")) {
    return {
      kind: "context_too_large",
      status: 413,
      type: "invalid_request_error",
      code: "context_length_exceeded",
      message: "This request is too large for your available models. Shorten the conversation or add keys from more providers in Keys."
    };
  }
  if (classes.every((c) => c === "no_vision" || c === "no_tools" || c === "no_structured" || c === "too_large" || c === "config")) {
    return {
      kind: "bad_request",
      status: 422,
      type: "invalid_request_error",
      code: "routing_exhausted",
      message: "None of your available models support all requirements for this request (vision, tools, or context size). Add keys from more providers in Keys."
    };
  }
  if (classes.includes("monthly_budget") && classes.every((c) => c === "monthly_budget" || c === "config" || c === "too_large")) {
    return {
      kind: "rate_limit",
      status: 429,
      type: "rate_limit_error",
      code: "quota_exceeded",
      retryAtMs: Date.parse(nextMonthResetAt()),
      message: "Monthly key budget is used up. Raise the cap or add keys from more providers in Keys."
    };
  }
  if (classes.some((c) => c === "time_bound") && classes.every((c) => c !== "other")) {
    const { paused, retryAtMs } = pausedKeysFor(routeErr?.pausedRoutes);
    const isImageRequest = classes.includes("no_vision");
    const note = isImageRequest ? skippedVisionModelsNote(classes) : void 0;
    const prefix = !isImageRequest ? void 0 : note ? "The vision-capable models that fit this request are rate-limited:" : "All vision-capable models are rate-limited:";
    return {
      kind: "rate_limit",
      status: 429,
      type: "rate_limit_error",
      code: "rate_limit_exceeded",
      ...retryAtMs != null ? { retryAtMs } : {},
      ...paused.pausedKeyCount > 0 ? { pausedKeyCount: paused.pausedKeyCount, allReturnSameMinute: paused.allReturnSameMinute } : {},
      message: formatPausedKeysMessage(paused.pausedKeyCount, retryAtMs, {
        prefix,
        note,
        allReturnSameMinute: paused.allReturnSameMinute
      })
    };
  }
  return {
    kind: "rate_limit",
    status: typeof routeErr?.status === "number" ? routeErr.status : 429,
    type: "rate_limit_error",
    code: "routing_exhausted",
    message
  };
}
function logRoutingExhaustion(routeErr, identity) {
  const disposition = Array.isArray(routeErr?.diagnostics) ? routeErr.diagnostics : [];
  const surface = identity?.surface ?? "unidentified surface";
  const req = identity?.requestId ? ` req=${identity.requestId.replace(/-/g, "").slice(0, 6)}` : "";
  const requested = identity?.requestedModel ? ` requested=${identity.requestedModel}` : "";
  console.warn(
    `[FallbackLoop] ${surface} routing exhausted (no upstream tried)${req}${requested} candidates=${disposition.length}` + (disposition.length ? `:
  ${disposition.join("\n  ")}` : "")
  );
}
async function runFallbackLoop(hooks) {
  const trace = newRequestTrace();
  try {
    await runWithRequestTrace(trace, () => runFallbackLoopAttempts(hooks, trace));
  } finally {
    persistRequestAttempts(trace);
  }
}
async function runFallbackLoopAttempts(hooks, trace) {
  const maxRetries = hooks.maxRetries ?? getFallbackMaxAttempts();
  const baseBudgetMs = hooks.timeBudgetMs ?? getFallbackTimeBudgetMs();
  const attemptSilentMs = hooks.streaming && hooks.abortInFlight ? Math.max(0, hooks.attemptSilentMs ?? getAttemptSilentMs()) : 0;
  const startedAt = Date.now();
  let authorizedWaitMs = 0;
  let keepaliveTipLogged = false;
  ensureRateLimitHeaderHook();
  const attempts = hooks.attemptLog ?? [];
  const attemptedRoutes = [];
  const keyOrdinals = /* @__PURE__ */ new Map();
  const keyOrdinal = (route) => {
    const key = `${route.platform}:${route.keyId}`;
    let ord = keyOrdinals.get(key);
    if (ord === void 0) {
      ord = keyOrdinals.size + 1;
      keyOrdinals.set(key, ord);
    }
    return ord;
  };
  let lastError = null;
  let initialPlatform;
  const annotateBlock = (body, diag) => {
    const result = blockCause({
      status: body.status,
      requireVision: hooks.requireVision === true,
      diag,
      attempts
    });
    if (result) {
      body.cause = result.cause;
      if (result.detail) body.causeDetail = result.detail;
    }
    return body;
  };
  const onExhausted = (body, info) => hooks.onExhausted(annotateBlock(body), info);
  const onRoutingExhausted = (lastErr, routeErr, body, info) => hooks.onRoutingExhausted(lastErr, routeErr, annotateBlock(body, routeErr?.diagnostics), info);
  const breaker = newBreaker(hooks.breakerLimit);
  const stopIfBreakerTripped = () => {
    if (!recordBreakerFailure(breaker)) return false;
    if (hooks.clientGone?.()) {
      console.log(`[FallbackLoop] breaker tripped after client disconnect \u2014 stopping without rendering (${attempts.length} failed attempt(s))`);
      return true;
    }
    onExhausted(
      exhaustedRetryError(lastError, maxRetries, { attempts, breakerFails: breaker.consecutive }),
      { attempts, timedOut: false }
    );
    return true;
  };
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    if (attempt > 0 && hooks.clientGone?.()) {
      console.log(`[FallbackLoop] client disconnected \u2014 stopping failover after ${attempts.length} failed attempt(s)`);
      return;
    }
    let route;
    try {
      route = hooks.route(attempt);
    } catch (routeErr) {
      if (attempt > 1 && baseBudgetMs > 0 && Date.now() - startedAt - authorizedWaitMs >= baseBudgetMs) {
        onExhausted(
          exhaustedRetryError(lastError, maxRetries, { attempts, timedOut: true, budgetMs: baseBudgetMs }),
          { attempts, timedOut: true }
        );
        return;
      }
      let exhaustion = lastError ? exhaustedRetryError(lastError, void 0, {
        attempts,
        pausedRoutes: Array.isArray(routeErr?.pausedRoutes) ? [...attemptedRoutes, ...routeErr.pausedRoutes] : void 0
      }) : routingExhaustionBody(routeErr);
      if (lastError) {
        const base = exhaustion.message.trimEnd();
        const sep = /[.!?]$/.test(base) ? "" : ".";
        if (exhaustion.kind === "rate_limit") {
          if (hooks.strictPinnedModel) {
            exhaustion = {
              ...exhaustion,
              message: `${base}${sep} This request pinned model '${sanitizeProviderErrorMessage(hooks.strictPinnedModel)}'; use "auto" to allow other models.`
            };
          }
        } else {
          exhaustion = { ...exhaustion, message: base + sep + failoverDeadEndNote(routeErr, hooks.strictPinnedModel) };
        }
      }
      if (!lastError) logRoutingExhaustion(routeErr, hooks.logIdentity);
      if (exhaustion.code === "no_vision_model") {
        logVisionBlocked({
          surface: hooks.logIdentity?.surface ?? "unidentified surface",
          stage: "routing",
          requestId: hooks.logIdentity?.requestId,
          candidates: Array.isArray(routeErr?.diagnostics) ? routeErr.diagnostics.length : void 0
        });
      }
      onRoutingExhausted(lastError, routeErr, exhaustion, { attempts, timedOut: false });
      return;
    }
    let hedgeTimer;
    let silentTimer;
    let silentCapFired = false;
    let silentSettled = false;
    try {
      if (route.waitForSlot) {
        const budgetLeft = baseBudgetMs > 0 ? baseBudgetMs - (Date.now() - startedAt) : Infinity;
        const queuedAt = Date.now();
        const granted = await route.waitForSlot(Math.min(budgetLeft, MAX_KEY_CONCURRENCY_WAIT_MS));
        if (hooks.clientGone?.()) {
          console.log(`[FallbackLoop] client disconnected while queued for a concurrency slot \u2014 stopping without dispatching (${attempts.length} failed attempt(s))`);
          return;
        }
        if (!granted) {
          console.log(`[FallbackLoop] ${route.platform} key ${route.keyId}: no concurrency slot after ${Date.now() - queuedAt}ms`);
          if (!hooks.state.skipKeys.has(NO_KEY_QUEUE)) attempt--;
          hooks.state.skipKeys.add(NO_KEY_QUEUE);
          continue;
        }
      }
      if (attempt === 0) {
        initialPlatform = route.platform;
      } else {
        const smartCfg = getSmartFallbackConfig();
        if (smartCfg.strictSingleProvider && initialPlatform && route.platform !== initialPlatform) {
          console.warn(`[SmartFallback] Strict Single-Provider: bloccato cambio provider da ${initialPlatform} a ${route.platform}`);
          const exhaustion = exhaustedRetryError(lastError, maxRetries, { attempts });
          onExhausted(exhaustion, { attempts, timedOut: false });
          return;
        }
      }
      const budgetMs = attempt > 1 ? getEndpointTimeBudgetMs(baseBudgetMs, route.platform, route.endpointScope) : baseBudgetMs;
      if (attempt > 1 && budgetMs > 0 && Date.now() - startedAt - authorizedWaitMs >= budgetMs) {
        onExhausted(
          exhaustedRetryError(lastError, maxRetries, { attempts, timedOut: true, budgetMs }),
          { attempts, timedOut: true }
        );
        return;
      }
      attemptedRoutes.push({ platform: route.platform, modelId: route.modelId, keyId: route.keyId });
      let attemptStartedAt = Date.now();
      const traceAttempt = (outcome, err) => {
        trace.records.push({
          ordinal: trace.records.length,
          platform: route.platform,
          modelId: route.modelId,
          keyOrdinal: keyOrdinal(route),
          keyLabel: route.keyLabel ?? null,
          outcome,
          startOffsetMs: attemptStartedAt - startedAt,
          durationMs: Date.now() - attemptStartedAt,
          errorSummary: err != null ? summarizeAttemptError(err?.message) : null
        });
      };
      const preFlightCfg = getSmartFallbackConfig();
      if (preFlightCfg.preFlightTpmCheck) {
        const estimatedTokens = Math.max(
          fallbackRoutingTokens(hooks.state, 0, 0),
          hooks.state.estimatedTotalTokens ?? 0
        );
        const tpmLimit = route.tpmLimit ?? getModelTpmLimit(route.modelDbId);
        if (tpmLimit && tpmLimit > 0 && estimatedTokens > tpmLimit) {
          console.warn(`[SmartFallback] Pre-Flight Check: la richiesta stima circa ${estimatedTokens} token, ma il modello ${route.modelId} ha un limite di ${tpmLimit} TPM. Richiesta bloccata prima della chiamata.`);
          const preFlightErr = new Error(`Pre-Flight TPM Check: la richiesta stima circa ${estimatedTokens} token, superando il limite di ${tpmLimit} TPM configurato per ${route.modelId}.`);
          preFlightErr.status = 413;
          traceAttempt("context_too_large", preFlightErr);
          hooks.onFatal(route, preFlightErr, attempt);
          return;
        }
      }
      let inPlaceWaits = 0;
      let totalInPlaceWaitMs = 0;
      let retryInPlace = false;
      do {
        retryInPlace = false;
        attemptStartedAt = Date.now();
        silentCapFired = false;
        silentSettled = false;
        const hintBox = {};
        const settleSilentCap = () => {
          silentSettled = true;
          if (silentTimer) {
            clearTimeout(silentTimer);
            silentTimer = void 0;
          }
        };
        const disarmHedge = () => {
          if (hedgeTimer) {
            clearTimeout(hedgeTimer);
            hedgeTimer = void 0;
          }
          settleSilentCap();
        };
        if (attempt > 1 && budgetMs > 0 && hooks.abortInFlight) {
          const remaining = budgetMs - (Date.now() - startedAt - authorizedWaitMs);
          if (remaining > 0) {
            hedgeTimer = setTimeout(() => {
              hedgeTimer = void 0;
              settleSilentCap();
              console.log(`[FallbackLoop] retry time budget (${budgetMs}ms) expired with no first byte on ${route.platform}/${route.modelId} \u2014 aborting stalled upstream`);
              hooks.abortInFlight?.();
            }, remaining);
          }
        }
        const upstreamWatch = attemptSilentMs > 0 ? {
          opened: (patienceMs) => {
            if (silentSettled || silentTimer) return;
            if (patienceMs <= 0 || patienceMs > STANDARD_FIRST_BYTE_PATIENCE_MS) {
              silentSettled = true;
              return;
            }
            const remaining = hedgeTimer ? budgetMs - (Date.now() - startedAt - authorizedWaitMs) : Infinity;
            if (attemptSilentMs >= remaining) {
              silentSettled = true;
              return;
            }
            silentTimer = setTimeout(() => {
              silentTimer = void 0;
              silentSettled = true;
              if (hedgeTimer) {
                clearTimeout(hedgeTimer);
                hedgeTimer = void 0;
              }
              silentCapFired = true;
              console.log(`[FallbackLoop] no upstream bytes from ${route.platform}/${route.modelId} within the ${attemptSilentMs}ms attempt silent window \u2014 aborting stalled upstream and failing over`);
              hooks.abortInFlight?.();
            }, attemptSilentMs);
          },
          activity: settleSilentCap
        } : void 0;
        let outcome;
        try {
          outcome = await retryHintAls.run(hintBox, () => withModelEgress(route.egress, () => withKeyProxy(route.proxyUrl, () => runWithUpstreamWatch(upstreamWatch, () => hooks.dispatch(route, attempt, { disarmHedge })))));
        } catch (err) {
          disarmHedge();
          if (isClientAbortError(err)) {
            const elapsedMs = Date.now() - startedAt;
            console.log(`[FallbackLoop] client disconnected mid-attempt on ${route.platform}/${route.modelId} \u2014 upstream canceled, stopping without benching`);
            logRequest(
              route.platform,
              route.modelId,
              route.keyId,
              "canceled",
              0,
              0,
              elapsedMs,
              `client disconnected after ${(elapsedMs / 1e3).toFixed(1)}s; upstream request canceled`
            );
            traceAttempt("client_abort");
            return;
          }
          if (isHedgeAbortError(err) && silentCapFired) {
            const stallErr = Object.assign(
              new Error(`upstream stalled: no bytes from ${route.platform}/${route.modelId} within ${attemptSilentMs}ms of the stream opening (attempt silent-window timeout)`),
              { status: 504 }
            );
            hooks.logFailure(route, stallErr, attempt);
            recordRetryableFailure(route, stallErr, hooks.state);
            attempts.push({ platform: route.platform, modelId: route.modelId, keyOrdinal: keyOrdinal(route), errorClass: "timeout" });
            traceAttempt("timeout", stallErr);
            lastError = stallErr;
            if (stopIfBreakerTripped()) return;
            continue;
          }
          if (isHedgeAbortError(err)) {
            const elapsedMs = Date.now() - startedAt;
            const attemptElapsedMs = Date.now() - attemptStartedAt;
            const ownedWholeBudget = budgetMs > 0 && attemptElapsedMs >= budgetMs * HEDGE_BENCH_MIN_SILENT_FRACTION;
            if (ownedWholeBudget) {
              hooks.logFailure(route, err, attempt);
              recordRetryableFailure(route, err, hooks.state);
            }
            console.log(`[FallbackLoop] retry time budget expired mid-attempt on ${route.platform}/${route.modelId} after ${(elapsedMs / 1e3).toFixed(1)}s \u2014 rendering timedOut exhaustion ${ownedWholeBudget ? `and benching the route (silent for the whole ${budgetMs}ms budget)` : "without benching"}`);
            onExhausted(
              exhaustedRetryError(lastError, maxRetries, { attempts, timedOut: true, budgetMs }),
              { attempts, timedOut: true }
            );
            traceAttempt("timeout", err);
            return;
          }
          hooks.logFailure(route, err, attempt);
          if (isKeyAuthError(err)) {
            recordAuthFailure(route, hooks.state);
            attempts.push({ platform: route.platform, modelId: route.modelId, keyOrdinal: keyOrdinal(route), errorClass: "auth" });
            traceAttempt("auth", err);
            lastError = err;
            if (stopIfBreakerTripped()) return;
            continue;
          }
          if (isRetryableError(err)) {
            const smartConfig = getSmartFallbackConfig();
            const isQuotaExhausted = isAccountOrDailyQuotaExhausted(err);
            const isRateLimit = isRateLimitSignal(err);
            if (smartConfig.waitAndRetryRpm && isRateLimit && !isQuotaExhausted) {
              const maxWaitMs = (smartConfig.maxWaitSeconds || 15) * 1e3;
              const maxInPlaceWaits = Math.min(Math.max(Number(smartConfig.maxInPlaceWaits) || 3, 1), 10);
              const backoffBaseMs = Math.min(Math.max(Number(smartConfig.fallbackBackoffSeconds) || 5, 1), 30) * 1e3;
              const maxTotalWaitMs = Math.min(Math.max(maxWaitMs * maxInPlaceWaits, 45e3), 12e4);
              const jitter = Math.max(0, smartConfig.jitterMs ?? 250);
              const delayInfo = extractWaitDelayMs(err, inPlaceWaits, maxWaitMs, backoffBaseMs, hintBox);
              const waitBaseMs = delayInfo.ms;
              const sleepMs = waitBaseMs + jitter;
              if (inPlaceWaits < maxInPlaceWaits && waitBaseMs <= maxWaitMs && totalInPlaceWaitMs + sleepMs <= maxTotalWaitMs) {
                console.log(
                  `[SmartFallback] 429 RPM/TPM (#${inPlaceWaits + 1}/${maxInPlaceWaits}, ${delayInfo.source}) su ${route.platform}/${route.modelId} (chiave ${route.keyId}). Pausa in-place di ${(sleepMs / 1e3).toFixed(2)}s sulla stessa chiave...`
                );
                if (!keepaliveTipLogged && hooks.streaming && sleepMs >= 2e4 && (!process.env.STREAM_KEEPALIVE_MS || Number(process.env.STREAM_KEEPALIVE_MS) <= 0)) {
                  keepaliveTipLogged = true;
                  console.warn("[SmartFallback Tip] Attesa streaming >= 20s senza STREAM_KEEPALIVE_MS attivo: dietro Cloudflare/reverse proxy imposta STREAM_KEEPALIVE_MS=10000 in FreeLLMAPI per prevenire timeout 524/idle.");
                }
                const errorClass2 = classifyAttemptError(err);
                attempts.push({ platform: route.platform, modelId: route.modelId, keyOrdinal: keyOrdinal(route), errorClass: errorClass2 });
                traceAttempt(errorClass2, err);
                lastError = err;
                const sleepRes = await sleepInterruptible(sleepMs, () => hooks.clientGone?.());
                authorizedWaitMs += sleepRes.sleptMs;
                totalInPlaceWaitMs += sleepRes.sleptMs;
                if (sleepRes.aborted || hooks.clientGone?.()) {
                  console.log(`[SmartFallback] Client disconnesso durante attesa in-place su ${route.platform}/${route.modelId} \u2014 interruzione immediata.`);
                  traceAttempt("client_abort", err);
                  return;
                }
                inPlaceWaits++;
                retryInPlace = true;
                continue;
              } else {
                const reason = inPlaceWaits >= maxInPlaceWaits ? `raggiunto limite tentativi in-place (${maxInPlaceWaits})` : waitBaseMs > maxWaitMs ? `attesa (${(waitBaseMs / 1e3).toFixed(1)}s) supera maxWaitSeconds (${smartConfig.maxWaitSeconds}s)` : `attesa cumulativa (${((totalInPlaceWaitMs + sleepMs) / 1e3).toFixed(1)}s) supera cap (${(maxTotalWaitMs / 1e3).toFixed(1)}s)`;
                console.warn(`[SmartFallback] 429 RPM/TPM su ${route.platform}/${route.modelId}: ${reason}.`);
                if (smartConfig.rotateOnlyOnDailyQuota) {
                  console.warn(`[SmartFallback] Policy Anti-Burning attiva: rotazione chiavi bloccata su 429 del minuto. Termino la richiesta.`);
                  const errorClass2 = classifyAttemptError(err);
                  attempts.push({ platform: route.platform, modelId: route.modelId, keyOrdinal: keyOrdinal(route), errorClass: errorClass2 });
                  traceAttempt(errorClass2, err);
                  const exhaustion = exhaustedRetryError(err, maxRetries, { attempts });
                  onExhausted(exhaustion, { attempts, timedOut: false });
                  return;
                }
              }
            }
            if (smartConfig.rotateOnlyOnDailyQuota && isRateLimit && !isQuotaExhausted) {
              console.warn(`[SmartFallback] Rotazione chiavi negata su 429 del minuto per proteggere le quote rimanenti.`);
              const errorClass2 = classifyAttemptError(err);
              attempts.push({ platform: route.platform, modelId: route.modelId, keyOrdinal: keyOrdinal(route), errorClass: errorClass2 });
              traceAttempt(errorClass2, err);
              const exhaustion = exhaustedRetryError(err, maxRetries, { attempts });
              onExhausted(exhaustion, { attempts, timedOut: false });
              return;
            }
            const exempt = recordRetryableFailure(route, err, hooks.state);
            const errStr = err?.message ?? "";
            if (budgetMs > 0 && typeof errStr === "string" && errStr.includes("in-band provider error") && Date.now() - attemptStartedAt >= budgetMs * HEDGE_BENCH_MIN_SILENT_FRACTION) {
              setCooldown(route.platform, route.modelId, route.keyId, TRUNCATION_BENCH_MS, "heuristic");
              console.warn(`[FallbackLoop] ${route.platform}/${route.modelId}: in-band provider error after ${((Date.now() - attemptStartedAt) / 1e3).toFixed(1)}s silent \u2014 benching the route ${Math.round(TRUNCATION_BENCH_MS / 1e3)}s (#1218 Gap 3)`);
            }
            const errorClass = classifyAttemptError(err);
            attempts.push({ platform: route.platform, modelId: route.modelId, keyOrdinal: keyOrdinal(route), errorClass });
            traceAttempt(errorClass, err);
            lastError = err;
            if (!exempt && stopIfBreakerTripped()) return;
            continue;
          }
          traceAttempt(classifyAttemptError(err), err);
          hooks.onFatal(route, err, attempt);
          return;
        }
        if (outcome !== "done" && outcome !== "committed") {
          const violation = new Error(
            `fallback-loop dispatch contract violation on ${route.platform}/${route.modelId}: expected 'done' or 'committed', got ${JSON.stringify(outcome)}`
          );
          console.error("[FallbackLoop]", violation.message);
          hooks.logFailure(route, violation, attempt);
          traceAttempt("error", violation);
          hooks.onFatal(route, violation, attempt);
          return;
        }
        traceAttempt(outcome === "done" ? "ok" : "committed");
        return;
      } while (retryInPlace);
    } finally {
      if (hedgeTimer) clearTimeout(hedgeTimer);
      if (silentTimer) clearTimeout(silentTimer);
      route.release?.();
    }
  }
  onExhausted(
    exhaustedRetryError(lastError, maxRetries, { attempts }),
    { attempts, timedOut: false }
  );
}
export {
  APINEX_CHECKIN_MESSAGE,
  APINEX_CHECKIN_URL,
  ATTEMPT_SILENT_SETTING,
  AUTH_FAILURE_COOLDOWN_MS,
  DEFAULT_ATTEMPT_SILENT_MS,
  DEFAULT_FALLBACK_TIME_BUDGET_MS,
  EMPTY_COMPLETION_STREAK_LIMIT,
  EXPOSE_FALLBACK_DETAIL_SETTING,
  FALLBACK_MAX_RETRIES,
  FALLBACK_TIME_BUDGET_SETTING,
  HEDGE_BENCH_MIN_SILENT_FRACTION,
  KEY_STREAK_MIN_ERRORS,
  KEY_STREAK_MIN_MODELS,
  KEY_STREAK_MIN_SPAN_MS,
  KEY_STREAK_WINDOW_MS,
  MODEL_FAILURE_COOLDOWN_MS,
  MODEL_FAILURE_THRESHOLD,
  MODEL_FAILURE_WINDOW_MS,
  MODEL_NOT_FOUND_BENCH_MS,
  MODEL_NOT_FOUND_PLATFORM_LIMIT,
  MODEL_NOT_FOUND_STREAK_LIMIT,
  REASONING_HOLD_MAX_MS,
  STANDARD_FIRST_BYTE_PATIENCE_MS,
  TRUNCATION_BENCH_MS,
  TRUNCATION_STREAK_LIMIT,
  applyCooldownForError,
  classifyAttemptError,
  clearKeyStreaks,
  clearModelFailureWindows,
  cooldownDecisionForError,
  cooldownForError,
  exhaustedRetryError,
  exhaustionErrorPayload,
  failoverDeadEndNote,
  fallbackRoutingTokens,
  formatAttemptDetail,
  formatAttemptTrail,
  getAttemptSilentMs,
  getFallbackTimeBudgetMs,
  isApinexCheckinRequired,
  isFallbackDetailHeaderEnabled,
  isSharedWallet402Platform,
  msUntilNextPacificMidnight,
  msUntilNextUtcMidnight,
  newFallbackState,
  noProviderKeyError,
  recordAuthFailure,
  recordRetryableFailure,
  recordUpstreamSuccess,
  resetEmptyCompletionStreaks,
  resetKeyStreaks,
  resetModelFailureWindows,
  resetModelNotFoundStreaks,
  resetTruncationStreaks,
  routingExhaustionBody,
  runFallbackLoop,
  setExhaustionHeaders,
  setFallbackHeaders
};
