// RTF Host test: static + node + python upload, proxy, logs, stop/restart, zip-slip
'use strict';
const { spawn, execSync } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 3199;
const BASE = 'http://127.0.0.1:' + PORT;
let cookie = '';
let passed = 0, failed = 0;
function ok(cond, name) {
  if (cond) { passed++; console.log('PASS', name); }
  else { failed++; console.log('FAIL', name); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function req(p, opts = {}) {
  const r = await fetch(BASE + p, { ...opts, headers: { ...(opts.headers || {}), cookie } });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch (e) {}
  return { status: r.status, text, json, headers: r.headers };
}
function makeZip(files, zipPath) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtfhost-'));
  for (const [name, content] of Object.entries(files)) {
    const fp = path.join(dir, name);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, content);
  }
  execSync('python3 -c "import zipfile,os,sys; z=zipfile.ZipFile(sys.argv[2],\'w\'); [z.write(os.path.join(r,f), os.path.relpath(os.path.join(r,f), sys.argv[1])) for r,_,fs in os.walk(sys.argv[1]) for f in fs]; z.close()" ' + dir + ' ' + zipPath);
  return fs.readFileSync(zipPath);
}
async function upload(name, filename, data, extra = {}) {
  const fd = new FormData();
  fd.append('name', name);
  fd.append('file', new Blob([data]), filename);
  for (const [k, v] of Object.entries(extra)) fd.append(k, v);
  return req('/api/apps', { method: 'POST', body: fd });
}
async function waitStatus(slug, want, timeout = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const d = await req('/api/apps');
    const app = d.json.apps.find(a => a.slug === slug);
    if (app && app.status === want) return app;
    await sleep(500);
  }
  return null;
}

(async () => {
  // GitHub import test ke liye nakli codeload server (asli GitHub ko nahi chhedata)
  const ghZip = makeZip({ 'repo-main/index.html': '<h1>GitHub Import OK</h1>' }, '/tmp/rtf-gh.zip');
  const ghServer = http.createServer((q, r) => {
    if (q.url.includes('/zip/refs/heads/main')) { r.writeHead(200, { 'Content-Type': 'application/zip' }); r.end(ghZip); }
    else { r.writeHead(404); r.end('nahi mila'); }
  });
  await new Promise(r => ghServer.listen(3299, '127.0.0.1', r));
  const server = spawn('node', ['server.js'], {
    cwd: __dirname,
    env: { ...process.env, PORT: String(PORT), HOST_PASSWORD: 'testpass123', APP_PORT_START: '4199', RTF_GITHUB_CODELOAD_BASE: 'http://127.0.0.1:3299', RAM_CHECK_MS: '400', BACKUP_CHECK_MS: '700', BACKUP_EVERY_MS: '1500', BACKUP_KEEP: '3' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', d => process.stdout.write('[server] ' + d));
  server.stderr.on('data', d => process.stdout.write('[server-err] ' + d));
  const slugs = [];
  try {
    for (let i = 0; i < 40; i++) { try { const h = await req('/health'); if (h.json && h.json.status === 'ok') break; } catch (e) {} await sleep(300); }
    ok((await req('/health')).json.app === 'rtf-host', 'health ok');
    // v7 regression: page script me $ pehle define ho, warna login form blank reh jata hai
    const homePage = await req("/");
    const dollarDef = homePage.text.indexOf('const $=id=>');
    const alertListener = homePage.text.indexOf("$('alertModal').addEventListener");
    ok(homePage.status === 200 && homePage.text.includes('id="loginBox"'), 'login form page me hai');
    ok(dollarDef >= 0 && alertListener > dollarDef, '$ define pehle, alertModal listener baad me (blank page bug nahi)');
    ok((homePage.text.match(/const \$=id=>/g) || []).length === 1, '$ sirf ek baar define');
    ok((await req('/api/apps')).status === 401, 'bina login apps band');
    ok((await req('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'galat' }) })).status === 401, 'galat password reject');
    const login = await req('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'testpass123' }) });
    cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    ok(login.status === 200 && cookie.includes('rtfhost='), 'sahi password login');

    // static site
    const staticZip = makeZip({ 'index.html': '<h1>Hello Static RTF</h1>' }, '/tmp/rtf-static.zip');
    const s = await upload('Test Static', 'site.zip', staticZip);
    ok(s.status === 201 && s.json.app.type === 'static', 'static detect + upload');
    slugs.push(s.json.app.slug);
    ok(!!await waitStatus(s.json.app.slug, 'running'), 'static running');
    const page = await req('/apps/' + s.json.app.slug + '/');
    ok(page.text.includes('Hello Static RTF'), 'static URL par page khula');

    // node bot/site with env token
    const nodeZip = makeZip({
      'package.json': JSON.stringify({ name: 't', scripts: { start: 'node index.js' } }),
      'index.js': "const http=require('http');console.log('Node app start, token hai:', !!process.env.BOT_TOKEN);http.createServer((q,r)=>r.end('Node OK token='+(process.env.BOT_TOKEN?'hai':'nahi'))).listen(process.env.PORT,'127.0.0.1');",
    }, '/tmp/rtf-node.zip');
    const n = await upload('Test Node', 'bot.zip', nodeZip, { tokenName: 'BOT_TOKEN', tokenValue: 'secret-token-xyz' });
    ok(n.status === 201 && n.json.app.type === 'node', 'node detect + upload');
    ok(!JSON.stringify(n.json).includes('secret-token-xyz'), 'token API me wapas nahi dikha');
    slugs.push(n.json.app.slug);
    ok(!!await waitStatus(n.json.app.slug, 'running', 60000), 'node install + running');
    await sleep(800);
    const np = await req('/apps/' + n.json.app.slug + '/');
    ok(np.text.includes('Node OK token=hai'), 'node proxy URL + env token mila');
    const logs = await req('/api/apps/' + n.json.app.slug + '/logs');
    ok(logs.json.logs.join('\n').includes('Node app start'), 'logs dikhe');

    // stop + restart
    await req('/api/apps/' + n.json.app.slug + '/stop', { method: 'POST' });
    ok(!!await waitStatus(n.json.app.slug, 'stopped', 10000), 'stop kaam kiya');
    await req('/api/apps/' + n.json.app.slug + '/restart', { method: 'POST' });
    ok(!!await waitStatus(n.json.app.slug, 'running', 60000), 'restart kaam kiya');

    // python bot
    const pyZip = makeZip({ 'main.py': "import time\nprint('Python bot start', flush=True)\nwhile True: time.sleep(5)\n" }, '/tmp/rtf-py.zip');
    const p = await upload('Test Python', 'pybot.zip', pyZip);
    ok(p.status === 201 && p.json.app.type === 'python', 'python detect + upload');
    slugs.push(p.json.app.slug);
    ok(!!await waitStatus(p.json.app.slug, 'running', 30000), 'python running');
    await sleep(800);
    const plogs = await req('/api/apps/' + p.json.app.slug + '/logs');
    ok(plogs.json.logs.join('\n').includes('Python bot start'), 'python logs dikhe');

    // single file, naam kuch bhi ho: "index (1).js" -> Node, "mera bot.py" -> Python, "page (2).html" -> static
    const sj = await upload('Single JS', 'index (1).js',
      "const http=require('http');console.log('Single JS start');http.createServer((q,r)=>r.end('Single JS OK')).listen(process.env.PORT,'127.0.0.1');");
    ok(sj.status === 201 && sj.json.app.type === 'node', 'single "index (1).js" node detect');
    if (sj.json && sj.json.app) {
      slugs.push(sj.json.app.slug);
      ok(!!await waitStatus(sj.json.app.slug, 'running', 30000), 'single js running');
      await sleep(800);
      ok((await req('/apps/' + sj.json.app.slug + '/')).text.includes('Single JS OK'), 'single js URL khula');
      ok(fs.existsSync(path.join(__dirname, 'data', 'apps', sj.json.app.slug, 'code', 'index.js')), 'single js andar index.js naam se rakha');
    }
    const sp = await upload('Single PY', 'mera bot (3).py',
      "import time\nprint('Single Python start', flush=True)\nwhile True: time.sleep(5)\n");
    ok(sp.status === 201 && sp.json.app.type === 'python', 'single "mera bot (3).py" python detect');
    if (sp.json && sp.json.app) {
      slugs.push(sp.json.app.slug);
      ok(!!await waitStatus(sp.json.app.slug, 'running', 30000), 'single py running');
      await sleep(800);
      ok((await req('/api/apps/' + sp.json.app.slug + '/logs')).json.logs.join('\n').includes('Single Python start'), 'single py logs dikhe');
      ok(fs.existsSync(path.join(__dirname, 'data', 'apps', sp.json.app.slug, 'code', 'main.py')), 'single py andar main.py naam se rakha');
    }
    const sh = await upload('Single HTML', 'page (2).html', '<h1>Single HTML OK</h1>');
    ok(sh.status === 201 && sh.json.app.type === 'static', 'single "page (2).html" static detect');
    if (sh.json && sh.json.app) {
      slugs.push(sh.json.app.slug);
      ok(!!await waitStatus(sh.json.app.slug, 'running', 30000), 'single html running');
      ok((await req('/apps/' + sh.json.app.slug + '/')).text.includes('Single HTML OK'), 'single html URL khula');
      ok(fs.existsSync(path.join(__dirname, 'data', 'apps', sh.json.app.slug, 'code', 'index.html')), 'single html andar index.html naam se rakha');
    }


    // single .js bina package.json, express require -> khud pehchan + npm install
    const ex = await upload('Express Single', 'index (9).js',
      "const express=require('express');const app=express();app.get('/',(q,r)=>r.send('Express OK'));app.listen(process.env.PORT,'127.0.0.1',()=>console.log('Express start'));");
    ok(ex.status === 201 && ex.json.app.type === 'node', 'express single js node detect');
    if (ex.json && ex.json.app) {
      slugs.push(ex.json.app.slug);
      ok(!!await waitStatus(ex.json.app.slug, 'running', 180000), 'express auto install + running');
      await sleep(1000);
      ok((await req('/apps/' + ex.json.app.slug + '/')).text.includes('Express OK'), 'express URL khula');
      const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'apps', ex.json.app.slug, 'code', 'package.json'), 'utf8'));
      ok(!!(pkg.dependencies && pkg.dependencies.express), 'package.json khud bana, express joda');
      ok((await req('/api/apps/' + ex.json.app.slug + '/logs')).json.logs.join('\n').includes('Khud pehchane package: express'), 'logs me auto package dikha');
    }
    // single .py bina requirements, requests import -> khud requirements + pip install
    const rp = await upload('Requests Single', 'bot (2).py',
      "import requests, time\nprint('Requests version', requests.__version__, flush=True)\nwhile True: time.sleep(5)\n");
    ok(rp.status === 201 && rp.json.app.type === 'python', 'requests single py python detect');
    if (rp.json && rp.json.app) {
      slugs.push(rp.json.app.slug);
      ok(!!await waitStatus(rp.json.app.slug, 'running', 180000), 'requests auto install + running');
      await sleep(1000);
      ok((await req('/api/apps/' + rp.json.app.slug + '/logs')).json.logs.join('\n').includes('Requests version'), 'requests import chala');
      ok(fs.readFileSync(path.join(__dirname, 'data', 'apps', rp.json.app.slug, 'code', 'requirements.txt'), 'utf8').includes('requests'), 'requirements.txt khud bana');
    }

    // ---- v4: stats, search/filter, env edit, backup, logs download/search, redeploy, favicon ----
    ok((await req('/health')).json.version === 11, 'health version 11');
    const fav = await fetch(BASE + '/favicon.svg');
    ok(fav.status === 200 && (await fav.text()).includes('<svg'), 'favicon/logo svg mila');
    const stats = await req('/api/stats');
    ok(stats.status === 200 && stats.json.version === 11 && stats.json.memory.systemTotal > 0 && stats.json.cpu.cores >= 1 && stats.json.apps.total >= 3, 'server stats mila');
    ok((await fetch(BASE + '/api/stats')).status === 401, 'bina login stats band');
    const filtered = await req('/api/apps?q=test%20node&type=node&status=running');
    ok(filtered.json.apps.length === 1 && filtered.json.apps[0].slug === n.json.app.slug, 'app search/filter kaam kiya');
    ok(typeof filtered.json.apps[0].codeSize === 'number' && filtered.json.apps[0].updatedAt > 0, 'app card size/updated mila');

    // env edit: set + delete, value kabhi wapas nahi
    const envSet = await req('/api/apps/' + n.json.app.slug + '/env', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ set: { NEW_KEY: 'new-secret-999' } }) });
    ok(envSet.status === 200 && envSet.json.envKeys.includes('NEW_KEY') && !JSON.stringify(envSet.json).includes('new-secret-999'), 'env set hua, value chhupi');
    const envGet = await req('/api/apps/' + n.json.app.slug + '/env');
    ok(envGet.json.envKeys.includes('BOT_TOKEN') && !JSON.stringify(envGet.json).includes('secret-token-xyz'), 'env list me sirf key, token nahi');
    const envDel = await req('/api/apps/' + n.json.app.slug + '/env', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ delete: ['NEW_KEY'] }) });
    ok(!envDel.json.envKeys.includes('NEW_KEY'), 'env key hat gaya');
    ok((await fetch(BASE + '/api/apps/' + n.json.app.slug + '/env')).status === 401, 'bina login env band');

    // backup ZIP: code hai, secret/node_modules nahi
    const backupRes = await fetch(BASE + '/api/apps/' + n.json.app.slug + '/backup', { headers: { cookie } });
    const backupBuf = Buffer.from(await backupRes.arrayBuffer());
    ok(backupRes.status === 200 && backupBuf.readUInt32LE(0) === 0x04034b50, 'backup ZIP mila');
    ok(backupBuf.includes('index.js') && backupBuf.includes('Node OK'), 'backup me code hai');
    ok(!backupBuf.includes('secret-token-xyz') && !backupBuf.includes('node_modules'), 'backup me secret/node_modules nahi');
    ok((await fetch(BASE + '/api/apps/' + n.json.app.slug + '/backup')).status === 401, 'bina login backup band');

    // logs search + download
    const logSearch = await req('/api/apps/' + n.json.app.slug + '/logs?q=' + encodeURIComponent('Node app start'));
    ok(logSearch.json.logs.length >= 1 && logSearch.json.logs.every(l => l.toLowerCase().includes('node app start')), 'logs search kaam kiya');
    const logDl = await fetch(BASE + '/api/apps/' + n.json.app.slug + '/logs?download=1', { headers: { cookie } });
    ok(logDl.status === 200 && (logDl.headers.get('content-disposition') || '').includes('logs.txt') && (await logDl.text()).includes('Node app start'), 'logs download mila');

    // redeploy: static app ka code badlo, URL wahi, naya page
    const reFd = new FormData();
    reFd.append('file', new Blob(['<h1>Naya Static V2</h1>']), 'page (5).html');
    const re = await req('/api/apps/' + s.json.app.slug + '/redeploy', { method: 'POST', body: reFd });
    ok(re.status === 200 && re.json.app.slug === s.json.app.slug, 'redeploy hua, slug/URL wahi');
    await sleep(600);
    ok((await req('/apps/' + s.json.app.slug + '/')).text.includes('Naya Static V2'), 'redeploy ke baad naya page khula');
    // galat redeploy par purana code bacha rahe
    const badFd = new FormData();
    badFd.append('file', new Blob(['kuch nahi']), 'notes.txt');
    const badRe = await req('/api/apps/' + s.json.app.slug + '/redeploy', { method: 'POST', body: badFd });
    ok(badRe.status === 400 && (await req('/apps/' + s.json.app.slug + '/')).text.includes('Naya Static V2'), 'galat redeploy reject, purana code bacha');
    ok((await fetch(BASE + '/api/apps/' + s.json.app.slug + '/redeploy', { method: 'POST' })).status === 401, 'bina login redeploy band');
    const dash = await req('/');
    ok(dash.text.includes('Server ki halat') && dash.text.includes('searchBox') && dash.text.includes('Backup ZIP'), 'naya dashboard page mila');
    ok((dash.headers.get('x-frame-options') || '') === 'DENY', 'security header laga');

    // ---- v5: templates, github import, detail, history, per-app RAM, graphs data ----
    ok((await fetch(BASE + '/api/templates')).status === 401, 'bina login templates band');
    const tplList = await req('/api/templates');
    ok(tplList.json.templates.length === 3 && tplList.json.templates.some(t => t.id === 'node-bot'), 'template list mili (3)');
    const tplStatic = await req('/api/templates/static-site', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Template Site' }) });
    ok(tplStatic.status === 201 && tplStatic.json.app.type === 'static' && tplStatic.json.app.source === 'template', 'static template ek tap me bana');
    if (tplStatic.json && tplStatic.json.app) {
      slugs.push(tplStatic.json.app.slug);
      ok(!!await waitStatus(tplStatic.json.app.slug, 'running', 20000), 'template site running');
      ok((await req('/apps/' + tplStatic.json.app.slug + '/')).text.includes('RTF'), 'template site URL khula');
    }
    const tplNode = await req('/api/templates/node-bot', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Template Node', tokenName: 'BOT_TOKEN', tokenValue: 'tpl-secret-111' }) });
    ok(tplNode.status === 201 && tplNode.json.app.type === 'node' && !JSON.stringify(tplNode.json).includes('tpl-secret-111'), 'node template bana, token chhupa');
    if (tplNode.json && tplNode.json.app) {
      slugs.push(tplNode.json.app.slug);
      ok(!!await waitStatus(tplNode.json.app.slug, 'running', 60000), 'node template running');
      await sleep(900);
      ok((await req('/apps/' + tplNode.json.app.slug + '/')).text.includes('Node Bot'), 'node template URL khula');
      const detail = await req('/api/apps/' + tplNode.json.app.slug);
      ok(detail.status === 200 && detail.json.app.slug === tplNode.json.app.slug, 'app detail mila');
      ok(typeof detail.json.app.memoryBytes === 'number' && detail.json.app.memoryBytes > 0, 'per-app RAM naapa gaya: ' + Math.round(detail.json.app.memoryBytes / 1048576) + ' MB');
      ok(Array.isArray(detail.json.app.history) && detail.json.app.history.some(h => h.action === 'created'), 'deploy history me created hai');
      ok((await fetch(BASE + '/api/apps/' + tplNode.json.app.slug)).status === 401, 'bina login detail band');
    }
    const tplPy = await req('/api/templates/python-bot', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Template Python' }) });
    ok(tplPy.status === 201 && tplPy.json.app.type === 'python', 'python template bana');
    if (tplPy.json && tplPy.json.app) {
      slugs.push(tplPy.json.app.slug);
      ok(!!await waitStatus(tplPy.json.app.slug, 'running', 30000), 'python template running');
      await sleep(900);
      ok((await req('/apps/' + tplPy.json.app.slug + '/')).text.includes('Python Bot'), 'python template URL khula');
    }
    ok((await req('/api/templates/aisa-nahi-hai', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status === 404, 'galat template reject');

    // github import: galat URL reject, sahi URL mock codeload se host
    ok((await fetch(BASE + '/api/import/github', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'https://github.com/a/b' }) })).status === 401, 'bina login github import band');
    const ghBad = await req('/api/import/github', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'https://example.com/a/b' }) });
    ok(ghBad.status === 400, 'github ke bahar ka URL reject');
    const ghBad2 = await req('/api/import/github', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'https://github.com/sirf-ek' }) });
    ok(ghBad2.status === 400, 'adhoora github URL reject');
    const gh = await req('/api/import/github', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'https://github.com/testowner/testrepo', name: 'GitHub Wala' }) });
    ok(gh.status === 201 && gh.json.app.source === 'github' && gh.json.app.type === 'static', 'github repo import + detect');
    if (gh.json && gh.json.app) {
      slugs.push(gh.json.app.slug);
      ok(!!await waitStatus(gh.json.app.slug, 'running', 20000), 'github app running');
      ok((await req('/apps/' + gh.json.app.slug + '/')).text.includes('GitHub Import OK'), 'github app URL khula');
      ok(gh.json.app.history.some(h => h.detail.includes('GitHub')), 'history me github import dikha');
    }

    // history: stop/start/env/redeploy/backup events + stats graph data
    const histApp = (await req('/api/apps/' + n.json.app.slug)).json.app;
    ok(histApp.history.some(h => h.action === 'env') && histApp.history.some(h => h.action === 'backup'), 'history me env + backup events');
    const stats5 = await req('/api/stats');
    ok(Array.isArray(stats5.json.history) && stats5.json.history.length >= 1 && typeof stats5.json.history[0].ramUsed === 'number', 'overview graph ka data mila');
    const dash5 = await req('/');
    ok(dash5.text.includes('bottomNav') && dash5.text.includes('sidebar') && dash5.text.includes('chartRam') && dash5.text.includes('Terminal') && dash5.text.includes('Deploy history') && dash5.text.includes('GitHub se import') && dash5.text.includes('One-Click Template') && dash5.text.includes('Version 11'), 'v5 dashboard (nav/graph/terminal/history/github/template) mila');


    // ---- v6: editor/file manager, RAM limit, auto backup, analytics, alerts, theme/lang ----
    const dash6 = await req('/');
    ok(dash6.text.includes('data-theme') && dash6.text.includes('rtfLang') && dash6.text.includes('alertBtn') &&
       dash6.text.includes('File Manager + Code Editor') && dash6.text.includes('Visit Analytics') &&
       dash6.text.includes('setRamLimit') && dash6.text.includes('backupList') && dash6.text.includes('Version 11'),
       'v6 dashboard (editor/analytics/settings/backup/alert/theme/lang) mila');
    for (const path of ['/api/alerts',
      '/api/apps/' + s.json.app.slug + '/files',
      '/api/apps/' + s.json.app.slug + '/file?path=index.html',
      '/api/apps/' + s.json.app.slug + '/settings',
      '/api/apps/' + s.json.app.slug + '/backups',
      '/api/apps/' + s.json.app.slug + '/analytics']) {
      ok((await fetch(BASE + path)).status === 401, 'bina login band: ' + path.split('/').pop());
    }
    // file manager + editor
    const fileList = await req('/api/apps/' + s.json.app.slug + '/files');
    ok(fileList.status === 200 && fileList.json.entries.some(e => e.name === 'index.html' && e.editable), 'file manager list mili, index.html editable');
    const readFile = await req('/api/apps/' + s.json.app.slug + '/file?path=index.html');
    ok(readFile.status === 200 && readFile.json.content.includes('Naya Static V2'), 'editor me file khuli');
    const saveFile = await req('/api/apps/' + s.json.app.slug + '/file', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'index.html', content: '<h1>Editor Se Badla V6</h1>', restart: true }) });
    ok(saveFile.status === 200 && (await req('/apps/' + s.json.app.slug + '/')).text.includes('Editor Se Badla V6'), 'editor save + page badal gaya');
    ok((await req('/api/apps/' + s.json.app.slug + '/file?path=' + encodeURIComponent('../apps.json'))).status === 400, 'editor traversal ../ reject');
    ok((await req('/api/apps/' + s.json.app.slug + '/file?path=' + encodeURIComponent('.env'))).status === 400, 'editor .env band');
    ok((await req('/api/apps/' + n.json.app.slug + '/files?path=' + encodeURIComponent('node_modules'))).status === 400, 'file manager node_modules band');
    ok((await req('/api/apps/' + s.json.app.slug + '/file', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '../evil.js', content: 'x' }) })).status === 400, 'editor bahar save reject');
    ok(!fs.existsSync(path.join(__dirname, 'data', 'apps', s.json.app.slug, 'evil.js')), 'bahar file nahi bani (editor)');
    const newFile = await req('/api/apps/' + s.json.app.slug + '/files/new', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'helper/note.txt', type: 'file', content: 'hello v6' }) });
    ok(newFile.status === 201, 'nayi file bani (folder ke saath)');
    const subList = await req('/api/apps/' + s.json.app.slug + '/files?path=helper');
    ok(subList.json.entries.some(e => e.name === 'note.txt'), 'subfolder list mili');
    const renamed = await req('/api/apps/' + s.json.app.slug + '/files/rename', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'helper/note.txt', to: 'helper/note2.txt' }) });
    ok(renamed.status === 200 && (await req('/api/apps/' + s.json.app.slug + '/file?path=helper/note2.txt')).json.content === 'hello v6', 'file rename hua');
    const dlFile = await fetch(BASE + '/api/apps/' + s.json.app.slug + '/files/download?path=helper/note2.txt', { headers: { cookie } });
    ok(dlFile.status === 200 && (await dlFile.text()) === 'hello v6', 'file download mila');
    ok((await req('/api/apps/' + s.json.app.slug + '/files/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'helper' }) })).status === 200, 'folder delete hua');

    // analytics: visit ginna
    const anaBefore = (await req('/api/apps/' + s.json.app.slug + '/analytics')).json.analytics;
    await req('/apps/' + s.json.app.slug + '/');
    const anaAfter = (await req('/api/apps/' + s.json.app.slug + '/analytics')).json.analytics;
    ok(anaAfter.total === anaBefore.total + 1 && anaAfter.today >= 1 && anaAfter.uniqueToday >= 1 && anaAfter.last7.length === 7,
       'visit analytics gina gaya (total ' + anaBefore.total + ' -> ' + anaAfter.total + ')');
    ok(!JSON.stringify(anaAfter).includes('127.0.0.1'), 'analytics me asli IP nahi');

    // settings + RAM limit auto-restart
    const setBad = await req('/api/apps/' + tplNode.json.app.slug + '/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ramLimitMB: 99999 }) });
    ok(setBad.status === 400, 'galat RAM limit reject');
    const setRam = await req('/api/apps/' + tplNode.json.app.slug + '/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ramLimitMB: 1, ramAutoRestart: true, dailyBackup: true, alertsEnabled: true }) });
    ok(setRam.status === 200 && setRam.json.settings.ramLimitMB === 1, 'RAM limit setting save hui');
    let ramRestarted = false;
    for (let i = 0; i < 40 && !ramRestarted; i++) {
      await sleep(500);
      const d = await req('/api/apps/' + tplNode.json.app.slug);
      ramRestarted = d.json.app.history.some(h => h.action === 'ram-restart');
    }
    ok(ramRestarted, 'RAM limit paar par auto-restart hua');
    const alertsRam = await req('/api/alerts');
    ok(alertsRam.json.alerts.some(a => a.type === 'ram' && a.slug === tplNode.json.app.slug), 'RAM alert aaya');
    await req('/api/apps/' + tplNode.json.app.slug + '/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ramLimitMB: 0 }) });
    ok(!!await waitStatus(tplNode.json.app.slug, 'running', 30000), 'RAM restart ke baad app phir running');

    // backup list: manual + roz auto + download/delete + keep limit
    const madeBackup = await req('/api/apps/' + s.json.app.slug + '/backups', { method: 'POST' });
    ok(madeBackup.status === 201 && madeBackup.json.backup.id.endsWith('.zip'), 'manual backup bana, list me aaya');
    const backupDl = await fetch(BASE + '/api/apps/' + s.json.app.slug + '/backups/' + madeBackup.json.backup.id, { headers: { cookie } });
    const backupDlBuf = Buffer.from(await backupDl.arrayBuffer());
    ok(backupDl.status === 200 && backupDlBuf.readUInt32LE(0) === 0x04034b50 && backupDlBuf.includes('Editor Se Badla V6'), 'stored backup download mila, naya code andar');
    ok((await req('/api/apps/' + s.json.app.slug + '/backups/' + encodeURIComponent('../../apps.json'))).status >= 400, 'backup traversal reject');
    let autoBackup = false;
    for (let i = 0; i < 24 && !autoBackup; i++) {
      await sleep(500);
      const bl = await req('/api/apps/' + tplStatic.json.app.slug + '/backups');
      autoBackup = bl.json.backups.length >= 1;
      if (autoBackup) ok(bl.json.backups.length <= 3, 'auto backup keep limit (max 3 test me): ' + bl.json.backups.length);
    }
    ok(autoBackup, 'roz wala auto backup khud bana');
    ok((await req('/api/apps/' + s.json.app.slug + '/backups/' + madeBackup.json.backup.id, { method: 'DELETE' })).status === 200, 'stored backup delete hua');

    // ---- v8: logs error diagnosis Hindi me ----
    const dash8 = await req('/');
    ok(dash8.text.includes('diagBox') && dash8.text.includes('errorBanner') &&
       dash8.text.includes('Galti copy karo') && dash8.text.includes('GALTI MILI') &&
       dash8.text.includes('hasError') && dash8.text.includes('Version 11'),
       'v8 dashboard (diagnosis box/banner/badge/copy) mila');
    // app jo kai tarah ki galti logs me likhe par chalta rahe
    const diagCode = [
      "console.error(\"Error: Cannot find module 'nakli-pkg-xyz'\");",
      "console.error('TelegramError: 401 Unauthorized invalid token 123456789:AAFakeTokenValue1234567890abcd');",
      "console.error('Error: listen EADDRINUSE: address already in use :::4100');",
      "console.error('SyntaxError: Unexpected token }');",
      "console.error(\"Error: ENOENT: no such file or directory, open 'data.json'\");",
      "console.error('MongoServerError: connect ECONNREFUSED 127.0.0.1:27017');",
      "const http=require('http');http.createServer((q,r)=>r.end('Diag OK')).listen(process.env.PORT,'127.0.0.1');",
    ].join('\n');
    const dg = await upload('Diag Test', 'diag.js', diagCode);
    ok(dg.status === 201 && dg.json.app.type === 'node', 'diag test app upload');
    if (dg.json && dg.json.app) {
      slugs.push(dg.json.app.slug);
      ok(!!await waitStatus(dg.json.app.slug, 'running', 30000), 'diag app running');
      await sleep(900);
      ok((await fetch(BASE + '/api/apps/' + dg.json.app.slug + '/diagnosis')).status === 401, 'bina login diagnosis band');
      const diag = await req('/api/apps/' + dg.json.app.slug + '/diagnosis');
      const ids = (diag.json.diagnosis || []).map(d => d.id);
      ok(diag.status === 200 && ids.includes('module-missing') && ids.includes('token-galat') &&
         ids.includes('port-in-use') && ids.includes('syntax') && ids.includes('file-not-found') &&
         ids.includes('database'), 'diagnosis ne 6 galti pehchani: ' + ids.join(','));
      const modDiag = diag.json.diagnosis.find(d => d.id === 'module-missing');
      ok(modDiag && modDiag.detail === 'nakli-pkg-xyz' && modDiag.title.includes('Package') && modDiag.fix.includes('package.json'),
         'module galti Hindi me, package naam ke saath');
      ok(diag.json.diagnosis.every(d => d.title && d.fix && d.fix.length > 30), 'har galti ke saath theek karna likha hai');
      ok(!JSON.stringify(diag.json).includes('AAFakeTokenValue'), 'diagnosis me token chhupaya gaya');
      ok(diag.json.hasWarning === true && diag.json.hasError === false, 'chal rahe app me warning, error nahi');
      const diagLogs = await req('/api/apps/' + dg.json.app.slug + '/logs');
      ok(Array.isArray(diagLogs.json.diagnosis) && diagLogs.json.diagnosis.length >= 6, 'logs API ke saath diagnosis aaya');
      const diagList = (await req('/api/apps')).json.apps.find(a => a.slug === dg.json.app.slug);
      ok(diagList && diagList.hasWarning && diagList.diagnosis.length >= 6, 'app list me diagnosis + warning flag');
      const stats8 = await req('/api/stats');
      ok(typeof stats8.json.apps.errorCount === 'number' && stats8.json.apps.warningCount >= 1,
         'stats me error/warning ginti: ' + stats8.json.apps.errorCount + '/' + stats8.json.apps.warningCount);
    }
    // baaki galti type: python module, 409 conflict, permission, memory, env, network, install
    const diag2Code = [
      "console.error(\"ModuleNotFoundError: No module named 'telebot_xyz'\");",
      "console.error('409 Conflict: terminated by other getUpdates request');",
      "console.error(\"Error: EACCES: permission denied, open '/etc/x'\");",
      "console.error('FATAL ERROR: JavaScript heap out of memory');",
      "console.error(\"environment variable 'MY_KEY' is not set\");",
      "console.error('Error: getaddrinfo ENOTFOUND api.example.com');",
      "console.error('npm install fail (code 1)');",
      "const http=require('http');http.createServer((q,r)=>r.end('Diag2 OK')).listen(process.env.PORT,'127.0.0.1');",
    ].join('\n');
    const dg2 = await upload('Diag Test 2', 'diag2.js', diag2Code);
    if (dg2.json && dg2.json.app) {
      slugs.push(dg2.json.app.slug);
      ok(!!await waitStatus(dg2.json.app.slug, 'running', 30000), 'diag2 app running');
      await sleep(900);
      const diag2 = await req('/api/apps/' + dg2.json.app.slug + '/diagnosis');
      const ids2 = (diag2.json.diagnosis || []).map(d => d.id);
      ok(ids2.includes('module-missing') && ids2.includes('telegram-conflict') &&
         ids2.includes('permission') && ids2.includes('memory') && ids2.includes('env-missing') &&
         ids2.includes('network') && ids2.includes('install-fail'),
         'diagnosis ne baaki 7 galti pehchani: ' + ids2.join(','));
      const pyMod = diag2.json.diagnosis.find(d => d.id === 'module-missing');
      ok(pyMod && pyMod.detail === 'telebot_xyz', 'python module naam pehchana');
    }
    // crash hone wala app: galti + hasError + alert me galti ka naam
    const dc = await upload('Diag Crash', 'diagcrash.js',
      "console.error(\"Error: Cannot find module 'gayab-pkg'\"); process.exit(1);");
    if (dc.json && dc.json.app) {
      slugs.push(dc.json.app.slug);
      await sleep(3500);
      const dcDiag = await req('/api/apps/' + dc.json.app.slug + '/diagnosis');
      ok(dcDiag.json.hasError === true && dcDiag.json.diagnosis.some(d => d.id === 'module-missing' && d.detail === 'gayab-pkg'),
         'crash app me hasError + module galti: status=' + dcDiag.json.status);
      const dcAlerts = await req('/api/alerts');
      ok(dcAlerts.json.alerts.some(a => a.slug === dc.json.app.slug && a.message.includes('Galti:')),
         'crash alert me galti ka naam aaya');
    }

    // ---- v11: chunked upload (badi ZIP / slow net par "net check" wala bug) ----
    ok((await fetch(BASE + '/api/uploads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ filename: 'a.zip', size: 10 }) })).status === 401,
       'bina login chunked upload band');
    const tooBig = await req('/api/uploads', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'badi.zip', size: 200 * 1024 * 1024 }) });
    ok(tooBig.status === 413 && tooBig.json.error.includes('node_modules'),
       'max se badi file par saaf 413 + node_modules hint, connection nahi kata');
    const bigHtml = '<h1>Chunked Badi ZIP OK</h1><!--' + 'x'.repeat(1500 * 1024) + '-->';
    const bigZip = makeZip({ 'index.html': bigHtml }, '/tmp/rtf-chunked.zip');
    ok(bigZip.length > 1024 * 1024, 'chunked test ZIP 1 MB se badi hai: ' + Math.round(bigZip.length / 1024) + ' KB');
    const init = await req('/api/uploads', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'badi-site.zip', size: bigZip.length }) });
    ok(init.status === 201 && init.json.chunks >= 3 && init.json.chunkSize === 512 * 1024,
       'chunked upload shuru, tukde: ' + (init.json && init.json.chunks));
    if (init.json && init.json.uploadId) {
      const upId = init.json.uploadId, cs = init.json.chunkSize;
      // adhoora complete reject
      const early = await req('/api/uploads/' + upId + '/complete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      ok(early.status === 400 && early.json.error.includes('adhoora'), 'adhoora chunked upload complete reject');
      // tukde ulta kram me + ek tukda dobara (retry) — dono chalega
      let chunkOk = true;
      for (let i = init.json.chunks - 1; i >= 0; i--) {
        const part = bigZip.subarray(i * cs, Math.min(bigZip.length, (i + 1) * cs));
        const cr = await req('/api/uploads/' + upId + '/chunk?index=' + i,
          { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: part });
        if (cr.status !== 200) chunkOk = false;
        if (i === 0) { // retry wala dobara bheja tukda
          const again = await req('/api/uploads/' + upId + '/chunk?index=0',
            { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: part });
          if (again.status !== 200) chunkOk = false;
        }
      }
      ok(chunkOk, 'saare tukde pahunche, dobara bheja tukda bhi theek');
      const comp = await req('/api/uploads/' + upId + '/complete', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Chunked Site' }) });
      ok(comp.status === 202 && comp.json.status === 'processing', 'complete par background processing shuru');
      let doneApp = null;
      for (let i = 0; i < 40 && !doneApp; i++) {
        await sleep(500);
        const st = await req('/api/uploads/' + upId + '/status');
        if (st.json.status === 'done') doneApp = st.json.app;
        else if (st.json.status === 'error') break;
      }
      ok(!!doneApp && doneApp.type === 'static', 'chunked ZIP se app bana');
      if (doneApp) {
        slugs.push(doneApp.slug);
        ok(!!await waitStatus(doneApp.slug, 'running', 20000), 'chunked app running');
        ok((await req('/apps/' + doneApp.slug + '/')).text.includes('Chunked Badi ZIP OK'), 'chunked app ka page khula, file poori judi');
        // chunked redeploy: naya code tukdo me
        const reZip = makeZip({ 'index.html': '<h1>Chunked Redeploy V2</h1>' }, '/tmp/rtf-chunked-re.zip');
        const reInit = await req('/api/uploads', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: 'naya.zip', size: reZip.length }) });
        const reId = reInit.json.uploadId;
        await req('/api/uploads/' + reId + '/chunk?index=0',
          { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: reZip });
        await req('/api/uploads/' + reId + '/complete', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ redeploySlug: doneApp.slug }) });
        let reDone = false;
        for (let i = 0; i < 40 && !reDone; i++) {
          await sleep(500);
          const st = await req('/api/uploads/' + reId + '/status');
          reDone = st.json.status === 'done';
          if (st.json.status === 'error') break;
        }
        ok(reDone && (await req('/apps/' + doneApp.slug + '/')).text.includes('Chunked Redeploy V2'),
           'chunked redeploy se naya code lag gaya, URL wahi');
      }
    }
    // kharab ZIP chunked: saaf error status me, "net check" nahi
    const badZipData = Buffer.from('ye zip nahi hai, bas text hai');
    const badInit = await req('/api/uploads', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'kharab.zip', size: badZipData.length }) });
    if (badInit.json && badInit.json.uploadId) {
      const badId = badInit.json.uploadId;
      await req('/api/uploads/' + badId + '/chunk?index=0',
        { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: badZipData });
      await req('/api/uploads/' + badId + '/complete', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Kharab Zip' }) });
      let badStatus = null;
      for (let i = 0; i < 20 && !badStatus; i++) {
        await sleep(400);
        const st = await req('/api/uploads/' + badId + '/status');
        if (st.json.status === 'error' || st.json.status === 'done') badStatus = st.json;
      }
      ok(!!badStatus && badStatus.status === 'error' && /ZIP/.test(badStatus.error || ''),
         'kharab ZIP par saaf ZIP error: ' + (badStatus && badStatus.error));
    }
    const dash11 = await req('/');
    ok(dash11.text.includes('chunkedUpload') && dash11.text.includes('Version 11') &&
       !dash11.text.includes('Upload fail, net check karo'),
       'v11 dashboard chunked upload use karta hai, purana net-check error gaya');

    // zip-slip reject
    execSync('python3 -c "import zipfile; z=zipfile.ZipFile(\'/tmp/rtf-evil.zip\',\'w\'); z.writestr(\'../evil.txt\',\'x\'); z.writestr(\'index.html\',\'hi\'); z.close()"');
    const evil = await upload('Evil', 'evil.zip', fs.readFileSync('/tmp/rtf-evil.zip'));
    ok(evil.status === 400, 'zip-slip reject hua');
    ok(!fs.existsSync(path.join(__dirname, 'data', 'evil.txt')), 'bahar file nahi bani');

    // crash auto-restart: app jo turant crash ho
    const crashZip = makeZip({ 'index.js': "console.log('crash hone wala'); process.exit(1);" }, '/tmp/rtf-crash.zip');
    const c = await upload('Test Crash', 'crash.zip', crashZip);
    slugs.push(c.json.app.slug);
    await sleep(4500);
    const clogs = await req('/api/apps/' + c.json.app.slug + '/logs');
    ok(clogs.json.logs.join('\n').includes('auto-restart'), 'crash par auto-restart try hua');
    const alertsCrash = await req('/api/alerts');
    ok(alertsCrash.json.alerts.some(a => (a.type === 'crash' || a.type === 'crashed') && a.slug === c.json.app.slug), 'crash alert aaya');
    ok(alertsCrash.json.unread >= 1, 'unread alert ginti mili: ' + alertsCrash.json.unread);
    const readAlerts = await req('/api/alerts/read', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    ok(readAlerts.status === 200 && readAlerts.json.unread === 0, 'sab alert padha hua ho gaya');
  } finally {
    for (const slug of slugs) { try { await req('/api/apps/' + slug, { method: 'DELETE' }); } catch (e) {} }
    await sleep(700);
    server.kill('SIGTERM');
    ghServer.close();
  }
  console.log('\n' + passed + ' pass, ' + failed + ' fail');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
