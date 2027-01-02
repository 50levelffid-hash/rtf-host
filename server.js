// RTF Host — apna hosting server (static site / Node bot / Python bot)
// Sirf Node ke built-in module use hote hain, koi npm package nahi chahiye.
// SECURITY: upload kiya code isi server ki permission se chalta hai.
// Sirf apna / bharose ka code host karo, password majboot rakho.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = __dirname;
const DATA = path.join(ROOT, 'data');
const APPS_DIR = path.join(DATA, 'apps');
const META_FILE = path.join(DATA, 'apps.json');
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = parseInt(process.env.PORT || '3100', 10);
const APP_PORT_START = parseInt(process.env.APP_PORT_START || '4100', 10);
const MAX_UPLOAD = parseInt(process.env.MAX_UPLOAD_MB || '150', 10) * 1024 * 1024; // default 150 MB
const MAX_EXTRACTED = parseInt(process.env.MAX_EXTRACTED_MB || '600', 10) * 1024 * 1024; // default 600 MB
const MAX_FILES = 12000;
const MAX_LOG_LINES = 800;
const INSTALL_TIMEOUT = 15 * 60 * 1000; // bade project ke liye 15 minute
const MAX_RESTARTS = 5;
const BACKUPS_DIR = path.join(DATA, 'backups');
const ALERTS_FILE = path.join(DATA, 'alerts.json');
const MAX_EDITOR_BYTES = 1024 * 1024; // editor me 1 MB tak file
const RAM_CHECK_MS = parseInt(process.env.RAM_CHECK_MS || '5000', 10);
const RAM_RESTART_COOLDOWN_MS = parseInt(process.env.RAM_RESTART_COOLDOWN_MS || '60000', 10);
const BACKUP_CHECK_MS = parseInt(process.env.BACKUP_CHECK_MS || String(60 * 60 * 1000), 10);
const BACKUP_EVERY_MS = parseInt(process.env.BACKUP_EVERY_MS || String(24 * 60 * 60 * 1000), 10);
const BACKUP_KEEP = Math.max(1, parseInt(process.env.BACKUP_KEEP || '7', 10));
// Chunked upload: badi ZIP slow mobile net par ek hi request me bhejne se
// connection / proxy timeout par toot jati thi ("Upload fail, net check karo"),
// jabki chhoti single file turant ho jati thi. Ab file 512 KB ke tukdo me
// aati hai, har tukda fail ho to client dobara bhejta hai, aur ZIP khulna
// background me hota hai taaki lambi processing par bhi request na toote.
const UPLOAD_CHUNK = 512 * 1024;
const UPLOADS_DIR = path.join(DATA, 'uploads');
const uploadSessions = new Map(); // id -> session (file disk par, RAM me nahi)

fs.mkdirSync(APPS_DIR, { recursive: true });
fs.mkdirSync(BACKUPS_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// ---------- password ----------
let HOST_PASSWORD = process.env.HOST_PASSWORD || '';
if (!HOST_PASSWORD) {
  HOST_PASSWORD = crypto.randomBytes(9).toString('base64url');
  console.log('====================================================');
  console.log('HOST_PASSWORD set nahi tha, ek baar ka password:');
  console.log('  ' + HOST_PASSWORD);
  console.log('Hamesha ke liye host par HOST_PASSWORD env set karo.');
  console.log('====================================================');
}
const SESSION_SECRET = crypto.createHash('sha256').update('rtf-host:' + HOST_PASSWORD).digest();

function timingEq(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function makeSession() {
  const exp = Date.now() + 7 * 24 * 3600 * 1000;
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(String(exp)).digest('hex');
  return exp + '.' + sig;
}
function checkSession(req) {
  const cookie = req.headers.cookie || '';
  const m = cookie.match(/(?:^|;\s*)rtfhost=([^;]+)/);
  if (!m) return false;
  const [exp, sig] = decodeURIComponent(m[1]).split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const want = crypto.createHmac('sha256', SESSION_SECRET).update(String(exp)).digest('hex');
  return timingEq(sig, want);
}
// login brute-force rok: IP par 10 galat koshish = 10 minute band
const loginFails = new Map();
function loginBlocked(ip) {
  const r = loginFails.get(ip);
  return r && r.count >= 10 && Date.now() - r.at < 10 * 60 * 1000;
}

// ---------- app registry ----------
let apps = {}; // slug -> meta
try { apps = JSON.parse(fs.readFileSync(META_FILE, 'utf8')); } catch (e) { apps = {}; }
const running = new Map(); // slug -> {child, startedAt, restarts, stopping, restartTimer}
const logBuffers = new Map(); // slug -> [lines]
const logListeners = new Map(); // slug -> Set<res>
const metricsHistory = []; // overview graph ke liye {at, ramUsed, ramTotal, cpuLoad, running, total}
const procStatsCache = new Map(); // pid -> {at, memoryBytes, cpuTimeMs}
const ramStrikes = new Map(); // slug -> lagatar limit se upar wale sample
const ramCooldownUntil = new Map(); // slug -> dobara RAM restart kab allowed
let analyticsSaveTimer = null;

// ---------- crash / RAM alerts ----------
let alerts = [];
try { alerts = JSON.parse(fs.readFileSync(ALERTS_FILE, 'utf8')); if (!Array.isArray(alerts)) alerts = []; } catch (e) { alerts = []; }
function saveAlerts() {
  try {
    const tmp = ALERTS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(alerts.slice(0, 200), null, 2), { mode: 0o600 });
    fs.renameSync(tmp, ALERTS_FILE);
  } catch (e) {}
}
function addAlert(slug, type, message) {
  const meta = apps[slug];
  if (meta && meta.alertsEnabled === false) return null;
  const alert = {
    id: Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex'),
    slug, appName: meta ? meta.name : slug, type,
    message: String(message || '').slice(0, 300), at: Date.now(), read: false,
  };
  alerts.unshift(alert);
  if (alerts.length > 200) alerts.length = 200;
  saveAlerts();
  return alert;
}

// ---------- app settings (RAM limit / backup / alert) ----------
function appSettings(meta) {
  return {
    ramLimitMB: Number(meta.ramLimitMB) || 0,
    ramAutoRestart: meta.ramAutoRestart !== false,
    dailyBackup: meta.dailyBackup !== false,
    alertsEnabled: meta.alertsEnabled !== false,
  };
}

// ---------- visit analytics (IP hash, asli IP save nahi) ----------
function dayKey(ts) { return new Date(ts || Date.now()).toISOString().slice(0, 10); }
function analyticsSummary(meta) {
  const a = meta.analytics || { total: 0, days: {}, lastVisitAt: null };
  const days = a.days || {};
  const today = days[dayKey()] || { visits: 0, uniques: [] };
  const last7 = [];
  for (let i = 6; i >= 0; i--) {
    const d = dayKey(Date.now() - i * 24 * 3600 * 1000);
    const rec = days[d] || { visits: 0, uniques: [] };
    last7.push({ date: d, visits: rec.visits || 0, uniques: Array.isArray(rec.uniques) ? rec.uniques.length : 0 });
  }
  return {
    total: a.total || 0,
    today: today.visits || 0,
    uniqueToday: Array.isArray(today.uniques) ? today.uniques.length : 0,
    lastVisitAt: a.lastVisitAt || null,
    last7,
  };
}
function recordVisit(meta, req, rest) {
  if (req.method !== 'GET') return;
  const lastSeg = String(rest || '/').split('/').filter(Boolean).pop() || '';
  const pageLike = rest === '/' || /\.html?$/i.test(lastSeg) || !lastSeg.includes('.');
  if (!pageLike) return; // photo/css/js file ko visit nahi ginte
  if (!meta.analytics || typeof meta.analytics !== 'object') meta.analytics = { total: 0, days: {}, lastVisitAt: null };
  const a = meta.analytics;
  if (!a.days) a.days = {};
  const key = dayKey();
  if (!a.days[key]) a.days[key] = { visits: 0, uniques: [] };
  a.total = (a.total || 0) + 1;
  a.days[key].visits++;
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '?').split(',')[0].trim();
  const hash = crypto.createHmac('sha256', SESSION_SECRET).update(ip).digest('hex').slice(0, 16);
  if (!a.days[key].uniques.includes(hash) && a.days[key].uniques.length < 1000) a.days[key].uniques.push(hash);
  a.lastVisitAt = Date.now();
  const keys = Object.keys(a.days).sort();
  while (keys.length > 30) delete a.days[keys.shift()];
  if (!analyticsSaveTimer) {
    analyticsSaveTimer = setTimeout(() => { analyticsSaveTimer = null; try { saveMeta(); } catch (e) {} }, 3000);
    analyticsSaveTimer.unref();
  }
}

function addHistory(meta, action, detail) {
  if (!meta) return;
  if (!Array.isArray(meta.history)) meta.history = [];
  meta.history.push({ at: Date.now(), action, detail: String(detail || '').slice(0, 300) });
  if (meta.history.length > 60) meta.history.splice(0, meta.history.length - 60);
  meta.updatedAt = Date.now();
}
function sampleMetrics() {
  const list = Object.values(apps);
  metricsHistory.push({
    at: Date.now(),
    ramUsed: os.totalmem() - os.freemem(), ramTotal: os.totalmem(),
    cpuLoad: Math.round(os.loadavg()[0] * 100) / 100, cpuCores: os.cpus().length,
    running: list.filter(a => a.status === 'running').length, total: list.length,
  });
  if (metricsHistory.length > 180) metricsHistory.splice(0, metricsHistory.length - 180);
}
// per-app RAM: app ke pure process tree (npm ke neeche wala asli node bhi) ka RSS jodo
function processTreeStats(pid) {
  if (!pid || process.platform !== 'linux') return { memoryBytes: null, cpuTimeMs: null };
  const cached = procStatsCache.get(pid);
  if (cached && Date.now() - cached.at < 1500) return cached;
  let memoryBytes = 0, cpuTicks = 0, found = false;
  try {
    const procs = new Map();
    for (const name of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = fs.readFileSync('/proc/' + name + '/stat', 'utf8');
        const close = stat.lastIndexOf(')');
        const rest = stat.slice(close + 2).split(' ');
        const ppid = parseInt(rest[1], 10);
        const ticks = (parseInt(rest[11], 10) || 0) + (parseInt(rest[12], 10) || 0);
        let rss = 0;
        try {
          // PSS zyada sahi hai (shared page do baar nahi ginta), na mile to RSS
          const roll = fs.readFileSync('/proc/' + name + '/smaps_rollup', 'utf8');
          const pm = roll.match(/^Pss:\s*(\d+)\s*kB/m);
          if (pm) rss = parseInt(pm[1], 10) * 1024;
        } catch (e) {}
        if (!rss) {
          try {
            const st = fs.readFileSync('/proc/' + name + '/status', 'utf8');
            const mm = st.match(/VmRSS:\s*(\d+)\s*kB/);
            if (mm) rss = parseInt(mm[1], 10) * 1024;
          } catch (e) {}
        }
        procs.set(parseInt(name, 10), { ppid, ticks, rss });
      } catch (e) {}
    }
    const queue = [pid], seen = new Set();
    while (queue.length) {
      const cur = queue.pop();
      if (seen.has(cur)) continue;
      seen.add(cur);
      const info = procs.get(cur);
      if (!info) continue;
      found = true; memoryBytes += info.rss; cpuTicks += info.ticks;
      for (const [childPid, child] of procs) if (child.ppid === cur) queue.push(childPid);
    }
  } catch (e) {}
  const out = { at: Date.now(), memoryBytes: found ? memoryBytes : null, cpuTimeMs: found ? Math.round(cpuTicks * 10) : null };
  procStatsCache.set(pid, out);
  return out;
}

function saveMeta() {
  const tmp = META_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(apps, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, META_FILE);
}
function slugify(name) {
  let s = String(name || 'app').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  if (!s) s = 'app';
  let base = s, i = 2;
  while (apps[s]) s = base + '-' + (i++);
  return s;
}
function nextPort() {
  const used = new Set(Object.values(apps).map(a => a.port));
  let p = APP_PORT_START;
  while (used.has(p)) p++;
  return p;
}
function appDir(slug) { return path.join(APPS_DIR, slug); }
function codeDir(slug) { return path.join(APPS_DIR, slug, 'code'); }

function pushLog(slug, line) {
  const clean = String(line).replace(/\r/g, '');
  if (!clean) return;
  let buf = logBuffers.get(slug);
  if (!buf) { buf = []; logBuffers.set(slug, buf); }
  for (const part of clean.split('\n')) {
    if (!part) continue;
    const entry = '[' + new Date().toISOString().slice(11, 19) + '] ' + part.slice(0, 2000);
    buf.push(entry);
    if (buf.length > MAX_LOG_LINES) buf.splice(0, buf.length - MAX_LOG_LINES);
    const listeners = logListeners.get(slug);
    if (listeners) for (const res of listeners) { try { res.write('data: ' + JSON.stringify(entry) + '\n\n'); } catch (e) {} }
  }
  try { fs.appendFileSync(path.join(appDir(slug), 'app.log'), clean + '\n'); } catch (e) {}
}

// ---------- v8: logs error diagnosis (Hindi me galti + theek kaise kare) ----------
const diagCache = new Map(); // slug -> {sig, value}
function redactLogLine(line) {
  return String(line || '')
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g, '[token chhupaya]')
    .replace(/(bearer|token|password|secret|api[_-]?key)\s*[:=]?\s*[A-Za-z0-9._-]{8,}/gi, '$1=[chhupaya]')
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, '[chhupaya]')
    .replace(/^\[[0-9:]+\]\s*/, '')
    .slice(0, 220);
}
const DIAG_PATTERNS = [
  { id: 'telegram-conflict', re: /409.*conflict|terminated by other getupdates/i,
    title: '🤖 Ek hi bot do jagah chal raha hai',
    fix: 'Ye bot kahin aur bhi chal raha hai (dusra server/Render/Railway). Wahan band karo, phir yahan Restart dabao. Ek bot ek hi jagah chalana chahiye.' },
  { id: 'module-missing', re: /cannot find module ['"]([^'"]+)['"]|no module named ['"]([^'"]+)['"]|importerror: cannot import/i,
    title: '📦 Package/module nahi mila',
    fix: 'Jo package naam upar dikh raha hai wo install nahi hua. Node hai to package.json me naam jodo, Python hai to requirements.txt me jodo, phir naya code lagao ya Restart dabao — host package khud install karne ki koshish karega. Naam ki spelling bhi check karo.' },
  { id: 'token-galat', re: /\bunauthorized\b|invalid token|token.*(invalid|galat|expired)|401.*(unauthorized|forbidden)/i,
    title: '🔑 Token galat lag raha hai',
    fix: 'Env me dala token check karo — BotFather se naya token lekar Env me sahi key (jaise BOT_TOKEN) me dalo, phir Save + Restart karo. Token ke aage-peeche khali jagah (space) na ho.' },
  { id: 'env-missing', re: /environment variable ['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?.*(not set|missing|nahi)|process\.env\.([A-Za-z_][A-Za-z0-9_]*).*(undefined|not defined)|keyerror:\s*['"]([A-Z][A-Z0-9_]*)['"]/i,
    title: '⚙️ Ek setting (env) dalni reh gayi hai',
    fix: 'Upar jo naam dikh raha hai wo Env me dalo (🔑 Env button), sahi value ke saath, phir Save + Restart karo.' },
  { id: 'port-in-use', re: /eaddrinuse|address already in use|port (\d+).*already/i,
    title: '🔌 Port pehle se bhara hua hai',
    fix: 'Code me apna port mat likho — host jo PORT env deta hai usi par suno (Node: process.env.PORT, Python: os.environ["PORT"]). Phir Restart dabao. Bot hai to port ki zaroorat hi nahi, listen wala hissa hata do.' },
  { id: 'syntax', re: /syntaxerror|indentationerror|unexpected token|unexpected end of input/i,
    title: '✏️ Code me likhne ki galti hai (syntax)',
    fix: 'Logs me jis file aur line number par galti dikhi hai, editor me wo file kholo aur us line ke aas-paas dekho — aksar bracket, comma ya quote band karna reh jata hai. Theek karke Save + Restart karo.' },
  { id: 'file-not-found', re: /\benoent\b|no such file or directory|filenotfounderror/i,
    title: '📁 File nahi mili',
    fix: 'Code jis file ko dhundh raha hai wo ZIP me nahi hai ya naam/path galat hai. File Manager me dekho file hai ya nahi, naam ki spelling (bade-chhote akshar bhi) milao, phir Restart karo.' },
  { id: 'permission', re: /\beacces\b|\beperm\b|permission denied/i,
    title: '🚫 Permission nahi mili',
    fix: 'Code kahin aisi jagah likhne/padhne ki koshish kar raha hai jahan ijazat nahi. Apne app folder ke andar hi file banao, system folder (jaise /etc, /root) me mat likho. Port 1024 se neeche wala bhi mat lo.' },
  { id: 'database', re: /mongo(server)?error|mongoose|postgres|mysql|redis|database.*(connect|refused|error|fail)|econnrefused.*(27017|5432|3306|6379)/i,
    title: '🗄️ Database se jud nahi pa raha',
    fix: 'Database ka link (connection string) Env me check karo — password aur naam sahi ho. Database wali site par "sab jagah se access" (0.0.0.0/0 ya allow all) chalu karo, warna server jud nahi payega. Phir Restart karo.' },
  { id: 'network', re: /econnrefused|etimedout|enotfound|getaddrinfo|fetch failed|network.*(error|timeout)/i,
    title: '🌐 Dusre server se jud nahi pa raha',
    fix: 'Jis site/API se code jud raha hai wo band hai ya uska address galat hai. Address ki spelling check karo, thodi der baad Restart karke dekho.' },
  { id: 'memory', re: /heap out of memory|allocation failed|memoryerror|\benomem\b|killed.*memory|out of memory/i,
    title: '🧠 RAM khatm ho gayi',
    fix: 'App zyada RAM kha raha hai. Badi file ek saath memory me mat uthao, ek-ek karke kaam karo. Setting me RAM limit lagao taaki bharne par khud restart ho jaye, aur bhaari app kam chalao.' },
  { id: 'install-fail', re: /npm install fail|pip install fail|npm err!|could not find a version that satisfies/i,
    title: '📥 Package install fail ho gaya',
    fix: 'package.json / requirements.txt me package ka naam ya version galat ho sakta hai. Naam ki spelling check karo, version hata kar sirf naam likh kar dekho, phir naya code lagao.' },
];
function diagnoseLogs(lines) {
  const all = Array.isArray(lines) ? lines.slice(-400) : [];
  // sirf aakhri Start ke baad ke logs dekho — purani theek ho chuki galti na dikhe
  let from = 0;
  for (let i = all.length - 1; i >= 0; i--) {
    if (all[i].includes('▶ Start:')) { from = i; break; }
  }
  const seg = all.slice(from);
  const found = new Map();
  for (const line of seg) {
    for (const p of DIAG_PATTERNS) {
      const m = line.match(p.re);
      if (!m) continue;
      const detailName = (m[1] || m[2] || m[3] || '').slice(0, 80);
      const key = p.id + ':' + detailName.toLowerCase();
      const timeM = line.match(/^\[([0-9:]+)\]/);
      if (found.has(key)) {
        const cur = found.get(key);
        cur.count++;
        cur.line = redactLogLine(line);
        if (timeM) cur.at = timeM[1];
      } else {
        found.set(key, {
          id: p.id, title: p.title, fix: p.fix,
          detail: detailName, line: redactLogLine(line),
          count: 1, at: timeM ? timeM[1] : null,
        });
      }
      break; // ek line = ek hi galti
    }
  }
  return [...found.values()].slice(0, 8);
}
function getLogLines(slug) {
  const buf = logBuffers.get(slug);
  if (buf && buf.length) return buf;
  try {
    const fp = path.join(appDir(slug), 'app.log');
    const st = fs.statSync(fp);
    const fd = fs.openSync(fp, 'r');
    const len = Math.min(st.size, 256 * 1024);
    const b = Buffer.alloc(len);
    fs.readSync(fd, b, 0, len, st.size - len);
    fs.closeSync(fd);
    return b.toString('utf8').split('\n').filter(Boolean).slice(-MAX_LOG_LINES);
  } catch (e) { return []; }
}
function diagnoseApp(meta) {
  if (!meta || meta.type === 'static') return [];
  const lines = getLogLines(meta.slug);
  const sig = meta.status + '|' + lines.length + '|' + (lines[lines.length - 1] || '');
  const cached = diagCache.get(meta.slug);
  if (cached && cached.sig === sig) return cached.value;
  let value = diagnoseLogs(lines);
  if (!value.length && ['crashed', 'error'].includes(meta.status)) {
    value = [{
      id: 'crash-unknown', title: '💥 App baar-baar band ho raha hai',
      fix: 'Pakki wajah logs me nahi mili. Terminal logs ki aakhri 10-15 line padho — wahi asli galti likhi hoti hai. Code theek karke Restart dabao.',
      detail: '', line: lines.length ? redactLogLine(lines[lines.length - 1]) : '', count: 1, at: null,
    }];
  }
  diagCache.set(meta.slug, { sig, value });
  return value;
}

// ---------- safe ZIP kholna (zip-slip + bomb rok) ----------
function extractZip(buffer, dest) {
  // End of central directory dhundho
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 66000); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Ye sahi ZIP file nahi hai');
  const count = buffer.readUInt16LE(eocd + 10);
  let off = buffer.readUInt32LE(eocd + 16);
  if (count > MAX_FILES) throw new Error('ZIP me bahut zyada file hain (max ' + MAX_FILES + ')');
  let total = 0;
  const destReal = path.resolve(dest);
  for (let n = 0; n < count; n++) {
    if (buffer.readUInt32LE(off) !== 0x02014b50) throw new Error('ZIP kharab hai');
    const method = buffer.readUInt16LE(off + 10);
    const compSize = buffer.readUInt32LE(off + 20);
    const rawSize = buffer.readUInt32LE(off + 24);
    const nameLen = buffer.readUInt16LE(off + 28);
    const extraLen = buffer.readUInt16LE(off + 30);
    const commentLen = buffer.readUInt16LE(off + 32);
    const extAttr = buffer.readUInt32LE(off + 38);
    const localOff = buffer.readUInt32LE(off + 42);
    const name = buffer.toString('utf8', off + 46, off + 46 + nameLen);
    off += 46 + nameLen + extraLen + commentLen;

    if (name.includes('\0')) throw new Error('ZIP me galat file naam');
    const normalized = name.replace(/\\/g, '/');
    if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) throw new Error('ZIP me bahar ka path: ' + name);
    const target = path.resolve(destReal, normalized);
    if (target !== destReal && !target.startsWith(destReal + path.sep)) {
      throw new Error('ZIP slip rok diya: ' + name);
    }
    // symlink rok (unix mode)
    const unixMode = (extAttr >>> 16) & 0xffff;
    if ((unixMode & 0o170000) === 0o120000) throw new Error('ZIP me symlink allowed nahi: ' + name);
    if (normalized.endsWith('/')) { fs.mkdirSync(target, { recursive: true }); continue; }
    total += rawSize;
    if (total > MAX_EXTRACTED) throw new Error('ZIP khulne par bahut bada hai (max ' + Math.round(MAX_EXTRACTED/1048576) + ' MB)');
    if (rawSize > 0 && compSize > 0 && rawSize / compSize > 200) throw new Error('ZIP bomb jaisa lagta hai: ' + name);

    if (buffer.readUInt32LE(localOff) !== 0x04034b50) throw new Error('ZIP kharab hai');
    const lNameLen = buffer.readUInt16LE(localOff + 26);
    const lExtraLen = buffer.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const comp = buffer.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = Buffer.from(comp);
    else if (method === 8) data = zlib.inflateRawSync(comp, { maxOutputLength: MAX_EXTRACTED });
    else throw new Error('ZIP ka ye tareeka support nahi (method ' + method + ')');
    if (data.length !== rawSize && rawSize !== 0xffffffff) { /* kuch zip me size 0 hota hai, data hi sach hai */ }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
}

// Wahi ZIP kholna, par async: badi ZIP khulte time server (health/dashboard)
// band nahi hota aur event loop lambe samay tak atka nahi rehta.
const inflateRawAsync = require('util').promisify(zlib.inflateRaw);
async function extractZipAsync(buffer, dest) {
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 66000); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Ye sahi ZIP file nahi hai');
  const count = buffer.readUInt16LE(eocd + 10);
  let off = buffer.readUInt32LE(eocd + 16);
  if (count > MAX_FILES) throw new Error('ZIP me bahut zyada file hain (max ' + MAX_FILES + ')');
  let total = 0;
  const destReal = path.resolve(dest);
  for (let n = 0; n < count; n++) {
    if (buffer.readUInt32LE(off) !== 0x02014b50) throw new Error('ZIP kharab hai');
    const method = buffer.readUInt16LE(off + 10);
    const compSize = buffer.readUInt32LE(off + 20);
    const rawSize = buffer.readUInt32LE(off + 24);
    const nameLen = buffer.readUInt16LE(off + 28);
    const extraLen = buffer.readUInt16LE(off + 30);
    const commentLen = buffer.readUInt16LE(off + 32);
    const extAttr = buffer.readUInt32LE(off + 38);
    const localOff = buffer.readUInt32LE(off + 42);
    const name = buffer.toString('utf8', off + 46, off + 46 + nameLen);
    off += 46 + nameLen + extraLen + commentLen;
    if (name.includes('\0')) throw new Error('ZIP me galat file naam');
    const normalized = name.replace(/\\/g, '/');
    if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) throw new Error('ZIP me bahar ka path: ' + name);
    const target = path.resolve(destReal, normalized);
    if (target !== destReal && !target.startsWith(destReal + path.sep)) {
      throw new Error('ZIP slip rok diya: ' + name);
    }
    const unixMode = (extAttr >>> 16) & 0xffff;
    if ((unixMode & 0o170000) === 0o120000) throw new Error('ZIP me symlink allowed nahi: ' + name);
    if (normalized.endsWith('/')) { await fs.promises.mkdir(target, { recursive: true }); continue; }
    total += rawSize;
    if (total > MAX_EXTRACTED) throw new Error('ZIP khulne par bahut bada hai (max ' + Math.round(MAX_EXTRACTED / 1048576) + ' MB)');
    if (rawSize > 0 && compSize > 0 && rawSize / compSize > 200) throw new Error('ZIP bomb jaisa lagta hai: ' + name);
    if (buffer.readUInt32LE(localOff) !== 0x04034b50) throw new Error('ZIP kharab hai');
    const lNameLen = buffer.readUInt16LE(localOff + 26);
    const lExtraLen = buffer.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const comp = buffer.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = Buffer.from(comp);
    else if (method === 8) data = await inflateRawAsync(comp, { maxOutputLength: MAX_EXTRACTED });
    else throw new Error('ZIP ka ye tareeka support nahi (method ' + method + ')');
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, data);
    if (n % 50 === 49) await new Promise(r => setImmediate(r)); // server ko saans lene do
  }
}

// ek hi upar wala folder ho to use andar ghus jao (GitHub zip jaisa)
function unwrapSingleFolder(dir) {
  const entries = fs.readdirSync(dir).filter(e => e !== '__MACOSX');
  if (entries.length === 1) {
    const only = path.join(dir, entries[0]);
    if (fs.statSync(only).isDirectory()) {
      const hasMarker = ['index.html', 'package.json', 'requirements.txt', 'main.py', 'bot.py', 'index.js', 'server.js']
        .some(f => fs.existsSync(path.join(only, f)));
      const rootHas = ['index.html', 'package.json'].some(f => fs.existsSync(path.join(dir, f)));
      if (hasMarker && !rootHas) return only;
    }
  }
  return dir;
}


// ---------- auto package pehchan (single file, bina package.json/requirements) ----------
const NODE_BUILTINS = new Set(require('module').builtinModules.map(m => m.replace(/^node:/, '')));
const PY_STDLIB = new Set(('os sys re json time datetime random math io pathlib collections itertools functools typing asyncio threading subprocess socket urllib http https hashlib base64 string textwrap shutil glob csv sqlite3 logging traceback argparse enum dataclasses contextlib abc calendar locale decimal fractions statistics heapq bisect array struct codecs unicodedata difflib fnmatch tempfile zipfile tarfile gzip bz2 lzma pickle shelve dbm xml html email mimetypes uuid secrets hmac ssl signal platform getpass inspect ast dis importlib pkgutil warnings weakref gc copy pprint reprlib operator queue multiprocessing concurrent xmlrpc ftplib smtplib poplib imaplib telnetlib webbrowser cgi cgitb wsgiref turtle tkinter unittest doctest pdb profile cProfile timeit trace tracemalloc linecache tokenize keyword symtable compileall py_compile zipimport runpy site sysconfig venv ensurepip distutils setuptools pip test __future__ builtins').split(' '));
const PY_PACKAGE_MAP = {
  telegram:'python-telegram-bot', telebot:'pyTelegramBotAPI', discord:'discord.py', bs4:'beautifulsoup4',
  PIL:'Pillow', cv2:'opencv-python-headless', dotenv:'python-dotenv', yaml:'PyYAML', sklearn:'scikit-learn',
  Crypto:'pycryptodome', jwt:'PyJWT', dateutil:'python-dateutil', flask:'Flask', django:'Django',
  requests:'requests', aiohttp:'aiohttp', fastapi:'fastapi', uvicorn:'uvicorn', pymongo:'pymongo',
  motor:'motor', sqlalchemy:'SQLAlchemy', pandas:'pandas', numpy:'numpy', pyrogram:'pyrogram',
  aiogram:'aiogram', instaloader:'instaloader', selenium:'selenium', playwright:'playwright',
  openai:'openai', redis:'redis', psycopg2:'psycopg2-binary', mysql:'mysql-connector-python',
  pydantic:'pydantic', httpx:'httpx', websockets:'websockets', gtts:'gTTS', pytube:'pytube',
  yt_dlp:'yt-dlp', moviepy:'moviepy', pygame:'pygame', serial:'pyserial', boto3:'boto3',
  google:'google-api-python-client', firebase_admin:'firebase-admin', twilio:'twilio',
};
function walkCodeFiles(dir, exts, out = [], depth = 0) {
  if (depth > 6 || out.length >= 500) return out;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const e of entries) {
    if (['node_modules','venv','.git','__pycache__'].includes(e.name)) continue;
    const fp = path.join(dir, e.name);
    if (e.isDirectory()) walkCodeFiles(fp, exts, out, depth + 1);
    else if (exts.includes(path.extname(e.name).toLowerCase())) {
      try { if (fs.statSync(fp).size <= 2 * 1024 * 1024) out.push(fp); } catch (_) {}
    }
    if (out.length >= 500) break;
  }
  return out;
}
function scanNodeDeps(dir) {
  const deps = new Set();
  for (const fp of walkCodeFiles(dir, ['.js','.mjs','.cjs'])) {
    let code = '';
    try { code = fs.readFileSync(fp, 'utf8'); } catch (e) { continue; }
    code = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    const re = /(?:require\s*\(|import\s*\(|from\s+|import\s+)['"]([^'"]+)['"]/g;
    let m;
    while ((m = re.exec(code))) {
      const spec = m[1].trim();
      if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:')) continue;
      const parts = spec.split('/');
      const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
      if (NODE_BUILTINS.has(name)) continue;
      if (/^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i.test(name)) deps.add(name);
    }
  }
  return [...deps].sort();
}
function scanPythonDeps(dir) {
  const deps = new Set();
  const local = new Set(walkCodeFiles(dir, ['.py']).map(f => path.basename(f, '.py')));
  for (const fp of walkCodeFiles(dir, ['.py'])) {
    let code = '';
    try { code = fs.readFileSync(fp, 'utf8'); } catch (e) { continue; }
    for (const line of code.split('\n')) {
      const t = line.trim();
      if (t.startsWith('#')) continue;
      let m = t.match(/^from\s+([A-Za-z_][A-Za-z0-9_]*)(?:\.[A-Za-z0-9_.]*)?\s+import\s/);
      let mods = [];
      if (m) mods = [m[1]];
      else if ((m = t.match(/^import\s+(.+)$/))) mods = m[1].split(',').map(x => x.trim().split(/\s+as\s+/)[0].split('.')[0]);
      for (const mod of mods) {
        if (!mod || PY_STDLIB.has(mod) || local.has(mod)) continue;
        deps.add(PY_PACKAGE_MAP[mod] || mod);
      }
    }
  }
  return [...deps].sort();
}
// package.json / requirements.txt na ho ya adhoora ho to khud bana/bhar do.
// Return: install chalana padega ya nahi.
function ensureAutoDeps(slug) {
  const meta = apps[slug];
  if (!meta || meta.type === 'static') return false;
  const dir = meta.workDir;
  if (meta.type === 'node') {
    const deps = scanNodeDeps(dir);
    if (!deps.length) return false;
    const pkgPath = path.join(dir, 'package.json');
    let pkg = {};
    try { pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')); } catch (e) { pkg = {}; }
    pkg.dependencies = pkg.dependencies || {};
    const missing = deps.filter(d => !pkg.dependencies[d] && !(pkg.devDependencies && pkg.devDependencies[d]));
    let changed = false;
    if (missing.length) {
      for (const d of missing) pkg.dependencies[d] = '*';
      if (!pkg.name) pkg.name = slug;
      pkg.private = true;
      fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
      changed = true;
      pushLog(slug, 'Khud pehchane package: ' + missing.join(', ') + ' — package.json me jod diye');
    }
    const notInstalled = deps.some(d => !fs.existsSync(path.join(dir, 'node_modules', d, 'package.json')));
    return changed || notInstalled;
  }
  if (meta.type === 'python') {
    const deps = scanPythonDeps(dir);
    if (!deps.length) return false;
    const reqPath = path.join(dir, 'requirements.txt');
    let existing = '';
    try { existing = fs.readFileSync(reqPath, 'utf8'); } catch (e) {}
    const norm = n => n.toLowerCase().replace(/[-_.]+/g, '-');
    const have = new Set(existing.split('\n').map(l => norm(l.trim().split(/[<>=!~;\[ ]/)[0])).filter(Boolean));
    const missing = deps.filter(d => !have.has(norm(d)));
    if (missing.length) {
      fs.writeFileSync(reqPath, (existing && !existing.endsWith('\n') ? existing + '\n' : existing) + missing.join('\n') + '\n');
      pushLog(slug, 'Khud pehchane package: ' + missing.join(', ') + ' — requirements.txt me jod diye');
      return true;
    }
    return !meta.installed;
  }
  return false;
}

// ---------- detect: static / node / python ----------
function detect(dir) {
  const has = f => fs.existsSync(path.join(dir, f));
  if (has('package.json')) {
    let pkg = {};
    try { pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch (e) {}
    let entry = null;
    if (pkg.scripts && pkg.scripts.start) entry = { cmd: 'npm', args: ['start'] };
    else {
      const cand = [pkg.main, 'index.js', 'server.js', 'bot.js', 'app.js', 'main.js'].filter(Boolean);
      const found = cand.find(f => has(f));
      if (found) entry = { cmd: 'node', args: [found] };
    }
    if (!entry) throw new Error('package.json hai par start script / index.js nahi mila');
    return { type: 'node', entry, install: true };
  }
  const rootFiles = fs.readdirSync(dir).filter(f => fs.statSync(path.join(dir, f)).isFile());
  const pyFiles = rootFiles.filter(f => f.toLowerCase().endsWith('.py'));
  const pyEntry = ['main.py', 'bot.py', 'app.py', 'index.py'].find(f => has(f))
    || (pyFiles.length === 1 ? pyFiles[0] : null);
  if (has('requirements.txt') || pyFiles.length) {
    if (!pyEntry) throw new Error('requirements.txt hai par main.py / bot.py nahi mila');
    return { type: 'python', entry: { cmd: 'python', args: [pyEntry] }, install: has('requirements.txt') || scanPythonDeps(dir).length > 0 };
  }
  const jsEntry = ['index.js', 'server.js', 'bot.js'].find(f => has(f));
  if (jsEntry) return { type: 'node', entry: { cmd: 'node', args: [jsEntry] }, install: scanNodeDeps(dir).length > 0 };
  if (has('index.html')) return { type: 'static', entry: null, install: false };
  const html = rootFiles.find(f => f.toLowerCase().endsWith('.html'));
  if (html) return { type: 'static', entry: null, install: false, indexFile: html };
  // ZIP me ek hi .js ho, naam kuch bhi ho (jaise "index (1).js") to wahi Node app hai.
  // Ye check index.html ke baad hai taaki site ke saath wali script.js galti se Node na bane.
  const jsFiles = rootFiles.filter(f => f.toLowerCase().endsWith('.js'));
  if (jsFiles.length === 1) return { type: 'node', entry: { cmd: 'node', args: [jsFiles[0]] }, install: scanNodeDeps(dir).length > 0 };
  throw new Error('Samajh nahi aaya: .html site, .js Node, ya .py Python file chahiye (naam kuch bhi ho chalega), ya poora ZIP bhejo');
}

// ---------- install + run ----------
function runInstall(slug) {
  return new Promise(resolve => {
    const meta = apps[slug];
    const dir = meta.workDir;
    let cmd, args;
    if (meta.type === 'node') { cmd = 'npm'; args = ['install', '--omit=dev', '--no-audit', '--no-fund']; }
    else if (meta.type === 'python') {
      // venv bana kar usi me package, system ganda nahi hota
      const venv = path.join(appDir(slug), 'venv');
      if (!fs.existsSync(path.join(venv, 'bin', 'python'))) {
        pushLog(slug, 'Python venv ban raha hai...');
        const mk = spawn('python3', ['-m', 'venv', venv], { cwd: dir });
        mk.stdout.on('data', d => pushLog(slug, d.toString()));
        mk.stderr.on('data', d => pushLog(slug, d.toString()));
        mk.on('close', code => {
          if (code !== 0) { pushLog(slug, 'venv nahi bana, system python use hoga'); return pipInstall('python3'); }
          pipInstall(path.join(venv, 'bin', 'python'));
        });
        mk.on('error', () => pipInstall('python3'));
        return;
      }
      return pipInstall(path.join(venv, 'bin', 'python'));
      function pipInstall(py) {
        pushLog(slug, 'pip install -r requirements.txt ...');
        const p = spawn(py, ['-m', 'pip', 'install', '-r', 'requirements.txt', '--quiet'], { cwd: dir });
        const timer = setTimeout(() => { p.kill('SIGKILL'); }, INSTALL_TIMEOUT);
        p.stdout.on('data', d => pushLog(slug, d.toString()));
        p.stderr.on('data', d => pushLog(slug, d.toString()));
        p.on('close', code => { clearTimeout(timer); pushLog(slug, code === 0 ? 'Package install ho gaya ✅' : 'pip install fail (code ' + code + ')'); resolve(code === 0); });
        p.on('error', e => { clearTimeout(timer); pushLog(slug, 'pip error: ' + e.message); resolve(false); });
      }
    } else return resolve(true);

    pushLog(slug, 'npm install chal raha hai...');
    const p = spawn(cmd, args, { cwd: dir, env: { ...process.env, CI: 'true' } });
    const timer = setTimeout(() => { p.kill('SIGKILL'); pushLog(slug, 'Install time khatm (15 minute)'); }, INSTALL_TIMEOUT);
    p.stdout.on('data', d => pushLog(slug, d.toString()));
    p.stderr.on('data', d => pushLog(slug, d.toString()));
    p.on('close', code => { clearTimeout(timer); pushLog(slug, code === 0 ? 'Package install ho gaya ✅' : 'npm install fail (code ' + code + ')'); resolve(code === 0); });
    p.on('error', e => { clearTimeout(timer); pushLog(slug, 'npm error: ' + e.message); resolve(false); });
  });
}

function startApp(slug, isRestart) {
  const meta = apps[slug];
  if (!meta || meta.type === 'static') { if (meta) { meta.status = 'running'; saveMeta(); } return; }
  const existing = running.get(slug);
  if (existing && existing.child && existing.child.exitCode === null && existing.child.signalCode === null) return;

  let cmd = meta.entry.cmd, args = meta.entry.args.slice();
  if (meta.type === 'python') {
    const venvPy = path.join(appDir(slug), 'venv', 'bin', 'python');
    cmd = fs.existsSync(venvPy) ? venvPy : 'python3';
  }
  const env = {
    ...process.env,
    ...(meta.env || {}),
    PORT: String(meta.port),
    HOST: '127.0.0.1',
    RTF_APP_NAME: meta.name,
    RTF_APP_URL_PATH: '/apps/' + slug + '/',
    PYTHONUNBUFFERED: '1',
  };
  pushLog(slug, '▶ Start: ' + cmd + ' ' + args.join(' ') + '  (port ' + meta.port + ')');
  const child = spawn(cmd, args, { cwd: meta.workDir, env, detached: process.platform !== 'win32' });
  const rec = { child, startedAt: Date.now(), restarts: isRestart ? ((existing && existing.restarts) || 0) + 1 : 0, stopping: false, restartTimer: null };
  running.set(slug, rec);
  meta.status = 'running'; meta.pid = child.pid; meta.startedAt = rec.startedAt; meta.restarts = rec.restarts;
  saveMeta();

  child.stdout.on('data', d => pushLog(slug, d.toString()));
  child.stderr.on('data', d => pushLog(slug, d.toString()));
  child.on('error', e => pushLog(slug, 'Start error: ' + e.message));
  child.on('close', (code, signal) => {
    pushLog(slug, '■ Band hua (code ' + code + (signal ? ', ' + signal : '') + ')');
    const cur = running.get(slug);
    if (!cur || cur.child !== child) return;
    meta.pid = null;
    if (cur.stopping || !apps[slug]) { meta.status = 'stopped'; saveMeta(); return; }
    // crash auto-restart, badhte wait ke saath
    const diag = diagnoseApp(meta);
    const diagText = diag.length ? ' Galti: ' + diag[0].title.replace(/^\S+\s/, '') + (diag[0].detail ? ' (' + diag[0].detail + ')' : '') + ' — detail page par theek karna bhi likha hai.' : '';
    if (cur.restarts < MAX_RESTARTS) {
      const wait = Math.min(30000, 2000 * Math.pow(2, cur.restarts));
      meta.status = 'restarting'; addHistory(meta, 'crash', 'Crash hua, auto-restart try ' + (cur.restarts + 1) + '/' + MAX_RESTARTS); saveMeta();
      addAlert(slug, 'crash', '💥 ' + meta.name + ' crash hua, auto-restart try ' + (cur.restarts + 1) + '/' + MAX_RESTARTS + '.' + diagText);
      pushLog(slug, 'Crash! ' + Math.round(wait / 1000) + ' second me auto-restart (' + (cur.restarts + 1) + '/' + MAX_RESTARTS + ')');
      cur.restartTimer = setTimeout(() => { if (apps[slug] && !cur.stopping) startApp(slug, true); }, wait);
    } else {
      meta.status = 'crashed'; addHistory(meta, 'crashed', 'Baar-baar crash, auto-restart band'); saveMeta();
      addAlert(slug, 'crashed', '💥 ' + meta.name + ' baar-baar crash ho raha hai, auto-restart band.' + (diagText || ' Logs dekho.'));
      pushLog(slug, 'Baar-baar crash ho raha hai, auto-restart band. Log dekho, fix karke Restart dabao.');
    }
  });
}

function killTree(child, signal) {
  // npm start ke neeche asli node bhi band ho, isliye pura process group
  try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal); else child.kill(signal); }
  catch (e) { try { child.kill(signal); } catch (_) {} }
}
function stopApp(slug) {
  const meta = apps[slug];
  const rec = running.get(slug);
  if (rec) {
    rec.stopping = true;
    if (rec.restartTimer) clearTimeout(rec.restartTimer);
    if (rec.child && rec.child.exitCode === null) {
      killTree(rec.child, 'SIGTERM');
      setTimeout(() => killTree(rec.child, 'SIGKILL'), 4000).unref();
    }
  }
  if (meta) { meta.status = 'stopped'; meta.pid = null; saveMeta(); }
  pushLog(slug, '■ Stop kiya gaya');
}

async function deployApp(slug) {
  const meta = apps[slug];
  meta.status = 'installing'; saveMeta();
  pushLog(slug, 'Type pehchana: ' + meta.type.toUpperCase());
  let autoInstall = false;
  try { autoInstall = ensureAutoDeps(slug); } catch (e) { pushLog(slug, 'Package pehchan me gadbad: ' + e.message); }
  if ((meta.install && !meta.installed) || autoInstall) {
    const ok = await runInstall(slug);
    if (!ok) { meta.status = 'error'; saveMeta(); return; }
    meta.installed = true; saveMeta();
  }
  if (!apps[slug]) return;
  if (meta.type === 'static') { meta.status = 'running'; meta.startedAt = Date.now(); saveMeta(); pushLog(slug, 'Static site live hai ✅'); }
  else startApp(slug, false);
}

// ---------- HTTP helpers ----------
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0, over = false;
    req.on('data', c => {
      size += c.length;
      if (size > limit) {
        // Pehle yahan req.destroy() hota tha: client ko sahi error ki jagah
        // connection kata milta tha, isliye "Upload fail, net check karo" aata
        // tha. Ab bachi hui body phenk kar poori padho, phir saaf 413 do.
        // Bahut hi zyada (limit + 64 MB) aaye tabhi connection kato.
        over = true; chunks.length = 0;
        if (size > limit + 64 * 1024 * 1024) req.destroy();
      } else if (!over) chunks.push(c);
    });
    req.on('end', () => {
      if (over) {
        const e = new Error('File bahut badi hai (max ' + Math.round(limit / 1048576) + ' MB)');
        e.statusCode = 413;
        reject(e);
      } else resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}
function parseMultipart(buffer, contentType) {
  const m = contentType.match(/boundary=(.+)$/);
  if (!m) throw new Error('Form data kharab hai');
  const boundary = Buffer.from('--' + m[1].trim());
  const fields = {}, files = {};
  let start = buffer.indexOf(boundary);
  while (start !== -1) {
    start += boundary.length;
    if (buffer[start] === 45 && buffer[start + 1] === 45) break; // --
    if (buffer[start] === 13 && buffer[start + 1] === 10) start += 2;
    const headerEnd = buffer.indexOf('\r\n\r\n', start);
    if (headerEnd === -1) break;
    const header = buffer.toString('utf8', start, headerEnd);
    const dataStart = headerEnd + 4;
    let end = buffer.indexOf(boundary, dataStart);
    if (end === -1) break;
    let dataEnd = end;
    if (buffer[dataEnd - 2] === 13 && buffer[dataEnd - 1] === 10) dataEnd -= 2;
    const nameM = header.match(/name="([^"]+)"/);
    const fileM = header.match(/filename="([^"]*)"/);
    if (nameM) {
      if (fileM && fileM[1]) files[nameM[1]] = { filename: path.basename(fileM[1]), data: buffer.subarray(dataStart, dataEnd) };
      else fields[nameM[1]] = buffer.toString('utf8', dataStart, dataEnd);
    }
    start = end;
  }
  return { fields, files };
}
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2', '.woff': 'font/woff' };

function dirSize(dir, depth = 0) {
  if (depth > 8) return 0;
  let total = 0, entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return 0; }
  for (const e of entries) {
    if (['node_modules', 'venv', '.git'].includes(e.name)) continue;
    const fp = path.join(dir, e.name);
    try {
      if (e.isDirectory()) total += dirSize(fp, depth + 1);
      else if (e.isFile()) total += fs.statSync(fp).size;
    } catch (_) {}
  }
  return total;
}
function publicMeta(meta) {
  const diagnosis = diagnoseApp(meta);
  const hasError = diagnosis.length > 0 && ['crashed', 'error', 'restarting', 'installing'].includes(meta.status);
  return {
    diagnosis, hasError, hasWarning: diagnosis.length > 0 && !hasError,
    slug: meta.slug, name: meta.name, type: meta.type, status: meta.status,
    port: meta.port, path: '/apps/' + meta.slug + '/',
    createdAt: meta.createdAt, updatedAt: meta.updatedAt || meta.createdAt,
    startedAt: meta.startedAt || null,
    uptimeMs: meta.status === 'running' && meta.startedAt ? Date.now() - meta.startedAt : 0,
    restarts: meta.restarts || 0, pid: meta.pid || null,
    envKeys: Object.keys(meta.env || {}).sort(),
    source: meta.source || 'upload', sourceDetail: meta.sourceDetail || '',
    memoryBytes: meta.type === 'static' ? null : processTreeStats(meta.pid).memoryBytes,
    cpuTimeMs: meta.type === 'static' ? null : processTreeStats(meta.pid).cpuTimeMs,
    history: Array.isArray(meta.history) ? meta.history.slice(-40) : [],
    settings: appSettings(meta),
    analytics: analyticsSummary(meta),
    lastBackupAt: meta.lastBackupAt || null,
    unreadAlerts: alerts.filter(a => a.slug === meta.slug && !a.read).length,
    codeSize: typeof meta.codeSize === 'number' ? meta.codeSize : dirSize(meta.workDir || codeDir(meta.slug)),
  };
}
function serverStats() {
  const mem = process.memoryUsage();
  let disk = null;
  try {
    const st = fs.statfsSync(DATA);
    disk = { total: st.blocks * st.bsize, free: st.bavail * st.bsize, used: (st.blocks - st.bfree) * st.bsize };
  } catch (e) {}
  const list = Object.values(apps);
  const by = key => list.reduce((acc, a) => { acc[a[key]] = (acc[a[key]] || 0) + 1; return acc; }, {});
  return {
    version: 11,
    alertsUnread: alerts.filter(a => !a.read).length,
    serverUptimeMs: Math.round(process.uptime() * 1000),
    node: process.version, platform: process.platform, pid: process.pid,
    memory: { rss: mem.rss, heapUsed: mem.heapUsed, heapTotal: mem.heapTotal, systemTotal: os.totalmem(), systemFree: os.freemem() },
    cpu: { cores: os.cpus().length, load: os.loadavg().map(n => Math.round(n * 100) / 100) },
    disk,
    apps: { total: list.length, byStatus: by('status'), byType: by('type'), codeSize: list.reduce((s, a) => s + publicMeta(a).codeSize, 0),
      errorCount: list.filter(a => publicMeta(a).hasError).length,
      warningCount: list.filter(a => publicMeta(a).hasWarning).length },
    history: metricsHistory.slice(-120),
    limits: { maxUploadMB: Math.round(MAX_UPLOAD / 1048576), maxExtractedMB: Math.round(MAX_EXTRACTED / 1048576) },
  };
}
// ---------- backup ZIP banana (store method, secret/node_modules bahar) ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function collectBackupFiles(dir, base, out = [], depth = 0) {
  if (depth > 10 || out.length >= MAX_FILES) return out;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const e of entries) {
    if (['node_modules', 'venv', '.git', '__pycache__', 'app.log'].includes(e.name)) continue;
    if (e.name === '.env' || e.name.startsWith('.env.')) continue; // secret backup me nahi
    const fp = path.join(dir, e.name);
    const rel = base ? base + '/' + e.name : e.name;
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) collectBackupFiles(fp, rel, out, depth + 1);
    else if (e.isFile()) out.push({ fp, rel });
  }
  return out;
}
function makeBackupZip(meta) {
  const files = collectBackupFiles(meta.workDir, '');
  const chunks = [], central = [];
  let offset = 0;
  for (const f of files) {
    const data = fs.readFileSync(f.fp);
    const nameBuf = Buffer.from(f.rel, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, data);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8); cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(data.length, 20); cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28); cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, end]);
}
const LOGO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="22" fill="#0b1220"/><path d="M50 12c14 10 20 26 18 44l-18 16-18-16C30 38 36 22 50 12z" fill="#f5b301"/><circle cx="50" cy="40" r="9" fill="#0b1220"/><path d="M32 56 18 74l16-4M68 56l14 18-16-4" fill="#38bdf8"/><path d="M44 76c2 6 4 9 6 12 2-3 4-6 6-12z" fill="#fb7185"/></svg>';
function parseEnvText(text) {
  const env = {};
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i < 1) continue;
    const key = t.slice(0, i).trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) env[key] = t.slice(i + 1).trim();
  }
  return env;
}

async function placeUploadedFile(file, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const lower = file.filename.toLowerCase();
  if (lower.endsWith('.zip')) await extractZipAsync(file.data, dir);
  else if (/\.(html|htm|js|py|json|txt|css)$/.test(lower)) {
    const ext = lower.slice(lower.lastIndexOf('.'));
    const savedAs = ext === '.js' ? 'index.js'
      : ext === '.py' ? 'main.py'
      : (ext === '.html' || ext === '.htm') ? 'index.html'
      : path.basename(lower);
    fs.writeFileSync(path.join(dir, savedAs), file.data);
  } else throw new Error('Sirf .zip, .html, .js, .py file chalegi');
}

// ---------- one-click templates ----------
const TEMPLATES = {
  'node-bot': {
    name: 'Node Bot', icon: '🟢', type: 'node',
    desc: 'Node.js bot/site taiyaar — PORT par jawab deta hai, BOT_TOKEN env se milega.',
    files: {
      'package.json': JSON.stringify({ name: 'rtf-node-bot', private: true, scripts: { start: 'node index.js' } }, null, 2),
      'index.js': [
        "const http = require('http');",
        "console.log('Node bot start ho gaya, BOT_TOKEN hai:', !!process.env.BOT_TOKEN);",
        "http.createServer((req, res) => {",
        "  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });",
        "  res.end('<h1>🚀 RTF Node Bot chal raha hai</h1><p>Apna code Naya code (redeploy) se lagao.</p>');",
        "}).listen(process.env.PORT || 3000, '127.0.0.1', () => console.log('Port par sun raha hai:', process.env.PORT));",
        '',
      ].join('\n'),
      'README.md': '# RTF Node Bot\n\nBOT_TOKEN env me dalo. Apna asli bot code dashboard se "Naya code" karke lagao.\n',
    },
  },
  'python-bot': {
    name: 'Python Bot', icon: '🐍', type: 'python',
    desc: 'Python bot taiyaar — BOT_TOKEN env se milega, chhota web jawab bhi deta hai.',
    files: {
      'main.py': [
        'import os, threading',
        'from http.server import BaseHTTPRequestHandler, HTTPServer',
        '',
        "print('Python bot start ho gaya, BOT_TOKEN hai:', bool(os.environ.get('BOT_TOKEN')), flush=True)",
        '',
        'class H(BaseHTTPRequestHandler):',
        '    def do_GET(self):',
        "        body = '<h1>🚀 RTF Python Bot chal raha hai</h1>'.encode()",
        "        self.send_response(200); self.send_header('Content-Type', 'text/html; charset=utf-8')",
        '        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)',
        '    def log_message(self, *a): pass',
        '',
        "port = int(os.environ.get('PORT', '3000'))",
        "print('Port par sun raha hai:', port, flush=True)",
        "HTTPServer(('127.0.0.1', port), H).serve_forever()",
        '',
      ].join('\n'),
      'README.md': '# RTF Python Bot\n\nBOT_TOKEN env me dalo. Apna asli bot code dashboard se "Naya code" karke lagao.\n',
    },
  },
  'static-site': {
    name: 'Static Site', icon: '🌐', type: 'static',
    desc: 'Sundar taiyaar website — naam badlo, apna page Naya code se lagao.',
    files: {
      'index.html': [
        '<!doctype html><html lang="hi"><head><meta charset="utf-8">',
        '<meta name="viewport" content="width=device-width,initial-scale=1"><title>RTF Site</title>',
        '<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,sans-serif;',
        'background:radial-gradient(800px 400px at 80% -10%,#164e63,transparent),#070c16;color:#eaf0fa;text-align:center;padding:24px}',
        'h1{font-size:clamp(34px,8vw,64px);margin:0}h1 span{color:#f5b301}p{color:#94a8c2;font-size:18px;line-height:1.6}',
        '.card{border:1px solid #22334f;border-radius:22px;padding:42px 30px;background:rgba(16,26,44,.82);box-shadow:0 24px 60px rgba(0,0,0,.45)}</style></head>',
        '<body><div class="card"><div style="font-size:54px">🚀</div><h1>RTF <span>SITE</span></h1>',
        '<p>Tumhari site live hai!<br>Dashboard se Naya code lagakar apna page banao.</p></div></body></html>',
        '',
      ].join('\n'),
    },
  },
};
function writeTemplateFiles(template, dir) {
  for (const [rel, content] of Object.entries(template.files)) {
    const fp = path.join(dir, rel);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, content);
  }
}

// ---------- GitHub URL se import (sirf public github.com repo) ----------
function parseGithubUrl(input) {
  let text = String(input || '').trim();
  const ssh = text.match(/^git@github\.com:([^/]+)\/(.+?)(?:\.git)?$/i);
  if (ssh) text = 'https://github.com/' + ssh[1] + '/' + ssh[2];
  let u;
  try { u = new URL(text); } catch (e) { throw new Error('GitHub URL sahi nahi hai'); }
  if (u.protocol !== 'https:' || !['github.com', 'www.github.com'].includes(u.hostname.toLowerCase())) {
    throw new Error('Sirf github.com ka public repo URL chalega');
  }
  const parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (parts.length < 2) throw new Error('GitHub URL me owner/repo hona chahiye, jaise https://github.com/owner/repo');
  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/i, '');
  let branch = '';
  if (parts[2] === 'tree' && parts.length > 3) branch = parts.slice(3).join('/');
  const safe = /^[A-Za-z0-9_.-]+$/;
  if (!safe.test(owner) || !safe.test(repo) || owner.includes('..') || repo.includes('..')) throw new Error('GitHub owner/repo naam galat hai');
  if (branch && (!/^[A-Za-z0-9_.\/-]+$/.test(branch) || branch.includes('..'))) throw new Error('Branch naam galat hai');
  return { owner, repo, branch };
}
async function downloadGithubZip(owner, repo, branch) {
  // Test ke liye operator env se base badal sakta hai; default sirf GitHub codeload.
  const base = (process.env.RTF_GITHUB_CODELOAD_BASE || 'https://codeload.github.com').replace(/\/$/, '');
  const branches = branch ? [branch] : ['main', 'master'];
  let lastErr = null;
  for (const b of branches) {
    const url = base + '/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repo) +
      '/zip/refs/heads/' + b.split('/').map(encodeURIComponent).join('/');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 60000);
    try {
      const r = await fetch(url, { signal: ctrl.signal, redirect: 'follow', headers: { 'User-Agent': 'RTF-Host' } });
      if (!process.env.RTF_GITHUB_CODELOAD_BASE && r.url && new URL(r.url).hostname !== 'codeload.github.com') {
        throw new Error('GitHub download ka rasta badal gaya, rok diya');
      }
      if (r.status === 404) { lastErr = new Error('Repo ya branch nahi mila (public repo hai na?)'); continue; }
      if (!r.ok) throw new Error('GitHub se download fail (HTTP ' + r.status + ')');
      const len = parseInt(r.headers.get('content-length') || '0', 10);
      if (len > MAX_UPLOAD) throw new Error('Repo bahut bada hai (max ' + Math.round(MAX_UPLOAD / 1048576) + ' MB)');
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > MAX_UPLOAD) throw new Error('Repo bahut bada hai (max ' + Math.round(MAX_UPLOAD / 1048576) + ' MB)');
      if (!buf.length) throw new Error('GitHub se khali file aayi');
      return { buffer: buf, branch: b };
    } catch (e) {
      lastErr = e.name === 'AbortError' ? new Error('GitHub download me bahut time laga') : e;
      if (branch) break;
    } finally { clearTimeout(timer); }
  }
  throw lastErr || new Error('GitHub se download nahi hua');
}

// ---------- app banana (upload / template / github — ek hi rasta) ----------
async function createAppRecord({ name, env, source, sourceDetail, place }) {
  const slug = slugify(name);
  const dir = codeDir(slug);
  try {
    await place(dir);
    const workDir = unwrapSingleFolder(dir);
    const detected = detect(workDir);
    apps[slug] = {
      slug, name, type: detected.type, entry: detected.entry, install: detected.install,
      indexFile: detected.indexFile || null, workDir, port: nextPort(),
      status: 'installing', createdAt: Date.now(), updatedAt: Date.now(), startedAt: null,
      restarts: 0, pid: null, env: env || {}, source: source || 'upload',
      ramLimitMB: 0, ramAutoRestart: true, dailyBackup: true, alertsEnabled: true,
      analytics: { total: 0, days: {}, lastVisitAt: null }, lastBackupAt: 0,
      sourceDetail: sourceDetail || '', codeSize: dirSize(workDir), history: [],
    };
    addHistory(apps[slug], 'created', (sourceDetail || source || 'upload') + ' se bana, type ' + detected.type.toUpperCase());
    saveMeta();
    deployApp(slug).catch(e => pushLog(slug, 'Deploy error: ' + e.message));
    return apps[slug];
  } catch (e) {
    delete apps[slug];
    fs.rmSync(appDir(slug), { recursive: true, force: true });
    throw e;
  }
}
function envFromFields(fields) {
  const env = parseEnvText((fields && fields.env) || '');
  if (fields && fields.tokenName && fields.tokenValue) {
    const key = String(fields.tokenName).trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) env[key] = String(fields.tokenValue);
  }
  return env;
}

// Naya code lagana (purani multipart redeploy aur chunked upload dono yahi use karte hain)
async function redeployAppFromFile(slug, file) {
  const meta = apps[slug];
  if (!meta) throw new Error('App nahi mila');
  const stamp = Date.now();
  const tmpDir = path.join(appDir(slug), 'code-new-' + stamp);
  const oldDir = path.join(appDir(slug), 'code-old-' + stamp);
  let detected, workDir;
  try {
    await placeUploadedFile(file, tmpDir);
    workDir = unwrapSingleFolder(tmpDir);
    detected = detect(workDir);
  } catch (e) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw new Error('Naya code samajh nahi aaya, purana code waisa hi hai: ' + e.message);
  }
  stopApp(slug);
  const curCode = codeDir(slug);
  try {
    if (fs.existsSync(curCode)) fs.renameSync(curCode, oldDir);
    fs.renameSync(tmpDir, curCode);
  } catch (e) {
    if (!fs.existsSync(curCode) && fs.existsSync(oldDir)) fs.renameSync(oldDir, curCode);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw new Error('Code badalne me gadbad, purana code wapas rakha: ' + e.message);
  }
  const rel = path.relative(tmpDir, workDir);
  meta.workDir = rel ? path.join(curCode, rel) : curCode;
  meta.type = detected.type; meta.entry = detected.entry; meta.install = detected.install;
  meta.indexFile = detected.indexFile || null;
  meta.installed = false; meta.restarts = 0; meta.updatedAt = Date.now();
  meta.codeSize = dirSize(meta.workDir);
  saveMeta();
  addHistory(meta, 'redeploy', 'Naya code: ' + file.filename + ' (' + Math.round(file.data.length / 1024) + ' KB)');
  saveMeta();
  pushLog(slug, '🔁 Naya code lag gaya: ' + file.filename + ' (' + Math.round(file.data.length / 1024) + ' KB), type ' + meta.type.toUpperCase() + '. Env aur URL wahi hain.');
  setTimeout(() => fs.rmSync(oldDir, { recursive: true, force: true }), 3000).unref();
  deployApp(slug).catch(e => pushLog(slug, 'Deploy error: ' + e.message));
  return meta;
}

// ---------- chunked upload session ----------
// Purane / adhoore upload saaf karo (1 ghante se purane)
function cleanupUploadSessions() {
  const now = Date.now();
  for (const [id, s] of uploadSessions) {
    if (now - s.createdAt > 60 * 60 * 1000) {
      uploadSessions.delete(id);
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  }
}
async function processUploadSession(session, fields) {
  try {
    const data = await fs.promises.readFile(session.filePath);
    if (data.length !== session.size) throw new Error('Upload adhoora hai, dobara try karo');
    const file = { filename: session.filename, data };
    let meta;
    if (fields.redeploySlug) {
      meta = await redeployAppFromFile(String(fields.redeploySlug), file);
    } else {
      const name = String(fields.name || session.filename.replace(/\.[^.]+$/, '')).slice(0, 60);
      meta = await createAppRecord({
        name, env: envFromFields(fields), source: 'upload',
        sourceDetail: 'Upload: ' + session.filename,
        place: dir => placeUploadedFile(file, dir),
      });
      pushLog(meta.slug, 'Upload mil gaya: ' + session.filename + ' (' + Math.round(data.length / 1024) + ' KB)');
    }
    session.status = 'done';
    session.appSlug = meta.slug;
  } catch (e) {
    session.status = 'error';
    session.error = e.message;
  } finally {
    fs.rmSync(session.dir, { recursive: true, force: true });
  }
}


// ---------- file manager + code editor (path bandish ke saath) ----------
const PROTECTED_SEGMENTS = new Set(['node_modules', 'venv', '.git', '__pycache__']);
const EDITABLE_EXT = new Set(['.js','.mjs','.cjs','.py','.html','.htm','.css','.json','.txt','.md','.yml','.yaml','.toml','.ini','.cfg','.sh','.xml','.csv','.env.example']);
function isProtectedRel(rel) {
  const segs = String(rel || '').split('/').filter(Boolean);
  return segs.some(seg => PROTECTED_SEGMENTS.has(seg) || seg === '.env' || seg.startsWith('.env.'));
}
function safeCodePath(meta, relInput, opts = {}) {
  let rel = String(relInput || '').replace(/\\/g, '/').trim();
  if (rel.length > 500 || rel.includes('\0')) throw new Error('File ka rasta galat hai');
  if (rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) throw new Error('Bahar ka rasta allowed nahi');
  rel = rel.replace(/^\.\//, '').replace(/\/+$/, '');
  if (rel === '.') rel = '';
  const segs = rel ? rel.split('/') : [];
  if (segs.some(seg => seg === '..' || seg === '')) throw new Error('File ka rasta galat hai (.. allowed nahi)');
  if (isProtectedRel(rel)) throw new Error('Ye file/folder suraksha ke liye band hai (.env, node_modules, venv, .git)');
  const base = path.resolve(meta.workDir);
  const target = rel ? path.resolve(base, rel) : base;
  if (target !== base && !target.startsWith(base + path.sep)) throw new Error('App ke bahar ka rasta allowed nahi');
  // symlink se bahar nikalna roko: jo hissa maujood hai uska asli rasta check karo
  let probe = target;
  while (!fs.existsSync(probe) && probe !== base) probe = path.dirname(probe);
  try {
    const realBase = fs.realpathSync(base);
    const realProbe = fs.realpathSync(probe);
    if (realProbe !== realBase && !realProbe.startsWith(realBase + path.sep)) throw new Error('Symlink se bahar ka rasta allowed nahi');
    if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) throw new Error('Symlink file allowed nahi');
  } catch (e) {
    if (/allowed nahi/.test(e.message)) throw e;
    if (opts.mustExist) throw new Error('File nahi mili: ' + (rel || '/'));
  }
  if (opts.mustExist && !fs.existsSync(target)) throw new Error('File nahi mili: ' + (rel || '/'));
  return { rel, target, base };
}
function listCodeFiles(meta, relInput) {
  const { rel, target } = safeCodePath(meta, relInput, { mustExist: true });
  if (!fs.statSync(target).isDirectory()) throw new Error('Ye folder nahi hai');
  const entries = [];
  for (const e of fs.readdirSync(target, { withFileTypes: true })) {
    if (PROTECTED_SEGMENTS.has(e.name) || e.name === '.env' || e.name.startsWith('.env.')) continue;
    if (e.isSymbolicLink()) continue;
    const fp = path.join(target, e.name);
    let size = null, modifiedAt = null;
    try { const st = fs.statSync(fp); size = e.isFile() ? st.size : null; modifiedAt = st.mtimeMs; } catch (_) {}
    entries.push({
      name: e.name,
      path: rel ? rel + '/' + e.name : e.name,
      dir: e.isDirectory(),
      size, modifiedAt,
      editable: e.isFile() && size !== null && size <= MAX_EDITOR_BYTES &&
        (EDITABLE_EXT.has(path.extname(e.name).toLowerCase()) || !path.extname(e.name)),
    });
  }
  entries.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
  const parent = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
  return { path: rel, parent: rel ? parent : null, entries };
}
function readCodeFile(meta, relInput) {
  const { rel, target } = safeCodePath(meta, relInput, { mustExist: true });
  const st = fs.statSync(target);
  if (!st.isFile()) throw new Error('Ye file nahi hai');
  if (st.size > MAX_EDITOR_BYTES) throw new Error('File editor ke liye bahut badi hai (max 1 MB), Backup ZIP se lo');
  const buf = fs.readFileSync(target);
  if (buf.subarray(0, 8192).includes(0)) throw new Error('Ye binary file hai, editor me nahi khulegi');
  return { path: rel, size: st.size, modifiedAt: st.mtimeMs, content: buf.toString('utf8') };
}
function writeCodeFile(meta, relInput, content) {
  const { rel, target } = safeCodePath(meta, relInput);
  if (!rel) throw new Error('File ka naam chahiye');
  if (typeof content !== 'string') throw new Error('Code text chahiye');
  if (Buffer.byteLength(content, 'utf8') > MAX_EDITOR_BYTES) throw new Error('Code bahut bada hai (max 1 MB)');
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) throw new Error('Is naam ka folder pehle se hai');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  // parent banne ke baad symlink bandish dobara pakki karo
  safeCodePath(meta, rel);
  const tmp = target + '.rtf-tmp-' + process.pid;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, target);
  meta.codeSize = dirSize(meta.workDir); meta.updatedAt = Date.now();
  return { path: rel, size: Buffer.byteLength(content, 'utf8') };
}

// ---------- roz auto backup (list + download, secret bahar) ----------
function backupDir(slug) { return path.join(BACKUPS_DIR, slug); }
function listBackups(slug) {
  let names = [];
  try { names = fs.readdirSync(backupDir(slug)); } catch (e) { return []; }
  return names
    .filter(n => /^[a-z0-9-]+-\d{8}-\d{6}-\d+\.zip$/.test(n))
    .map(n => {
      let size = 0, at = 0;
      try { const st = fs.statSync(path.join(backupDir(slug), n)); size = st.size; at = st.mtimeMs; } catch (e) {}
      return { id: n, size, at };
    })
    .sort((a, b) => b.at - a.at);
}
function createBackup(meta, reason) {
  const dir = backupDir(meta.slug);
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date();
  const stamp = now.toISOString().slice(0, 10).replace(/-/g, '') + '-' +
    now.toISOString().slice(11, 19).replace(/:/g, '') + '-' + Date.now();
  const id = meta.slug + '-' + stamp + '.zip';
  const zip = makeBackupZip(meta);
  fs.writeFileSync(path.join(dir, id), zip, { mode: 0o600 });
  const all = listBackups(meta.slug);
  for (const old of all.slice(BACKUP_KEEP)) {
    try { fs.rmSync(path.join(dir, old.id), { force: true }); } catch (e) {}
  }
  meta.lastBackupAt = Date.now();
  addHistory(meta, 'backup', (reason === 'daily' ? 'Roz wala auto backup bana: ' : 'Backup bana: ') + id);
  saveMeta();
  pushLog(meta.slug, '⬇ Backup ZIP bana: ' + id + ' (' + Math.round(zip.length / 1024) + ' KB, secret/env shamil nahi)');
  return { id, size: zip.length, at: meta.lastBackupAt };
}
function runDailyBackups() {
  for (const meta of Object.values(apps)) {
    try {
      if (meta.dailyBackup === false) continue;
      if (!meta.workDir || !fs.existsSync(meta.workDir)) continue;
      if (Date.now() - (meta.lastBackupAt || 0) >= BACKUP_EVERY_MS) createBackup(meta, 'daily');
    } catch (e) {
      try { pushLog(meta.slug, 'Auto backup fail: ' + e.message); } catch (_) {}
      addAlert(meta.slug, 'backup', '⚠️ ' + meta.name + ' ka auto backup fail hua: ' + e.message);
    }
  }
}

// ---------- RAM limit par auto-restart ----------
function checkRamLimits() {
  for (const meta of Object.values(apps)) {
    const slug = meta.slug;
    try {
      const limitMB = Number(meta.ramLimitMB) || 0;
      if (!limitMB || meta.ramAutoRestart === false || meta.type === 'static' || meta.status !== 'running' || !meta.pid) {
        ramStrikes.delete(slug); continue;
      }
      if (Date.now() < (ramCooldownUntil.get(slug) || 0)) continue;
      const mem = processTreeStats(meta.pid).memoryBytes;
      if (!mem) continue;
      if (mem <= limitMB * 1024 * 1024) { ramStrikes.delete(slug); continue; }
      const strikes = (ramStrikes.get(slug) || 0) + 1;
      ramStrikes.set(slug, strikes);
      pushLog(slug, '🧠 RAM limit se upar: ' + Math.round(mem / 1048576) + ' MB / limit ' + limitMB + ' MB (' + strikes + '/2)');
      if (strikes < 2) continue;
      ramStrikes.delete(slug);
      ramCooldownUntil.set(slug, Date.now() + RAM_RESTART_COOLDOWN_MS);
      addHistory(meta, 'ram-restart', 'RAM ' + Math.round(mem / 1048576) + ' MB, limit ' + limitMB + ' MB — auto-restart');
      saveMeta();
      addAlert(slug, 'ram', '🧠 ' + meta.name + ' ki RAM limit (' + limitMB + ' MB) se upar gayi, auto-restart kiya');
      pushLog(slug, '🧠 RAM limit paar, auto-restart ho raha hai...');
      stopApp(slug);
      setTimeout(() => {
        if (!apps[slug]) return;
        const r = running.get(slug);
        if (r) { r.restarts = 0; r.stopping = false; }
        meta.restarts = 0;
        deployApp(slug).catch(e => pushLog(slug, e.message));
      }, 800);
    } catch (e) {}
  }
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = decodeURIComponent(url.pathname);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  if (!pathname.startsWith('/apps/')) res.setHeader('X-Frame-Options', 'DENY');
  try {
    // health (public)
    if (pathname === '/health') return sendJson(res, 200, { status: 'ok', app: 'rtf-host', version: 11, apps: Object.keys(apps).length });
    if (pathname === '/favicon.svg' || pathname === '/logo.svg' || pathname === '/favicon.ico') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' });
      return res.end(LOGO_SVG);
    }

    // hosted app proxy / static (public URL)
    const appMatch = pathname.match(/^\/apps\/([a-z0-9-]+)(\/.*)?$/);
    if (appMatch) {
      const slug = appMatch[1];
      const meta = apps[slug];
      if (!meta) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Ye app nahi mila'); }
      const rest = appMatch[2] || '/';
      try { recordVisit(meta, req, rest); } catch (e) {}
      if (meta.type === 'static') {
        let rel = rest === '/' ? (meta.indexFile || 'index.html') : rest.slice(1);
        const target = path.resolve(meta.workDir, rel);
        if (!target.startsWith(path.resolve(meta.workDir) + path.sep) && target !== path.resolve(meta.workDir)) {
          res.writeHead(403); return res.end('Mana hai');
        }
        let file = target;
        if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
        if (!fs.existsSync(file)) { // SPA fallback
          file = path.join(meta.workDir, meta.indexFile || 'index.html');
          if (!fs.existsSync(file)) { res.writeHead(404); return res.end('Page nahi mila'); }
        }
        res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
        return fs.createReadStream(file).pipe(res);
      }
      // node/python proxy
      if (meta.status !== 'running') {
        res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end('<h2>App abhi ' + meta.status + ' hai</h2><p>Thodi der me phir kholo. Bot hai to ye page zaroori nahi, bot Telegram par chal raha hoga.</p>');
      }
      const proxyReq = http.request({
        hostname: '127.0.0.1', port: meta.port, path: rest + url.search, method: req.method,
        headers: { ...req.headers, host: '127.0.0.1:' + meta.port, 'x-forwarded-for': req.socket.remoteAddress || '', 'x-forwarded-proto': 'https' },
      }, proxyRes => { res.writeHead(proxyRes.statusCode, proxyRes.headers); proxyRes.pipe(res); });
      proxyReq.on('error', () => { if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); } res.end('App jawab nahi de raha (bot polling mode me ho sakta hai, ye normal hai)'); });
      req.pipe(proxyReq);
      return;
    }

    // dashboard page
    if (pathname === '/' || pathname === '/index.html') {
      const file = path.join(PUBLIC_DIR, 'index.html');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return fs.createReadStream(file).pipe(res);
    }

    // login
    if (pathname === '/api/login' && req.method === 'POST') {
      const ip = req.socket.remoteAddress || '?';
      if (loginBlocked(ip)) return sendJson(res, 429, { error: 'Bahut galat koshish, 10 minute ruko' });
      const body = JSON.parse((await readBody(req, 10000)).toString() || '{}');
      if (!timingEq(body.password || '', HOST_PASSWORD)) {
        const r = loginFails.get(ip) || { count: 0, at: Date.now() };
        r.count++; r.at = Date.now(); loginFails.set(ip, r);
        return sendJson(res, 401, { error: 'Password galat hai' });
      }
      loginFails.delete(ip);
      res.setHeader('Set-Cookie', 'rtfhost=' + encodeURIComponent(makeSession()) + '; HttpOnly; Path=/; SameSite=Lax; Max-Age=' + 7 * 24 * 3600);
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/logout' && req.method === 'POST') {
      res.setHeader('Set-Cookie', 'rtfhost=; HttpOnly; Path=/; Max-Age=0');
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/me') return sendJson(res, 200, { loggedIn: checkSession(req) });

    // iske baad sab password ke peeche
    if (pathname.startsWith('/api/')) {
      if (!checkSession(req)) return sendJson(res, 401, { error: 'Pehle password se login karo' });

      if (pathname === '/api/stats' && req.method === 'GET') return sendJson(res, 200, serverStats());
      if (pathname === '/api/apps' && req.method === 'GET') {
        const q = (url.searchParams.get('q') || '').toLowerCase();
        const status = url.searchParams.get('status') || '';
        const type = url.searchParams.get('type') || '';
        let list = Object.values(apps).map(publicMeta);
        if (q) list = list.filter(a => (a.name + ' ' + a.slug + ' ' + a.type).toLowerCase().includes(q));
        if (status) list = list.filter(a => a.status === status);
        if (type) list = list.filter(a => a.type === type);
        return sendJson(res, 200, { apps: list.sort((a, b) => b.createdAt - a.createdAt) });
      }

      // upload + deploy
      if (pathname === '/api/apps' && req.method === 'POST') {
        const body = await readBody(req, MAX_UPLOAD + 1024 * 1024);
        const { fields, files } = parseMultipart(body, req.headers['content-type'] || '');
        const file = files.file;
        if (!file || !file.data.length) return sendJson(res, 400, { error: 'ZIP ya code file chuno' });
        const name = (fields.name || file.filename.replace(/\.[^.]+$/, '')).slice(0, 60);
        let meta;
        try {
          meta = await createAppRecord({
            name, env: envFromFields(fields), source: 'upload',
            sourceDetail: 'Upload: ' + file.filename,
            place: dir => placeUploadedFile(file, dir),
          });
        } catch (e) { return sendJson(res, 400, { error: e.message }); }
        pushLog(meta.slug, 'Upload mil gaya: ' + file.filename + ' (' + Math.round(file.data.length / 1024) + ' KB)');
        return sendJson(res, 201, { app: publicMeta(meta) });
      }

      // ---- chunked upload (badi ZIP / slow net ke liye) ----
      if (pathname === '/api/uploads' && req.method === 'POST') {
        cleanupUploadSessions();
        const body = JSON.parse((await readBody(req, 50000)).toString() || '{}');
        const filename = path.basename(String(body.filename || ''));
        const size = Number(body.size);
        if (!filename || !/\.(zip|html|htm|js|py|json|txt|css)$/i.test(filename)) {
          return sendJson(res, 400, { error: 'Sirf .zip, .html, .js, .py file chalegi' });
        }
        if (!Number.isFinite(size) || size <= 0) return sendJson(res, 400, { error: 'File khali hai' });
        if (size > MAX_UPLOAD) {
          return sendJson(res, 413, { error: 'File bahut badi hai: ' + Math.round(size / 1048576) + ' MB (max ' + Math.round(MAX_UPLOAD / 1048576) + ' MB). ZIP me node_modules ho to use hata kar bhejo, package khud install ho jayenge.' });
        }
        const id = crypto.randomBytes(16).toString('hex');
        const dir = path.join(UPLOADS_DIR, id);
        fs.mkdirSync(dir, { recursive: true });
        const filePath = path.join(dir, 'data.part');
        fs.writeFileSync(filePath, '');
        uploadSessions.set(id, {
          id, filename, size, dir, filePath, createdAt: Date.now(),
          chunks: Math.ceil(size / UPLOAD_CHUNK), received: new Set(),
          status: 'uploading', appSlug: null, error: null,
        });
        return sendJson(res, 201, { uploadId: id, chunkSize: UPLOAD_CHUNK, chunks: Math.ceil(size / UPLOAD_CHUNK) });
      }
      const upMatch = pathname.match(/^\/api\/uploads\/([a-f0-9]{32})\/(chunk|complete|status)$/);
      if (upMatch) {
        const session = uploadSessions.get(upMatch[1]);
        if (!session) return sendJson(res, 404, { error: 'Upload session nahi mila, dobara shuru karo' });
        if (upMatch[2] === 'chunk' && req.method === 'POST') {
          if (session.status !== 'uploading') return sendJson(res, 400, { error: 'Ye upload band ho chuka hai, dobara shuru karo' });
          const index = Number(url.searchParams.get('index'));
          if (!Number.isInteger(index) || index < 0 || index >= session.chunks) {
            return sendJson(res, 400, { error: 'Chunk number galat hai' });
          }
          const body = await readBody(req, UPLOAD_CHUNK);
          const want = Math.min(UPLOAD_CHUNK, session.size - index * UPLOAD_CHUNK);
          if (body.length !== want) return sendJson(res, 400, { error: 'Chunk adhoora aaya, dobara bhejo' });
          const fh = await fs.promises.open(session.filePath, 'r+');
          try { await fh.write(body, 0, body.length, index * UPLOAD_CHUNK); } finally { await fh.close(); }
          session.received.add(index);
          return sendJson(res, 200, { ok: true, received: session.received.size, chunks: session.chunks });
        }
        if (upMatch[2] === 'complete' && req.method === 'POST') {
          if (session.status === 'processing') return sendJson(res, 202, { status: 'processing' });
          if (session.status !== 'uploading') return sendJson(res, 400, { error: 'Ye upload band ho chuka hai, dobara shuru karo' });
          if (session.received.size !== session.chunks) {
            return sendJson(res, 400, { error: 'Upload adhoora hai (' + session.received.size + '/' + session.chunks + ' tukde aaye), dobara try karo' });
          }
          const fields = JSON.parse((await readBody(req, 50000)).toString() || '{}');
          if (fields.redeploySlug && !apps[String(fields.redeploySlug)]) {
            return sendJson(res, 404, { error: 'App nahi mila' });
          }
          session.status = 'processing';
          // ZIP kholna background me: client status poochta rahega, isliye
          // lambi processing par proxy/connection timeout nahi hoga.
          processUploadSession(session, fields).catch(e => {
            session.status = 'error'; session.error = e.message;
          });
          return sendJson(res, 202, { status: 'processing' });
        }
        if (upMatch[2] === 'status' && req.method === 'GET') {
          const out = { status: session.status, received: session.received.size, chunks: session.chunks };
          if (session.status === 'done' && session.appSlug && apps[session.appSlug]) out.app = publicMeta(apps[session.appSlug]);
          if (session.status === 'error') out.error = session.error || 'Upload fail ho gaya';
          return sendJson(res, 200, out);
        }
      }

      // one-click templates
      if (pathname === '/api/templates' && req.method === 'GET') {
        return sendJson(res, 200, { templates: Object.entries(TEMPLATES).map(([id, t]) => ({ id, name: t.name, icon: t.icon, type: t.type, desc: t.desc })) });
      }
      const tplMatch = pathname.match(/^\/api\/templates\/([a-z-]+)$/);
      if (tplMatch && req.method === 'POST') {
        const template = TEMPLATES[tplMatch[1]];
        if (!template) return sendJson(res, 404, { error: 'Template nahi mila' });
        const body = JSON.parse((await readBody(req, 50000)).toString() || '{}');
        const name = String(body.name || template.name).slice(0, 60);
        let meta;
        try {
          meta = await createAppRecord({
            name, env: envFromFields(body), source: 'template',
            sourceDetail: 'Template: ' + template.name,
            place: dir => { fs.mkdirSync(dir, { recursive: true }); writeTemplateFiles(template, dir); },
          });
        } catch (e) { return sendJson(res, 400, { error: e.message }); }
        pushLog(meta.slug, template.icon + ' ' + template.name + ' template se app bana');
        return sendJson(res, 201, { app: publicMeta(meta) });
      }

      // GitHub URL se import
      if (pathname === '/api/import/github' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 50000)).toString() || '{}');
        let parsed;
        try { parsed = parseGithubUrl(body.url); }
        catch (e) { return sendJson(res, 400, { error: e.message }); }
        let dl;
        try { dl = await downloadGithubZip(parsed.owner, parsed.repo, parsed.branch); }
        catch (e) { return sendJson(res, 400, { error: e.message }); }
        const name = String(body.name || parsed.repo).slice(0, 60);
        let meta;
        try {
          meta = await createAppRecord({
            name, env: envFromFields(body), source: 'github',
            sourceDetail: 'GitHub: ' + parsed.owner + '/' + parsed.repo + ' (' + dl.branch + ')',
            place: async dir => { fs.mkdirSync(dir, { recursive: true }); await extractZipAsync(dl.buffer, dir); },
          });
        } catch (e) { return sendJson(res, 400, { error: e.message }); }
        pushLog(meta.slug, 'GitHub se import hua: ' + parsed.owner + '/' + parsed.repo + ' branch ' + dl.branch + ' (' + Math.round(dl.buffer.length / 1024) + ' KB)');
        return sendJson(res, 201, { app: publicMeta(meta) });
      }


      // crash / RAM alerts
      if (pathname === '/api/alerts' && req.method === 'GET') {
        return sendJson(res, 200, { alerts: alerts.slice(0, 100), unread: alerts.filter(a => !a.read).length });
      }
      if (pathname === '/api/alerts/read' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 10000)).toString() || '{}');
        let changed = 0;
        for (const a of alerts) {
          if (!a.read && (!body.id || a.id === body.id)) { a.read = true; changed++; }
        }
        saveAlerts();
        return sendJson(res, 200, { ok: true, changed, unread: alerts.filter(a => !a.read).length });
      }

      // ---- v6: file manager / editor / settings / backups / analytics ----
      const v6 = pathname.match(/^\/api\/apps\/([a-z0-9-]+)\/(files|file|settings|backups|analytics)(?:\/(.+))?$/);
      if (v6) {
        const slug = v6[1], kind = v6[2], sub = v6[3] ? decodeURIComponent(v6[3]) : '';
        const meta = apps[slug];
        if (!meta) return sendJson(res, 404, { error: 'App nahi mila' });
        try {
          if (kind === 'analytics' && req.method === 'GET') {
            return sendJson(res, 200, { analytics: analyticsSummary(meta) });
          }
          if (kind === 'settings' && req.method === 'GET') {
            return sendJson(res, 200, { settings: appSettings(meta) });
          }
          if (kind === 'settings' && req.method === 'POST') {
            const body = JSON.parse((await readBody(req, 10000)).toString() || '{}');
            if (body.ramLimitMB !== undefined) {
              const n = Number(body.ramLimitMB);
              if (!Number.isFinite(n) || n < 0 || n > 8192) return sendJson(res, 400, { error: 'RAM limit 0 se 8192 MB ke beech rakho (0 = band)' });
              meta.ramLimitMB = Math.round(n);
            }
            if (body.ramAutoRestart !== undefined) meta.ramAutoRestart = !!body.ramAutoRestart;
            if (body.dailyBackup !== undefined) meta.dailyBackup = !!body.dailyBackup;
            if (body.alertsEnabled !== undefined) meta.alertsEnabled = !!body.alertsEnabled;
            meta.updatedAt = Date.now();
            addHistory(meta, 'settings', 'Setting badli: RAM limit ' + (meta.ramLimitMB ? meta.ramLimitMB + ' MB' : 'band') +
              ', roz backup ' + (meta.dailyBackup === false ? 'band' : 'chalu') +
              ', alert ' + (meta.alertsEnabled === false ? 'band' : 'chalu'));
            saveMeta();
            pushLog(slug, '⚙️ Setting badli: RAM limit ' + (meta.ramLimitMB ? meta.ramLimitMB + ' MB' : 'band'));
            return sendJson(res, 200, { ok: true, settings: appSettings(meta) });
          }
          if (kind === 'files' && !sub && req.method === 'GET') {
            return sendJson(res, 200, listCodeFiles(meta, url.searchParams.get('path') || ''));
          }
          if (kind === 'files' && sub === 'download' && req.method === 'GET') {
            const { rel, target } = safeCodePath(meta, url.searchParams.get('path') || '', { mustExist: true });
            const st = fs.statSync(target);
            if (!st.isFile()) return sendJson(res, 400, { error: 'Ye file nahi hai' });
            if (st.size > MAX_UPLOAD) return sendJson(res, 400, { error: 'File download ke liye bahut badi hai' });
            res.writeHead(200, {
              'Content-Type': 'application/octet-stream',
              'Content-Disposition': 'attachment; filename="' + path.basename(rel).replace(/"/g, '') + '"',
              'Content-Length': st.size, 'Cache-Control': 'no-store',
            });
            return fs.createReadStream(target).pipe(res);
          }
          if (kind === 'files' && sub === 'new' && req.method === 'POST') {
            const body = JSON.parse((await readBody(req, MAX_EDITOR_BYTES + 10000)).toString() || '{}');
            const { rel, target } = safeCodePath(meta, body.path || '');
            if (!rel) return sendJson(res, 400, { error: 'Naam chahiye' });
            if (fs.existsSync(target)) return sendJson(res, 400, { error: 'Is naam ki file/folder pehle se hai' });
            if (body.type === 'folder') fs.mkdirSync(target, { recursive: true });
            else {
              fs.mkdirSync(path.dirname(target), { recursive: true });
              safeCodePath(meta, rel);
              fs.writeFileSync(target, typeof body.content === 'string' ? body.content.slice(0, MAX_EDITOR_BYTES) : '');
            }
            meta.codeSize = dirSize(meta.workDir); meta.updatedAt = Date.now();
            addHistory(meta, 'file', 'Nayi ' + (body.type === 'folder' ? 'folder' : 'file') + ' bani: ' + rel); saveMeta();
            return sendJson(res, 201, { ok: true, path: rel });
          }
          if (kind === 'files' && sub === 'delete' && req.method === 'POST') {
            const body = JSON.parse((await readBody(req, 10000)).toString() || '{}');
            const { rel, target } = safeCodePath(meta, body.path || '', { mustExist: true });
            if (!rel) return sendJson(res, 400, { error: 'Poora code delete nahi hoga, app delete karo' });
            fs.rmSync(target, { recursive: true, force: false });
            meta.codeSize = dirSize(meta.workDir); meta.updatedAt = Date.now();
            addHistory(meta, 'file', 'Delete hua: ' + rel); saveMeta();
            pushLog(slug, '🗑 File delete hui: ' + rel);
            return sendJson(res, 200, { ok: true, path: rel });
          }
          if (kind === 'files' && sub === 'rename' && req.method === 'POST') {
            const body = JSON.parse((await readBody(req, 10000)).toString() || '{}');
            const from = safeCodePath(meta, body.from || '', { mustExist: true });
            const to = safeCodePath(meta, body.to || '');
            if (!from.rel || !to.rel) return sendJson(res, 400, { error: 'Purana aur naya naam dono chahiye' });
            if (fs.existsSync(to.target)) return sendJson(res, 400, { error: 'Naye naam ki file pehle se hai' });
            fs.mkdirSync(path.dirname(to.target), { recursive: true });
            safeCodePath(meta, to.rel);
            fs.renameSync(from.target, to.target);
            meta.updatedAt = Date.now();
            addHistory(meta, 'file', 'Naam badla: ' + from.rel + ' → ' + to.rel); saveMeta();
            return sendJson(res, 200, { ok: true, from: from.rel, to: to.rel });
          }
          if (kind === 'file' && req.method === 'GET') {
            return sendJson(res, 200, readCodeFile(meta, url.searchParams.get('path') || ''));
          }
          if (kind === 'file' && req.method === 'POST') {
            const body = JSON.parse((await readBody(req, MAX_EDITOR_BYTES + 50000)).toString() || '{}');
            const saved = writeCodeFile(meta, body.path || '', body.content);
            addHistory(meta, 'editor', 'Editor se save hua: ' + saved.path + (body.restart ? ' + restart' : ''));
            saveMeta();
            pushLog(slug, '✏️ Editor se save hua: ' + saved.path + ' (' + Math.round(saved.size / 1024) + ' KB)');
            if (body.restart && meta.type !== 'static') {
              stopApp(slug);
              setTimeout(() => {
                const r = running.get(slug);
                if (r) { r.restarts = 0; r.stopping = false; }
                meta.restarts = 0;
                deployApp(slug).catch(e => pushLog(slug, e.message));
              }, 800);
            }
            return sendJson(res, 200, { ok: true, ...saved, app: publicMeta(meta) });
          }
          if (kind === 'backups' && !sub && req.method === 'GET') {
            return sendJson(res, 200, { backups: listBackups(slug), lastBackupAt: meta.lastBackupAt || null, keep: BACKUP_KEEP });
          }
          if (kind === 'backups' && !sub && req.method === 'POST') {
            const made = createBackup(meta, 'manual');
            return sendJson(res, 201, { ok: true, backup: made, backups: listBackups(slug) });
          }
          if (kind === 'backups' && sub && req.method === 'GET') {
            if (!/^[a-z0-9-]+-\d{8}-\d{6}-\d+\.zip$/.test(sub) || !sub.startsWith(slug + '-')) {
              return sendJson(res, 400, { error: 'Backup naam galat hai' });
            }
            const fp = path.join(backupDir(slug), sub);
            if (!fs.existsSync(fp)) return sendJson(res, 404, { error: 'Backup nahi mila' });
            const st = fs.statSync(fp);
            res.writeHead(200, {
              'Content-Type': 'application/zip',
              'Content-Disposition': 'attachment; filename="' + sub + '"',
              'Content-Length': st.size, 'Cache-Control': 'no-store',
            });
            return fs.createReadStream(fp).pipe(res);
          }
          if (kind === 'backups' && sub && req.method === 'DELETE') {
            if (!/^[a-z0-9-]+-\d{8}-\d{6}-\d+\.zip$/.test(sub) || !sub.startsWith(slug + '-')) {
              return sendJson(res, 400, { error: 'Backup naam galat hai' });
            }
            fs.rmSync(path.join(backupDir(slug), sub), { force: true });
            addHistory(meta, 'backup', 'Backup delete hua: ' + sub); saveMeta();
            return sendJson(res, 200, { ok: true, backups: listBackups(slug) });
          }
        } catch (e) {
          return sendJson(res, 400, { error: e.message });
        }
        return sendJson(res, 404, { error: 'Rasta nahi mila' });
      }

      const m = pathname.match(/^\/api\/apps\/([a-z0-9-]+)(?:\/(start|stop|restart|logs|env|redeploy|backup|diagnosis))?$/);
      if (m) {
        const slug = m[1], action = m[2];
        const meta = apps[slug];
        if (!meta) return sendJson(res, 404, { error: 'App nahi mila' });

        if (!action && req.method === 'GET') {
          return sendJson(res, 200, { app: publicMeta(meta) });
        }
        if (!action && req.method === 'DELETE') {
          stopApp(slug);
          delete apps[slug]; saveMeta();
          setTimeout(() => { fs.rmSync(appDir(slug), { recursive: true, force: true }); fs.rmSync(backupDir(slug), { recursive: true, force: true }); }, 500);
          logBuffers.delete(slug); diagCache.delete(slug);
          return sendJson(res, 200, { ok: true });
        }
        if (action === 'start' && req.method === 'POST') {
          const rec = running.get(slug);
          if (rec) { rec.restarts = 0; rec.stopping = false; }
          meta.restarts = 0;
          addHistory(meta, 'start', 'Start dabaya gaya'); saveMeta();
          deployApp(slug).catch(e => pushLog(slug, e.message));
          return sendJson(res, 200, { ok: true });
        }
        if (action === 'stop' && req.method === 'POST') { addHistory(meta, 'stop', 'Stop dabaya gaya'); stopApp(slug); saveMeta(); return sendJson(res, 200, { ok: true }); }
        if (action === 'restart' && req.method === 'POST') {
          addHistory(meta, 'restart', 'Restart dabaya gaya'); saveMeta();
          stopApp(slug);
          setTimeout(() => { const r = running.get(slug); if (r) { r.restarts = 0; r.stopping = false; } meta.restarts = 0; deployApp(slug).catch(e => pushLog(slug, e.message)); }, 800);
          return sendJson(res, 200, { ok: true });
        }
        if (action === 'env' && req.method === 'GET') {
          // value kabhi wapas nahi, sirf key ke naam
          return sendJson(res, 200, { envKeys: Object.keys(meta.env || {}).sort() });
        }
        if (action === 'env' && req.method === 'POST') {
          const body = JSON.parse((await readBody(req, 50000)).toString() || '{}');
          const env = parseEnvText(body.env || '');
          if (body.set && typeof body.set === 'object') {
            for (const [k, v] of Object.entries(body.set)) {
              if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && String(v).length <= 4000) env[k] = String(v);
            }
          }
          if (body.tokenName && body.tokenValue) {
            const key = String(body.tokenName).trim();
            if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) env[key] = String(body.tokenValue);
          }
          meta.env = { ...(meta.env || {}), ...env };
          const removed = [];
          if (Array.isArray(body.delete)) {
            for (const k of body.delete) if (k in meta.env) { delete meta.env[k]; removed.push(k); }
          }
          if (Object.keys(meta.env).length > 100) return sendJson(res, 400, { error: 'Env setting bahut zyada hai (max 100)' });
          meta.updatedAt = Date.now();
          saveMeta();
          addHistory(meta, 'env', 'Env badla: ' + (Object.keys(env).join(', ') || '—') + (removed.length ? ' | hataya: ' + removed.join(', ') : ''));
          saveMeta();
          pushLog(slug, 'Env setting badli: ' + (Object.keys(env).join(', ') || '—') + (removed.length ? ' | hataya: ' + removed.join(', ') : '') + ' (value chhupi hai)');
          if (body.restart) {
            stopApp(slug);
            setTimeout(() => { const r = running.get(slug); if (r) { r.restarts = 0; r.stopping = false; } deployApp(slug).catch(e => pushLog(slug, e.message)); }, 800);
          }
          return sendJson(res, 200, { ok: true, envKeys: Object.keys(meta.env).sort() });
        }
        if (action === 'backup' && req.method === 'GET') {
          const zip = makeBackupZip(meta);
          addHistory(meta, 'backup', 'Backup ZIP download hua'); saveMeta();
          pushLog(slug, 'Backup ZIP download hua (' + Math.round(zip.length / 1024) + ' KB, secret/env shamil nahi)');
          res.writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-Disposition': 'attachment; filename="' + slug + '-backup.zip"',
            'Content-Length': zip.length, 'Cache-Control': 'no-store',
          });
          return res.end(zip);
        }
        if (action === 'redeploy' && req.method === 'POST') {
          const body = await readBody(req, MAX_UPLOAD + 1024 * 1024);
          const { files } = parseMultipart(body, req.headers['content-type'] || '');
          const file = files.file;
          if (!file || !file.data.length) return sendJson(res, 400, { error: 'Nayi ZIP ya code file chuno' });
          try {
            const updated = await redeployAppFromFile(slug, file);
            return sendJson(res, 200, { ok: true, app: publicMeta(updated) });
          } catch (e) {
            const code = /purana code wapas rakha/.test(e.message) ? 500 : 400;
            return sendJson(res, code, { error: e.message });
          }
        }
        if (action === 'diagnosis' && req.method === 'GET') {
          const pm = publicMeta(meta);
          return sendJson(res, 200, { diagnosis: pm.diagnosis, hasError: pm.hasError, hasWarning: pm.hasWarning, status: meta.status });
        }
        if (action === 'logs' && req.method === 'GET') {
          const q = (url.searchParams.get('q') || '').toLowerCase();
          let lines = logBuffers.get(slug) || [];
          if (!lines.length) {
            try { lines = fs.readFileSync(path.join(appDir(slug), 'app.log'), 'utf8').split('\n').filter(Boolean).slice(-MAX_LOG_LINES); } catch (e) {}
          }
          if (q) lines = lines.filter(l => l.toLowerCase().includes(q));
          if (url.searchParams.get('download') === '1') {
            const text = lines.join('\n') + '\n';
            res.writeHead(200, {
              'Content-Type': 'text/plain; charset=utf-8',
              'Content-Disposition': 'attachment; filename="' + slug + '-logs.txt"',
              'Cache-Control': 'no-store',
            });
            return res.end(text);
          }
          if (url.searchParams.get('stream') === '1') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
            for (const line of lines) res.write('data: ' + JSON.stringify(line) + '\n\n');
            let set = logListeners.get(slug);
            if (!set) { set = new Set(); logListeners.set(slug, set); }
            set.add(res);
            const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) {} }, 25000);
            req.on('close', () => { clearInterval(ping); set.delete(res); });
            return;
          }
          const pm = publicMeta(meta);
          return sendJson(res, 200, { logs: lines, diagnosis: pm.diagnosis, hasError: pm.hasError, hasWarning: pm.hasWarning });
        }
      }
      return sendJson(res, 404, { error: 'Rasta nahi mila' });
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Page nahi mila');
  } catch (e) {
    if (!res.headersSent) sendJson(res, e.statusCode || 500, { error: e.message });
    else try { res.end(); } catch (_) {}
  }
});

sampleMetrics();
setInterval(sampleMetrics, 5000).unref();
setInterval(checkRamLimits, Math.max(250, RAM_CHECK_MS)).unref();
setTimeout(runDailyBackups, Math.min(BACKUP_CHECK_MS, 30000)).unref();
setInterval(runDailyBackups, Math.max(250, BACKUP_CHECK_MS)).unref();
// Node ka default requestTimeout 5 minute hai: slow net par badi ZIP ka ek
// hi upload isse lamba chale to server connection kaat deta tha aur client ko
// "Upload fail, net check karo" milta tha. Chunked upload ke har tukde ke liye
// ye kaafi hai, phir bhi purane ek-request wale raste ke liye limit badha do.
server.requestTimeout = 30 * 60 * 1000;
server.headersTimeout = 2 * 60 * 1000;
server.listen(PORT, () => {
  console.log('RTF Host chal raha hai: http://localhost:' + PORT);
  // pehle se bane app wapas chalao
  for (const meta of Object.values(apps)) {
    if (['running','restarting','installing','crashed'].includes(meta.status)) {
      pushLog(meta.slug, 'Server restart ke baad app wapas chalu ho raha hai');
      deployApp(meta.slug).catch(e => pushLog(meta.slug, e.message));
    }
  }
});
process.on('SIGTERM', () => { for (const slug of running.keys()) stopApp(slug); process.exit(0); });
process.on('SIGINT', () => { for (const slug of running.keys()) stopApp(slug); process.exit(0); });
