import { SITE_LANGUAGE_ORDER, SITE_LOCALES } from './locales.mjs';

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderSitePage(locale, { version }) {
  const zipName = `FlowSlate-v${version}.zip`;
  const zipUrl = `https://github.com/Shiftified/flow-slate/releases/download/v${version}/${zipName}`;
  const shaUrl = `${zipUrl}.sha256`;
  const iconPath = `${locale.assetPrefix}/icon.png`;
  const posterPath = `${locale.assetPrefix}/poster-${locale.code}.jpg`;
  const downloadImgPath = `${locale.assetPrefix}/download-${locale.code}.png`;
  const diagramImgPath = `${locale.assetPrefix}/diagram-${locale.code}.png`;
  const editorImgPath = `${locale.assetPrefix}/editor-${locale.code}.png`;
  const [step0, step1, step2] = locale.steps;

  const alternateLinks = SITE_LANGUAGE_ORDER.map(
    (code) =>
      `<link rel="alternate" hreflang="${escapeHtml(code)}" href="${escapeHtml(locale.langLinks[code])}">`,
  ).join('\n');

  const langSwitcherLinks = SITE_LANGUAGE_ORDER.map((code) => {
    const current = code === locale.code ? ' aria-current="page"' : '';
    return `<a href="${escapeHtml(locale.langLinks[code])}" lang="${escapeHtml(code)}" hreflang="${escapeHtml(code)}"${current}>${escapeHtml(SITE_LOCALES[code].label)}</a>`;
  }).join('');

  const metaItems = locale.meta.map((item) => `<span>${escapeHtml(item)}</span>`).join('');
  const consoleHtml = step2.consoleLines.map((line) => escapeHtml(line)).join('<br>');
  const specRowsHtml = locale.specRows
    .map(
      ([heading, detail]) =>
        `<tr><th scope="row">${escapeHtml(heading)}</th><td>${escapeHtml(detail)}</td></tr>`,
    )
    .join('\n');

  return `<!DOCTYPE html>
<html lang="${escapeHtml(locale.code)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(locale.title)}</title>
<meta name="description" content="${escapeHtml(locale.description)}">
<link rel="icon" type="image/png" href="${escapeHtml(iconPath)}">
${alternateLinks}
<link rel="alternate" hreflang="x-default" href="${escapeHtml(locale.langLinks.ja)}">
<style>
*{box-sizing:border-box}
[hidden]{display:none!important}
:root{interpolate-size:allow-keywords;--page:#f5f7fa;--raised:#edf1f6;--line:#d5dde6;--ink:#111827;--secondary:#4b5563;--ease:cubic-bezier(0.22,1,0.36,1)}
@media(prefers-reduced-motion:no-preference){html{scroll-behavior:smooth}}
body{margin:0;background:var(--page);color:var(--ink);font-family:${locale.fontFamily};line-break:${locale.lineBreak};font-size:15px;line-height:1.65;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
h1,h2,h3,p,figure,ol{margin:0}
h1,h2{font-size:24px;font-weight:700;line-height:1.3;text-wrap:balance}
h3{font-size:16px}
code{font:inherit;font-family:'Cascadia Mono',Consolas,ui-monospace,monospace}
button,a,summary{cursor:pointer;color:inherit;transition:background-color 160ms var(--ease),color 160ms var(--ease),border-color 160ms var(--ease)}
button{border:0;background:none;font:inherit;padding:0}
a{text-decoration:none}
a:hover,summary:hover{color:#0b5394;text-decoration:underline;text-underline-offset:4px}
:focus-visible{outline:2px solid #0f6cbd;outline-offset:4px}
svg{flex:none}
img,video{display:block;width:100%;height:auto}
.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.wrap{width:min(1120px,100% - 40px);margin:auto}
header{background:white;height:56px;border-bottom:1px solid var(--line)}
.bar,.brand,.header-actions,nav,.meta,.file,.selection,.play span,.download{display:flex;align-items:center;gap:8px}
.bar{height:100%;justify-content:space-between}
.header-actions{gap:20px}
.bar,footer,.meta,.mini,table{font-size:14px}
.brand-icon{width:22px;height:22px;flex:none}
.brand strong{font-size:18px}
.brand code{background:var(--raised);color:var(--secondary);padding:0 8px;border-radius:4px}
nav{gap:24px;color:var(--secondary)}
nav a{padding:8px 0}
.lang{background:var(--raised);border:1px solid var(--line);border-radius:8px;padding:2px;gap:2px;font-size:13px}
.lang a{padding:4px 10px;border-radius:6px;font-weight:600;white-space:nowrap}
.lang a:hover{background:rgb(15 108 189 / .08);color:#0a4d87;text-decoration:none}
.lang [aria-current="page"],.lang [aria-current="page"]:hover{background:white;color:#0a4d87;box-shadow:0 0 0 1px var(--line)}
.hero{text-align:center;padding:32px 0 40px}
.stage,figure,details,.strip{background:white;border-radius:12px;box-shadow:0 0 0 1px var(--line),0 4px 12px rgb(17 24 39 / .04)}
.stage{position:relative;max-width:${locale.stageMax};margin:auto;aspect-ratio:16/9;transition:box-shadow 200ms var(--ease)}
.stage:has(.play:hover,.play:focus-visible){box-shadow:0 0 0 1px #b8c7d9,0 10px 26px rgb(17 24 39 / .08)}
.stage img,video{border-radius:12px}
video{position:absolute;inset:0;height:100%;object-fit:contain}
.play{position:relative;z-index:1;display:block;width:100%;border-radius:inherit;transition:opacity 220ms var(--ease)}
.play.is-leaving{opacity:0;pointer-events:none}
.play span{position:absolute;bottom:16px;right:16px;background:var(--ink);color:white;padding:8px 16px;border-radius:8px;font-size:14px;transition:background-color 160ms var(--ease),box-shadow 160ms var(--ease),transform 160ms var(--ease)}
.play:hover span{background:#0b5394;box-shadow:0 6px 16px rgb(11 83 148 / .24)}
@media(prefers-reduced-motion:no-preference){
  .play:hover span{transform:translateY(-1.5px)}
  .play:active span{transform:translateY(0) scale(0.96);transition-duration:100ms}
}
.download{width:min(372px,100%);margin:16px auto 0;justify-content:center;border-radius:8px}
.download:hover{text-decoration:none}
.download img{border-radius:8px;filter:drop-shadow(0 0 0 rgb(15 108 189 / 0));transition:transform 160ms var(--ease),filter 160ms var(--ease)}
.download:hover img{filter:brightness(1.03) drop-shadow(0 6px 14px rgb(15 108 189 / .22))}
.download:active img{filter:brightness(0.98) drop-shadow(0 1px 4px rgb(15 108 189 / .16));transition-duration:100ms}
@media(prefers-reduced-motion:no-preference){
  .download:hover img{transform:translateY(-2px)}
  .download:active img{transform:translateY(0) scale(0.98);transition-duration:100ms}
  .download.land img{animation:land 420ms var(--ease)}
}
@media(prefers-reduced-motion:reduce){
  .download.land img{animation:land-quiet 360ms var(--ease)}
}
@keyframes land{
  0%{transform:translateY(-6px) scale(1.015);filter:brightness(1.04) drop-shadow(0 10px 20px rgb(15 108 189 / .28))}
  45%{transform:translateY(2px) scale(0.994);filter:brightness(1.02) drop-shadow(0 3px 8px rgb(15 108 189 / .24))}
  100%{transform:translateY(0) scale(1);filter:drop-shadow(0 0 0 rgb(15 108 189 / 0))}
}
@keyframes land-quiet{
  0%{filter:brightness(1.05) drop-shadow(0 0 10px rgb(15 108 189 / .38))}
  100%{filter:drop-shadow(0 0 0 rgb(15 108 189 / 0))}
}
.meta{justify-content:center;gap:4px 16px;flex-wrap:wrap;margin-top:12px;color:var(--secondary)}
@media(prefers-reduced-motion:no-preference){
  @keyframes settle{from{opacity:0;transform:translateY(8px)}}
  .hero .stage{animation:settle 320ms var(--ease) backwards}
  .hero .download,.hero .meta{animation:settle 320ms var(--ease) 45ms backwards}
  #start{animation:settle 340ms var(--ease) 90ms backwards}
}
section:not(.hero),details{margin-bottom:48px}
h2{margin-bottom:20px}
.strip{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));padding:24px 0;list-style:none}
li{display:grid;grid-template-rows:auto 160px auto;align-content:start;padding:0 24px}
li+li{border-inline-start:1px solid var(--line)}
li p{font-size:14px}
.mini{background:white;border:1px solid var(--line);border-radius:12px;overflow:hidden;width:100%;max-width:440px;margin:auto;transition:border-color 180ms var(--ease),box-shadow 180ms var(--ease),transform 180ms var(--ease)}
.file{padding:8px 12px;background:var(--raised)}
.file svg:last-child{margin-left:auto;color:#0f6cbd;transition:transform 180ms var(--ease)}
.selection{margin:8px;padding:4px 12px;border-radius:4px;background:#e8f2fc;color:#0a4d87;transition:background-color 180ms var(--ease),color 180ms var(--ease),transform 180ms var(--ease)}
.track{margin:20px 16px;height:4px;background:#0f6cbd;border-radius:4px}
.console{background:var(--ink);color:white;padding:8px 12px}
@media(hover:hover){
  .strip li:hover .mini{border-color:#b8c7d9;box-shadow:0 6px 16px rgb(17 24 39 / .06)}
  .strip li:hover .selection{background:#dcebfa}
  @media(prefers-reduced-motion:no-preference){
    .strip li:hover .mini{transform:translateY(-2px)}
    .strip li:hover .selection{transform:translateX(2px)}
    .strip li:hover .file svg:last-child{transform:scale(1.1)}
  }
}
.controls{display:flex;align-items:center;justify-content:space-between;margin-bottom:16px}
.controls h2{margin:0}
.tabs{position:relative;isolation:isolate;display:grid;grid-template-columns:1fr 1fr;background:var(--raised);padding:4px;border:1px solid var(--line);border-radius:12px;font-size:14px}
.tabs::before{content:"";position:absolute;top:4px;bottom:4px;left:4px;width:calc(50% - 4px);border-radius:8px;background:white;box-shadow:0 0 0 1px var(--line),0 1px 3px rgb(17 24 39 / .06);pointer-events:none;transform:translateX(calc(var(--tab-idx,0) * 100%))}
.tabs:has(#shottab1[aria-selected="true"]){--tab-idx:1}
@media(prefers-reduced-motion:no-preference){.tabs::before{transition:transform 220ms var(--ease)}}
.tabs button{position:relative;z-index:1;min-width:0;border-radius:8px;padding:8px 16px;font-weight:600;color:var(--secondary);text-wrap:balance;transition:color 160ms var(--ease),background-color 160ms var(--ease),transform 100ms var(--ease)}
.tabs [aria-selected="false"]:hover{background:rgb(15 108 189 / .07);color:#0a4d87}
.tabs [aria-selected="true"]{color:#0a4d87}
@media(prefers-reduced-motion:no-preference){.tabs button:active{transform:scale(0.97)}}
#screens figure{overflow:hidden}
figure+figure{margin-top:24px}
figure[hidden]+figure{margin-top:0}
figure img{border-radius:12px 12px 0 0}
a.zoom{position:relative;display:block;border-radius:12px 12px 0 0}
a.zoom:hover{text-decoration:none}
.zoom-hint{position:absolute;bottom:12px;right:12px;display:flex;align-items:center;gap:6px;background:rgb(17 24 39 / .86);color:white;padding:6px 12px;border-radius:8px;font-size:13px;font-weight:500;opacity:0;pointer-events:none;transition:opacity 160ms var(--ease),transform 160ms var(--ease)}
@media(prefers-reduced-motion:no-preference){.zoom-hint{transform:translateY(4px)}}
a.zoom:is(:hover,:focus-visible) .zoom-hint{opacity:1}
@media(prefers-reduced-motion:no-preference){a.zoom:is(:hover,:focus-visible) .zoom-hint{transform:translateY(0)}}
figcaption{border-top:1px solid var(--line);padding:16px 24px}
summary{list-style:none;display:flex;align-items:center;gap:10px;padding:20px 24px;font-weight:600;border-radius:12px}
summary::-webkit-details-marker{display:none}
summary .chev{color:var(--secondary);transform:rotate(-90deg);transition:color 160ms var(--ease)}
details[open]>summary .chev{color:#0f6cbd;transform:rotate(0deg)}
@media(prefers-reduced-motion:no-preference){summary .chev{transition:transform 200ms var(--ease),color 160ms var(--ease)}}
details::details-content{interpolate-size:allow-keywords;overflow:clip;contain:layout}
details:not([open])::details-content{block-size:0}
@media(prefers-reduced-motion:no-preference){
  details::details-content{transition-property:block-size,opacity,content-visibility,display;transition-duration:240ms;transition-timing-function:var(--ease);transition-behavior:allow-discrete}
  details:not([open])::details-content{opacity:0;transition-duration:180ms}
  details[open]::details-content{opacity:1}
}
p,td,figcaption{color:var(--secondary)}
table{width:100%;border-collapse:collapse;text-align:left}
th,td{padding:20px;vertical-align:top;border-top:1px solid var(--line)}
th{width:32%;font-weight:600}
dialog.lightbox{padding:0;border:0;background:transparent;max-width:min(1200px,calc(100vw - 32px));max-height:calc(100vh - 32px);width:100%;overflow:visible;color:var(--ink);opacity:0;transition-property:opacity,transform,display,overlay;transition-duration:150ms;transition-timing-function:var(--ease);transition-behavior:allow-discrete}
dialog.lightbox::backdrop{background-color:rgb(17 24 39 / 0);transition-property:background-color,display,overlay;transition-duration:150ms;transition-timing-function:var(--ease);transition-behavior:allow-discrete}
@media(prefers-reduced-motion:no-preference){dialog.lightbox{transform:scale(0.97)}}
dialog.lightbox[open]:where(:not([data-closing])){opacity:1;transition-duration:210ms}
dialog.lightbox[open]:where(:not([data-closing]))::backdrop{background-color:rgb(17 24 39 / .58);transition-duration:210ms}
@starting-style{
  dialog.lightbox[open]:where(:not([data-closing])){opacity:0}
  dialog.lightbox[open]:where(:not([data-closing]))::backdrop{background-color:rgb(17 24 39 / 0)}
}
@media(prefers-reduced-motion:no-preference){
  dialog.lightbox[open]:where(:not([data-closing])){transform:scale(1)}
  @starting-style{
    dialog.lightbox[open]:where(:not([data-closing])){transform:scale(0.97)}
  }
}
@media(prefers-reduced-motion:reduce){
  dialog.lightbox,dialog.lightbox::backdrop,dialog.lightbox[open]:where(:not([data-closing])),dialog.lightbox[open]:where(:not([data-closing]))::backdrop{transition-duration:100ms}
}
.lightbox-card{background:white;border-radius:12px;overflow:hidden;box-shadow:0 0 0 1px rgb(255 255 255 / .12),0 24px 60px rgb(17 24 39 / .32)}
.lightbox-card img{max-height:calc(100vh - 120px);width:100%;height:auto;object-fit:contain;background:white}
.lightbox-bar{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 20px;border-top:1px solid var(--line);font-size:14px}
.lightbox-bar p{color:var(--secondary)}
.lightbox-close{display:flex;align-items:center;gap:6px;flex:none;padding:8px 12px;border-radius:8px;border:1px solid var(--line);background:white;color:var(--ink);font-weight:600;font-size:14px;transition:background-color 160ms var(--ease),border-color 160ms var(--ease),color 160ms var(--ease),transform 100ms var(--ease)}
.lightbox-close:hover{background:var(--raised);border-color:#b8c7d9;color:#0a4d87}
@media(prefers-reduced-motion:no-preference){.lightbox-close:active{transform:scale(0.96)}}
footer{padding:32px 0 48px;border-top:1px solid var(--line)}
footer nav{flex-wrap:wrap;gap:4px 24px;color:var(--ink)}
footer p{margin-top:12px}
@media(max-width:1000px){
  .strip{grid-template-columns:1fr;padding:0 20px}
  li{grid-template-columns:1fr 1fr;grid-template-rows:auto auto;gap:8px 20px;padding:20px 0;align-content:center}
  li+li{border:0;border-top:1px solid var(--line)}
  .mini{grid-column:2;grid-row:1/3}
}
@media(max-width:860px){
  .site-nav{display:none}
}
@media(max-width:760px){
  .wrap{width:calc(100% - 32px)}
  .hero{padding:24px 0 32px}
  .play span{bottom:4px;right:4px;padding:4px 8px;gap:4px;max-width:calc(100% - 8px)}
  h2{font-size:20px}
  th,td{display:block;width:auto;padding:12px 16px}
  td{border:0;padding-top:0}
}
@media(max-width:680px){
  li,.controls{display:block}
  .mini{margin:16px auto}
  .controls h2{margin-bottom:16px}
  .tabs button{padding:8px}
  .zoom-hint{display:none}
  summary,figcaption{padding:16px}
  .lightbox-bar{flex-wrap:wrap;gap:12px;padding:12px 16px}
  section:not(.hero),details{margin-bottom:32px}
}
@media(max-width:420px){
  .brand code{display:none}
  .lang a{padding:4px 8px}
}
@media(forced-colors:active){
  .lang [aria-current="page"],.tabs [aria-selected="true"]{outline:2px solid SelectedItem;outline-offset:-2px}
}
</style>
</head>
<body>
<header><div class="wrap bar">
<div class="brand"><img class="brand-icon" src="${escapeHtml(iconPath)}" width="22" height="22" alt=""><strong>FlowSlate</strong><code>v${escapeHtml(version)}</code></div>
<div class="header-actions"><nav class="site-nav" aria-label="${escapeHtml(locale.navAria.primary)}"><a href="#start">${escapeHtml(locale.nav.start)}</a><a href="#screens">${escapeHtml(locale.nav.screens)}</a><a href="#spec" id="jump">${escapeHtml(locale.nav.spec)}</a><a href="${escapeHtml(locale.guideUrl)}">${escapeHtml(locale.nav.guide)}</a></nav><nav class="lang" aria-label="${escapeHtml(locale.navAria.lang)}">${langSwitcherLinks}</nav></div>
</div></header>
<main class="wrap">
<section class="hero">
<h1 class="sr-only">${escapeHtml(locale.h1)}</h1>
<div class="stage">
<button type="button" class="play"><img src="${escapeHtml(posterPath)}" width="1280" height="720" fetchpriority="high" alt=""><span><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polygon points="8 5 19 12 8 19 8 5" fill="currentColor" stroke="none"/></svg>${escapeHtml(locale.playLabel)}</span></button>
<video hidden preload="none" playsinline controls width="1280" height="720" data-video-src="${escapeHtml(locale.videoUrl)}" aria-label="${escapeHtml(locale.videoAria)}"></video>
</div>
<a class="download" href="${escapeHtml(zipUrl)}"><img src="${escapeHtml(downloadImgPath)}" width="372" height="82" alt="${escapeHtml(locale.downloadAlt)}"></a>
<div class="meta">${metaItems}</div>
</section>
<section id="start"><h2>${escapeHtml(locale.startHeading)}</h2>
<ol class="strip" role="list"><li><h3>${escapeHtml(step0.title)}</h3><div class="mini" aria-hidden="true"><div class="file"><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg><code>${escapeHtml(zipName)}</code><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg></div><div class="track"></div></div><p>${escapeHtml(step0.body)}</p></li>
<li><h3>${escapeHtml(step1.title)}</h3><div class="mini" aria-hidden="true"><div class="file"><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2Z"/><path d="M12 10v6m-2.5-2.5L12 16l2.5-2.5"/></svg><code>${escapeHtml(zipName)}</code></div><div class="selection"><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2Z"/><path d="M12 10v6m-2.5-2.5L12 16l2.5-2.5"/></svg>${escapeHtml(step1.selection)}</div></div><p>${escapeHtml(step1.body)}</p></li>
<li><h3>${escapeHtml(step2.titleBeforeCode)}<code>Start FlowSlate.cmd</code>${escapeHtml(step2.titleAfterCode)}</h3><div class="mini" aria-hidden="true"><div class="file"><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3m5 0h5"/></svg><code>Start FlowSlate.cmd</code></div><div class="console">${consoleHtml}</div></div><p>${escapeHtml(step2.body)}</p></li></ol></section>
<section id="screens"><div class="controls"><h2>${escapeHtml(locale.screensHeading)}</h2><div class="tabs" role="tablist" aria-label="${escapeHtml(locale.screensHeading)}"><button type="button" role="tab" id="shottab0" aria-controls="shot0" aria-selected="true" tabindex="0">${escapeHtml(locale.shots.diagram.tab)}</button><button type="button" role="tab" id="shottab1" aria-controls="shot1" aria-selected="false" tabindex="-1">${escapeHtml(locale.shots.editor.tab)}</button></div></div>
<figure role="tabpanel" tabindex="0" id="shot0" aria-labelledby="shottab0"><a class="zoom" href="${escapeHtml(diagramImgPath)}"><img src="${escapeHtml(diagramImgPath)}" width="1280" height="760" alt="${escapeHtml(locale.shots.diagram.alt)}"><span class="zoom-hint" aria-hidden="true"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5M11 8v6M8 11h6"/></svg>${escapeHtml(locale.zoomHint)}</span></a><figcaption>${escapeHtml(locale.shots.diagram.caption)}</figcaption></figure>
<figure role="tabpanel" tabindex="0" id="shot1" aria-labelledby="shottab1" hidden><a class="zoom" href="${escapeHtml(editorImgPath)}"><img src="${escapeHtml(editorImgPath)}" width="1280" height="760" alt="${escapeHtml(locale.shots.editor.alt)}"><span class="zoom-hint" aria-hidden="true"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5M11 8v6M8 11h6"/></svg>${escapeHtml(locale.zoomHint)}</span></a><figcaption>${escapeHtml(locale.shots.editor.caption)}</figcaption></figure></section>
<details id="spec"><summary><svg class="chev" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>${escapeHtml(locale.specSummary)}</summary><table><caption class="sr-only">${escapeHtml(locale.specSummary)}</caption><tbody>${specRowsHtml}</tbody></table></details>
<dialog id="lightbox" class="lightbox" aria-labelledby="lightbox-caption"><div class="lightbox-card"><img id="lightbox-img" src="${escapeHtml(diagramImgPath)}" width="1280" height="760" alt="${escapeHtml(locale.shots.diagram.alt)}"><div class="lightbox-bar"><p id="lightbox-caption">${escapeHtml(locale.shots.diagram.caption)}</p><button type="button" class="lightbox-close" id="lightbox-close"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>${escapeHtml(locale.closeLabel)}</button></div></div></dialog>
</main>
<footer><div class="wrap"><nav aria-label="${escapeHtml(locale.navAria.footer)}">
<a href="${escapeHtml(locale.guideUrl)}">${escapeHtml(locale.footer.guide)}</a><a href="https://github.com/Shiftified/flow-slate/releases/latest">${escapeHtml(locale.footer.releases)}</a><a href="${escapeHtml(shaUrl)}"><code>SHA-256</code></a><a href="https://github.com/Shiftified/flow-slate">GitHub</a><a href="https://github.com/Shiftified/flow-slate/blob/main/docs/THIRD-PARTY-NOTICES.md">${escapeHtml(locale.footer.notices)}</a><a href="https://github.com/Shiftified/flow-slate/blob/main/LICENSE">MIT License</a>
</nav><p>${escapeHtml(locale.footer.disclaimer)}</p></div></footer>
<script>
if(location.protocol==='file:'){
  document.querySelectorAll('.lang a[href$="/"]').forEach(link=>{
    link.setAttribute('href',link.getAttribute('href')+'index.html');
  });
}
const reducedMotion=window.matchMedia('(prefers-reduced-motion: reduce)');
const easeOut='cubic-bezier(0.22, 1, 0.36, 1)';
const video=document.querySelector('video');
const play=document.querySelector('.play');
let playToken=0;
play.addEventListener('click',()=>{
  const token=++playToken;
  video.hidden=false;
  video.src=video.dataset.videoSrc||'';
  video.focus();
  video.play().catch(()=>{if(video.error) recover()});
  play.classList.add('is-leaving');
  void play.offsetWidth;
  const anims=play.getAnimations();
  if(anims.length===0){
    play.hidden=true;
    play.classList.remove('is-leaving');
  }else{
    Promise.allSettled(anims.map(a=>a.finished)).then(()=>{
      if(token===playToken && !video.hidden){
        play.hidden=true;
        play.classList.remove('is-leaving');
      }
    });
  }
});
function recover(){
  playToken++;
  video.hidden=true;
  play.classList.remove('is-leaving');
  play.hidden=false;
  play.focus();
}
video.addEventListener('error',recover);
const buttons=Array.from(document.querySelectorAll('[role=tab]'));
let activeIdx=-1;
function selectTab(current){
  const nextIdx=buttons.indexOf(current);
  const animate=activeIdx!==-1 && nextIdx!==activeIdx && !reducedMotion.matches;
  const dir=nextIdx>activeIdx?1:-1;
  activeIdx=nextIdx;
  buttons.forEach(button=>{
    const active=button===current;
    button.tabIndex=active?0:-1;
    button.setAttribute('aria-selected',String(active));
    document.getElementById(button.getAttribute('aria-controls')).hidden=!active;
  });
  if(animate){
    const panel=document.getElementById(current.getAttribute('aria-controls'));
    [panel.querySelector('.zoom'),panel.querySelector('figcaption')].forEach(el=>{
      if(!el) return;
      el.getAnimations().forEach(a=>a.cancel());
      el.animate(
        [{opacity:0,transform:'translateX('+(dir*8)+'px)'},{opacity:1,transform:'translateX(0)'}],
        {duration:200,easing:easeOut}
      );
    });
  }
}
buttons.forEach((button,i)=>{
  button.addEventListener('click',()=>selectTab(button));
  button.addEventListener('keydown',event=>{
    const n=buttons.length;
    const target={ArrowRight:(i+1)%n,ArrowLeft:(i+n-1)%n,Home:0,End:n-1}[event.key];
    if(target===undefined)return;
    event.preventDefault();
    selectTab(buttons[target]);
    buttons[target].focus();
  });
});
selectTab(buttons[0]);
document.querySelector('#jump').addEventListener('click',()=>{document.querySelector('#spec').open=true});
const download=document.querySelector('.download');
let landed=false;
video.addEventListener('timeupdate',()=>{
  if(video.currentTime>=68){
    if(!landed){
      landed=true;
      download.classList.remove('land');
      void download.offsetWidth;
      download.classList.add('land');
    }
  }else if(video.currentTime<67.5){
    landed=false;
    download.classList.remove('land');
  }
});
const lightbox=document.getElementById('lightbox');
const lightboxImg=document.getElementById('lightbox-img');
const lightboxCaption=document.getElementById('lightbox-caption');
const lightboxClose=document.getElementById('lightbox-close');
let supportsDisplayTransition;
function canTransitionDisplay(){
  if(supportsDisplayTransition!==undefined) return supportsDisplayTransition;
  if(!window.CSS?.supports?.('transition-behavior','allow-discrete') || !document.body) return false;
  const probe=document.createElement('div');
  probe.style.cssText='transition:display 1s allow-discrete !important;display:block;';
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display='none';
  supportsDisplayTransition=getComputedStyle(probe).display==='block';
  probe.remove();
  return supportsDisplayTransition;
}
function supportsTopLayerExit(){
  return window.CSS?.supports?.('overlay','auto') && canTransitionDisplay();
}
async function closeTopLayer(element){
  if(!supportsTopLayerExit()){
    element.setAttribute('data-closing','');
    const animations=element.getAnimations({subtree:true});
    if(animations.length>0){
      await Promise.race([
        Promise.allSettled(animations.map(a=>a.finished)),
        new Promise(r=>setTimeout(r,2000)),
      ]);
    }
    if(!element.hasAttribute('data-closing')) return;
    element.removeAttribute('data-closing');
  }
  element.close();
}
document.querySelectorAll('#screens a.zoom').forEach(link=>{
  link.addEventListener('click',event=>{
    if(event.metaKey||event.ctrlKey||event.shiftKey||event.altKey||event.button!==0) return;
    event.preventDefault();
    const img=link.querySelector('img');
    const caption=link.closest('figure')?.querySelector('figcaption');
    lightbox.removeAttribute('data-closing');
    lightboxImg.src=link.getAttribute('href');
    lightboxImg.alt=img?.alt||'';
    lightboxCaption.textContent=caption?.textContent||'';
    lightbox.showModal();
  });
});
lightboxClose.addEventListener('click',()=>closeTopLayer(lightbox));
lightbox.addEventListener('click',event=>{if(event.target===lightbox) closeTopLayer(lightbox)});
lightbox.addEventListener('cancel',event=>{event.preventDefault();closeTopLayer(lightbox)});
</script>
</body>
</html>
`;
}
