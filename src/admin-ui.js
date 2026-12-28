import { b64, random } from './relay-primitives.js';
import { htmlResponse, permissions, publicHtmlResponse } from './http-responses.js';

export const adminPath = '/admin';
export const logoutPath = adminPath + '/logout';

export const portalStyles = `
:root {
  color-scheme: dark;
  --ink: #f5f7fb;
  --ink-secondary: rgba(235, 241, 250, 0.62);
  --ink-tertiary: rgba(226, 235, 248, 0.44);
  --sheet-top: rgba(23, 36, 58, 0.86);
  --sheet-bottom: rgba(14, 24, 42, 0.94);
  --sheet-edge: rgba(255, 255, 255, 0.085);
  --hairline: rgba(255, 255, 255, 0.068);
  --well: rgba(6, 13, 25, 0.72);
  --well-edge: rgba(255, 255, 255, 0.095);
  --btn-bg: #0a84ff;
  --btn-hover: #2492ff;
  --btn-active: #0071e3;
  --btn-copied: #2ca857;
  --btn-copied-hover: #33b660;
  --focus: rgba(10, 132, 255, 0.34);
  --danger-ink: #ff8a80;
  --danger-bg: rgba(255, 69, 58, 0.11);
  --danger-edge: rgba(255, 105, 97, 0.28);
  --mono: ui-monospace, "SF Mono", "Cascadia Mono", "JetBrains Mono", Consolas, monospace;
  background: #0b1629;
  color: var(--ink);
  font: 15px/1.5 -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", system-ui, sans-serif;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  text-rendering: optimizeLegibility;
}
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
body {
  min-height: 100vh;
  min-height: 100svh;
  margin: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: clamp(20px, 5vw, 48px);
  padding-bottom: clamp(28px, 9vh, 80px);
  background:
    radial-gradient(90% 55% at 50% -10%, rgba(173, 206, 245, 0.085) 0%, rgba(11, 22, 41, 0) 70%),
    linear-gradient(180deg, #0c182c 0%, #091222 100%);
}
main {
  width: 100%;
  max-width: 468px;
  min-width: 0;
  padding: 22px 26px 26px;
  border: 1px solid var(--sheet-edge);
  border-radius: 22px;
  background: linear-gradient(180deg, var(--sheet-top) 0%, var(--sheet-bottom) 100%);
  -webkit-backdrop-filter: blur(24px) saturate(135%);
  backdrop-filter: blur(24px) saturate(135%);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.085),
    0 2px 6px rgba(2, 8, 20, 0.34),
    0 24px 64px rgba(2, 8, 20, 0.56);
  animation: sheet-enter 180ms cubic-bezier(0.22, 1, 0.36, 1) both;
}
main.sign-in { max-width: 396px; }
@keyframes sheet-enter {
  from { opacity: 0; transform: translateY(6px) scale(0.992); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
h1, p, form { margin: 0; }
.panel-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding-bottom: 16px;
  border-bottom: 1px solid var(--hairline);
}
.brand {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  color: rgba(245, 247, 251, 0.92);
  font-size: 14px;
  font-weight: 600;
  letter-spacing: -0.01em;
}
.brand-mark { width: 22px; height: 22px; flex: none; }
.brand-lock {
  width: 17px;
  height: 17px;
  flex: none;
  color: rgba(235, 241, 250, 0.72);
}
.sheet-body {
  padding-top: 26px;
}
h1 {
  font-size: 23px;
  font-weight: 600;
  line-height: 1.24;
  letter-spacing: -0.02em;
  color: var(--ink);
}
.host {
  margin-top: 5px;
  color: var(--ink-secondary);
  font: 13.5px/1.45 var(--mono);
  letter-spacing: -0.005em;
  overflow-wrap: anywhere;
}
.subtitle {
  margin-top: 5px;
  color: var(--ink-secondary);
  font-size: 13.5px;
  line-height: 1.48;
}
.vault {
  margin-top: 24px;
  display: grid;
  gap: 12px;
}
button, input, .home-link { color: inherit; font: inherit; }
button {
  cursor: pointer;
  border: 0;
  background: transparent;
  padding: 0;
}
button:disabled { opacity: 0.45; cursor: default; }
.quiet {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 32px;
  padding: 0 11px;
  border-radius: 999px;
  color: var(--ink-secondary);
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  transition: background-color 140ms ease, color 140ms ease;
}
.quiet:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.08);
  color: var(--ink);
}
.quiet:active:not(:disabled) {
  background: rgba(255, 255, 255, 0.12);
}
.panel-header .quiet { margin-inline-end: -6px; }
.link-field {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  min-height: 52px;
  padding: 8px 8px 8px 15px;
  border: 1px solid var(--well-edge);
  border-radius: 13px;
  background: var(--well);
  box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.28);
  transition: border-color 150ms ease, box-shadow 150ms ease;
}
.link-field:focus-within {
  border-color: rgba(10, 132, 255, 0.65);
  box-shadow: 0 0 0 3.5px var(--focus), inset 0 1px 2px rgba(0, 0, 0, 0.28);
}
.link-field .quiet {
  flex: none;
  min-height: 36px;
  padding: 0 13px;
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.055);
  color: rgba(235, 241, 250, 0.86);
  font-size: 12.5px;
}
.link-field .quiet:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.11);
  color: #fff;
}
.link-value {
  min-width: 0;
  color: #e9eff8;
  font: 13px/1.52 var(--mono);
  overflow-wrap: anywhere;
  word-break: break-all;
  user-select: all;
  -webkit-user-select: all;
}
.link-value[aria-label] {
  color: rgba(218, 228, 244, 0.56);
  font-size: 14px;
  letter-spacing: 0.18em;
  user-select: none;
  -webkit-user-select: none;
}
.primary {
  --current-btn: var(--btn-bg);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  width: 100%;
  min-height: 48px;
  padding: 0 18px;
  border: 0;
  border-radius: 13px;
  background: var(--current-btn);
  color: #fff;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.24),
    0 1px 2px rgba(2, 8, 20, 0.28);
  font-size: 15px;
  font-weight: 590;
  letter-spacing: -0.01em;
  white-space: nowrap;
  transition: background-color 140ms ease, transform 90ms ease, box-shadow 140ms ease;
}
.primary:hover:not(:disabled) { --current-btn: var(--btn-hover); }
.primary:active:not(:disabled) {
  --current-btn: var(--btn-active);
  transform: scale(0.988);
  box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.18);
}
.primary[data-copied] { --current-btn: var(--btn-copied); }
.primary[data-copied]:hover:not(:disabled) { --current-btn: var(--btn-copied-hover); }
#copy::before {
  content: "";
  flex: 0 0 auto;
  width: 9px;
  height: 11px;
  margin-left: 3px;
  border: 1.5px solid currentColor;
  border-radius: 2.2px;
  box-shadow: -3px 3px 0 -1px var(--current-btn), -3px 3px 0 0 currentColor;
  transform: translateY(-0.5px);
  transition: box-shadow 140ms ease;
}
#copy[data-copied]::before {
  width: 11px;
  height: 6px;
  margin: 0;
  border: solid currentColor;
  border-width: 0 0 2px 2px;
  border-radius: 0;
  box-shadow: none;
  transform: translateY(-2px) rotate(-45deg);
}
.status-row {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px 12px;
  margin-top: 15px;
}
.feedback, noscript p {
  color: var(--ink-tertiary);
  font-size: 13px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.feedback[data-result] { color: rgba(168, 212, 255, 0.92); }
.sign-in form {
  margin-top: 22px;
  display: grid;
  gap: 12px;
}
.sign-in label {
  display: block;
  margin-bottom: -4px;
  color: rgba(235, 241, 250, 0.72);
  font-size: 12.5px;
  font-weight: 500;
}
input {
  width: 100%;
  min-height: 48px;
  padding: 0 15px;
  border: 1px solid var(--well-edge);
  border-radius: 13px;
  background: var(--well);
  color: var(--ink);
  font-size: 15px;
  box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.28);
  transition: border-color 150ms ease, box-shadow 150ms ease;
}
input::placeholder { color: rgba(218, 228, 244, 0.34); }
input:focus {
  outline: none;
  border-color: rgba(10, 132, 255, 0.65);
  box-shadow: 0 0 0 3.5px var(--focus), inset 0 1px 2px rgba(0, 0, 0, 0.28);
}
input[aria-invalid=true] {
  border-color: rgba(255, 105, 97, 0.62);
}
input[aria-invalid=true]:focus {
  border-color: rgba(255, 105, 97, 0.8);
  box-shadow: 0 0 0 3.5px rgba(255, 69, 58, 0.24), inset 0 1px 2px rgba(0, 0, 0, 0.28);
}
.link-field input {
  flex: 1 1 auto;
  width: auto;
  min-width: 0;
  min-height: 36px;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}
.link-field input:focus,
.link-field input[aria-invalid=true]:focus {
  outline: none;
  border-color: transparent;
  box-shadow: none;
}
.link-field.is-invalid {
  border-color: rgba(255, 105, 97, 0.62);
}
.link-field.is-invalid:focus-within {
  border-color: rgba(255, 105, 97, 0.8);
  box-shadow: 0 0 0 3.5px rgba(255, 69, 58, 0.24), inset 0 1px 2px rgba(0, 0, 0, 0.28);
}
[role=alert] {
  padding: 9px 12px;
  border: 1px solid var(--danger-edge);
  border-radius: 10px;
  background: var(--danger-bg);
  color: var(--danger-ink);
  font-size: 13px;
  line-height: 1.45;
}
.home-link {
  display: inline-flex;
  align-items: center;
  min-height: 28px;
  color: var(--ink-secondary);
  font-size: 13px;
  text-decoration: none;
  transition: color 140ms ease;
}
.home-link:hover { color: var(--ink); }
#relogin {
  color: #6cb4ff;
  font-weight: 500;
}
#relogin:hover { color: #96cbff; }
.sheet-footer {
  margin-top: 22px;
  padding-top: 14px;
  border-top: 1px solid var(--hairline);
}
:focus-visible { outline: 2px solid #0a84ff; outline-offset: 2px; }
input:focus-visible, .link-field:focus-within { outline: none; }
::selection { background: rgba(10, 132, 255, 0.45); color: #fff; }
@media (max-width: 520px) {
  body { padding: 16px; }
  main { padding: 20px 18px 22px; border-radius: 20px; }
  .sheet-body { padding-top: 22px; }
  .vault { margin-top: 20px; }
  .link-field { padding: 6px 6px 6px 13px; }
  .link-field .quiet { min-height: 38px; padding: 0 12px; }
  .primary, input { min-height: 50px; }
}
@media (prefers-reduced-motion: reduce) {
  main { animation: none; }
  .quiet, .link-field, .primary, #copy::before, input, .home-link { transition: none; }
}
@media (forced-colors: active) {
  main, .link-field, input, .primary, .link-field .quiet, [role=alert] { border: 1px solid ButtonText; }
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

  if (document.hidden) discard();
  else if (canUse()) copy.disabled = reveal.disabled = false;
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

export function loginFormActions() {
  const input = document.getElementById('password');
  const toggle = document.getElementById('toggle-password');
  if (!input || !toggle) return;
  toggle.hidden = false;
  toggle.addEventListener('click', () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    toggle.textContent = show ? '隐藏' : '显示';
    toggle.setAttribute('aria-pressed', show ? 'true' : 'false');
    input.focus();
  });
}

const portalLoginSource = loginFormActions.toString();

const accessBrand = '<svg class="brand-lock" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="4.5" y="10.5" width="15" height="10" rx="2.8"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/></svg>Access';

function portalDocument(method, title, content, { layout = '', toolbar = '', script = '', clipboard = false, status = 200, brand = '' } = {}) {
  const nonce = b64(random(18));
  const csp = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; " +
    (script ? "script-src 'nonce-" + nonce + "'; " : '') + "style-src 'nonce-" + nonce + "'";
  const headerBrand = brand || accessBrand;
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
  const content = `<section class="sheet-body" aria-labelledby="proxy-link">
  <h1 id="proxy-link">代理链接</h1>
  <p class="host">${host}</p>
  <div class="vault">
    <div class="link-field">
      <code class="link-value" id="link" aria-label="代理链接已隐藏" data-ttl="${remainingSeconds}">•••• •••• ••••</code>
      <button class="quiet" type="button" id="reveal" aria-controls="link" disabled>查看链接</button>
    </div>
    <button class="primary" type="button" id="copy" disabled>一键复制</button>
  </div>
  <template id="link-data">${link}</template>
  <div class="status-row">
    <p class="feedback" id="feedback" role="status">请妥善保管，复制后发至 Telegram 收藏夹点击启用。</p>
    <a class="home-link" id="relogin" href="${adminPath}" hidden>重新登录</a>
  </div>
  <noscript><p>请启用 JavaScript 以查看或复制代理链接。</p></noscript>
</section>`;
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
  return portalDocument(method, '登录', `<section class="sheet-body" aria-labelledby="sign-in-title">
  <h1 id="sign-in-title">登录</h1>
  <p class="subtitle">请输入访问密码以继续。</p>
  <form action="${adminPath}" method="post">
    <label for="password">访问密码</label>
    <div class="link-field${status === 401 ? ' is-invalid' : ''}">
      <input id="password" name="password" type="password" maxlength="256" required autocomplete="current-password" placeholder="输入管理密码"${error ? ' aria-describedby="login-error"' : ''}${status === 401 ? ' aria-invalid="true" autofocus' : ''}>
      <button class="quiet" type="button" id="toggle-password" aria-controls="password" aria-pressed="false" hidden>显示</button>
    </div>
    ${error ? '<p id="login-error" role="alert">' + error + '</p>' : ''}
    <button class="primary" type="submit">登录</button>
  </form>
</section>
<footer class="sheet-footer"><a class="home-link" href="/">返回首页</a></footer>`, { status, layout: 'sign-in', script: portalLoginSource });
}
