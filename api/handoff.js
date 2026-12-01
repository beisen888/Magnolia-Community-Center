// Sign-in handoff for the home-screen app. On iPhone, an email sign-in link opens in Safari, not in the
// home-screen app, and the two don't share a login. So the app asks for a link carrying a random code
// (?handoff=...). When Safari opens that link and signs in, it posts its session here under the code;
// the app, polling with the same code, picks it up once and is signed in. Codes expire after 15 minutes.
//   POST /api/handoff  { code, refresh_token }  with  Authorization: Bearer <access token>
//   GET  /api/handoff?code=...                  → { refresh_token } once, or { pending: true }
// Needs Vercel env var SUPABASE_SECRET_KEY (already used by /api/notify).
const fs = require("fs");
const path = require("path");
const vm = require("vm");
function loadConfig() {
  const sandbox = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(process.cwd(), "config.js"), "utf8"), sandbox);
  return sandbox.window.MAGNOLIA;
}
const okCode = (c) => typeof c === "string" && /^[A-Za-z0-9_-]{32,64}$/.test(c);

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const env = process.env, cfg = loadConfig();
    const secret = (env.SUPABASE_SECRET_KEY || "").trim();
    if (!secret) return res.status(500).json({ error: "SUPABASE_SECRET_KEY not set in Vercel" });
    const sbUrl = env.SUPABASE_URL || cfg.supabaseUrl;
    const H = { apikey: secret, "Content-Type": "application/json" };
    if (secret.startsWith("eyJ")) H.Authorization = `Bearer ${secret}`;
    const rest = (q, opt = {}) => fetch(`${sbUrl}/rest/v1/${q}`, { ...opt, headers: { ...H, ...(opt.headers || {}) } });
    const cutoff = new Date(Date.now() - 15 * 60 * 1000).toISOString();

    if (req.method === "POST") {
      const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
      const { code, refresh_token } = body;
      if (!okCode(code) || typeof refresh_token !== "string" || !refresh_token) return res.status(400).json({ error: "bad request" });
      // the caller must really be signed in: check its access token with Supabase
      const tok = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const who = await fetch(`${sbUrl}/auth/v1/user`, { headers: { apikey: cfg.supabaseAnonKey, Authorization: `Bearer ${tok}` } });
      if (!who.ok) return res.status(401).json({ error: "not signed in" });
      await rest(`signin_handoff?created_at=lt.${encodeURIComponent(cutoff)}`, { method: "DELETE" });
      const r = await rest("signin_handoff", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ code, refresh_token }) });
      if (!r.ok) return res.status(500).json({ error: "couldn't save" });
      return res.status(200).json({ ok: true });
    }

    const code = (req.query || {}).code;
    if (!okCode(code)) return res.status(400).json({ error: "bad request" });
    const r = await rest(`signin_handoff?code=eq.${code}&created_at=gte.${encodeURIComponent(cutoff)}&select=refresh_token`);
    const rows = r.ok ? await r.json() : [];
    if (!rows.length) return res.status(200).json({ pending: true });
    await rest(`signin_handoff?code=eq.${code}`, { method: "DELETE" });   // one use only
    return res.status(200).json({ refresh_token: rows[0].refresh_token });
  } catch (e) {
    return res.status(500).json({ error: String((e && e.message) || e).slice(0, 120) });
  }
};
