# cdp-sniffer

See exactly what a website sends and receives. **cdp-sniffer** captures every Chrome DevTools Protocol message — Network, Console, DOM, Runtime — plus UI clicks/inputs/mutations into a local SQLite database, with a CLI, a one-command launcher, and an MCP server so AI harnesses can query traffic directly.

Built for **reverse-engineering web API flows**: log in through the real browser, then ask what requests the page made, what the POST body was, where the JWT came from.

```
You browse normally in Chrome
        │
        ▼
┌──────────────┐   CDP over WebSocket    ┌───────────────┐
│    Chrome    │ ───────────────────────▶ │  cdp-sniffer  │
│ :remote-debug │   (observer auto-links   │   :proxy      │
│    :9222     │    every page target)     │    :9223      │
└──────────────┘                           └───────┬───────┘
                                                   │ writes
                                                   ▼
                                            ┌────────────┐
                                            │   SQLite   │◀── sniffer CLI
                                            │  (WAL)     │◀── MCP tools (17)
                                            └────────────┘
```

No REST API. No cloud. Everything stays on your machine.

## Features

- **Zero-config capture** — one command launches Chrome (remote-debugging) + daemon; browser-level auto-attach (flatten sessions) hooks pages, cross-site iframes (OOPIF) and workers automatically, no proxy settings, no certs
- **Consolidated HTTP view** — raw `Network.*` events are aggregated into one row per request (method, URL, headers, bodies, timing, redirect chain)
- **Real request headers** — `Cookie`/`Authorization` merged from `requestWillBeSentExtraInfo` (Chrome omits them from the main event)
- **Bodies that usually get lost** — multipart/streamed POST bodies fetched with `Network.getRequestPostData`; bodies over the size cap are stored truncated **and flagged**
- **Failures are visible** — aborted/blocked/CORS/DNS requests still get an `http_events` row with `error_text` (e.g. `net::ERR_ABORTED`)
- **WebSocket & SSE tables** — full-duplex WS frames and EventSource messages stored separately; binary frames kept byte-exact as base64
- **UI events** — clicks, inputs and DOM mutations captured from the page and parsed into structured data
- **Marks** — named timestamps (`before-login`) to isolate exactly the requests one action caused
- **Bounded DB** — retention is per session and the session count is capped (`CDP_SNIFFER_MAX_SESSIONS`), so one long run can no longer wipe the raw history of older sessions
- **17 MCP tools** — `sniffer_query_http`, `sniffer_get_http`, `sniffer_query_ui`, `sniffer_query_websocket`, `sniffer_query_sse`, `sniffer_search_events`, `sniffer_start_stack`, … for opencode / Claude / any MCP harness
- **HTTP/2-friendly** — Chrome launches with `--disable-http3/--disable-quic` so everything goes through observable CDP

## What's new in 1.4.0

Everything below was found by a capture audit (local ground-truth harness) and fixed:

- Cookies/auth headers now land in `http_events.request_headers` (merged from `requestWillBeSentExtraInfo`).
- Multipart and streamed POST bodies are fetched with `Network.getRequestPostData` instead of being dropped.
- `Network.loadingFailed` finalizes the consolidated row: aborted/CORS/DNS requests get `error_text` + `canceled`.
- Capture moved to **browser-level `Target.setAutoAttach` (flatten)**: OOPIF iframes, dedicated/shared/service workers are captured in their own CDP session; new tabs are attached on `targetCreated` (no more 300 ms attach delay).
- Binary WebSocket frames are stored base64 with `ws_frames.encoding = "base64"` (no UTF-8 corruption).
- `request_id` is now indexed on `loadingFinished`, `loadingFailed`, `dataReceived` and `requestWillBeSentExtraInfo`, so `sniffer_get_http` shows the whole lifecycle.
- `http_events`/`cdp_events`/`ws_frames`/`sse_events` carry `cdp_session_id` + `target_id` (target correlation).
- Retention is **per session** and bounded by `CDP_SNIFFER_MAX_SESSIONS`; `sniffer clear` now also removes sessions and VACUUMs.
- Body truncation is explicit: `request_body_truncated` / `response_body_truncated`.

Schema changes are additive (`ALTER TABLE` on open), so an existing DB upgrades in place.

## Requirements

- **Linux** (KWin window placement is optional; core works anywhere Chrome runs)
- **Node.js ≥ 18**
- **Google Chrome** (`google-chrome` on PATH)

## Install

```bash
git clone https://github.com/Data338/cdp-sniffer.git
cd cdp-sniffer
npm install
npm link   # provides sniffer, sniffer-start, sniffer-mcp on PATH
```

## Quick start

```bash
sniffer-start                          # 1. launch Chrome + daemon
# ... browse the site, do your flow ...
sniffer query-http --method POST --url login   # 2. consolidated HTTP (1 row/request)
sniffer get-http <request_id>                  # 3. full request + redirect chain
sniffer ui --ui-type click                     # 4. clicks/inputs as structured data
sniffer stats                                  # 5. session overview
```

Pick a logged-in Chrome profile (so the MCP browser extension travels with it):

```bash
sniffer-start --profile=you@gmail.com   # resolve via Local State
sniffer-start --profile=ask             # force the profile picker
sniffer-start --reset                   # wipe profile (removes extensions + login)
```

### The mark-correlated workflow

```bash
sniffer mark before-login
# ... log in in the browser ...
sniffer query-http --after-mark before-login --last 20
```

Only the requests that login caused. Deterministic — no timestamp guessing.

## CLI reference

| Command | What |
|---|---|
| `sniffer query [--domain X] [--method GET] [--url pat] [--status N] [--after-mark L] [--last N]` | Raw CDP events |
| `sniffer query-http [--method GET] [--url pat] [--status N] [--after-mark L] [--last N]` | Consolidated HTTP, 1 row/request |
| `sniffer get-http <request_id>` | Full request + redirects + linked CDP events |
| `sniffer search <term> [--fields params,response_body] [--regex]` | Free-text / regex search |
| `sniffer ui [--ui-type click\|input] [--after-mark L]` | Clicks, inputs, DOM mutations |
| `sniffer query-ws [--url pat] [--direction sent\|received]` | WebSocket frames |
| `sniffer query-sse [--url pat] [--event-name n]` | SSE / EventSource messages |
| `sniffer mark <label> [--tags a,b]` / `sniffer marks` | Timestamp markers |
| `sniffer watch [--domain X] [--url pat] [--timeout ms]` | Wait for matching events |
| `sniffer stats` / `sniffer sessions` / `sniffer status` | Overview |
| `sniffer clear` | **Permanently** delete captured events |

URL filters also accept full regex with `--url-re`, or `re:` prefix in MCP.

## MCP server (AI harnesses)

```bash
sniffer-mcp   # stdio transport
```

Generic MCP config:

```json
{
  "mcpServers": {
    "cdp-sniffer": {
      "command": "sniffer-mcp"
    }
  }
}
```

Typical agent flow: `sniffer_get_status` → `sniffer_add_mark` → user browses → `sniffer_query_http({ after_mark })` → `sniffer_get_http({ request_id })`. Read tools query the live DB (WAL) while the daemon captures; `sniffer_start_stack` boots the whole stack, `sniffer_control_daemon` manages only the daemon.

## Configuration

| Env var | Default | What |
|---|---|---|
| `CDP_CHROME_PORT` | `9222` | Chrome remote-debugging port |
| `CDP_PROXY_PORT` | `9223` | Sniffer relay/proxy port |
| `CDP_SNIFFER_DB_DIR` | `~/Documents/logs` | SQLite directory (`cdp-sniffer.db`) |
| `CDP_SNIFFER_MAX_EVENTS` | `100000` | CDP event retention (oldest pruned) |
| `CDP_SNIFFER_MAX_HTTP` | `20000` | HTTP row retention |
| `CDP_SNIFFER_MAX_WS` / `CDP_SNIFFER_MAX_SSE` | `50000` | WS/SSE retention (per session) |
| `CDP_SNIFFER_MAX_BODY` | `200000` | Max chars stored per body; longer bodies are truncated **and flagged** |
| `CDP_SNIFFER_MAX_SESSIONS` | `200` | Oldest sessions pruned on daemon start (hard DB bound) |
| `SNIFFER_PROFILE` | — | Default Chrome profile (email or `ask`) |

Retention counters apply **per session**: a runaway session no longer deletes the raw events of other sessions.

## Project layout

```
index.js            # daemon + CLI entry
sniffer-start       # launcher: Chrome + daemon (+ KWin placement)
src/
  proxy.js          # CDP relay + capture (browser auto-attach, flatten sessions)
  db.js             # SQLite schema, retention, queries
  mcp.mjs           # MCP server (17 tools, stdio)
  observer-script.js# in-page UI observer (clicks/inputs/mutations)
scripts/
  smoke-test.mjs    # WS/SSE smoke test (needs live Chrome+daemon)
  live-capture-test.mjs # full capture regression: cookies, multipart, aborted, OOPIF, binary WS
  db-retention-test.mjs # DB retention/migration test (no Chrome)
  resolve-profile.cjs # email → Chrome profile dir via Local State
  kwin-place-sniffer.js # KWin: pin sniffer window to terminal desktop
ProjectMemory/      # architecture, CLI/env/DB reference, dev notes
```

Deep docs live in [`ProjectMemory/`](ProjectMemory/) and [`AGENTS.md`](AGENTS.md).

## Tests

```bash
npm run test:db                 # retention/migration, no Chrome needed
# with Chrome + daemon already running (e.g. sniffer-start):
npm run test:live               # 15 capture assertions against the latest session
```

`test:live` opens a tab, drives a local test page (JSON/urlencoded/multipart POST, 302 chain,
204 abort, OOPIF iframe, text+binary WS, SSE, click, 200 KB body) and asserts each one landed in
the DB. Point `CDP_SNIFFER_DB_DIR` at the daemon's dir if it is not the default.

## Privacy

Capture is powerful: the DB records request/response bodies — cookies, tokens, form inputs — for every page open in the debugging-profile Chrome. The DB and the Chrome profile live **outside this repo** (see env vars) and are never committed (see `.gitignore`). `sniffer clear` wipes captured events; deleting `cdp-sniffer.db` resets everything.

## License

MIT — see [LICENSE](LICENSE).
