/*
 * Data layer. app.js only talks to the object createBackend() returns, so the app works the same
 * in Preview mode (demo data in this browser) and Live mode (Supabase).
 *
 * load(from, to) → { teams, homes, employees, signups, residents, clusters, waitlist, settings }
 *   teams:     [{ id, key, name, shortName, description, activities[], needsLicense, needs[6], staffing, color, sort, active }]
 *              staffing: "fixed" (one pool per block) | "home" (per house) | "cluster" (per monthly outing cluster)
 *   homes:     [{ id, name, cluster, location, residents, sort }]   (home.cluster is unused)
 *   employees: [{ id, userId, name, email, level, hireDate, weeklyTarget, hasLicense, hasCna, teams[], quizTeam, active, demo }]
 *   signups:   [{ id, employeeId, date, block, teamId, homeId, clusterNo }]
 *   residents: [{ id, firstName, homeId, ownDsp, active, demo }]
 *   clusters:  [{ month: "YYYY-MM", residentId, clusterNo }]
 *   waitlist:  [{ id, employeeId, date, block, teamId, homeId, clusterNo, createdAt }]
 *   temps:     [{ date, block, teamId, homeId, clusterNo, count }]   temp (agency) DSPs HR booked; they fill spots
 *   timeOff:   [{ id, employeeId, day, note }]            days a DSP can't work
 *   offers:    [{ id, signupId, fromId, toId, status }]   shift swaps: open → claimed → approved by HR / Lead DSP
 *   callouts:  [{ id, employeeId, date, block, teamId, homeId, clusterNo, reason, filledBy, createdAt }]  (HR sees all, DSPs their own)
 *   timeEntries: [{ id, employeeId, shiftDate, block, schedStart, schedEnd, clockIn, clockOut, inLoc, outLoc, note, editedAt }]  time clock
 *   settings:  { announcement, lockedWeeks[], vapidPublic }
 */
const SUPABASE_CDN = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";
const WAITLIST_MAX = 10, CLUSTER_MAX = 8, DROP_HOURS = 72;   // cancel only 3+ days ahead, and only with someone waiting

/* ---------- 2-week sign-up cycles, by rank ---------- */
const RANKS = ["Lead DSP", "DSP II", "DSP I"];
/* Two-week cycles, Monday to Sunday, counted from a fixed Monday. Sign-up for a cycle opens 2 weeks before it starts:
 * Priority (new hires and merit winners) day 1, Lead DSPs day 2, DSP IIs day 3, DSP Is day 4. It closes the Thursday
 * before the cycle starts, so HR has 4 days to fill gaps. Same rule as signup_window() in supabase/dsp.sql. */
const CYCLE_ANCHOR = "2026-11-30";
function cycleOf(date) {   // any date → the Monday its 2-week cycle starts
  const a = new Date(CYCLE_ANCHOR + "T12:00"), d = new Date(String(date).slice(0, 10) + "T12:00");
  const k = Math.floor(Math.round((d - a) / 864e5) / 14), x = new Date(a); x.setDate(a.getDate() + 14 * k); return isoDate(x);
}
function signupWindow(date) {   // any date in a cycle → that cycle's sign-up dates
  const s = new Date(cycleOf(date) + "T12:00"), plus = (n) => { const x = new Date(s); x.setDate(s.getDate() + n); return isoDate(x); };
  return { cycle: plus(0), end: plus(13), prio: plus(-14), lead: plus(-13), ii: plus(-12), i: plus(-11), close: plus(-4) };
}
const rankOpens = (w, level) => (level === "Demo" ? "2000-01-01" : level === "Priority" ? w.prio : level === "Lead DSP" ? w.lead : level === "DSP II" ? w.ii : w.i);
/* new hires (hired within 30 days of a cycle starting) and merit award winners for that cycle pick first */
function hasPriority(emp, date) {
  if (!emp) return false;
  const c = cycleOf(date);
  if (emp.priorityMonth === c) return true;
  if (!emp.hireDate) return false;
  return new Date(emp.hireDate + "T12:00") >= new Date(new Date(c + "T12:00").getTime() - 30 * 864e5);
}
/* can someone at this level pick shifts on this date, today? */
function pickOpen(level, date, today) { if (level === "Demo") return true; const w = signupWindow(date); return today >= rankOpens(w, level) && today <= w.close; }
/* has this level's window for that cycle opened (waitlists stay open after sign-up closes) */
function pickOpened(level, date, today) { return level === "Demo" || today >= rankOpens(signupWindow(date), level); }

/* ---------------- staffing rules (shared by both backends and the UI) ---------------- */
const DAY0 = Date.UTC(2000, 0, 3);
function dayIndex(ds) { const [y, m, d] = ds.split("-").map(Number); return Math.round((Date.UTC(y, m - 1, d) - DAY0) / 864e5); }
function workBlocks(team) { return (team.needs || []).map((n, i) => (n > 0 ? i : -1)).filter((i) => i >= 0); }
/* each outing cluster goes out once a day; its block rotates day to day (same formula as the database) */
function clusterBlock(team, ds, c) { const bl = workBlocks(team); return bl.length ? bl[(dayIndex(ds) + c) % bl.length] : -1; }
/* { clusterNo: { no, members: [resident], ones } } for one month */
function clusterMap(clusters, residents, month) {
  const out = {};
  for (const c of clusters) if (c.month === month) {
    const r = residents.find((x) => x.id === c.residentId); if (!r || r.active === false) continue;
    const g = (out[c.clusterNo] ||= { no: c.clusterNo, members: [], ones: 0 });
    g.members.push(r); if (r.ownDsp) g.ones++;
  }
  return out;
}
/* DSPs needed for one slot; -1 = no such slot (wrong house/cluster for this team) */
function slotNeed(team, ds, block, homeId, clusterNo, ctx) {
  if (!team || team.active === false) return 0;
  const base = team.needs[block] || 0; if (!base) return 0;
  if (team.staffing === "home") return clusterNo == null && homeId != null && ctx.homes.some((h) => h.id === homeId) ? base : -1;
  if (team.staffing === "cluster") {
    if (homeId != null) return -1;
    const cm = clusterMap(ctx.clusters, ctx.residents, ds.slice(0, 7));
    if (!Object.keys(cm).length) return clusterNo == null ? base : -1;
    const g = clusterNo != null && cm[clusterNo];
    if (!g || clusterBlock(team, ds, clusterNo) !== block) return -1;
    return base + g.ones;
  }
  return homeId == null && clusterNo == null ? base : -1;
}
const toEntry = (x) => ({ id: x.id, employeeId: x.employee_id, shiftDate: x.shift_date, block: x.block, schedStart: x.sched_start, schedEnd: x.sched_end,
  clockIn: x.clock_in, clockOut: x.clock_out, inLoc: x.in_lat != null ? { lat: x.in_lat, lng: x.in_lng, acc: x.in_acc } : null,
  outLoc: x.out_lat != null ? { lat: x.out_lat, lng: x.out_lng, acc: x.out_acc } : null, note: x.note || "", editedAt: x.edited_at, place: x.place || null });
const shiftStart = (ds, block) => { const [y, m, d] = ds.split("-").map(Number); return new Date(y, m - 1, d, block * 4); };

/* deal residents into clusters of at most 8 (people who need their own DSP spread out first) */
function dealClusters(month, residents, existing, rnd) {
  const act = residents.filter((r) => r.active !== false);
  const mine = existing.filter((c) => c.month === month && act.some((r) => r.id === c.residentId));
  if (!act.length) return mine;
  let k = Math.max(Math.ceil(act.length / CLUSTER_MAX), ...mine.map((c) => c.clusterNo), 0);
  const sizes = Array(k + 1).fill(0), ones = Array(k + 1).fill(0);
  for (const c of mine) { sizes[c.clusterNo]++; if (act.find((r) => r.id === c.residentId).ownDsp) ones[c.clusterNo]++; }
  const todo = act.filter((r) => !mine.some((c) => c.residentId === r.id)).map((r) => ({ r, k: rnd() })).sort((a, b) => (b.r.ownDsp - a.r.ownDsp) || a.k - b.k);
  const out = [...mine];
  for (const { r } of todo) {
    let best = 0;
    for (let i = 1; i <= k; i++) if (sizes[i] < CLUSTER_MAX && (!best || sizes[i] < sizes[best] || (sizes[i] === sizes[best] && r.ownDsp && ones[i] < ones[best]))) best = i;
    if (!best) { k++; sizes.push(0); ones.push(0); best = k; }
    out.push({ month, residentId: r.id, clusterNo: best }); sizes[best]++; if (r.ownDsp) ones[best]++;
  }
  return out;
}
function seeded(str) { let h = 2166136261; for (const ch of str) h = Math.imul(h ^ ch.charCodeAt(0), 16777619); return () => { h += 0x6d2b79f5; let t = h; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const monthsBetween = (from, to) => { const out = []; let [y, m] = from.slice(0, 7).split("-").map(Number); const end = to.slice(0, 7); for (;;) { const k = `${y}-${String(m).padStart(2, "0")}`; out.push(k); if (k >= end) break; m++; if (m > 12) { m = 1; y++; } } return out; };

async function resolveConfig() {
  const cfg = { ...window.MAGNOLIA };
  try {
    const r = await fetch("/api/config", { cache: "no-store" });
    if (r.ok && (r.headers.get("content-type") || "").includes("json")) {
      const j = await r.json();
      if (j.supabaseUrl && j.supabaseAnonKey) Object.assign(cfg, j);
    }
  } catch (_) {}
  return cfg;
}

async function createBackend() {
  const cfg = await resolveConfig();
  if (cfg.supabaseUrl && cfg.supabaseAnonKey) {
    try { return await supabaseBackend(cfg); } catch (e) { console.warn("Supabase unavailable, using preview", e); }
  }
  return previewBackend(cfg);
}

const friendlyError = (msg) => { const e = new Error(msg); e.friendly = msg; return e; };
const sameSlot = (a, b) => a.date === b.date && a.block === b.block && a.teamId === b.teamId && (a.homeId ?? null) === (b.homeId ?? null) && (a.clusterNo ?? null) === (b.clusterNo ?? null);

/* ---------------- shared demo data ---------------- */
function demoTeams() {
  return [
    { id: 1, key: "house", name: "House & Daily Living + Job Coaches", shortName: "House & Daily Living", color: 0, sort: 1, needsLicense: false, needs: [2, 2, 2, 2, 2, 2], staffing: "home", active: true,
      description: "Keeps each home running and residents ready for the day, including job prep for Ochsner. You work one house. Covers nights. No driver's license needed.",
      activities: ["Cooking and meal prep", "Meal assistance (Meals on Wheels)", "Cleaning and housekeeping", "Homeroom", "Daily living skills", "Job prep for Ochsner"] },
    { id: 2, key: "campus", name: "On-Campus Activities", shortName: "On-Campus", color: 1, sort: 2, needsLicense: false, needs: [0, 0, 2, 2, 2, 0], staffing: "fixed", active: true,
      description: "Active days on the 11-acre campus: garden, fitness, sports and crafts. No driver's license needed.",
      activities: ["Music garden", "Campus walks", "Arts and crafts", "Board games", "Fitness center", "Sports and wellness classes"] },
    { id: 3, key: "outings", name: "Community Outings", shortName: "Outings", color: 2, sort: 3, needsLicense: true, needs: [0, 0, 2, 2, 2, 0], staffing: "cluster", active: true,
      description: "Shopping, dining and events around New Orleans with one resident cluster (8 or fewer). Driver's license required.",
      activities: ["Lakeside Mall", "Library", "Dollar Tree", "Off-campus lunch", "Community events", "Bowling at Colonial Lanes"] },
    { id: 4, key: "learning", name: "Learning & Community", shortName: "Learning", color: 3, sort: 4, needsLicense: false, needs: [0, 0, 2, 2, 2, 0], staffing: "fixed", active: true,
      description: "Calm, on-campus learning: reading, journaling, music and structured classes.",
      activities: ["Storytelling and reading", "Journaling", "Music appreciation", "Structured learning"] },
  ];
}
function demoHomes() {
  return Array.from({ length: 20 }, (_, i) => ({ id: i + 1, name: `Home ${i + 1}`, cluster: "ABCD"[Math.floor(i / 5)], location: i < 5 ? "Campus" : "Community", residents: 6, sort: i + 1 }));
}
const DEMO_NAMES = ["James", "Mary", "Darnell", "Linda", "Kevin", "Angela", "Tyrone", "Denise", "Brandon", "Monique", "Eric", "Shanice", "Joseph", "Patricia", "Marcus", "Yolanda", "Henry", "Carla",
  "Isaiah", "Renee", "Louis", "Bernadette", "Calvin", "Tasha", "Victor", "Jasmine", "Wendell", "Lorraine", "Oscar", "Keyana", "Raymond", "Felicia", "Terrence", "Gwen", "Alvin", "Dana"];
function demoResidents(homes) {
  const out = []; let id = 1;
  for (const h of homes) for (let g = 1; g <= h.residents; g++) out.push({ id: id++, firstName: DEMO_NAMES[(h.sort * 5 + g * 11) % 36], homeId: h.id, ownDsp: (h.sort * 7 + g) % 9 === 4, active: true, demo: true });
  return out;
}
function demoEmployees(today) {
  const rows = [
    ["Sally Thompson", "DSP I", 40, 40, true, false, ["outings", "house", "learning"]],
    ["Marcus Johnson", "Lead DSP", 900, 40, true, true, ["outings"]],
    ["Keisha Brown", "DSP II", 300, 40, true, false, ["outings", "campus"]],
    ["Andre Williams", "DSP I", 60, 40, true, false, ["outings"]],
    ["Tanya Davis", "Lead DSP", 1400, 40, false, true, ["house"]],
    ["Robert Lee", "DSP II", 420, 40, false, false, ["house"]],
    ["Gloria Martin", "DSP II", 250, 32, false, false, ["house", "learning"]],
    ["Devon Harris", "DSP I", 20, 40, false, false, ["house"]],
    ["Linda Nguyen", "DSP I", 90, 40, false, false, ["house"]],
    ["Chris Jackson", "Lead DSP", 700, 40, true, false, ["campus"]],
    ["Maria Lopez", "DSP II", 365, 40, false, false, ["campus"]],
    ["Jamal Carter", "DSP I", 45, 40, false, false, ["campus", "learning"]],
    ["Brianna White", "Lead DSP", 1100, 40, false, true, ["learning"]],
    ["Ethan Clark", "DSP II", 200, 40, true, false, ["learning", "outings"]],
    ["Nia Robinson", "DSP I", 30, 24, false, false, ["learning"]],
    ["Paul Walker", "DSP II", 500, 40, false, false, ["house", "campus"]],
  ];
  const keyToId = { house: 1, campus: 2, outings: 3, learning: 4 };
  const mk = (id, name, level, days, lic, cna, teams, target = 40) => ({ id, userId: null, name, email: "", level, hireDate: isoDate(addDaysD(today, -days)), weeklyTarget: target, hasLicense: lic, hasCna: cna, teams, quizTeam: null, active: true, demo: true });
  const extra = [];
  // 180 House & Daily Living DSPs: 3 per house per 8-hour shift (nights, days, evenings), so 2 are on every day
  for (let g = 0; g < 180; g++) extra.push(mk("demo-h" + g, `${STAFF_FIRST[g % 20]} ${STAFF_LAST[Math.floor(g / 20)]}`, g % 9 === 3 ? "Lead DSP" : g % 3 === 1 ? "DSP II" : "DSP I", 30 + ((g * 37) % 1500), g % 4 === 0, g % 7 === 0, [1], g % 3 === 2 ? 32 : 40));
  // 24 Community Outings DSPs
  for (let g = 0; g < 24; g++) extra.push(mk("demo-o" + g, `${STAFF_FIRST[(g * 3 + 5) % 20]} ${STAFF_LAST2[g % 6]}`, g % 8 === 0 ? "Lead DSP" : g % 2 ? "DSP II" : "DSP I", 60 + ((g * 53) % 1200), true, g % 5 === 0, [3]));
  return rows.map(([name, level, days, target, lic, cna, keys], i) => ({
    id: "demo-" + i, userId: i === 0 ? "preview-me" : null, name, email: i === 0 ? "sally@example.com" : "", level,
    hireDate: isoDate(addDaysD(today, -days)), weeklyTarget: target, hasLicense: lic, hasCna: cna,
    teams: keys.map((k) => keyToId[k]), quizTeam: null, active: true, demo: true,
  })).concat(extra);
}
const STAFF_FIRST = ["Alicia", "Bernard", "Camille", "Darius", "Elena", "Frank", "Grace", "Hakeem", "Imani", "Jerome", "Kayla", "Lamar", "Monica", "Nathan", "Olivia", "Preston", "Quiana", "Rashad", "Simone", "Trevor"];
const STAFF_LAST = ["Alexander", "Batiste", "Coleman", "Dupre", "Edwards", "Fontenot", "Guidry", "Hebert", "Landry"];
const STAFF_LAST2 = ["Mitchell", "Narcisse", "Okafor", "Picou", "Reed", "Toussaint"];
function demoSignups(employees, teams, ctx, today) {
  const out = []; let id = 1;
  const mod = (a, n) => ((a % n) + n) % n;
  const k5 = (sl) => `${sl.date}|${sl.block}|${sl.teamId}|${sl.homeId ?? ""}|${sl.clusterNo ?? ""}`;
  const cnt = new Map(), busy = new Set(), needs = new Map();
  const need = (sl) => { const k = k5(sl); if (!needs.has(k)) needs.set(k, slotNeed(teams.find((t) => t.id === sl.teamId), sl.date, sl.block, sl.homeId, sl.clusterNo, ctx)); return needs.get(k); };
  const add = (sl) => {   // false if full, not a real slot, or the person is already working then
    const b = `${sl.employeeId}|${sl.date}|${sl.block}`, k = k5(sl), n = need(sl);
    if (busy.has(b) || n <= 0 || (cnt.get(k) || 0) >= n) return false;
    busy.add(b); cnt.set(k, (cnt.get(k) || 0) + 1); out.push({ id: id++, ...sl }); return true;
  };
  const cms = {}, cmOf = (ds) => (cms[ds.slice(0, 7)] ||= clusterMap(ctx.clusters, ctx.residents, ds.slice(0, 7)));
  const outing = teams.find((t) => t.staffing === "cluster");
  // the outing cluster going out in this block with the most room
  const clusterAt = (ds, b) => {
    const cm = cmOf(ds), ok = Object.keys(cm).map(Number).filter((c) => clusterBlock(outing, ds, c) === b);
    const room = (c) => need({ date: ds, block: b, teamId: outing.id, homeId: null, clusterNo: c }) - (cnt.get(k5({ date: ds, block: b, teamId: outing.id, homeId: null, clusterNo: c })) || 0);
    ok.sort((x, y) => room(y) - room(x) || x - y);
    return ok.length && room(ok[0]) > 0 ? ok[0] : null;
  };
  const named = employees.filter((e) => !/^demo-[ho]/.test(e.id));
  named.forEach((e, idx) => {
    const i = idx + 1;
    for (let k = -14; k <= 20; k++) {
      const d = addDaysD(today, k), dow = d.getDay(), ds = isoDate(d);
      if ((dow === 0 || dow === 6) && i % 3 !== 0) continue;
      if (mod(k + i, 7) === 5 || mod(k + i, 7) === 6) continue;
      const t = e.teams[mod(k + i, e.teams.length)], team = teams.find((x) => x.id === t);
      const b = team.key === "house" && i % 4 === 0 ? 0 : 2 + mod(k + i, 2);
      const homeId = team.staffing === "home" ? ctx.homes[(i * 3) % ctx.homes.length].id : null;
      for (const blk of [b, b + 1]) {
        const clusterNo = team.staffing === "cluster" ? clusterAt(ds, blk) : null;
        if (team.staffing === "cluster" && clusterNo == null) continue;
        add({ employeeId: e.id, date: ds, block: blk, teamId: t, homeId, clusterNo });
      }
    }
  });
  for (let k = -14; k <= 20; k++) {
    const ds = isoDate(addDaysD(today, k)), di = dayIndex(ds);
    // house staff: each person has a house and an 8-hour shift, 2 days off a week, and the odd call-out
    for (let g = 0; g < 180; g++) {
      const h = Math.floor(g / 9), p = Math.floor(g / 3) % 3, j = g % 3;
      if (mod(di, 7) === j * 2 || mod(di, 7) === j * 2 + 1) continue;
      if ((g * 31 + di * 17) % 23 === 0) continue;
      for (const blk of [p * 2, p * 2 + 1]) add({ employeeId: "demo-h" + g, date: ds, block: blk, teamId: 1, homeId: ctx.homes[h].id, clusterNo: null });
    }
    if (outing) for (let g = 0; g < 24; g++) {
      if (mod(di + g, 7) >= 5 || (g * 29 + di * 13) % 19 === 0) continue;
      for (const blk of [2 + (g % 2), 3 + (g % 2)]) { const c = clusterAt(ds, blk); if (c != null) add({ employeeId: "demo-o" + g, date: ds, block: blk, teamId: outing.id, homeId: null, clusterNo: c }); }
    }
  }
  return out;
}

/* ---------------- Preview: demo data in localStorage ---------------- */
function previewBackend(cfg) {
  const KEY = "magnolia-dsp-preview-v8";
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const read = () => { try { return JSON.parse(localStorage.getItem(KEY)); } catch (_) { return null; } };
  const write = () => { try { localStorage.setItem(KEY, JSON.stringify(st)); } catch (_) {} };
  // clusters stay the same each month: a new month copies the latest earlier month, then places new residents
  const ensure = (month, reshuffle) => {
    if (reshuffle) st.clusters = st.clusters.filter((c) => c.month !== month);
    else if (!st.clusters.some((c) => c.month === month)) {
      const prev = st.clusters.map((c) => c.month).filter((m) => m < month).sort().pop();
      if (prev) st.clusters = st.clusters.concat(st.clusters.filter((c) => c.month === prev && st.residents.some((r) => r.id === c.residentId && r.active !== false)).map((c) => ({ ...c, month })));
    }
    st.clusters = st.clusters.filter((c) => c.month !== month).concat(dealClusters(month, st.residents, st.clusters, seeded(month + ":" + (st.shuffles[month] || 0))));
  };
  const seed = () => {
    const teams = demoTeams(), homes = demoHomes(), employees = demoEmployees(today), residents = demoResidents(homes);
    const s0 = { teams, homes, employees, residents, clusters: [], shuffles: {}, waitlist: [], temps: [], timeOff: [], offers: [], callouts: [], signups: [], settings: { announcement: "", lockedWeeks: [], vapidPublic: "" }, nextId: 100000, admins: {}, reminders: true };
    st = s0;
    for (const m of monthsBetween(isoDate(addDaysD(today, -20)), isoDate(addDaysD(today, 40)))) ensure(m);
    s0.signups = demoSignups(employees, teams, { homes, residents, clusters: s0.clusters }, today);
    // six months of demo temp bookings in House & Daily Living, trending down
    const m0 = new Date(today.getFullYear(), today.getMonth() - 5, 1);
    for (let d = new Date(m0); d < today; d.setDate(d.getDate() + 1)) {
      const doy = Math.round((d - new Date(d.getFullYear(), 0, 0)) / 864e5), ago = Math.round((today - d) / 864e5);
      for (const h of homes) if ((doy * 7 + h.sort * 13) % 100 < 12 + Math.floor((40 * ago) / 180) + (h.sort % 4) * 3)
        s0.temps.push({ date: isoDate(d), block: (doy + h.sort) % 6, teamId: 1, homeId: h.id, clusterNo: null, count: 1, demo: true });
    }
    // a little life for the demo: a teammate offering a shift, a swap waiting for approval, time off, a call-out
    const me = employees[0], upcoming = (e) => s0.signups.filter((x) => x.employeeId === e.id && x.date > isoDate(today)).sort((a, b) => (a.date + a.block < b.date + b.block ? -1 : 1));
    const free = (e, sg) => !s0.signups.some((x) => x.employeeId === e.id && x.date === sg.date && x.block === sg.block);
    const mates = employees.filter((e) => e.id !== me.id && e.teams.some((t) => me.teams.includes(t)));
    let n = 0;
    for (const e of mates) { const sg = upcoming(e).find((x) => me.teams.includes(x.teamId) && free(me, x)); if (sg) { s0.offers.push({ id: s0.nextId++, signupId: sg.id, fromId: e.id, toId: null, status: "open" }); if (++n >= 2) break; } }
    const a = employees.find((e) => e.id === "demo-h4"), b = employees.find((e) => e.id === "demo-h12"), sa = a && upcoming(a)[2];
    if (sa && b && free(b, sa)) s0.offers.push({ id: s0.nextId++, signupId: sa.id, fromId: a.id, toId: b.id, status: "claimed" });
    [["demo-h20", 2, "Doctor's appointment"], ["demo-h31", 3, ""], ["demo-o3", 4, "Family event"]].forEach(([id, k, note]) => s0.timeOff.push({ id: s0.nextId++, employeeId: id, day: isoDate(addDaysD(today, k)), note }));
    s0.callouts.push({ id: s0.nextId++, employeeId: "demo-h7", date: isoDate(addDaysD(today, 1)), block: 2, teamId: 1, homeId: homes[0].id, clusterNo: null, reason: "Sick", filledBy: null, createdAt: new Date().toISOString() });
    return s0;
  };
  let st = read(); if (!st) st = seed(); write();
  let notify = () => {};
  const done = () => { write(); notify(); };
  const ctx = () => ({ homes: st.homes, residents: st.residents, clusters: st.clusters });
  const meEmp = () => st.employees.find((e) => e.userId === "preview-me");
  function seedClock() {
    const now = new Date(), today = isoDate(now);
    if (st.clockSeeded === today) return;
    st.timeEntries = (st.timeEntries || []).filter((x) => (x.shiftDate || "") >= isoDate(addDaysD(now, -14)));
    const byEmp = {};
    for (const x of st.signups.filter((y) => y.date === today && y.employeeId !== (meEmp() || {}).id)) (byEmp[x.employeeId] ||= []).push(x.block);
    let k = 0;
    for (const [emp, blocks] of Object.entries(byEmp)) {
      blocks.sort((a, b) => a - b);
      for (let i = 0; i < blocks.length; i++) {
        let a = blocks[i]; while (blocks[i + 1] === blocks[i] + 1) i++;
        const st0 = shiftStart(today, a), end = new Date(+shiftStart(today, blocks[i]) + 4 * 3600000);
        if (st0 > now || st.timeEntries.some((x) => x.employeeId === emp && x.shiftDate === today && x.block === a)) continue;
        const r = (k++ * 37) % 100;
        if (r < 4) continue;                                               // no-show
        const late = r < 14 ? 6 + (r % 12) : -((r % 9) + 1);              // ~10% late, the rest a few minutes early
        const out = end <= now && r % 23 !== 0 ? new Date(+end + ((r % 7) - 2) * 60000).toISOString() : null;
        st.timeEntries.push({ id: st.nextId++, employeeId: emp, shiftDate: today, block: a, schedStart: st0.toISOString(), schedEnd: end.toISOString(),
          clockIn: new Date(+st0 + late * 60000).toISOString(), clockOut: out, inLoc: null, outLoc: null, note: "", editedAt: null,
          place: r % 11 === 0 ? null : "front" });
      }
    }
    st.clockSeeded = today; write();
  }
  const teamOf = (id) => st.teams.find((t) => t.id === id);
  const needOf = (sl) => slotNeed(teamOf(sl.teamId), sl.date, sl.block, sl.homeId ?? null, sl.clusterNo ?? null, ctx());
  const tempsIn = (sl) => (st.temps || []).filter((x) => sameSlot(x, sl)).reduce((a, x) => a + x.count, 0);
  const takenIn = (sl) => st.signups.filter((s) => sameSlot(s, sl)).length + tempsIn(sl);
  const checkTake = (sl, asHr) => {
    const t = teamOf(sl.teamId), n = needOf(sl), e = st.employees.find((x) => x.id === sl.employeeId);
    if (!asHr && e && !pickOpen(e.demo ? "Demo" : hasPriority(e, sl.date) ? "Priority" : e.level, sl.date, isoDate(new Date()))) throw friendlyError("Sign-up for those 2 weeks isn't open for you right now.");
    if (t.needsLicense && e && !e.hasLicense) throw friendlyError("Off-campus outings need a driver's license.");
    if (n === 0) throw friendlyError("That team doesn't work this block.");
    if (n < 0) throw friendlyError(t.staffing === "home" ? "Pick which house you're working." : t.staffing === "cluster" ? "Pick which outing cluster you're working." : "That slot doesn't exist.");
    if (st.signups.some((s) => s.employeeId === sl.employeeId && s.date === sl.date && s.block === sl.block)) throw friendlyError("You already have a shift at that time.");
    if (takenIn(sl) >= n) throw friendlyError("That shift is already full. Join the waitlist instead.");
  };
  const fillFrom = (gone) => {
    if (shiftStart(gone.date, gone.block) <= new Date()) return;
    for (const w of st.waitlist.filter((x) => sameSlot(x, gone)).sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))) {
      st.waitlist = st.waitlist.filter((x) => x.id !== w.id);
      if (st.signups.some((s) => s.employeeId === w.employeeId && s.date === w.date && s.block === w.block)) continue;
      st.signups.push({ id: st.nextId++, employeeId: w.employeeId, date: w.date, block: w.block, teamId: w.teamId, homeId: w.homeId ?? null, clusterNo: w.clusterNo ?? null });
      return w;
    }
  };
  return {
    mode: "preview",
    async init(onChange) { notify = onChange; },
    /* demo recordings: ?demo=signedout starts at the sign-in screen; localStorage magnolia-demo-dsp hides HR */
    demoOut() { try { return sessionStorage.getItem("magnolia-demo-out") === "1"; } catch (_) { return false; } },
    me() { if (this.demoOut()) return null; const e = meEmp(); let dsp = false; try { dsp = localStorage.getItem("magnolia-demo-dsp") === "1"; } catch (_) {} return { userId: "preview-me", email: e ? e.email : "", isAdmin: !dsp, reminders: st.reminders !== false }; },
    async load(from, to) {
      st.settings.lockedWeeks ||= [];
      seedClock();
      let changed = false;
      for (const m of monthsBetween(from, to)) if (st.residents.some((r) => r.active !== false) && !st.clusters.some((c) => c.month === m)) { ensure(m); changed = true; }
      if (changed) write();
      return { teams: st.teams, homes: st.homes, employees: st.employees, settings: st.settings, residents: st.residents,
        clusters: st.clusters.filter((c) => c.month >= from.slice(0, 7) && c.month <= to.slice(0, 7)),
        timeOff: (st.timeOff ||= []), offers: (st.offers ||= []).filter((o) => st.signups.some((x) => x.id === o.signupId)), callouts: (st.callouts ||= []),
        waitlist: st.waitlist, temps: (st.temps ||= []).filter((x) => x.date >= from && x.date <= to), signups: st.signups.filter((s) => s.date >= from && s.date <= to),
        timeEntries: (st.timeEntries ||= []).filter((x) => { const d = x.shiftDate || x.clockIn.slice(0, 10); return d >= from && d <= to; }) };
    },
    async clockIn(loc, place) {
      const me = meEmp(), now = new Date();
      if ((st.timeEntries ||= []).some((x) => x.employeeId === me.id && !x.clockOut)) throw friendlyError("You're already clocked in.");
      const mine = st.signups.filter((x) => x.employeeId === me.id);
      const s = mine.filter((x) => { const a = shiftStart(x.date, x.block); return now >= new Date(a - 15 * 60000) && now < new Date(+a + 4 * 3600000); }).sort((a, b) => a.block - b.block)[0];
      const e = { id: st.nextId++, employeeId: me.id, shiftDate: null, block: null, schedStart: null, schedEnd: null, clockIn: now.toISOString(), clockOut: null, inLoc: loc || null, outLoc: null, note: "", editedAt: null, place: place || null };
      if (s) {
        let a = s.block, b = s.block; const has = (blk) => mine.some((x) => x.date === s.date && x.block === blk);
        while (has(a - 1) && !st.timeEntries.some((x) => x.employeeId === me.id && x.shiftDate === s.date && x.block === a - 1)) a--;
        while (has(b + 1)) b++;
        Object.assign(e, { shiftDate: s.date, block: a, schedStart: shiftStart(s.date, a).toISOString(), schedEnd: new Date(+shiftStart(s.date, b) + 4 * 3600000).toISOString() });
      }
      st.timeEntries.push(e); done(); return e;
    },
    async clockOut(loc) {
      const me = meEmp(), e = (st.timeEntries ||= []).find((x) => x.employeeId === me.id && !x.clockOut);
      if (!e) throw friendlyError("You're not clocked in.");
      e.clockOut = new Date().toISOString(); e.outLoc = loc || null; done(); return e;
    },
    async hrFixTime(id, inAt, outAt, note) {
      const e = (st.timeEntries ||= []).find((x) => x.id === id); if (!e) return;
      if (outAt && new Date(outAt) <= new Date(inAt)) throw friendlyError("Clock-out must be after clock-in.");
      Object.assign(e, { clockIn: inAt, clockOut: outAt || null, note: note || "", editedAt: new Date().toISOString() }); done();
    },
    async take(slot, employeeId) {
      const sl = { homeId: null, clusterNo: null, ...slot, employeeId: employeeId || meEmp().id };
      checkTake(sl, !!employeeId);
      st.signups.push({ id: st.nextId++, employeeId: sl.employeeId, date: sl.date, block: sl.block, teamId: sl.teamId, homeId: sl.homeId, clusterNo: sl.clusterNo });
      st.waitlist = st.waitlist.filter((w) => !(w.employeeId === sl.employeeId && w.date === sl.date && w.block === sl.block));
      done();
    },
    async drop(id, asHr) {
      const s = st.signups.find((x) => x.id === id); if (!s) return {};
      if (!asHr && shiftStart(s.date, s.block) - Date.now() < DROP_HOURS * 36e5) throw friendlyError("Shifts can only be cancelled 3 or more days before they start. Call out or offer it to a teammate.");
      if (!asHr && !st.waitlist.some((w) => sameSlot(w, s))) throw friendlyError("You can cancel only when someone is on the waitlist to take it. Offer it to a teammate instead.");
      st.signups = st.signups.filter((x) => x.id !== id); st.offers = (st.offers || []).filter((o) => o.signupId !== id);
      const w = fillFrom(s); done();
      return { filledBy: w ? w.employeeId : null };
    },
    async joinWait(slot) {
      const sl = { homeId: null, clusterNo: null, ...slot, employeeId: meEmp().id }, n = needOf(sl);
      if (n <= 0) throw friendlyError("That slot doesn't exist.");
      if (takenIn(sl) < n) throw friendlyError("There's an open spot. Take the shift instead.");
      if (st.signups.some((s) => s.employeeId === sl.employeeId && s.date === sl.date && s.block === sl.block)) throw friendlyError("You already work at that time.");
      if (st.waitlist.some((w) => w.employeeId === sl.employeeId && sameSlot(w, sl))) throw friendlyError("You're already on that waitlist.");
      if (st.waitlist.filter((w) => sameSlot(w, sl)).length >= WAITLIST_MAX) throw friendlyError("That waitlist is full (10 people).");
      st.waitlist.push({ id: st.nextId++, ...sl, createdAt: new Date().toISOString() }); done();
    },
    async leaveWait(id) { st.waitlist = st.waitlist.filter((w) => w.id !== id); done(); },
    async addTimeOff(day, note) {
      const me = meEmp();
      if (st.timeOff.some((x) => x.employeeId === me.id && x.day === day)) throw friendlyError("That day is already marked.");
      st.timeOff.push({ id: st.nextId++, employeeId: me.id, day, note: note || "" }); done();
    },
    async removeTimeOff(id) { st.timeOff = st.timeOff.filter((x) => x.id !== id); done(); },
    async callOut(id, reason) {
      const s = st.signups.find((x) => x.id === id); if (!s) throw friendlyError("That shift is already gone.");
      st.signups = st.signups.filter((x) => x.id !== id); st.offers = st.offers.filter((o) => o.signupId !== id);
      const w = fillFrom(s);
      st.callouts.push({ id: st.nextId++, employeeId: s.employeeId, date: s.date, block: s.block, teamId: s.teamId, homeId: s.homeId ?? null, clusterNo: s.clusterNo ?? null, reason: reason || "", filledBy: w ? w.employeeId : null, createdAt: new Date().toISOString() });
      done(); return { filled: !!w };
    },
    async offerShift(id) { const s = st.signups.find((x) => x.id === id); if (s && !st.offers.some((o) => o.signupId === id)) st.offers.push({ id: st.nextId++, signupId: id, fromId: s.employeeId, toId: null, status: "open" }); done(); },
    async cancelOffer(id) { st.offers = st.offers.filter((o) => o.id !== id); done(); },
    async claimOffer(id) {
      const o = st.offers.find((x) => x.id === id), me = meEmp(), s = o && st.signups.find((x) => x.id === o.signupId);
      if (!o || !s || o.status !== "open") throw friendlyError("Someone already claimed that shift.");
      if (st.signups.some((x) => x.employeeId === me.id && x.date === s.date && x.block === s.block)) throw friendlyError("You already work at that time.");
      o.status = "claimed"; o.toId = me.id; done();
    },
    async decideOffer(id, ok) {
      const o = st.offers.find((x) => x.id === id), s = o && st.signups.find((x) => x.id === o.signupId);
      if (!o || !s) throw friendlyError("Nothing to approve there.");
      if (ok) { if (st.signups.some((x) => x.employeeId === o.toId && x.date === s.date && x.block === s.block)) throw friendlyError("They already work at that time now."); s.employeeId = o.toId; st.offers = st.offers.filter((x) => x.id !== id); }
      else { o.status = "open"; o.toId = null; }
      done();
    },
    async tempHistory() {
      const by = {}; for (const x of st.temps || []) { const k = `${x.date.slice(0, 7)}|${x.teamId}|${x.homeId ?? ""}`; by[k] = (by[k] || 0) + x.count * 4; }
      return Object.entries(by).map(([k, hours]) => { const [month, teamId, homeId] = k.split("|"); return { month, teamId: +teamId, homeId: homeId === "" ? null : +homeId, hours }; });
    },
    async setTemps(slot, count) {
      const sl = { homeId: null, clusterNo: null, ...slot }, n = needOf(sl);
      st.temps = (st.temps || []).filter((x) => !sameSlot(x, sl));
      if (count > 0) {
        const dsps = st.signups.filter((s) => sameSlot(s, sl)).length;
        if (n <= 0) throw friendlyError("That slot doesn't exist.");
        if (dsps + count > n) throw friendlyError(`Only ${Math.max(n - dsps, 0)} spot(s) open there.`);
        st.temps.push({ date: sl.date, block: sl.block, teamId: sl.teamId, homeId: sl.homeId, clusterNo: sl.clusterNo, count });
      }
      done();
    },
    async updateMe(patch) { Object.assign(meEmp(), patch); done(); },
    async setReminders(on) { st.reminders = on; done(); },
    async hrSetPriority(id, month) { const e = st.employees.find((x) => x.id === id); if (e) e.priorityMonth = month || null; done(); },
    async hrSetDemo(id, on) { const e = st.employees.find((x) => x.id === id); if (e) e.demo = !!on; done(); },
    async hrSaveEmployee(emp) {
      if (emp.id) Object.assign(st.employees.find((e) => e.id === emp.id), emp);
      else st.employees.push({ ...emp, id: "emp-" + st.nextId++, userId: null, email: "", demo: false, quizTeam: null });
      done();
    },
    async listAdmins() { return Object.keys(st.admins).filter((k) => st.admins[k]); },
    async setAdmin(userId, on) { st.admins[userId] = on; done(); },
    async saveTeam(team) {
      if (team.id) Object.assign(st.teams.find((t) => t.id === team.id), team);
      else st.teams.push({ ...team, id: st.nextId++, key: "team" + st.nextId, active: true, sort: st.teams.length + 1 });
      done();
    },
    async saveHome(home) {
      if (home.id) Object.assign(st.homes.find((h) => h.id === home.id), home);
      else st.homes.push({ ...home, id: st.nextId++, sort: st.homes.length + 1 });
      done();
    },
    async deleteHome(id) { st.homes = st.homes.filter((h) => h.id !== id); st.signups = st.signups.filter((s) => s.homeId !== id); st.residents.forEach((r) => { if (r.homeId === id) r.homeId = null; }); done(); },
    async saveResident(r) {
      if (r.id) Object.assign(st.residents.find((x) => x.id === r.id), r);
      else st.residents.push({ ...r, id: st.nextId++, active: true, demo: false });
      done();
    },
    async deleteResident(id) { st.residents = st.residents.filter((r) => r.id !== id); st.clusters = st.clusters.filter((c) => c.residentId !== id); done(); },
    async ensureClusters(month, reshuffle) {
      if (reshuffle) { st.shuffles[month] = (st.shuffles[month] || 0) + 1; st.clusters = st.clusters.filter((c) => c.month <= month); }
      ensure(month, reshuffle); done();
    },
    async saveAnnouncement(text) { st.settings.announcement = text; done(); },
    async saveVapidPublic(key) { st.settings.vapidPublic = key; done(); },
    async setWeekLock(week, on) {
      const s = new Set(st.settings.lockedWeeks || []); on ? s.add(week) : s.delete(week);
      st.settings.lockedWeeks = [...s]; done();
    },
    async publishWeek(week) { await this.setWeekLock(week, true); return { preview: true, sent: 0, people: 0 }; },
    async wipeDemo() {
      const ids = new Set(st.employees.filter((e) => e.demo && e.userId !== "preview-me").map((e) => e.id));
      st.employees = st.employees.filter((e) => !ids.has(e.id));
      st.signups = st.signups.filter((s) => !ids.has(s.employeeId)); st.waitlist = st.waitlist.filter((w) => !ids.has(w.employeeId));
      const rids = new Set(st.residents.filter((r) => r.demo).map((r) => r.id));
      st.residents = st.residents.filter((r) => !rids.has(r.id)); st.clusters = st.clusters.filter((c) => !rids.has(c.residentId));
      st.temps = (st.temps || []).filter((x) => !x.demo); st.timeOff = st.timeOff.filter((x) => !ids.has(x.employeeId)); st.callouts = st.callouts.filter((x) => !ids.has(x.employeeId));
      st.offers = st.offers.filter((o) => st.signups.some((x) => x.id === o.signupId));
      done(); return ids.size;
    },
    /* phone alerts: in preview there's no server, so "on" just shows a sample notification on this device */
    async pushStatus() { return { count: st.pushOn ? 1 : 0 }; },
    async savePush() { st.pushOn = true; done(); },
    async removePush() { st.pushOn = false; done(); },
    async testPush() { return { preview: true }; },
    async hasAdmin() { return true; }, async claimAdmin() { return false; },
    async signIn() {}, async signOut() {},
    async signInWithCode() { try { sessionStorage.removeItem("magnolia-demo-out"); } catch (_) {} notify(); },
    async hrSignInCode(id, email) { const e = st.employees.find((x) => x.id === id); if (!e) throw friendlyError("Employee not found."); if (!e.email && !e.userId && !email) { const x = friendlyError("Type their email first."); x.needEmail = true; throw x; } if (email) e.email = email; done(); return { code: String(Math.floor(Math.random() * 1e6)).padStart(6, "0"), email: e.email || email, name: e.name }; }, async accessToken() { return ""; },
    resetDemo() { st = seed(); done(); },
  };
}

/* ---------------- Live: Supabase ---------------- */
async function supabaseBackend(cfg) {
  const { createClient } = await import(SUPABASE_CDN);
  const sb = createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
  /* sign-in handoff (iPhone home-screen app ↔ Safari): see api/handoff.js */
  const HANDOFF_KEY = "magnolia-handoff";
  const randomCode = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const pendingHandoff = () => { try { const p = JSON.parse(localStorage.getItem(HANDOFF_KEY) || "null"); return p && Date.now() - p.t < 15 * 60 * 1000 ? p : null; } catch (_) { return null; } };
  let handoffTimer = null;
  const onVis = () => { if (document.visibilityState === "visible" && handoffTimer) { clearInterval(handoffTimer); handoffTimer = null; api.waitForHandoff(); } };
  const stopHandoff = () => { clearInterval(handoffTimer); handoffTimer = null; document.removeEventListener("visibilitychange", onVis); };
  /* this page was opened from a sign-in link meant for another app or device: pass the login over, then step aside */
  async function handoffOut(session) {
    const code = new URLSearchParams(location.search).get("handoff");
    if (!code) return false;
    history.replaceState(null, "", location.pathname + location.hash.replace(/^#(access_token|error).*$/, ""));
    const mine = pendingHandoff();
    if (mine && mine.code === code) { localStorage.removeItem(HANDOFF_KEY); return false; }   // same browser: just stay signed in
    if (!session) return false;
    try {
      const r = await fetch("/api/handoff", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` }, body: JSON.stringify({ code, refresh_token: session.refresh_token }) });
      if (!r.ok) return false;
    } catch (_) { return false; }
    // forget this copy of the login without ending it, so the app keeps it
    sb.auth.stopAutoRefresh();
    Object.keys(localStorage).filter((k) => /^sb-.*-auth-token/.test(k)).forEach((k) => localStorage.removeItem(k));
    return true;
  }
  let me = null, notify = () => {}, timer = null, channel = null;
  const ping = () => { clearTimeout(timer); timer = setTimeout(() => notify(), 150); };
  const fail = (error) => {
    const code = error && error.code, m = (error && error.message) || "";
    if (code === "P0001") return friendlyError(m.endsWith(".") ? m : m + ".");
    if (code === "23505") return friendlyError("You already have a shift (or a waitlist spot) at that time.");
    if (code === "42501" || /row-level security/i.test(m)) return friendlyError("Not allowed: shifts must be on your own team, inside your sign-up window, and outings need a driver's license.");
    if (/JWT|session/i.test(m)) return friendlyError("Your sign-in expired. Please sign in again.");
    return friendlyError(m || "That didn't save. Check your connection and try again.");
  };
  const toTeam = (t) => ({ id: t.id, key: t.key, name: t.name, shortName: t.short_name || t.name, description: t.description, activities: t.activities || [],
    needsLicense: t.needs_license, needs: t.needs || [0, 0, 0, 0, 0, 0], staffing: t.staffing || "fixed", color: t.color, sort: t.sort, active: t.active });
  const toEmp = (e) => ({ id: e.id, userId: e.user_id, name: e.name, email: e.email, level: e.level, hireDate: e.hire_date, weeklyTarget: e.weekly_target,
    hasLicense: e.has_license, hasCna: e.has_cna, teams: e.teams || [], quizTeam: e.quiz_team, active: e.active, demo: e.demo, priorityMonth: e.priority_month || null, prefs: e.prefs && e.prefs.days ? e.prefs : null });
  const toSlot = (r) => ({ id: r.id, employeeId: r.employee_id, date: r.shift_date, block: r.block, teamId: r.team_id, homeId: r.home_id ?? null, clusterNo: r.cluster_no ?? null });
  const slotRow = (s) => ({ shift_date: s.date, block: s.block, team_id: s.teamId, home_id: s.homeId ?? null, cluster_no: s.clusterNo ?? null });

  async function refreshMe(session) {
    if (!session) { me = null; return; }
    const { data } = await sb.from("profiles").select("is_admin,reminders").eq("id", session.user.id).maybeSingle();
    me = { userId: session.user.id, email: session.user.email || "", isAdmin: !!(data && data.is_admin), reminders: !data || data.reminders !== false };
  }
  function subscribe() {
    if (channel) sb.removeChannel(channel);
    channel = sb.channel("dsp");
    for (const table of ["dsp_signups", "dsp_waitlist", "temp_cover", "shift_offers", "time_off", "callouts", "employees", "teams", "settings", "residents", "resident_clusters"]) channel.on("postgres_changes", { event: "*", schema: "public", table }, ping);
    channel.subscribe();
  }
  // the time clock needs supabase/dsp.sql's time clock section; until then say so plainly
  const clockRpc = async (fn, loc, place) => {
    const args = { p_lat: loc ? loc.lat : null, p_lng: loc ? loc.lng : null, p_acc: loc ? loc.acc : null };
    if (fn === "clock_in") args.p_place = place || null;
    try { return await rpc(fn, args); }
    catch (e) { if (/could not find|does not exist|PGRST202/i.test((e && e.message) || "")) throw friendlyError("The time clock isn't switched on yet. HR needs to run the latest database update."); throw e; }
  };
  const rpc = async (fn, args) => { const { data, error } = await sb.rpc(fn, args); if (error) throw fail(error); return data; };
  const run = async (q) => { const { data, error } = await q; if (error) throw fail(error); ping(); return data; };

  const api = {
    mode: "live",
    async init(onChange) {
      notify = onChange;
      const { data } = await sb.auth.getSession();
      if (await handoffOut(data.session)) { me = null; this.handedOff = true; return; }
      await refreshMe(data.session);
      if (!data.session && pendingHandoff()) this.waitForHandoff();
      sb.auth.onAuthStateChange((_e, session) => { setTimeout(async () => { await refreshMe(session); subscribe(); notify(); }, 0); });
      subscribe();
    },
    me() { return me; },
    async load(from, to) {
      if (!me) return { teams: [], homes: [], employees: [], signups: [], residents: [], clusters: [], waitlist: [], temps: [], timeOff: [], offers: [], callouts: [], settings: { announcement: "", lockedWeeks: [], vapidPublic: "" } };
      const m0 = from.slice(0, 7), m1 = to.slice(0, 7);
      const getClusters = () => sb.from("resident_clusters").select("month,resident_id,cluster_no").gte("month", m0).lte("month", m1);
      // Supabase returns at most 1,000 rows per request, so big tables are read a page at a time
      const all = async (make) => {
        const first = await make().range(0, 999);
        if (first.error || first.data.length < 1000) return first;
        const total = first.count || 0, pages = [];
        for (let from = 1000; from < Math.max(total, 1001); from += 1000) pages.push(make().range(from, from + 999));
        const rest = await Promise.all(pages), bad = rest.find((x) => x.error);
        return bad || { data: first.data.concat(...rest.map((x) => x.data)) };
      };
      const [t, h, e, s, set, r, c, w, tc, tf, ofr, co] = await Promise.all([
        sb.from("teams").select("*").order("sort"),
        sb.from("homes").select("*").order("sort"),
        sb.from("employees").select("*").order("name"),
        all(() => sb.from("dsp_signups").select("id,employee_id,shift_date,block,team_id,home_id,cluster_no", { count: "exact" }).gte("shift_date", from).lte("shift_date", to).order("id")),
        sb.from("settings").select("announcement,locked_weeks,vapid_public").eq("id", 1).maybeSingle(),
        sb.from("residents").select("*").order("id"),
        getClusters(),
        sb.from("dsp_waitlist").select("*").gte("shift_date", from).lte("shift_date", to).order("created_at"),
        sb.from("temp_cover").select("shift_date,block,team_id,home_id,cluster_no,count").gte("shift_date", from).lte("shift_date", to),
        sb.from("time_off").select("id,employee_id,day,note").gte("day", from).lte("day", to),
        sb.from("shift_offers").select("id,signup_id,from_employee,to_employee,status"),
        sb.from("callouts").select("*").order("created_at", { ascending: false }).limit(30),
      ]);
      const err = t.error || h.error || e.error || s.error || r.error || c.error || w.error || tc.error || tf.error || ofr.error || co.error;
      if (err) throw fail(err);
      // time clock (empty until supabase/dsp.sql's time clock section has been run)
      const te = await all(() => sb.from("time_entries").select("*", { count: "exact" }).or(`and(shift_date.gte.${from},shift_date.lte.${to}),and(shift_date.is.null,clock_in.gte.${from})`).order("clock_in"));
      let clusters = c.data;
      // new month and nobody has opened it yet: deal this month's clusters now
      const missing = monthsBetween(from, to).filter((m) => !clusters.some((x) => x.month === m));
      if (missing.length && r.data.some((x) => x.active)) {
        for (const m of missing) await sb.rpc("generate_clusters", { p_month: m, p_reshuffle: false });
        const again = await getClusters(); if (!again.error) clusters = again.data;
      }
      return {
        teams: t.data.map(toTeam), homes: h.data, employees: e.data.map(toEmp), signups: s.data.map(toSlot),
        residents: r.data.map((x) => ({ id: x.id, firstName: x.first_name, homeId: x.home_id, ownDsp: x.own_dsp, active: x.active, demo: x.demo })),
        clusters: clusters.map((x) => ({ month: x.month, residentId: x.resident_id, clusterNo: x.cluster_no })),
        waitlist: w.data.map((x) => ({ ...toSlot(x), createdAt: x.created_at })),
        timeOff: tf.data.map((x) => ({ id: x.id, employeeId: x.employee_id, day: x.day, note: x.note })),
        offers: ofr.data.map((x) => ({ id: x.id, signupId: x.signup_id, fromId: x.from_employee, toId: x.to_employee, status: x.status })),
        callouts: co.data.map((x) => ({ id: x.id, employeeId: x.employee_id, date: x.shift_date, block: x.block, teamId: x.team_id, homeId: x.home_id, clusterNo: x.cluster_no, reason: x.reason, filledBy: x.filled_by, createdAt: x.created_at })),
        temps: tc.data.map((x) => ({ date: x.shift_date, block: x.block, teamId: x.team_id, homeId: x.home_id ?? null, clusterNo: x.cluster_no ?? null, count: x.count })),
        timeEntries: te.error ? [] : te.data.map(toEntry),
        settings: { announcement: (set.data && set.data.announcement) || "", lockedWeeks: (set.data && set.data.locked_weeks) || [], vapidPublic: (set.data && set.data.vapid_public) || "" },
      };
    },
    async myEmployeeId() { const { data } = await sb.rpc("my_employee_id"); return data; },
    async take(slot, employeeId) {
      const emp = employeeId || (await this.myEmployeeId());
      await run(sb.from("dsp_signups").insert({ employee_id: emp, ...slotRow(slot) }));
    },
    async drop(id) {
      const rows = await run(sb.from("dsp_signups").delete().eq("id", id).select("id"));
      if (!rows || !rows.length) throw friendlyError("You can cancel only 3 or more days ahead, and only when someone is on the waitlist. Offer it to a teammate instead.");
      return {};
    },
    async joinWait(slot) { await run(sb.from("dsp_waitlist").insert({ employee_id: await this.myEmployeeId(), ...slotRow(slot) })); },
    async leaveWait(id) { await run(sb.from("dsp_waitlist").delete().eq("id", id)); },
    async addTimeOff(day, note) { await run(sb.from("time_off").insert({ employee_id: await this.myEmployeeId(), day, note: note || "" })); },
    async removeTimeOff(id) { await run(sb.from("time_off").delete().eq("id", id)); },
    async callOut(id, reason) { const filled = await rpc("call_out", { p_signup: id, p_reason: reason || "" }); ping(); return { filled: !!filled }; },
    async offerShift(id) { await rpc("offer_shift", { p_signup: id }); ping(); },
    async cancelOffer(id) { await rpc("cancel_offer", { p_id: id }); ping(); },
    async claimOffer(id) { await rpc("claim_offer", { p_id: id }); ping(); },
    async decideOffer(id, ok) { await rpc("decide_offer", { p_id: id, p_ok: !!ok }); ping(); },
    async tempHistory() { return ((await rpc("temp_hours_history", { p_months: 6 })) || []).map((x) => ({ month: x.month, teamId: x.team_id, homeId: x.home_id, hours: x.hours })); },
    async setTemps(slot, count) { await rpc("hr_set_temps", { p_date: slot.date, p_block: slot.block, p_team: slot.teamId, p_home: slot.homeId ?? null, p_cluster: slot.clusterNo ?? null, p_count: count }); ping(); },
    async updateMe(patch) {
      const row = {};
      if ("name" in patch) row.name = patch.name;
      if ("teams" in patch) row.teams = patch.teams;
      if ("hasLicense" in patch) row.has_license = patch.hasLicense;
      if ("hasCna" in patch) row.has_cna = patch.hasCna;
      if ("quizTeam" in patch) row.quiz_team = patch.quizTeam;
      if ("prefs" in patch) {   // shift preferences; kept on this device too until supabase/dsp.sql (prefs column) has been run
        try { localStorage.setItem("magnolia-prefs", JSON.stringify(patch.prefs)); } catch (_) {}
        const r = await sb.from("employees").update({ prefs: patch.prefs }).eq("user_id", me.userId);
        if (r.error && !/prefs/.test(r.error.message || "")) throw friendlyError("Couldn't save your preferences.");
        if (Object.keys(row).length === 0) return;
      }
      await run(sb.from("employees").update(row).eq("user_id", me.userId));
      if ("name" in patch) await sb.from("profiles").update({ name: patch.name }).eq("id", me.userId);
    },
    async setReminders(on) { await run(sb.from("profiles").update({ reminders: on }).eq("id", me.userId)); me = { ...me, reminders: on }; },
    async clockIn(loc, place) { const r = await clockRpc("clock_in", loc, place); ping(); return toEntry(r); },
    async clockOut(loc) { const r = await clockRpc("clock_out", loc); ping(); return toEntry(r); },
    async hrFixTime(id, inAt, outAt, note) { await rpc("hr_fix_time", { p_id: id, p_in: inAt, p_out: outAt || null, p_note: note || "" }); ping(); },
    async hrSetPriority(id, month) {
      try { await rpc("hr_set_priority", { p_id: id, p_month: month || "" }); }
      catch (e) { throw friendlyError("Merit priority needs the latest database update (run supabase/dsp.sql in Supabase)."); }
      ping();
    },
    async hrSetDemo(id, on) { await rpc("hr_set_demo", { p_id: id, p_on: !!on }); ping(); },
    async hrSaveEmployee(emp) {
      await rpc("hr_save_employee", { p_id: emp.id || null, p_name: emp.name, p_level: emp.level, p_target: emp.weeklyTarget, p_teams: emp.teams,
        p_license: emp.hasLicense, p_cna: emp.hasCna, p_active: emp.active !== false, p_hire: emp.hireDate || null });
      ping();
    },
    async listAdmins() { const data = await rpc("admin_people"); return data.filter((p) => p.is_admin).map((p) => p.id); },
    async setAdmin(userId, on) { await rpc("set_admin", { target: userId, make_admin: on }); ping(); },
    async saveTeam(team) {
      const row = { name: team.name, short_name: team.shortName, description: team.description, activities: team.activities,
        needs_license: team.needsLicense, needs: team.needs, staffing: team.staffing || "fixed", color: team.color, active: team.active !== false };
      if (team.id) await run(sb.from("teams").update(row).eq("id", team.id));
      else await run(sb.from("teams").insert({ ...row, key: "team-" + Date.now(), sort: 99 }));
    },
    async saveHome(home) {
      const row = { name: home.name, cluster: home.cluster, location: home.location, residents: home.residents };
      if (home.id) await run(sb.from("homes").update(row).eq("id", home.id));
      else await run(sb.from("homes").insert({ ...row, sort: 99 }));
    },
    async deleteHome(id) { await run(sb.from("homes").delete().eq("id", id)); },
    async saveResident(r) {
      const row = { first_name: r.firstName, home_id: r.homeId || null, own_dsp: !!r.ownDsp, active: r.active !== false };
      if (r.id) await run(sb.from("residents").update(row).eq("id", r.id));
      else await run(sb.from("residents").insert(row));
    },
    async deleteResident(id) { await run(sb.from("residents").delete().eq("id", id)); },
    async ensureClusters(month, reshuffle) { await rpc("generate_clusters", { p_month: month, p_reshuffle: !!reshuffle }); ping(); },
    async saveAnnouncement(text) { await run(sb.from("settings").update({ announcement: text }).eq("id", 1)); },
    async saveVapidPublic(key) { await run(sb.from("settings").update({ vapid_public: key }).eq("id", 1)); },
    async setWeekLock(week, on) { await rpc("hr_set_week_lock", { p_week: week, p_locked: on }); ping(); },
    async publishWeek(week) {
      await rpc("hr_set_week_lock", { p_week: week, p_locked: true }); ping();
      const { data } = await sb.auth.getSession();
      const r = await fetch("/api/publish", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${data.session ? data.session.access_token : ""}` }, body: JSON.stringify({ week }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw friendlyError(`Week locked, but emails didn't send: ${j.error || r.status}`);
      return j;
    },
    async wipeDemo() { const n = await rpc("hr_wipe_demo"); await sb.rpc("hr_wipe_demo_extras"); await sb.from("residents").delete().eq("demo", true); ping(); return n; },
    async pushStatus() { return { count: (await rpc("my_push_count")) || 0 }; },
    async savePush(sub) { const j = sub.toJSON(); await rpc("save_push_subscription", { p_endpoint: j.endpoint, p_p256dh: j.keys.p256dh, p_auth: j.keys.auth }); },
    async removePush(endpoint) { await rpc("remove_push_subscription", { p_endpoint: endpoint }); },
    async testPush() {
      const { data } = await sb.auth.getSession();
      const r = await fetch("/api/notify?test=1", { method: "POST", headers: { Authorization: `Bearer ${data.session ? data.session.access_token : ""}` } });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw friendlyError(j.error || "Couldn't send a test alert.");
      return j;
    },
    handedOff: false,
    /* the app keeps asking the server for the session Safari (or another device) signed in with */
    waitForHandoff(onDone) {
      if (handoffTimer) return;
      const tick = async () => {
        const p = pendingHandoff(); if (!p) { stopHandoff(); return; }
        try {
          const r = await fetch(`/api/handoff?code=${p.code}`, { cache: "no-store" }); const j = await r.json();
          if (j.refresh_token) {
            stopHandoff(); localStorage.removeItem(HANDOFF_KEY);
            const { error } = await sb.auth.refreshSession({ refresh_token: j.refresh_token });
            if (!error && onDone) onDone();
          }
        } catch (_) {}
      };
      handoffTimer = setInterval(tick, 3000); tick();
      document.addEventListener("visibilitychange", onVis);
    },
    async signIn(email) {
      const p = pendingHandoff() || { code: randomCode(), t: Date.now() };
      localStorage.setItem(HANDOFF_KEY, JSON.stringify({ code: p.code, t: Date.now() }));
      const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: `${location.origin}/?handoff=${p.code}` } });
      if (error) throw friendlyError(/rate|seconds/i.test(error.message) ? "Too many sign-in emails were sent in the last hour, so a new one wasn't sent. Don't use an older email link; wait a bit and try again." : error.message);
    },
    /* HR sign-in code: email + the 6-digit code HR gave them (see api/signin-code.js) */
    async signInWithCode(email, code) {
      const { error } = await sb.auth.signInWithPassword({ email, password: code });
      if (error) throw friendlyError(/invalid|credentials/i.test(error.message) ? "That email and code don't match. Check both, or ask HR for a new code." : /rate|many/i.test(error.message) ? "Too many tries. Wait a few minutes, then try again." : error.message);
    },
    async hrSignInCode(employeeId, email) {
      const { data } = await sb.auth.getSession();
      const r = await fetch("/api/signin-code", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${data.session ? data.session.access_token : ""}` }, body: JSON.stringify({ employeeId, email: email || undefined }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { const e = friendlyError(j.error || "Couldn't make a code. Try again."); e.needEmail = !!j.needEmail; throw e; }
      ping(); return j;
    },
    async signOut() { await sb.auth.signOut(); me = null; notify(); },
    async accessToken() { const { data } = await sb.auth.getSession(); return data.session ? data.session.access_token : ""; },
    async hasAdmin() { const { data } = await sb.rpc("has_admin"); return !!data; },
    async claimAdmin() {
      const ok = await rpc("claim_first_admin");
      const { data } = await sb.auth.getSession(); await refreshMe(data.session); notify(); return !!ok;
    },
  };
  return api;
}

function isoDate(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }
function addDaysD(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
