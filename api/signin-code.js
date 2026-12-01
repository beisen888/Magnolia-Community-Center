// HR sign-in codes: HR taps "Sign-in code" next to an employee and gets a 6-digit code to hand them.
// The employee signs in inside the app with their email + that code. No email is sent, so there's no
// hourly email limit and iPhone home-screen apps never bounce out to Safari.
// Under the hood the code is the account's password: this creates the login if needed (linked to the
// employee HR already added) or sets a new code on an existing one. A new code replaces the old one.
//   POST /api/signin-code  { employeeId, email? }   with  Authorization: Bearer <HR access token>
// Needs Vercel env var SUPABASE_SECRET_KEY (already used by /api/notify).
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const crypto = require("crypto");
function loadConfig() {
  const sandbox = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(process.cwd(), "config.js"), "utf8"), sandbox);
  return sandbox.window.MAGNOLIA;
}
const okEmail = (e) => typeof e === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 200;
const okId = (id) => typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id);

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  try {
    const env = process.env, cfg = loadConfig();
    const secret = (env.SUPABASE_SECRET_KEY || "").trim();
    if (!secret) return res.status(500).json({ error: "SUPABASE_SECRET_KEY not set in Vercel" });
    const sbUrl = env.SUPABASE_URL || cfg.supabaseUrl;
    const H = { apikey: secret, "Content-Type": "application/json" };
    if (secret.startsWith("eyJ")) H.Authorization = `Bearer ${secret}`;
    const rest = (q, opt = {}) => fetch(`${sbUrl}/rest/v1/${q}`, { ...opt, headers: { ...H, ...(opt.headers || {}) } });
    const admin = (p, opt = {}) => fetch(`${sbUrl}/auth/v1/admin/${p}`, { ...opt, headers: { ...H, ...(opt.headers || {}) } });

    // only HR: ask the database whether the caller is an admin, using the caller's own token
    const tok = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const chk = await fetch(`${sbUrl}/rest/v1/rpc/is_admin`, { method: "POST", headers: { apikey: cfg.supabaseAnonKey, Authorization: `Bearer ${tok}`, "Content-Type": "application/json" }, body: "{}" });
    if (!chk.ok || (await chk.json()) !== true) return res.status(403).json({ error: "Only HR can make sign-in codes." });

    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
    const { employeeId } = body;
    if (!okId(employeeId)) return res.status(400).json({ error: "Pick an employee." });
    const er = await rest(`employees?id=eq.${employeeId}&select=id,name,email,user_id`);
    const emp = er.ok ? (await er.json())[0] : null;
    if (!emp) return res.status(404).json({ error: "Employee not found." });

    const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
    let email = (emp.email || "").trim().toLowerCase(), userId = emp.user_id;

    if (userId) {
      const r = await admin(`users/${userId}`, { method: "PUT", body: JSON.stringify({ password: code, email_confirm: true }) });
      if (!r.ok) return res.status(500).json({ error: "Couldn't set the code. Try again." });
      if (!email) { const u = await r.json(); email = (u.email || "").toLowerCase(); }
      return res.status(200).json({ code, email, name: emp.name });
    }

    // no login yet: HR gives their email once, and we create it and link it to this employee
    const given = String(body.email || email || "").trim().toLowerCase();
    if (!okEmail(given)) return res.status(400).json({ error: "Type their email first.", needEmail: true });
    const taken = await rest(`employees?email=eq.${encodeURIComponent(given)}&user_id=not.is.null&id=neq.${employeeId}&select=id,name`);
    const other = taken.ok ? await taken.json() : [];
    if (other.length) return res.status(409).json({ error: `${given} already belongs to ${other[0].name || "someone else"}. Use the code button on their row instead.` });

    const cr = await admin("users", { method: "POST", body: JSON.stringify({ email: given, password: code, email_confirm: true, user_metadata: { name: emp.name || "" } }) });
    if (!cr.ok) {
      const t = await cr.text();
      if (/already|registered|exists/i.test(t)) return res.status(409).json({ error: `${given} already has a login. Ask them to sign in once with the email link, then make a code from their row.` });
      return res.status(500).json({ error: "Couldn't create the login. Try again." });
    }
    userId = (await cr.json()).id;
    // signing up made a blank employee row for this login: remove it and link HR's row instead
    await rest(`employees?user_id=eq.${userId}&id=neq.${employeeId}`, { method: "DELETE" });
    const up = await rest(`employees?id=eq.${employeeId}`, { method: "PATCH", body: JSON.stringify({ user_id: userId, email: given }) });
    if (!up.ok) return res.status(500).json({ error: "Login made, but linking it failed. Try again." });
    return res.status(200).json({ code, email: given, name: emp.name, created: true });
  } catch (e) {
    return res.status(500).json({ error: String((e && e.message) || e).slice(0, 120) });
  }
};
