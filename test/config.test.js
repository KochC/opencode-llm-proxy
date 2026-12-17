import assert from "node:assert/strict"
import { Buffer } from "node:buffer"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import http from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { beforeEach } from "node:test"

import { createProxyFetchHandler } from "../index.js"

beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("OPENCODE_LLM_PROXY_")) delete process.env[name]
  }
  process.env.HOME = mkdtempSync(join(tmpdir(), "llm-proxy-config-home-"))
})

function createMockClient() {
  return {
    app: { log: async () => {} },
    config: {
      providers: async () => ({
        data: {
          providers: [{
            id: "openai",
            models: {
              first: { id: "first", name: "First Model", capabilities: { input: ["text"] }, limit: { context: 100000, output: 4096 }, status: "active" },
            },
          }],
        },
      }),
    },
  }
}

async function startServer(client, env = {}) {
  const previous = new Map()
  for (const [name, value] of Object.entries(env)) {
    previous.set(name, process.env[name])
    process.env[name] = value
  }
  let handler
  try {
    handler = createProxyFetchHandler(client)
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

test("package ships the JSON schema and rejects unknown config fields on save", async (t) => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  assert.ok(pkg.files.includes("llm-proxy.schema.json"))
  const schema = JSON.parse(readFileSync(new URL("../llm-proxy.schema.json", import.meta.url), "utf8"))
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema")
  assert.equal(schema.additionalProperties, false)
  for (const section of ["server", "tokens", "limits", "cors", "aliases", "metrics", "remoteMedia", "passthrough"]) {
    assert.ok(schema.properties[section], `schema should describe ${section}`)
  }
  assert.equal(schema.properties.passthrough.oneOf[1].anyOf.length, 2)

  const dir = mkdtempSync(join(tmpdir(), "llm-proxy-schema-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const configPath = join(dir, "llm-proxy.json")
  const server = await startServer(createMockClient(), { OPENCODE_LLM_PROXY_CONFIG: configPath })
  t.after(server.close)
  const invalid = await request(`${server.url}/api/config`, {
    method: "PUT",
    body: { config: { limits: { maxConcurrentRequests: 2, bogus: true } } },
  })
  assert.equal(invalid.status, 400)
  assert.match(JSON.parse(invalid.text).error.message, /Unknown config field 'limits\.bogus'/)
  assert.equal(existsSync(configPath), false)
})

test("unified config file loads values, merges tokens/auth, and env overrides win", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "llm-proxy-config-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const configPath = join(dir, "llm-proxy.json")
  writeFileSync(configPath, JSON.stringify({
    server: { host: "127.0.0.1", port: 4999 },
    tokens: ["file-token"],
    limits: {
      requestTimeoutMs: 43210,
      idleTimeoutSeconds: 15,
      maxRequestBytes: 2000000,
      maxConcurrentRequests: 3,
      maxQueuedRequests: 7,
      bridgeAcquireTimeoutMs: 12345,
      bridgeMaxQueue: 9,
      deleteTimeoutMs: 1234,
      keepSessions: true,
    },
    cors: { origins: ["http://allowed.example"], allowPrivateNetwork: true },
    aliases: { fast: "openai/first" },
    metrics: { enabled: true },
    remoteMedia: {
      enabled: true,
      allowedSchemes: ["https", "http"],
      maxBytes: 2048,
      maxItems: 2,
      maxTotalItems: 10,
      maxRedirects: 1,
      timeoutMs: 5000,
    },
    passthrough: {
      baseUrl: "https://upstream.example/v1",
      prefix: "up/",
      apiKey: "file-secret",
      authHeader: "x-api-key",
    },
  }))

  const server = await startServer(createMockClient(), {
    OPENCODE_LLM_PROXY_CONFIG: configPath,
    OPENCODE_LLM_PROXY_REQUEST_TIMEOUT_MS: "9999",
  })
  t.after(server.close)

  const denied = await request(`${server.url}/api/overview`)
  assert.equal(denied.status, 401)

  const overviewResponse = await request(`${server.url}/api/overview`, {
    headers: { authorization: "Bearer file-token" },
  })
  assert.equal(overviewResponse.status, 200)
  assert.doesNotMatch(overviewResponse.text, /file-token|file-secret/)
  const overview = JSON.parse(overviewResponse.text)
  assert.equal(overview.auth.required, true)
  assert.equal(overview.auth.tokenCount, 1)
  assert.equal(overview.metrics.enabled, true)
  assert.deepEqual(overview.aliases, { fast: "openai/first" })
  assert.equal(overview.passthrough.enabled, true)
  assert.equal(overview.passthrough.source, "unified")
  assert.equal(overview.passthrough.prefix, "up/")
  assert.equal(overview.passthrough.baseUrl, "https://upstream.example/v1")
  assert.equal(overview.passthrough.apiKeyConfigured, true)
  assert.equal(overview.passthrough.path, configPath)
  assert.equal(overview.configFile.path, configPath)
  assert.equal(overview.configFile.exists, true)
  assert.equal(overview.configFile.error, null)

  const configResponse = await request(`${server.url}/api/config`, {
    headers: { authorization: "Bearer file-token" },
  })
  assert.equal(configResponse.status, 200)
  assert.doesNotMatch(configResponse.text, /file-token|file-secret/)
  const config = JSON.parse(configResponse.text)
  assert.equal(config.path, configPath)
  assert.equal(config.exists, true)
  assert.equal(config.error, null)
  assert.deepEqual(config.config.server, { host: "127.0.0.1", port: 4999 })
  assert.equal(config.config.limits.requestTimeoutMs, 9999)
  assert.equal(config.config.limits.idleTimeoutSeconds, 15)
  assert.equal(config.config.limits.maxRequestBytes, 2000000)
  assert.equal(config.config.limits.maxConcurrentRequests, 3)
  assert.equal(config.config.limits.maxQueuedRequests, 7)
  assert.equal(config.config.limits.bridgeAcquireTimeoutMs, 12345)
  assert.equal(config.config.limits.bridgeMaxQueue, 9)
  assert.equal(config.config.limits.deleteTimeoutMs, 1234)
  assert.equal(config.config.limits.keepSessions, true)
  assert.deepEqual(config.config.cors.origins, ["http://allowed.example"])
  assert.equal(config.config.cors.allowPrivateNetwork, true)
  assert.equal(config.config.metrics.enabled, true)
  assert.equal(config.config.remoteMedia.enabled, true)
  assert.deepEqual(config.config.remoteMedia.allowedSchemes, ["https", "http"])
  assert.equal(config.config.remoteMedia.maxBytes, 2048)
  assert.equal(config.config.remoteMedia.maxItems, 2)
  assert.equal(config.config.remoteMedia.maxTotalItems, 10)
  assert.equal(config.config.remoteMedia.maxRedirects, 1)
  assert.equal(config.config.remoteMedia.timeoutMs, 5000)
  assert.equal(config.passthrough.baseUrl, "https://upstream.example/v1")
  assert.equal(config.passthrough.apiKeyConfigured, true)
  assert.equal(config.passthrough.authHeader, "x-api-key")
  assert.ok(config.envOverrides.includes("OPENCODE_LLM_PROXY_REQUEST_TIMEOUT_MS"))
})

test("config file hot-reloads valid edits, rejects invalid ones without discarding the last good config", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "llm-proxy-reload-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const configPath = join(dir, "llm-proxy.json")
  const passthroughPath = join(dir, "passthrough.json")
  writeFileSync(configPath, JSON.stringify({ aliases: { a: "openai/first" }, limits: { maxConcurrentRequests: 2 } }))
  writeFileSync(passthroughPath, JSON.stringify({ baseUrl: "https://one.example/v1", prefix: "one/" }))

  const server = await startServer(createMockClient(), {
    OPENCODE_LLM_PROXY_CONFIG: configPath,
    OPENCODE_LLM_PROXY_PASSTHROUGH_CONFIG: passthroughPath,
  })
  t.after(server.close)

  let overview = JSON.parse((await request(`${server.url}/api/overview`)).text)
  assert.deepEqual(overview.aliases, { a: "openai/first" })
  assert.equal(overview.passthrough.prefix, "one/")
  let config = JSON.parse((await request(`${server.url}/api/config`)).text)
  assert.equal(config.config.limits.maxConcurrentRequests, 2)

  writeFileSync(configPath, "{not valid json")
  overview = JSON.parse((await request(`${server.url}/api/overview`)).text)
  assert.deepEqual(overview.aliases, { a: "openai/first" })
  assert.match(overview.configFile.error, /Invalid JSON/)
  const doctor = JSON.parse((await request(`${server.url}/api/doctor`)).text)
  const configCheck = doctor.checks.find((check) => check.id === "config")
  assert.equal(configCheck.status, "warn")
  assert.match(configCheck.message, /Config file error/)
  config = JSON.parse((await request(`${server.url}/api/config`)).text)
  assert.equal(config.config.limits.maxConcurrentRequests, 2)
  assert.match(config.error, /Invalid JSON/)

  writeFileSync(configPath, JSON.stringify({ aliases: { bb: "openai/first" }, limits: { maxConcurrentRequests: 5 } }))
  writeFileSync(passthroughPath, JSON.stringify({ baseUrl: "https://two.example/v1", prefix: "two/" }))
  overview = JSON.parse((await request(`${server.url}/api/overview`)).text)
  assert.deepEqual(overview.aliases, { bb: "openai/first" })
  assert.equal(overview.passthrough.prefix, "two/")
  assert.equal(overview.configFile.error, null)
  config = JSON.parse((await request(`${server.url}/api/config`)).text)
  assert.equal(config.config.limits.maxConcurrentRequests, 5)
})

test("PUT /api/config validates, writes atomically, preserves secrets, and hot-reloads", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "llm-proxy-save-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const configPath = join(dir, "nested", "llm-proxy.json")
  const server = await startServer(createMockClient(), {
    OPENCODE_LLM_PROXY_CONFIG: configPath,
    OPENCODE_LLM_PROXY_TOKEN: "admin-token",
  })
  t.after(server.close)
  const auth = { authorization: "Bearer admin-token" }

  let config = JSON.parse((await request(`${server.url}/api/config`, { headers: auth })).text)
  assert.equal(config.exists, false)
  assert.equal(config.passthrough.enabled, false)
  assert.equal(config.passthrough.source, "file")
  assert.equal(config.passthrough.exists, false)

  const invalid = await request(`${server.url}/api/config`, {
    method: "PUT",
    headers: auth,
    body: { config: { limits: { maxConcurrentRequests: 0 } } },
  })
  assert.equal(invalid.status, 400)
  assert.match(JSON.parse(invalid.text).error.message, /limits\.maxConcurrentRequests/)
  assert.equal(existsSync(configPath), false)

  const saved = await request(`${server.url}/api/config`, {
    method: "PUT",
    headers: auth,
    body: {
      config: {
        server: { host: "127.0.0.1", port: 4010 },
        limits: { maxConcurrentRequests: 4, keepSessions: true },
        cors: { origins: ["http://one.example"], allowPrivateNetwork: false },
        aliases: { fast: "openai/first" },
        metrics: { enabled: true },
        remoteMedia: { enabled: false },
      },
      passthrough: {
        baseUrl: "https://up.example/v1",
        prefix: "u/",
        unprefixed: false,
        authHeader: "",
        apiKey: "new-secret",
      },
    },
  })
  assert.equal(saved.status, 200)
  assert.doesNotMatch(saved.text, /new-secret/)
  const savedConfig = JSON.parse(saved.text)
  assert.equal(savedConfig.config.limits.maxConcurrentRequests, 4)
  assert.equal(savedConfig.config.limits.keepSessions, true)
  assert.deepEqual(savedConfig.config.aliases, { fast: "openai/first" })
  assert.equal(savedConfig.config.metrics.enabled, true)
  assert.deepEqual(savedConfig.config.cors.origins, ["http://one.example"])
  assert.equal(savedConfig.passthrough.enabled, true)
  assert.equal(savedConfig.passthrough.source, "unified")
  assert.equal(savedConfig.passthrough.path, configPath)
  assert.equal(savedConfig.passthrough.apiKeyConfigured, true)
  assert.equal(savedConfig.passthrough.prefix, "u/")
  assert.equal(existsSync(configPath), true)
  assert.equal(statSync(configPath).mode & 0o777, 0o600)
  let disk = JSON.parse(readFileSync(configPath, "utf8"))
  assert.equal(disk.passthrough.apiKey, "new-secret")
  assert.equal(disk.limits.maxConcurrentRequests, 4)

  const overview = JSON.parse((await request(`${server.url}/api/overview`, { headers: auth })).text)
  assert.equal(overview.metrics.enabled, true)
  assert.deepEqual(overview.aliases, { fast: "openai/first" })
  assert.equal(overview.passthrough.prefix, "u/")
  assert.equal(overview.passthrough.apiKeyConfigured, true)
  assert.equal(overview.configFile.error, null)

  const withoutKey = await request(`${server.url}/api/config`, {
    method: "PUT",
    headers: auth,
    body: {
      config: {
        server: { host: "127.0.0.1", port: 4010 },
        limits: { maxConcurrentRequests: 4, keepSessions: true },
        cors: { origins: ["http://one.example"], allowPrivateNetwork: false },
        aliases: { fast: "openai/first" },
        metrics: { enabled: true },
        remoteMedia: { enabled: false },
      },
      passthrough: { baseUrl: "https://up.example/v1", prefix: "v/", unprefixed: false, authHeader: "" },
    },
  })
  assert.equal(withoutKey.status, 200)
  const preserved = JSON.parse(withoutKey.text)
  assert.equal(preserved.passthrough.prefix, "v/")
  assert.equal(preserved.passthrough.apiKeyConfigured, true)
  disk = JSON.parse(readFileSync(configPath, "utf8"))
  assert.equal(disk.passthrough.apiKey, "new-secret")

  const invalidAlias = await request(`${server.url}/api/config`, {
    method: "PUT",
    headers: auth,
    body: { config: { aliases: { broken: [] } } },
  })
  assert.equal(invalidAlias.status, 400)
  assert.match(JSON.parse(invalidAlias.text).error.message, /aliases/)
  assert.equal(JSON.parse(readFileSync(configPath, "utf8")).limits.maxConcurrentRequests, 4)

  const cleared = await request(`${server.url}/api/config`, {
    method: "PUT",
    headers: auth,
    body: {
      config: { aliases: { fast: "openai/first" } },
      passthrough: { baseUrl: "https://up.example/v1", prefix: "v/", unprefixed: false, authHeader: "", clearApiKey: true },
    },
  })
  assert.equal(cleared.status, 200)
  assert.equal(JSON.parse(cleared.text).passthrough.apiKeyConfigured, false)
  disk = JSON.parse(readFileSync(configPath, "utf8"))
  assert.equal(Object.hasOwn(disk.passthrough, "apiKey"), false)

  const disabled = await request(`${server.url}/api/config`, {
    method: "PUT",
    headers: auth,
    body: { config: { aliases: { fast: "openai/first" } }, passthrough: null },
  })
  assert.equal(disabled.status, 200)
  const disabledConfig = JSON.parse(disabled.text)
  assert.equal(disabledConfig.passthrough.enabled, false)
  assert.equal(disabledConfig.passthrough.error, null)
  assert.equal(JSON.parse(readFileSync(configPath, "utf8")).passthrough, null)
})

test("config API redacts hidden upstream URL parts and preserves them when unchanged", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "llm-proxy-redact-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const configPath = join(dir, "llm-proxy.json")
  writeFileSync(configPath, JSON.stringify({
    passthrough: {
      baseUrl: "https://user:pass@upstream.example/v1?api_key=leak#frag",
      prefix: "up/",
      apiKey: "upstream-secret",
    },
  }))

  const server = await startServer(createMockClient(), { OPENCODE_LLM_PROXY_CONFIG: configPath })
  t.after(server.close)

  const configResponse = await request(`${server.url}/api/config`)
  assert.equal(configResponse.status, 200)
  assert.doesNotMatch(configResponse.text, /user:pass|api_key=leak|upstream-secret|frag/)
  const config = JSON.parse(configResponse.text)
  assert.equal(config.passthrough.baseUrl, "https://upstream.example/v1")
  assert.equal(config.passthrough.redactedBaseUrl, "https://upstream.example/v1")
  assert.equal(config.passthrough.baseUrlRedacted, true)
  assert.equal(config.passthrough.apiKeyConfigured, true)
  assert.doesNotMatch((await request(`${server.url}/api/overview`)).text, /user:pass|api_key=leak|upstream-secret/)
  assert.doesNotMatch((await request(`${server.url}/api/doctor`)).text, /user:pass|api_key=leak|upstream-secret/)

  const saved = await request(`${server.url}/api/config`, {
    method: "PUT",
    body: {
      config: { limits: { maxConcurrentRequests: 7 } },
      passthrough: {
        baseUrl: config.passthrough.baseUrl,
        prefix: "up/",
        unprefixed: false,
        authHeader: "",
      },
    },
  })
  assert.equal(saved.status, 200)
  assert.doesNotMatch(saved.text, /user:pass|api_key=leak|upstream-secret/)
  let disk = JSON.parse(readFileSync(configPath, "utf8"))
  assert.equal(disk.passthrough.baseUrl, "https://user:pass@upstream.example/v1?api_key=leak#frag")
  assert.equal(disk.passthrough.apiKey, "upstream-secret")
  assert.equal(disk.limits.maxConcurrentRequests, 7)

  const replaced = await request(`${server.url}/api/config`, {
    method: "PUT",
    body: {
      config: { limits: { maxConcurrentRequests: 7 } },
      passthrough: {
        baseUrl: "https://new.example/v1",
        prefix: "up/",
        unprefixed: false,
        authHeader: "",
      },
    },
  })
  assert.equal(replaced.status, 200)
  const replacedConfig = JSON.parse(replaced.text)
  assert.equal(replacedConfig.passthrough.baseUrl, "https://new.example/v1")
  assert.equal(replacedConfig.passthrough.baseUrlRedacted, false)
  disk = JSON.parse(readFileSync(configPath, "utf8"))
  assert.equal(disk.passthrough.baseUrl, "https://new.example/v1")
})

test("PUT /api/config refuses to overwrite a config file that is currently invalid JSON", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "llm-proxy-invalid-save-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const configPath = join(dir, "llm-proxy.json")
  writeFileSync(configPath, JSON.stringify({ limits: { maxConcurrentRequests: 2 }, tokens: ["keep-me"] }))

  const server = await startServer(createMockClient(), { OPENCODE_LLM_PROXY_CONFIG: configPath })
  t.after(server.close)
  const auth = { authorization: "Bearer keep-me" }
  assert.equal((await request(`${server.url}/api/config`, { headers: auth })).status, 200)

  writeFileSync(configPath, "{broken")
  const saved = await request(`${server.url}/api/config`, {
    method: "PUT",
    headers: auth,
    body: { config: { limits: { maxConcurrentRequests: 3 } } },
  })
  assert.equal(saved.status, 400)
  assert.match(JSON.parse(saved.text).error.message, /invalid JSON and was not overwritten/)
  assert.equal(readFileSync(configPath, "utf8"), "{broken")
})

test("PUT /api/config writes passthrough into the legacy file when it is the active source and preserves its key", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "llm-proxy-legacy-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  process.env.HOME = dir
  const legacyPath = join(dir, ".config", "opencode", "llm-proxy-passthrough.json")
  const configPath = join(dir, "llm-proxy.json")
  mkdirSync(join(dir, ".config", "opencode"), { recursive: true })
  writeFileSync(legacyPath, JSON.stringify({ baseUrl: "https://legacy.example/v1", prefix: "old/", apiKey: "legacy-secret" }))

  const server = await startServer(createMockClient(), { OPENCODE_LLM_PROXY_CONFIG: configPath })
  t.after(server.close)

  let config = JSON.parse((await request(`${server.url}/api/config`)).text)
  assert.equal(config.passthrough.source, "file")
  assert.equal(config.passthrough.path, legacyPath)
  assert.equal(config.passthrough.enabled, true)
  assert.equal(config.passthrough.apiKeyConfigured, true)
  assert.doesNotMatch(JSON.stringify(config), /legacy-secret/)

  const saved = await request(`${server.url}/api/config`, {
    method: "PUT",
    body: {
      config: { limits: { maxConcurrentRequests: 6 } },
      passthrough: { baseUrl: "https://legacy.example/v1", prefix: "new/", unprefixed: true, authHeader: "" },
    },
  })
  assert.equal(saved.status, 200)
  const savedConfig = JSON.parse(saved.text)
  assert.equal(savedConfig.passthrough.source, "file")
  assert.equal(savedConfig.passthrough.path, legacyPath)
  assert.equal(savedConfig.passthrough.prefix, "new/")
  assert.equal(savedConfig.passthrough.unprefixed, true)
  assert.equal(savedConfig.passthrough.apiKeyConfigured, true)
  const legacy = JSON.parse(readFileSync(legacyPath, "utf8"))
  assert.equal(legacy.apiKey, "legacy-secret")
  assert.equal(legacy.prefix, "new/")
  assert.equal(legacy.unprefixed, true)
  assert.equal(JSON.parse(readFileSync(configPath, "utf8")).limits.maxConcurrentRequests, 6)

  const removed = await request(`${server.url}/api/config`, {
    method: "PUT",
    body: { config: { limits: { maxConcurrentRequests: 6 } }, passthrough: null },
  })
  assert.equal(removed.status, 200)
  assert.equal(JSON.parse(removed.text).passthrough.enabled, false)
  assert.equal(existsSync(legacyPath), false)
})
