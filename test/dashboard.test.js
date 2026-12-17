import assert from "node:assert/strict"
import { Buffer } from "node:buffer"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { beforeEach } from "node:test"

import { createProxyFetchHandler } from "../index.js"

beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("OPENCODE_LLM_PROXY_")) delete process.env[name]
  }
  // Keep tests independent of a developer's real config files in $HOME.
  process.env.HOME = mkdtempSync(join(tmpdir(), "llm-proxy-dashboard-home-"))
})

const packageVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version

function createMockClient() {
  return {
    app: { log: async () => {} },
    config: {
      providers: async () => ({
        data: {
          providers: [{
            id: "openai",
            models: {
              first: {
                id: "first",
                name: "First Model",
                capabilities: { input: ["text", "image"], tools: true },
                limit: { context: 128000, output: 4096 },
                status: "active",
              },
            },
          }],
        },
      }),
    },
  }
}

async function startServer(client, env = {}, runtime = {}) {
  const previous = new Map()
  for (const [name, value] of Object.entries(env)) {
    previous.set(name, process.env[name])
    process.env[name] = value
  }
  let handler
  try {
    handler = createProxyFetchHandler(client, runtime)
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }

  const server = http.createServer(async (incoming, outgoing) => {
    const chunks = []
    for await (const chunk of incoming) chunks.push(chunk)
    const address = server.address()
    const request = new Request(`http://127.0.0.1:${address.port}${incoming.url}`, {
      method: incoming.method,
      headers: incoming.headers,
      body: chunks.length ? Buffer.concat(chunks) : undefined,
    })
    const response = await handler(request)
    outgoing.writeHead(response.status, Object.fromEntries(response.headers))
    if (!response.body) return outgoing.end()
    const reader = response.body.getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        outgoing.write(value)
      }
    } finally {
      reader.releaseLock()
    }
    outgoing.end()
  })

  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

function request(url, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    const req = http.request(url, {
      method,
      headers: {
        ...headers,
        ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}),
      },
    }, (response) => {
      const chunks = []
      response.on("data", (chunk) => chunks.push(chunk))
      response.on("end", () => resolve({
        status: response.statusCode,
        headers: response.headers,
        text: Buffer.concat(chunks).toString(),
      }))
    })
    req.on("error", reject)
    if (payload) req.write(payload)
    req.end()
  })
}

test("dashboard shell is public static HTML while /api requires the bearer token", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "llm-proxy-dashboard-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const passthroughFile = join(dir, "passthrough.json")
  writeFileSync(passthroughFile, JSON.stringify({
    baseUrl: "https://user:pass@upstream.example/v1?api_key=leak",
    prefix: "up/",
    apiKey: "super-secret-key",
    authHeader: "x-api-key",
  }))

  const client = createMockClient()
  const server = await startServer(client, {
    OPENCODE_LLM_PROXY_TOKEN: "secret-proxy-token",
    OPENCODE_LLM_PROXY_PASSTHROUGH_CONFIG: passthroughFile,
    OPENCODE_LLM_PROXY_MODEL_ALIASES: JSON.stringify({ fast: "openai/first" }),
  })
  t.after(server.close)

  const ui = await request(`${server.url}/ui`)
  assert.equal(ui.status, 200)
  assert.match(ui.headers["content-type"], /text\/html/)
  assert.match(ui.headers["content-security-policy"], /script-src 'unsafe-inline'/)
  assert.match(ui.text, /opencode-llm-proxy/)
  assert.doesNotMatch(ui.text, /secret-proxy-token|super-secret-key/)

  const denied = await request(`${server.url}/api/overview`)
  assert.equal(denied.status, 401)
  const wrong = await request(`${server.url}/api/overview`, { headers: { authorization: "Bearer wrong" } })
  assert.equal(wrong.status, 401)

  const overviewResponse = await request(`${server.url}/api/overview`, {
    headers: { authorization: "Bearer secret-proxy-token" },
  })
  assert.equal(overviewResponse.status, 200)
  assert.doesNotMatch(overviewResponse.text, /secret-proxy-token|super-secret-key|api_key=leak|user:pass/)
  const overview = JSON.parse(overviewResponse.text)
  assert.equal(overview.version, packageVersion)
  assert.equal(overview.auth.required, true)
  assert.equal(overview.auth.tokenCount, 1)
  assert.equal(overview.loopback, true)
  assert.equal(overview.passthrough.enabled, true)
  assert.equal(overview.passthrough.apiKeyConfigured, true)
  assert.equal(overview.passthrough.baseUrl, "https://upstream.example/v1")
  assert.equal(overview.passthrough.authHeader, "x-api-key")
  assert.deepEqual(overview.aliases, { fast: "openai/first" })

  const unknown = await request(`${server.url}/api/nope`, {
    headers: { authorization: "Bearer secret-proxy-token" },
  })
  assert.equal(unknown.status, 404)
  assert.equal(JSON.parse(unknown.text).error.message, "Not found")
})

test("/api/models returns OpenCode models and configured aliases", async (t) => {
  const server = await startServer(createMockClient(), {
    OPENCODE_LLM_PROXY_MODEL_ALIASES: JSON.stringify({ fast: ["openai/first", "openai/second"] }),
  })
  t.after(server.close)

  const response = await request(`${server.url}/api/models`)
  assert.equal(response.status, 200)
  const data = JSON.parse(response.text)
  assert.equal(data.models.length, 1)
  assert.equal(data.models[0].id, "openai/first")
  assert.equal(data.models[0].name, "First Model")
  assert.deepEqual(data.aliases, { fast: ["openai/first", "openai/second"] })
})

test("/api/requests records proxied traffic and excludes dashboard and API calls", async (t) => {
  const server = await startServer(createMockClient())
  t.after(server.close)

  await request(`${server.url}/health`)
  await request(`${server.url}/v1/models`)
  await request(`${server.url}/ui`)
  await request(`${server.url}/api/overview`)

  const response = await request(`${server.url}/api/requests`)
  assert.equal(response.status, 200)
  const data = JSON.parse(response.text)
  assert.equal(data.requests.length, 2)
  assert.equal(data.requests[0].path, "/v1/models")
  assert.equal(data.requests[0].status, 200)
  assert.equal(typeof data.requests[0].durationMs, "number")
  assert.equal(data.requests[0].streaming, false)
  assert.equal(data.requests[0].passthrough, false)
  assert.equal(data.requests[1].path, "/health")
  assert.ok(data.requests.every((entry) => !entry.path.startsWith("/api/") && entry.path !== "/ui"))

  const limited = JSON.parse((await request(`${server.url}/api/requests?limit=1`)).text)
  assert.equal(limited.requests.length, 1)
  assert.equal(limited.requests[0].path, "/v1/models")
})

test("/api/clients uses the request origin and never exposes the configured token", async (t) => {
  const server = await startServer(createMockClient(), { OPENCODE_LLM_PROXY_TOKEN: "top-secret-token" })
  t.after(server.close)

  const response = await request(`${server.url}/api/clients`, {
    headers: { authorization: "Bearer top-secret-token" },
  })
  assert.equal(response.status, 200)
  assert.doesNotMatch(response.text, /top-secret-token/)
  const data = JSON.parse(response.text)
  assert.equal(data.baseUrl, server.url)
  assert.equal(data.authRequired, true)
  assert.equal(data.tokenPlaceholder, "<YOUR_PROXY_TOKEN>")
  const ids = data.clients.map((client) => client.id)
  assert.ok(ids.includes("curl"))
  assert.ok(ids.includes("openai-js"))
  assert.ok(ids.includes("anthropic-python"))
  assert.ok(ids.includes("gemini-js"))
  const openai = data.clients.find((client) => client.id === "openai-js")
  assert.match(openai.code, /openai\/first/)
  assert.match(openai.code, new RegExp(`${server.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/v1`))
})

test("/api/doctor reports healthy checks and warns about an invalid passthrough config", async (t) => {
  const server = await startServer(createMockClient())
  t.after(server.close)

  const healthy = JSON.parse((await request(`${server.url}/api/doctor`)).text)
  assert.equal(healthy.ok, true)
  assert.equal(healthy.version, packageVersion)
  const byId = Object.fromEntries(healthy.checks.map((check) => [check.id, check]))
  assert.equal(byId.server.status, "ok")
  assert.equal(byId.auth.status, "ok")
  assert.equal(byId.models.status, "ok")
  assert.match(byId.models.message, /1 model/)
  assert.equal(byId.aliases.status, "ok")
  assert.equal(byId.passthrough.status, "ok")
  assert.equal(byId.passthrough.message, "Not configured (optional)")
  assert.equal(byId["remote-media"].status, "ok")
  assert.equal(byId.sessions.status, "ok")

  const dir = mkdtempSync(join(tmpdir(), "llm-proxy-doctor-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const brokenFile = join(dir, "broken.json")
  writeFileSync(brokenFile, "{not json")

  const broken = await startServer(createMockClient(), {
    OPENCODE_LLM_PROXY_PASSTHROUGH_CONFIG: brokenFile,
    OPENCODE_LLM_PROXY_MODEL_ALIASES: JSON.stringify({ broken: [] }),
    OPENCODE_LLM_PROXY_REMOTE_MEDIA_ENABLED: "true",
    OPENCODE_LLM_PROXY_KEEP_SESSIONS: "true",
  })
  t.after(broken.close)
  const report = JSON.parse((await request(`${broken.url}/api/doctor`)).text)
  const brokenById = Object.fromEntries(report.checks.map((check) => [check.id, check]))
  assert.equal(report.ok, true)
  assert.equal(brokenById.passthrough.status, "warn")
  assert.match(brokenById.passthrough.message, /Passthrough disabled: Invalid JSON/)
  assert.equal(brokenById.passthrough.hint, brokenFile)
  assert.equal(brokenById.aliases.status, "warn")
  assert.match(brokenById.aliases.message, /alias 'broken'/)
  assert.equal(brokenById["remote-media"].status, "warn")
  assert.equal(brokenById.sessions.status, "warn")
})
