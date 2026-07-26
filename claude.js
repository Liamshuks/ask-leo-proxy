// Ask Leo — server-side proxy for the Anthropic API 
// Deploy as a Vercel serverless function at:  /api/claude
// File location in your Vercel project:        api/claude.js
//
// The app calls THIS, not api.anthropic.com. This function holds the
// secret API key server-side and forwards the request to Anthropic.
//
// SETUP (once):
//   1. In the Vercel project settings, add an Environment Variable:
//        Name:  ANTHROPIC_API_KEY
//        Value: <your secret key from console.anthropic.com>
//   2. Deploy. Your proxy URL becomes e.g. https://your-project.vercel.app/api/claude
//   3. In the app's liveAskClaude, point the fetch at that URL and send { prompt }.
//
// The key lives ONLY in the environment variable. It never reaches the browser.
export default async function handler(req, res) {
  // Allow the app (any origin, or lock to your app's domain) to call this.
  res.setHeader("Access-Control-Allow-Origin", "*"); // tighten to your app domain in production
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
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
  try {
    const upstream = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,                 // <- the key the app never sees
        "anthropic-version": "2023-06-01",   // <- required version header
      },
      body: JSON.stringify({
        model: "claude-sonnet-5",            // <- current Sonnet (verified 26 Jul 2026); verify against docs before each change
        max_tokens: 8000,                    // <- raised from 4000 (26 Jul 2026): blueprint stage was truncating; see Genesis ruling + Part B schema trim
        messages: [{ role: "user", content: prompt }],
      }),
    });
    const data = await upstream.json();
    // Pass Anthropic's status and body straight through (including its clean error shape).
    return res.status(upstream.status).json(data);
  } catch (err) {
    console.error("[ask-leo-proxy] upstream call failed:", err && err.message);
    return res.status(502).json({
      error: { type: "upstream_error", message: "Could not reach the AI service." },
    });
  }
}
