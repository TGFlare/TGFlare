import { b64, random } from './relay-primitives.js';
import { htmlResponse, permissions, publicHtmlResponse } from './http-responses.js';

export const adminPath = '/admin';
export const logoutPath = adminPath + '/logout';

export const portalStyles = `
:root {
  color-scheme: dark;
  --ink: #eef0f3;
  --muted: #b3bac2;
  --field: #061020;
  --line: #495f7c;
  --accent: #91daff;
  --accent-ink: #122739;
  --danger: #ffb1a9;
  --mono: "Cascadia Mono", "SFMono-Regular", Consolas, monospace;
  background: #0b1629;
  color: var(--ink);
  font: 16px/1.55 system-ui, "PingFang SC", "Microsoft YaHei UI", sans-serif;
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body {
  min-height: 100vh;
  margin: 0;
  padding: clamp(46px, 15vh, 144px) max(21px, 7vw) 48px;
}
main {
  --title-width: 27%;
  --column-gap: clamp(26px, 4vw, 57px);
  --content-offset: calc(var(--title-width) + var(--column-gap));
  width: min(100%, 69rem);
  margin-inline: auto;
}
h1, p, form { margin: 0; }
.panel-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  min-height: 55px;
  border-bottom: 1px solid #666c73;
}
.brand {
  display: flex;
  align-items: center;
  gap: 9px;
  color: #e3e6ea;
  font-size: .9375rem;
  font-weight: 600;
}
.brand-mark { width: 28px; height: 28px; flex: none; }
h1 {
  font-size: clamp(2rem, 4.3vw, 2.65rem);
  font-weight: 600;
  line-height: 1.15;
  letter-spacing: .045em;
}
.portal-content {
  display: grid;
  grid-template-columns: minmax(0, var(--title-width)) minmax(0, 1fr);
  align-items: start;
  gap: var(--column-gap);
  padding-block: clamp(34px, 7vh, 64px) clamp(29px, 6vh, 52px);
}
.portal-identity { min-width: 0; }
.portal-actions {
  min-width: 0;
  padding-top: 2px;
}
.host {
  margin-top: 13px;
  color: var(--muted);
  font: .9375rem/1.58 var(--mono);
  overflow-wrap: anywhere;
}
button, input, .home-link { min-height: 44px; color: inherit; font: inherit; }
button, summary { cursor: pointer; }
button { border: 0; background: transparent; padding: 0; }
button:disabled { opacity: .56; cursor: default; }
.quiet {
  padding-inline: 9px;
  border-radius: 2px;
  color: var(--muted);
  font-size: .875rem;
  white-space: nowrap;
}
.quiet:hover:not(:disabled) { background: #ffffff09; color: var(--ink); }
.panel-header .quiet { margin-inline-end: -9px; }
.link-controls {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 8.5rem;
  align-items: start;
  gap: 8px;
}
.link-field, input {
  min-width: 0;
  border: 1px solid var(--line);
  border-radius: 3px;
  background: var(--field);
  box-shadow: inset 0 1px #000;
}
.link-field {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  min-height: 56px;
  gap: 4px;
  padding-inline-start: 15px;
}
.link-field:focus-within { border-color: #8aa6ba; }
.link-field .quiet {
  flex: none;
  margin: 5px 0;
  padding-inline: 12px;
  border-inline-start: 1px solid #394047;
  border-radius: 0;
  color: #c8cfd7;
}
.link-value {
  min-width: 0;
  padding-block: 16px;
  color: #e3e7ec;
  font: .875rem/1.55 var(--mono);
  overflow-wrap: anywhere;
}
.link-value[aria-label] { color: #a2abb7; letter-spacing: .19em; }
.primary {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 9px;
  min-height: 56px;
  border: 1px solid #9fcce4;
  border-radius: 3px;
  background: var(--accent);
  color: var(--accent-ink);
  box-shadow: inset 0 -2px #254d6533;
  font-size: .9375rem;
  font-weight: 670;
  white-space: nowrap;
  transition: background-color 140ms ease, box-shadow 140ms ease;
}
.primary:hover:not(:disabled) { background: #c3e8fd; }
.primary:active:not(:disabled) { background: #8fc5e7; box-shadow: inset 0 2px 4px #2f57744a; }
.primary[data-copied] { background: #c3e8fd; }
#copy::before {
  content: "";
  flex: 0 0 auto;
  width: 8px;
  height: 10px;
  border: 1px solid currentColor;
  border-radius: 2px;
  box-shadow: -3px 3px 0 -1px var(--accent), -3px 3px currentColor;
  margin-left: 3px;
}
#copy[data-copied]::before {
  width: 9px;
  height: 5px;
  margin: -2px 0 2px;
  border: solid currentColor;
  border-width: 0 0 2px 2px;
  border-radius: 0;
  box-shadow: none;
  transform: rotate(-45deg);
}
.feedback, [role=alert], noscript {
  min-height: 1.45em;
  margin-top: 12px;
  color: var(--muted);
  font-size: .875rem;
  overflow-wrap: anywhere;
}
.feedback[data-result] { color: #c1d8e8; }
[role=alert] { margin-top: 0; color: var(--danger); }
.portal-footer {
  border-top: 1px solid var(--line);
  padding-inline-start: var(--content-offset);
  color: var(--muted);
  font-size: .875rem;
}
summary {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  min-height: 53px;
  padding-block: 10px;
  list-style: none;
}
summary::-webkit-details-marker { display: none; }
summary::after {
  content: "";
  width: 6px;
  height: 6px;
  border: solid currentColor;
  border-width: 0 1px 1px 0;
  transform: translateY(-2px) rotate(45deg);
}
details[open] summary::after { transform: translateY(2px) rotate(225deg); }
.portal-footer p { max-width: 41ch; padding-bottom: 19px; }
.sign-in form { display: grid; gap: 8px; min-width: 0; padding-top: 2px; }
.sign-in form label { color: #d0d6de; font-size: .9375rem; }
input { width: 100%; min-height: 56px; padding: 8px 15px; }
input[aria-invalid=true] { border-color: var(--danger); }
.home-link {
  display: inline-flex;
  align-items: center;
  color: #c8cfd7;
  font-size: .875rem;
  text-underline-offset: 4px;
}
.portal-footer .home-link { min-height: 53px; }
.extra-actions { display: flex; flex-wrap: wrap; gap: 6px 14px; margin-top: 8px; }
.extra-actions .quiet { padding-inline: 4px; color: #b9c9d8; }
.check-list { display: grid; gap: 6px; padding-bottom: 16px; font-size: .875rem; color: #c8cfd7; }
.check-dcs { display: flex; flex-wrap: wrap; gap: 8px 16px; font-family: var(--mono); }
.check-output { white-space: pre-line; }
#relogin { margin-top: 2px; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
::selection { background: var(--accent); color: var(--accent-ink); }
@media (max-width: 760px) {
  body { padding-top: clamp(30px, 9vh, 64px); }
  main { --content-offset: 0px; }
  .portal-content { grid-template-columns: minmax(0, 1fr); gap: 24px; padding-bottom: 26px; }
  .host { margin-top: 8px; }
}
@media (max-width: 560px) {
  .link-controls { grid-template-columns: minmax(0, 1fr); gap: 8px; }
  .link-field { padding-inline-start: 12px; }
  .link-field .quiet { padding-inline: 10px; }
}
@media (prefers-reduced-motion: reduce) {
  .primary { transition: none; }
}
@media (forced-colors: active) {
  .link-field, input, .primary { border: 1px solid ButtonText; }
  .quiet, .primary { color: ButtonText; }
  :focus-visible { outline-color: Highlight; }
}
`;

export function portalLinkActions() {
  const link = document.getElementById('link');
  const feedback = document.getElementById('feedback');
  const copy = document.getElementById('copy');
  const reveal = document.getElementById('reveal');
  const relogin = document.getElementById('relogin');
  const payload = document.getElementById('link-data');
  const copyUniversal = document.getElementById('copy-universal');
  const openApp = document.getElementById('open-app');
  const selfCheck = document.getElementById('self-check');
  const checkOut = document.getElementById('check-output');
  const mask = link.textContent;
  const copyLabel = copy.textContent;
  let credential = payload.content.textContent;
  payload.remove();
  // Count transport time against the session and cover sleep on either clock.
  const limit = Number(link.dataset.ttl) * 1000;
  const wallLimit = Date.now() + Math.max(0, limit - performance.now());
  let hideTimer;
  let copyTimer;
  let reloading = false;

  function toUniversal(url) {
    return url.replace(/^tg:\/\/webproxy\?/, 'https://t.me/webproxy?');
  }

  function resetCopy() {
    clearTimeout(copyTimer);
    copy.textContent = copyLabel;
    delete copy.dataset.copied;
  }

  function hide() {
    clearTimeout(hideTimer);
    if (document.activeElement === link && !reveal.disabled) reveal.focus();
    link.textContent = mask;
    link.setAttribute('aria-label', '代理链接已隐藏');
    link.removeAttribute('tabindex');
    reveal.textContent = '查看链接';
  }

  function show(ms) {
    clearTimeout(hideTimer);
    link.textContent = credential;
    link.removeAttribute('aria-label');
    link.tabIndex = 0;
    reveal.textContent = '收起链接';
    hideTimer = setTimeout(hide, ms);
  }

  function discard() {
    hide();
    resetCopy();
    credential = '';
    copy.disabled = reveal.disabled = true;
    if (copyUniversal) copyUniversal.disabled = true;
    if (openApp) openApp.disabled = true;
    feedback.textContent = '';
  }

  function expire() {
    discard();
    feedback.textContent = '登录已过期。';
    relogin.hidden = false;
  }

  function canUse() {
    if (!credential || document.hidden) return false;
    if (performance.now() < limit && Date.now() < wallLimit) return true;
    expire();
    return false;
  }

  function refresh() {
    if (credential || document.hidden || reloading) return;
    reloading = true;
    location.reload();
  }

  reveal.addEventListener('click', () => {
    if (!canUse()) return;
    if (link.textContent === mask) show(15000);
    else hide();
    feedback.textContent = '请妥善保管此链接。';
  });

  copy.addEventListener('click', async () => {
    if (!canUse()) return;
    resetCopy();
    try {
      await navigator.clipboard.writeText(credential);
      if (!canUse()) return;
      copy.textContent = '已复制';
      copy.dataset.copied = '';
      clearTimeout(copyTimer);
      copyTimer = setTimeout(resetCopy, 2200);
      feedback.textContent = '链接已复制';
    } catch (_e) {
      if (!canUse()) return;
      resetCopy();
      show(30000);
      link.focus();
      const selection = window.getSelection();
      if (!selection) {
        feedback.textContent = '请选中链接后手动复制';
        return;
      }
      const range = document.createRange();
      range.selectNodeContents(link);
      selection.removeAllRanges();
      selection.addRange(range);
      feedback.textContent = '链接已选中，请手动复制';
    } finally {
      if (credential) feedback.dataset.result = '';
    }
  });

  if (copyUniversal) {
    copyUniversal.addEventListener('click', async () => {
      if (!canUse()) return;
      try {
        await navigator.clipboard.writeText(toUniversal(credential));
        if (!canUse()) return;
        feedback.textContent = '通用链接已复制';
        feedback.dataset.result = '';
      } catch (_e) {
        feedback.textContent = '复制失败，请点击「查看链接」手动复制';
      }
    });
  }
  if (openApp) {
    openApp.addEventListener('click', () => {
      if (!canUse()) return;
      location.href = credential;
    });
  }
  if (selfCheck && checkOut) {
    selfCheck.addEventListener('click', async () => {
      if (!canUse()) return;
      selfCheck.disabled = true;
      checkOut.textContent = '检测中…';
      try {
        let edgeRtt = null;
        try {
          const t0 = performance.now();
          const probeRes = await fetch(location.pathname + '?probe=1', { method: 'HEAD', credentials: 'same-origin' });
          if (probeRes.ok) edgeRtt = Math.max(0, Math.round(performance.now() - t0));
        } catch (_e) {}
        const res = await fetch(location.pathname + '?check=1', { method: 'POST', credentials: 'same-origin' });
        if (!res.ok) {
          checkOut.textContent = '检测失败（' + res.status + '）';
          return;
        }
        const info = await res.json();
        const headLine = (edgeRtt !== null ? '本机到节点：' + edgeRtt + 'ms · ' : '') + '边缘节点：' + String(info.colo || 'local');
        const lines = [headLine];
        if (info.dcs && info.dcs.length) {
          lines.push('聊天 TCP：' + info.dcs.map(d => 'DC' + d.dc + ' ' + (d.ok ? d.ms + 'ms' : '失败')).join(' · '));
        }
        if (info.media && info.media.length) {
          lines.push('媒体 KWS：' + info.media.map(d => 'DC' + d.dc + ' ' + (d.ok ? d.ms + 'ms' : '失败')).join(' · '));
        }
        checkOut.textContent = lines.join('\n');
      } catch (_e) {
        checkOut.textContent = '检测请求失败，请稍后重试。';
      } finally {
        selfCheck.disabled = false;
      }
    });
  }

  if (document.hidden) discard();
  else if (canUse()) {
    copy.disabled = reveal.disabled = false;
    if (copyUniversal) copyUniversal.disabled = false;
    if (openApp) openApp.disabled = false;
  }
  setTimeout(expire, Math.max(0, limit - performance.now()));
  addEventListener('pagehide', discard);
  addEventListener('pageshow', event => {
    if (event.persisted) refresh();
  });
  const onVis = () => (document.hidden ? discard() : refresh());
  if (typeof document.addEventListener === 'function') document.addEventListener('visibilitychange', onVis);
  else addEventListener('visibilitychange', onVis);
}

const portalLinkSource = portalLinkActions.toString();

function portalDocument(method, title, content, { layout = '', toolbar = '', script = '', clipboard = false, status = 200, brand = '' } = {}) {
  const nonce = b64(random(18));
  const csp = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; " +
    (script ? "connect-src 'self'; script-src 'nonce-" + nonce + "'; " : '') + "style-src 'nonce-" + nonce + "'";
  const headerBrand = brand || 'Access';
  const body = method === 'HEAD' ? null : `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style nonce="${nonce}">${portalStyles}</style>
</head>
<body>
<main class="${layout}">
  <header class="panel-header">
    <p class="brand">${headerBrand}</p>
    ${toolbar}
  </header>
  ${content}
</main>
${script ? '<script nonce="' + nonce + '">(' + script + ')();</script>' : ''}
</body>
</html>`;
  const clipboardPolicy = clipboard ? '(self)' : '()';
  return htmlResponse(body, csp, permissions + ', clipboard-read=(), clipboard-write=' + clipboardPolicy,
    { status, form: true });
}

const tgflareBrand = '<svg class="brand-mark" aria-hidden="true" viewBox="0 0 64 64"><path fill="#ff9947" d="M1 57Q13 40 32 39Q14 47 1 57"/><path fill="#fff" d="M4 25 62 4 23 34Z"/><path fill="#48beff" d="M23 34 62 4 43 54 29 39 51 15Z"/><path fill="#ff9947" d="M23 34 51 15 29 39 20 46Z"/></svg>TGFlare';

export function portalResponse(method, host, secret, remainingSeconds) {
  const title = 'TGFlare';
  const link = 'tg://webproxy?server=' + encodeURIComponent(host) + '&amp;secret=' + encodeURIComponent(secret);
  const toolbar = `<form action="${logoutPath}" method="post"><button class="quiet" type="submit">退出登录</button></form>`;
  const content = `<section class="portal-content" aria-labelledby="proxy-link">
  <div class="portal-identity">
    <h1 id="proxy-link">代理链接</h1>
    <p class="host">${host}</p>
  </div>
  <div class="portal-actions">
    <div class="link-controls">
      <div class="link-field">
        <code class="link-value" id="link" aria-label="代理链接已隐藏" data-ttl="${remainingSeconds}">•••• •••• ••••</code>
        <button class="quiet" type="button" id="reveal" aria-controls="link" disabled>查看链接</button>
      </div>
      <button class="primary" type="button" id="copy" disabled>一键复制</button>
    </div>
    <div class="extra-actions">
      <button class="quiet" type="button" id="open-app" disabled>直接连接</button>
      <button class="quiet" type="button" id="copy-universal" disabled>复制 t.me 链接</button>
    </div>
    <template id="link-data">${link}</template>
    <p class="feedback" id="feedback" role="status">请妥善保管此链接。</p>
    <a class="home-link" id="relogin" href="${adminPath}" hidden>重新登录</a>
    <noscript><p>请启用 JavaScript 以查看或复制代理链接。</p></noscript>
  </div>
</section>
<details class="portal-footer">
  <summary>如何在 Telegram 里启用</summary>
  <p>点击「直接连接」在当前设备拉起客户端，或点击「一键复制」/「复制 t.me 链接」粘贴到 Telegram 收藏夹后直接点击连接。支持 iOS、Android、Windows、macOS 官方客户端。</p>
</details>
<details class="portal-footer">
  <summary>节点连通检测</summary>
  <div class="check-list">
    <p>仅在点击后执行一次同源检查，不会自动探测。</p>
    <button class="quiet" type="button" id="self-check">开始检测</button>
    <p class="check-output" id="check-output"></p>
  </div>
</details>`;
  return portalDocument(method, title, content, { toolbar, script: portalLinkSource, clipboard: true, brand: tgflareBrand });
}

const publicThemes = [
  ['Field Notes', 'A lightweight archive of engineering notes, architecture checklists, and static reference drafts.', 'Updated periodically.'],
  ['Static Archive', 'Compact reference documentation and plain-text technical summaries served directly from static templates.', 'Read-only edition.'],
  ['Service Reference', 'Internal documentation index covering configuration conventions, caching notes, and maintenance logs.', 'Reference snapshot.'],
  ['Build Journal', 'Short write-ups on release packaging, regression habits, and reproducible static builds.', 'Published quietly.'],
];

export function publicHomeResponse(method, host = '') {
  let hash = 0;
  for (let i = 0; i < host.length; i++) hash = (hash * 31 + host.charCodeAt(i)) >>> 0;
  const [title, summary, footer] = publicThemes[hash % publicThemes.length];
  const label = host ? host.split('.')[0].replace(/[^a-zA-Z0-9-]/g, '') || title : title;
  const body = method === 'HEAD' ? null : `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
:root{color-scheme:light dark;font:16px/1.65 system-ui,-apple-system,Segoe UI,sans-serif}
body{max-width:42rem;margin:10vh auto;padding:0 1.25rem;color:#1f2933}
header{border-bottom:1px solid #d9e2ec;padding-bottom:.75rem;margin-bottom:1.5rem}
h1{font-size:1.75rem;margin:0;letter-spacing:-.02em}
.meta{color:#52606d;font-size:.875rem;margin:.35rem 0 0}
main p{margin:0 0 1rem}
footer{margin-top:2.5rem;padding-top:.75rem;border-top:1px solid #d9e2ec;color:#616e7c;font-size:.85rem}
@media (prefers-color-scheme:dark){body{background:#12161c;color:#e4e7eb}header,footer{border-color:#2f3742}.meta,footer{color:#9aa5b1}}
</style>
</head>
<body>
<header><h1>${title}</h1><p class="meta">${label}</p></header>
<main>
<p>${summary}</p>
<p>Nothing requires interaction on this page. Individual documents are published directly at their canonical paths when available.</p>
</main>
<footer>${footer}</footer>
</body>
</html>`;
  return publicHtmlResponse(body);
}

export function loginResponse(method, error = '', status = 200) {
  return portalDocument(method, '登录', `<section class="portal-content" aria-labelledby="sign-in-title">
  <h1 id="sign-in-title">登录</h1>
  <form action="${adminPath}" method="post">
    <label for="password">访问密码</label>
    <div class="link-controls">
      <input id="password" name="password" type="password" maxlength="256" required autocomplete="current-password"${error ? ' aria-describedby="login-error"' : ''}${status === 401 ? ' aria-invalid="true" autofocus' : ''}>
      <button class="primary" type="submit">登录</button>
    </div>
    ${error ? '<p id="login-error" role="alert">' + error + '</p>' : ''}
  </form>
</section>
<footer class="portal-footer"><a class="home-link" href="/">返回首页</a></footer>`, { status, layout: 'sign-in' });
}
