import { b64, random } from './relay-primitives.js';
import { htmlResponse, permissions } from './http-responses.js';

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
    } catch {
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

  if (document.hidden) discard();
  else if (canUse()) copy.disabled = reveal.disabled = false;
  setTimeout(expire, Math.max(0, limit - performance.now()));
  addEventListener('pagehide', discard);
  addEventListener('pageshow', event => {
    if (event.persisted) refresh();
  });
  addEventListener('visibilitychange', () => document.hidden ? discard() : refresh());
}

const portalLinkSource = portalLinkActions.toString();

function portalDocument(method, title, content, { layout = '', toolbar = '', script = '', clipboard = false, status = 200 } = {}) {
  const nonce = b64(random(18));
  const csp = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; " +
    (script ? "script-src 'nonce-" + nonce + "'; " : '') + "style-src 'nonce-" + nonce + "'";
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
    <p class="brand"><svg class="brand-mark" aria-hidden="true" viewBox="0 0 64 64"><path fill="#ff9947" d="M1 57Q13 40 32 39Q14 47 1 57"/><path fill="#fff" d="M4 25 62 4 23 34Z"/><path fill="#48beff" d="M23 34 62 4 43 54 29 39 51 15Z"/><path fill="#ff9947" d="M23 34 51 15 29 39 20 46Z"/></svg>TGFlare</p>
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

export function portalResponse(method, host, secret, remainingSeconds) {
  const title = 'TG WEB 代理';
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
    <template id="link-data">${link}</template>
    <p class="feedback" id="feedback" role="status">请妥善保管此链接。</p>
    <a class="home-link" id="relogin" href="${adminPath}" hidden>重新登录</a>
    <noscript><p>请启用 JavaScript 以查看或复制代理链接。</p></noscript>
  </div>
</section>
<details class="portal-footer">
  <summary>如何在 Telegram 里启用</summary>
  <p>把链接粘贴到 Telegram 的「收藏夹」，打开链接，再确认启用代理。</p>
</details>`;
  return portalDocument(method, title, content, { toolbar, script: portalLinkSource, clipboard: true });
}

export function publicHomeResponse(method) {
  return publicPage(method, 'Welcome to nginx!', `<h1>Welcome to nginx!</h1>
<p>This is the default welcome page. Further site configuration may be required.</p>
<p>For documentation and community support, visit <a href="https://nginx.org/">nginx.org</a>.<br>
Commercial support is available at <a href="https://nginx.com/">nginx.com</a>.</p>
<p><em>Thank you for using nginx.</em></p>`);
}

export function loginResponse(method, error = '', status = 200) {
  return portalDocument(method, '登录', `<section class="portal-content" aria-labelledby="sign-in-title">
  <h1 id="sign-in-title">管理登录</h1>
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

function publicPage(method, title, content, form = false, status = 200) {
  const nonce = b64(random(18));
  const csp = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action " + (form ? "'self'; " : "'none'; ") +
    "style-src 'nonce-" + nonce + "'";
  const body = `<!doctype html>
<html lang="${form ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style nonce="${nonce}">
  ${form ? `:root { color-scheme: light dark; font: 16px/1.6 system-ui, sans-serif; }
  body { min-height: 100vh; margin: 0; display: grid; place-items: center; }
  main { margin: 24px; padding: 32px; border: 1px solid GrayText; border-radius: 16px; }
  h1 { margin: 0; font-size: 1.6rem; }
  form { margin-top: 16px; display: grid; gap: 8px; }
  input, button { font: inherit; padding: 6px 10px; }
  a { color: LinkText; }` :
    'body { max-width: 35rem; margin: 0 auto; padding: 0 1rem; font-family: Tahoma, Verdana, Arial, sans-serif; }'}
</style>
</head>
<body>
<main>${content}</main>
</body>
</html>`;
  return htmlResponse(method === 'HEAD' ? null : body, csp,
    permissions + ', clipboard-read=(), clipboard-write=()', { status, form });
}
