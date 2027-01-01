import { b64, random } from './relay-primitives.js';
import { disguiseHtmlResponse, htmlResponse, permissions } from './http-responses.js';

export const portalStyles = `
:root{color-scheme:light;--ink:#091f46;--blue:#055edb;--muted:#475e79;font:16px/1.5 "Segoe UI","PingFang SC","Microsoft YaHei UI",system-ui,sans-serif;color:var(--ink);background:#f4faff}
*{box-sizing:border-box}
[hidden]{display:none!important}
body,p,h1{margin:0}
button,#exit{font:inherit;color:inherit;cursor:pointer;border:none;background:none;display:inline-flex;align-items:center;justify-content:center;gap:.55em;min-height:44px;padding:0;text-decoration:none}
button:disabled{opacity:.45;cursor:default;transform:none}
button:focus-visible,#exit:focus-visible,code:focus-visible{outline:3px solid #0065c8;outline-offset:4px}
button:hover:not(:disabled),#exit:hover{color:var(--blue)}
button:active:not(:disabled),#exit:active{transform:translateY(1px)}
.icon{width:1.25em;height:1.25em;stroke:currentColor;stroke-width:1.75;fill:none;stroke-linecap:round;stroke-linejoin:round;flex-shrink:0}
header{display:flex;align-items:center;justify-content:space-between;padding:clamp(22px,4.6vh,60px) 5.5vw 0;z-index:1}
.brand{display:flex;align-items:center;gap:8px;font:italic 900 30px/1 "Segoe UI",Arial,sans-serif;letter-spacing:-1.4px}
.brand svg{width:47px}
#exit{font-size:15px;font-weight:500;gap:10px}
.panel{grid-area:1/2;width:min(69%,460px);margin-left:10%;position:relative}
h1{font-size:clamp(36px,3.35vw,56px);letter-spacing:-.018em;font-weight:700;line-height:1.28}
h1::after{content:"";display:inline-block;vertical-align:.035em;background:linear-gradient(120deg,#ffb03d,#ff5d13);width:.18em;height:.18em;border-radius:50%;margin-left:.14em}
.host{margin:14px 0 37px;font:500 clamp(17px,1.37vw,23px)/1.45 "Segoe UI",sans-serif;letter-spacing:.015em;display:flex;align-items:center;gap:10px;overflow-wrap:anywhere;color:var(--muted)}
.host svg{width:1.04em}
.field{display:flex;align-items:center;gap:10px;border:1px solid #c8daef;background:linear-gradient(110deg,#eef6ff99,#f5faff66);padding:7px 18px;border-radius:16px;min-height:64px;box-shadow:0 2px 5px #2b77c908 inset,0 1px white}
.field>.icon{color:#55718d}
code{flex:1;min-width:0;letter-spacing:.115em;font:600 17px/1.45 "Segoe UI",sans-serif;color:#486685;user-select:none;-webkit-user-select:none}
#reveal{font-size:15px;color:#095abf;font-weight:600;flex:none}
#reveal:hover:not(:disabled){color:#003b9b}
.field.open{flex-wrap:wrap}
.open>.icon{order:-1}
.open code{order:2;flex-basis:100%;font:14px/1.6 Consolas,monospace;letter-spacing:0;overflow-wrap:anywhere;user-select:all;-webkit-user-select:all;color:var(--ink);padding-bottom:6px}
.open #reveal{margin-left:auto}
.open .slash{display:block}
.slash,.done,.copied .pages{display:none}
.copied .done{display:inline}
.primary{display:flex;width:100%;margin:16px 0 22px;border-radius:16px;min-height:64px;background:linear-gradient(109deg,#006df0,#024ee9 84%);color:white;font-size:19px;font-weight:600;letter-spacing:.025em;box-shadow:0 1px 2px #93d6ff inset,0 -2px 3px #0031b755 inset,0 9px 22px -8px #086cff70;border:1px solid #015ee2;transition:box-shadow .18s,transform .18s;position:relative}
.primary:hover:not(:disabled){color:white;box-shadow:0 2px 3px #98daff inset,0 -2px 3px #0031b755 inset,0 10px 25px -7px #086cff99}
.primary:active:not(:disabled){transform:scale(.99)}
.helper{font-size:15px;color:var(--muted);display:flex;gap:.55em;align-items:flex-start;line-height:1.65;text-wrap:balance}
.helper svg{margin-top:.19em;color:#507096}
#notice{font-size:14px;font-weight:600;color:#004bab}
#notice:not(:empty){margin-top:12px}
#notice:empty{position:absolute}
.relogin{display:inline-flex;align-items:center;margin-top:10px;color:var(--blue);font-size:14px;font-weight:600;text-decoration:none}
.relogin:hover{text-decoration:underline}
.tracer{opacity:0;stroke-dasharray:80 920;stroke-dashoffset:80}
.flying .tracer{animation:trace .73s ease-out}
.flying .aircraft{animation:lift .75s cubic-bezier(.3,.01,.22,1)}
@keyframes trace{10%,80%{opacity:1}to{stroke-dashoffset:-1000;opacity:0}}
@keyframes lift{36%{transform:translate(14px,-10px)}}
body{min-height:100vh;min-height:100svh;display:grid;grid-template-rows:auto 1fr;isolation:isolate;position:relative;
 background:radial-gradient(ellipse 58% 64% at 79% 47%,white 12%,#ffffffc4 46%,transparent 84%),
 radial-gradient(ellipse 58% 45% at 12% 35%,#b5daff,transparent 87%),
 linear-gradient(169deg,#f2fbff 2%,#d6ebff 40%,#fbfdff 68%,#daeaff)}
main{display:grid;align-items:center;justify-content:center;overflow:clip;grid-template-columns:min(56%,963px) min(44%,757px);padding:30px 0 clamp(102px,23svh,345px)}
.scene{grid-area:1/1;display:contents;pointer-events:none}
.jet{grid-area:1/1;width:min(100%,91svh);height:0;justify-self:center;position:relative}
.art{width:100%;transform:translateY(-50%);overflow:visible}
.alps{position:absolute;bottom:0;left:0;width:100%;height:min(39svh,35vw);z-index:-1;pointer-events:none;overflow:visible}
@media(min-width:761px) and (min-aspect-ratio:19/10){
 .jet{width:min(95%,95svh);left:6%}
}
@media(min-width:761px) and (max-height:640px){
 header{padding-top:12px}
 main{padding:14px 0 65px}
 .alps{height:21svh}
 h1{font-size:34px}.host{margin:8px 0 16px}
 .field,.primary{min-height:54px}.primary{margin:10px 0 12px}
}
@media(max-width:1100px){main{grid-template-columns:51% 49%}.panel{width:82%;margin-left:6%}.field{padding-inline:13px}.helper{font-size:14px}}
@media(max-width:760px) and (min-height:501px),(max-aspect-ratio:9/10),(max-width:539px){
body{background:radial-gradient(ellipse 90% 32% at 34% 22%,#c0e1ff,transparent),linear-gradient(145deg,#eff9ff,#dfedff 26%,#fff 57%,#f5faff)}
header{padding:15px max(6vw,20px) 0}
.brand{font-size:23px;gap:7px}.brand svg{width:36px}#exit{font-size:14px}
main{display:flex;flex-direction:column;justify-content:center;padding:0 0 6svh}
.panel{width:min(87%,440px);margin:0}
.scene{display:block;position:relative;width:100%;height:clamp(176px,38svh,440px);margin-bottom:1rem;isolation:isolate;mask-image:linear-gradient(black 75%,transparent 100%)}
.alps{height:56%;bottom:-2%;width:100%}
.jet{width:min(104vw,42svh,575px);position:absolute;top:40%;left:50%;transform:translateX(-50%)}
h1{font-size:34px}
.host{margin:8px 0 23px;font-size:17px}
.primary,.field{min-height:58px;border-radius:14px}
.primary{margin:14px 0 18px;font-size:18px}
code{letter-spacing:.085em}
.helper{font-size:14px}
}
@media(max-width:375px){.field{gap:7px;padding-inline:12px}code{font-size:15px;letter-spacing:.045em}#reveal{font-size:14px}}
@media(max-height:690px) and (max-width:760px) and (min-height:501px),(max-height:500px) and (max-width:539px){
header{padding-top:8px}.scene{height:29svh;margin-bottom:5px}.jet{width:38svh;top:43%}main{padding-bottom:19px}h1{font-size:29px}.primary,.field{min-height:52px}.host{margin:5px 0 16px}.primary{margin:10px 0 14px}
}
@media(max-height:500px) and (min-width:540px) and (max-width:760px){
 header{padding:3px 5vw 0}.brand{font-size:21px;gap:7px}.brand svg{width:31px}#exit{font-size:14px}
 main{grid-template-columns:46% 54%;padding:0 0 30px}
 .alps{height:18svh}
 .panel{width:92%;margin-left:0}
 h1{font-size:25px}.host{margin:3px 0 10px;font-size:16px}
 .field{padding:2px 10px;min-height:46px;gap:7px}
 code{font-size:14px;letter-spacing:.05em}
 #reveal{font-size:14px;gap:5px}
 .primary{min-height:46px;font-size:16px;margin:9px 0}
 .helper{line-height:1.45}
}
.helper span{word-break:keep-all;overflow-wrap:anywhere}
@media(max-width:350px),(min-width:540px) and (max-width:640px) and (max-height:500px){
 .helper span{max-width:14em;text-wrap:wrap}
}
@media(min-width:761px) and (min-aspect-ratio:9/10){
 .panel::before{content:"";position:absolute;inset:-10% -15%;pointer-events:none;z-index:-1;opacity:0;background:radial-gradient(ellipse closest-side at 50% 80%,white 63%,transparent 100%) 0 100% / 100% 100%;transition:opacity .2s}
 .panel:has(.open)::before{opacity:.92}
}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
@media(forced-colors:active){button,#exit,.field{border:1px solid ButtonText}}
`;

const brandMarkSvg = `<svg viewBox="0 0 72 60" aria-hidden="true"><defs><linearGradient id="markUpper" x1=".3" y1=".1" x2=".54" y2=".98"><stop stop-color="#76e4ff"/><stop offset=".75" stop-color="#179efa"/><stop offset="1" stop-color="#0065df"/></linearGradient><linearGradient id="markLower" x1=".33" y1=".22" x2=".77" y2=".88"><stop stop-color="#31bfff"/><stop offset=".54" stop-color="#007aff"/><stop offset="1" stop-color="#0842bf"/></linearGradient></defs><path fill="url(#markUpper)" d="M4 23 66 3Q71 1.5 69 7L26 34 4 27Q-1 25 4 23"/><path fill="#0557c3" d="M26 34 4 27 24 30 66 4Z"/><path fill="#08328f" d="M20 50 28 31 42 40Z"/><path fill="#ff8120" d="M25 32 67 3 31 39 20 50Z"/><path fill="#fff" d="M27 36 67 3 34 41Z"/><path fill="url(#markLower)" d="M29 38 66 3Q71 1.5 69 7L49 54Q47.5 58 44 54Z"/><path fill="#0052ce" opacity=".48" d="M66 9 49 54Q47.5 58 44 54L40 50Z"/></svg>`;

const portalArtSvg = `<div class="scene" aria-hidden="true">
<svg class="alps" viewBox="0 0 1600 400" preserveAspectRatio="none" aria-hidden="true">
<defs>
<linearGradient id="snow" x2="0" y2="1"><stop stop-color="#7daee2"/><stop offset=".6" stop-color="#c6e3ff"/><stop offset="1" stop-color="white"/></linearGradient>
<linearGradient id="fog" x2="0" y2="1"><stop stop-color="#f5fbff" stop-opacity="0"/><stop offset=".9" stop-color="#f8fcff"/></linearGradient>
<radialGradient id="sunlight"><stop stop-color="#fff4da"/><stop offset=".46" stop-color="#ffe2bc" stop-opacity=".48"/><stop offset="1" stop-color="#fff5eb" stop-opacity="0"/></radialGradient>
<radialGradient id="mist"><stop stop-color="#fffaf1"/><stop offset="1" stop-color="#f7fbff" stop-opacity="0"/></radialGradient>
<linearGradient id="foothill" x2="1" y2=".18"><stop stop-color="#5282bc"/><stop offset=".68" stop-color="#b1ceec"/><stop offset="1" stop-color="#f4f9ff"/></linearGradient>
</defs>
<ellipse cx="721" cy="292" rx="660" ry="281" fill="url(#sunlight)"/>
<g id="summits"></g>
</svg>
<div class="jet"><svg class="art" viewBox="0 0 800 700">
<defs>
<linearGradient id="far" x1=".26" y1="0" x2=".72" y2=".86"><stop stop-color="#80c3ff"/><stop offset=".28" stop-color="#fff"/><stop offset=".41" stop-color="#f8fdff"/><stop offset=".6" stop-color="#cae8ff"/><stop offset=".8" stop-color="#90c9ff"/><stop offset="1" stop-color="#f1fdff"/></linearGradient>
<linearGradient id="side" x1="0" y1=".45" x2="1" y2=".3"><stop stop-color="#9fdfff"/><stop offset=".08" stop-color="#318fff"/><stop offset=".36" stop-color="#002eae"/><stop offset=".5" stop-color="#0072ff"/><stop offset=".85" stop-color="#8ddbff"/><stop offset="1" stop-color="#84bfff"/></linearGradient>
<linearGradient id="near" x1=".27" y1=".27" x2=".82" y2=".81"><stop stop-color="#ecffff"/><stop offset=".18" stop-color="#7fe1ff"/><stop offset=".34" stop-color="#2dabff"/><stop offset=".65" stop-color="#0077ff"/><stop offset=".82" stop-color="#0251e3"/><stop offset=".97" stop-color="#072cb9"/></linearGradient>
<linearGradient id="nose" x1="0" x2=".85" y2="1"><stop stop-color="white"/><stop offset=".37" stop-color="#86f5ff"/><stop offset=".72" stop-color="#87beff" stop-opacity=".06"/><stop offset="1" stop-color="#1085ff" stop-opacity=".42"/></linearGradient>
<linearGradient id="gleam" x1=".31" y1=".36" x2=".77" y2=".84"><stop stop-color="#fff" stop-opacity="0"/><stop offset=".59" stop-color="#c8ffff" stop-opacity=".09"/><stop offset=".605" stop-color="#90f4ff" stop-opacity=".52"/><stop offset=".665" stop-color="#b2ecff" stop-opacity=".12"/><stop offset=".92" stop-color="#fff" stop-opacity="0"/></linearGradient>
<linearGradient id="keel" x1=".27" y1=".86" x2=".81" y2=".14"><stop stop-color="#ff6200"/><stop offset=".12" stop-color="#ff9722"/><stop offset=".22" stop-color="#ffdb80"/><stop offset=".42" stop-color="#ff7e03"/><stop offset=".66" stop-color="#ff4606"/><stop offset=".92" stop-color="#ffc353"/><stop offset="1" stop-color="white"/></linearGradient>
<linearGradient id="wake" gradientUnits="userSpaceOnUse" x1="99" x2="320"><stop stop-color="#a3dbff" stop-opacity="0"/><stop offset=".47" stop-color="#56b5ff" stop-opacity=".39"/><stop offset=".87" stop-color="#168dff" stop-opacity=".73"/><stop offset="1" stop-color="#55c6ff" stop-opacity=".22"/></linearGradient>
<linearGradient id="ember" gradientUnits="userSpaceOnUse" x1="44" x2="310"><stop stop-color="#ffe6c1" stop-opacity="0"/><stop offset=".48" stop-color="#ffb758" stop-opacity=".65"/><stop offset="1" stop-color="#ff821a"/></linearGradient>
<filter id="blur"><feGaussianBlur stdDeviation="5"/></filter>
<path id="star" d="M0-23Q1-2 23 0 1 1 0 23-1 1-23 0-1-1 0-23" fill="#fff"/>
</defs>
<g class="aircraft">
<path d="M44 539Q176 499 324 407Q186 513 44 539" fill="url(#ember)"/>
<path d="M114 551Q221 505 327 429Q224 511 114 551" fill="white" opacity=".78"/>
<path d="M99 590Q211 534 319 446Q225 539 99 590" fill="url(#wake)"/>
<path d="M85 294 726 107 320 395 89 307Q81 303 85 294" fill="url(#side)"/>
<path d="M86 295Q86 292 99 288L716 105Q732 100 722 114L321 383Z" fill="url(#far)" stroke="#f8ffff" stroke-width="2.3" stroke-linejoin="round"/>
<path d="M88 296 725 104 313 347Z" fill="white" opacity=".57"/>
<path d="M96 294 315 379 253 335Z" fill="#e4f9ff"/>
<path d="M198 338 319 385 709 114 321 380Z" fill="#6fc1ff"/>
<path d="M118 303 557 159 182 323" stroke="white" fill="none" opacity=".8"/>
<path d="M318 381 723 105 289 518Q278 527 280 514Z" fill="#0338a8"/>
<path d="M320 387 719 109 308 497 281 518Z" fill="url(#keel)"/>
<path d="M354 418 285 518 464 426 719 109Z" fill="#001e7a"/>
<path d="M319 385 720 108 353 421 283 517Z" fill="url(#keel)"/>
<path d="M282 517 350 418 702 121 323 390Z" fill="#ffa043" opacity=".58"/>
<path d="M281 517 318 386 636 163 325 389Z" fill="#ffdb91"/>
<path d="M285 516 353 417 387 455Z" fill="url(#side)"/>
<path d="M284 519 351 420 695 128 359 428Z" fill="#ff7821"/>
<path d="M318 384 714 112" stroke="#fff4d1" stroke-width="2"/>
<path d="M348 426 727 107 533 589Q528 600 516 590L347 436Z" fill="url(#side)"/>
<path d="M348 424 719 108 Q732 97 727 109L528 579Q525 587 517 580Z" fill="url(#near)" stroke="#95dcff" stroke-width="1.8" stroke-linejoin="round"/>
<path d="M351 423 726 105 521 582Z" fill="url(#gleam)"/>
<path d="M350 424 725 104 442 511Z" fill="url(#nose)"/>
<path d="M725 105 473 536 524 582Z" fill="#0741ca" opacity=".14"/>
<path d="M347 424 725 105 361 425 522 582Z" fill="#c7f8ff"/>
<path d="M358 416 725 105 586 224Z" fill="white"/>
<path d="M416 486 518 581Q525 587 528 579L716 134" fill="none" stroke="#65aaff" stroke-width="1.6"/>
<path d="M503 545 516 557 605 365" fill="none" stroke="#a3dcff" opacity=".7"/>
<g fill="#ecfeff" transform="translate(465 507) rotate(43)"><path d="M0 0h22l-4 8h-22ZM25 0h9l-4 8h-9ZM37 0h5l-4 8h-5Z"/></g>
<path d="M516 562 710 143" fill="none" stroke="#fff" opacity=".28"/>
<g opacity=".96"><use href="#star" transform="translate(318 384) rotate(-15) scale(1.3)"/><use href="#star" transform="translate(625 350) rotate(22) scale(.55 1.25)"/><use href="#star" transform="translate(412 193) rotate(-14) scale(1.9 .65)"/></g>
<path d="M282 517 349 421 722 107" pathLength="1000" class="tracer" fill="none" stroke="#fff8ac" stroke-width="12" filter="url(#blur)"/>
</g>
</svg></div></div>`;

export function portalLinkActions() {
  const summits = document.getElementById('summits');
  if (summits) {
    let seed = 72941;
    const rand = () => (seed = seed * 16807 % 2147483647) / 2147483647;
    const xy = p => Math.round(p[0]) + ' ' + Math.round(p[1]);
    const points = p => 'M' + p.map(xy).join('L') + 'Z';
    let svg = '';
    const edge = (a, b, jitter, depth) => {
      if (depth === 0) return [a];
      const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2 + (rand() - 0.5) * jitter];
      return edge(a, mid, jitter * 0.56, depth - 1).concat(edge(mid, b, jitter * 0.56, depth - 1));
    };
    const ridge = (line, base, colors, rough, size) => {
      let path = [];
      const faces = colors.map(() => []);
      for (let i = 1; i < line.length; i++) path = path.concat(edge(line[i - 1], line[i], rough, 4));
      path.push(line[line.length - 1]);
      svg += '<path fill="' + base + '" d="' + points(path.concat([[line[line.length - 1][0], 420], [line[0][0], 420]])) + '"/>';
      for (let i = 0; i < path.length - 2; i += 2) {
        const x = path[i][0], y = path[i][1], u = path[i + 2][0], v = path[i + 2][1];
        const rise = v > y, h = size * (0.27 + rand() * 0.81), w = h * (0.28 + rand() * 0.83);
        const c = rise ? 0 : 2;
        const seam = [x + w * 0.46 + rand() * 14, y + h * 0.51];
        faces[c + Number(rand() > 0.55)].push(points([path[i], path[i + 1], path[i + 2], [u + w * 0.4, v + h * 0.37], [x + w, y + h], seam, [x + w * 0.14, y + h * 0.23]]));
        if (rand() < 0.78) faces[rise ? 1 : 3].push(points([path[i], path[i + 1], seam, [x + w * 0.29, y + h * 0.34]]));
      }
      for (let i = 0; i < faces.length; i++) svg += '<path fill="' + colors[i] + '" opacity=".84" d="' + faces[i].join('') + '"/>';
    };
    const sides = fn => {
      fn(0);
      svg += '<g transform="translate(1600 0) scale(-1 1)">';
      fn(1);
      svg += '</g>';
    };
    const haze = y => {
      svg += '<rect y="' + y + '" width="1600" height="' + (420 - y) + '" fill="url(#fog)"/>';
    };
    const pines = (line, height) => {
      let d = points(line.concat([[line[line.length - 1][0], 420], [-20, 420]]));
      for (let i = 1; i < line.length; i++) {
        const x = line[i - 1][0], y = line[i - 1][1], u = line[i][0], v = line[i][1];
        for (let a = x; a < u; a += 2.5 + rand() * 3.5) {
          const b = y + (v - y) * (a - x) / (u - x), h = height * (0.23 + rand() ** 2) * (1 - a / 850);
          const w = Math.max(h * 0.115, 1.8);
          d += points([[a - w, b + 4], [a - w * 0.5, b - h * 0.32], [a - w * 0.72, b - h * 0.29], [a - w * 0.3, b - h * 0.52], [a - w * 0.51, b - h * 0.49], [a, b - h], [a + w * 0.52, b - h * 0.48], [a + w * 0.29, b - h * 0.55], [a + w * 0.76, b - h * 0.27], [a + w * 0.54, b - h * 0.32], [a + w, b + 4]]);
        }
      }
      svg += '<path fill="url(#foothill)" d="' + d + '"/>';
    };
    ridge([[-40,207],[210,204],[321,197],[366,163],[398,188],[486,152],[584,223],[645,191],[663,204],[720,169],[749,203],[796,226],[861,177],[888,188],[913,176],[977,215],[1028,164],[1114,212],[1258,165],[1640,242]], '#dee6f0', ['#ffdfba','#fff9ef','#bccfe7','#d8e5f4'], 26, 95);
    haze(196);
    sides(right => {
      ridge(right
        ? [[-42,137],[27,98],[66,123],[131,60],[176,109],[199,105],[265,188],[315,164],[339,183],[367,180],[409,226],[459,209],[528,264],[589,230],[705,309],[895,376]]
        : [[-40,70],[25,121],[77,78],[103,92],[159,32],[216,105],[241,101],[307,191],[344,164],[402,208],[441,183],[509,259],[542,236],[658,313],[782,354],[930,417]],
      'url(#snow)', ['#ffd8ab','#fffdf7','#568cc8','#a8ccef'], 29, 155);
    });
    haze(150);
    sides(right => {
      ridge(right
        ? [[-30,143],[55,189],[79,175],[142,249],[184,235],[213,273],[254,242],[328,286],[353,280],[481,346],[561,335],[789,410]]
        : [[-10,153],[54,208],[100,188],[177,267],[215,242],[294,284],[349,265],[444,327],[505,313],[612,375],[787,410]],
      '#8cb6df', ['#c5dffa','#f2f9ff','#487fc0','#729fce'], 20, 122);
    });
    haze(262);
    svg += '<ellipse cx="791" cy="344" rx="485" ry="185" fill="url(#mist)"/>';
    sides(right => {
      pines([[-18, right ? 257 : 281], [89, 317], [175, 333], [250, 321], [354, 356], [475, 373], [561, 370], [770, 415]], 24);
    });
    haze(353);
    sides(right => {
      pines([[-20, right ? 323 : 353], [124, 371], [182, 369], [240, 381], [331, 390], [493, 414]], 54);
    });
    summits.innerHTML = svg;
  }

  const link = document.getElementById('link');
  const notice = document.getElementById('notice');
  const copy = document.getElementById('copy');
  const reveal = document.getElementById('reveal');
  const relogin = document.getElementById('relogin');
  const payload = document.getElementById('link-data');
  const mask = link.textContent;
  const copyLabel = copy.lastElementChild.textContent;
  let credential = payload.content.textContent;
  payload.remove();
  // Count transport time against the session and cover sleep on either clock.
  const limit = Number(link.dataset.ttl) * 1000;
  const wallLimit = Date.now() + Math.max(0, limit - performance.now());
  let copyTimer;
  let epoch = 0;

  function setLabel(el, text) {
    if (el && el.lastElementChild) el.lastElementChild.textContent = text;
  }

  function restore() {
    clearTimeout(copyTimer);
    copy.classList.remove('copied');
    setLabel(copy, copyLabel);
    if (document.body && document.body.classList) document.body.classList.remove('flying');
  }

  function expand(open) {
    const parent = link.parentElement;
    if (parent && parent.classList) parent.classList.toggle('open', open);
    reveal.setAttribute('aria-expanded', open ? 'true' : 'false');
    setLabel(reveal, open ? '收起链接' : '查看链接');
    if (open) {
      link.textContent = credential;
      link.removeAttribute('aria-label');
      link.tabIndex = 0;
    } else {
      if (document.activeElement === link && !reveal.disabled) reveal.focus();
      link.textContent = mask;
      link.setAttribute('aria-label', '代理链接已隐藏');
      link.removeAttribute('tabindex');
    }
  }

  function hide() {
    epoch++;
    expand(false);
    if (credential) notice.textContent = '';
    restore();
  }

  function discard() {
    hide();
    credential = '';
    copy.disabled = reveal.disabled = true;
    notice.textContent = '';
  }

  function expire() {
    discard();
    notice.textContent = '登录已过期。';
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
    epoch++;
    notice.textContent = '';
    expand(reveal.getAttribute('aria-expanded') !== 'true');
  });

  copy.addEventListener('click', async () => {
    if (!canUse()) return;
    const action = ++epoch;
    restore();
    notice.textContent = '';
    try {
      await navigator.clipboard.writeText(credential);
      if (!canUse() || epoch !== action) return;
      expand(false);
      copy.classList.add('copied');
      setLabel(copy, '已复制');
      if (document.body && document.body.classList) document.body.classList.add('flying');
      clearTimeout(copyTimer);
      copyTimer = setTimeout(restore, 2200);
    } catch (_e) {
      if (!canUse() || epoch !== action) return;
      expand(true);
      link.focus();
      const selection = window.getSelection ? window.getSelection() : null;
      if (!selection) {
        notice.textContent = '请选中上方链接后手动复制。';
        return;
      }
      if (typeof selection.selectAllChildren === 'function') {
        selection.selectAllChildren(link);
      } else {
        const range = document.createRange();
        range.selectNodeContents(link);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      notice.textContent = selection.toString() === credential ? '链接已选中，请手动复制。' : '请选中上方链接后手动复制。';
    }
  });

  if (document.hidden) hide();
  else if (canUse()) copy.disabled = reveal.disabled = false;
  setTimeout(expire, Math.max(0, limit - performance.now()));
  const onKey = event => { if (event.key === 'Escape') hide(); };
  if (typeof document.addEventListener === 'function') document.addEventListener('keydown', onKey);
  else addEventListener('keydown', onKey);
  addEventListener('pagehide', discard);
  addEventListener('beforeprint', hide);
  addEventListener('pageshow', event => {
    if (event.persisted && !credential) expire();
  });
  const onVis = () => {
    if (document.hidden) {
      hide();
      return;
    }
    if (!credential) expire();
    else if (canUse()) copy.disabled = reveal.disabled = false;
  };
  if (typeof document.addEventListener === 'function') document.addEventListener('visibilitychange', onVis);
  else addEventListener('visibilitychange', onVis);
}

const portalLinkSource = portalLinkActions.toString();

export function loginFormActions(inputId, toggleId) {
  const input = document.getElementById(inputId);
  const toggle = document.getElementById(toggleId);
  if (!input || !toggle) return;
  toggle.hidden = false;
  function display(show) {
    input.type = show ? 'text' : 'password';
    toggle.textContent = show ? 'Hide' : 'Show';
    toggle.setAttribute('aria-pressed', show ? 'true' : 'false');
  }
  toggle.addEventListener('click', () => {
    display(input.type === 'password');
    input.focus();
  });
  function mask() {
    if (input.type !== 'password') display(false);
  }
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => { if (document.hidden) mask(); });
    document.addEventListener('keydown', event => { if (event.key === 'Escape') mask(); });
  }
  if (typeof addEventListener === 'function') {
    addEventListener('beforeprint', mask);
    addEventListener('pagehide', () => { mask(); input.value = ''; });
  }
}

const portalLoginSource = loginFormActions.toString();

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
<header>
  <div class="brand">${brandMarkSvg}TGFlare</div>
  <a id="exit" href="/">退出登录<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5m6-13 5 5-5 5m4-5H9"/></svg></a>
</header>
<main>
${portalArtSvg}
<section class="panel" aria-labelledby="heading">
  <h1 id="heading">代理链接</h1>
  <p class="host"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.6"/><ellipse cx="12" cy="12" rx="4.5" ry="9.6"/><path d="M2.5 12h19"/></svg>${host}</p>
  <div id="vault">
    <div class="field">
      <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="10" width="16" height="11" rx="3"/><path d="M7 10V7a5 5 0 0 1 10 0v3M12 15v2"/></svg>
      <code id="link" aria-label="代理链接已隐藏" data-ttl="${remainingSeconds}">•••• •••• ••••</code>
      <button id="reveal" type="button" aria-controls="link" aria-expanded="false" disabled><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12Q12 -3 22 12Q12 27 2 12Z"/><circle cx="12" cy="12" r="3"/><path class="slash" d="m4 4 16 16"/></svg><span>查看链接</span></button>
    </div>
    <p id="notice" role="status"></p>
    <a id="relogin" class="relogin" href="/" hidden>重新登录</a>
    <button aria-live="polite" id="copy" type="button" class="primary" disabled><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><g class="pages"><rect x="8" y="8" width="13" height="13" rx="3"/><path d="M5 16a2.4 2.4 0 0 1-2-2.4V5.4A2.4 2.4 0 0 1 5.4 3h8.2A2.4 2.4 0 0 1 16 5"/></g><path class="done" d="m4 12 5 5L20 6"/></svg><span>一键复制</span></button>
    <p class="helper"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5Q5 3 7 3H17Q19 3 19 5V21L12 16 5 21Z"/></svg><span>粘贴到&nbsp;Telegram&nbsp;收藏夹，<wbr>点击链接启用。</span></p>
    <noscript><p class="helper">请启用 JavaScript 以查看或复制代理链接。</p></noscript>
  </div>
  <template id="link-data">${link}</template>
</section>
</main>
<script nonce="${nonce}">(${portalLinkSource})();</script>
</body>
</html>`;
  return htmlResponse(body, csp, permissions + ', clipboard-read=(), clipboard-write=(self)', { form: true });
}

const disguiseFields = ['ref', 'q', 'idx', 'item', 'doc', 'lookup'];

const disguiseArchetypes = [
  {
    eyebrow: 'Index',
    title: 'Field Notes',
    summary: 'Short technical memos, format notes, and reading summaries kept in plain text.',
    entries: [['Oct 2026', 'Layout grid checks and spacing defaults'], ['Sep 2026', 'Typography fallback notes for CJK text'], ['Aug 2026', 'Archive naming rules and checksums']],
    label: 'Reference ID',
    placeholder: 'Enter reference ID',
    button: 'Lookup',
    footer: 'Static notes index.',
    invalid: 'No matching entry was found for that reference.',
    rate: 'Too many lookups. Please pause briefly and try again.',
    busy: 'Index is temporarily unavailable.',
  },
  {
    eyebrow: 'Directory',
    title: 'Reference Archive',
    summary: 'Read-only static bundle of release checklists and engineering memos.',
    entries: [['v2.4', 'Checklist for quarterly static exports'], ['v2.3', 'Image compression settings and ratios'], ['v2.1', 'Changelog formatting guidelines']],
    label: 'Section code',
    placeholder: 'Enter section code',
    button: 'Open',
    footer: 'Read-only snapshot.',
    invalid: 'Section code not listed in this snapshot.',
    rate: 'Please wait a moment before trying again.',
    busy: 'Archive is temporarily unavailable.',
  },
  {
    eyebrow: 'Journal',
    title: 'Build Ledger',
    summary: 'Recorded milestone dates, verification counts, and artifact notes.',
    entries: [['#142', 'Verified static export reproducibility'], ['#139', 'Trimmed CSS tokens and font stacks'], ['#131', 'Updated manifest verification notes']],
    label: 'Record locator',
    placeholder: 'Enter locator',
    button: 'Find',
    footer: 'Plain-text ledger.',
    invalid: 'No record matched that locator.',
    rate: 'Lookup limit reached. Retry shortly.',
    busy: 'Ledger is temporarily unavailable.',
  },
  {
    eyebrow: 'Notebook',
    title: 'Working Log',
    summary: 'Collected sketches, reading links, and short summaries arranged by cycle.',
    entries: [['Q4', 'Color contrast checks across light and dark modes'], ['Q3', 'Simplified navigation structure for mobile'], ['Q2', 'Notes on print stylesheets']],
    label: 'Entry lookup',
    placeholder: 'Enter entry ID',
    button: 'View',
    footer: 'Updated periodically.',
    invalid: 'That entry was not found in the current list.',
    rate: 'Too many requests. Please wait a minute.',
    busy: 'Notebook is temporarily unavailable.',
  },
  {
    eyebrow: 'Handbook',
    title: 'Style Guide',
    summary: 'Internal copy standards, spacing tokens, and component review criteria.',
    entries: [['01', 'Tone and punctuation conventions'], ['02', 'Minimum hit targets and focus styles'], ['03', 'Table density and wrapping rules']],
    label: 'Document ID',
    placeholder: 'Enter document ID',
    button: 'Search',
    footer: 'Working handbook.',
    invalid: 'No document matched that identifier.',
    rate: 'Please slow down and retry shortly.',
    busy: 'Handbook is temporarily unavailable.',
  },
  {
    eyebrow: 'Catalog',
    title: 'Reading Room',
    summary: 'Curated technical articles and benchmark write-ups organized for offline reading.',
    entries: [['S08', 'Static site caching headers overview'], ['S05', 'Responsive typography scales'], ['S02', 'Browser rendering pipeline notes']],
    label: 'Catalog code',
    placeholder: 'Enter catalog code',
    button: 'Fetch',
    footer: 'Local reading list.',
    invalid: 'No catalog item matches that code.',
    rate: 'Too many queries. Please try again later.',
    busy: 'Catalog is temporarily unavailable.',
  },
];

const disguisePalettes = [
  { scheme: 'light', bg: '#f6f7f9', card: '#ffffff', edge: '#e2e6ed', ink: '#18202c', muted: '#5a6577', well: '#f8f9fb', wellEdge: '#cfd6e2', btn: '#1d4ed8', btnHover: '#1e40af', btnInk: '#ffffff', accent: '#1d4ed8', errBg: '#f3f4f6', errEdge: '#d1d5db', errInk: '#374151', font: '-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif' },
  { scheme: 'light', bg: '#f5f1e8', card: '#fdfbf7', edge: '#e4dccd', ink: '#262118', muted: '#6b6252', well: '#f8f4ec', wellEdge: '#d6ccb8', btn: '#2d261c', btnHover: '#17130e', btnInk: '#fdfbf7', accent: '#8c5a2b', errBg: '#f3ede1', errEdge: '#d8ceb9', errInk: '#4d4131', font: 'Georgia,"Times New Roman",serif' },
  { scheme: 'light', bg: '#edf1f5', card: '#f9fbfd', edge: '#d5dde7', ink: '#16202e', muted: '#536275', well: '#ffffff', wellEdge: '#c6d1df', btn: '#0f766e', btnHover: '#115e59', btnInk: '#ffffff', accent: '#0f766e', errBg: '#eef2f6', errEdge: '#cbd5e1', errInk: '#334155', font: 'system-ui,-apple-system,"Segoe UI",Roboto,sans-serif' },
  { scheme: 'dark', bg: '#111316', card: '#191c21', edge: '#2a2f38', ink: '#eef1f5', muted: '#959fad', well: '#101216', wellEdge: '#323844', btn: '#e6eaf0', btnHover: '#ffffff', btnInk: '#111316', accent: '#9bb4d8', errBg: '#1f242c', errEdge: '#384152', errInk: '#cbd5e1', font: '-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif' },
  { scheme: 'dark', bg: '#0f1615', card: '#16201e', edge: '#253532', ink: '#eaf1ef', muted: '#8fa5a0', well: '#0d1312', wellEdge: '#2e423e', btn: '#2c8a7b', btnHover: '#359e8d', btnInk: '#f4fbf9', accent: '#5db9a8', errBg: '#1b2826', errEdge: '#334a46', errInk: '#cbd5e1', font: 'system-ui,-apple-system,"Segoe UI",sans-serif' },
  { scheme: 'light', bg: '#f4f2ef', card: '#fcfbfa', edge: '#e1dbd2', ink: '#25221d', muted: '#676158', well: '#f8f6f3', wellEdge: '#d2cbc0', btn: '#7c2d12', btnHover: '#63220c', btnInk: '#fffaf5', accent: '#9a3412', errBg: '#f3eee8', errEdge: '#d9cfc2', errInk: '#4a3d33', font: 'system-ui,-apple-system,"Segoe UI",sans-serif' },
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

export function faviconSvg(host = '') {
  const h = hostHash(host);
  const pal = disguisePalettes[(h >>> 4) % disguisePalettes.length];
  const ch = (host.replace(/[^a-zA-Z0-9]/g, '')[0] || 'N').toUpperCase();
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="${pal.accent}"/><text x="16" y="21" text-anchor="middle" font-family="system-ui,sans-serif" font-size="16" font-weight="700" fill="#fff">${ch}</text></svg>`;
}

function escapeAttr(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

const disguiseInputIds = ['ref', 'idx', 'item', 'doc', 'code', 'key', 'entry', 'find'];
const disguiseToggleIds = ['vis', 'show', 'eye', 'tgl', 'rev', 'sw', 'peek', 'mask'];
const disguiseErrIds = ['msg', 'note', 'info', 'hint', 'stat', 'res'];

export function disguiseResponse(method, host = '', { errorKind = '', status = 200 } = {}) {
  const h = hostHash(host);
  const ph = hostHash(host + ':css');
  const p = String.fromCharCode(97 + (ph % 26)) + ((ph >>> 5) % 9 + 1) + '-';
  const arch = disguiseArchetypes[h % disguiseArchetypes.length];
  const pal = disguisePalettes[(h >>> 4) % disguisePalettes.length];
  const layout = (h >>> 11) % 4;
  const field = disguiseFieldName(host);
  const inputId = disguiseInputIds[(h >>> 13) % disguiseInputIds.length];
  const toggleId = disguiseToggleIds[(h >>> 16) % disguiseToggleIds.length];
  const errId = disguiseErrIds[(h >>> 19) % disguiseErrIds.length];
  const labelHost = escapeAttr(host ? host.split('.')[0].replace(/[^a-zA-Z0-9-]/g, '') || arch.eyebrow : arch.eyebrow);
  const error = errorKind === 'invalid' ? arch.invalid : errorKind === 'rate' ? arch.rate : errorKind === 'busy' ? arch.busy : '';
  const nonce = b64(random(18));
  const csp = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'nonce-" + nonce + "'; style-src 'nonce-" + nonce + "'";

  const layoutCss = layout === 0
    ? `body{display:flex;align-items:center;justify-content:center;padding:24px}main{width:100%;max-width:480px;padding:30px;border-radius:12px;border:1px solid var(--${p}e);background:var(--${p}c);box-shadow:0 8px 24px rgba(0,0,0,.05)}`
    : layout === 1
      ? `body{padding:clamp(32px,8vh,76px) 24px}main{max-width:540px;margin:0 auto;padding:26px 0;border-top:2px solid var(--${p}a)}`
      : layout === 2
        ? `body{padding:0}header.${p}bar{border-bottom:1px solid var(--${p}e);background:var(--${p}c);padding:13px 24px;font-size:13px;color:var(--${p}m)}header.${p}bar strong{color:var(--${p}i);font-weight:600;margin-right:10px}.${p}wrap{max-width:500px;margin:clamp(36px,9vh,84px) auto;padding:0 24px}main{padding:26px;border:1px solid var(--${p}e);border-radius:10px;background:var(--${p}c)}`
        : `body{display:flex;align-items:center;justify-content:center;padding:24px}main{width:100%;max-width:500px;padding:12px 0 12px 24px;border-left:3px solid var(--${p}a)}`;

  const listHtml = arch.entries.map(([tag, text]) => `<li><span>${tag}</span>${text}</li>`).join('');
  const css = `:root{color-scheme:${pal.scheme};--${p}bg:${pal.bg};--${p}c:${pal.card};--${p}e:${pal.edge};--${p}i:${pal.ink};--${p}m:${pal.muted};--${p}w:${pal.well};--${p}we:${pal.wellEdge};--${p}b:${pal.btn};--${p}bh:${pal.btnHover};--${p}bi:${pal.btnInk};--${p}a:${pal.accent};--${p}eb:${pal.errBg};--${p}ee:${pal.errEdge};--${p}ei:${pal.errInk};font:15px/1.55 ${pal.font};background:var(--${p}bg);color:var(--${p}i)}*,*::before,*::after{box-sizing:border-box}[hidden]{display:none!important}body{min-height:100vh;min-height:100svh;margin:0}h1,p,ul,form{margin:0}${layoutCss}.${p}tag{display:inline-block;margin-bottom:8px;font-size:11.5px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--${p}a)}h1{font-size:23px;font-weight:650;line-height:1.25;letter-spacing:-.02em}.${p}desc{margin-top:8px;color:var(--${p}m);font-size:14.5px;line-height:1.55}ul.${p}list{list-style:none;padding:0;margin:18px 0 0;border-top:1px solid var(--${p}e)}ul.${p}list li{display:flex;gap:12px;padding:9px 0;border-bottom:1px solid var(--${p}e);font-size:13.5px;color:var(--${p}m)}ul.${p}list span{flex:none;min-width:66px;font-weight:600;color:var(--${p}i)}form{margin-top:18px;display:grid;gap:10px}label{font-size:13px;font-weight:550;color:var(--${p}i)}.${p}fld{display:flex;align-items:center;gap:8px;min-height:44px;padding:3px 6px 3px 12px;border:1px solid var(--${p}we);border-radius:8px;background:var(--${p}w)}.${p}fld:focus-within{border-color:var(--${p}a)}input{flex:1 1 auto;min-width:0;min-height:34px;border:0;background:transparent;color:var(--${p}i);font:inherit;outline:none}.${p}tog{flex:none;border:0;background:transparent;color:var(--${p}m);font:500 12.5px/1 inherit;padding:7px 9px;border-radius:6px;cursor:pointer}.${p}tog:hover{color:var(--${p}i)}.${p}err{padding:9px 12px;border:1px solid var(--${p}ee);border-radius:8px;background:var(--${p}eb);color:var(--${p}ei);font-size:13px}.${p}go{min-height:44px;padding:0 18px;border:0;border-radius:8px;background:var(--${p}b);color:var(--${p}bi);font:600 14px/1 inherit;cursor:pointer}.${p}go:hover{background:var(--${p}bh)}footer{margin-top:18px;padding-top:12px;border-top:1px solid var(--${p}e);font-size:12.5px;color:var(--${p}m);display:flex;justify-content:space-between;gap:12px}@media(max-width:480px){main{padding:20px 16px}.${p}wrap{margin:28px auto;padding:0 16px}}`;

  const inner = `<main>
  ${layout === 2 ? '' : `<p class="${p}tag">${arch.eyebrow}</p>`}
  <h1>${arch.title}</h1>
  <p class="${p}desc">${arch.summary}</p>
  <ul class="${p}list">${listHtml}</ul>
  <form action="/" method="post">
    <label for="${inputId}">${arch.label}</label>
    <div class="${p}fld">
      <input id="${inputId}" name="${field}" type="password" required placeholder="${arch.placeholder}"${error ? ` aria-describedby="${errId}"` : ''}${errorKind === 'invalid' ? ' autofocus' : ''}>
      <button class="${p}tog" type="button" id="${toggleId}" aria-controls="${inputId}" aria-pressed="false" hidden>Show</button>
    </div>
    ${error ? `<p class="${p}err" id="${errId}" role="status">${error}</p>` : ''}
    <button class="${p}go" type="submit">${arch.button}</button>
  </form>
  <footer><span>${arch.footer}</span><span>${labelHost}</span></footer>
</main>`;

  const wrapped = layout === 2
    ? `<header class="${p}bar"><strong>${labelHost}</strong>${arch.eyebrow}</header><div class="${p}wrap">${inner}</div>`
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
<script nonce="${nonce}">(${portalLoginSource})(${JSON.stringify(inputId)},${JSON.stringify(toggleId)});</script>
</body>
</html>`;

  return disguiseHtmlResponse(body, csp, status);
}
