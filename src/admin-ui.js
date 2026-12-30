import { b64, random } from './relay-primitives.js';
import { disguiseHtmlResponse, htmlResponse, permissions } from './http-responses.js';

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
.sheet-body { padding-top: 26px; }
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
.vault {
  margin-top: 24px;
  display: grid;
  gap: 12px;
}
button, .home-link { color: inherit; font: inherit; }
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
  text-decoration: none;
  transition: background-color 140ms ease, color 140ms ease;
}
.quiet:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.08);
  color: var(--ink);
}
.quiet:active:not(:disabled) { background: rgba(255, 255, 255, 0.12); }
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
#relogin { color: #6cb4ff; font-weight: 500; }
#relogin:hover { color: #96cbff; }
:focus-visible { outline: 2px solid #0a84ff; outline-offset: 2px; }
.link-field:focus-within { outline: none; }
::selection { background: rgba(10, 132, 255, 0.45); color: #fff; }
@media (max-width: 520px) {
  body { padding: 16px; }
  main { padding: 20px 18px 22px; border-radius: 20px; }
  .sheet-body { padding-top: 22px; }
  .vault { margin-top: 20px; }
  .link-field { padding: 6px 6px 6px 13px; }
  .link-field .quiet { min-height: 38px; padding: 0 12px; }
  .primary { min-height: 50px; }
}
@media (prefers-reduced-motion: reduce) {
  main { animation: none; }
  .quiet, .link-field, .primary, #copy::before, .home-link { transition: none; }
}
@media (forced-colors: active) {
  main, .link-field, .primary, .link-field .quiet { border: 1px solid ButtonText; }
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

  if (document.hidden) hide();
  else if (canUse()) copy.disabled = reveal.disabled = false;
  setTimeout(expire, Math.max(0, limit - performance.now()));
  addEventListener('pagehide', discard);
  addEventListener('pageshow', event => {
    if (event.persisted && !credential) expire();
  });
  const onVis = () => {
    if (document.hidden) {
      hide();
      return;
    }
    if (!credential) expire();
    else canUse();
  };
  if (typeof document.addEventListener === 'function') document.addEventListener('visibilitychange', onVis);
  else addEventListener('visibilitychange', onVis);
}

const portalLinkSource = portalLinkActions.toString();

export function loginFormActions() {
  const input = document.getElementById('k');
  const toggle = document.getElementById('t');
  if (!input || !toggle) return;
  toggle.hidden = false;
  toggle.addEventListener('click', () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    toggle.textContent = show ? 'Hide' : 'Show';
    toggle.setAttribute('aria-pressed', show ? 'true' : 'false');
    input.focus();
  });
}

const portalLoginSource = loginFormActions.toString();

const tgflareBrand = '<svg class="brand-mark" aria-hidden="true" viewBox="0 0 64 64"><path fill="#ff9947" d="M1 57Q13 40 32 39Q14 47 1 57"/><path fill="#fff" d="M4 25 62 4 23 34Z"/><path fill="#48beff" d="M23 34 62 4 43 54 29 39 51 15Z"/><path fill="#ff9947" d="M23 34 51 15 29 39 20 46Z"/></svg>TGFlare';

export function portalResponse(method, host, secret, remainingSeconds = 900) {
  const nonce = b64(random(18));
  const csp = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'nonce-" + nonce + "'; style-src 'nonce-" + nonce + "'";
  const link = 'tg://webproxy?server=' + encodeURIComponent(host) + '&amp;secret=' + encodeURIComponent(secret);
  const body = method === 'HEAD' ? null : `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>TGFlare</title>
<style nonce="${nonce}">${portalStyles}</style>
</head>
<body>
<main>
  <header class="panel-header">
    <p class="brand">${tgflareBrand}</p>
    <a class="quiet" href="/">退出登录</a>
  </header>
  <section class="sheet-body" aria-labelledby="proxy-link">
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
      <a class="home-link" id="relogin" href="/" hidden>重新登录</a>
    </div>
    <noscript><p>请启用 JavaScript 以查看或复制代理链接。</p></noscript>
  </section>
</main>
<script nonce="${nonce}">(${portalLinkSource})();</script>
</body>
</html>`;
  return htmlResponse(body, csp, permissions + ', clipboard-read=(), clipboard-write=(self)', { form: true });
}

const disguiseFields = ['code', 'key', 'passphrase', 'access', 'pin', 'token'];

const disguiseArchetypes = [
  {
    eyebrow: 'Draft Review',
    title: 'Protected Draft',
    summary: 'This working copy is kept private while edits are underway. Enter the passcode to open it.',
    label: 'Passcode',
    placeholder: 'Enter passcode',
    button: 'Continue',
    footer: 'Unpublished document copy.',
    invalid: 'Passcode not recognized. Please try again.',
    rate: 'Too many attempts. Please wait a moment and try again.',
    busy: 'Document service is temporarily unavailable.',
  },
  {
    eyebrow: 'Staging',
    title: 'Preview Environment',
    summary: 'Access to this pre-release snapshot is restricted to reviewers with a shared access key.',
    label: 'Access key',
    placeholder: 'Enter access key',
    button: 'Open preview',
    footer: 'Non-production preview build.',
    invalid: 'Access key not recognized. Please check and retry.',
    rate: 'Rate limit reached. Please retry shortly.',
    busy: 'Preview environment is temporarily unavailable.',
  },
  {
    eyebrow: 'Archive',
    title: 'Shared Archive',
    summary: 'This static collection contains read-only reference files shared outside the public index.',
    label: 'Archive key',
    placeholder: 'Enter archive key',
    button: 'Unlock',
    footer: 'Read-only static bundle.',
    invalid: 'Incorrect archive key. Try again.',
    rate: 'Too many requests. Please wait before trying again.',
    busy: 'Archive is temporarily unavailable.',
  },
  {
    eyebrow: 'Review Copy',
    title: 'Client Proof',
    summary: 'A private review page prepared for feedback prior to final delivery. Enter your review code below.',
    label: 'Review code',
    placeholder: 'Enter review code',
    button: 'View proof',
    footer: 'Prepared for review.',
    invalid: 'Review code not accepted. Please verify and retry.',
    rate: 'Too many tries. Please pause briefly before retrying.',
    busy: 'Review copy is temporarily unavailable.',
  },
  {
    eyebrow: 'Reference',
    title: 'Internal Reference',
    summary: 'Configuration checklists and plain-text technical notes intended for team circulation only.',
    label: 'Entry code',
    placeholder: 'Enter entry code',
    button: 'Proceed',
    footer: 'Reference edition.',
    invalid: 'Entry code not valid. Please try again.',
    rate: 'Attempt limit reached. Please try again later.',
    busy: 'Reference index is temporarily unavailable.',
  },
  {
    eyebrow: 'Release',
    title: 'Release Gate',
    summary: 'Release notes and verification artifacts for this milestone are gated until sign-off completes.',
    label: 'Gate passphrase',
    placeholder: 'Enter passphrase',
    button: 'Enter',
    footer: 'Milestone verification package.',
    invalid: 'Passphrase did not match. Please try again.',
    rate: 'Too many attempts. Please wait a minute.',
    busy: 'Release package is temporarily unavailable.',
  },
  {
    eyebrow: 'Notebook',
    title: 'Project Notes',
    summary: 'Short architecture drafts and meeting summaries kept off search indexes while active.',
    label: 'Note password',
    placeholder: 'Enter password',
    button: 'Open notes',
    footer: 'Updated periodically.',
    invalid: 'Incorrect password. Please try again.',
    rate: 'Too many attempts. Please slow down and retry.',
    busy: 'Notebook is temporarily unavailable.',
  },
  {
    eyebrow: 'Reading Room',
    title: 'Private Reader',
    summary: 'A focused reading view for long-form technical drafts shared via direct link.',
    label: 'Reader key',
    placeholder: 'Enter reader key',
    button: 'Read',
    footer: 'Direct-link edition.',
    invalid: 'Reader key not recognized. Please try again.',
    rate: 'Too many attempts. Please try again shortly.',
    busy: 'Reader view is temporarily unavailable.',
  },
];

const disguisePalettes = [
  // Clean paper light
  { scheme: 'light', bg: '#f6f7f9', card: '#ffffff', edge: '#e2e6ed', ink: '#18202c', muted: '#5a6577', well: '#f8f9fb', wellEdge: '#cfd6e2', btn: '#1d4ed8', btnHover: '#1e40af', btnInk: '#ffffff', accent: '#1d4ed8', errBg: '#fef2f2', errEdge: '#fecaca', errInk: '#991b1b', font: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif' },
  // Warm ivory editorial
  { scheme: 'light', bg: '#f5f1e8', card: '#fdfbf7', edge: '#e4dccd', ink: '#262118', muted: '#6b6252', well: '#f8f4ec', wellEdge: '#d6ccb8', btn: '#2d261c', btnHover: '#17130e', btnInk: '#fdfbf7', accent: '#8c5a2b', errBg: '#fbf2ef', errEdge: '#e8c4b8', errInk: '#7d2f1a', font: 'Iowan Old Style, "Palatino Linotype", Georgia, serif' },
  // Cool slate light
  { scheme: 'light', bg: '#edf1f5', card: '#f9fbfd', edge: '#d5dde7', ink: '#16202e', muted: '#536275', well: '#ffffff', wellEdge: '#c6d1df', btn: '#0f766e', btnHover: '#115e59', btnInk: '#ffffff', accent: '#0f766e', errBg: '#fdf2f2', errEdge: '#f5c2c7', errInk: '#842029', font: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif' },
  // Soft neutral gray
  { scheme: 'light', bg: '#f2f2f0', card: '#ffffff', edge: '#dededb', ink: '#1f1f1d', muted: '#60605a', well: '#f7f7f5', wellEdge: '#d0d0ca', btn: '#262624', btnHover: '#111110', btnInk: '#ffffff', accent: '#4b5563', errBg: '#fdf3f2', errEdge: '#f3c6c0', errInk: '#8a2c22', font: '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif' },
  // Crisp charcoal dark
  { scheme: 'dark', bg: '#111316', card: '#191c21', edge: '#2a2f38', ink: '#eef1f5', muted: '#959fad', well: '#101216', wellEdge: '#323844', btn: '#e6eaf0', btnHover: '#ffffff', btnInk: '#111316', accent: '#9bb4d8', errBg: 'rgba(239,68,68,0.12)', errEdge: 'rgba(248,113,113,0.34)', errInk: '#fca5a5', font: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif' },
  // Subtle pine dark
  { scheme: 'dark', bg: '#0f1615', card: '#16201e', edge: '#253532', ink: '#eaf1ef', muted: '#8fa5a0', well: '#0d1312', wellEdge: '#2e423e', btn: '#2c8a7b', btnHover: '#359e8d', btnInk: '#f4fbf9', accent: '#5db9a8', errBg: 'rgba(248,113,113,0.11)', errEdge: 'rgba(248,113,113,0.32)', errInk: '#fda4af', font: 'system-ui, -apple-system, "Segoe UI", sans-serif' },
];

function hostHash(host) {
  let h = 2166136261;
  for (let i = 0; i < host.length; i++) {
    h ^= host.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

export function disguiseFieldName(host = '') {
  const h = hostHash(host);
  return disguiseFields[(h >>> 7) % disguiseFields.length];
}

function escapeAttr(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

export function disguiseResponse(method, host = '', { errorKind = '', status = 200 } = {}) {
  const h = hostHash(host);
  const arch = disguiseArchetypes[h % disguiseArchetypes.length];
  const pal = disguisePalettes[(h >>> 3) % disguisePalettes.length];
  const layout = (h >>> 11) % 3;
  const field = disguiseFieldName(host);
  const labelHost = escapeAttr(host ? host.split('.')[0].replace(/[^a-zA-Z0-9-]/g, '') || arch.eyebrow : arch.eyebrow);
  const error = errorKind === 'invalid' ? arch.invalid : errorKind === 'rate' ? arch.rate : errorKind === 'busy' ? arch.busy : '';
  const nonce = b64(random(18));
  const csp = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'nonce-" + nonce + "'; style-src 'nonce-" + nonce + "'";

  const layoutCss = layout === 0
    ? 'body{display:flex;align-items:center;justify-content:center;padding:24px}main{width:100%;max-width:420px;padding:32px;border-radius:14px;border:1px solid var(--edge);background:var(--card);box-shadow:0 10px 30px rgba(0,0,0,.06)}'
    : layout === 1
      ? 'body{padding:clamp(32px,9vh,88px) 24px}main{max-width:520px;margin:0 auto;padding:28px 0;border-top:2px solid var(--accent)}'
      : 'body{padding:0}header.bar{border-bottom:1px solid var(--edge);background:var(--card);padding:14px 24px;font-size:13px;color:var(--muted)}header.bar strong{color:var(--ink);font-weight:600;margin-right:10px}.wrap{max-width:440px;margin:clamp(40px,10vh,96px) auto;padding:0 24px}main{padding:28px;border:1px solid var(--edge);border-radius:10px;background:var(--card)}';

  const css = `:root{color-scheme:${pal.scheme};--bg:${pal.bg};--card:${pal.card};--edge:${pal.edge};--ink:${pal.ink};--muted:${pal.muted};--well:${pal.well};--well-edge:${pal.wellEdge};--btn:${pal.btn};--btn-hover:${pal.btnHover};--btn-ink:${pal.btnInk};--accent:${pal.accent};--err-bg:${pal.errBg};--err-edge:${pal.errEdge};--err-ink:${pal.errInk};font:15px/1.55 ${pal.font};background:var(--bg);color:var(--ink);-webkit-font-smoothing:antialiased}*,*::before,*::after{box-sizing:border-box}[hidden]{display:none!important}body{min-height:100vh;min-height:100svh;margin:0}h1,p,form{margin:0}${layoutCss}.tag{display:inline-block;margin-bottom:10px;font-size:11.5px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--accent)}h1{font-size:24px;font-weight:650;line-height:1.25;letter-spacing:-.02em}.desc{margin-top:8px;color:var(--muted);font-size:14.5px;line-height:1.58}form{margin-top:22px;display:grid;gap:12px}label{font-size:13px;font-weight:550;color:var(--ink);margin-bottom:-4px}.field{display:flex;align-items:center;gap:8px;min-height:46px;padding:4px 6px 4px 12px;border:1px solid var(--well-edge);border-radius:8px;background:var(--well)}.field:focus-within{border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 18%,transparent)}.field.inv{border-color:var(--err-ink)}input{flex:1 1 auto;min-width:0;min-height:36px;border:0;background:transparent;color:var(--ink);font:inherit;outline:none}.tog{flex:none;border:0;background:transparent;color:var(--muted);font:500 12.5px/1 inherit;padding:8px 10px;border-radius:6px;cursor:pointer}.tog:hover{color:var(--ink)}.err{padding:9px 12px;border:1px solid var(--err-edge);border-radius:8px;background:var(--err-bg);color:var(--err-ink);font-size:13px;line-height:1.45}.go{min-height:46px;padding:0 18px;border:0;border-radius:8px;background:var(--btn);color:var(--btn-ink);font:600 14.5px/1 inherit;cursor:pointer;transition:background-color 140ms ease}.go:hover{background:var(--btn-hover)}footer{margin-top:20px;padding-top:14px;border-top:1px solid var(--edge);font-size:12.5px;color:var(--muted);display:flex;justify-content:space-between;gap:12px}.site-id{overflow-wrap:anywhere}:focus-visible{outline:2px solid var(--accent);outline-offset:2px}.field input:focus-visible{outline:none}@media(max-width:480px){main{padding:22px 18px}.wrap{margin:32px auto;padding:0 16px}.go,.field{min-height:48px}}`;

  const inner = `<main>
  ${layout === 2 ? '' : `<p class="tag">${arch.eyebrow}</p>`}
  <h1>${arch.title}</h1>
  <p class="desc">${arch.summary}</p>
  <form action="/" method="post">
    <label for="k">${arch.label}</label>
    <div class="field${errorKind === 'invalid' ? ' inv' : ''}">
      <input id="k" name="${field}" type="password" maxlength="256" required autocomplete="current-password" placeholder="${arch.placeholder}"${error ? ' aria-describedby="m"' : ''}${errorKind === 'invalid' ? ' aria-invalid="true" autofocus' : ''}>
      <button class="tog" type="button" id="t" aria-controls="k" aria-pressed="false" hidden>Show</button>
    </div>
    ${error ? `<p class="err" id="m" role="alert">${error}</p>` : ''}
    <button class="go" type="submit">${arch.button}</button>
  </form>
  <footer><span>${arch.footer}</span><span class="site-id">${labelHost}</span></footer>
</main>`;

  const wrapped = layout === 2
    ? `<header class="bar"><strong>${labelHost}</strong>${arch.eyebrow}</header><div class="wrap">${inner}</div>`
    : inner;

  const body = method === 'HEAD' ? null : `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${arch.title}</title>
<style nonce="${nonce}">${css}</style>
</head>
<body>
${wrapped}
<script nonce="${nonce}">(${portalLoginSource})();</script>
</body>
</html>`;

  return disguiseHtmlResponse(body, csp, permissions + ', clipboard-read=(), clipboard-write=()', status);
}
