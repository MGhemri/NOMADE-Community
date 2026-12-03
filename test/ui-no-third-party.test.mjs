import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,readFileSync,readdirSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {UI_CSP,uiCsp,loadUiAssets,shellPage,authPage} from '../src/admin-ui.mjs';

// NOMADE sends nothing to a third party: no external URL, font, script, beacon or
// analytics in the owner UI, and the CSP forbids any cross-origin connection.
// design/prototype lives in the private repository only (outside the V1.0 product).
const ROOTS=['ui','design/prototype'].filter(d=>existsSync(d));
const walk=d=>readdirSync(d).flatMap(n=>{const p=join(d,n);return statSync(p).isDirectory()?walk(p):[p];});
const textFiles=ROOTS.flatMap(walk).filter(p=>/\.(html|css|js|mjs|svg)$/.test(p));
const W3C=/^https?:\/\/www\.w3\.org\/(2000\/svg|1999\/xlink)/;

test('UI and prototype contain no external URL (fonts, CDN, analytics, beacons)',()=>{
  // ui/app.js and ui/app.css at least (the private prototype adds more).
  assert.ok(textFiles.length>=2&&textFiles.some(f=>f.endsWith('app.js')));
  for(const f of textFiles){
    const t=readFileSync(f,'utf8');
    for(const m of t.matchAll(/(?:https?:)?\/\/[a-z0-9.-]+\.[a-z]{2,}[^\s"'`)<]*/gi)){
      assert.ok(W3C.test(m[0]),f+' references '+m[0]);
    }
    assert.doesNotMatch(t,/sendBeacon|XMLHttpRequest|WebSocket|EventSource|@import|importScripts|navigator\.serviceWorker|gtag|google-analytics|googletagmanager|segment|mixpanel|sentry/i,f);
  }
});

test('UI requests only the same-origin admin API and packaged plugin assets',()=>{
  const js=readFileSync('ui/app.js','utf8');
  const calls=[...js.matchAll(/\bfetch\(([^)]*)\)/g)].map(m=>m[1]);
  assert.equal(calls.length,2);
  assert.match(calls[0],/^"\/admin\/api\/"\+path/);
  assert.equal(calls[1],'"/admin/ui/assets/"+name');
  const assets=[...js.match(/const paths=\[(.*?)\];/)[1].matchAll(/"([^"]+)"/g)].map(m=>m[1]);
  assert.deepEqual(assets,["nomade-chatgpt-plugin.json","nomade-chatgpt-mcp.json","nomade-chatgpt-skill.md","nomade-chatgpt.png"]);
  const installed=loadUiAssets();
  for(const asset of assets)assert.ok(installed.has('/admin/ui/assets/'+asset),asset);
});

test('CSP refuses every cross-origin load and the pages only reference same-origin assets',()=>{
  for(const csp of [UI_CSP,uiCsp('n0nce')]){
    assert.match(csp,/default-src 'none'/);
    assert.match(csp,/connect-src 'self'/);
    assert.match(csp,/img-src 'self'/);
    assert.match(csp,/style-src 'self'/);
    assert.doesNotMatch(csp,/https?:|\*|unsafe-eval|font-src|frame-src|object-src/);
  }
  for(const html of [shellPage({csrf:'c',nonce:'n',envLabel:'x',hasPasskeys:false}),authPage({body:'<p>x</p>'})]){
    for(const m of html.matchAll(/(?:src|href|action)="([^"]+)"/g))assert.match(m[1],/^(\/|#)/,'external reference '+m[1]);
  }
  assert.ok(loadUiAssets().size>=5);
});

test('access windows use the transparent logo, centred, readable in light and dark',()=>{
  const html=authPage({body:'<p>x</p>'});
  assert.match(html,/<div class="access-logo"><img class="logo-access" src="\/admin\/ui\/assets\/nomade-access-logo\.png"/);
  const png=loadUiAssets().get('/admin/ui/assets/nomade-access-logo.png').body;
  assert.equal(png.subarray(1,4).toString(),'PNG');
  assert.equal(png[25],6,'RGBA colour type: transparent background');
  const css=readFileSync('ui/app.css','utf8');
  assert.match(css,/\.access-logo\{display:flex;justify-content:center;flex-direction:column;align-items:center/);
  assert.match(html,/<p class="access-slogan">Your memory\. Your infrastructure\. Any AI\.<\/p>/);
  assert.match(html,/<div class="access-body">/);
  assert.match(css,/:root\[data-theme="dark"\] \.logo-access\{background:#f7f7f5/);
  assert.match(css,/prefers-color-scheme:dark\)\{:root\[data-theme="auto"\] \.logo-access\{background:#f7f7f5/);
});
