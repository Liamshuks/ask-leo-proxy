const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, x-lesson-id",
};

function reply(status, body) {
  if (body === undefined) return new Response(null, { status, headers: CORS });
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return reply(200);
    if (request.method !== "POST") {
      return reply(405, { error: { type: "method_not_allowed", message: "Use POST." } });
    }
    const apiKey = env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      return reply(500, { error: { type: "config_error", message: "Server API key not set." } });
    }
    let body = null;
    try { body = await request.json(); } catch (e) { body = null; }
    const prompt = body && body.prompt;
    if (!prompt || typeof prompt !== "string") {
      return reply(400, { error: { type: "bad_request", message: "Body must be { prompt: string }." } });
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
      return reply(upstream.status, data);
    } catch (err) {
      console.error("[ask-leo-proxy] upstream call failed:", { intent, error: err && err.message });
      return reply(502, { error: { type: "upstream_error", message: "Could not reach the AI service." } });
    }
  },
};
