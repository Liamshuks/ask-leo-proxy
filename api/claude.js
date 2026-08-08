export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-lesson-id");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") {
    return res.status(405).json({ error: { type: "method_not_allowed", message: "Use POST." } });
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: { type: "config_error", message: "Server API key not set." } });
  }
  const prompt = req.body && req.body.prompt;
  if (!prompt || typeof prompt !== "string") {
    return res.status(400).json({ error: { type: "bad_request", message: "Body must be { prompt: string }." } });
  }
  const intent = (req.body && req.body.intent) || "untagged";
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

    // ---- Per-lesson cost logging (diagnostic) ----
    // Captures token usage per API call, tagged by intent and lesson ID,
    // so Vercel logs can be summed per lesson for real cost-per-lesson data.
    // Rates below are Sonnet at time of writing — verify against current
    // pricing if the model changes.
    // REMOVE this block once per-lesson cost figures are established.
    const _u = data.usage || {};
    const _inputCost  = ((_u.input_tokens  || 0) / 1_000_000) * 3.00;
    const _outputCost = ((_u.output_tokens || 0) / 1_000_000) * 15.00;
    const _cacheReadCost  = ((_u.cache_read_input_tokens  || 0) / 1_000_000) * 0.30;
    const _cacheWriteCost = ((_u.cache_creation_input_tokens || 0) / 1_000_000) * 3.75;
    const _totalCost = _inputCost + _outputCost + _cacheReadCost + _cacheWriteCost;
    const _lessonId = req.headers["x-lesson-id"] || "no-lesson-id";
    console.log(JSON.stringify({
      type: "token_usage",
      lessonId: _lessonId,
      intent,
      input_tokens:  _u.input_tokens  || 0,
      output_tokens: _u.output_tokens || 0,
      cache_read:    _u.cache_read_input_tokens    || 0,
      cache_write:   _u.cache_creation_input_tokens || 0,
      cost_usd: parseFloat(_totalCost.toFixed(6)),
    }));
    // ---- End cost logging ----

    return res.status(upstream.status).json(data);
  } catch (err) {
    console.error("[ask-leo-proxy] upstream call failed:", { intent, error: err && err.message });
    return res.status(502).json({
      error: { type: "upstream_error", message: "Could not reach the AI service." },
    });
  }
}
