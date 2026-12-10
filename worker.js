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
    "Access-Control-Allow-Headers": "Content-Type, x-lesson-id",
    "Vary": "Origin",
  };
}

function reply(status, body, headers) {
  if (body === undefined) return new Response(null, { status, headers });
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json" },
  });
}

export default {
  async fetch(request, env) {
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
    const intent = (body && body.intent) || "untagged";
    const MAX_TOKENS_DEFAULT = 8000;
    const MAX_TOKENS_BY_INTENT = { blueprint: 16000, blueprint_retry: 16000 };
    const maxTokens = MAX_TOKENS_BY_INTENT[intent] || MAX_TOKENS_DEFAULT;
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
      return reply(upstream.status, data, headers);
    } catch (err) {
      console.error("[ask-leo-proxy] upstream call failed:", { intent, error: err && err.message });
      return reply(502, { error: { type: "upstream_error", message: "Could not reach the AI service." } }, headers);
    }
  },
};
