// Front door on :6080, in front of KasmVNC (:6901, self-signed https).
//  /            -> login form (any username + VNC_PASSWORD, pick Mobile or
//                  Desktop view); once logged in, the KasmVNC Brave UI
//  /choose      -> switch Mobile/Desktop view (login required)
//  /healthz     -> health check (no secrets, no profile data)
//  /cdp/*       -> Brave CDP, only with X-CDP-Token matching CDP_TOKEN env
// KasmVNC itself uses a random internal password injected by this proxy,
// so the owner logs in exactly once, through the form (no native prompt).
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const { execFile } = require('child_process');
const httpProxy = require('http-proxy');
const backup = require('./backup');

const PORT = process.env.PORT || 6080;
const CDP_TOKEN = process.env.CDP_TOKEN || '';
const VNC_PASSWORD = process.env.VNC_PASSWORD || '';
const INTERNAL_AUTH = 'Basic ' + Buffer.from(
  'kasm_user:' + (process.env.INTERNAL_VNC_PW || '')).toString('base64');
const proxy = httpProxy.createProxyServer({ ws: true, changeOrigin: false, secure: false });
proxy.on('error', (err, req, res) => {
  if (res && res.writeHead && !res.headersSent) { res.writeHead(502); res.end('browser starting, reload in a few seconds'); }
  else if (res && res.destroy) res.destroy();
});
proxy.on('proxyReq', req => req.setHeader('authorization', INTERNAL_AUTH));
proxy.on('proxyReqWs', req => req.setHeader('authorization', INTERNAL_AUTH));

const read = (f, d) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return d; } };
const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

function cdpSend(wsUrl, calls) {
  return new Promise((resolve, reject) => {
    const WebSocket = require('ws');
    const ws = new WebSocket(wsUrl);
    let id = 0; const pending = new Map(); const results = [];
    const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('cdp timeout')); }, 8000);
    ws.on('open', async () => {
      try {
        for (const [method, params] of calls) {
          const myId = ++id;
          const done = new Promise(r => pending.set(myId, r));
          ws.send(JSON.stringify({ id: myId, method, params: params || {} }));
          results.push(await done);
        }
        clearTimeout(timer); ws.close(); resolve(results);
      } catch (e) { clearTimeout(timer); reject(e); }
    });
    ws.on('message', data => {
      try { const m = JSON.parse(data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } } catch {}
    });
    ws.on('error', e => { clearTimeout(timer); reject(e); });
  });
}

// Current view survives in memory + a view cookie. /data/view-mode is lost
// on redeploy, and a still-valid session cookie bypasses the login form,
// so defaulting to desktop there forced a 1280x800 window into the phone's
// portrait framebuffer: tiny window, huge black bars. Default is mobile
// (owner is phone-first); an explicit Desktop choice is remembered.
let currentView = read('/data/view-mode', 'mobile') === 'desktop' ? 'desktop' : 'mobile';

function cdpJson(path) {
  return new Promise((resolve, reject) => {
    const r = http.get('http://127.0.0.1:9222' + path, res => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    });
    r.setTimeout(3000, () => r.destroy(new Error('cdp json timeout')));
    r.on('error', reject);
  });
}

// Browser.* CDP methods only work on the browser-level websocket
// (/json/version), NOT on a page target's websocket. Calling them on the
// page socket silently errored, so the window never actually resized.
async function windowInfo() {
  const [list, version] = await Promise.all([cdpJson('/json/list'), cdpJson('/json/version')]);
  const page = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page || !version.webSocketDebuggerUrl) return { page, browserWs: null, windowId: null, bounds: null };
  const [win] = await cdpSend(version.webSocketDebuggerUrl,
    [['Browser.getWindowForTarget', { targetId: page.id }]]);
  const result = (win && win.result) || {};
  return { page, browserWs: version.webSocketDebuggerUrl, windowId: result.windowId || null, bounds: result.bounds || null };
}

// Actual X framebuffer size (KasmVNC remote-resizes it to the viewer).
// CDP 'maximized' does not stick under XFCE here (window stayed
// 1076x800 in a 1076x1832 framebuffer), so size the window explicitly
// to the framebuffer instead.
function fbSize() {
  return new Promise(resolve => {
    execFile('xrandr', ['--display', ':1'], { timeout: 3000 }, (err, stdout) => {
      const m = !err && String(stdout).match(/current (\d+) x (\d+)/);
      resolve(m ? { width: Number(m[1]), height: Number(m[2]) } : null);
    });
  });
}

async function setView(mode) {
  const mobile = mode === 'mobile';
  currentView = mode;
  // Do NOT shrink the X framebuffer for mobile: KasmVNC remote-resizes it
  // to the viewer (portrait on a phone). The Brave window must MAXIMIZE to
  // fill that framebuffer; a fixed 430x932 / 1280x800 window left it tiny
  // in a sea of black. Mobile layout comes from device-metrics emulation.
  const { page, browserWs, windowId } = await windowInfo();
  if (!page) throw new Error('no page target');
  const calls = [['Page.bringToFront', {}], ['Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }], ...(mobile ? [
    ['Emulation.setDeviceMetricsOverride', { width: 412, height: 915, deviceScaleFactor: 1, mobile: true }],
    ['Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }],
    ['Network.setUserAgentOverride', { userAgent: MOBILE_UA }],
  ] : [
    ['Emulation.clearDeviceMetricsOverride', {}],
    ['Emulation.setTouchEmulationEnabled', { enabled: false }],
    ['Network.setUserAgentOverride', { userAgent: '' }],
  ])];
  await cdpSend(page.webSocketDebuggerUrl, calls);
  if (browserWs && windowId) {
    const fb = await fbSize();
    const width = fb ? fb.width : (mobile ? 412 : 1280);
    const height = fb ? fb.height : (mobile ? 915 : 800);
    await cdpSend(browserWs, [
      ['Browser.setWindowBounds', {
        windowId, bounds: { left: 0, top: 0, width, height, windowState: 'normal' },
      }],
    ]);
  }
  fs.writeFileSync('/data/view-mode', mode);
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// Stateless signed session cookie; HMAC key derived from VNC_PASSWORD, so
// changing the password invalidates sessions. 30-day session.
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
function sessionToken() {
  const exp = String(Date.now() + SESSION_MS);
  const sig = crypto.createHmac('sha256', 'brave-browser:' + VNC_PASSWORD)
    .update(exp).digest('hex');
  return exp + '.' + sig;
}
function validSession(token) {
  if (!VNC_PASSWORD || !token) return false;
  const dot = token.indexOf('.');
  if (dot < 1) return false;
  const exp = token.slice(0, dot);
  if (!/^\d+$/.test(exp) || Number(exp) < Date.now()) return false;
  const sig = crypto.createHmac('sha256', 'brave-browser:' + VNC_PASSWORD)
    .update(exp).digest('hex');
  return safeEqual(token.slice(dot + 1), sig);
}
function cookieValue(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return '';
}
function authorized(req) {
  if (!VNC_PASSWORD) return false;
  if (validSession(cookieValue(req, 'session'))) return true;
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const decoded = Buffer.from(h.slice(6), 'base64').toString();
  return safeEqual(decoded.slice(decoded.indexOf(':') + 1), VNC_PASSWORD);
}

// KasmVNC client settings via URL: resize=remote makes the server
// framebuffer follow the viewer's window (portrait fullscreen on a
// phone) instead of local-scaling a fixed desktop into black bars.
// touch_mode=gesture enables pinch zoom / pan on the canvas.
const VIEWER_URL = '/?autoconnect=true&resize=remote&touch_mode=gesture';

const esc = s => String(s).replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const PAGE_CSS = `*{box-sizing:border-box}body{font-family:system-ui,sans-serif;background:#0B1424;color:#fff;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:20px}
main{width:100%;max-width:340px}h1{font-size:22px;margin:0 0 6px;text-align:center}
p{color:#b9c4d6;margin:0 0 20px;text-align:center;font-size:14px}
label{display:block;font-size:14px;margin:14px 0 6px;color:#dbe4f2}
input{width:100%;font-size:16px;padding:13px 14px;border:1px solid #33445e;border-radius:12px;background:#13203a;color:#fff}
input:focus{outline:2px solid #4f83cc;border-color:transparent}
button{width:100%;margin-top:14px;background:#fff;color:#0B1424;border:0;font-weight:700;font-size:17px;padding:15px;border-radius:12px;cursor:pointer}
button small{display:block;font-weight:400;font-size:13px;color:#5a6a82;margin-top:3px}
button.alt{background:#1d2f4d;color:#fff}button.alt small{color:#9db1cc}
.err{background:#5a1f24;color:#ffd7da;border-radius:10px;padding:11px 14px;font-size:14px;margin:0 0 6px;text-align:center}`;

function loginPage(error) {
  return `<!doctype html><html lang="bn"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>লগইন — Repdoc Brave Browser</title><style>${PAGE_CSS}</style></head>
<body><main><h1>Repdoc Brave Browser</h1><p>ব্রাউজার খুলতে লগইন করুন</p>
${error ? `<div class="err">${esc(error)}</div>` : ''}
<form method="post" action="/login">
<label for="u">Username (যেকোনো)</label>
<input id="u" name="username" autocomplete="username" autocapitalize="none" placeholder="emon">
<label for="p">Password</label>
<input id="p" name="password" type="password" autocomplete="current-password" required autofocus>
<button type="submit" name="view" value="mobile">মোবাইল ভিউ<small>Mobile view — ফোনের মাপে</small></button>
<button type="submit" name="view" value="desktop" class="alt">ডেস্কটপ ভিউ<small>Desktop view — বড় স্ক্রিন</small></button>
</form></main></body></html>`;
}

const CHOOSE_PAGE = `<!doctype html><html lang="bn"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Repdoc Brave Browser</title><style>${PAGE_CSS}</style></head>
<body><main><h1>Repdoc Brave Browser</h1><p>কোন ভিউতে খুলবেন?</p>
<form method="get" action="/">
<button type="submit" name="view" value="mobile">মোবাইল ভিউ<small>Mobile view — ফোনের মাপে</small></button>
<button type="submit" name="view" value="desktop" class="alt">ডেস্কটপ ভিউ<small>Desktop view — বড় স্ক্রিন</small></button>
</form></main></body></html>`;

// Brute-force brake: per-IP failed-login counter with a short lockout.
const loginFails = new Map();
function loginLocked(ip) {
  const e = loginFails.get(ip);
  return !!(e && e.until > Date.now());
}
function noteLoginFail(ip) {
  const e = loginFails.get(ip) || { count: 0, until: 0 };
  e.count++;
  if (e.count >= 10) { e.until = Date.now() + 10 * 60 * 1000; e.count = 0; }
  loginFails.set(ip, e);
}

// Idle sleep: after 10 minutes with no viewer and no requests, freeze
// Brave (SIGSTOP) so it uses ~0 CPU. Any request wakes it.
let lastActive = Date.now();
let vncClients = 0;
let sleeping = false;
function braveSignal(sig) {
  execFile('pkill', ['-' + sig, '-f', 'brave-browser|/opt/brave'], () => {});
}
function wake() {
  lastActive = Date.now();
  if (sleeping) { sleeping = false; braveSignal('CONT'); console.log('idle: Brave woken'); return true; }
  return false;
}
setInterval(() => {
  if (!sleeping && vncClients === 0 && Date.now() - lastActive > 10 * 60 * 1000) {
    sleeping = true;
    braveSignal('STOP');
    console.log('idle: Brave frozen (SIGSTOP)');
    backup.backup('idle');
  }
}, 15 * 1000);

const server = http.createServer(async (req, res) => {
  const [url, qs] = req.url.split('?');
  const woke = url !== '/healthz' ? wake() : false;
  if (woke) await new Promise(r => setTimeout(r, 800));

  if (url === '/healthz') {
    let persistence = {};
    try { persistence = JSON.parse(fs.readFileSync('/data/persistence.json', 'utf8')); } catch {}
    // Window size/state only (no page data): verifies the window really
    // maximized to fill the framebuffer after a view switch.
    let win = null;
    try { win = (await windowInfo()).bounds; } catch {}
    const fb = await fbSize();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true, browser: 'brave', boot: read('/data/boot-count', '?'),
      cdp: CDP_TOKEN ? 'token' : 'closed', view: currentView, window: win, fb,
      sleeping, vncClients, profileDefault: fs.existsSync('/data/profile/Default'),
      persistence: { ...persistence, ...backup.status() },
    }));
    return;
  }

  if (url === '/login' && req.method === 'POST') {
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
    let body = '';
    req.on('data', c => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', async () => {
      const form = new URLSearchParams(body);
      if (!VNC_PASSWORD) {
        res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(loginPage('Password এখনো সেট হয়নি'));
        return;
      }
      if (loginLocked(ip) || !safeEqual(form.get('password') || '', VNC_PASSWORD)) {
        noteLoginFail(ip);
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(loginPage('Password ভুল, আবার চেষ্টা করুন'));
        return;
      }
      loginFails.delete(ip);
      const view = form.get('view') === 'desktop' ? 'desktop' : 'mobile';
      try { await setView(view); } catch (e) { console.log('setView failed:', e.message); }
      res.writeHead(302, {
        Location: VIEWER_URL,
        'Set-Cookie': [
          `session=${sessionToken()}; Path=/; Max-Age=${SESSION_MS / 1000}; HttpOnly; Secure; SameSite=Lax`,
          `view=${view}; Path=/; Max-Age=${SESSION_MS / 1000}; Secure; SameSite=Lax`,
        ],
      });
      res.end();
    });
    return;
  }

  if (url.startsWith('/cdp/') || url === '/cdp') {
    if (!CDP_TOKEN || req.headers['x-cdp-token'] !== CDP_TOKEN) {
      res.writeHead(403); res.end('forbidden'); return;
    }
    req.url = req.url.slice(4) || '/';
    proxy.web(req, res, { target: 'http://127.0.0.1:9222' });
    return;
  }

  if (!authorized(req)) {
    if (url === '/' || url === '/index.html' || url === '/login' || url === '/choose') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(loginPage());
    } else {
      res.writeHead(302, { Location: '/' });
      res.end();
    }
    return;
  }

  if (url === '/choose') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(CHOOSE_PAGE);
    return;
  }
  if (url === '/' || url === '/index.html') {
    const params = new URLSearchParams(qs || '');
    const view = params.get('view');
    if (view === 'mobile' || view === 'desktop') {
      try { await setView(view); } catch (e) { console.log('setView failed:', e.message); }
      res.writeHead(302, {
        Location: VIEWER_URL,
        'Set-Cookie': `view=${view}; Path=/; Max-Age=${SESSION_MS / 1000}; Secure; SameSite=Lax`,
      });
      res.end();
      return;
    }
    // Session-cookie bypass (no login form) and fresh redeploys: always
    // re-apply the remembered view on entry, so emulation + maximized
    // window are in place even if Brave just restarted.
    const cookieView = cookieValue(req, 'view');
    const want = (cookieView === 'mobile' || cookieView === 'desktop') ? cookieView : currentView;
    try { await setView(want); } catch (e) { console.log('setView failed:', e.message); }
    // Force remote-resize fullscreen even if the client stored a
    // local-scaling preference earlier.
    if (params.get('resize') !== 'remote') {
      res.writeHead(302, { Location: VIEWER_URL });
      res.end();
      return;
    }
  }

  // Everything else is the KasmVNC web UI / websocket API.
  proxy.web(req, res, { target: 'https://127.0.0.1:6901' });
});

server.on('upgrade', (req, socket, head) => {
  if (req.url.startsWith('/cdp/')) {
    if (!CDP_TOKEN || req.headers['x-cdp-token'] !== CDP_TOKEN) { socket.destroy(); return; }
    req.url = req.url.slice(4);
    proxy.ws(req, socket, head, { target: 'http://127.0.0.1:9222' });
    return;
  }
  if (!authorized(req)) { socket.destroy(); return; }
  wake();
  vncClients++;
  socket.on('close', () => { vncClients = Math.max(0, vncClients - 1); lastActive = Date.now(); });
  proxy.ws(req, socket, head, { target: 'https://127.0.0.1:6901' });
});

server.listen(PORT, () => console.log('front door on', PORT));

// Watchdog: if a viewer is connected but Brave's window ended up
// minimized/off-screen/not maximized (black screen, tiny window), pull
// it back to fullscreen. Skip when already maximized to avoid a
// once-a-minute resize flicker.
setInterval(async () => {
  if (vncClients === 0 || sleeping) return;
  try {
    const [{ bounds }, fb] = await Promise.all([windowInfo(), fbSize()]);
    if (bounds && fb && bounds.width === fb.width && bounds.height === fb.height) return;
    if (bounds && !fb && bounds.windowState === 'maximized') return;
    await setView(currentView);
  } catch {}
}, 15 * 1000);

setTimeout(() => backup.backup('boot'), 60000);
setInterval(() => { if (!sleeping) backup.backup('interval'); }, 5 * 60 * 1000);
let shuttingDown = false;
async function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(sig, '- backing up profile before exit');
  if (sleeping) { sleeping = false; braveSignal('CONT'); }
  await backup.backup('shutdown');
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
