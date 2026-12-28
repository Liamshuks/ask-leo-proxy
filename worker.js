import { DurableObject } from "cloudflare:workers";

// B1 (owner-approved 2026-12-10): only these origins may call this worker.
// A request from anywhere else never reaches the Anthropic call below.
// - the production site
// - local dev (any port — Vite picks the next free one if 5173 is busy)
// - Vercel Preview deployments, both link forms Vercel generates:
//   commit-link  ask-<hash>-liamshuker.vercel.app
//   branch-link  ask-leo-git-<branch>-liamshuker.vercel.app
const ALLOWED_ORIGIN_EXACT = new Set(["https://ask-leo.netlify.app"]);
const ALLOWED_ORIGIN_PATTERNS = [
  /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i,
  /^https:\/\/ask(?:-leo-git)?-[a-z0-9-]+-liamshuker\.vercel\.app$/i,
];
function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGIN_EXACT.has(origin)) return true;
  return ALLOWED_ORIGIN_PATTERNS.some((re) => re.test(origin));
}

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, x-lesson-id, Authorization",
    "Vary": "Origin",
  };
}

// B4 step b (design, log-only build — 26 Dec 2026): verifies the learner's
// Supabase access token. ENFORCE_AUTH is a Worker var ("true"/anything
// else); when not "true", every outcome is only logged, never blocks the
// request. See claude/findings-worker-vars-and-final-diff-2026-12-26.md and
// claude/approval-worker-token-log-only-build-2026-12-26.md (owner approval,
// 26 Dec 2026) for the full design and the two required amendments below.
const CLOCK_SKEW_MS = 60 * 1000; // PROPOSAL, v2 Q1f
let _jwksCache = null; // { keys, fetchedAt }
const JWKS_CACHE_MS = 30 * 60 * 1000;
let _lastForcedRefetch = 0;
const FORCED_REFETCH_MIN_GAP_MS = 60 * 1000; // PROPOSAL, v2 Q3
let _lastFailedFetch = 0;
// Owner-approved 26 Dec (extends amendment 2): after any failed key fetch,
// with or without saved keys, make no key fetch of any kind for this long —
// every request would otherwise retry (and wait out the timeout) during an
// outage.
const FAILED_FETCH_COOLDOWN_MS = 60 * 1000;
// Owner-required amendment (1), 26 Dec: the key fetch must never hold up a
// learner's AI call in log-only mode. A timeout counts as a failed fetch,
// same as any other fetch failure.
const JWKS_FETCH_TIMEOUT_MS = 2000;

function base64urlDecode(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

async function fetchJwksFresh(env) {
  // Every key fetch goes through here, so this one check covers them all.
  if (Date.now() - _lastFailedFetch < FAILED_FETCH_COOLDOWN_MS) throw new Error("jwks_fetch_cooldown");
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), JWKS_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${env.SUPABASE_URL}/auth/v1/.well-known/jwks.json`, { signal: controller.signal });
    if (!res.ok) throw new Error("jwks_fetch_failed");
    const { keys } = await res.json();
    return keys;
  } catch (e) {
    _lastFailedFetch = Date.now();
    throw e;
  } finally {
    clearTimeout(t);
  }
}

async function getJwks(env) {
  const now = Date.now();
  if (_jwksCache && now - _jwksCache.fetchedAt < JWKS_CACHE_MS) return _jwksCache.keys;
  try {
    const keys = await fetchJwksFresh(env);
    _jwksCache = { keys, fetchedAt: now };
    return keys;
  } catch (e) {
    if (_jwksCache) return _jwksCache.keys; // stale-but-held beats none
    throw e;
  }
}

async function getJwksAllowingForceRefetch(env, kid) {
  let keys = await getJwks(env);
  if (keys.find((k) => k.kid === kid)) return keys;
  const now = Date.now();
  if (now - _lastFailedFetch < FAILED_FETCH_COOLDOWN_MS) return keys; // paused — don't use up the forced re-fetch
  if (now - _lastForcedRefetch < FORCED_REFETCH_MIN_GAP_MS) return keys; // rate-limited — serve stale
  _lastForcedRefetch = now;
  try {
    const freshKeys = await fetchJwksFresh(env);
    _jwksCache = { keys: freshKeys, fetchedAt: now }; // only replace cache on success
    return freshKeys;
  } catch {
    return keys; // keep serving what we already had
  }
}

async function verifyToken(request, env) {
  // Checked first: a missing var fails every token the same way, so it
  // must not be mistaken for a token-side problem in the logs.
  if (!env.SUPABASE_URL) return { ok: false, reason: "config_missing", alg: null };

  const header = request.headers.get("Authorization") || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return { ok: false, reason: "missing", alg: null };
  const [headerB64, payloadB64, sigB64] = match[1].split(".");
  if (!headerB64 || !payloadB64 || !sigB64) return { ok: false, reason: "malformed", alg: null };
  let header_, payload;
  try {
    header_ = JSON.parse(new TextDecoder().decode(base64urlDecode(headerB64)));
    payload = JSON.parse(new TextDecoder().decode(base64urlDecode(payloadB64)));
  } catch { return { ok: false, reason: "malformed", alg: null }; }

  // Require exactly ES256; split out HS256 as legacy_token (old-key tokens,
  // counted separately from garbage) — still rejected either way, never
  // accepted.
  if (header_.alg !== "ES256") {
    return { ok: false, reason: header_.alg === "HS256" ? "legacy_token" : "bad_alg", alg: header_.alg || null };
  }

  if (typeof header_.kid !== "string" || !header_.kid) return { ok: false, reason: "missing_kid", alg: header_.alg };

  if (!payload.exp || payload.exp * 1000 < Date.now() - CLOCK_SKEW_MS) return { ok: false, reason: "expired", alg: header_.alg };
  if (payload.nbf && payload.nbf * 1000 > Date.now() + CLOCK_SKEW_MS) return { ok: false, reason: "not_yet_valid", alg: header_.alg };
  if (payload.iss !== `${env.SUPABASE_URL}/auth/v1`) return { ok: false, reason: "bad_iss", alg: header_.alg };
  if (payload.aud !== "authenticated") return { ok: false, reason: "bad_aud", alg: header_.alg };
  if (payload.role !== "authenticated") return { ok: false, reason: "bad_role", alg: header_.alg };

  let keys;
  try { keys = await getJwksAllowingForceRefetch(env, header_.kid); }
  catch { return { ok: false, reason: "jwks_unavailable", alg: header_.alg }; }
  const jwk = keys.find((k) => k.kid === header_.kid);
  if (!jwk) return { ok: false, reason: "unknown_kid", alg: header_.alg };
  try {
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key,
      base64urlDecode(sigB64), new TextEncoder().encode(`${headerB64}.${payloadB64}`));
    if (!ok) return { ok: false, reason: "bad_signature", alg: header_.alg };
  } catch { return { ok: false, reason: "verify_error", alg: header_.alg }; }

  if (typeof payload.sub !== "string" || !payload.sub) return { ok: false, reason: "missing_sub", alg: header_.alg };

  return { ok: true, sub: payload.sub, alg: header_.alg };
}

// Daily AI spend limit. One small counter object per learner per day; its name
// is a one-way hash, so the raw user id is never stored. LIMIT_MODE is "log"
// (count and report, block nobody), "enforce", or anything else for off. If
// anything here fails or is slow, the AI call goes ahead and the log says so.
const LIMIT_TIMEOUT_MS = 300; // PROPOSAL
const LIMIT_KEEP_MS = 48 * 60 * 60 * 1000; // PROPOSAL: a counter deletes itself after this
// Work a learner starts afresh. Everything else belongs to a lesson already
// under way, and is stopped only by the higher hard cap.
const NEW_WORK_INTENTS = new Set([
  "student_and_needs", "chat_reply", "dictionary", "thesaurus", "heard_explain",
  "australia_ask", "diary_feedback", "diary_resources", "vocab_review",
]);

export class SpendCounter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS calls (id TEXT PRIMARY KEY, usd REAL NOT NULL)");
  }
  // Checks and reserves in one step, so parallel calls cannot slip past a cap.
  async begin({ id, reserve, newWorkCap, hardCap, enforce }) {
    const sql = this.ctx.storage.sql;
    const used = sql.exec("SELECT COALESCE(SUM(usd), 0) AS t FROM calls").one().t;
    const over = hardCap !== null && used + reserve > hardCap ? "hard"
      : newWorkCap !== null && used >= newWorkCap ? "new_work" : null;
    if (over && enforce) return { used, over };
    sql.exec("INSERT OR REPLACE INTO calls VALUES (?, ?)", id, reserve);
    await this.keepAlarm();
    return { used, over };
  }
  // Replaces the reservation with the real cost.
  async finish({ id, usd }) {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO calls VALUES (?, ?)", id, usd);
    await this.keepAlarm();
  }
  async keepAlarm() {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + LIMIT_KEEP_MS);
  }
  async alarm() { await this.ctx.storage.deleteAll(); }
}

function capOf(value) {
  const n = Number(value);
  return value && Number.isFinite(n) && n > 0 ? n : null; // not a number yet = no cap
}

async function openLimit(env, verification, intent, reserve) {
  const mode = env.LIMIT_MODE;
  if (mode !== "log" && mode !== "enforce") return null;
  // A learner whose token cannot be checked because of a fault on our side is
  // not treated like a caller with no login.
  const kind = verification.ok ? "learner"
    : ["jwks_unavailable", "config_missing"].includes(verification.reason) ? "unchecked" : "no_login";
  const newWorkCap = kind === "learner" && NEW_WORK_INTENTS.has(intent) ? capOf(env.LIMIT_NEW_WORK_USD) : null;
  const hardCap = capOf(kind === "learner" ? env.LIMIT_HARD_USD : kind === "unchecked" ? env.LIMIT_UNCHECKED_USD : env.LIMIT_NO_LOGIN_USD);
  const limit = { kind, id: crypto.randomUUID(), stub: null, blocked: false };
  let timer;
  try {
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney" }).format(new Date());
    const who = new TextEncoder().encode(`${day}|${kind}|${verification.ok ? verification.sub : ""}`);
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", who))].map((b) => b.toString(16).padStart(2, "0")).join("");
    limit.stub = env.SPEND.get(env.SPEND.idFromName(hash));
    const asked = limit.stub.begin({ id: limit.id, reserve, newWorkCap, hardCap, enforce: mode === "enforce" });
    asked.catch(() => {}); // a late failure after the timeout is already handled
    const seen = await Promise.race([
      asked,
      new Promise((_, no) => { timer = setTimeout(() => no(new Error("limit_timeout")), LIMIT_TIMEOUT_MS); }),
    ]);
    limit.blocked = mode === "enforce" && !!seen.over;
    console.log(JSON.stringify({ type: "limit_check", mode, kind, intent, used_usd: parseFloat(seen.used.toFixed(6)), over: seen.over, blocked: limit.blocked }));
  } catch (e) {
    console.log(JSON.stringify({ type: "limit_check", mode, kind, intent, failed: String((e && e.message) || e), blocked: false }));
  } finally { clearTimeout(timer); }
  return limit;
}

async function closeLimit(limit, usd) {
  if (!limit || !limit.stub) return;
  try { await limit.stub.finish({ id: limit.id, usd }); }
  catch (e) { console.log(JSON.stringify({ type: "limit_finish_failed", kind: limit.kind, error: String((e && e.message) || e) })); }
}

function reply(status, body, headers) {
  if (body === undefined) return new Response(null, { status, headers });
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json" },
  });
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin");
    if (!isAllowedOrigin(origin)) {
      // No CORS headers on a rejected origin — nothing to echo back, and
      // a browser enforces CORS anyway, so this also covers a non-browser
      // caller (curl, a script) that sent no Origin header at all.
      return reply(403, { error: { type: "origin_not_allowed", message: "This origin is not permitted to call this service." } }, {});
    }
    const headers = corsHeaders(origin);
    if (request.method === "OPTIONS") return reply(200, undefined, headers);
    if (request.method !== "POST") {
      return reply(405, { error: { type: "method_not_allowed", message: "Use POST." } }, headers);
    }
    const verification = await verifyToken(request, env).catch((e) => ({ ok: false, reason: "error", alg: null, error: String(e) }));
    console.log(JSON.stringify({
      type: "auth_check",
      ok: verification.ok,
      reason: verification.reason || null,
      alg: verification.alg || null,
      enforce: env.ENFORCE_AUTH === "true",
    }));
    // jwks_unavailable is excepted from enforcement — NOT a decided rule;
    // has no effect in log-only mode either way (ENFORCE_AUTH is "false").
    // The owner decides this carve-out before enforcing is ever turned on.
    if (env.ENFORCE_AUTH === "true" && !verification.ok && verification.reason !== "jwks_unavailable") {
      return reply(401, { error: { type: "unauthorized", message: "Sign-in required." } }, headers);
    }
    const apiKey = env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      return reply(500, { error: { type: "config_error", message: "Server API key not set." } }, headers);
    }
    let body = null;
    try { body = await request.json(); } catch (e) { body = null; }
    const prompt = body && body.prompt;
    if (!prompt || typeof prompt !== "string") {
      return reply(400, { error: { type: "bad_request", message: "Body must be { prompt: string }." } }, headers);
    }
    // B2 (owner-approved 2026-12-10): reject, never truncate. A prompt this
    // app can legitimately build tops out well under this — see the sizing
    // note in claude/proxy-protection-findings-and-intended-diff-2026-12-09.md
    // and its 2026-12-10 follow-up. Set generously above that so normal
    // lessons and long Ask Leo chats are never affected; this is a ceiling
    // against misuse, not a working limit.
    const MAX_PROMPT_CHARS = 60000;
    if (prompt.length > MAX_PROMPT_CHARS) {
      return reply(400, { error: { type: "prompt_too_large", message: `Prompt exceeds the ${MAX_PROMPT_CHARS}-character limit.` } }, headers);
    }
    const intent = (body && body.intent) || "untagged";
    // B2: only intents the app actually sends may reach the Anthropic call.
    // Confirmed by grep across App.jsx (2026-12-10) -- 24 distinct strings,
    // plus blueprint_retry, which the app does not currently send but which
    // this worker's own MAX_TOKENS_BY_INTENT table already names, so it is
    // kept here rather than silently dropped.
    const ALLOWED_INTENTS = new Set([
      "ask_leo_check", "ask_leo_explain", "ask_leo_question", "ask_leo_reply",
      "australia_ask", "blueprint", "blueprint_retry", "chat_reply", "diary_feedback",
      "diary_resources", "dictionary", "educational_review", "grammar_section",
      "heard_explain", "lesson_summary", "own_word_reply", "section_retry",
      "skill_section", "speaking_reply", "student_and_needs", "thesaurus",
      "vocab_card", "vocab_gloss", "vocab_review", "warmup_free_response",
    ]);
    if (!ALLOWED_INTENTS.has(intent)) {
      return reply(400, { error: { type: "intent_not_allowed", message: "Unrecognised intent." } }, headers);
    }
    const MAX_TOKENS_DEFAULT = 8000;
    const MAX_TOKENS_BY_INTENT = { blueprint: 16000, blueprint_retry: 16000 };
    const maxTokens = MAX_TOKENS_BY_INTENT[intent] || MAX_TOKENS_DEFAULT;
    // Reserve the most this call could cost (2 characters per token is a
    // cautious guess), then swap in the real cost below.
    const reserve = ((prompt.length / 2) * 3.00 + maxTokens * 15.00) / 1_000_000;
    const limit = await openLimit(env, verification, intent, reserve);
    if (limit && limit.blocked) {
      return reply(429, { error: { type: "daily_limit", message: "Daily AI limit reached." } }, headers);
    }
    try {
      const upstream = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: "claude-sonnet-5",
          max_tokens: maxTokens,
          messages: [{ role: "user", content: prompt }],
          // The closing summary must reach a phone before the browser gives up.
          ...(intent === "lesson_summary" ? { output_config: { effort: "low" } } : {}),
        }),
      });
      const data = await upstream.json();
      const _u = data.usage || {};
      const _inputCost = ((_u.input_tokens || 0) / 1_000_000) * 3.00;
      const _outputCost = ((_u.output_tokens || 0) / 1_000_000) * 15.00;
      const _cacheReadCost = ((_u.cache_read_input_tokens || 0) / 1_000_000) * 0.30;
      const _cacheWriteCost = ((_u.cache_creation_input_tokens || 0) / 1_000_000) * 3.75;
      const _totalCost = _inputCost + _outputCost + _cacheReadCost + _cacheWriteCost;
      console.log(JSON.stringify({
        type: "token_usage",
        lessonId: request.headers.get("x-lesson-id") || "no-lesson-id",
        intent,
        input_tokens: _u.input_tokens || 0,
        output_tokens: _u.output_tokens || 0,
        cache_read: _u.cache_read_input_tokens || 0,
        cache_write: _u.cache_creation_input_tokens || 0,
        cost_usd: parseFloat(_totalCost.toFixed(6)),
      }));
      ctx.waitUntil(closeLimit(limit, _totalCost));
      return reply(upstream.status, data, headers);
    } catch (err) {
      ctx.waitUntil(closeLimit(limit, 0));
      console.error("[ask-leo-proxy] upstream call failed:", { intent, error: err && err.message });
      return reply(502, { error: { type: "upstream_error", message: "Could not reach the AI service." } }, headers);
    }
  },
};
