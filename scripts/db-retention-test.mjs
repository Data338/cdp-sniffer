#!/usr/bin/env node
// DB retention / migration test — no Chrome needed.
// Verifies: per-session trimming, session budget pruning, truncation flags,
// body backfill by request_id and the new schema columns.
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';

const require = createRequire(import.meta.url);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniffer-db-'));
process.env.CDP_SNIFFER_DB_DIR = dir;
process.env.CDP_SNIFFER_MAX_HTTP = '50';
process.env.CDP_SNIFFER_MAX_CDP = '40';
process.env.CDP_SNIFFER_MAX_BODY = '100';
process.env.CDP_SNIFFER_MAX_SESSIONS = '3';

const db = require('../src/db.js');
db.open();
let failures = 0;
function check(name, cond, detail) {
  if (cond) { console.log('PASS ' + name); }
  else { failures++; console.log('FAIL ' + name + (detail ? ' -> ' + detail : '')); }
}
function http(session, n, extra) {
  db.insertHttpEvent(Object.assign({
    session_id: session, ts: Date.now(), method: 'GET', url: 'http://x/' + n,
    status_code: 200, request_headers: {}, response_headers: {}, duration_ms: 5
  }, extra || {}));
}

// 1. per-session retention: session A overflows, session B untouched
db.startSession('sess-A');
for (let i = 0; i < 130; i++) http('sess-A', i);
db.startSession('sess-B');
for (let i = 0; i < 10; i++) http('sess-B', i);
const aCount = db.getDb().prepare('SELECT COUNT(*) c FROM http_events WHERE session_id = ?').get('sess-A').c;
const bCount = db.getDb().prepare('SELECT COUNT(*) c FROM http_events WHERE session_id = ?').get('sess-B').c;
// trimming runs in steps, so the cap is approximate (<= MAX + step)
check('session A trimmed near cap', aCount > 0 && aCount <= 62, 'count=' + aCount);
check('session B intact (10)', bCount === 10, 'count=' + bCount);
const otherRaw = db.getDb().prepare('SELECT COUNT(*) c FROM http_events WHERE session_id NOT IN (?,?)').get('sess-A', 'sess-B').c;
check('no cross-session deletion', otherRaw === 0, 'other=' + otherRaw);

// 2. body truncation is flagged, not silent
http('sess-B', 'big', { method: 'POST', request_body: 'X'.repeat(500), response_body: 'Y'.repeat(500) });
const big = db.getDb().prepare("SELECT length(request_body) rb, length(response_body) sb, request_body_truncated rt, response_body_truncated st FROM http_events WHERE url LIKE '%big%'").get();
check('request body truncated to 100', big.rb === 100, 'len=' + big.rb);
check('request truncation flagged', big.rt === 1, 'flag=' + big.rt);
check('response truncation flagged', big.st === 1, 'flag=' + big.st);

// 3. failed request row keeps error_text
http('sess-B', 'fail', { method: 'POST', status_code: null, error_text: 'net::ERR_ABORTED', canceled: 1 });
const failed = db.getDb().prepare("SELECT error_text, canceled FROM http_events WHERE url LIKE '%fail%'").get();
check('error_text stored', failed.error_text === 'net::ERR_ABORTED', JSON.stringify(failed));
check('canceled flag stored', failed.canceled === 1, 'canceled=' + failed.canceled);

// 4. session budget: 4th+ session prunes the oldest
db.startSession('sess-C');
db.startSession('sess-D');
db.startSession('sess-E');
const sessions = db.getDb().prepare('SELECT id FROM sessions ORDER BY id').all().map(r => r.id);
check('session budget keeps 3', sessions.length === 3, sessions.join(','));
check('oldest session pruned', sessions.indexOf('sess-A') === -1, sessions.join(','));

// 5. request-id based body backfill works with cdp_session_id
db.insertHttpEvent({ session_id: 'sess-E', ts: Date.now(), method: 'POST', url: 'http://x/up', status_code: 200, request_id: 'r-1', cdp_session_id: 'cdp-1' });
db.updateCdpBody('r-1', '{"ok":true}', 'cdp-1');
db.updateHttpRequestBody('r-1', '{"in":1}', 'cdp-1');
const up = db.getDb().prepare("SELECT request_body, response_body FROM http_events WHERE request_id = 'r-1'").get();
check('request body backfilled', up.request_body === '{"in":1}', JSON.stringify(up));
check('response body backfilled', up.response_body === '{"ok":true}', JSON.stringify(up));

// 6. clearing all resets sequences and keeps schema usable
db.clearAll();
const left = db.getDb().prepare('SELECT (SELECT COUNT(*) FROM http_events) h, (SELECT COUNT(*) FROM cdp_events) c, (SELECT COUNT(*) FROM sessions) s').get();
check('clearAll wipes everything', left.h === 0 && left.c === 0 && left.s === 0, JSON.stringify(left));
db.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(failures === 0 ? '\nALL PASS' : '\nFAILURES: ' + failures);
process.exit(failures === 0 ? 0 : 1);
