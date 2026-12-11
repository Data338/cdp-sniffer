const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { WebSocket, WebSocketServer } = require('ws');

// Domains enabled on every attached target.
const AUTO_DOMAINS = ['Network', 'Console', 'Page', 'Runtime', 'DOM', 'Storage'];

// Target types we capture. OOPIF iframes and dedicated/shared/service workers
// get their own CDP session (flatten mode), so their traffic is captured too.
const CAPTURE_TYPES = ['page', 'iframe', 'webview', 'worker', 'shared_worker', 'service_worker'];

// Safety valve: a page that keeps aborting requests without loadingFinished
// would otherwise grow this map forever.
const MAX_PENDING_REQUESTS = 500;

const CDP_BUFFER = 100 * 1024 * 1024;

var OBSERVER_SCRIPT = '';
try {
  OBSERVER_SCRIPT = fs.readFileSync(path.join(__dirname, 'observer-script.js'), 'utf8');
} catch (e) {
  console.error('[proxy] Failed to load observer-script.js:', e.message);
}

// Merge two header objects case-insensitively. Values from `extra` win
// (requestWillBeSentExtraInfo carries the real Cookie/Authorization headers,
// which Chrome omits from requestWillBeSent.request.headers).
function mergeHeaders(base, extra) {
  if (!base && !extra) return null;
  var out = {};
  var seen = {};
  var k;
  function put(name, value, overwrite) {
    var lk = String(name).toLowerCase();
    if (Object.prototype.hasOwnProperty.call(seen, lk)) {
      if (!overwrite) return;
      delete out[seen[lk]];
    }
    seen[lk] = name;
    out[name] = value;
  }
  if (base) {
    for (k in base) {
      if (base[k] !== undefined && base[k] !== null) put(k, base[k], false);
    }
  }
  if (extra) {
    for (k in extra) {
      if (extra[k] !== undefined && extra[k] !== null) put(k, extra[k], true);
    }
  }
  return out;
}

function targetTypeOk(type) {
  return CAPTURE_TYPES.indexOf(type) !== -1;
}

function targetUrlSkipped(url) {
  var u = String(url || '');
  return u.indexOf('chrome-extension://') === 0 ||
         u.indexOf('devtools://') === 0 ||
         u.indexOf('chrome-untrusted://') === 0;
}

// ============================================================
// createProxy(listenPort, targetPort, handlers)
//   handlers: onCdpEvent, onHttpEvent, onResponseBody(requestId, body, cdpSessionId),
//             onRequestBody(requestId, body, cdpSessionId), onWsFrame, onSseEvent,
//             onWsConnect, onWsClose, sessionId
//
// Capture path: ONE browser-level WebSocket in flatten mode with
// Target.setAutoAttach(waitForDebuggerOnStart: true), so page/iframe/worker
// targets are paused until the capture domains are enabled. This is what makes
// the first navigation of a brand-new tab observable (no attach race).
// ============================================================
function createProxy(listenPort, targetPort, handlers) {
  var onCdpEvent = handlers.onCdpEvent;
  var onHttpEvent = handlers.onHttpEvent;
  var onResponseBody = handlers.onResponseBody;
  var onRequestBody = handlers.onRequestBody;
  var onWsFrame = handlers.onWsFrame;
  var onSseEvent = handlers.onSseEvent;
  var onWsConnect = handlers.onWsConnect;
  var onWsClose = handlers.onWsClose;
  var sessionId = handlers.sessionId || crypto.randomUUID().slice(0, 8);

  var browserWs = null;
  var reconnectTimer = null;
  var reconnectDelay = 1000;
  var cmdSeq = 0;

  var sessions = new Map();          // cdpSessionId -> session state
  var sessionsByTarget = new Map();  // targetId -> session state
  var browserCommands = new Map();   // browser-level command id -> { kind, targetInfo }

  function sendRaw(method, params, cdpSessionId) {
    var id = ++cmdSeq;
    var msg = { id: id, method: method, params: params || {} };
    if (cdpSessionId) msg.sessionId = cdpSessionId;
    try {
      if (browserWs && browserWs.readyState === WebSocket.OPEN) browserWs.send(JSON.stringify(msg));
    } catch (e) { /* socket died mid-send */ }
    return id;
  }

  function parseMessage(msg) {
    var ts = Date.now();
    try {
      var parsed = typeof msg === 'string' ? JSON.parse(msg) : msg;
      if (parsed.id !== undefined && parsed.method) {
        return { ts: ts, type: 'request', id: parsed.id, method: parsed.method, domain: parsed.method.split('.')[0], params: parsed.params };
      } else if (parsed.id !== undefined && parsed.result !== undefined) {
        return { ts: ts, type: 'response', id: parsed.id, result: parsed.result };
      } else if (parsed.id !== undefined && parsed.error) {
        return { ts: ts, type: 'error', id: parsed.id, error: parsed.error };
      } else if (parsed.method) {
        return { ts: ts, type: 'event', method: parsed.method, domain: parsed.method.split('.')[0], params: parsed.params };
      }
      return { ts: ts, type: 'unknown', raw: parsed };
    } catch (e) {
      return { ts: ts, type: 'raw', payload: String(msg).slice(0, 200) };
    }
  }

  // Fill denormalized columns used by the DB indexes / MCP filters.
  function enrich(entry) {
    var p = entry.params || {};
    if (p && p.requestId !== undefined && entry.request_id === undefined) entry.request_id = p.requestId;
    if (entry.domain === 'Network') {
      if (entry.method === 'Network.requestWillBeSent' && p.request) {
        entry.http_method = p.request.method;
        entry.url = p.request.url;
      } else if (entry.method === 'Network.responseReceived' && p.response) {
        entry.url = p.response.url;
        entry.status_code = p.response.status;
      } else if (!entry.url && p.documentURL) {
        entry.url = p.documentURL;
      }
    }
    return entry;
  }

  function emit(entry, wsId, state) {
    entry.session_id = sessionId;
    if (wsId) entry.wsId = wsId;
    if (state) {
      entry.cdp_session_id = state.sessionId;
      entry.target_id = state.targetId;
      entry.target_type = state.type;
    }
    if (onCdpEvent) onCdpEvent(enrich(entry));
  }

  function setupSession(cdpSessionId, targetInfo, waitingForDebugger, attachKind) {
    if (!cdpSessionId || sessions.has(cdpSessionId)) return null;
    var type = targetInfo.type;
    var url = targetInfo.url || '';
    if (!targetTypeOk(type) || targetUrlSkipped(url)) {
      // Never leave a target paused on our account.
      sendRaw('Runtime.runIfWaitingForDebugger', {}, cdpSessionId);
      sendRaw('Target.detachFromTarget', { sessionId: cdpSessionId });
      return null;
    }
    // One session per target: a target can be reached by our explicit attach AND
    // by parent auto-attach. Keep the first, detach the duplicate (after resuming
    // it, so a paused target never hangs).
    var existingState = sessionsByTarget.get(targetInfo.targetId);
    if (existingState && existingState.sessionId !== cdpSessionId) {
      sendRaw('Runtime.runIfWaitingForDebugger', {}, cdpSessionId);
      sendRaw('Target.detachFromTarget', { sessionId: cdpSessionId });
      return null;
    }
    var st = {
      sessionId: cdpSessionId,
      targetId: targetInfo.targetId,
      type: type,
      url: url,
      wsId: 'cdp-' + cdpSessionId.slice(0, 6),
      waitingForDebugger: !!waitingForDebugger,
      attachKind: attachKind,
      reqMap: new Map(),
      urlMap: new Map(),
      pendingExtra: new Map(),
      bodyMap: new Map(),
      postDataMap: new Map(),
      closed: false
    };
    sessions.set(cdpSessionId, st);
    sessionsByTarget.set(st.targetId, st);

    sendRaw('Network.enable', { maxTotalBufferSize: CDP_BUFFER, maxResourceBufferSize: CDP_BUFFER }, cdpSessionId);
    sendRaw('Console.enable', {}, cdpSessionId);
    sendRaw('Runtime.enable', {}, cdpSessionId);
    sendRaw('DOM.enable', {}, cdpSessionId);
    sendRaw('Storage.enable', {}, cdpSessionId);
    if (type === 'page' || type === 'iframe' || type === 'webview') {
      sendRaw('Page.enable', {}, cdpSessionId);
      if (OBSERVER_SCRIPT) {
        sendRaw('Page.addScriptToEvaluateOnNewDocument', { source: OBSERVER_SCRIPT }, cdpSessionId);
      }
    }
    // Child targets (OOPIF iframes, dedicated/shared/service workers) are only
    // auto-attached as RELATED targets of their parent session. With
    // waitForDebuggerOnStart the child is paused until setupSession() enables
    // its capture domains, so its first requests are not lost.
    sendRaw('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, cdpSessionId);
    // Resume last: every domain above is enabled before the target runs.
    sendRaw('Runtime.runIfWaitingForDebugger', {}, cdpSessionId);
    if (OBSERVER_SCRIPT && (type === 'page' || type === 'iframe' || type === 'webview')) {
      setTimeout(function () {
        if (!st.closed && browserWs && browserWs.readyState === WebSocket.OPEN) {
          sendRaw('Runtime.evaluate', { expression: OBSERVER_SCRIPT, silent: true, returnByValue: false }, cdpSessionId);
        }
      }, 120);
    }
    return st;
  }

  function teardownSession(cdpSessionId) {
    var st = sessions.get(cdpSessionId);
    if (!st) return;
    st.closed = true;
    sessions.delete(cdpSessionId);
    if (sessionsByTarget.get(st.targetId) === st) sessionsByTarget.delete(st.targetId);
  }

  function teardownTarget(targetId) {
    var st = sessionsByTarget.get(targetId);
    if (st) teardownSession(st.sessionId);
  }

  function attachExistingTargets() {
    var id = sendRaw('Target.getTargets');
    browserCommands.set(id, { kind: 'getTargets' });
  }

  // ------------------------------------------------------------
  // HTTP consolidation
  // ------------------------------------------------------------

  function finalizeHttp(st, requestId, override) {
    var h = st.reqMap.get(requestId);
    if (!h) return;
    if (!h.method || !h.url) { st.reqMap.delete(requestId); st.pendingExtra.delete(requestId); return; }
    var ev = {
      session_id: sessionId,
      cdp_session_id: st.sessionId,
      target_id: st.targetId,
      request_id: requestId,
      ts: h.ts,
      method: h.method,
      url: h.url,
      status_code: h.status_code != null ? h.status_code : null,
      request_headers: h.request_headers || null,
      request_body: h.request_body != null ? h.request_body : null,
      response_headers: h.response_headers || null,
      response_body: null,
      duration_ms: h.ts_finished ? (h.ts_finished - h.ts) : null,
      error_text: null,
      request_body_truncated: 0,
      response_body_truncated: 0
    };
    if (h.extra_headers) ev.request_headers = mergeHeaders(h.request_headers, h.extra_headers);
    if (override) {
      for (var k in override) {
        if (override[k] !== undefined) ev[k] = override[k];
      }
    }
    if (onHttpEvent) onHttpEvent(ev);
    st.reqMap.delete(requestId);
    st.pendingExtra.delete(requestId);
  }

  function pruneReqMap(st) {
    if (st.reqMap.size <= MAX_PENDING_REQUESTS) return;
    var keys = Array.from(st.reqMap.keys());
    keys.sort(function (a, b) { return st.reqMap.get(a).ts - st.reqMap.get(b).ts; });
    for (var i = 0; i < keys.length - MAX_PENDING_REQUESTS; i++) finalizeHttp(st, keys[i]);
  }

  function fetchResponseBody(st, requestId) {
    var id = sendRaw('Network.getResponseBody', { requestId: requestId }, st.sessionId);
    st.bodyMap.set(id, requestId);
  }

  function fetchRequestPostData(st, requestId) {
    var id = sendRaw('Network.getRequestPostData', { requestId: requestId }, st.sessionId);
    st.postDataMap.set(id, requestId);
  }

  function handleNetworkEvent(st, parsed) {
    var p = parsed.params || {};
    var method = parsed.method;
    var rid = p.requestId;

    if (method === 'Network.requestWillBeSent') {
      var req = p.request || {};
      if (p.redirectResponse && st.reqMap.has(rid)) {
        finalizeHttp(st, rid, {
          status_code: p.redirectResponse.status,
          response_headers: p.redirectResponse.headers || null,
          duration_ms: parsed.ts - st.reqMap.get(rid).ts
        });
      }
      var pending = st.pendingExtra.get(rid) || null;
      st.reqMap.set(rid, {
        ts: parsed.ts,
        method: req.method || 'GET',
        url: req.url || null,
        request_headers: req.headers || null,
        extra_headers: pending,
        request_body: req.postData != null ? String(req.postData) : null,
        hasPostData: !!req.hasPostData,
        status_code: null,
        response_headers: null,
        ts_finished: null
      });
      if (pending) st.pendingExtra.delete(rid);
      // Large / multipart / streamed bodies are not inlined by Chrome:
      // requestWillBeSent only carries hasPostData=true.
      if (req.hasPostData && req.postData == null) fetchRequestPostData(st, rid);
      pruneReqMap(st);
      return;
    }

    if (method === 'Network.requestWillBeSentExtraInfo') {
      var h1 = st.reqMap.get(rid);
      if (h1) h1.extra_headers = mergeHeaders(h1.extra_headers, p.headers);
      else st.pendingExtra.set(rid, p.headers || null);
      return;
    }

    if (method === 'Network.responseReceivedExtraInfo') {
      var h2 = st.reqMap.get(rid);
      if (h2) {
        if (p.headers) h2.response_headers = mergeHeaders(h2.response_headers, p.headers);
        if (p.statusCode != null) h2.status_code = p.statusCode;
      }
      return;
    }

    if (method === 'Network.responseReceived') {
      var h3 = st.reqMap.get(rid);
      var resp = p.response || {};
      if (h3) {
        if (resp.status != null) h3.status_code = resp.status;
        if (resp.headers) h3.response_headers = mergeHeaders(h3.response_headers, resp.headers);
        h3.req_type = resp.type || p.type || null;
        h3.from_disk_cache = !!resp.fromDiskCache;
      }
      return;
    }

    if (method === 'Network.loadingFinished') {
      var h4 = st.reqMap.get(rid);
      if (h4) h4.ts_finished = parsed.ts;
      var wanted = !!(h4 && (h4.req_type === 'XHR' || h4.req_type === 'Fetch' || h4.req_type === 'Document'));
      finalizeHttp(st, rid);
      if (wanted) fetchResponseBody(st, rid);
      return;
    }

    if (method === 'Network.loadingFailed') {
      // Aborted / blocked / DNS / CORS failures: without this they would only
      // show up in cdp_events and never get a consolidated http_events row.
      finalizeHttp(st, rid, {
        error_text: p.errorText || 'failed',
        canceled: !!p.canceled,
        duration_ms: st.reqMap.has(rid) ? parsed.ts - st.reqMap.get(rid).ts : null
      });
      return;
    }

    if (method === 'Network.webSocketCreated') {
      if (rid && p.url) st.urlMap.set(rid, p.url);
      return;
    }

    if (method === 'Network.webSocketHandshakeResponseReceived') {
      if (rid && p.response && p.response.url) st.urlMap.set(rid, p.response.url);
      return;
    }

    if (method === 'Network.webSocketFrameSent' || method === 'Network.webSocketFrameReceived') {
      var wresp = p.response || {};
      var opcode = wresp.opcode;
      var payload = wresp.payloadData != null ? wresp.payloadData : null;
      // Text frames arrive as UTF-8; binary frames arrive as base64. Keep
      // binary payloads byte-exact in base64 instead of mojibake-ing them.
      var encoding = (opcode === 1) ? 'utf8' : 'base64';
      if (onWsFrame) {
        onWsFrame({
          session_id: sessionId,
          cdp_session_id: st.sessionId,
          target_id: st.targetId,
          wsId: st.wsId,
          ts: parsed.ts,
          request_id: rid,
          url: st.urlMap.get(rid) || null,
          direction: (method === 'Network.webSocketFrameSent') ? 'sent' : 'received',
          opcode: opcode != null ? opcode : null,
          payload: payload,
          encoding: encoding
        });
      }
      return;
    }

    if (method === 'Network.eventSourceMessageReceived') {
      if (onSseEvent) {
        onSseEvent({
          session_id: sessionId,
          cdp_session_id: st.sessionId,
          target_id: st.targetId,
          wsId: st.wsId,
          ts: parsed.ts,
          request_id: rid,
          url: st.urlMap.get(rid) || null,
          event_name: p.eventName,
          event_id: p.eventId,
          data: p.data
        });
      }
    }
  }

  function handleSessionResponse(st, parsed) {
    if (!parsed.result) return;
    if (parsed.result.body !== undefined && st.bodyMap.has(parsed.id)) {
      var requestId = st.bodyMap.get(parsed.id);
      st.bodyMap.delete(parsed.id);
      var body = parsed.result.body;
      if (parsed.result.base64Encoded) {
        try { body = Buffer.from(body, 'base64').toString('utf-8'); } catch (e) { body = '[base64 decode error]'; }
      }
      if (onResponseBody && body != null) onResponseBody(requestId, body, st.sessionId);
      return;
    }
    if (typeof parsed.result.postData === 'string' && st.postDataMap.has(parsed.id)) {
      var rid2 = st.postDataMap.get(parsed.id);
      st.postDataMap.delete(parsed.id);
      var pd = parsed.result.postData;
      var h = st.reqMap.get(rid2);
      if (h && h.request_body == null) h.request_body = pd;
      if (onRequestBody) onRequestBody(rid2, pd, st.sessionId);
    }
  }

  function handleSessionMessage(st, parsed) {
    if (parsed.id !== undefined) { handleSessionResponse(st, parsed); return; }
    if (parsed.method && parsed.method.indexOf('Network.') === 0) handleNetworkEvent(st, parsed);
  }

  // ------------------------------------------------------------
  // Browser-level message routing
  // ------------------------------------------------------------

  function handleBrowserEvent(parsed) {
    var m = parsed.method;
    var p = parsed.params || {};
    if (m === 'Target.attachedToTarget') {
      setupSession(p.sessionId, p.targetInfo || {}, p.waitingForDebugger, 'auto');
      return;
    }
    if (m === 'Target.targetCreated') {
      // Auto-attach only follows RELATED targets (opener/iframe/worker).
      // A brand-new tab (Target.createTarget, Ctrl+T, /json/new) has no opener,
      // so it must be attached explicitly or its traffic is invisible.
      var info = p.targetInfo || {};
      // Only tabs need an explicit attach: they have no opener, so the
      // browser-level auto-attach does not treat them as related. Iframes and
      // workers are auto-attached by their parent session (see setupSession).
      if (info.type === 'page' && !targetUrlSkipped(info.url) && !sessionsByTarget.has(info.targetId)) {
        var aid = sendRaw('Target.attachToTarget', { targetId: info.targetId, flatten: true });
        browserCommands.set(aid, { kind: 'attach', targetInfo: info });
      }
      return;
    }
    if (m === 'Target.detachedFromTarget') {
      teardownSession(p.sessionId);
      return;
    }
    if (m === 'Target.targetDestroyed') {
      teardownTarget(p.targetId);
      return;
    }
    if (m === 'Target.targetInfoChanged') {
      var info = p.targetInfo || {};
      var st = sessionsByTarget.get(info.targetId);
      if (st) {
        st.url = info.url || st.url;
        st.type = info.type || st.type;
      }
    }
  }

  function handleBrowserCommandResponse(pending, parsed) {
    if (pending.kind === 'getTargets' && parsed.result && parsed.result.targetInfos) {
      parsed.result.targetInfos.forEach(function (info) {
        if (!targetTypeOk(info.type) || targetUrlSkipped(info.url)) return;
        var id = sendRaw('Target.attachToTarget', { targetId: info.targetId, flatten: true });
        browserCommands.set(id, { kind: 'attach', targetInfo: info });
      });
      return;
    }
    if (pending.kind === 'attach' && parsed.result && parsed.result.sessionId) {
      setupSession(parsed.result.sessionId, pending.targetInfo, false, 'manual');
    }
  }

  function onBrowserMessage(data) {
    var txt = data.toString();
    var parsed;
    try { parsed = JSON.parse(txt); } catch (e) { return; }
    var cdpSessionId = parsed.sessionId || null;
    var entry = parseMessage(txt);
    entry.direction = 'browser→client';

    if (cdpSessionId) {
      var st = sessions.get(cdpSessionId);
      if (onCdpEvent) emit(entry, st ? st.wsId : 'cdp-unknown', st || null);
      if (st) {
        // handleSessionMessage needs the parseMessage-shaped entry (ts/params/method),
        // not the raw CDP frame JSON.
        handleSessionMessage(st, entry);
        // In flatten mode Target.attachedToTarget/detachedFromTarget for child
        // targets (OOPIF, workers) arrive on the PARENT session.
        if (entry.method && entry.method.indexOf('Target.') === 0) handleBrowserEvent(parsed);
      }
      return;
    }

    if (parsed.id !== undefined) {
      var pending = browserCommands.get(parsed.id);
      if (pending) {
        browserCommands.delete(parsed.id);
        handleBrowserCommandResponse(pending, parsed);
      }
      if (onCdpEvent) emit(entry, 'browser');
      return;
    }

    if (onCdpEvent) emit(entry, 'browser');
    handleBrowserEvent(parsed);
  }

  // ------------------------------------------------------------
  // Capture connection + reconnect
  // ------------------------------------------------------------

  function scheduleReconnect() {
    if (reconnectTimer) return;
    var delay = Math.min(reconnectDelay, 30000);
    console.error('[capture] browser WS down, reconnecting in ' + (delay / 1000) + 's...');
    reconnectTimer = setTimeout(function () {
      reconnectTimer = null;
      reconnectDelay = Math.min(reconnectDelay * 2, 60000);
      startCapture();
    }, delay);
  }

  function connectBrowser(wsUrl) {
    var ws = new WebSocket(wsUrl);
    browserWs = ws;

    ws.on('open', function () {
      reconnectDelay = 1000;
      console.log('\x1b[1m\x1b[92mCAPTURE\x1b[0m  browser connected (flatten sessions, ' + AUTO_DOMAINS.length + ' domains)');
      if (onWsConnect) onWsConnect('browser');
      sendRaw('Target.setDiscoverTargets', { discover: true });
      // waitForDebuggerOnStart pauses new targets until the domains below are
      // enabled, so the document + early subresources of a new tab are never
      // missed. Every attached target is resumed in setupSession().
      sendRaw('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
      attachExistingTargets();
    });

    ws.on('message', onBrowserMessage);

    ws.on('close', function () {
      if (browserWs === ws) browserWs = null;
      sessions.forEach(function (st) { st.closed = true; });
      sessions.clear();
      sessionsByTarget.clear();
      browserCommands.clear();
      if (onWsClose) onWsClose('browser');
      scheduleReconnect();
    });

    ws.on('error', function (err) {
      console.error('[capture] browser WS error: ' + ((err && err.message) || 'unknown'));
    });
  }

  function startCapture() {
    http.get('http://127.0.0.1:' + targetPort + '/json/version', function (res) {
      var body = '';
      res.on('data', function (c) { body += c; });
      res.on('end', function () {
        var wsUrl = null;
        try { wsUrl = JSON.parse(body).webSocketDebuggerUrl; } catch (e) { wsUrl = null; }
        if (!wsUrl) { scheduleReconnect(); return; }
        connectBrowser(wsUrl);
      });
    }).on('error', function () { scheduleReconnect(); });
  }

  // ------------------------------------------------------------
  // RELAY — HTTP/WS proxy for external CDP clients (unchanged surface)
  // ------------------------------------------------------------

  function cleanHeaders(headers) {
    var cleaned = {};
    for (var k in headers) {
      if (k === 'host') continue;
      var v = headers[k];
      if (v === undefined || v === null) continue;
      cleaned[k] = v;
    }
    cleaned['host'] = '127.0.0.1:' + targetPort;
    return cleaned;
  }

  var httpServer = http.createServer(function (req, res) {
    var bodyChunks = [];
    req.on('data', function (chunk) { bodyChunks.push(chunk); });
    req.on('end', function () {
      var reqBody = Buffer.concat(bodyChunks).toString();
      var options = {
        hostname: '127.0.0.1',
        port: targetPort,
        path: req.url,
        method: req.method,
        headers: cleanHeaders(req.headers)
      };

      var proxyReq = http.request(options, function (proxyRes) {
        var resChunks = [];
        proxyRes.on('data', function (chunk) { resChunks.push(chunk); });
        proxyRes.on('end', function () {
          var resBody = Buffer.concat(resChunks).toString();
          var proxied = resBody
            .replace(new RegExp('ws://127\\.0\\.0\\.1:' + targetPort, 'g'), 'ws://127.0.0.1:' + listenPort)
            .replace(new RegExp('"127\\.0\\.0\\.1:' + targetPort + '"', 'g'), '"127.0.0.1:' + listenPort + '"')
            .replace(new RegExp('\\?ws=127\\.0\\.0\\.1:' + targetPort, 'g'), '?ws=127.0.0.1:' + listenPort);
          res.writeHead(proxyRes.statusCode, proxyRes.headers);
          res.end(proxied);

          if (onHttpEvent) {
            onHttpEvent({
              session_id: sessionId,
              ts: Date.now(),
              method: req.method,
              url: req.url,
              status_code: proxyRes.statusCode
            });
          }
        });
      });

      proxyReq.on('error', function () { res.writeHead(502); res.end('{}'); });
      proxyReq.setTimeout(30000, function () { proxyReq.destroy(); res.writeHead(504); res.end('{}'); });
      if (reqBody) proxyReq.write(reqBody);
      proxyReq.end();
    });
  });

  var wss = new WebSocketServer({ server: httpServer });

  wss.on('connection', function (clientWs, req) {
    var relayId = 'relay-' + crypto.randomUUID().slice(0, 4);
    var targetPath = req.url;
    var chromeWsUrl = 'ws://127.0.0.1:' + targetPort + targetPath;

    if (onWsConnect) onWsConnect(relayId);

    var chromeWs = new WebSocket(chromeWsUrl);

    chromeWs.on('open', function () {
      clientWs.on('message', function (data) {
        var txt = data.toString();
        var entry = parseMessage(txt);
        entry.direction = 'client→browser';
        emit(entry, relayId);
        if (chromeWs.readyState === WebSocket.OPEN) chromeWs.send(txt);
      });

      chromeWs.on('message', function (data) {
        var txt = data.toString();
        var entry = parseMessage(txt);
        entry.direction = 'browser→client';
        emit(entry, relayId);
        if (clientWs.readyState === WebSocket.OPEN) clientWs.send(txt);
      });
    });

    chromeWs.on('error', function () {});
    chromeWs.on('close', function () {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });

    clientWs.on('close', function () {
      if (onWsClose) onWsClose(relayId);
      if (chromeWs.readyState === WebSocket.OPEN) chromeWs.close();
    });
    clientWs.on('error', function () {});
  });

  var listenHost = process.env.CDP_PROXY_HOST || '127.0.0.1';
  httpServer.listen(listenPort, listenHost, function () {
    console.log('\x1b[1m\x1b[92mCDP PROXY\x1b[0m  ' + listenHost + ':' + listenPort + ' → :' + targetPort);
    startCapture();
  });

  return { httpServer: httpServer, sessionId: sessionId };
}

module.exports = { createProxy: createProxy };
