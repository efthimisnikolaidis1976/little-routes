// Little Routes AI server — Cloudflare Worker.
// Keeps your Anthropic API key secret; the app only talks to this Worker.
// Settings (Cloudflare dashboard → your Worker → Settings → Variables and Secrets):
//   ANTHROPIC_API_KEY  (Secret)  your key from console.anthropic.com
//   ALLOWED_ORIGINS    (Text)    https://efthimisnikolaidis1976.github.io
//   MODEL_DEFAULT      (Text, optional) default: claude-sonnet-5-5
//   MODEL_QUICK        (Text, optional) default: claude-haiku-5-5
//   HOURLY_LIMIT       (Text, optional) requests per visitor per hour, default 40

const SYSTEM = "You are Little Routes, a calm local guide for families with young children. " +
  "Only help with family days out, places, routes, transport, food and geography. " +
  "If asked for anything else, reply with {\"error\":\"off-topic\"}. Always follow the requested JSON format exactly.";

const hits = new Map(); // simple per-instance rate limit

function cors(origin, allowed) {
  const ok = allowed.includes(origin);
  return {
    "Access-Control-Allow-Origin": ok ? origin : allowed[0] || "null",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

export default {
  async fetch(req, env) {
    const allowed = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
    const origin = req.headers.get("Origin") || "";
    const headers = { ...cors(origin, allowed), "Content-Type": "application/json" };
    const url = new URL(req.url);

    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (url.pathname === "/health") return new Response(JSON.stringify({ ok: true, key: !!env.ANTHROPIC_API_KEY, origins: allowed }), { headers });
    if (url.pathname !== "/ai" || req.method !== "POST") return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers });
    if (!allowed.includes(origin)) return new Response(JSON.stringify({ error: "origin_not_allowed" }), { status: 403, headers });
    if (!env.ANTHROPIC_API_KEY) return new Response(JSON.stringify({ error: "server_not_configured" }), { status: 500, headers });

    // rate limit per visitor IP
    const ip = req.headers.get("CF-Connecting-IP") || "?";
    const hour = Math.floor(Date.now() / 3600000);
    const key = ip + ":" + hour;
    const n = (hits.get(key) || 0) + 1;
    hits.set(key, n);
    if (hits.size > 5000) hits.clear();
    if (n > Number(env.HOURLY_LIMIT || 40)) return new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers });

    let body;
    try { body = await req.json(); } catch { return new Response(JSON.stringify({ error: "bad_json" }), { status: 400, headers }); }
    const prompt = String(body.prompt || "").slice(0, 8000);
    if (!prompt) return new Response(JSON.stringify({ error: "empty" }), { status: 400, headers });
    const quick = body.tier === "quick";
    const model = quick ? (env.MODEL_QUICK || "claude-haiku-5-5") : (env.MODEL_DEFAULT || "claude-sonnet-5-5");

    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        max_tokens: quick ? 400 : 2500,
        system: SYSTEM,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (r.status === 429) return new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers });
    if (!r.ok) {
      let detail = "";
      try { const e = await r.json(); detail = (e.error && e.error.message) || ""; } catch {}
      return new Response(JSON.stringify({ error: "upstream_" + r.status, detail: detail.slice(0, 160) }), { status: 502, headers });
    }
    const j = await r.json();
    const text = (j.content || []).filter(c => c.type === "text").map(c => c.text).join("");
    return new Response(JSON.stringify({ text, truncated: j.stop_reason === "max_tokens" }), { headers });
  },
};
