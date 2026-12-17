// Built-in dashboard served at GET /ui. Kept as one self-contained document so
// the proxy has no build step for UI assets and the bundled dist/llm-proxy.js
// stays standalone. Refresh stores only in sessionStorage; no secrets are
// embedded in the page.

export const DASHBOARD_HTML = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>opencode-llm-proxy</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%236ea8fe'/%3E%3Cpath d='M16 24h28l-6-6m10 22H20l6 6' stroke='%230b1220' stroke-width='5' fill='none' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E">
<style>
:root {
  color-scheme: dark light;
  --bg: #0e1117;
  --panel: #161b24;
  --panel-2: #1c2330;
  --border: #2a3342;
  --text: #e8edf5;
  --muted: #93a0b4;
  --accent: #6ea8fe;
  --accent-2: #3984ff;
  --ok: #4ade80;
  --warn: #fbbf24;
  --err: #f87171;
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
}
@media (prefers-color-scheme: light) {
  :root {
    --bg: #f4f6fa;
    --panel: #ffffff;
    --panel-2: #f8fafc;
    --border: #dbe2ec;
    --text: #172033;
    --muted: #5d6b80;
    --accent: #1d5fd6;
    --accent-2: #0f4bb8;
    --ok: #15803d;
    --warn: #b45309;
    --err: #b91c1c;
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  background: var(--bg);
  color: var(--text);
  font: 14px/1.5 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  min-height: 100vh;
}
button, input, textarea, select { font: inherit; color: inherit; }
.mono { font-family: var(--mono); }
.muted { color: var(--muted); }
.hidden { display: none !important; }
code, pre { font-family: var(--mono); }

.topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 22px;
  border-bottom: 1px solid var(--border);
  background: var(--panel);
  position: sticky;
  top: 0;
  z-index: 10;
}
.brand { display: flex; align-items: center; gap: 12px; min-width: 0; }
.logo {
  width: 36px; height: 36px; border-radius: 10px;
  display: grid; place-items: center;
  background: linear-gradient(135deg, var(--accent), var(--accent-2));
  color: #08101f; font-weight: 800; font-family: var(--mono); font-size: 12px;
  flex: none;
}
.brand h1 { font-size: 16px; margin: 0; line-height: 1.2; }
.brand .sub { font-size: 12px; color: var(--muted); }
.top-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; justify-content: flex-end; }

.authbar {
  display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  padding: 12px 22px; border-bottom: 1px solid var(--border);
  background: color-mix(in srgb, var(--warn) 12%, var(--panel));
}
.auth-controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.error { color: var(--err); font-size: 12px; }

.tabs {
  display: flex; gap: 4px; padding: 0 22px; border-bottom: 1px solid var(--border);
  background: var(--panel); overflow-x: auto;
}
.tab {
  background: transparent; border: 0; border-bottom: 2px solid transparent;
  padding: 11px 12px; color: var(--muted); cursor: pointer; white-space: nowrap;
}
.tab:hover { color: var(--text); }
.tab.active { color: var(--text); border-bottom-color: var(--accent); font-weight: 600; }

main { max-width: 1240px; margin: 0 auto; padding: 22px; }
.panel { display: none; }
.panel.active { display: block; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(290px, 1fr)); gap: 16px; }
.split { display: grid; grid-template-columns: minmax(260px, 340px) 1fr; gap: 16px; align-items: start; }
@media (max-width: 860px) { .split { grid-template-columns: 1fr; } }

.card {
  background: var(--panel); border: 1px solid var(--border); border-radius: 12px;
  padding: 16px; min-width: 0;
}
.card h2 { font-size: 14px; margin: 0 0 10px; }
.card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 10px; }
.card-head h2 { margin-bottom: 4px; }
.card p.muted { margin: 0 0 10px; font-size: 12px; }

.kv { display: grid; grid-template-columns: minmax(110px, 40%) 1fr; gap: 6px 12px; font-size: 13px; }
.kv dt { color: var(--muted); }
.kv dd { margin: 0; word-break: break-word; }

.badge {
  display: inline-flex; align-items: center; gap: 5px;
  border: 1px solid var(--border); background: var(--panel-2);
  border-radius: 999px; padding: 2px 8px; font-size: 11px; line-height: 1.5;
  white-space: nowrap;
}
.badge.muted { color: var(--muted); }
.badge.ok { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 45%, var(--border)); }
.badge.warn { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 45%, var(--border)); }
.badge.err { color: var(--err); border-color: color-mix(in srgb, var(--err) 45%, var(--border)); }
.badge.info { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 45%, var(--border)); }

.btn {
  background: var(--panel-2); border: 1px solid var(--border); border-radius: 8px;
  padding: 7px 11px; cursor: pointer;
}
.btn:hover { border-color: var(--accent); }
.btn.primary { background: var(--accent); border-color: var(--accent); color: #08101f; font-weight: 600; }
.btn.small { padding: 3px 8px; font-size: 12px; }
input[type="text"], input[type="password"], input[type="number"], textarea, select {
  width: 100%; background: var(--bg); border: 1px solid var(--border); border-radius: 8px;
  padding: 8px 10px; outline: none;
}
input:focus, textarea:focus, select:focus { border-color: var(--accent); box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 25%, transparent); }
textarea { resize: vertical; }

.form { display: grid; gap: 12px; }
.form label { display: grid; gap: 5px; font-size: 12px; color: var(--muted); }
.form label.inline { display: flex; align-items: center; gap: 8px; color: var(--text); }
.form label.inline input { width: auto; }
.row { display: flex; gap: 12px; align-items: end; flex-wrap: wrap; }
.row > label { flex: 1 1 140px; }
.row > .btn { flex: none; }
.row > label.inline { flex: none; padding-bottom: 8px; }

.output {
  margin: 14px 0 0; padding: 12px; background: var(--bg); border: 1px solid var(--border);
  border-radius: 8px; white-space: pre-wrap; word-break: break-word; min-height: 54px;
  max-height: 520px; overflow: auto; font-size: 13px;
}
.output.small { max-height: 220px; font-size: 12px; }
details { margin-top: 10px; }
summary { cursor: pointer; color: var(--muted); }

.table-wrap { overflow-x: auto; border: 1px solid var(--border); border-radius: 8px; }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
tr:last-child td { border-bottom: 0; }
th { color: var(--muted); font-weight: 500; font-size: 12px; background: var(--panel-2); white-space: nowrap; }
td.mono { font-family: var(--mono); font-size: 12px; word-break: break-all; }
td.nowrap { white-space: nowrap; }

.aliases { display: grid; gap: 10px; }
.alias { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.alias-name { font-family: var(--mono); font-size: 12px; font-weight: 600; }

.snippets { display: grid; gap: 14px; }
.snippet { border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
.snippet-head {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 8px 10px; background: var(--panel-2); border-bottom: 1px solid var(--border);
}
.snippet-head strong { font-size: 13px; }
.snippet pre { margin: 0; padding: 12px; overflow-x: auto; background: var(--bg); font-size: 12px; }

.cfg-card label { display: grid; gap: 5px; font-size: 12px; color: var(--muted); }
.cfg-card label.inline { display: flex; align-items: center; gap: 8px; color: var(--text); }
.cfg-card label.inline input { width: auto; }
.cfg-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; }
.cfg-card textarea { width: 100%; min-height: 110px; font-family: var(--mono); font-size: 12px; }

.checks { display: grid; gap: 10px; }
.check { display: flex; align-items: flex-start; gap: 10px; padding: 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--panel-2); }
.check-body { min-width: 0; }
.check-title { font-weight: 600; font-size: 13px; }
.check-msg { color: var(--muted); font-size: 12px; word-break: break-word; }
.check-hint { color: var(--muted); font-size: 12px; margin-top: 4px; }

.stack { display: grid; gap: 16px; }
a { color: var(--accent); }
</style>
</head>
<body>
<header class="topbar">
  <div class="brand">
    <div class="logo">OLP</div>
    <div>
      <h1>opencode-llm-proxy</h1>
      <div id="version" class="sub">dashboard</div>
    </div>
  </div>
  <div class="top-actions">
    <span id="conn" class="badge muted">loading</span>
    <button id="refresh" class="btn">Refresh all</button>
  </div>
</header>

<div id="authbar" class="authbar hidden">
  <div><strong>Bearer token required.</strong> <span class="muted">Stored in this browser tab only.</span></div>
  <div class="auth-controls">
    <input id="token" type="password" placeholder="Paste OPENCODE_LLM_PROXY_TOKEN" autocomplete="off" style="width: 260px; max-width: 100%;">
    <button id="unlock" class="btn primary">Unlock</button>
    <span id="autherr" class="error"></span>
  </div>
</div>

<nav class="tabs" aria-label="Sections">
  <button class="tab active" data-tab="overview">Overview</button>
  <button class="tab" data-tab="playground">Playground</button>
  <button class="tab" data-tab="models">Models &amp; aliases</button>
  <button class="tab" data-tab="requests">Requests</button>
  <button class="tab" data-tab="clients">Clients</button>
  <button class="tab" data-tab="settings">Settings</button>
  <button class="tab" data-tab="doctor">Doctor</button>
</nav>

<main>
  <section id="panel-overview" class="panel active">
    <div id="overview-cards" class="cards"></div>
  </section>

  <section id="panel-playground" class="panel">
    <div class="card">
      <h2>Playground</h2>
      <p class="muted">Send an OpenAI Chat Completions request through the proxy, with streaming enabled by default.</p>
      <form id="play-form" class="form">
        <div class="row">
          <label>Model or alias
            <input id="play-model" list="model-list" placeholder="provider/model or alias" required>
          </label>
          <label class="inline"><input id="play-stream" type="checkbox" checked> stream</label>
        </div>
        <datalist id="model-list"></datalist>
        <label>System prompt (optional)
          <textarea id="play-system" rows="2" placeholder="Optional system prompt"></textarea>
        </label>
        <label>User message
          <textarea id="play-message" rows="4" required>Hello!</textarea>
        </label>
        <div class="row">
          <label>Temperature (optional)
            <input id="play-temp" type="number" step="0.1" min="0" max="2" placeholder="0.7">
          </label>
          <label>Max tokens (optional)
            <input id="play-maxtok" type="number" min="1" placeholder="1024">
          </label>
        </div>
        <div class="row">
          <button class="btn primary" type="submit">Send</button>
          <button class="btn" type="button" id="play-clear">Clear output</button>
          <span id="play-status" class="muted"></span>
        </div>
      </form>
      <pre id="play-output" class="output"></pre>
      <details id="play-details" class="hidden">
        <summary>Tool calls / usage / finish</summary>
        <pre id="play-meta" class="output small"></pre>
      </details>
    </div>
  </section>

  <section id="panel-models" class="panel">
    <div class="split">
      <div class="card">
        <h2>Model aliases</h2>
        <p class="muted">Configured with OPENCODE_LLM_PROXY_MODEL_ALIASES. Aliases can point to one model or an ordered fallback list.</p>
        <div id="aliases" class="aliases"></div>
      </div>
      <div class="card">
        <div class="card-head">
          <h2>Configured models <span id="model-count" class="badge muted"></span></h2>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>Model ID</th><th>Name</th><th>Inputs</th><th>Context</th><th>Status</th></tr>
            </thead>
            <tbody id="models-body"></tbody>
          </table>
        </div>
      </div>
    </div>
  </section>

  <section id="panel-requests" class="panel">
    <div class="stack">
      <div class="card">
        <div class="card-head">
          <div>
            <h2>Recent requests</h2>
            <p class="muted">In-memory capture of the latest proxied traffic (dashboard and API requests excluded). Click Inspect for request/response details, tool calls, and replay.</p>
          </div>
          <button id="requests-refresh" class="btn">Refresh</button>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>Time</th><th>Method</th><th>Path</th><th>Status</th><th>Duration</th><th>Model</th><th>Tags</th><th></th></tr>
            </thead>
            <tbody id="requests-body"></tbody>
          </table>
        </div>
      </div>
      <div id="request-detail" class="card hidden">
        <div class="card-head">
          <div>
            <h2 id="rd-title">Request details</h2>
            <p id="rd-sub" class="muted"></p>
          </div>
          <button id="rd-close" class="btn small">Close</button>
        </div>
        <div id="rd-body" class="stack"></div>
      </div>
    </div>
  </section>

  <section id="panel-clients" class="panel">
    <div class="card">
      <div class="card-head">
        <div>
          <h2>Client snippets</h2>
          <p class="muted">Generated for <span id="clients-origin" class="mono"></span>. Replace the token placeholder when auth is enabled.</p>
        </div>
      </div>
      <div id="clients" class="snippets"></div>
    </div>
  </section>

  <section id="panel-settings" class="panel">
    <div class="stack">
      <div class="card">
        <div class="card-head">
          <div>
            <h2>Configuration</h2>
            <p class="muted">Saved to <span id="cfg-path" class="mono"></span>. Environment variables override file values. Server host/port changes apply after restart; everything else hot-reloads.</p>
          </div>
          <button id="cfg-save" class="btn primary">Save config</button>
        </div>
        <div id="cfg-env-note" class="muted"></div>
        <div id="cfg-status" class="muted"></div>
        <div id="cfg-error" class="error" style="margin-top:6px"></div>
      </div>
      <div id="cfg-form" class="cards"></div>
    </div>
  </section>

  <section id="panel-doctor" class="panel">
    <div class="card">
      <div class="card-head">
        <div>
          <h2>Diagnostics</h2>
          <p class="muted">Quick checks of the running proxy configuration.</p>
        </div>
        <button id="doctor-refresh" class="btn">Run checks</button>
      </div>
      <div id="doctor" class="checks"></div>
    </div>
  </section>
</main>

<script>
(function () {
  'use strict'

  var state = {
    token: '',
    tab: 'overview',
    overview: null,
    models: [],
    clients: [],
    configData: null,
    detailId: null
  }

  try { state.token = sessionStorage.getItem('olpToken') || '' } catch (e) {}

  function byId(id) { return document.getElementById(id) }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    })
  }

  function authHeaders(extra) {
    var headers = Object.assign({}, extra || {})
    if (state.token) headers.Authorization = 'Bearer ' + state.token
    return headers
  }

  function setConn(kind, text) {
    var el = byId('conn')
    el.className = 'badge ' + (kind || 'muted')
    el.textContent = text
  }

  function showAuth(flag) {
    byId('authbar').classList.toggle('hidden', !flag)
    if (flag) byId('token').focus()
  }

  function formatDuration(ms) {
    if (typeof ms !== 'number' || !isFinite(ms)) return '-'
    var s = Math.floor(ms / 1000)
    var d = Math.floor(s / 86400)
    var h = Math.floor((s % 86400) / 3600)
    var m = Math.floor((s % 3600) / 60)
    var sec = s % 60
    if (d > 0) return d + 'd ' + h + 'h'
    if (h > 0) return h + 'h ' + m + 'm'
    if (m > 0) return m + 'm ' + sec + 's'
    return sec + 's'
  }

  function formatBytes(bytes) {
    if (typeof bytes !== 'number') return '-'
    if (bytes >= 1048576) return (bytes / 1048576).toFixed(bytes % 1048576 === 0 ? 0 : 1) + ' MiB'
    if (bytes >= 1024) return (bytes / 1024).toFixed(bytes % 1024 === 0 ? 0 : 1) + ' KiB'
    return bytes + ' B'
  }

  function formatNumber(value) {
    if (typeof value !== 'number' || !isFinite(value)) return '-'
    return String(value)
  }

  function badge(kind, text) {
    return '<span class="badge ' + kind + '">' + esc(text) + '</span>'
  }

  function kv(rows) {
    return '<dl class="kv">' + rows.map(function (row) {
      return '<dt>' + esc(row[0]) + '</dt><dd>' + row[1] + '</dd>'
    }).join('') + '</dl>'
  }

  function card(title, body) {
    return '<div class="card"><h2>' + esc(title) + '</h2>' + body + '</div>'
  }

  async function api(path, options) {
    options = options || {}
    var response = await fetch(path, {
      method: options.method || 'GET',
      headers: authHeaders(options.headers),
      body: options.body
    })
    if (response.status === 401) {
      showAuth(true)
      setConn('err', 'auth required')
      throw new Error('Unauthorized - enter the proxy bearer token to continue.')
    }
    showAuth(false)
    var data = null
    var text = await response.text()
    try { data = text ? JSON.parse(text) : null } catch (e) {}
    if (!response.ok) {
      var message = data && data.error && data.error.message ? data.error.message : ('HTTP ' + response.status)
      throw new Error(message)
    }
    return data
  }

  function renderOverview(d) {
    var entries = []
    var server = d.server || {}
    var auth = d.auth || {}
    var limits = d.limits || {}
    var metrics = d.metrics || {}
    var remote = d.remoteMedia || {}
    var pt = d.passthrough || {}
    var cfgFile = d.configFile || {}

    entries.push(card('Server', kv([
      ['Endpoint', '<span class="mono">http://' + esc(server.host || '?') + ':' + esc(server.port || '?') + '</span>'],
      ['Version', esc(d.version || 'unknown')],
      ['Backend', d.v2 ? 'OpenCode V2' : 'OpenCode V1'],
      ['Runtime', esc(d.runtime || '-')],
      ['Uptime', esc(formatDuration(d.uptimeMs))],
      ['Bind', d.loopback ? badge('ok', 'loopback only') : badge('warn', 'network exposed')],
      ['Auth', auth.required ? badge('ok', String(auth.tokenCount) + ' token(s) configured') : badge('info', 'no token (loopback)')],
      ['Config file', cfgFile.error ? badge('warn', 'invalid (last good active)') : (cfgFile.exists ? '<span class="mono">' + esc(cfgFile.path) + '</span>' : '<span class="muted">defaults (not created yet)</span>')]
    ])))

    var ptBody
    if (pt.error) {
      ptBody = '<p style="margin:0 0 10px">' + badge('warn', 'disabled') + '</p>' +
        '<div class="check-msg">' + esc(pt.error) + '</div>' +
        '<div class="check-hint mono">' + esc(pt.path || '') + '</div>'
    } else if (!pt.enabled) {
      ptBody = '<p style="margin:0 0 10px">' + badge('muted', 'not configured') + '</p>' +
        '<div class="check-msg">Optional direct-upstream passthrough. Config path: <span class="mono">' + esc(pt.path || '') + '</span></div>'
    } else {
      ptBody = '<p style="margin:0 0 10px">' + badge('ok', 'enabled') + '</p>' + kv([
        ['Base URL', '<span class="mono">' + esc(pt.baseUrl || '-') + '</span>'],
        ['Prefix', pt.prefix ? '<span class="mono">' + esc(pt.prefix) + '</span>' : '<span class="muted">none</span>'],
        ['Unprefixed discovery', pt.unprefixed ? 'yes' : 'no'],
        ['Auth header', '<span class="mono">' + esc(pt.authHeader || '-') + '</span>'],
        ['API key', pt.apiKeyConfigured ? 'configured' : 'not set'],
        ['Config source', esc(pt.source || 'file') + ' · <span class="mono">' + esc(pt.path || '-') + '</span>']
      ])
    }
    entries.push(card('Direct upstream passthrough', ptBody))

    entries.push(card('Limits &amp; toggles', kv([
      ['Models', '<span id="ov-models-count">' + String(state.models.length) + '</span>'],
      ['Aliases', String(Object.keys(d.aliases || {}).length)],
      ['Metrics', metrics.enabled ? badge('ok', 'enabled') + ' <a href="/metrics" target="_blank" rel="noreferrer">/metrics</a>' : badge('muted', 'disabled')],
      ['Remote media', remote.enabled ? badge('warn', 'enabled') : badge('muted', 'disabled')],
      ['Keep sessions', limits.keepSessions ? badge('warn', 'enabled') : badge('muted', 'disabled')],
      ['Request timeout', esc(String(limits.requestTimeoutMs || '-')) + ' ms'],
      ['Max request body', esc(formatBytes(limits.maxRequestBytes))],
      ['Concurrency', esc(String(limits.maxConcurrentRequests || '-')) + ' active / ' + esc(String(limits.maxQueuedRequests || '-')) + ' queued']
    ])))

    var aliases = d.aliases || {}
    var aliasNames = Object.keys(aliases)
    var aliasBody = aliasNames.length === 0
      ? '<div class="muted">No model aliases configured.</div>'
      : '<div class="aliases">' + aliasNames.map(function (name) {
          var value = aliases[name]
          var targets = Array.isArray(value) ? value : [value]
          return '<div class="alias"><span class="alias-name">' + esc(name) + '</span><span class="muted">&rarr;</span>' +
            targets.map(function (target) { return badge('info', target) }).join('') + '</div>'
        }).join('') + '</div>'
    entries.push(card('Model aliases', aliasBody))

    byId('overview-cards').innerHTML = entries.join('')
  }

  async function loadOverview() {
    var d = await api('/api/overview')
    state.overview = d
    byId('version').textContent = 'v' + (d.version || 'unknown') + ' · ' + (d.server && d.server.host ? d.server.host : 'local') + ':' + (d.server && d.server.port ? d.server.port : '4010')
    renderOverview(d)
  }

  function inputList(capabilities) {
    var input = capabilities && capabilities.input
    if (Array.isArray(input)) return input.join(', ')
    if (input && typeof input === 'object') {
      var keys = Object.keys(input).filter(function (key) { return input[key] })
      return keys.length ? keys.join(', ') : '-'
    }
    return '-'
  }

  function renderModels(d) {
    var models = d.models || []
    state.models = models
    var aliases = d.aliases || {}
    var aliasNames = Object.keys(aliases)

    var aliasEl = byId('aliases')
    if (aliasNames.length === 0) {
      aliasEl.innerHTML = '<div class="muted">No model aliases configured.</div>'
    } else {
      aliasEl.innerHTML = aliasNames.map(function (name) {
        var value = aliases[name]
        var targets = Array.isArray(value) ? value : [value]
        return '<div class="alias"><span class="alias-name">' + esc(name) + '</span><span class="muted">&rarr;</span>' +
          targets.map(function (target) { return badge('info', target) }).join('') + '</div>'
      }).join('')
    }

    byId('model-count').textContent = String(models.length)
    var body = byId('models-body')
    if (models.length === 0) {
      body.innerHTML = '<tr><td colspan="5" class="muted">No models returned by OpenCode.</td></tr>'
    } else {
      body.innerHTML = models.map(function (model) {
        var limit = model.limit || {}
        var status = model.status || 'active'
        var statusClass = status === 'active' ? 'ok' : (status === 'deprecated' ? 'err' : 'warn')
        var tools = model.capabilities && model.capabilities.tools === false ? ' ' + badge('warn', 'no tools') : ''
        return '<tr>' +
          '<td class="mono">' + esc(model.id) + '</td>' +
          '<td>' + esc(model.name || model.modelID || '') + '</td>' +
          '<td>' + esc(inputList(model.capabilities)) + tools + '</td>' +
          '<td class="nowrap">' + esc(formatNumber(limit.context)) + (limit.output ? ' <span class="muted">/ ' + esc(formatNumber(limit.output)) + ' out</span>' : '') + '</td>' +
          '<td>' + badge(statusClass, status) + '</td>' +
          '</tr>'
      }).join('')
    }

    var datalist = byId('model-list')
    var names = models.map(function (m) { return m.id }).concat(aliasNames)
    datalist.innerHTML = names.map(function (name) {
      return '<option value="' + esc(name) + '"></option>'
    }).join('')

    var modelInput = byId('play-model')
    if (!modelInput.value && names.length > 0) modelInput.value = names[0]

    if (state.overview) renderOverview(state.overview)
  }

  async function loadModels() {
    var d = await api('/api/models')
    renderModels(d)
  }

  function renderRequests(d) {
    var requests = d.requests || []
    var body = byId('requests-body')
    if (requests.length === 0) {
      body.innerHTML = '<tr><td colspan="8" class="muted">No requests recorded yet. Send one through the proxy or the Playground.</td></tr>'
      return
    }
    body.innerHTML = requests.map(function (req) {
      var status = Number(req.status)
      var statusClass = req.status == null ? 'muted' : (status >= 500 ? 'err' : (status >= 400 ? 'warn' : 'ok'))
      var duration = req.durationMs == null ? '<span class="muted">streaming...</span>' : esc(String(req.durationMs)) + ' ms'
      var tags = []
      if (req.passthrough) tags.push(badge('info', 'passthrough'))
      if (req.streaming) tags.push(badge('muted', 'streaming'))
      if (req.replayedFrom) tags.push(badge('info', 'replay #' + req.replayedFrom))
      if (req.messageCount != null) tags.push(badge('muted', String(req.messageCount) + ' msg'))
      if (Array.isArray(req.toolNames) && req.toolNames.length > 0) tags.push(badge('muted', String(req.toolNames.length) + ' tool(s)'))
      if (Array.isArray(req.toolCalls) && req.toolCalls.length > 0) tags.push(badge('info', String(req.toolCalls.length) + ' call(s)'))
      if (req.requestId) tags.push('<span class="mono muted" title="' + esc(req.requestId) + '">' + esc(String(req.requestId).slice(0, 8)) + '</span>')
      var modelCell = req.model
        ? '<span class="mono">' + esc(req.model) + '</span>' + (req.format ? '<div class="muted" style="font-size:11px">' + esc(req.format) + '</div>' : '')
        : (req.format ? '<span class="muted">' + esc(req.format) + '</span>' : '<span class="muted">-</span>')
      return '<tr>' +
        '<td class="nowrap">' + esc(new Date(req.time).toLocaleTimeString()) + '</td>' +
        '<td class="nowrap">' + esc(req.method) + '</td>' +
        '<td class="mono">' + esc(req.path) + '</td>' +
        '<td>' + (req.status == null ? badge('muted', 'pending') : badge(statusClass, String(req.status))) + '</td>' +
        '<td class="nowrap">' + duration + '</td>' +
        '<td>' + modelCell + '</td>' +
        '<td>' + tags.join(' ') + '</td>' +
        '<td><button class="btn small detail-btn" data-id="' + esc(String(req.id)) + '">Inspect</button></td>' +
        '</tr>'
    }).join('')
    Array.prototype.forEach.call(body.querySelectorAll('.detail-btn'), function (button) {
      button.addEventListener('click', function () {
        showRequestDetail(Number(button.getAttribute('data-id'))).catch(function (error) {
          byId('request-detail').classList.remove('hidden')
          byId('rd-title').textContent = 'Request details'
          byId('rd-sub').textContent = ''
          byId('rd-body').innerHTML = '<div class="error">' + esc(error instanceof Error ? error.message : String(error)) + '</div>'
        })
      })
    })
  }

  async function loadRequests() {
    var d = await api('/api/requests?limit=100')
    renderRequests(d)
  }

  function toolCallHtml(call) {
    var args = call.arguments
    if (typeof args !== 'string') {
      try { args = JSON.stringify(args, null, 2) } catch (e) { args = String(args) }
    }
    return '<div class="check">' +
      '<span class="badge info">call</span>' +
      '<div class="check-body"><div class="check-title mono">' + esc(call.name) + '</div>' +
      '<pre class="output small">' + esc(args == null ? '' : args) + '</pre></div></div>'
  }

  async function showRequestDetail(id) {
    state.detailId = id
    var d = await api('/api/requests/' + id)
    var req = d.request
    var container = byId('request-detail')
    container.classList.remove('hidden')
    byId('rd-title').textContent = 'Request #' + req.id + ' - ' + req.method + ' ' + req.path
    var subtitle = []
    if (req.format) subtitle.push(req.format)
    if (req.model) subtitle.push(req.model)
    subtitle.push(req.stream ? 'stream' : 'non-stream')
    if (req.messageCount != null) subtitle.push(req.messageCount + ' message(s)')
    if (req.toolNames && req.toolNames.length) subtitle.push(req.toolNames.length + ' tool(s) requested')
    if (req.replayedFrom) subtitle.push('replay of #' + req.replayedFrom)
    byId('rd-sub').textContent = subtitle.join(' · ')

    var status = Number(req.status)
    var statusClass = status >= 500 ? 'err' : (status >= 400 ? 'warn' : 'ok')
    var html = []

    html.push('<div class="card"><h2>Summary</h2>' + kv([
      ['Status', badge(statusClass, String(req.status))],
      ['Duration', req.durationMs == null ? '<span class="muted">streaming...</span>' : esc(String(req.durationMs)) + ' ms'],
      ['Model', req.model ? '<span class="mono">' + esc(req.model) + '</span>' : '-'],
      ['Format', esc(req.format || '-')],
      ['Stream', req.stream ? 'yes' : 'no'],
      ['Messages', req.messageCount == null ? '-' : esc(String(req.messageCount))],
      ['Requested tools', Array.isArray(req.toolNames) && req.toolNames.length ? req.toolNames.map(function (name) { return badge('info', name) }).join(' ') : '<span class="muted">none</span>'],
      ['Captured tool calls', esc(String(Array.isArray(req.toolCalls) ? req.toolCalls.length : 0))],
      ['Request ID', req.requestId ? '<span class="mono">' + esc(req.requestId) + '</span>' : '-'],
      ['Passthrough', req.passthrough ? badge('info', 'yes') : 'no'],
      ['Replay of', req.replayedFrom ? '#' + esc(String(req.replayedFrom)) : '-'],
      ['Provider override', req.providerOverride ? esc(req.providerOverride) : '-'],
      ['Variant', req.variant ? esc(req.variant) : '-'],
      ['Body size', req.bodyBytes ? esc(formatBytes(req.bodyBytes)) : '-']
    ]) + '</div>')

    if (Array.isArray(req.toolCalls) && req.toolCalls.length > 0) {
      html.push('<div class="card"><h2>Captured tool calls <span class="badge info">' + req.toolCalls.length + '</span></h2>' +
        '<div class="checks">' + req.toolCalls.map(toolCallHtml).join('') + '</div></div>')
    }

    html.push('<div class="card"><h2>Request body' + (req.bodyTruncated ? ' ' + badge('warn', 'too large to capture') : '') + '</h2>' +
      '<pre class="output small">' + esc(req.body || (req.bodyTruncated ? '(body exceeded capture limit)' : '(no body)')) + '</pre></div>')

    if (req.responsePreview) {
      html.push('<div class="card"><h2>Response preview' + (req.responseTruncated ? ' ' + badge('warn', 'truncated') : '') + '</h2>' +
        '<pre class="output small">' + esc(req.responsePreview) + '</pre></div>')
    }

    if (req.body) {
      html.push('<div class="card"><h2>Replay</h2>' +
        '<p class="muted">Re-sends the captured request through this proxy. Optionally override the model.</p>' +
        '<div class="row"><label>Model override (optional)<input id="rd-replay-model" type="text" placeholder="keep original model"></label>' +
        '<button id="rd-replay" class="btn primary">Replay</button><span id="rd-replay-status" class="muted"></span></div>' +
        '<pre id="rd-replay-result" class="output hidden"></pre></div>')
    } else {
      html.push('<div class="card"><h2>Replay</h2><div class="muted">' +
        (req.bodyTruncated ? 'Request body was too large to store; replay is unavailable.' : 'No captured request body for this request.') +
        '</div></div>')
    }

    byId('rd-body').innerHTML = html.join('')
    var replayButton = byId('rd-replay')
    if (replayButton) {
      replayButton.addEventListener('click', function () { replayRequest(req.id) })
    }
  }

  async function replayRequest(id) {
    var button = byId('rd-replay')
    var status = byId('rd-replay-status')
    var resultEl = byId('rd-replay-result')
    var modelInput = byId('rd-replay-model')
    var override = {}
    if (modelInput && modelInput.value.trim()) override.model = modelInput.value.trim()
    if (button) button.disabled = true
    status.textContent = 'Replaying...'
    resultEl.classList.add('hidden')
    try {
      var result = await api('/api/requests/' + id + '/replay', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(override)
      })
      resultEl.textContent = 'HTTP ' + result.status + ' in ' + result.durationMs + ' ms' + (result.truncated ? ' (truncated)' : '') +
        (result.replayRequestId ? ' · logged as request #' + result.replayRequestId : '') + '\n\n' + (result.body || '')
      resultEl.classList.remove('hidden')
      status.textContent = result.ok ? 'Done' : 'Completed with error status'
      loadRequests().catch(function () {})
    } catch (error) {
      resultEl.textContent = 'Error: ' + (error instanceof Error ? error.message : String(error))
      resultEl.classList.remove('hidden')
      status.textContent = ''
    } finally {
      if (button) button.disabled = false
    }
  }

  async function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text)
      return
    }
    var area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    try { document.execCommand('copy') } finally { document.body.removeChild(area) }
  }

  function renderClients(d) {
    state.clients = d.clients || []
    byId('clients-origin').textContent = d.baseUrl || ''
    var container = byId('clients')
    if (state.clients.length === 0) {
      container.innerHTML = '<div class="muted">No client snippets available.</div>'
      return
    }
    container.innerHTML = state.clients.map(function (client, index) {
      return '<div class="snippet">' +
        '<div class="snippet-head"><strong>' + esc(client.label) + '</strong>' +
        '<button class="btn small copy-btn" data-index="' + index + '">Copy</button></div>' +
        '<pre><code>' + esc(client.code) + '</code></pre>' +
        '</div>'
    }).join('')
    Array.prototype.forEach.call(container.querySelectorAll('.copy-btn'), function (button) {
      button.addEventListener('click', async function () {
        var client = state.clients[Number(button.getAttribute('data-index'))]
        if (!client) return
        try {
          await copyText(client.code)
          button.textContent = 'Copied'
          setTimeout(function () { button.textContent = 'Copy' }, 1500)
        } catch (e) {
          button.textContent = 'Copy failed'
        }
      })
    })
  }

  async function loadClients() {
    var d = await api('/api/clients')
    renderClients(d)
  }

  function inputField(label, id, value, options) {
    options = options || {}
    var attrs = ' id="' + id + '" type="' + (options.type || 'text') + '"'
    if (options.step) attrs += ' step="' + options.step + '"'
    if (options.min !== undefined) attrs += ' min="' + options.min + '"'
    if (options.placeholder) attrs += ' placeholder="' + esc(options.placeholder) + '"'
    return '<label>' + esc(label) + '<input' + attrs + ' value="' + esc(value == null ? '' : value) + '"></label>'
  }

  function checkField(label, id, checked) {
    return '<label class="inline"><input id="' + id + '" type="checkbox"' + (checked ? ' checked' : '') + '> ' + esc(label) + '</label>'
  }

  function renderConfig(d) {
    state.configData = d
    byId('cfg-path').textContent = d.path || ''
    byId('cfg-env-note').textContent = d.envOverrides && d.envOverrides.length > 0
      ? 'Environment overrides active (take precedence over file): ' + d.envOverrides.join(', ')
      : 'No environment overrides active.'
    byId('cfg-error').textContent = d.error ? 'Config file error: ' + d.error : ''

    var c = d.config || {}
    var limits = c.limits || {}
    var cors = c.cors || {}
    var remote = c.remoteMedia || {}
    var pt = d.passthrough || {}
    var cards = []

    cards.push('<div class="card cfg-card"><h2>Server &amp; auth</h2><div class="cfg-grid">' +
      inputField('Host (restart required)', 'cfg-server-host', c.server ? c.server.host : '') +
      inputField('Port (restart required)', 'cfg-server-port', c.server ? c.server.port : '', { type: 'number', min: 1 }) +
      '</div><p class="muted" style="margin:10px 0 0;font-size:12px">Bearer tokens: ' +
      (c.auth && c.auth.required ? esc(String(c.auth.tokenCount)) + ' configured (tokens stay hidden and are edited in the config file or env)' : 'none configured (loopback only)') +
      '</p></div>')

    cards.push('<div class="card cfg-card"><h2>Limits &amp; timeouts</h2><div class="cfg-grid">' +
      inputField('Request timeout (ms)', 'cfg-request-timeout', limits.requestTimeoutMs, { type: 'number', min: 1 }) +
      inputField('Idle timeout (s, blank = auto)', 'cfg-idle-timeout', limits.idleTimeoutSeconds == null ? '' : limits.idleTimeoutSeconds, { type: 'number', min: 0 }) +
      inputField('Max request body (MiB)', 'cfg-max-request-mib', ((limits.maxRequestBytes || 0) / 1048576), { type: 'number', min: 0, step: '0.01' }) +
      inputField('Max concurrent requests', 'cfg-max-concurrent', limits.maxConcurrentRequests, { type: 'number', min: 1 }) +
      inputField('Max queued requests', 'cfg-max-queued', limits.maxQueuedRequests, { type: 'number', min: 0 }) +
      inputField('Bridge acquire timeout (ms)', 'cfg-bridge-timeout', limits.bridgeAcquireTimeoutMs, { type: 'number', min: 1 }) +
      inputField('Bridge max queue', 'cfg-bridge-max-queue', limits.bridgeMaxQueue, { type: 'number', min: 0 }) +
      inputField('Delete timeout (ms)', 'cfg-delete-timeout', limits.deleteTimeoutMs, { type: 'number', min: 100 }) +
      '</div><div style="margin-top:10px">' + checkField('Keep temporary OpenCode sessions', 'cfg-keep-sessions', limits.keepSessions) + '</div></div>')

    cards.push('<div class="card cfg-card"><h2>CORS &amp; metrics</h2>' +
      '<label>Allowed browser origins (one per line, * for all)<textarea id="cfg-cors-origins">' + esc((cors.origins || []).join('\n')) + '</textarea></label>' +
      '<div style="margin-top:10px; display:grid; gap:8px">' +
      checkField('Allow browser Private Network Access preflights', 'cfg-cors-pnp', cors.allowPrivateNetwork) +
      checkField('Enable Prometheus metrics at /metrics', 'cfg-metrics-enabled', c.metrics && c.metrics.enabled) +
      '</div></div>')

    cards.push('<div class="card cfg-card"><h2>Model aliases</h2>' +
      '<label>Aliases JSON (alias to model id or ordered fallback array)<textarea id="cfg-aliases">' + esc(JSON.stringify(c.aliases || {}, null, 2)) + '</textarea></label></div>')

    cards.push('<div class="card cfg-card"><h2>Remote media</h2><div class="cfg-grid">' +
      inputField('Allowed schemes (comma separated)', 'cfg-rm-schemes', (remote.allowedSchemes || []).join(', ')) +
      inputField('Max bytes per item (MiB)', 'cfg-rm-max-mib', ((remote.maxBytes || 0) / 1048576), { type: 'number', min: 0, step: '0.01' }) +
      inputField('Max items per request', 'cfg-rm-max-items', remote.maxItems, { type: 'number', min: 0 }) +
      inputField('Max total media items', 'cfg-rm-max-total-items', remote.maxTotalItems, { type: 'number', min: 1 }) +
      inputField('Max redirects', 'cfg-rm-max-redirects', remote.maxRedirects, { type: 'number', min: 0 }) +
      inputField('Timeout (ms)', 'cfg-rm-timeout', remote.timeoutMs, { type: 'number', min: 1 }) +
      '</div><div style="margin-top:10px">' + checkField('Enable remote media fetching', 'cfg-rm-enabled', remote.enabled) + '</div></div>')

    cards.push('<div class="card cfg-card"><h2>Direct upstream passthrough</h2>' +
      '<p class="muted" style="margin:0 0 10px;font-size:12px">Source: ' + esc(pt.source || 'file') + ' · <span class="mono">' + esc(pt.path || '') + '</span>' +
      (pt.error ? ' · <span class="error">' + esc(pt.error) + '</span>' : '') + '</p>' +
      '<div class="cfg-grid">' +
      inputField(pt.baseUrlRedacted ? 'Base URL (credentials/query hidden; leave unchanged to keep)' : 'Base URL', 'cfg-pt-baseurl', pt.baseUrl || '', { placeholder: 'https://upstream.example/v1' }) +
      inputField('Prefix', 'cfg-pt-prefix', pt.prefix || '') +
      inputField('Auth header', 'cfg-pt-authheader', pt.authHeader || 'authorization') +
      inputField(pt.apiKeyConfigured ? 'API key (leave blank to keep existing)' : 'API key (optional)', 'cfg-pt-apikey', '', { type: 'password', placeholder: pt.apiKeyConfigured ? 'configured' : 'not set' }) +
      '</div><div style="margin-top:10px; display:grid; gap:8px">' +
      checkField('Allow unprefixed model discovery (opt-in)', 'cfg-pt-unprefixed', pt.unprefixed) +
      (pt.apiKeyConfigured ? checkField('Clear stored API key', 'cfg-pt-clear-key', false) : '') +
      '<p class="muted" style="margin:0;font-size:12px">Leave Base URL empty and save to disable passthrough. API keys are never returned by the API.</p></div></div>')

    byId('cfg-form').innerHTML = cards.join('')
  }

  async function loadConfigData() {
    var d = await api('/api/config')
    renderConfig(d)
  }

  function readNumberField(id, label) {
    var raw = byId(id).value.trim()
    if (raw === '') throw new Error(label + ' is required.')
    var value = Number(raw)
    if (!isFinite(value)) throw new Error(label + ' must be a number.')
    if (Math.floor(value) !== value) throw new Error(label + ' must be an integer.')
    return value
  }

  async function saveConfig() {
    byId('cfg-status').textContent = 'Saving...'
    byId('cfg-error').textContent = ''
    try {
      var aliasesRaw = byId('cfg-aliases').value.trim()
      var aliases = aliasesRaw ? JSON.parse(aliasesRaw) : {}
      if (!aliases || typeof aliases !== 'object' || Array.isArray(aliases)) throw new Error('Aliases must be a JSON object.')
      var limits = {
        requestTimeoutMs: readNumberField('cfg-request-timeout', 'Request timeout'),
        maxRequestBytes: Math.round(readNumberField('cfg-max-request-mib', 'Max request body') * 1048576),
        maxConcurrentRequests: readNumberField('cfg-max-concurrent', 'Max concurrent requests'),
        maxQueuedRequests: readNumberField('cfg-max-queued', 'Max queued requests'),
        bridgeAcquireTimeoutMs: readNumberField('cfg-bridge-timeout', 'Bridge acquire timeout'),
        bridgeMaxQueue: readNumberField('cfg-bridge-max-queue', 'Bridge max queue'),
        deleteTimeoutMs: readNumberField('cfg-delete-timeout', 'Delete timeout'),
        keepSessions: byId('cfg-keep-sessions').checked
      }
      var idleRaw = byId('cfg-idle-timeout').value.trim()
      if (idleRaw !== '') {
        var idleValue = Number(idleRaw)
        if (!isFinite(idleValue) || Math.floor(idleValue) !== idleValue) throw new Error('Idle timeout must be an integer.')
        limits.idleTimeoutSeconds = idleValue
      }
      var payload = {
        config: {
          server: {
            host: byId('cfg-server-host').value.trim(),
            port: readNumberField('cfg-server-port', 'Port')
          },
          limits: limits,
          cors: {
            origins: byId('cfg-cors-origins').value.split(/\n|,/).map(function (value) { return value.trim() }).filter(Boolean),
            allowPrivateNetwork: byId('cfg-cors-pnp').checked
          },
          aliases: aliases,
          metrics: { enabled: byId('cfg-metrics-enabled').checked },
          remoteMedia: {
            enabled: byId('cfg-rm-enabled').checked,
            allowedSchemes: byId('cfg-rm-schemes').value.split(/[,\s]+/).map(function (value) { return value.trim() }).filter(Boolean),
            maxBytes: Math.round(readNumberField('cfg-rm-max-mib', 'Remote media max bytes') * 1048576),
            maxItems: readNumberField('cfg-rm-max-items', 'Remote media max items'),
            maxTotalItems: readNumberField('cfg-rm-max-total-items', 'Max total media items'),
            maxRedirects: readNumberField('cfg-rm-max-redirects', 'Remote media max redirects'),
            timeoutMs: readNumberField('cfg-rm-timeout', 'Remote media timeout')
          }
        }
      }
      var baseUrl = byId('cfg-pt-baseurl').value.trim()
      if (!baseUrl) {
        payload.passthrough = null
      } else {
        var ptPayload = {
          baseUrl: baseUrl,
          prefix: byId('cfg-pt-prefix').value,
          unprefixed: byId('cfg-pt-unprefixed').checked,
          authHeader: byId('cfg-pt-authheader').value.trim()
        }
        var apiKeyInput = byId('cfg-pt-apikey').value.trim()
        if (apiKeyInput) ptPayload.apiKey = apiKeyInput
        else {
          var clearKey = byId('cfg-pt-clear-key')
          if (clearKey && clearKey.checked) ptPayload.clearApiKey = true
        }
        payload.passthrough = ptPayload
      }
      var saved = await api('/api/config', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      })
      renderConfig(saved)
      byId('cfg-status').textContent = 'Saved at ' + new Date().toLocaleTimeString()
      loadOverview().catch(function () {})
      loadDoctor().catch(function () {})
    } catch (error) {
      byId('cfg-status').textContent = ''
      byId('cfg-error').textContent = error instanceof Error ? error.message : String(error)
    }
  }

  function renderDoctor(d) {
    var checks = d.checks || []
    var container = byId('doctor')
    var html = checks.map(function (check) {
      var status = check.status || 'warn'
      return '<div class="check">' +
        '<span class="badge ' + esc(status) + '">' + esc(status) + '</span>' +
        '<div class="check-body">' +
        '<div class="check-title">' + esc(check.label || check.id) + '</div>' +
        '<div class="check-msg">' + esc(check.message || '') + '</div>' +
        (check.hint ? '<div class="check-hint">' + esc(check.hint) + '</div>' : '') +
        '</div></div>'
    }).join('')
    container.innerHTML = html || '<div class="muted">No checks returned.</div>'
  }

  async function loadDoctor() {
    var d = await api('/api/doctor')
    renderDoctor(d)
    if (state.tab === 'doctor') setConn(d.ok ? 'ok' : 'err', d.ok ? 'diagnostics ok' : 'diagnostics failed')
  }

  function setPlayMeta(meta) {
    var hasMeta = meta && (meta.finish_reason || meta.usage || (meta.tool_calls && meta.tool_calls.length))
    byId('play-details').classList.toggle('hidden', !hasMeta)
    byId('play-meta').textContent = hasMeta ? JSON.stringify(meta, null, 2) : ''
  }

  async function runPlayground() {
    var model = byId('play-model').value.trim()
    var message = byId('play-message').value
    var system = byId('play-system').value.trim()
    var stream = byId('play-stream').checked
    var tempRaw = byId('play-temp').value.trim()
    var maxRaw = byId('play-maxtok').value.trim()
    var output = byId('play-output')
    var status = byId('play-status')

    if (!model) { status.textContent = 'Model is required.'; return }
    if (!message.trim()) { status.textContent = 'Message is required.'; return }

    var messages = []
    if (system) messages.push({ role: 'system', content: system })
    messages.push({ role: 'user', content: message })
    var payload = { model: model, messages: messages, stream: stream }
    if (tempRaw !== '') {
      var temp = Number(tempRaw)
      if (isFinite(temp)) payload.temperature = temp
    }
    if (maxRaw !== '') {
      var maxTokens = Number(maxRaw)
      if (isFinite(maxTokens) && maxTokens > 0) payload.max_tokens = Math.floor(maxTokens)
    }

    output.textContent = ''
    setPlayMeta(null)
    status.textContent = 'Sending...'
    byId('play-form').querySelector('button[type="submit"]').disabled = true

    try {
      var response = await fetch('/v1/chat/completions', {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify(payload)
      })
      if (response.status === 401) {
        showAuth(true)
        throw new Error('Unauthorized - enter the proxy bearer token.')
      }
      showAuth(false)
      if (!response.ok) {
        var errText = await response.text()
        var errMessage = errText
        try {
          var parsedErr = JSON.parse(errText)
          errMessage = parsedErr && parsedErr.error && parsedErr.error.message ? parsedErr.error.message : errText
        } catch (e) {}
        throw new Error('HTTP ' + response.status + ': ' + errMessage)
      }

      if (stream && response.body) {
        var reader = response.body.getReader()
        var decoder = new TextDecoder()
        var buffer = ''
        var text = ''
        var meta = { finish_reason: null, usage: null, tool_calls: [] }
        while (true) {
          var chunk = await reader.read()
          if (chunk.done) break
          buffer += decoder.decode(chunk.value, { stream: true })
          var lines = buffer.split('\n')
          buffer = lines.pop()
          for (var i = 0; i < lines.length; i++) {
            var line = lines[i].trim()
            if (!line || line.indexOf('data:') !== 0) continue
            var data = line.slice(5).trim()
            if (!data || data === '[DONE]') continue
            var event = null
            try { event = JSON.parse(data) } catch (e) { continue }
            if (event.usage) meta.usage = event.usage
            if (event.error) throw new Error(event.error.message || 'upstream stream error')
            var choice = event.choices && event.choices[0]
            if (!choice) continue
            if (choice.finish_reason) meta.finish_reason = choice.finish_reason
            var delta = choice.delta || {}
            if (typeof delta.content === 'string' && delta.content.length > 0) {
              text += delta.content
              output.textContent = text
            }
            if (Array.isArray(delta.tool_calls)) {
              meta.tool_calls = meta.tool_calls.concat(delta.tool_calls)
            }
          }
        }
        if (!text && meta.tool_calls.length === 0) output.textContent = '(empty response)'
        setPlayMeta(meta)
      } else {
        var json = await response.json()
        var first = json.choices && json.choices[0]
        var assistant = first && first.message ? first.message : {}
        output.textContent = typeof assistant.content === 'string' ? assistant.content : JSON.stringify(assistant.content || '', null, 2)
        setPlayMeta({
          finish_reason: first ? first.finish_reason : null,
          usage: json.usage || null,
          tool_calls: assistant.tool_calls || []
        })
      }
      status.textContent = 'Done'
      loadRequests().catch(function () {})
    } catch (error) {
      status.textContent = ''
      var messageText = error instanceof Error ? error.message : String(error)
      output.textContent = (output.textContent ? output.textContent + '\n\n' : '') + 'Error: ' + messageText
      setConn('err', 'request failed')
    } finally {
      byId('play-form').querySelector('button[type="submit"]').disabled = false
    }
  }

  function selectTab(name) {
    state.tab = name
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (tab) {
      tab.classList.toggle('active', tab.getAttribute('data-tab') === name)
    })
    Array.prototype.forEach.call(document.querySelectorAll('.panel'), function (panel) {
      panel.classList.toggle('active', panel.id === 'panel-' + name)
    })
  }

  async function refreshAll() {
    setConn('loading', 'loading')
    try {
      await loadOverview()
      var tasks = [loadModels(), loadRequests(), loadClients(), loadDoctor()]
      if (state.tab !== 'settings') tasks.push(loadConfigData())
      await Promise.all(tasks)
      setConn('ok', 'connected')
    } catch (error) {
      var message = error instanceof Error ? error.message : String(error)
      if (message.indexOf('Unauthorized') >= 0) {
        byId('autherr').textContent = 'Token required'
      } else {
        setConn('err', 'error')
        byId('autherr').textContent = message
      }
    }
  }

  byId('unlock').addEventListener('click', function () {
    state.token = byId('token').value.trim()
    try {
      if (state.token) sessionStorage.setItem('olpToken', state.token)
      else sessionStorage.removeItem('olpToken')
    } catch (e) {}
    byId('autherr').textContent = ''
    refreshAll()
  })

  byId('token').addEventListener('keydown', function (event) {
    if (event.key === 'Enter') {
      event.preventDefault()
      byId('unlock').click()
    }
  })

  byId('refresh').addEventListener('click', function () { refreshAll() })
  byId('requests-refresh').addEventListener('click', function () {
    loadRequests().catch(function () {})
  })
  byId('doctor-refresh').addEventListener('click', function () {
    loadDoctor().catch(function () {})
  })

  Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (tab) {
    tab.addEventListener('click', function () {
      var name = tab.getAttribute('data-tab')
      selectTab(name)
      if (name === 'requests') loadRequests().catch(function () {})
      if (name === 'clients' && state.clients.length === 0) loadClients().catch(function () {})
      if (name === 'doctor') loadDoctor().catch(function () {})
      if (name === 'models') loadModels().catch(function () {})
      if (name === 'settings') loadConfigData().catch(function (error) {
        byId('cfg-error').textContent = error instanceof Error ? error.message : String(error)
      })
    })
  })

  byId('cfg-save').addEventListener('click', function () { saveConfig() })
  byId('rd-close').addEventListener('click', function () {
    byId('request-detail').classList.add('hidden')
    state.detailId = null
  })

  byId('play-form').addEventListener('submit', function (event) {
    event.preventDefault()
    runPlayground()
  })

  byId('play-clear').addEventListener('click', function () {
    byId('play-output').textContent = ''
    byId('play-status').textContent = ''
    setPlayMeta(null)
  })

  setInterval(function () {
    if (document.hidden) return
    if (state.tab === 'requests' && state.overview) loadRequests().catch(function () {})
  }, 4000)

  if (state.token) byId('token').value = state.token
  refreshAll()
})()
</script>
</body>
</html>`
