#!/usr/bin/env node
// End-to-end capture regression test.
//
// Requires: Chrome with --remote-debugging-port=9222 and the sniffer daemon on
// :9223 already running (launch with scripts/sniffer-start or MCP
// sniffer_start_stack). Point CDP_SNIFFER_DB_DIR at the same dir the daemon
// uses so the assertions read the right DB.
//
// What it proves (regressions from the 2026-12-11 audit):
//   1. first navigation of a NEW tab is captured (document + early assets)
//   2. Cookie header is present on request_headers (requestWillBeSentExtraInfo)
//   3. multipart / streamed POST bodies are captured (Network.getRequestPostData)
//   4. aborted requests get an http_events row with error_text (loadingFailed)
//   5. cross-site iframes (OOPIF) are captured
//   6. binary WebSocket frames are byte-exact (base64 + encoding)
//   7. loadingFinished/loadingFailed/requestWillBeSentExtraInfo carry request_id
//   8. redirect chain (302 -> 200) is consolidated
//   9. SSE + text WS + UI click are captured
import http from 'http';
import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import path from 'path';
import os from 'os';
import fs from 'fs';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const { WebSocket, WebSocketServer } = require('ws');

const CHROME_PORT = parseInt(process.env.CDP_CHROME_PORT || '9222');
const PAGE_PORT = parseInt(process.env.CDP_TEST_PORT || '8791');
const DB_DIR = process.env.CDP_SNIFFER_DB_DIR || path.join(os.homedir(), 'Documents', 'logs');
const DB_PATH = path.join(DB_DIR, 'cdp-sniffer.db');
const WS_BIN = 'AAEC/w==';

const truth = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log('PASS ' + name);
  else { failures++; console.log('FAIL ' + name + (detail ? ' -> ' + detail : '')); }
}

const PAGE = [
  '<!doctype html><html><head><title>sniffer-e2e</title></head><body>',
  '<button id="btn" class="probe">Click me</button>',
  '<img src="/pixel.png" alt="">',
  '<script>',
  'async function go() {',
  '  const j = (u, o) => fetch(u, o).then(r => r.status).catch(() => -1);',
  '  await j("/api/json");',
  '  await j("/api/json", { method: "POST", headers: { "content-type": "application/json", "x-test": "hdr-123" }, body: JSON.stringify({ hello: "sniffer", n: 42 }) });',
  '  await new Promise(res => { const x = new XMLHttpRequest(); x.open("POST", "/api/form"); x.setRequestHeader("content-type","application/x-www-form-urlencoded"); x.onload = res; x.onerror = res; x.send("a=1&b=dois"); });',
  '  const fd = new FormData(); fd.append("field", "value"); fd.append("file", new Blob([new Uint8Array(1024).fill(65)], { type: "application/octet-stream" }), "a.bin");',
  '  await j("/api/multipart", { method: "POST", body: fd });',
  '  await j("/api/large", { method: "POST", headers: { "content-type": "text/plain" }, body: "L".repeat(200000) });',
  '  await j("/api/redir");',
  '  await j("/api/nocontent");',
  '  navigator.sendBeacon("/api/beacon", "beacon-body");',
  '  const ws = new WebSocket("ws://127.0.0.1:' + PAGE_PORT + '/ws");',
  '  ws.onopen = () => { ws.send("ping-text"); ws.send(new Uint8Array([0,1,2,255])); };',
  '  const es = new EventSource("/sse");',
  '  es.addEventListener("tick", () => {});',
  '  const f = document.createElement("iframe"); f.src = "http://localhost:' + PAGE_PORT + '/frame"; document.body.appendChild(f);',
  '  document.getElementById("btn").addEventListener("click", () => console.log("clicked-probe"));',
  '  document.getElementById("btn").click();',
  '  console.log("sniffer-console-probe");',
  '}',
  'setTimeout(go, 400);',
  '</script></body></html>'
].join('\n');

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    truth.push({ method: req.method, url: req.url, len: body.length, cookie: !!req.headers.cookie });
    const u = req.url.split('?')[0];
    if (u === '/sse') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      let i = 0;
      const iv = setInterval(() => { i++; res.write('event: tick\ndata: message-' + i + '\n\n'); if (i >= 3) { clearInterval(iv); res.end(); } }, 100);
      return;
    }
    if (u === '/pixel.png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(Buffer.from('89504e470d0a1a0a', 'hex')); }
    if (u === '/api/redir') { res.writeHead(302, { location: '/api/final' }); return res.end(); }
    if (u === '/api/final') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"final":true}'); }
    if (u === '/api/nocontent') { res.writeHead(204); return res.end(); }
    if (u === '/frame') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html><body><script>fetch("/frame-data").then(r=>r.text()).then(t=>console.log("frame-ok",t.slice(0,20)))</script></body></html>'); }
    if (u === '/frame-data') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"frame":true,"secret":"cross-site"}'); }
    if (u === '/api/beacon') { res.writeHead(204); return res.end(); }
    res.writeHead(200, { 'content-type': u === '/' ? 'text/html' : 'application/json', 'set-cookie': 'sniffcookie=1; Path=/' });
    res.end(u === '/' ? PAGE : '{"ok":true,"path":"' + u + '"}');
  });
});
const wss = new WebSocketServer({ server });
wss.on('connection', ws => ws.on('message', (d, isBinary) => ws.send(isBinary ? d : 'echo:' + d.toString())));
await new Promise(r => server.listen(PAGE_PORT, '127.0.0.1', r));

// --- sanity: stack up? ---
const version = await fetch('http://127.0.0.1:' + CHROME_PORT + '/json/version').then(r => r.text()).catch(() => '');
if (version.indexOf('webSocketDebuggerUrl') === -1) {
  console.error('FAIL: Chrome not reachable on :' + CHROME_PORT + ' (launch the sniffer stack first)');
  process.exit(1);
}
const marker = 'e2e-' + Date.now();

// Realistic flow: open a tab (about:blank), let capture attach, THEN navigate.
// Opening /json/new?<url> starts the navigation before the attach round-trip,
// so the Document request itself can be lost (subresources are still captured).
const opened = await fetch('http://127.0.0.1:' + CHROME_PORT + '/json/new?about:blank', { method: 'PUT' }).then(r => r.json()).catch(e => ({ error: e.message }));
if (!opened || opened.error || !opened.webSocketDebuggerUrl) { console.error('FAIL: could not open tab: ' + JSON.stringify(opened).slice(0, 300)); process.exit(1); }
await sleep(1200);
await new Promise(resolve => {
  const ws = new WebSocket(opened.webSocketDebuggerUrl);
  ws.on('open', () => { ws.send(JSON.stringify({ id: 1, method: 'Page.navigate', params: { url: 'http://127.0.0.1:' + PAGE_PORT + '/?' + marker } })); });
  ws.on('message', d => { if (String(d).indexOf('"id":1') !== -1) { ws.close(); resolve(); } });
  ws.on('error', () => { try { ws.close(); } catch (e) {} resolve(); });
  setTimeout(() => { try { ws.close(); } catch (e) {} resolve(); }, 4000);
});
console.log('opened tab and navigated (marker ' + marker + '), waiting for capture...');

// --- wait for the capture to land (latest session) ---
const db = new Database(DB_PATH, { readonly: true });
let sessionId = null;
for (let i = 0; i < 40; i++) {
  await sleep(500);
  const s = db.prepare('SELECT id FROM sessions ORDER BY started_at DESC, rowid DESC LIMIT 1').get();
  if (!s) continue;
  const n = db.prepare('SELECT COUNT(*) c FROM http_events WHERE session_id = ? AND url LIKE ?').get(s.id, '%' + marker + '%').c;
  if (n > 0) { sessionId = s.id; break; }
}
if (!sessionId) { console.error('FAIL: no capture for this page — is the daemon writing to ' + DB_PATH + '?'); process.exit(1); }

// give the late async pieces (WS/SSE/OOPIF/body backfill) a moment
await sleep(2500);
const q = (sql, ...args) => db.prepare(sql).all(...args);
const one = (sql, ...args) => db.prepare(sql).get(...args);
const rows = q('SELECT * FROM http_events WHERE session_id = ?', sessionId);
const byUrl = suffix => rows.filter(r => (r.url || '').indexOf(suffix) !== -1);

// 1. first navigation captured
const doc = rows.find(r => (r.url || '') === 'http://127.0.0.1:' + PAGE_PORT + '/?' + marker);
check('first navigation document captured', !!doc && doc.status_code === 200, doc ? 'status=' + doc.status_code : 'row missing');

// 2. cookie header present (ExtraInfo merge)
const postJson = byUrl('/api/json').find(r => r.method === 'POST');
const headers = postJson && postJson.request_headers ? JSON.parse(postJson.request_headers) : {};
const hasCookie = Object.keys(headers).some(k => k.toLowerCase() === 'cookie');
check('Cookie header captured', hasCookie, postJson ? Object.keys(headers).join(',') : 'row missing');
const hasCustom = Object.keys(headers).some(k => k.toLowerCase() === 'x-test');
check('custom request header kept', hasCustom);

// 3. multipart body captured
const mp = byUrl('/api/multipart')[0];
const mpTruth = truth.find(t => t.url === '/api/multipart');
check('multipart body captured', !!mp && mp.request_body && mp.request_body.length === (mpTruth ? mpTruth.len : -1), mp ? 'len=' + (mp.request_body || '').length : 'row missing');

// 4. aborted request gets a row with error_text
const nc = byUrl('/api/nocontent')[0];
check('aborted request consolidated with error_text', !!nc && !!nc.error_text, nc ? 'error=' + nc.error_text : 'row missing');

// 5. OOPIF iframe traffic captured
const frameData = byUrl('/frame-data')[0];
check('cross-site iframe (OOPIF) request captured', !!frameData, frameData ? 'status=' + frameData.status_code : 'row missing');

// 6. binary WS frame byte-exact
const bin = one("SELECT * FROM ws_frames WHERE session_id = ? AND opcode = 2 AND direction = 'sent'", sessionId);
check('binary WS payload kept as base64', !!bin && bin.payload === WS_BIN && bin.encoding === 'base64', bin ? JSON.stringify(bin.payload) + '/' + bin.encoding : 'row missing');
const txt = one("SELECT * FROM ws_frames WHERE session_id = ? AND opcode = 1 AND direction = 'sent'", sessionId);
check('text WS frame captured', !!txt && txt.payload === 'ping-text' && txt.encoding === 'utf8', txt ? JSON.stringify(txt.payload) : 'row missing');

// 7. request_id present on lifecycle events
const missing = one("SELECT COUNT(*) c FROM cdp_events WHERE method IN ('Network.loadingFinished','Network.loadingFailed','Network.requestWillBeSentExtraInfo') AND request_id IS NULL").c;
check('request_id indexed on all lifecycle events', missing === 0, 'nulls=' + missing);

// 8. redirect chain
const redir = byUrl('/api/redir')[0];
const final = byUrl('/api/final')[0];
check('redirect 302 captured', !!redir && redir.status_code === 302);
check('post-redirect 200 captured', !!final && final.status_code === 200);

// 9. SSE + UI + large body
const sse = one('SELECT COUNT(*) c FROM sse_events WHERE session_id = ?', sessionId).c;
check('SSE events captured', sse >= 3, 'count=' + sse);
const ui = one("SELECT COUNT(*) c FROM cdp_events WHERE session_id = ? AND params LIKE '%[cdp-ui]%' AND params LIKE '%button%'", sessionId).c;
check('UI click captured', ui >= 1, 'count=' + ui);
const large = byUrl('/api/large')[0];
check('200KB request body captured', !!large && (large.request_body || '').length === 200000, large ? 'len=' + (large.request_body || '').length : 'row missing');

// 10. new capture columns are populated (session/target correlation)
const corr = one('SELECT COUNT(*) c FROM http_events WHERE session_id = ? AND cdp_session_id IS NOT NULL AND target_id IS NOT NULL', sessionId).c;
check('cdp_session_id/target_id populated', corr > 0, 'rows=' + corr);

db.close();
server.close();
wss.close();
console.log(failures === 0 ? '\nALL PASS (' + rows.length + ' http rows, session ' + sessionId + ')' : '\nFAILURES: ' + failures);
process.exit(failures === 0 ? 0 : 1);
