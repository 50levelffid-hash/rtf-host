# 🚀 RTF Host — Apna Hosting Server

ZIP ya code file bhejo, khud host ho jayega aur URL mil jayega.
Site ho ya bot — teeno chalega:

| Kya bhejo | Kaise pehchanta hai |
|---|---|
| 🌐 Static site | koi bhi naam ki `.html` file, ya ZIP me `index.html` |
| 🟢 Node bot/site | koi bhi naam ki `.js` file (jaise `index (1).js`), ya ZIP me `package.json` / `index.js` |
| 🐍 Python bot | koi bhi naam ki `.py` file, ya ZIP me `main.py` / `bot.py` + `requirements.txt` |

## Kya-kya hai

- 🔐 Password wala professional dashboard (galat password par lock)
- 📦 **150 MB tak ZIP** upload, progress bar ke saath (bada code bhi)
- 🤖 Auto-detect: static / Node / Python khud pehchanta hai
- 📥 Package auto-install: `npm install` / `pip install` (Python ke liye alag venv)
- 🔌 Har app alag port par, URL: `/apps/app-ka-naam/`
- 📜 Live logs screen par
- 🔁 Crash ho to auto-restart (5 baar, badhte wait ke saath)
- ▶⏹ Start / Stop / Restart / Delete, uptime aur status
- 🔑 Env setting + token masked form me (value kabhi screen/API par wapas nahi dikhti)
- 🛡️ Zip-slip rok, symlink rok, zip-bomb rok, size limit

## Version 4 — tagda dashboard

- 🖥️ Server stats: RAM, disk, CPU load, server uptime, kul code size
- 🔍 App search + status filter (chal rahe / band / crash / install) + type filter
- 🃏 App card: status dot, uptime, port, restart count, code size, bana/badla date
- 📋 URL ek tap me copy, drag-and-drop upload
- 🔑 Env editor: key jodo/badlo/hatayo, Save + Restart (value hamesha chhupi)
- ♻️ Naya code (redeploy): purana code badlo, env aur URL wahi rahenge;
  galat file aaye to purana code bacha rahega
- ⬇ Backup ZIP download (secret/env aur node_modules backup me nahi jate)
- 📜 Logs me search + highlight, logs file download
- 🎨 Logo/favicon, mobile-first design, animation, toast message

## Version 5 — heavy professional

- 🧭 **Sidebar (badi screen) + bottom nav (mobile):** Overview / Mere App /
  Naya Host / Template — phone par anguthe ke paas, mast animation ke saath
- 📈 **Overview graphs:** RAM %, CPU load aur chal rahe app ka live graph
  (pichhle kuch minute), saath me haal ki activity feed
- 🔎 **App detail page:** naam par tap karo — status, uptime, RAM, port,
  code size, env key, saare button ek jagah
- 💻 **Terminal live logs:** kaala terminal, rang wale logs (error laal,
  sahi hara), auto-scroll ON/OFF, saaf karo, search + download
- 🕐 **Deploy history:** har app ki timeline — bana, start/stop/restart,
  naya code, env badla, backup, crash — sab time ke saath
- ✨ **One-click template:** 🟢 Node Bot, 🐍 Python Bot, 🌐 Static Site —
  ek tap me taiyaar app host, token masked form me
- 🐙 **GitHub URL se import:** public repo ka link dalo
  (`https://github.com/owner/repo`, branch ke liye `/tree/branch` wala
  link), code khud download hokar host. Sirf github.com chalega,
  private repo abhi nahi
- 🧠 **Per-app RAM:** har app kitni RAM kha raha hai card aur detail me
  dikhta hai (process tree ka PSS/RSS naap kar)

## Version 6 — editor, backup, analytics, alert

- ✏️ **Browser code editor + file manager:** app detail me saari file
  dikhti hain, folder ke andar ja sakte ho, file par tap karke code
  yahi badlo, **Save + Restart** dabao to naya code chal jayega.
  Nayi file/folder, naam badlo, download, delete bhi hai.
  Suraksha: `.env`, `node_modules`, `venv`, `.git` band hain,
  `../` se bahar nikalna aur symlink dono rok diye jate hain,
  editor me 1 MB tak ki text file khulti hai.
- 🧠 **RAM limit auto-restart:** har app ki setting me RAM limit (MB)
  lagao. RAM lagatar limit se upar jaye to app khud restart ho jata
  hai (60 second ka cooldown, taaki baar-baar restart na ho).
- ⬇ **Roz auto backup:** roz ek backup ZIP khud banta hai, aakhri 7
  rakhe jate hain. Detail page par backup list, download aur delete
  hai, "Abhi backup banao" bhi. Secret/env backup me nahi jate.
- 📊 **Visit analytics:** app URL par kitne visit aaye — kul, aaj,
  aaj ke alag log, pichhle 7 din ka graph. Asli IP save nahi hota,
  sirf uska hash gina jata hai. Photo/css/js file visit nahi ginti.
- 🔔 **Crash alert:** crash, RAM limit aur backup fail par ghanti par
  alert aata hai, list me padh sakte ho. Dashboard khula ho to
  browser notification bhi chalu kar sakte ho.
- ☀️🌙 **Light/Dark** aur **Hindi/English** toggle upar header me —
  pasand phone me yaad rehti hai.

## Version 8 — logs galti diagnosis (Hindi me)

- 🔍 **Galti khud pehchanta hai:** logs padhkar aam galti pakadta hai —
  package/module missing (Node + Python, package naam ke saath), token
  galat/unauthorized, ek hi bot do jagah (409 conflict), port bhara
  hua (EADDRINUSE), syntax galti, file nahi mili, permission, database
  connection, network, RAM khatm, env setting reh gayi, package
  install fail. Har galti ke saath **Hindi me likha hai theek kaise
  karo**, aur asli log line bhi dikhti hai (token jaisi secret cheez
  chhupa kar).
- 📍 **Kahan dikhta hai:** app detail page par terminal logs ke theek
  upar bada box, app card par chhota note, aur crash alert me bhi
  galti ka naam aa jata hai. Sab theek ho to hara "koi galti nahi
  mili" box dikhta hai. Sirf aakhri Start ke baad ke logs dekhe jate
  hain, taaki theek ho chuki purani galti na dikhe. Chal rahe app me
  galti mile to peela "dhyaan do", crash/band app me laal "galti mili".
- ⚠️ **Error wala app sabse upar:** app list me galti wala app laal
  border + "⚠️ GALTI MILI" badge ke saath sabse pehle dikhta hai, aur
  Overview + app list ke upar banner batata hai kitne app me galti hai.
- 📋 **Galti copy karo:** ek tap me poori galti + theek karna copy ho
  jata hai, kisi ko bhejna ho to bhej do. Nayi galti wali log line
  aate hi diagnosis khud taza ho jata hai, page refresh nahi karna.
- 🔌 Naya API: `GET /api/apps/<slug>/diagnosis` (login zaroori), aur
  logs API ke jawab me bhi `diagnosis` aata hai. Stats me
  `errorCount` / `warningCount` bhi hai.

## Chalana kaise hai

```bash
HOST_PASSWORD=tumhara-majboot-password npm start
```

Phir browser me `http://localhost:3100` kholo, password dalo, ZIP upload karo.

Railway/Render par: ye repo deploy karo, env me `HOST_PASSWORD` set karo.
`PORT` host khud deta hai. Python bot ke liye host par Python bhi hona chahiye
(Railway nixpacks Node+Python dono de deta hai agar `requirements.txt`... 
dhyaan do, is server ke apne repo me Python pehchan ke liye khali
`runtime.txt` jaisi setting lag sakti hai — deploy ke time check kar lena).

## Env setting

| Naam | Kaam | Default |
|---|---|---|
| `HOST_PASSWORD` | Dashboard password (zaroor set karo) | random, log me dikhega |
| `PORT` | Dashboard port | 3100 |
| `APP_PORT_START` | App ke port yahan se shuru | 4100 |
| `MAX_UPLOAD_MB` | ZIP size limit | 150 |
| `MAX_EXTRACTED_MB` | Khula hua size limit | 600 |
| `BACKUP_KEEP` | Roz wale backup kitne rakhe jayein | 7 |

App ke andar code ko `PORT` env milta hai — site/bot ko usi port par
sunna chahiye (`process.env.PORT` / `os.environ["PORT"]`).
Telegram polling bot ko port ki zaroorat nahi, wo waise hi chalega.

## ⚠️ Limits — saaf baat

1. **Security sabse badi baat:** upload kiya code isi server ki permission
   se chalta hai. Ye apne liye hai — ajnabee ko password mat do, aur
   dusro ka code bina padhe host mat karo. Asli multi-user hosting ke
   liye har app ko alag container (Docker) me band karna padta hai,
   wo is prototype me nahi hai.
2. **Disk:** Railway/Render free par redeploy/restart par `data/` ud sakta
   hai — host kiye app gayab ho sakte hain. Pakka rakhna hai to volume
   lagao ya VPS lo.
3. **RAM/CPU:** sab app ek hi server share karte hain. Bhaari bot zyada
   hue to server slow hoga. Free plan par 2-4 chhote bot theek hain.
4. **WebSocket** proxy abhi nahi hai — polling bot aur normal site
   chalegi, live socket wali site (jaise online game) is par mat dalo.
5. **Install time:** bade project ka package install 15 minute tak
   chal sakta hai, uske baad ruk jayega. Logs me progress dikhega.
6. **24x7:** host (Railway/Render) so jaye ya credit khatm ho to sab
   app band. Ping Keeper se jagaye rakho.
7. Token/env `data/apps.json` me save hota hai (file permission 600).
   Server ka access jiske paas hai wo padh sakta hai — isliye password
   majboot aur server sirf apna rakho.

## Test

```bash
npm test
```

Static + Node + Python upload, proxy URL, env token, logs, stop/restart,
zip-slip rok, crash auto-restart, server stats, search/filter, env edit,
backup ZIP (secret bahar), logs search/download, redeploy, one-click
template (teeno), GitHub import (nakli codeload server se, asli GitHub
nahi chhedta), app detail, deploy history, per-app RAM, overview graph
data, file manager/editor (traversal + .env + node_modules band),
RAM limit auto-restart, roz auto backup list/download, visit analytics,
crash/RAM alert, logs galti diagnosis (13 tarah ki galti, token chhupana,
crash alert me galti ka naam), aur bina-login sab band — kul 145 check hote hain.

## Version 9 — Python server par bhi
- Railway image me Node ke saath Python bhi aata hai (`nixpacks.toml`, providers node + python), isliye Python app ka `spawn python3 ENOENT` error nahi aayega.

## Version 10 — Dockerfile se pakka Python
- `nixpacks.toml` hata diya; ab `Dockerfile` (node:20-slim) apt se `python3`, `python3-pip`, `python3-venv` lagata hai, isliye `python3` PATH me pakka milta hai aur Python app ka `spawn python3 ENOENT` nahi aata.
