import { fileURLToPath } from "node:url"
import { Buffer } from "node:buffer"
import { timingSafeEqual } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import {
  adaptAnthropic,
  adaptGemini,
  adaptOpenAIChat,
  adaptOpenAIResponses,
  renderOpenCodePrompt,
} from "./canonical-messages.js"
import { getMetrics } from "./metrics.js"
import { MediaError, prepareMedia } from "./remote-media.js"
import { capMaxTokens, createV2Backend } from "./opencode-v2.js"
import { DASHBOARD_HTML } from "./dashboard.js"

const STATE_KEY = "__opencodeOpenAIProxyState"
const BRIDGE_SCRIPT_PATH = fileURLToPath(new URL("./mcp-tool-bridge.js", import.meta.url))

function getState() {
  if (!globalThis[STATE_KEY]) {
    globalThis[STATE_KEY] = { started: false }
  }
  return globalThis[STATE_KEY]
}

function readProxyVersion() {
  for (const relative of ["./package.json", "../package.json"]) {
    try {
      return JSON.parse(readFileSync(new URL(relative, import.meta.url), "utf8")).version ?? "unknown"
    } catch {
      // Try the next location; the bundled file lives under dist/.
    }
  }
  return "unknown"
}

const PROXY_VERSION = readProxyVersion()

function isLoopbackHost(hostname) {
  const normalizedHost = String(hostname ?? "").replace(/^\[|\]$/g, "")
  return normalizedHost === "localhost" || normalizedHost === "::1" || normalizedHost.startsWith("127.") || normalizedHost.startsWith("::ffff:127.")
}

const DEFAULTS = Object.freeze({
  requestTimeoutMs: 120000,
  // Coding agents routinely send whole-session compaction prompts above 1 MiB.
  // Keep a bounded default, but do not reject an otherwise valid request at
  // the old 1 MiB mark. Override with OPENCODE_LLM_PROXY_MAX_REQUEST_BYTES.
  maxRequestBytes: 32 * 1024 * 1024,
  maxConcurrentRequests: 8,
  maxQueuedRequests: 32,
  bridgeAcquireTimeoutMs: 10000,
  bridgeMaxQueue: 32,
})

// Bun.serve() closes any connection that has not written a byte for `idleTimeout` seconds
// (default 10, maximum 255, 0 = disabled). A non-streaming completion - or a stream that pauses
// while the model thinks or a tool runs - easily exceeds 10 s, and clients then fail with
// "The socket connection was closed unexpectedly". Derive the idle timeout from the request
// timeout so a request can never be cut off by the socket before its own deadline.
export const BUN_MAX_IDLE_TIMEOUT_SECONDS = 255

export function resolveIdleTimeoutSeconds(config) {
  if (config.idleTimeoutSeconds !== undefined) return config.idleTimeoutSeconds
  const needed = Math.ceil(config.requestTimeoutMs / 1000) + 5
  // Bun cannot express anything above 255 s, so disable the idle timer; the per-request
  // timeout (OPENCODE_LLM_PROXY_REQUEST_TIMEOUT_MS) still bounds every request.
  return needed > BUN_MAX_IDLE_TIMEOUT_SECONDS ? 0 : needed
}

class ProxyError extends Error {
  constructor(message, status = 500, code = "server_error") {
    super(message)
    this.name = "ProxyError"
    this.status = status
    this.code = code
  }
}

function integerEnv(name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}, env = process.env) {
  const raw = env[name]
  if (raw === undefined || raw.trim() === "") return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ProxyError(`${name} must be an integer between ${min} and ${max}.`, 500, "invalid_config")
  }
  return value
}

function jsonArrayEnv(name, env = process.env) {
  const raw = env[name]
  if (!raw?.trim()) return []
  try {
    const value = JSON.parse(raw)
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim())) throw new Error()
    return value.map((entry) => entry.trim())
  } catch {
    throw new ProxyError(`${name} must be a JSON array of non-empty strings.`, 500, "invalid_config")
  }
}

function objectEnv(name, env = process.env) {
  const raw = env[name]
  if (!raw?.trim()) return {}
  try {
    const value = JSON.parse(raw)
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error()
    return value
  } catch {
    throw new ProxyError(`${name} must be a JSON object.`, 500, "invalid_config")
  }
}

function booleanEnv(name, fallback = false, env = process.env) {
  const raw = env[name]
  if (raw === undefined || raw.trim() === "") return fallback
  if (raw === "true") return true
  if (raw === "false") return false
  throw new ProxyError(`${name} must be 'true' or 'false'.`, 500, "invalid_config")
}

function snapshotConfigEnv(env = process.env) {
  const snapshot = {}
  for (const [name, value] of Object.entries(env)) {
    if ((name.startsWith("OPENCODE_LLM_PROXY_") || name === "HOME" || name === "USERPROFILE") && value !== undefined) {
      snapshot[name] = value
    }
  }
  return snapshot
}

const CONFIG_FILE_SECTIONS = {
  server: new Set(["host", "port"]),
  limits: new Set([
    "requestTimeoutMs",
    "idleTimeoutSeconds",
    "maxRequestBytes",
    "maxConcurrentRequests",
    "maxQueuedRequests",
    "bridgeAcquireTimeoutMs",
    "bridgeMaxQueue",
    "deleteTimeoutMs",
    "keepSessions",
  ]),
  cors: new Set(["origins", "allowPrivateNetwork"]),
  metrics: new Set(["enabled"]),
  remoteMedia: new Set(["enabled", "allowedSchemes", "maxBytes", "maxItems", "maxTotalItems", "maxRedirects", "timeoutMs"]),
  passthrough: new Set(["baseUrl", "prefix", "unprefixed", "apiKey", "authHeader"]),
}
const CONFIG_FILE_KEYS = new Set(["$schema", "server", "tokens", "limits", "cors", "aliases", "metrics", "remoteMedia", "passthrough"])

function homeFromEnv(env) {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
}

function unifiedConfigPath(env = process.env) {
  return env.OPENCODE_LLM_PROXY_CONFIG?.trim() || join(homeFromEnv(env), ".config", "opencode", "llm-proxy.json")
}

function defaultPassthroughConfigPath(env = process.env) {
  return env.OPENCODE_LLM_PROXY_PASSTHROUGH_CONFIG?.trim()
    || join(homeFromEnv(env), ".config", "opencode", "llm-proxy-passthrough.json")
}

function configSection(value, name) {
  if (value === undefined) return {}
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ProxyError(`${name} must be a JSON object.`, 500, "invalid_config")
  }
  return value
}

function checkConfigKeys(section, name) {
  const allowed = CONFIG_FILE_SECTIONS[name]
  if (!allowed) return
  for (const key of Object.keys(section)) {
    if (!allowed.has(key)) throw new ProxyError(`Unknown config field '${name}.${key}'.`, 500, "invalid_config")
  }
}

function configInt(value, name, fallback, min, max) {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ProxyError(`${name} must be an integer between ${min} and ${max}.`, 500, "invalid_config")
  }
  return value
}

function configOptionalInt(value, name, min, max) {
  if (value === undefined) return undefined
  return configInt(value, name, 0, min, max)
}

function configBool(value, name, fallback = false) {
  if (value === undefined) return fallback
  if (typeof value !== "boolean") throw new ProxyError(`${name} must be true or false.`, 500, "invalid_config")
  return value
}

function configString(value, name, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== "string" || value.trim() === "") {
    throw new ProxyError(`${name} must be a non-empty string.`, 500, "invalid_config")
  }
  return value.trim()
}

function configStringList(value, name, fallback) {
  if (value === undefined) return [...fallback]
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim())) {
    throw new ProxyError(`${name} must be an array of non-empty strings.`, 500, "invalid_config")
  }
  return value.map((entry) => entry.trim())
}

function parsePassthroughObject(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { config: null, error: "passthrough must be a JSON object" }
  }
  if (typeof parsed.baseUrl !== "string" || parsed.baseUrl.trim() === "") return { config: null, error: "baseUrl is required" }
  let url
  try {
    url = new URL(parsed.baseUrl)
  } catch {
    return { config: null, error: "baseUrl must be a valid URL" }
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { config: null, error: "baseUrl must use http or https" }
  const prefix = typeof parsed.prefix === "string" ? parsed.prefix : ""
  const unprefixed = parsed.unprefixed === true
  // An empty prefix with unprefixed discovery disabled would make every
  // request read and replay its body for no reason.
  if (!prefix && !unprefixed) return { config: null, error: "prefix or unprefixed must be set" }
  const apiKey = typeof parsed.apiKey === "string" && parsed.apiKey.trim() !== ""
    ? parsed.apiKey
    : undefined
  const authHeader = typeof parsed.authHeader === "string" && parsed.authHeader.trim() !== ""
    ? parsed.authHeader.trim().toLowerCase()
    : "authorization"
  if (RESERVED_AUTH_HEADERS.has(authHeader)) return { config: null, error: "authHeader cannot be a reserved framing or hop-by-hop header" }
  // Reject an invalid header name or value at load time instead of failing a
  // request: Headers rejects both, so a key with a newline cannot slip in.
  try {
    new Headers({ [authHeader]: apiKey ?? "probe" })
  } catch {
    return { config: null, error: "apiKey or authHeader is not a valid HTTP header" }
  }
  return {
    config: {
      prefix,
      baseUrl: parsed.baseUrl.replace(/\/+$/, ""),
      unprefixed,
      apiKey,
      authHeader,
    },
    error: null,
  }
}

function normalizeConfigFile(doc) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new ProxyError("Config file must be a JSON object.", 500, "invalid_config")
  }
  for (const key of Object.keys(doc)) {
    if (!CONFIG_FILE_KEYS.has(key)) throw new ProxyError(`Unknown config field '${key}'.`, 500, "invalid_config")
  }

  const server = configSection(doc.server, "server")
  checkConfigKeys(server, "server")
  const host = configString(server.host, "server.host", "127.0.0.1")
  if (host.includes("/") || /\s/.test(host)) throw new ProxyError("server.host must be a hostname or IP address.", 500, "invalid_config")
  const port = configInt(server.port, "server.port", 4010, 1, 65535)

  let tokens = []
  if (doc.tokens !== undefined) {
    if (!Array.isArray(doc.tokens) || doc.tokens.some((token) => typeof token !== "string" || !token.trim())) {
      throw new ProxyError("tokens must be an array of non-empty strings.", 500, "invalid_config")
    }
    tokens = [...new Set(doc.tokens.map((token) => token.trim()))]
  }

  const limits = configSection(doc.limits, "limits")
  checkConfigKeys(limits, "limits")
  const normalizedLimits = {
    requestTimeoutMs: configInt(limits.requestTimeoutMs, "limits.requestTimeoutMs", DEFAULTS.requestTimeoutMs, 1, 3600000),
    idleTimeoutSeconds: configOptionalInt(limits.idleTimeoutSeconds, "limits.idleTimeoutSeconds", 0, BUN_MAX_IDLE_TIMEOUT_SECONDS),
    maxRequestBytes: configInt(limits.maxRequestBytes, "limits.maxRequestBytes", DEFAULTS.maxRequestBytes, 1, 100 * 1024 * 1024),
    maxConcurrentRequests: configInt(limits.maxConcurrentRequests, "limits.maxConcurrentRequests", DEFAULTS.maxConcurrentRequests, 1, 1000),
    maxQueuedRequests: configInt(limits.maxQueuedRequests, "limits.maxQueuedRequests", DEFAULTS.maxQueuedRequests, 0, 10000),
    bridgeAcquireTimeoutMs: configInt(limits.bridgeAcquireTimeoutMs, "limits.bridgeAcquireTimeoutMs", DEFAULTS.bridgeAcquireTimeoutMs, 1, 3600000),
    bridgeMaxQueue: configInt(limits.bridgeMaxQueue, "limits.bridgeMaxQueue", DEFAULTS.bridgeMaxQueue, 0, 10000),
    deleteTimeoutMs: configInt(limits.deleteTimeoutMs, "limits.deleteTimeoutMs", 5000, 100, 60000),
    keepSessions: configBool(limits.keepSessions, "limits.keepSessions", false),
  }

  const cors = configSection(doc.cors, "cors")
  checkConfigKeys(cors, "cors")
  const corsOrigins = configStringList(cors.origins, "cors.origins", [])
  const allowPrivateNetwork = configBool(cors.allowPrivateNetwork, "cors.allowPrivateNetwork", false)

  let aliases = {}
  if (doc.aliases !== undefined) {
    const issues = validateModelAliases(doc.aliases)
    if (issues.length > 0) throw new ProxyError(`aliases: ${issues.join("; ")}`, 500, "invalid_config")
    aliases = { ...doc.aliases }
  }

  const metrics = configSection(doc.metrics, "metrics")
  checkConfigKeys(metrics, "metrics")
  const metricsEnabled = configBool(metrics.enabled, "metrics.enabled", false)

  const remote = configSection(doc.remoteMedia, "remoteMedia")
  checkConfigKeys(remote, "remoteMedia")
  const remoteMedia = {
    enabled: configBool(remote.enabled, "remoteMedia.enabled", false),
    allowedSchemes: configStringList(remote.allowedSchemes, "remoteMedia.allowedSchemes", ["https"]),
    maxBytes: configInt(remote.maxBytes, "remoteMedia.maxBytes", 1024 * 1024, 1, 100 * 1024 * 1024),
    maxItems: configInt(remote.maxItems, "remoteMedia.maxItems", 4, 0, 10000),
    maxTotalItems: configInt(remote.maxTotalItems, "remoteMedia.maxTotalItems", 64, 1, 10000),
    maxRedirects: configInt(remote.maxRedirects, "remoteMedia.maxRedirects", 3, 0, 100),
    timeoutMs: configInt(remote.timeoutMs, "remoteMedia.timeoutMs", 10000, 1, 3600000),
  }

  let passthrough = null
  const passthroughDefined = Object.hasOwn(doc, "passthrough")
  if (passthroughDefined && doc.passthrough !== null) {
    const section = configSection(doc.passthrough, "passthrough")
    checkConfigKeys(section, "passthrough")
    const parsed = parsePassthroughObject(section)
    if (parsed.error) throw new ProxyError(`passthrough: ${parsed.error}`, 500, "invalid_config")
    passthrough = parsed.config
  }

  return {
    server: { host, port },
    tokens,
    limits: normalizedLimits,
    corsOrigins,
    allowPrivateNetwork,
    aliases,
    metricsEnabled,
    remoteMedia,
    passthroughDefined,
    passthrough,
  }
}

let unifiedConfigCache = null

function inspectUnifiedConfigFile(env = process.env) {
  const path = unifiedConfigPath(env)
  let stat
  try {
    stat = statSync(path)
  } catch (error) {
    if (error?.code === "ENOENT") {
      const missing = { path, exists: false, mtimeMs: null, size: 0, ino: null, raw: null, fileConfig: null, error: null }
      unifiedConfigCache = missing
      return missing
    }
    return {
      path,
      exists: true,
      mtimeMs: null,
      size: 0,
      ino: null,
      raw: null,
      fileConfig: null,
      error: `Cannot read config file: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (unifiedConfigCache
    && unifiedConfigCache.exists
    && unifiedConfigCache.path === path
    && unifiedConfigCache.mtimeMs === stat.mtimeMs
    && unifiedConfigCache.size === stat.size
    && unifiedConfigCache.ino === stat.ino) {
    return unifiedConfigCache
  }
  let raw = null
  let fileConfig
  let error = null
  try {
    raw = readFileSync(path, "utf8")
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (parseError) {
      throw new ProxyError(`Invalid JSON: ${parseError instanceof Error ? parseError.message : String(parseError)}`, 500, "invalid_config")
    }
    fileConfig = normalizeConfigFile(parsed)
  } catch (readError) {
    error = readError instanceof Error ? readError.message : String(readError)
    fileConfig = null
  }
  unifiedConfigCache = { path, exists: true, mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, raw, fileConfig, error }
  return unifiedConfigCache
}

function loadConfig(env = process.env) {
  const fileInfo = inspectUnifiedConfigFile(env)
  const file = fileInfo.fileConfig
  const legacyToken = env.OPENCODE_LLM_PROXY_TOKEN?.trim()
  const configuredOrigin = env.OPENCODE_LLM_PROXY_CORS_ORIGIN?.trim()
  const envOriginsSet = Boolean(env.OPENCODE_LLM_PROXY_CORS_ORIGINS?.trim()) || Boolean(configuredOrigin)
  const origins = envOriginsSet ? jsonArrayEnv("OPENCODE_LLM_PROXY_CORS_ORIGINS", env) : [...(file?.corsOrigins ?? [])]
  if (configuredOrigin) origins.push(configuredOrigin)
  const flagEnvOr = (name, fallback) => {
    const raw = env[name]
    if (raw === undefined) return fallback
    return raw === "true"
  }
  const serverHost = env.OPENCODE_LLM_PROXY_HOST?.trim() || file?.server.host || "127.0.0.1"
  const serverPort = env.OPENCODE_LLM_PROXY_PORT?.trim()
    ? integerEnv("OPENCODE_LLM_PROXY_PORT", 4010, { min: 1, max: 65535 }, env)
    : (file?.server.port ?? 4010)
  const maxRequestBytes = integerEnv(
    "OPENCODE_LLM_PROXY_MAX_REQUEST_BYTES",
    file?.limits.maxRequestBytes ?? DEFAULTS.maxRequestBytes,
    { min: 1, max: 100 * 1024 * 1024 },
    env,
  )
  const idleTimeoutSeconds = env.OPENCODE_LLM_PROXY_IDLE_TIMEOUT_SECONDS?.trim()
    ? integerEnv("OPENCODE_LLM_PROXY_IDLE_TIMEOUT_SECONDS", 0, { min: 0, max: BUN_MAX_IDLE_TIMEOUT_SECONDS }, env)
    : file?.limits.idleTimeoutSeconds
  return {
    server: { host: serverHost, port: serverPort },
    tokens: [...new Set([legacyToken, ...jsonArrayEnv("OPENCODE_LLM_PROXY_TOKENS", env), ...(file?.tokens ?? [])].filter(Boolean))],
    corsOrigins: [...new Set(origins)],
    allowPrivateNetwork: flagEnvOr("OPENCODE_LLM_PROXY_ALLOW_PRIVATE_NETWORK", file?.allowPrivateNetwork ?? false),
    requestTimeoutMs: integerEnv("OPENCODE_LLM_PROXY_REQUEST_TIMEOUT_MS", file?.limits.requestTimeoutMs ?? DEFAULTS.requestTimeoutMs, { min: 1, max: 3600000 }, env),
    idleTimeoutSeconds,
    maxRequestBytes,
    maxConcurrentRequests: integerEnv("OPENCODE_LLM_PROXY_MAX_CONCURRENT_REQUESTS", file?.limits.maxConcurrentRequests ?? DEFAULTS.maxConcurrentRequests, { min: 1, max: 1000 }, env),
    maxQueuedRequests: integerEnv("OPENCODE_LLM_PROXY_MAX_QUEUED_REQUESTS", file?.limits.maxQueuedRequests ?? DEFAULTS.maxQueuedRequests, { min: 0, max: 10000 }, env),
    bridgeAcquireTimeoutMs: integerEnv("OPENCODE_LLM_PROXY_TOOL_BRIDGE_ACQUIRE_TIMEOUT_MS", file?.limits.bridgeAcquireTimeoutMs ?? DEFAULTS.bridgeAcquireTimeoutMs, { min: 1, max: 3600000 }, env),
    bridgeMaxQueue: integerEnv("OPENCODE_LLM_PROXY_TOOL_BRIDGE_MAX_QUEUE", file?.limits.bridgeMaxQueue ?? DEFAULTS.bridgeMaxQueue, { min: 0, max: 10000 }, env),
    deleteTimeoutMs: integerEnv("OPENCODE_LLM_PROXY_DELETE_TIMEOUT_MS", file?.limits.deleteTimeoutMs ?? 5000, { min: 100, max: 60000 }, env),
    keepSessions: flagEnvOr("OPENCODE_LLM_PROXY_KEEP_SESSIONS", file?.limits.keepSessions ?? false),
    aliases: env.OPENCODE_LLM_PROXY_MODEL_ALIASES?.trim()
      ? objectEnv("OPENCODE_LLM_PROXY_MODEL_ALIASES", env)
      : (file?.aliases ?? {}),
    metricsEnabled: booleanEnv("OPENCODE_LLM_PROXY_METRICS_ENABLED", file?.metricsEnabled ?? false, env),
    remoteMedia: {
      enabled: booleanEnv("OPENCODE_LLM_PROXY_REMOTE_MEDIA_ENABLED", file?.remoteMedia.enabled ?? false, env),
      allowedSchemes: env.OPENCODE_LLM_PROXY_REMOTE_MEDIA_ALLOWED_SCHEMES?.trim()
        ? jsonArrayEnv("OPENCODE_LLM_PROXY_REMOTE_MEDIA_ALLOWED_SCHEMES", env)
        : [...(file?.remoteMedia.allowedSchemes ?? ["https"])],
      // Keep the media download budget independent: raising the JSON body cap
      // must not silently raise how much the proxy will fetch from remote URLs.
      maxBytes: integerEnv("OPENCODE_LLM_PROXY_REMOTE_MEDIA_MAX_BYTES", file?.remoteMedia.maxBytes ?? 1024 * 1024, { min: 1, max: 100 * 1024 * 1024 }, env),
      maxItems: integerEnv("OPENCODE_LLM_PROXY_REMOTE_MEDIA_MAX_ITEMS", file?.remoteMedia.maxItems ?? 4, { min: 0, max: 10000 }, env),
      maxTotalItems: integerEnv("OPENCODE_LLM_PROXY_MAX_MEDIA_ITEMS", file?.remoteMedia.maxTotalItems ?? 64, { min: 1, max: 10000 }, env),
      maxRedirects: integerEnv("OPENCODE_LLM_PROXY_REMOTE_MEDIA_MAX_REDIRECTS", file?.remoteMedia.maxRedirects ?? 3, { min: 0, max: 100 }, env),
      timeoutMs: integerEnv("OPENCODE_LLM_PROXY_REMOTE_MEDIA_TIMEOUT_MS", file?.remoteMedia.timeoutMs ?? 10000, { min: 1, max: 3600000 }, env),
    },
  }
}

const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]

// An authHeader names the header that carries the upstream credential. Setting
// a framing or hop-by-hop header there would corrupt the request, so reject
// those at load time instead of failing every forwarded call.
const RESERVED_AUTH_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  "host",
  "content-length",
  "content-type",
])

// Optional direct-upstream passthrough. The config file is local and is never
// committed: it names an upstream base URL and an optional model prefix.
// Requests whose model matches are forwarded verbatim (minus the prefix), with
// no OpenCode session and no tool bridge, so streaming, tools, and large bodies
// behave exactly like the upstream API.
function inspectPassthroughConfig(env = process.env) {
  const explicitPath = env.OPENCODE_LLM_PROXY_PASSTHROUGH_CONFIG?.trim()
  const unified = inspectUnifiedConfigFile(env)
  if (!explicitPath && unified.fileConfig?.passthroughDefined) {
    return {
      path: unified.path,
      exists: true,
      source: "unified",
      config: unified.fileConfig.passthrough,
      error: null,
    }
  }
  const path = explicitPath || defaultPassthroughConfigPath(env)
  const source = explicitPath ? "env" : "file"
  let raw
  try {
    raw = readFileSync(path, "utf8")
  } catch (error) {
    if (error?.code === "ENOENT") return { path, exists: false, source, config: null, error: null }
    return {
      path,
      exists: true,
      source,
      config: null,
      error: `Cannot read passthrough config: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const fail = (error) => ({ path, exists: true, source, config: null, error })
  try {
    const parsed = JSON.parse(raw)
    const result = parsePassthroughObject(parsed)
    if (result.error) return fail(result.error)
    return { path, exists: true, source, error: null, config: result.config }
  } catch (error) {
    return fail(`Invalid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function upstreamUrlHasHiddenParts(value) {
  if (!value) return false
  try {
    const url = new URL(value)
    return Boolean(url.username || url.password || url.search || url.hash)
  } catch {
    return false
  }
}

function redactUpstreamUrl(value) {
  if (!value) return null
  try {
    const url = new URL(value)
    url.username = ""
    url.password = ""
    url.search = ""
    url.hash = ""
    return url.toString().replace(/\/+$/, "")
  } catch {
    return null
  }
}

function editableUpstreamUrl(value) {
  if (!value) return { value: null, redacted: false }
  if (!upstreamUrlHasHiddenParts(value)) return { value, redacted: false }
  return { value: redactUpstreamUrl(value), redacted: true }
}

function describePassthrough(info) {
  const config = info.config
  return {
    path: info.path,
    source: info.source ?? "file",
    exists: info.exists,
    enabled: Boolean(config),
    error: info.error,
    baseUrl: redactUpstreamUrl(config?.baseUrl),
    prefix: config?.prefix ?? "",
    unprefixed: config?.unprefixed ?? false,
    authHeader: config?.authHeader ?? null,
    apiKeyConfigured: Boolean(config?.apiKey),
  }
}

function validateModelAliases(aliases) {
  if (!isPlainObject(aliases)) return ["aliases must be a JSON object"]
  const issues = []
  for (const [name, value] of Object.entries(aliases)) {
    if (typeof value === "string") {
      if (!value.trim()) issues.push(`alias '${name}' has an empty target`)
      continue
    }
    if (!Array.isArray(value) || value.length === 0 || value.some((target) => typeof target !== "string" || !target.trim())) {
      issues.push(`alias '${name}' must be a model id or a non-empty array of model ids`)
    }
  }
  return issues
}

function writePrivateJsonFile(path, data) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmp, path)
  } catch (error) {
    try {
      unlinkSync(tmp)
    } catch {
      // Best-effort cleanup of the partial file.
    }
    throw error
  }
}

function readRawJsonObject(path, label = "Config file") {
  let raw
  try {
    raw = readFileSync(path, "utf8")
  } catch (error) {
    if (error?.code === "ENOENT") return {}
    throw new ProxyError(`Cannot read ${label.toLowerCase()}: ${error instanceof Error ? error.message : String(error)}`, 400, "invalid_config")
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new ProxyError(`${label} contains invalid JSON and was not overwritten. Fix it manually or delete it first.`, 400, "invalid_config")
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ProxyError(`${label} must contain a JSON object.`, 400, "invalid_config")
  }
  return parsed
}

function configEnvOverrides(env = process.env) {
  const names = [
    "OPENCODE_LLM_PROXY_HOST",
    "OPENCODE_LLM_PROXY_PORT",
    "OPENCODE_LLM_PROXY_TOKEN",
    "OPENCODE_LLM_PROXY_TOKENS",
    "OPENCODE_LLM_PROXY_CORS_ORIGINS",
    "OPENCODE_LLM_PROXY_CORS_ORIGIN",
    "OPENCODE_LLM_PROXY_ALLOW_PRIVATE_NETWORK",
    "OPENCODE_LLM_PROXY_REQUEST_TIMEOUT_MS",
    "OPENCODE_LLM_PROXY_IDLE_TIMEOUT_SECONDS",
    "OPENCODE_LLM_PROXY_MAX_REQUEST_BYTES",
    "OPENCODE_LLM_PROXY_MAX_CONCURRENT_REQUESTS",
    "OPENCODE_LLM_PROXY_MAX_QUEUED_REQUESTS",
    "OPENCODE_LLM_PROXY_TOOL_BRIDGE_ACQUIRE_TIMEOUT_MS",
    "OPENCODE_LLM_PROXY_TOOL_BRIDGE_MAX_QUEUE",
    "OPENCODE_LLM_PROXY_DELETE_TIMEOUT_MS",
    "OPENCODE_LLM_PROXY_KEEP_SESSIONS",
    "OPENCODE_LLM_PROXY_MODEL_ALIASES",
    "OPENCODE_LLM_PROXY_METRICS_ENABLED",
    "OPENCODE_LLM_PROXY_REMOTE_MEDIA_ENABLED",
    "OPENCODE_LLM_PROXY_REMOTE_MEDIA_ALLOWED_SCHEMES",
    "OPENCODE_LLM_PROXY_REMOTE_MEDIA_MAX_BYTES",
    "OPENCODE_LLM_PROXY_REMOTE_MEDIA_MAX_ITEMS",
    "OPENCODE_LLM_PROXY_MAX_MEDIA_ITEMS",
    "OPENCODE_LLM_PROXY_REMOTE_MEDIA_MAX_REDIRECTS",
    "OPENCODE_LLM_PROXY_REMOTE_MEDIA_TIMEOUT_MS",
  ]
  return names.filter((name) => env[name] !== undefined && env[name].trim() !== "")
}

function configSignatureFor(fileInfo, env = process.env) {
  let passthroughPath = env.OPENCODE_LLM_PROXY_PASSTHROUGH_CONFIG?.trim()
  if (!passthroughPath && !fileInfo.fileConfig?.passthroughDefined) passthroughPath = defaultPassthroughConfigPath(env)
  let passthroughSignature = ""
  if (passthroughPath) {
    try {
      const stat = statSync(passthroughPath)
      passthroughSignature = `${passthroughPath}:${stat.mtimeMs}:${stat.size}:${stat.ino}`
    } catch {
      passthroughSignature = `${passthroughPath}:missing`
    }
  }
  const fileSignature = fileInfo.exists
    ? `${fileInfo.path}:${fileInfo.mtimeMs}:${fileInfo.size}:${fileInfo.ino ?? ""}`
    : `${fileInfo.path}:missing`
  return `${fileSignature}|${fileInfo.error ?? ""}|${passthroughSignature}`
}

function applyUpstreamAuth(headers, config) {
  if (!config.apiKey) return headers
  headers.set(
    config.authHeader,
    config.authHeader === "authorization" ? `Bearer ${config.apiKey}` : config.apiKey,
  )
  return headers
}

function stripHopByHop(headers, source) {
  // RFC 9110: a Connection header can list additional hop-by-hop fields.
  for (const token of (source.get("connection") ?? "").split(",")) {
    const name = token.trim().toLowerCase()
    if (name) headers.delete(name)
  }
  for (const name of HOP_BY_HOP_HEADERS) headers.delete(name)
  return headers
}

function passthroughHeaders(request, config) {
  const headers = stripHopByHop(new Headers(request.headers), request.headers)
  headers.delete("host")
  headers.delete("content-length")
  headers.delete("authorization")
  headers.delete("x-api-key")
  headers.delete("anthropic-api-key")
  headers.set("content-type", "application/json")
  return applyUpstreamAuth(headers, config)
}

function commonHeaders(request, config) {
  return {
    "cache-control": "no-store",
    pragma: "no-cache",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
    "x-request-id": request?.headers.get("x-request-id")?.slice(0, 128) || crypto.randomUUID(),
    ...corsHeaders(request, config),
  }
}

function corsHeaders(request, config = loadConfig()) {
  const requestedPrivateNetwork = request?.headers.get("access-control-request-private-network")
  const requestOrigin = request?.headers.get("origin")
  if (!requestOrigin) return {}
  const allowed = config.corsOrigins.includes("*") || config.corsOrigins.includes(requestOrigin)
  if (!allowed) return { vary: "origin, access-control-request-method, access-control-request-headers" }

  const headers = {
    vary: "origin, access-control-request-method, access-control-request-headers",
    "access-control-allow-origin": config.corsOrigins.includes("*") ? "*" : requestOrigin,
    "access-control-allow-headers": "authorization, content-type, x-opencode-provider, x-opencode-variant, x-request-id",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-max-age": "86400",
  }

  if (requestedPrivateNetwork === "true" && config.allowPrivateNetwork) {
    headers["access-control-allow-private-network"] = "true"
  }

  return headers
}

function json(data, status = 200, headers = {}, request, config) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...commonHeaders(request, config ?? loadConfig()),
      ...headers,
    },
  })
}

function text(message, status = 200, request, config) {
  return new Response(message, {
    status,
    headers: commonHeaders(request, config ?? loadConfig()),
  })
}

function dashboardResponse(request, config) {
  return new Response(DASHBOARD_HTML, {
    status: 200,
    headers: {
      ...commonHeaders(request, config),
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    },
  })
}

async function readResponsePreview(response, maxChars = 200000) {
  if (!response.body) return { text: "", truncated: false }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  let truncated = false
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (truncated || !value) continue
      text += decoder.decode(value, { stream: true })
      if (text.length > maxChars) {
        text = text.slice(0, maxChars)
        truncated = true
        await reader.cancel("Replay preview limit reached").catch(() => {})
        break
      }
    }
    if (!truncated) text += decoder.decode()
  } finally {
    reader.releaseLock()
  }
  return { text, truncated }
}

function createRequestLog(capacity = 200) {
  const entries = []
  let nextId = 1
  return {
    start(fields) {
      const entry = { id: nextId++, ...fields }
      entries.push(entry)
      while (entries.length > capacity) entries.shift()
      return entry
    },
    get(id) {
      const entry = entries.find((candidate) => candidate.id === id)
      return entry ? { ...entry } : null
    },
    list(limit) {
      return entries.slice(-limit).reverse().map((entry) => {
        const { body, responsePreview, ...summary } = entry
        return {
          ...summary,
          hasBody: Boolean(body),
          hasResponsePreview: Boolean(responsePreview),
        }
      })
    },
  }
}

function createClientSnippets(origin, authRequired, models) {
  const openaiBase = `${origin}/v1`
  const token = authRequired ? "<YOUR_PROXY_TOKEN>" : "unused"
  const model = models[0]?.id ?? "github-copilot/claude-sonnet-4.6"
  const authCurl = authRequired ? ` \\\n  -H "Authorization: Bearer ${token}"` : ""
  const clients = [
    {
      id: "curl",
      label: "cURL - OpenAI Chat Completions",
      code: `curl ${openaiBase}/chat/completions \\
  -H "Content-Type: application/json"${authCurl} \\
  -d '{
    "model": "${model}",
    "messages": [{"role": "user", "content": "Hello!"}]
  }'`,
    },
    {
      id: "openai-js",
      label: "OpenAI SDK (JS/TS)",
      code: `import OpenAI from "openai"

const client = new OpenAI({
  baseURL: "${openaiBase}",
  apiKey: "${token}",
})

const response = await client.chat.completions.create({
  model: "${model}",
  messages: [{ role: "user", content: "Hello!" }],
})
console.log(response.choices[0].message.content)`,
    },
    {
      id: "openai-python",
      label: "OpenAI SDK (Python)",
      code: `from openai import OpenAI

client = OpenAI(base_url="${openaiBase}", api_key="${token}")

response = client.chat.completions.create(
    model="${model}",
    messages=[{"role": "user", "content": "Hello!"}],
)
print(response.choices[0].message.content)`,
    },
    {
      id: "anthropic-python",
      label: "Anthropic SDK (Python)",
      code: `import anthropic

client = anthropic.Anthropic(
    base_url="${origin}",
    api_key="${token}",
)

message = client.messages.create(
    model="${model}",
    max_tokens=1024,
    messages=[{"role": "user", "content": "Hello!"}],
)
print(message.content[0].text)`,
    },
    {
      id: "gemini-js",
      label: "Google Generative AI SDK (JS/TS)",
      code: `import { GoogleGenerativeAI } from "@google/generative-ai"

const genAI = new GoogleGenerativeAI("${token}", {
  baseUrl: "${origin}",
})

const model = genAI.getGenerativeModel({ model: "${model}" })
const result = await model.generateContent("Hello!")
console.log(result.response.text())`,
    },
    {
      id: "claude-code-env",
      label: "Claude Code environment",
      code: `export ANTHROPIC_BASE_URL="${origin}"
export ANTHROPIC_AUTH_TOKEN="${token}"`,
    },
  ]
  return {
    baseUrl: origin,
    authRequired,
    tokenPlaceholder: token,
    clients,
  }
}

const CAPTURE_BODY_LIMIT_BYTES = 128 * 1024
const CAPTURE_RESPONSE_PREVIEW_CHARS = 8000
const CAPTURE_STREAM_LIMIT_BYTES = 1024 * 1024
const CAPTURE_TOOL_CALL_LIMIT = 32

function requestFormatLabel(pathname) {
  if (pathname === "/v1/chat/completions") return "OpenAI Chat"
  if (pathname === "/v1/responses") return "OpenAI Responses"
  if (pathname === "/v1/messages") return "Anthropic Messages"
  if (pathname.includes("/v1beta/models/")) {
    return pathname.includes(":streamGenerateContent") ? "Gemini (stream)" : "Gemini"
  }
  return null
}

function extractRequestToolNames(body, format) {
  const names = []
  const push = (name) => {
    if (typeof name === "string" && name) names.push(name)
  }
  if (format === "OpenAI Chat" || format === "OpenAI Responses") {
    for (const tool of Array.isArray(body.tools) ? body.tools : []) {
      push(tool?.function?.name ?? tool?.name)
    }
    if (format === "OpenAI Chat" && Array.isArray(body.functions)) {
      for (const fn of body.functions) push(fn?.name)
    }
  } else if (format === "Anthropic Messages") {
    for (const tool of Array.isArray(body.tools) ? body.tools : []) push(tool?.name)
  } else if (typeof format === "string" && format.startsWith("Gemini")) {
    for (const toolset of Array.isArray(body.tools) ? body.tools : []) {
      for (const declaration of Array.isArray(toolset?.functionDeclarations) ? toolset.functionDeclarations : []) {
        push(declaration?.name)
      }
    }
    for (const declaration of Array.isArray(body.functionDeclarations) ? body.functionDeclarations : []) {
      push(declaration?.name)
    }
  }
  return [...new Set(names)].slice(0, 100)
}

function captureRequestPayload(capture, pathname, body, rawText) {
  const entry = capture?.entry
  if (!entry) return
  const format = requestFormatLabel(pathname)
  if (format) entry.format = format
  if (body && typeof body === "object" && !Array.isArray(body)) {
    if (typeof body.model === "string") entry.model = body.model
    if (body.stream === true || body.stream === "true") entry.stream = true
    if (Array.isArray(body.messages)) entry.messageCount = body.messages.length
    else if (Array.isArray(body.input)) entry.messageCount = typeof body.input === "string" ? 1 : body.input.length
    else if (typeof body.input === "string") entry.messageCount = 1
    else if (Array.isArray(body.contents)) entry.messageCount = body.contents.length
    const toolNames = extractRequestToolNames(body, format)
    if (toolNames.length > 0) entry.toolNames = toolNames
  }
  if (pathname.includes(":streamGenerateContent")) entry.stream = true
  if (entry.stream === null || entry.stream === undefined) entry.stream = false
  let text = null
  if (typeof rawText === "string") text = rawText
  else if (body !== undefined) {
    try {
      text = JSON.stringify(body)
    } catch {
      text = null
    }
  }
  if (text !== null) {
    const size = Buffer.byteLength(text, "utf8")
    entry.bodyBytes = size
    if (size <= CAPTURE_BODY_LIMIT_BYTES) {
      entry.body = text
    } else {
      entry.body = null
      entry.bodyTruncated = true
    }
  }
}

function normalizeCapturedToolCall(name, args) {
  let value = args
  if (typeof args === "string") {
    try {
      value = JSON.parse(args)
    } catch {
      value = args
    }
  }
  if (value && typeof value === "object") {
    try {
      const json = JSON.stringify(value)
      if (json.length > 4000) value = `${json.slice(0, 4000)}...`
    } catch {
      value = String(value)
    }
  } else if (typeof value === "string" && value.length > 4000) {
    value = `${value.slice(0, 4000)}...`
  }
  return { name: String(name ?? ""), arguments: value ?? null }
}

function limitCapturedToolCalls(calls) {
  const seen = new Set()
  const result = []
  for (const call of calls) {
    if (!call?.name) continue
    const key = `${call.name}:${JSON.stringify(call.arguments)}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(call)
    if (result.length >= CAPTURE_TOOL_CALL_LIMIT) break
  }
  return result
}

function extractToolCallsFromObject(data) {
  if (!data || typeof data !== "object") return []
  const calls = []
  const push = (name, args) => {
    if (typeof name === "string" && name) calls.push(normalizeCapturedToolCall(name, args))
  }
  if (Array.isArray(data.choices)) {
    for (const choice of data.choices) {
      for (const call of Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : []) {
        push(call?.function?.name ?? call?.name, call?.function?.arguments ?? call?.arguments)
      }
    }
  }
  if (Array.isArray(data.output)) {
    for (const item of data.output) {
      if (item?.type === "function_call") push(item.name, item.arguments)
    }
  }
  if (Array.isArray(data.content)) {
    for (const block of data.content) {
      if (block?.type === "tool_use") push(block.name, block.input)
    }
  }
  if (Array.isArray(data.candidates)) {
    for (const candidate of data.candidates) {
      for (const part of Array.isArray(candidate?.content?.parts) ? candidate.content.parts : []) {
        if (part?.functionCall?.name) push(part.functionCall.name, part.functionCall.args)
      }
    }
  }
  return limitCapturedToolCalls(calls)
}

export function extractToolCallsFromText(text) {
  if (typeof text !== "string" || !text.trim()) return []
  try {
    return extractToolCallsFromObject(JSON.parse(text))
  } catch {
    // Streaming formats (SSE and Gemini NDJSON) are parsed line by line below.
  }
  const calls = []
  const openai = new Map()
  const anthropic = new Map()
  const push = (name, args) => {
    if (typeof name === "string" && name) calls.push(normalizeCapturedToolCall(name, args))
  }
  for (const rawLine of text.split("\n")) {
    let line = rawLine.trim()
    if (!line || line.startsWith("event:")) continue
    if (line.startsWith("data:")) line = line.slice(5).trim()
    if (!line || line === "[DONE]") continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event.type === "content_block_start" && event.content_block?.type === "tool_use") {
      anthropic.set(event.index, { name: event.content_block.name, args: event.content_block.input })
    } else if (event.type === "content_block_delta" && event.delta?.type === "input_json_delta") {
      const current = anthropic.get(event.index)
      if (current) {
        if (typeof current.args !== "string") current.args = ""
        current.args += event.delta.partial_json ?? ""
      }
    } else if (event.type === "content_block_stop") {
      const current = anthropic.get(event.index)
      if (current) {
        push(current.name, current.args)
        anthropic.delete(event.index)
      }
    } else if (event.type === "response.output_item.done" && event.item?.type === "function_call") {
      push(event.item.name, event.item.arguments)
    } else if (event.type === "response.completed" && Array.isArray(event.response?.output)) {
      for (const item of event.response.output) {
        if (item?.type === "function_call") push(item.name, item.arguments)
      }
    } else if (Array.isArray(event.choices)) {
      const delta = event.choices[0]?.delta
      if (Array.isArray(delta?.tool_calls)) {
        for (let index = 0; index < delta.tool_calls.length; index++) {
          const part = delta.tool_calls[index]
          if (!part) continue
          const key = part.index ?? index
          const current = openai.get(key) ?? { name: "", args: "" }
          if (part.function?.name) current.name = part.function.name
          if (typeof part.function?.arguments === "string") current.args += part.function.arguments
          else if (part.function?.arguments && typeof part.function.arguments === "object") current.args = JSON.stringify(part.function.arguments)
          openai.set(key, current)
        }
      }
    } else if (Array.isArray(event.candidates)) {
      for (const candidate of event.candidates) {
        for (const part of Array.isArray(candidate?.content?.parts) ? candidate.content.parts : []) {
          if (part?.functionCall?.name) push(part.functionCall.name, part.functionCall.args)
        }
      }
    }
  }
  for (const current of openai.values()) {
    if (current.name) push(current.name, current.args)
  }
  return limitCapturedToolCalls(calls)
}

function unauthorized(request, config) {
  return json(
    {
      error: {
        message: "Unauthorized",
        type: "invalid_request_error",
      },
    },
    401,
    { "www-authenticate": 'Bearer realm="OpenCode LLM Proxy"' },
    request,
    config,
  )
}

function badRequest(message, status = 400, request, code) {
  return json(
    {
      error: {
        message,
        type: "invalid_request_error",
        ...(code ? { code } : {}),
      },
    },
    status,
    {},
    request,
  )
}

function internalError(message, status = 500, request) {
  return json(
    {
      error: {
        message,
        type: "server_error",
      },
    },
    status,
    {},
    request,
  )
}

function getBearerToken(request) {
  const header = request.headers.get("authorization") ?? ""
  const prefix = "Bearer "
  if (!header.startsWith(prefix)) return undefined
  return header.slice(prefix.length).trim()
}

function tokensEqual(left, right) {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

function isAuthorized(request, config = loadConfig()) {
  if (config.tokens.length === 0) return true
  const supplied = getBearerToken(request)
  return Boolean(supplied && config.tokens.some((token) => tokensEqual(supplied, token)))
}

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

async function readTextBody(request, maxBytes, signal) {
  const declared = Number(request.headers.get("content-length"))
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new ProxyError("Request body is too large.", 413, "request_too_large")
  }
  if (!request.body) throw new ProxyError("Request body must be valid JSON.", 400, "invalid_json")
  const reader = request.body.getReader()
  const onAbort = () => reader.cancel(signal.reason).catch(() => {})
  signal?.addEventListener("abort", onAbort, { once: true })
  const read = () => new Promise((resolve, reject) => {
    const abort = () => {
      cleanup()
      reject(signal.reason)
    }
    const cleanup = () => signal?.removeEventListener("abort", abort)
    signal?.addEventListener("abort", abort, { once: true })
    reader.read().then((value) => {
      cleanup()
      resolve(value)
    }, (error) => {
      cleanup()
      reject(error)
    })
  })
  const chunks = []
  let size = 0
  try {
    while (true) {
      const { value, done } = await read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel()
        throw new ProxyError("Request body is too large.", 413, "request_too_large")
      }
      chunks.push(value)
    }
    return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8")
  } catch (error) {
    if (error instanceof ProxyError) throw error
    throw new ProxyError("Request body must be valid JSON.", 400, "invalid_json")
  } finally {
    signal?.removeEventListener("abort", onAbort)
    reader.releaseLock()
  }
}

async function readJsonBody(request, maxBytes, signal) {
  const text = await readTextBody(request, maxBytes, signal)
  try {
    const body = JSON.parse(text)
    if (!isPlainObject(body)) throw new ProxyError("Request body must be a JSON object.", 400, "invalid_json")
    return body
  } catch (error) {
    if (error instanceof ProxyError) throw error
    throw new ProxyError("Request body must be valid JSON.", 400, "invalid_json")
  }
}

function createRequestSignal(request, timeoutMs) {
  const controller = new AbortController()
  const onAbort = () => controller.abort(new ProxyError("Request was cancelled.", 499, "cancelled"))
  request.signal?.addEventListener("abort", onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(new ProxyError("Upstream request timed out.", 504, "timeout")), timeoutMs)
  timer.unref?.()
  return {
    signal: controller.signal,
    abort: (reason) => controller.abort(reason),
    finish() {
      clearTimeout(timer)
      request.signal?.removeEventListener("abort", onAbort)
    },
  }
}

function getRequestLimiter(config) {
  const state = getState()
  const key = `${config.maxConcurrentRequests}:${config.maxQueuedRequests}`
  if (!state.requestLimiter || state.requestLimiter.key !== key) {
    state.requestLimiter = { key, active: 0, waiters: [] }
  }
  return state.requestLimiter
}

async function acquireRequestSlot(config, signal) {
  const limiter = getRequestLimiter(config)
  const metrics = getMetrics()
  if (signal?.aborted) throw signal.reason ?? new ProxyError("Request was cancelled.", 499, "cancelled")
  if (limiter.active < config.maxConcurrentRequests) {
    limiter.active++
    metrics.setActiveRequests(limiter.active)
    return () => releaseRequestSlot(limiter)
  }
  if (limiter.waiters.length >= config.maxQueuedRequests) {
    throw new ProxyError("The proxy is busy. Try again later.", 503, "overloaded")
  }
  return new Promise((resolve, reject) => {
    const waiter = { active: true }
    const cleanup = () => signal?.removeEventListener("abort", onAbort)
    const onAbort = () => {
      if (!waiter.active) return
      waiter.active = false
      limiter.waiters = limiter.waiters.filter((entry) => entry !== waiter)
      metrics.setQueuedRequests(limiter.waiters.length)
      cleanup()
      reject(signal.reason ?? new ProxyError("Request was cancelled.", 499, "cancelled"))
    }
    waiter.resolve = () => {
      if (!waiter.active) return false
      waiter.active = false
      cleanup()
      limiter.active++
      metrics.setActiveRequests(limiter.active)
      metrics.setQueuedRequests(limiter.waiters.filter((entry) => entry.active).length)
      resolve(() => releaseRequestSlot(limiter))
      return true
    }
    limiter.waiters.push(waiter)
    metrics.setQueuedRequests(limiter.waiters.length)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function releaseRequestSlot(limiter) {
  limiter.active = Math.max(0, limiter.active - 1)
  getMetrics().setActiveRequests(limiter.active)
  while (limiter.waiters.length > 0) {
    const waiter = limiter.waiters.shift()
    if (waiter.resolve()) return
  }
}

function renderedSystem(canonicalSystem) {
  return [
    canonicalSystem,
    "You are answering through a proxy backed by OpenCode.",
    "Return only the assistant's reply content.",
  ].filter(Boolean).join("\n\n")
}

async function prepareCanonicalRequest(canonical, config, signal, candidates = []) {
  const rendered = renderOpenCodePrompt(canonical)
  for (const part of rendered.media) {
    const kind = part.mime === "application/pdf" ? "pdf" : part.mime.split("/", 1)[0]
    if (candidates.length > 0 && candidates.every((model) => model.capabilities?.input?.[kind] === false)) {
      throw new ProxyError(`The selected model does not support ${kind} input.`, 400, "unsupported_media")
    }
  }
  let finishRemoteMedia
  let remoteMediaBytes = 0
  let remoteMediaRedirects = 0
  let remoteMediaStarted = 0
  const finish = (outcome) => {
    finishRemoteMedia?.({
      outcome,
      bytes: remoteMediaBytes,
      redirects: remoteMediaRedirects,
      durationMs: Date.now() - remoteMediaStarted,
    })
    finishRemoteMedia = undefined
  }
  try {
    const media = await prepareMedia(rendered.media, config.remoteMedia, signal, {
      increment(name, value = 1) {
        if (name === "remoteMediaAttempts") {
          remoteMediaBytes = 0
          remoteMediaRedirects = 0
          remoteMediaStarted = Date.now()
          finishRemoteMedia = getMetrics().startRemoteMedia()
        } else if (name === "remoteMediaBytes") {
          remoteMediaBytes += value
        } else if (name === "remoteMediaRedirects") {
          remoteMediaRedirects += value
        } else if (name === "remoteMediaDownloads") {
          finish("success")
        }
      },
    })
    return { messages: [{ role: "user", content: rendered.text }], system: renderedSystem(rendered.system), media }
  } catch (error) {
    const outcome = error?.code === "media_timeout"
      ? "timeout"
      : error?.code === "media_aborted"
        ? "cancelled"
        : error?.status === 400 || error?.status === 413 || error?.status === 415
          ? "rejected"
          : "error"
    finish(outcome)
    if (error instanceof MediaError) throw new ProxyError(error.message, error.status, error.code)
    throw error
  }
}

export function toTextContent(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text?.trim() ?? "")
    .filter(Boolean)
    .join("\n\n")
}

export function normalizeMessages(messages) {
  if (!Array.isArray(messages)) return []
  const toolNameByCallId = new Map()

  return messages
    .map((message) => {
      if (!isPlainObject(message) || typeof message.role !== "string") return null
      if (message.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
        const baseText = toTextContent(message.content).trim()
        const callsText = message.tool_calls
          .map((call) => {
            const name = call.function?.name ?? call.name ?? "unknown_tool"
            const args = call.function?.arguments ?? ""
            if (call.id) toolNameByCallId.set(call.id, name)
            return `[Called tool ${name} with arguments ${args}]`
          })
          .join("\n")
        return { role: message.role, content: [baseText, callsText].filter(Boolean).join("\n\n") }
      }

      if (message.role === "tool") {
        const name = toolNameByCallId.get(message.tool_call_id) ?? "tool"
        const resultText = toTextContent(message.content).trim()
        return { role: "tool", content: `[Result from tool ${name}]: ${resultText}` }
      }

      return {
        role: message.role,
        content: toTextContent(message.content).trim(),
      }
    })
    .filter((message) => message && message.content.length > 0)
}

export function normalizeResponseInput(input) {
  if (typeof input === "string") {
    return [{ role: "user", content: input.trim() }].filter((message) => message.content)
  }

  if (!Array.isArray(input)) return []

  const toolNameByCallId = new Map()

  return input
    .map((item) => {
      if (item?.type === "function_call") {
        const name = item.name ?? "unknown_tool"
        if (item.call_id) toolNameByCallId.set(item.call_id, name)
        return { role: "assistant", content: `[Called tool ${name} with arguments ${item.arguments ?? ""}]` }
      }

      if (item?.type === "function_call_output") {
        const name = toolNameByCallId.get(item.call_id) ?? "tool"
        const output = typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "")
        return { role: "tool", content: `[Result from tool ${name}]: ${output}` }
      }

      const role = item.role ?? item.type ?? "user"
      if (typeof item.content === "string") {
        return { role, content: item.content.trim() }
      }

      if (Array.isArray(item.content)) {
        const content = item.content
          .map((part) => {
            if (!part) return ""
            if (typeof part === "string") return part
            if (typeof part.text === "string") return part.text
            if (typeof part.input_text === "string") return part.input_text
            if (typeof part.output_text === "string") return part.output_text
            return ""
          })
          .filter(Boolean)
          .join("\n\n")
          .trim()

        return { role, content }
      }

      if (Array.isArray(item.input)) {
        const content = item.input
          .map((part) => {
            if (!part) return ""
            if (typeof part === "string") return part
            if (typeof part.text === "string") return part.text
            if (typeof part.input_text === "string") return part.input_text
            return ""
          })
          .filter(Boolean)
          .join("\n\n")
          .trim()
        return { role, content }
      }

      return { role, content: "" }
    })
    .filter((message) => message.content.length > 0)
}

export function buildSystemPrompt(messages, _request) {
  const systemMessages = messages
    .filter((message) => message.role === "system" || message.role === "developer")
    .map((message) => message.content)

  const hints = [
    "You are answering through a proxy backed by OpenCode.",
    "Return only the assistant's reply content.",
  ]

  return [...systemMessages, ...hints].join("\n\n").trim()
}

export function buildPrompt(messages) {
  const chatMessages = messages.filter(
    (message) => message.role !== "system" && message.role !== "developer",
  )

  if (chatMessages.length === 0) {
    return "Say hello."
  }

  if (chatMessages.length === 1 && chatMessages[0].role === "user") {
    return chatMessages[0].content
  }

  const transcript = chatMessages
    .map((message) => `${String(message.role).toUpperCase()}:\n${message.content}`)
    .join("\n\n")

  return [
    "Continue the conversation below and provide the next assistant reply.",
    "Respond as the assistant to the latest user message.",
    "Conversation:",
    transcript,
  ].join("\n\n")
}

export function extractAssistantText(parts) {
  return parts
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("")
    .trim()
}

function dataUrlSize(url) {
  if (typeof url !== "string" || !url.startsWith("data:")) return 0
  const comma = url.indexOf(",")
  if (comma === -1) return Number.POSITIVE_INFINITY
  const metadata = url.slice(0, comma)
  const payload = url.slice(comma + 1)
  return metadata.endsWith(";base64") ? Math.ceil(payload.length * 0.75) : Buffer.byteLength(decodeURIComponent(payload))
}

function validateFilePart(part, model, maxBytes) {
  if (!part?.mime || !part?.url) throw new ProxyError("Invalid file or image content part.", 400, "invalid_media")
  if (!part.url.startsWith("data:")) {
    throw new ProxyError("Only embedded data URLs are supported for media.", 400, "invalid_media")
  }
  if (dataUrlSize(part.url) > maxBytes) throw new ProxyError("Embedded media is too large.", 413, "request_too_large")
  const kind = part.mime === "application/pdf" ? "pdf" : part.mime.split("/", 1)[0]
  const input = model.capabilities?.input
  if (input && kind in input && !input[kind]) {
    throw new ProxyError(`Model '${model.id}' does not support ${kind} input.`, 400, "unsupported_media")
  }
}

function promptParts(messages, media, model, maxBytes) {
  const parts = [{ type: "text", text: buildPrompt(messages) }]
  for (const part of media ?? []) {
    validateFilePart(part, model, maxBytes)
    parts.push({ type: "file", mime: part.mime, url: part.url, ...(part.filename ? { filename: part.filename } : {}) })
  }
  return parts
}

function structuredFormat(request) {
  const openAI = request.response_format?.json_schema?.schema ?? request.text?.format?.schema
  const gemini = request.generationConfig?.responseSchema
  const schema = openAI ?? gemini
  if (!schema) return undefined
  if (!isPlainObject(schema)) throw new ProxyError("Structured output schema must be a JSON object.", 400, "invalid_schema")
  return { type: "json_schema", schema }
}

// The proxy returns exactly one choice and cannot pass these controls to OpenCode,
// so a request that actually asks for different behaviour is rejected rather than
// silently answered with something else. Values that mean "not set" or that match
// the documented default change nothing when ignored, and rejecting them only
// breaks clients that always send them: VS Code sends `n: 1`, and several SDKs send
// `null` for every unset optional field.
const UNSUPPORTED_CONTROLS = {
  stop: (value) => !(value === null || value === "" || (Array.isArray(value) && value.every((item) => item === ""))),
  seed: (value) => value !== null,
  frequency_penalty: (value) => value !== 0 && value !== null,
  presence_penalty: (value) => value !== 0 && value !== null,
  logprobs: (value) => value !== false && value !== null,
  n: (value) => value !== 1 && value !== null,
}

function validateUnsupportedControls(request) {
  const unsupported = Object.entries(UNSUPPORTED_CONTROLS)
    .filter(([name, isMeaningful]) => request[name] !== undefined && isMeaningful(request[name]))
    .map(([name]) => name)
  if (unsupported.length > 0) {
    throw new ProxyError(
      `Unsupported generation controls: ${unsupported.join(", ")}. ` +
        "The proxy returns a single choice and cannot forward these to OpenCode; " +
        "remove them or send the default value.",
      400,
      "unsupported_parameter",
    )
  }
}

// Bound the best-effort delete: client.session.delete() accepts no abort signal
// in older SDK shapes, and on the happy path it runs INSIDE the request's
// finally — a hung SDK connection there would block the response forever and
// hold the concurrency slot (observed as a full limiter wedge: /models keeps
// answering while every completion hangs). Race it with a short timer; on
// timeout give up — sweepStaleProxySessions reaps the session later anyway.
// Read per-call (not at module load) so tests and runtime config changes apply.
function deleteTimeoutMs() {
  return integerEnv("OPENCODE_LLM_PROXY_DELETE_TIMEOUT_MS", 5000, { min: 100, max: 60000 })
}

async function deleteSession(client, sessionID, keepSessions, signal, timeoutMs) {
  if (keepSessions || !sessionID || typeof client.session.delete !== "function") return
  const attempt = client.session.delete({ path: { id: sessionID }, signal })
  try {
    await Promise.race([
      attempt,
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error("session delete timed out")), timeoutMs ?? deleteTimeoutMs())
        timer.unref?.()
        signal?.addEventListener("abort", () => {
          clearTimeout(timer)
          reject(new Error("session delete aborted"))
        }, { once: true })
      }),
    ])
  } catch {
    // Best-effort cleanup: gave up (timeout/abort) — the stale-session sweep reaps it.
  }
}

// Safe teardown: sessions abandoned mid-turn (client abort, error, timeout) are
// intentionally leaked at abandon time and reaped by this sweep once they are
// long idle. Deleting them immediately races the server's final persist of the
// aborted turn: the delete commits while the turn's last message insert is still
// in flight, and the insert then fails with
// "FOREIGN KEY constraint failed: insert into message" against the deleted
// session row. Under bulk clients that cancel slow streams (RAG pipelines with
// aggressive timeouts, retry loops), this produced thousands of constraint
// errors per day. Deleting only settled sessions mirrors how long-lived SDK
// consumers (e.g. chat bots that keep one session per conversation) avoid the
// race entirely.
//
// NOTE: "Proxy: " is a reserved title prefix — this plugin titles its throwaway
// sessions `Proxy: <model-id>` at creation. Do not name real sessions with this
// prefix: idle ones get reaped here. Internal helper — exported for tests.
export async function sweepStaleProxySessions(client, maxAgeMs = 24 * 60 * 60 * 1000) {
  if (typeof client.session.list !== "function") return
  let sessions
  try {
    const result = await client.session.list()
    sessions = result.data ?? []
  } catch (error) {
    await safeLog(client, "warn", "OpenAI proxy stale-session sweep could not list sessions", {
      error: error instanceof Error ? error.message : String(error),
    })
    return
  }
  const cutoff = Date.now() - maxAgeMs
  let reaped = 0
  for (const s of sessions) {
    if (!s?.title?.startsWith("Proxy:")) continue
    const updated = Number(s.time_updated ?? s.timeUpdated ?? 0)
    // Fail safe: only treat as a stale ms-epoch timestamp. Rejects seconds-epoch
    // values, NaN, and missing fields (those sessions are left for the next sweep
    // rather than risk mass-deleting fresh ones on a units mismatch).
    if (!(updated > 1e12) || updated >= cutoff) continue
    try {
      await client.session.delete({ path: { id: s.id } })
      reaped++
    } catch {
      // skip; a later sweep retries
    }
  }
  if (reaped > 0) {
    await safeLog(client, "info", "OpenAI proxy stale-session sweep", { reaped })
  }
}

const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000

// Run the sweep at startup and every SWEEP_INTERVAL_MS so long-lived processes
// still reap leaked sessions. The timer is unref'd: it never keeps the process
// alive on its own.
function scheduleSessionSweeps(client) {
  void sweepStaleProxySessions(client).catch(() => {})
  const timer = setInterval(() => {
    void sweepStaleProxySessions(client).catch(() => {})
  }, SWEEP_INTERVAL_MS)
  timer.unref?.()
  return timer
}

function setGenerationControls(sessionID, controls) {
  if (!sessionID || !controls || Object.keys(controls).length === 0) return
  const state = getState()
  state.generationControls ??= new Map()
  state.generationControls.set(sessionID, controls)
}

function clearGenerationControls(sessionID) {
  getState().generationControls?.delete(sessionID)
}

function v2TurnInput(model, messages, system, callerTools, options, onChunk) {
  const [prompt, ...media] = promptParts(messages, options.media, model, options.maxRequestBytes ?? DEFAULTS.maxRequestBytes)
  return {
    model,
    system,
    text: prompt.text,
    media,
    tools: Array.isArray(callerTools) ? callerTools : [],
    format: options.format,
    variant: options.variant,
    controls: options.controls,
    onChunk,
    signal: options.signal,
    keepSessions: options.keepSessions,
  }
}

async function executePrompt(client, _request, model, messages, system, callerTools = [], options = {}) {
  if (client.v2) {
    const result = await client.runTurn(v2TurnInput(model, messages, system, callerTools, options))
    return {
      content: result.content,
      structured: result.structured,
      toolCalls: result.toolCalls,
      request: _request,
      sessionID: result.sessionID,
      completion: { data: { info: { finish: result.finish, tokens: result.tokens } } },
    }
  }

  if (Array.isArray(callerTools) && callerTools.length > 0) {
    // Tool-aware path: must watch the event stream (via runAgentTurn) rather than
    // block on session.prompt, so we can intercept a proposed tool call instead of
    // letting OpenCode's agent loop run to a final text answer.
    const result = await runAgentTurn(client, model, messages, system, callerTools, () => {}, options)
    return {
      content: result.content,
      toolCalls: result.toolCalls,
      request: _request,
      sessionID: result.sessionID,
      completion: {
        data: {
          info: {
            finish: result.finish,
            tokens: result.tokens,
          },
        },
      },
    }
  }

  const tools = await getDisabledTools(client)
  let sessionID
  let settled = false // safe teardown: only delete sessions whose turn fully settled
  try {
    const session = await client.session.create({ body: { title: `Proxy: ${model.id}` }, signal: options.signal })
    sessionID = session.data.id
    setGenerationControls(sessionID, options.controls)
    const completion = await client.session.prompt({
      path: { id: sessionID },
      signal: options.signal,
      body: {
        model: { providerID: model.providerID, modelID: model.modelID },
        system,
        tools,
        parts: promptParts(messages, options.media, model, options.maxRequestBytes ?? DEFAULTS.maxRequestBytes),
        ...(options.format ? { format: options.format } : {}),
        ...(options.variant ? { variant: options.variant } : {}),
      },
    })

    const structured = completion.data.info?.structured
    const content = structured === undefined ? extractAssistantText(completion.data.parts ?? []) : JSON.stringify(structured)

    if (!content && completion.data.info?.error) throw new Error(completion.data.info.error.message ?? "Model call failed.")

    settled = true
    return { content, structured, toolCalls: [], completion, request: _request, sessionID }
  } finally {
    clearGenerationControls(sessionID)
    // Deleting an aborted/errored session here races the server's final persist
    // of the aborted turn (FOREIGN KEY constraint failures under bulk cancels).
    // Leak it instead; sweepStaleProxySessions reaps it once long idle.
    if (settled) await deleteSession(client, sessionID, options.keepSessions, options.signal, options.deleteTimeoutMs)
  }
}

async function executePromptStreaming(client, model, messages, system, onChunk, callerTools = [], options = {}) {
  if (client.v2) return client.runTurn(v2TurnInput(model, messages, system, callerTools, options, onChunk))
  const result = await runAgentTurn(client, model, messages, system, callerTools, onChunk, options)
  return {
    sessionID: result.sessionID,
    tokens: result.tokens,
    finish: result.finish,
    toolCalls: result.toolCalls,
    content: result.structured === undefined ? result.content : JSON.stringify(result.structured),
    structured: result.structured,
  }
}

function createChatCompletionResponse(result, model) {
  const now = Math.floor(Date.now() / 1000)
  const tokensIn = result.completion.data.info?.tokens?.input ?? 0
  const tokensOut = result.completion.data.info?.tokens?.output ?? 0

  const toolCalls = result.toolCalls ?? []
  const message =
    toolCalls.length > 0
      ? {
          role: "assistant",
          content: null,
          tool_calls: toolCalls.map((call) => ({
            id: call.id,
            type: "function",
            function: {
              name: call.name,
              arguments: JSON.stringify(call.arguments ?? {}),
            },
          })),
        }
      : {
          role: "assistant",
          content: result.content,
        }

  return {
    id: `chatcmpl_${crypto.randomUUID().replace(/-/g, "")}`,
    object: "chat.completion",
    created: now,
    model: model.id,
    choices: [
      {
        index: 0,
        finish_reason: toolCalls.length > 0 ? "tool_calls" : mapFinishReason(result.completion.data.info?.finish),
        message,
      },
    ],
    usage: {
      prompt_tokens: tokensIn,
      completion_tokens: tokensOut,
      total_tokens: tokensIn + tokensOut,
    },
  }
}

function createResponsesApiResponse(result, model) {
  const tokensIn = result.completion.data.info?.tokens?.input ?? 0
  const tokensOut = result.completion.data.info?.tokens?.output ?? 0

  const toolCalls = result.toolCalls ?? []
  const output =
    toolCalls.length > 0
      ? toolCalls.map((call) => ({
          id: `fc_${crypto.randomUUID().replace(/-/g, "")}`,
          type: "function_call",
          call_id: call.id,
          name: call.name,
          arguments: JSON.stringify(call.arguments ?? {}),
          status: "completed",
        }))
      : [
          {
            id: `msg_${crypto.randomUUID().replace(/-/g, "")}`,
            type: "message",
            status: "completed",
            role: "assistant",
            content: [
              {
                type: "output_text",
                text: result.content,
                annotations: [],
              },
            ],
          },
        ]

  return {
    id: `resp_${crypto.randomUUID().replace(/-/g, "")}`,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    model: model.id,
    output,
    output_text: toolCalls.length > 0 ? "" : result.content,
    parallel_tool_calls: true,
    reasoning: {
      effort: result.request.reasoning?.effort ?? null,
      summary: null,
    },
    text: {
      format: {
        type: "text",
      },
    },
    usage: {
      input_tokens: tokensIn,
      output_tokens: tokensOut,
      total_tokens: tokensIn + tokensOut,
      input_tokens_details: {
        cached_tokens: result.completion.data.info?.tokens?.cache?.read ?? 0,
      },
      output_tokens_details: {
        reasoning_tokens: result.completion.data.info?.tokens?.reasoning ?? 0,
      },
    },
  }
}

export function mapFinishReason(finish) {
  if (!finish) return "stop"
  if (finish.includes("length")) return "length"
  // Opencode ends json_schema / StructuredOutput turns with a finish string that
  // contains "tool". Callers already set finish_reason to "tool_calls" when
  // proxy-level toolCalls.length > 0. Mapping the internal structured finish to
  // tool_calls here leaves message.content JSON with finish_reason tool_calls
  // and an empty tool_calls array — Vercel AI SDK Output.object then throws
  // AI_NoOutputGeneratedError. Keep "stop" for content-only completions.
  return "stop"
}

async function safeLog(client, level, message, extra) {
  if (client.v2) return client.log(level, message, extra)
  try {
    await client.app.log({
      body: {
        service: "openai-proxy-plugin",
        level,
        message,
        extra,
      },
    })
  } catch {
    // Ignore logging failures so the proxy still works.
  }
}

async function getDisabledTools(client) {
  const state = getState()
  if (state.toolOffSwitch) return state.toolOffSwitch
  const result = await client.tool.ids()
  const ids = Array.isArray(result.data) ? result.data : []
  state.toolOffSwitch = Object.fromEntries(ids.map((id) => [id, false]))
  return state.toolOffSwitch
}

// ---------------------------------------------------------------------------
// Tool calling support
//
// OpenCode's own agent loop always executes tools itself, server-side, and has
// no concept of a "client-executed" tool call. To offer OpenAI/Anthropic/Gemini
// style tool calling (propose a call, hand control back to the caller, resume
// once they supply a result) we:
//
//   1. Dynamically register a tiny local MCP server ("bridge") whose tool list
//      is exactly the caller's declared tool schemas (see mcp-tool-bridge.js).
//   2. Enable only those tool IDs for this one prompt call.
//   3. Watch OpenCode's event stream. As soon as the model proposes calling one
//      of the bridge tools, the full call (name + arguments) is already present
//      on the event (see ToolStatePending in OpenCode's SDK types) - we grab it
//      and immediately abort the session before the bridge's harmless no-op
//      tools/call handler would ever matter.
//   4. Translate the captured call into the caller's expected tool-call shape.
//
// Bridge servers are reused from a small fixed-size pool of slot names (rather
// than registered fresh per request) since OpenCode's server API exposes no way
// to remove/deregister an MCP server once added.
// ---------------------------------------------------------------------------

function getToolBridgeState() {
  const state = getState()
  if (!state.toolBridge) {
    const configured = Number.parseInt(process.env.OPENCODE_LLM_PROXY_TOOL_BRIDGE_POOL_SIZE ?? "", 10)
    const poolSize = Number.isFinite(configured) && configured > 0 ? configured : 8
    state.toolBridge = {
      freeSlots: Array.from({ length: poolSize }, (_, i) => `px_tools_${i}`),
      waiters: [],
      // Maps slot name -> the bridge tool IDs currently assigned to that slot (from
      // whichever turn most recently registered it). Needed because OpenCode has no
      // endpoint to deregister an MCP server, so a slot reused for a later request
      // stays connected under its old tool schema until it's next reused - see
      // buildToolsMap() below for why this must be tracked and explicitly disabled
      // per-turn, not just left out of the map.
      //
      // Keyed by slot (not an ever-growing set of every tool ID ever seen): each
      // slot's entry is *replaced*, not accumulated, every time that slot is
      // reused, so this stays bounded by the pool size regardless of how many
      // requests/unique tool schemas a long-lived process handles over its
      // lifetime.
      slotToolIDs: new Map(),
    }
  }
  return state.toolBridge
}

async function acquireBridgeSlot(options = {}) {
  const bridgeState = getToolBridgeState()
  if (options.signal?.aborted) throw options.signal.reason ?? new ProxyError("Request was cancelled.", 499, "cancelled")
  if (bridgeState.freeSlots.length > 0) {
    return bridgeState.freeSlots.shift()
  }
  if (bridgeState.waiters.filter((waiter) => waiter.active).length >= (options.maxQueue ?? DEFAULTS.bridgeMaxQueue)) {
    throw new ProxyError("Tool capacity is busy. Try again later.", 429, "tool_capacity_overloaded")
  }
  return new Promise((resolve, reject) => {
    const waiter = { active: true }
    const removeWaiter = () => {
      bridgeState.waiters = bridgeState.waiters.filter((entry) => entry !== waiter)
    }
    const timeout = setTimeout(() => {
      if (!waiter.active) return
      waiter.active = false
      removeWaiter()
      options.signal?.removeEventListener("abort", onAbort)
      reject(new ProxyError("Timed out waiting for tool capacity.", 503, "tool_capacity_timeout"))
    }, options.timeoutMs ?? DEFAULTS.bridgeAcquireTimeoutMs)
    timeout.unref?.()
    const onAbort = () => {
      if (!waiter.active) return
      waiter.active = false
      clearTimeout(timeout)
      removeWaiter()
      reject(options.signal.reason ?? new ProxyError("Request was cancelled.", 499, "cancelled"))
    }
    waiter.resolve = (slot) => {
      if (!waiter.active) return false
      waiter.active = false
      clearTimeout(timeout)
      options.signal?.removeEventListener("abort", onAbort)
      resolve(slot)
      return true
    }
    bridgeState.waiters.push(waiter)
    options.signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function releaseBridgeSlot(slotName) {
  const bridgeState = getToolBridgeState()
  if (bridgeState.waiters.length > 0) {
    while (bridgeState.waiters.length > 0) {
      const waiter = bridgeState.waiters.shift()
      if (waiter.resolve(slotName)) return
    }
  }
  if (!bridgeState.freeSlots.includes(slotName)) bridgeState.freeSlots.push(slotName)
}

export function sanitizeToolName(name, seen = new Set()) {
  let sanitized = String(name ?? "")
    .replace(/[^a-zA-Z0-9_]/g, "_")
    .slice(0, 60)
  if (!sanitized) sanitized = "tool"
  if (!/^[a-zA-Z_]/.test(sanitized)) sanitized = `t_${sanitized}`

  let candidate = sanitized
  let suffix = 2
  while (seen.has(candidate)) {
    candidate = `${sanitized}_${suffix}`
    suffix++
  }
  seen.add(candidate)
  return candidate
}

function normalizeParameters(parameters) {
  if (parameters && typeof parameters === "object") return parameters
  return { type: "object", properties: {} }
}

export function parseOpenAITools(body) {
  const list = []
  if (Array.isArray(body?.tools)) {
    for (const entry of body.tools) {
      if (!entry || entry.type !== "function") continue
      // Chat Completions nests fields under `function`; the Responses API uses a flat shape.
      const fn = entry.function ?? entry
      if (typeof fn.name === "string" && fn.name) {
        list.push({
          name: fn.name,
          description: typeof fn.description === "string" ? fn.description : "",
          parameters: normalizeParameters(fn.parameters),
        })
      }
    }
  } else if (Array.isArray(body?.functions)) {
    // Legacy (pre-2023-08) OpenAI `functions` field.
    for (const fn of body.functions) {
      if (fn && typeof fn.name === "string" && fn.name) {
        list.push({
          name: fn.name,
          description: typeof fn.description === "string" ? fn.description : "",
          parameters: normalizeParameters(fn.parameters),
        })
      }
    }
  }
  return list
}

export function applyOpenAIToolChoice(tools, toolChoice) {
  if (toolChoice === "none") return []
  if (toolChoice && typeof toolChoice === "object") {
    const name = toolChoice.function?.name ?? toolChoice.name
    if (toolChoice.type === "function" && name) {
      return tools.filter((tool) => tool.name === name)
    }
  }
  return tools
}

export function parseAnthropicTools(body) {
  const list = []
  if (Array.isArray(body?.tools)) {
    for (const tool of body.tools) {
      if (tool && typeof tool.name === "string" && tool.name) {
        list.push({
          name: tool.name,
          description: typeof tool.description === "string" ? tool.description : "",
          parameters: normalizeParameters(tool.input_schema),
        })
      }
    }
  }
  return list
}

export function applyAnthropicToolChoice(tools, toolChoice) {
  if (toolChoice?.type === "none") return []
  if (toolChoice?.type === "tool" && toolChoice.name) {
    return tools.filter((tool) => tool.name === toolChoice.name)
  }
  return tools
}

// Gemini `parameters` use an OpenAPI-subset Schema whose `type` is an uppercase enum
// ("OBJECT", "STRING", ...). The bridge exposes tools over MCP, which requires JSON
// Schema (`inputSchema.type` must be "object"), so lowercase the type enums
// recursively. Everything else - property names, `required`, `enum`, `nullable`,
// `additionalProperties`, descriptions, key order - is preserved verbatim.
const GEMINI_SCHEMA_CHILD_MAPS = ["properties", "patternProperties", "$defs", "definitions"]
const GEMINI_SCHEMA_CHILD_LISTS = ["anyOf", "oneOf", "allOf", "prefixItems"]

export function geminiSchemaToJsonSchema(schema) {
  if (Array.isArray(schema)) return schema.map(geminiSchemaToJsonSchema)
  if (!isPlainObject(schema)) return schema
  const out = { ...schema }
  if (typeof out.type === "string") {
    if (out.type.toUpperCase() === "TYPE_UNSPECIFIED") delete out.type
    else out.type = out.type.toLowerCase()
  } else if (Array.isArray(out.type)) {
    out.type = out.type.map((type) => (typeof type === "string" ? type.toLowerCase() : type))
  }
  for (const key of GEMINI_SCHEMA_CHILD_MAPS) {
    if (isPlainObject(out[key])) {
      out[key] = Object.fromEntries(
        Object.entries(out[key]).map(([name, child]) => [name, geminiSchemaToJsonSchema(child)]),
      )
    }
  }
  for (const key of GEMINI_SCHEMA_CHILD_LISTS) {
    if (Array.isArray(out[key])) out[key] = out[key].map(geminiSchemaToJsonSchema)
  }
  for (const key of ["items", "additionalProperties", "not"]) {
    if (isPlainObject(out[key]) || Array.isArray(out[key])) out[key] = geminiSchemaToJsonSchema(out[key])
  }
  return out
}

function geminiDeclarationParameters(decl) {
  // `parametersJsonSchema` (newer Gemini API / google-genai SDK) is already JSON
  // Schema and takes precedence over the OpenAPI-subset `parameters`.
  const jsonSchema = decl.parametersJsonSchema ?? decl.parameters_json_schema
  if (isPlainObject(jsonSchema)) return jsonSchema
  return normalizeParameters(geminiSchemaToJsonSchema(decl.parameters))
}

export function parseGeminiTools(body) {
  const list = []
  if (Array.isArray(body?.tools)) {
    for (const toolGroup of body.tools) {
      const declarations = Array.isArray(toolGroup?.functionDeclarations) ? toolGroup.functionDeclarations : []
      for (const decl of declarations) {
        if (decl && typeof decl.name === "string" && decl.name) {
          list.push({
            name: decl.name,
            description: typeof decl.description === "string" ? decl.description : "",
            parameters: geminiDeclarationParameters(decl),
          })
        }
      }
    }
  }
  return list
}

export function applyGeminiToolChoice(tools, toolConfig) {
  const mode = toolConfig?.functionCallingConfig?.mode
  if (mode === "NONE") return []
  const allowed = toolConfig?.functionCallingConfig?.allowedFunctionNames
  if (Array.isArray(allowed) && allowed.length > 0) {
    return tools.filter((tool) => allowed.includes(tool.name))
  }
  return tools
}

export async function registerToolBridge(client, tools, options = {}) {
  const slotName = await acquireBridgeSlot(options)
  try {
    const seen = new Set()
    const nameMap = new Map() // full bridge tool ID ("<slot>_<sanitized>") -> original caller-facing name
    const bridgeTools = tools.map((tool) => {
      const sanitized = sanitizeToolName(tool.name, seen)
      nameMap.set(`${slotName}_${sanitized}`, tool.name)
      return { name: sanitized, description: tool.description, parameters: tool.parameters }
    })

    try {
      // Force a fresh respawn so the bridge process picks up this request's tool schema.
      await client.mcp.disconnect({ path: { name: slotName } })
    } catch {
      // Not previously connected; nothing to do.
    }

    await client.mcp.add({
      body: {
        name: slotName,
        config: {
          type: "local",
          command: ["node", BRIDGE_SCRIPT_PATH],
          environment: {
            OPENCODE_LLM_PROXY_BRIDGE_TOOLS: JSON.stringify(bridgeTools),
          },
          timeout: 10000,
        },
      },
    })

    const toolIDs = bridgeTools.map((tool) => `${slotName}_${tool.name}`)
    const bridgeState = getToolBridgeState()
    bridgeState.slotToolIDs.set(slotName, toolIDs)
    return { slotName, toolIDs, nameMap }
  } catch (error) {
    // If anything above fails after we've already acquired the slot (most likely
    // client.mcp.add() failing to spawn/register the bridge process), the caller
    // never gets a bridge object back to release via releaseToolBridge() in its
    // normal finally block - runAgentTurn() only knows about `bridge` once this
    // function successfully returns. Without this, the slot would be lost from the
    // pool forever, and repeated failures would eventually exhaust it and hang all
    // future tool-calling requests in acquireBridgeSlot().
    releaseBridgeSlot(slotName)
    throw error
  }
}

export function releaseToolBridge(bridge) {
  if (bridge && !bridge.released) {
    bridge.released = true
    releaseBridgeSlot(bridge.slotName)
  }
}

// Builds the per-turn `tools` map sent to OpenCode: the caller's bridge tools enabled,
// every OpenCode built-in disabled (as before), and - critically - every bridge tool ID
// ever registered by *any* pool slot explicitly disabled too, then re-enabling only this
// turn's own IDs.
//
// Why this is necessary: OpenCode's server API has no endpoint to deregister an MCP
// server, so a bridge slot reused for a later request/turn stays connected under its
// previous tool schema until it's next reused. getDisabledTools() also only snapshots
// OpenCode's built-in tool IDs once, before any bridge tools exist, so it can never know
// to disable them either. Without this explicit disable step, a stale, still-connected
// tool from a previously-used slot remains implicitly enabled and can get called by the
// model instead of (or alongside) this turn's own tool - the model has no way to tell
// them apart since both are live MCP tools as far as OpenCode is concerned.
export function buildToolsMap(baseTools, bridge) {
  const toolsMap = { ...baseTools }
  if (!bridge) return toolsMap
  const bridgeState = getToolBridgeState()
  for (const ids of bridgeState.slotToolIDs.values()) {
    for (const id of ids) toolsMap[id] = false
  }
  for (const id of bridge.toolIDs) toolsMap[id] = true
  return toolsMap
}

// Polls the session's persisted messages and resolves when the turn is over. This is the
// fallback for OpenCode builds whose event stream (client.event.subscribe) never delivers
// message/session events to the plugin, which otherwise leaves the read loop waiting forever.
// Returns "tool" (bridge tool-calling step finished), "done" (final answer), or undefined
// (stopped because the event loop finished first or the request was aborted).
const POLL_INTERVAL_MS = 300

async function pollAgentTurn(client, sessionID, ctx) {
  while (!ctx.state.finished) {
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
    if (ctx.state.finished || ctx.signal?.aborted) return undefined
    let list
    try {
      const result = await client.session.messages({ path: { id: sessionID }, signal: ctx.signal })
      list = result.data ?? []
    } catch {
      continue
    }
    if (ctx.state.finished) return undefined
    const assistants = list.filter((entry) => entry.info?.role === "assistant")
    if (assistants.length === 0) continue

    const failed = assistants.find((entry) => entry.info?.error)
    if (failed) {
      const error = failed.info.error
      ctx.onError(error?.data?.message ?? error?.message ?? "Model call failed.")
      return "done"
    }

    if (ctx.toolIDSet) {
      // Only the first assistant message carrying bridge tool calls counts; anything after
      // it is OpenCode reacting to the placeholder results and must not leak through.
      const toolEntry = assistants.find((entry) =>
        (entry.parts ?? []).some((part) => part.type === "tool" && ctx.toolIDSet.has(part.tool)),
      )
      if (toolEntry) {
        for (const part of toolEntry.parts ?? []) {
          if (part.type === "tool" && ctx.toolIDSet.has(part.tool)) ctx.recordToolPart(part)
        }
        const stepDone =
          (toolEntry.parts ?? []).some((part) => part.type === "step-finish") ||
          toolEntry.info?.finish === "tool-calls" ||
          Boolean(toolEntry.info?.time?.completed)
        if (stepDone) return "tool"
        continue
      }
    }

    const text = assistants
      .flatMap((entry) => entry.parts ?? [])
      .filter((part) => part.type === "text" && typeof part.text === "string" && !part.synthetic)
      .map((part) => part.text)
      .join("")
    if (text) ctx.onText(text)

    const last = assistants.at(-1)
    if (last.info?.time?.completed && last.info?.finish && last.info.finish !== "tool-calls") return "done"
  }
  return undefined
}

async function runAgentTurn(client, model, messages, system, callerTools, onChunk, options = {}) {
  const baseTools = await getDisabledTools(client)
  let toolsMap = baseTools
  let bridge = null

  if (Array.isArray(callerTools) && callerTools.length > 0) {
    bridge = await registerToolBridge(client, callerTools, {
      signal: options.signal,
      timeoutMs: options.bridgeAcquireTimeoutMs,
      maxQueue: options.bridgeMaxQueue,
    })
    toolsMap = buildToolsMap(baseTools, bridge)
  }

  let sessionID
  let eventStream
  let removeAbortListener = () => {}
  const toolIDSet = bridge ? new Set(bridge.toolIDs) : null

  let errorMessage = null
  let content = ""
  // Tool calls collected live off the event stream, keyed by callID so parallel calls
  // and the pending -> running -> completed status updates for each collapse into one
  // entry. session.messages() does NOT carry the tool parts in current OpenCode, so the
  // live stream is the authoritative source here.
  const toolCallsByID = new Map()
  // The assistant message that carries this turn's tool calls. Once set, we only accept
  // tool parts (and the terminating step-finish) from this same message, so a follow-up
  // agent step can never leak spurious calls into the result.
  let toolMessageID = null
  // Shared between the event-stream reader and the session poller; whichever sees the
  // end of the turn first marks it finished so the other stops.
  let turnState = null

  const recordToolPart = (part) => {
    const callID = part.callID
    if (!callID) return
    const input = part.state?.input
    const hasInput =
      input && typeof input === "object" && !Array.isArray(input) && Object.keys(input).length > 0
    const existing = toolCallsByID.get(callID)
    if (!existing) {
      toolCallsByID.set(callID, {
        id: callID,
        name: bridge.nameMap.get(part.tool) ?? part.tool,
        arguments: hasInput ? input : {},
        hasInput: Boolean(hasInput),
      })
    } else if (hasInput && !existing.hasInput) {
      // Upgrade from the empty-input "pending" snapshot to the populated one that
      // arrives with "running"/"completed".
      existing.arguments = input
      existing.hasInput = true
    }
  }

  try {
    const session = await client.session.create({ body: { title: `Proxy: ${model.id}` }, signal: options.signal })
    sessionID = session.data.id
    setGenerationControls(sessionID, options.controls)
    const onAbort = () => client.session.abort?.({ path: { id: sessionID } }).catch(() => {})
    removeAbortListener = () => options.signal?.removeEventListener("abort", onAbort)
    options.signal?.addEventListener("abort", onAbort, { once: true })
    // Subscribe before prompting so no events are missed.
    const { stream } = await client.event.subscribe({ signal: options.signal })
    eventStream = stream
    await client.session.promptAsync({
      path: { id: sessionID },
      signal: options.signal,
      body: {
        model: { providerID: model.providerID, modelID: model.modelID },
        system,
        tools: toolsMap,
        parts: promptParts(messages, options.media, model, options.maxRequestBytes ?? DEFAULTS.maxRequestBytes),
        ...(options.format ? { format: options.format } : {}),
        ...(options.variant ? { variant: options.variant } : {}),
      },
    })
    turnState = { finished: false }
    const eventLoop = (async () => {
    for await (const event of stream) {
      if (turnState.finished) break
      if (event.type === "message.part.delta") {
        // Real incremental token deltas arrive here, as flat properties (sessionID,
        // partID, field, delta) - NOT nested under event.properties.part like
        // message.part.updated below. This is the actual live-streaming source; the
        // fallback via session.messages() after the loop covers turns where OpenCode
        // doesn't emit these (see below).
        const props = event.properties
        if (
          props?.sessionID === sessionID &&
          props?.field === "text" &&
          typeof props.delta === "string" &&
          props.delta.length > 0
        ) {
          content += props.delta
          await onChunk?.(props.delta)
        }
      } else if (event.type === "message.part.updated") {
        const part = event.properties?.part
        if (!part || part.sessionID !== sessionID) continue

        if (
          toolIDSet &&
          part.type === "tool" &&
          toolIDSet.has(part.tool) &&
          (!toolMessageID || part.messageID === toolMessageID)
        ) {
          // A bridge tool call. Input is empty on "pending" and only populated on
          // "running"/"completed", so we keep updating until we have the arguments.
          if (part.messageID) toolMessageID = part.messageID
          recordToolPart(part)
        } else if (
          part.type === "step-finish" &&
          toolCallsByID.size > 0 &&
          (!toolMessageID || part.messageID === toolMessageID)
        ) {
          // The tool-calling step is complete: every tool call in this assistant
          // message (including parallel ones) has now been observed with its arguments.
          // Abort before OpenCode runs a follow-up step on the placeholder bridge
          // results (which would waste tokens and could emit spurious calls).
          try {
            await client.session.abort({ path: { id: sessionID } })
          } catch {
            // Best effort - we're ending our own read loop regardless.
          }
          break
        }
      } else if (event.type === "session.error") {
        if (event.properties?.sessionID === sessionID) {
          errorMessage = event.properties?.error?.message ?? "Model call failed."
        }
        break
      } else if (event.type === "session.idle") {
        if (event.properties?.sessionID === sessionID) {
          break
        }
      }
    }
    })()

    const pollLoop = pollAgentTurn(client, sessionID, {
      state: turnState,
      signal: options.signal,
      toolIDSet,
      recordToolPart,
      onError: (message) => {
        errorMessage = message
      },
      onText: (fullText) => {
        // Emit only what the event stream hasn't already delivered.
        if (fullText.length > content.length && fullText.startsWith(content)) {
          const delta = fullText.slice(content.length)
          content = fullText
          Promise.resolve(onChunk?.(delta)).catch(() => {})
        }
      },
    })

    // If the poller ends the turn first, a later failure of the abandoned event loop
    // must not surface as an unhandled rejection.
    eventLoop.catch(() => {})
    const winner = await Promise.race([
      eventLoop.then(() => "events"),
      pollLoop.then((outcome) => outcome ?? "aborted"),
    ])
    turnState.finished = true
    if (winner === "tool") {
      // Same reasoning as the step-finish branch above: stop OpenCode before it runs a
      // follow-up step on the placeholder bridge results.
      try {
        await client.session.abort({ path: { id: sessionID } })
      } catch {
        // Best effort.
      }
    }
    if (options.signal?.aborted) throw options.signal.reason ?? new Error("Request was cancelled.")
  } finally {
    // Safe teardown: no delete on abort/error — it races the server's final
    // persist of the aborted turn (FOREIGN KEY failures under bulk cancels).
    // The session leaks inert; sweepStaleProxySessions reaps it once long idle.
    if (turnState) turnState.finished = true
    removeAbortListener()
    // Don't block on iterator disposal: when the turn was ended by the poller, the event
    // iterator may be suspended on a next() that never settles.
    try {
      const disposal = eventStream?.return?.()
      if (disposal && typeof disposal.then === "function") {
        await Promise.race([disposal.catch(() => {}), new Promise((resolve) => setTimeout(resolve, 250))])
      }
    } catch {
      // Signal and session cleanup remain authoritative if iterator disposal fails.
    }
    clearGenerationControls(sessionID)
    releaseToolBridge(bridge)
  }

  const toolCalls = [...toolCallsByID.values()].map((call) => ({
    id: call.id,
    name: call.name,
    arguments: call.arguments ?? {},
  }))

  if (errorMessage && toolCalls.length === 0) {
    // Safe teardown: leak-on-error (was: delete then throw).
    throw new Error(errorMessage)
  }

  // Each list item is { info: Message, parts: Part[] } - matching the shape
  // client.session.prompt() (the non-tool-calling path) already returns directly.
  // Safe teardown: a failed fetch leaks the session (no delete) so the sweep
  // reaps it once long idle, avoiding the FOREIGN KEY race on aborted turns.
  const messagesResult = await client.session.messages({ path: { id: sessionID }, signal: options.signal })
  const assistantEntry = (messagesResult.data ?? []).filter((m) => m.info?.role === "assistant").at(-1)
  const assistantInfo = assistantEntry?.info

  // Fallback for turns where message.part.delta never fired (observed for some
  // multi-step turns, e.g. continuing a conversation with prior tool calls/results in
  // history): use the authoritative final text from the fetched message's parts
  // instead of leaving content empty.
  if (!content && toolCalls.length === 0) {
    content = extractAssistantText(assistantEntry?.parts ?? [])
  }
  if (!content && assistantInfo?.structured !== undefined) content = JSON.stringify(assistantInfo.structured)

  const result = {
    sessionID,
    content,
    toolCalls,
    tokens: assistantInfo?.tokens ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    finish: toolCalls.length > 0 ? "tool_calls" : assistantInfo?.finish,
    structured: assistantInfo?.structured,
  }
  // Safe teardown: only delete when the turn completed without a server-side
  // error (errorMessage with partial tool calls still lands here — the turn did
  // not settle cleanly, so leak it for the sweep instead).
  if (!errorMessage) await deleteSession(client, sessionID, options.keepSessions, options.signal, options.deleteTimeoutMs)
  return result
}

async function listModels(client) {
  if (client.v2) return client.listModels()
  const result = await client.config.providers()
  const payload = result.data
  const all = Array.isArray(payload?.providers) ? payload.providers : []

  return all.flatMap((provider) => {
    const models = provider.models ?? {}
    return Object.values(models).map((model) => ({
      id: `${provider.id}/${model.id}`,
      providerID: provider.id,
      modelID: model.id,
      name: model.name ?? model.id,
      capabilities: model.capabilities,
      limit: model.limit,
      cost: model.cost,
      status: model.status,
      variants: model.variants,
    }))
  })
}

export async function resolveModel(client, requestedModel, providerOverride) {
  const allModels = await listModels(client)
  if (providerOverride && requestedModel.includes("/")) {
    const [providerID] = requestedModel.split("/")
    if (providerID !== providerOverride) {
      throw new Error(`Model '${requestedModel}' does not match provider override '${providerOverride}'.`)
    }
  }
  if (providerOverride) {
    const match = allModels.find(
      (model) => model.providerID === providerOverride && model.modelID === requestedModel,
    )
    if (match) return match
  }

  if (requestedModel.includes("/")) {
    const [providerID, ...rest] = requestedModel.split("/")
    const modelID = rest.join("/")
    const fullMatch = allModels.find(
      (model) => model.providerID === providerID && model.modelID === modelID,
    )
    if (fullMatch) return fullMatch
  }

  const bareMatches = allModels.filter((model) => model.modelID === requestedModel)
  if (providerOverride) {
    const providerMatch = bareMatches.find((model) => model.providerID === providerOverride)
    if (providerMatch) return providerMatch
  }
  if (bareMatches.length === 1) return bareMatches[0]
  if (bareMatches.length > 1) {
    throw new Error(
      `Model '${requestedModel}' is ambiguous. Use provider/model, for example '${bareMatches[0].id}'.`,
    )
  }
  throw new Error(`Unknown model '${requestedModel}'. Call GET /v1/models to inspect available IDs.`)
}

async function resolveModelCandidates(client, requestedModel, providerOverride, aliases = {}) {
  const configured = aliases[requestedModel]
  const targets = typeof configured === "string" ? [configured] : configured
  if (configured !== undefined && (!Array.isArray(targets) || targets.length === 0 || targets.some((target) => typeof target !== "string"))) {
    throw new ProxyError(`Model alias '${requestedModel}' is invalid.`, 500, "invalid_config")
  }
  const ids = targets ?? [requestedModel]
  const models = []
  for (const id of ids) models.push(await resolveModel(client, id, providerOverride))
  return models
}

function isRetryableError(error) {
  if (error instanceof ProxyError && error.status < 500) return false
  return !error?.message?.toLowerCase().includes("invalid")
}

function upstreamOutcome(error) {
  if (error?.code === "timeout" || error?.status === 504) return "timeout"
  if (error?.code === "cancelled" || error?.status === 499) return "cancelled"
  return "error"
}

// Upstream failures used to be reported as a bare "Upstream request failed.",
// which hides the only useful information: the provider's own reason (an
// exhausted free tier, a revoked key, a missing model). That turned a
// one-line fix into an issue report nobody could act on (see #112).
//
// Surface the reason, but scrub it: provider messages can echo an API key,
// bearer token or a full upstream URL containing one. Anything that looks like
// a credential is replaced before the text leaves the proxy.
const SECRET_PATTERNS = [
  [/\b(sk|pk|rk|ghp|gho|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}/gi, "[redacted]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]"],
  [/\b(api[-_]?key|access[-_]?token|authorization|token|secret|password)\b\s*[:=]\s*["']?[^\s"',;}]{6,}/gi, "$1 [redacted]"],
  [/\b[A-Fa-f0-9]{32,}\b/g, "[redacted]"],
]

export function scrubUpstreamMessage(message, maxLength = 500) {
  let text = typeof message === "string" ? message.trim() : ""
  if (!text) return ""
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement)
  const collapsed = text.replace(/\s+/g, " ")
  return collapsed.length > maxLength ? `${collapsed.slice(0, maxLength)}…` : collapsed
}

// Builds the client-facing error for a failed upstream call. ProxyError messages
// are already written for callers, so they pass through unchanged.
function upstreamErrorMessage(error) {
  if (error instanceof ProxyError) return error.message
  const reason = scrubUpstreamMessage(error instanceof Error ? error.message : String(error ?? ""))
  return reason ? `Upstream request failed: ${reason}` : "Upstream request failed."
}

function recordExecutionMetrics(result) {
  const tokens = result?.tokens ?? result?.completion?.data?.info?.tokens
  getMetrics().recordUpstreamAttempt("success")
  if (tokens) getMetrics().recordTokens(tokens)
}

async function executeWithFallback(candidates, operation) {
  let lastError
  for (const candidate of candidates) {
    try {
      const result = await operation(candidate)
      recordExecutionMetrics(result)
      return { result, model: candidate }
    } catch (error) {
      getMetrics().recordUpstreamAttempt(upstreamOutcome(error))
      lastError = error
      if (!isRetryableError(error)) throw error
    }
  }
  throw lastError
}

async function executeStreamingWithFallback(candidates, operation, hasOutput) {
  let lastError
  for (const candidate of candidates) {
    try {
      const result = await operation(candidate)
      recordExecutionMetrics(result)
      return { result, model: candidate }
    } catch (error) {
      getMetrics().recordUpstreamAttempt(upstreamOutcome(error))
      lastError = error
      if (hasOutput() || !isRetryableError(error)) throw error
    }
  }
  throw lastError
}

export function createSseQueue() {
  const chunks = []
  let resolve = null
  let done = false

  function enqueue(value) {
    chunks.push(value)
    if (resolve) {
      const r = resolve
      resolve = null
      r()
    }
  }

  function finish() {
    done = true
    if (resolve) {
      const r = resolve
      resolve = null
      r()
    }
  }

  async function* generateChunks() {
    while (true) {
      while (chunks.length > 0) {
        yield chunks.shift()
      }
      if (done) break
      await new Promise((r) => {
        resolve = r
      })
    }
    // Drain any remaining chunks
    while (chunks.length > 0) {
      yield chunks.shift()
    }
  }

  return { enqueue, finish, generateChunks }
}

function streamResponse(headers, generator, options = {}) {
  const encoder = new TextEncoder()
  const body = new ReadableStream({
    async start(controller) {
      try {
        for await (const chunk of generator) {
          controller.enqueue(encoder.encode(chunk))
        }
      } catch {
        // Stream errors are surfaced via SSE data before this point.
      } finally {
        controller.close()
        options.onDone?.()
      }
    },
    cancel(reason) {
      options.onCancel?.(reason)
      options.onDone?.()
    },
  })

  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      ...headers,
    },
  })
}

function sseResponse(headers, generator, options) {
  return streamResponse(headers, generator, options)
}

function once(callback) {
  let called = false
  return () => {
    if (called) return
    called = true
    callback?.()
  }
}

function createModelResponse(models) {
  return {
    object: "list",
    data: models.map((model) => ({
      id: model.id,
      object: "model",
      created: 0,
      owned_by: model.providerID,
      root: model.id,
      x_opencode: {
        name: model.name,
        status: model.status,
        capabilities: model.capabilities,
        limits: model.limit,
        variants: model.variants,
        cost: model.cost,
      },
    })),
  }
}

// ---------------------------------------------------------------------------
// Anthropic Messages API helpers
// ---------------------------------------------------------------------------

export function normalizeAnthropicMessages(messages) {
  const toolNameByUseId = new Map()

  return messages
    .map((message) => {
      let content = ""
      if (typeof message.content === "string") {
        content = message.content.trim()
      } else if (Array.isArray(message.content)) {
        content = message.content
          .map((block) => {
            if (!block) return ""
            if (block.type === "text" && typeof block.text === "string") {
              return block.text.trim()
            }
            if (block.type === "tool_use") {
              if (block.id) toolNameByUseId.set(block.id, block.name)
              return `[Called tool ${block.name} with arguments ${JSON.stringify(block.input ?? {})}]`
            }
            if (block.type === "tool_result") {
              const name = toolNameByUseId.get(block.tool_use_id) ?? "tool"
              let resultText = ""
              if (typeof block.content === "string") {
                resultText = block.content
              } else if (Array.isArray(block.content)) {
                resultText = block.content
                  .filter((inner) => inner && inner.type === "text" && typeof inner.text === "string")
                  .map((inner) => inner.text)
                  .join("\n\n")
              }
              return `[Result from tool ${name}]: ${resultText}`
            }
            return ""
          })
          .filter(Boolean)
          .join("\n\n")
      }
      return { role: message.role, content }
    })
    .filter((message) => message.content.length > 0)
}

export function normalizeAnthropicSystem(system) {
  if (typeof system === "string") {
    const trimmed = system.trim()
    return trimmed || null
  }
  if (Array.isArray(system)) {
    const text = system
      .filter((block) => block && block.type === "text" && typeof block.text === "string")
      .map((block) => block.text.trim())
      .filter(Boolean)
      .join("\n\n")
    return text || null
  }
  return null
}

export function mapFinishReasonToAnthropic(finish) {
  if (!finish) return "end_turn"
  if (finish.includes("length")) return "max_tokens"
  // Same as mapFinishReason: do not map Opencode StructuredOutput finish to
  // tool_use when the proxy already flattened schema JSON into text content.
  // Real tool_use is still set by createAnthropicResponse when toolCalls.length > 0.
  return "end_turn"
}

function createAnthropicResponse(result, model) {
  const tokensIn = result.completion.data.info?.tokens?.input ?? 0
  const tokensOut = result.completion.data.info?.tokens?.output ?? 0
  const toolCalls = result.toolCalls ?? []
  const content =
    toolCalls.length > 0
      ? toolCalls.map((call) => ({
          type: "tool_use",
          id: call.id,
          name: call.name,
          input: call.arguments ?? {},
        }))
      : [{ type: "text", text: result.content }]

  return {
    id: `msg_${crypto.randomUUID().replace(/-/g, "")}`,
    type: "message",
    role: "assistant",
    content,
    model: model.id,
    stop_reason: toolCalls.length > 0 ? "tool_use" : mapFinishReasonToAnthropic(result.completion.data.info?.finish),
    stop_sequence: null,
    usage: { input_tokens: tokensIn, output_tokens: tokensOut },
  }
}

function anthropicBadRequest(message, status = 400, request) {
  return json(
    { type: "error", error: { type: "invalid_request_error", message } },
    status,
    {},
    request,
  )
}

function anthropicInternalError(message, status = 500, request) {
  return json(
    { type: "error", error: { type: "api_error", message } },
    status,
    {},
    request,
  )
}

// ---------------------------------------------------------------------------
// Google Gemini API helpers
// ---------------------------------------------------------------------------

export function normalizeGeminiContents(contents) {
  if (!Array.isArray(contents)) return []
  return contents
    .map((item) => {
      const role = item.role === "model" ? "assistant" : (item.role ?? "user")
      const content = Array.isArray(item.parts)
        ? item.parts
            .map((part) => {
              if (!part) return ""
              if (typeof part.text === "string") return part.text.trim()
              if (part.functionCall) {
                return `[Called tool ${part.functionCall.name} with arguments ${JSON.stringify(part.functionCall.args ?? {})}]`
              }
              if (part.functionResponse) {
                return `[Result from tool ${part.functionResponse.name}]: ${JSON.stringify(part.functionResponse.response ?? {})}`
              }
              return ""
            })
            .filter(Boolean)
            .join("\n\n")
        : ""
      return { role, content }
    })
    .filter((m) => m.content.length > 0)
}

function generationControls(body) {
  const source = body.generationConfig ?? body
  const controls = {}
  if (source.temperature !== undefined) {
    if (typeof source.temperature !== "number" || source.temperature < 0 || source.temperature > 2) {
      throw new ProxyError("'temperature' must be a number between 0 and 2.", 400, "invalid_parameter")
    }
    controls.temperature = source.temperature
  }
  const topP = source.top_p ?? source.topP
  if (topP !== undefined) {
    if (typeof topP !== "number" || topP < 0 || topP > 1) throw new ProxyError("'top_p' must be between 0 and 1.", 400, "invalid_parameter")
    controls.topP = topP
  }
  const topK = source.topK
  if (topK !== undefined) {
    if (!Number.isInteger(topK) || topK < 1) throw new ProxyError("'topK' must be a positive integer.", 400, "invalid_parameter")
    controls.topK = topK
  }
  // max_completion_tokens supersedes the deprecated max_tokens in OpenAI Chat Completions.
  const maxTokensField = ["max_completion_tokens", "max_output_tokens", "max_tokens", "maxOutputTokens"].find(
    (name) => source[name] != null,
  )
  if (maxTokensField) {
    const maxTokens = source[maxTokensField]
    if (!Number.isInteger(maxTokens) || maxTokens < 1) {
      throw new ProxyError(`'${maxTokensField}' must be a positive integer.`, 400, "invalid_parameter")
    }
    controls.maxTokens = maxTokens
  }
  return controls
}

export function extractGeminiSystemInstruction(systemInstruction) {
  if (!systemInstruction) return null
  if (typeof systemInstruction === "string") return systemInstruction.trim()
  if (Array.isArray(systemInstruction.parts)) {
    return systemInstruction.parts
      .map((part) => (typeof part?.text === "string" ? part.text.trim() : ""))
      .filter(Boolean)
      .join("\n\n")
  }
  return null
}

export function mapFinishReasonToGemini(finish) {
  if (!finish) return "STOP"
  if (finish.includes("length")) return "MAX_TOKENS"
  if (finish.includes("tool")) return "STOP"
  return "STOP"
}

function createGeminiResponse(content, finish, tokens, toolCalls) {
  const calls = toolCalls ?? []
  const parts =
    calls.length > 0
      ? calls.map((call) => ({ functionCall: { name: call.name, args: call.arguments ?? {} } }))
      : [{ text: content }]

  return {
    candidates: [
      {
        content: { role: "model", parts },
        finishReason: mapFinishReasonToGemini(finish),
        index: 0,
      },
    ],
    usageMetadata: {
      promptTokenCount: tokens?.input ?? 0,
      candidatesTokenCount: tokens?.output ?? 0,
      totalTokenCount: (tokens?.input ?? 0) + (tokens?.output ?? 0),
    },
  }
}

function geminiModelFromPath(pathname) {
  // Matches /v1beta/models/some-model:generateContent or :streamGenerateContent
  const match = pathname.match(/^\/v1beta\/models\/(.+):(?:generateContent|streamGenerateContent)$/)
  return match ? decodeURIComponent(match[1]) : null
}

const PASSTHROUGH_PATHS = new Set(["/v1/chat/completions", "/v1/responses", "/v1/messages"])
const UPSTREAM_MODELS_TTL_MS = 60_000

export function createProxyFetchHandler(client, runtime = {}) {
  const configEnv = snapshotConfigEnv()
  const config = loadConfig(configEnv)
  const initialFileInfo = inspectUnifiedConfigFile(configEnv)
  let configState = {
    path: initialFileInfo.path,
    exists: initialFileInfo.exists,
    error: initialFileInfo.error,
    lastReloadAt: new Date().toISOString(),
  }
  let configSignature = configSignatureFor(initialFileInfo, configEnv)
  let passthroughInfo = inspectPassthroughConfig(configEnv)
  let passthrough = passthroughInfo.config
  const requestLog = createRequestLog()
  const startedAt = runtime.startedAt ?? Date.now()
  let upstreamModelsCache = null

  function refreshConfig(force = false) {
    const fileInfo = inspectUnifiedConfigFile(configEnv)
    const signature = configSignatureFor(fileInfo, configEnv)
    if (!force && signature === configSignature) return false
    configSignature = signature
    if (fileInfo.error) {
      configState = {
        ...configState,
        path: fileInfo.path,
        exists: fileInfo.exists,
        error: fileInfo.error,
        lastErrorAt: new Date().toISOString(),
      }
      return false
    }
    try {
      const next = loadConfig(configEnv)
      Object.assign(config, next)
      const nextPassthroughInfo = inspectPassthroughConfig(configEnv)
      const passthroughChanged = JSON.stringify(nextPassthroughInfo.config ?? null) !== JSON.stringify(passthrough ?? null)
        || nextPassthroughInfo.error !== passthroughInfo.error
        || nextPassthroughInfo.path !== passthroughInfo.path
      passthroughInfo = nextPassthroughInfo
      passthrough = nextPassthroughInfo.config
      if (passthroughChanged) upstreamModelsCache = null
      configState = {
        path: fileInfo.path,
        exists: fileInfo.exists,
        error: null,
        lastReloadAt: new Date().toISOString(),
      }
      return true
    } catch (error) {
      configState = {
        ...configState,
        path: fileInfo.path,
        exists: fileInfo.exists,
        error: error instanceof Error ? error.message : String(error),
        lastErrorAt: new Date().toISOString(),
      }
      return false
    }
  }

  function describeConfigForApi() {
    const passthroughDescription = describePassthrough(passthroughInfo)
    const editableBaseUrl = editableUpstreamUrl(passthrough?.baseUrl)
    return {
      path: configState.path,
      exists: configState.exists,
      error: configState.error,
      lastReloadAt: configState.lastReloadAt,
      envOverrides: configEnvOverrides(configEnv),
      runtimeServer: {
        host: runtime.hostname ?? null,
        port: runtime.port ?? null,
      },
      config: {
        server: { host: config.server.host, port: config.server.port },
        auth: { required: config.tokens.length > 0, tokenCount: config.tokens.length },
        limits: {
          requestTimeoutMs: config.requestTimeoutMs,
          idleTimeoutSeconds: config.idleTimeoutSeconds ?? null,
          maxRequestBytes: config.maxRequestBytes,
          maxConcurrentRequests: config.maxConcurrentRequests,
          maxQueuedRequests: config.maxQueuedRequests,
          bridgeAcquireTimeoutMs: config.bridgeAcquireTimeoutMs,
          bridgeMaxQueue: config.bridgeMaxQueue,
          deleteTimeoutMs: config.deleteTimeoutMs,
          keepSessions: config.keepSessions,
        },
        cors: {
          origins: config.corsOrigins,
          allowPrivateNetwork: config.allowPrivateNetwork,
        },
        aliases: config.aliases,
        metrics: { enabled: config.metricsEnabled },
        remoteMedia: {
          enabled: config.remoteMedia.enabled,
          allowedSchemes: config.remoteMedia.allowedSchemes,
          maxBytes: config.remoteMedia.maxBytes,
          maxItems: config.remoteMedia.maxItems,
          maxTotalItems: config.remoteMedia.maxTotalItems,
          maxRedirects: config.remoteMedia.maxRedirects,
          timeoutMs: config.remoteMedia.timeoutMs,
        },
      },
      passthrough: {
        ...passthroughDescription,
        baseUrl: editableBaseUrl.value,
        redactedBaseUrl: passthroughDescription.baseUrl,
        baseUrlRedacted: editableBaseUrl.redacted,
      },
    }
  }

  function applyPassthroughSubmission(merged, submission) {
    if (submission.baseUrl !== undefined) {
      const submitted = typeof submission.baseUrl === "string" ? submission.baseUrl.trim() : submission.baseUrl
      const submittedRedacted = typeof submitted === "string" && submitted === redactUpstreamUrl(merged.baseUrl)
      if (!(upstreamUrlHasHiddenParts(merged.baseUrl) && submittedRedacted)) merged.baseUrl = submitted
    }
    if (submission.prefix !== undefined) merged.prefix = submission.prefix
    if (submission.unprefixed !== undefined) merged.unprefixed = submission.unprefixed
    if (submission.authHeader !== undefined) merged.authHeader = submission.authHeader
    if (typeof submission.apiKey === "string" && submission.apiKey.trim() !== "") merged.apiKey = submission.apiKey
    else if (submission.clearApiKey === true) delete merged.apiKey
    else if (!merged.apiKey && passthrough?.apiKey) merged.apiKey = passthrough.apiKey
  }

  async function saveConfigUpdate(body) {
    if (!isPlainObject(body)) throw new ProxyError("Request body must be a JSON object.", 400, "invalid_request")
    const submitted = body.config
    if (!isPlainObject(submitted)) throw new ProxyError("'config' object is required.", 400, "invalid_request")
    if (Object.hasOwn(submitted, "tokens")) {
      throw new ProxyError("tokens are not editable from the dashboard; edit the config file or use OPENCODE_LLM_PROXY_TOKEN(S).", 400, "invalid_request")
    }
    const configPath = unifiedConfigPath(configEnv)
    const nextDoc = readRawJsonObject(configPath)
    for (const section of ["server", "limits", "cors", "aliases", "metrics", "remoteMedia"]) {
      if (Object.hasOwn(submitted, section)) nextDoc[section] = submitted[section]
    }

    let legacyPassthroughPath = null
    let legacyPassthroughDoc
    if (Object.hasOwn(body, "passthrough")) {
      const submission = body.passthrough
      const useLegacyFile = passthroughInfo.source === "env" || (passthroughInfo.source === "file" && passthroughInfo.exists)
      if (useLegacyFile) {
        legacyPassthroughPath = passthroughInfo.path
        if (submission === null) {
          legacyPassthroughDoc = null
        } else {
          if (!isPlainObject(submission)) throw new ProxyError("'passthrough' must be an object or null.", 400, "invalid_request")
          const merged = { ...readRawJsonObject(passthroughInfo.path, "Passthrough config file") }
          applyPassthroughSubmission(merged, submission)
          const parsed = parsePassthroughObject(merged)
          if (parsed.error) throw new ProxyError(`passthrough: ${parsed.error}`, 400, "invalid_config")
          legacyPassthroughDoc = merged
        }
      } else if (submission === null) {
        nextDoc.passthrough = null
      } else {
        if (!isPlainObject(submission)) throw new ProxyError("'passthrough' must be an object or null.", 400, "invalid_request")
        const merged = { ...(isPlainObject(nextDoc.passthrough) ? nextDoc.passthrough : {}) }
        applyPassthroughSubmission(merged, submission)
        const parsed = parsePassthroughObject(merged)
        if (parsed.error) throw new ProxyError(`passthrough: ${parsed.error}`, 400, "invalid_config")
        nextDoc.passthrough = merged
      }
    }

    try {
      normalizeConfigFile(nextDoc)
    } catch (error) {
      throw new ProxyError(error instanceof Error ? error.message : String(error), 400, "invalid_config")
    }
    try {
      writePrivateJsonFile(configPath, nextDoc)
      if (legacyPassthroughPath) {
        if (legacyPassthroughDoc === null) {
          try {
            unlinkSync(legacyPassthroughPath)
          } catch (error) {
            if (error?.code !== "ENOENT") throw error
          }
        } else {
          writePrivateJsonFile(legacyPassthroughPath, legacyPassthroughDoc)
        }
      }
    } catch (error) {
      throw new ProxyError(`Failed to write config: ${error instanceof Error ? error.message : String(error)}`, 500, "config_write_failed")
    }
    unifiedConfigCache = null
    configSignature = ""
    refreshConfig(true)
    return describeConfigForApi()
  }

  // Accept both prefixed model ids and the upstream's own ids, so a client
  // that omits the prefix still gets a transparent passthrough instead of the
  // OpenCode session path.
  async function isUpstreamModel(model) {
    if (!passthrough.unprefixed) return false
    const now = Date.now()
    if (!upstreamModelsCache || now - upstreamModelsCache.at > UPSTREAM_MODELS_TTL_MS) {
      let ids = new Set()
      try {
        const response = await fetch(`${passthrough.baseUrl}/v1/models`, {
          headers: applyUpstreamAuth(new Headers(), passthrough),
          signal: AbortSignal.timeout(3000),
        })
        if (response.ok) {
          const data = await response.json()
          ids = new Set((data?.data ?? [])
            .map((entry) => entry?.id)
            .filter((id) => typeof id === "string"))
        }
      } catch {
        // Model discovery is best-effort; prefixed requests still work.
      }
      upstreamModelsCache = { at: now, ids }
    }
    return upstreamModelsCache.ids.has(model)
  }

  async function proxyPassthrough(request, url, body, upstreamModel) {
    const upstreamBody = JSON.stringify({ ...body, model: upstreamModel })
    const headers = passthroughHeaders(request, passthrough)

    let upstream
    try {
      upstream = await fetch(`${passthrough.baseUrl}${url.pathname}${url.search}`, {
        method: "POST",
        headers,
        body: upstreamBody,
        signal: request.signal,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await safeLog(client, "error", "Passthrough request failed", {
        error: message,
        path: url.pathname,
      })
      return badRequest(`Passthrough request failed: ${message}`, 502, request)
    }

    // fetch has already decoded the body, so content-encoding no longer
    // applies. Strip hop-by-hop fields in both directions as well: Bun's server
    // handles connection framing itself.
    const responseHeaders = stripHopByHop(new Headers(upstream.headers), upstream.headers)
    responseHeaders.delete("content-encoding")
    responseHeaders.delete("content-length")
    responseHeaders.set("x-opencode-passthrough", "true")
    for (const [key, value] of Object.entries(commonHeaders(request, config))) {
      responseHeaders.set(key, value)
    }
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders })
  }

  const handleRequest = async (request, capture = {}) => {
    const url = new URL(request.url)
    const origin = request.headers.get("origin")

    if (request.method === "OPTIONS") {
      const method = request.headers.get("access-control-request-method")
      const requestedHeaders = (request.headers.get("access-control-request-headers") ?? "")
        .split(",").map((value) => value.trim().toLowerCase()).filter(Boolean)
      const allowedHeaders = new Set(["authorization", "content-type", "x-opencode-provider", "x-opencode-variant", "x-request-id"])
      const allowedOrigin = origin && (config.corsOrigins.includes("*") || config.corsOrigins.includes(origin))
      if (!allowedOrigin || (method && !["GET", "POST", "OPTIONS"].includes(method)) || requestedHeaders.some((value) => !allowedHeaders.has(value))) {
        return text("CORS preflight rejected", 403, request, config)
      }
      return new Response(null, { status: 204, headers: commonHeaders(request, config) })
    }

    if (origin && !config.corsOrigins.includes("*") && !config.corsOrigins.includes(origin)) {
      return text("Origin not allowed", 403, request, config)
    }

    // The dashboard shell is static and contains no config or secrets. It is
    // served without a bearer token so a browser can load it and prompt for
    // the token; every /api/* call it makes is authenticated normally.
    if (request.method === "GET" && (url.pathname === "/ui" || url.pathname === "/ui/")) {
      return dashboardResponse(request, config)
    }

    if (!isAuthorized(request, config)) {
      return unauthorized(request, config)
    }

    if (passthrough && request.method === "POST" && PASSTHROUGH_PATHS.has(url.pathname)) {
      let rawBody
      try {
        rawBody = await readTextBody(request, config.maxRequestBytes, request.signal)
      } catch (error) {
        if (error instanceof ProxyError) {
          return badRequest(error.message, error.status, request, error.code)
        }
        return badRequest("Failed to read request body.", 400, request)
      }
      let parsedBody
      try {
        parsedBody = JSON.parse(rawBody)
      } catch {
        // Leave malformed JSON to the endpoint-specific handler so each API
        // keeps its native error shape (for example Anthropic's `type: error`).
        parsedBody = undefined
      }
      captureRequestPayload(capture, url.pathname, parsedBody, rawBody)

      if (typeof parsedBody?.model === "string") {
        if (passthrough.prefix && parsedBody.model.startsWith(passthrough.prefix)) {
          return proxyPassthrough(
            request,
            url,
            parsedBody,
            parsedBody.model.slice(passthrough.prefix.length),
          )
        }
        if (passthrough.unprefixed && await isUpstreamModel(parsedBody.model)) {
          return proxyPassthrough(request, url, parsedBody, parsedBody.model)
        }
      }

      // Not a passthrough model: replay the consumed body for the regular
      // OpenCode-backed handler.
      const replayHeaders = new Headers(request.headers)
      replayHeaders.delete("content-length")
      request = new Request(request.url, {
        method: request.method,
        headers: replayHeaders,
        body: rawBody,
        signal: request.signal,
      })
    }

    const started = Date.now()
    const context = createRequestSignal(request, config.requestTimeoutMs)
    let releaseSlot = () => {}
    let deferredCleanup = false
    if (request.method === "POST" && !url.pathname.startsWith("/api/")) {
      try {
        releaseSlot = await acquireRequestSlot(config, context.signal)
      } catch (error) {
        context.finish()
        const status = error instanceof ProxyError ? error.status : 503
        return badRequest(status === 503 ? "The proxy is busy. Try again later." : "Request was cancelled.", status, request)
      }
    }

    const options = {
      signal: context.signal,
      maxRequestBytes: config.maxRequestBytes,
      bridgeAcquireTimeoutMs: config.bridgeAcquireTimeoutMs,
      bridgeMaxQueue: config.bridgeMaxQueue,
      keepSessions: config.keepSessions,
      deleteTimeoutMs: config.deleteTimeoutMs,
    }
    const streamCleanup = once(() => {
      releaseSlot()
      context.finish()
      safeLog(client, "info", "Proxy stream completed", {
        method: request.method,
        path: url.pathname,
        durationMs: Date.now() - started,
      })
    })

    try {

    if (request.method === "GET" && url.pathname === "/api/overview") {
      const host = runtime.hostname ?? url.hostname
      const port = runtime.port ?? (url.port ? Number(url.port) : undefined)
      return json({
        name: "opencode-llm-proxy",
        version: PROXY_VERSION,
        startedAt: new Date(startedAt).toISOString(),
        uptimeMs: Math.max(0, Date.now() - startedAt),
        runtime: process.versions.bun ? `Bun ${process.versions.bun}` : `Node ${process.version}`,
        v2: Boolean(client.v2),
        server: { host, port },
        loopback: isLoopbackHost(host),
        auth: { required: config.tokens.length > 0, tokenCount: config.tokens.length },
        aliases: config.aliases,
        limits: {
          maxRequestBytes: config.maxRequestBytes,
          maxConcurrentRequests: config.maxConcurrentRequests,
          maxQueuedRequests: config.maxQueuedRequests,
          requestTimeoutMs: config.requestTimeoutMs,
          keepSessions: config.keepSessions,
        },
        metrics: { enabled: config.metricsEnabled },
        remoteMedia: {
          enabled: config.remoteMedia.enabled,
          allowedSchemes: config.remoteMedia.allowedSchemes,
          maxBytes: config.remoteMedia.maxBytes,
          maxItems: config.remoteMedia.maxItems,
        },
        passthrough: describePassthrough(passthroughInfo),
        configFile: {
          path: configState.path,
          exists: configState.exists,
          error: configState.error,
          lastReloadAt: configState.lastReloadAt,
        },
      }, 200, {}, request)
    }

    if (request.method === "GET" && url.pathname === "/api/models") {
      try {
        const models = await listModels(client)
        return json({ models, aliases: config.aliases }, 200, {}, request)
      } catch (error) {
        await safeLog(client, "error", "Failed to list models for dashboard", {
          error: error instanceof Error ? error.message : String(error),
        })
        return internalError("Failed to load models from OpenCode.", 500, request)
      }
    }

    if (request.method === "GET" && url.pathname === "/api/requests") {
      const requestedLimit = Number.parseInt(url.searchParams.get("limit") ?? "50", 10)
      const limit = Number.isFinite(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 200) : 50
      return json({ requests: requestLog.list(limit) }, 200, {}, request)
    }

    const requestDetailMatch = request.method === "GET" ? url.pathname.match(/^\/api\/requests\/(\d+)$/) : null
    if (requestDetailMatch) {
      const entry = requestLog.get(Number(requestDetailMatch[1]))
      if (!entry) {
        return json({
          error: { message: "Request not found", type: "invalid_request_error" },
        }, 404, {}, request)
      }
      return json({ request: entry }, 200, {}, request)
    }

    const replayMatch = request.method === "POST" ? url.pathname.match(/^\/api\/requests\/(\d+)\/replay$/) : null
    if (replayMatch) {
      const entry = requestLog.get(Number(replayMatch[1]))
      if (!entry) {
        return json({
          error: { message: "Request not found", type: "invalid_request_error" },
        }, 404, {}, request)
      }
      const bodyless = entry.method === "GET" || entry.method === "HEAD"
      if (!entry.body && !bodyless) {
        return badRequest(
          entry.bodyTruncated
            ? "The captured request body was too large to store and cannot be replayed."
            : "This request has no captured body to replay.",
          400,
          request,
          "replay_unavailable",
        )
      }
      let override = null
      try {
        const overrideText = await readTextBody(request, config.maxRequestBytes, context.signal)
        if (overrideText.trim()) override = JSON.parse(overrideText)
      } catch {
        return badRequest("Replay options must be valid JSON.", 400, request)
      }
      let replayBody = entry.body ?? undefined
      if (override && typeof override === "object" && typeof override.model === "string" && override.model.trim()) {
        let parsed
        try {
          parsed = JSON.parse(entry.body)
        } catch {
          parsed = null
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return badRequest("The captured request body is not a JSON object and cannot override the model.", 400, request)
        }
        parsed.model = override.model.trim()
        replayBody = JSON.stringify(parsed)
      }
      const replayHeaders = new Headers()
      if (replayBody !== undefined) replayHeaders.set("content-type", "application/json")
      if (entry.providerOverride) replayHeaders.set("x-opencode-provider", entry.providerOverride)
      if (entry.variant) replayHeaders.set("x-opencode-variant", entry.variant)
      if (config.tokens.length > 0) replayHeaders.set("authorization", `Bearer ${config.tokens[0]}`)
      const replayRequest = new Request(`${url.origin}${entry.path}${entry.search ?? ""}`, {
        method: entry.method,
        headers: replayHeaders,
        body: replayBody,
        signal: context.signal,
      })
      const replayStarted = Date.now()
      const replayEntry = requestLog.start({
        time: new Date(replayStarted).toISOString(),
        method: entry.method,
        path: entry.path,
        search: entry.search ?? "",
        status: null,
        durationMs: null,
        streaming: false,
        passthrough: false,
        requestId: null,
        model: entry.model ?? null,
        format: entry.format ?? requestFormatLabel(entry.path),
        stream: entry.stream ?? null,
        messageCount: null,
        toolNames: [],
        providerOverride: entry.providerOverride ?? null,
        variant: entry.variant ?? null,
        body: null,
        bodyTruncated: false,
        bodyBytes: 0,
        toolCalls: [],
        responsePreview: null,
        responseBytes: 0,
        responseTruncated: false,
        replayedFrom: entry.id,
      })
      try {
        const replayResponse = await handleRequest(replayRequest, { entry: replayEntry })
        const contentType = replayResponse.headers.get("content-type")
        const { text: responseText, truncated } = await readResponsePreview(replayResponse)
        replayEntry.status = replayResponse.status
        replayEntry.durationMs = Date.now() - replayStarted
        replayEntry.passthrough = replayResponse.headers.get("x-opencode-passthrough") === "true"
        replayEntry.requestId = replayResponse.headers.get("x-request-id") ?? null
        replayEntry.streaming = Boolean(contentType?.includes("text/event-stream") || contentType?.includes("application/x-ndjson"))
        replayEntry.responseBytes = Buffer.byteLength(responseText, "utf8")
        replayEntry.responsePreview = responseText.slice(0, CAPTURE_RESPONSE_PREVIEW_CHARS)
        replayEntry.responseTruncated = truncated
        replayEntry.toolCalls = extractToolCallsFromText(responseText)
        return json({
          ok: replayResponse.ok,
          status: replayResponse.status,
          contentType,
          durationMs: replayEntry.durationMs,
          truncated,
          replayRequestId: replayEntry.id,
          body: responseText,
        }, 200, {}, request)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        replayEntry.status = 500
        replayEntry.durationMs = Date.now() - replayStarted
        replayEntry.responsePreview = message.slice(0, CAPTURE_RESPONSE_PREVIEW_CHARS)
        return json({
          ok: false,
          error: message,
          replayRequestId: replayEntry.id,
        }, 500, {}, request)
      }
    }

    if (request.method === "GET" && url.pathname === "/api/config") {
      return json(describeConfigForApi(), 200, {}, request)
    }

    if ((request.method === "PUT" || request.method === "POST") && url.pathname === "/api/config") {
      let body
      try {
        body = await readJsonBody(request, config.maxRequestBytes, context.signal)
      } catch (error) {
        return badRequest(error.message, error.status ?? 400, request)
      }
      try {
        const updated = await saveConfigUpdate(body)
        return json(updated, 200, {}, request)
      } catch (error) {
        const status = error instanceof ProxyError ? error.status : 500
        return json({
          error: {
            message: error instanceof Error ? error.message : String(error),
            type: "invalid_config",
          },
        }, status, {}, request)
      }
    }

    if (request.method === "GET" && url.pathname === "/api/doctor") {
      const host = runtime.hostname ?? url.hostname
      const port = runtime.port ?? (url.port ? Number(url.port) : undefined)
      const loopback = isLoopbackHost(host)
      const tokenConfigured = config.tokens.length > 0
      const checks = []
      if (configState.error) {
        checks.push({
          id: "config",
          label: "Config file",
          status: "warn",
          message: `Config file error (last good config is still active): ${configState.error}`,
          hint: configState.path,
        })
      } else if (configState.exists) {
        checks.push({
          id: "config",
          label: "Config file",
          status: "ok",
          message: `Loaded from ${configState.path}`,
          hint: configState.lastReloadAt ? `Last reload: ${configState.lastReloadAt}` : undefined,
        })
      } else {
        checks.push({
          id: "config",
          label: "Config file",
          status: "ok",
          message: "No config file yet (using environment/defaults)",
          hint: configState.path,
        })
      }
      checks.push({
        id: "server",
        label: "Server binding",
        status: "ok",
        message: `Listening on ${host}:${port} (${loopback ? "loopback only" : "reachable from the network"})`,
      })
      checks.push({
        id: "auth",
        label: "Authentication",
        status: loopback || tokenConfigured ? "ok" : "error",
        message: tokenConfigured
          ? `${config.tokens.length} bearer token(s) configured`
          : loopback
            ? "No bearer token configured; loopback-only binding is allowed"
            : "Network exposure requires a bearer token",
      })
      try {
        const models = await listModels(client)
        checks.push({
          id: "models",
          label: "Models",
          status: models.length > 0 ? "ok" : "warn",
          message: models.length > 0 ? `${models.length} model(s) available` : "OpenCode returned no models",
        })
      } catch (error) {
        checks.push({
          id: "models",
          label: "Models",
          status: "error",
          message: `Failed to load models: ${error instanceof Error ? error.message : String(error)}`,
        })
      }
      const aliasIssues = validateModelAliases(config.aliases)
      const aliasCount = Object.keys(config.aliases ?? {}).length
      checks.push({
        id: "aliases",
        label: "Model aliases",
        status: aliasIssues.length > 0 ? "warn" : "ok",
        message: aliasIssues.length > 0
          ? aliasIssues.join("; ")
          : aliasCount > 0 ? `${aliasCount} alias(es) configured` : "No model aliases configured",
      })
      if (passthroughInfo.exists && passthroughInfo.error) {
        checks.push({
          id: "passthrough",
          label: "Direct upstream passthrough",
          status: "warn",
          message: `Passthrough disabled: ${passthroughInfo.error}`,
          hint: passthroughInfo.path,
        })
      } else if (passthroughInfo.config) {
        const pt = describePassthrough(passthroughInfo)
        checks.push({
          id: "passthrough",
          label: "Direct upstream passthrough",
          status: "ok",
          message: `Enabled${pt.prefix ? ` for prefix "${pt.prefix}"` : ""} -> ${pt.baseUrl ?? "(configured upstream)"}`,
          hint: pt.path,
        })
      } else {
        checks.push({
          id: "passthrough",
          label: "Direct upstream passthrough",
          status: "ok",
          message: "Not configured (optional)",
          hint: passthroughInfo.path,
        })
      }
      checks.push({
        id: "remote-media",
        label: "Remote media fetching",
        status: config.remoteMedia.enabled ? "warn" : "ok",
        message: config.remoteMedia.enabled
          ? `Enabled (schemes: ${config.remoteMedia.allowedSchemes.join(", ") || "none"})`
          : "Disabled",
      })
      checks.push({
        id: "metrics",
        label: "Prometheus metrics",
        status: "ok",
        message: config.metricsEnabled ? "Enabled at GET /metrics" : "Disabled (OPENCODE_LLM_PROXY_METRICS_ENABLED=false)",
      })
      checks.push({
        id: "sessions",
        label: "Temporary sessions",
        status: config.keepSessions ? "warn" : "ok",
        message: config.keepSessions
          ? "Sessions are kept after each request (OPENCODE_LLM_PROXY_KEEP_SESSIONS=true)"
          : "Deleted after each request",
      })
      return json({
        generatedAt: new Date().toISOString(),
        version: PROXY_VERSION,
        ok: checks.every((check) => check.status !== "error"),
        checks,
      }, 200, {}, request)
    }

    if (request.method === "GET" && url.pathname === "/api/clients") {
      let models = []
      try {
        models = await listModels(client)
      } catch {
        // Snippets still work with the example model when the catalog cannot be loaded.
      }
      return json(createClientSnippets(url.origin, config.tokens.length > 0, models), 200, {}, request)
    }

    if (url.pathname.startsWith("/api/")) {
      return json({
        error: {
          message: "Not found",
          type: "invalid_request_error",
        },
      }, 404, {}, request)
    }

    if (request.method === "GET" && url.pathname === "/health") {
      return json({ healthy: true, service: "opencode-openai-proxy" }, 200, {}, request)
    }

    if (request.method === "GET" && url.pathname === "/metrics" && config.metricsEnabled) {
      return new Response(getMetrics().metrics(), {
        status: 200,
        headers: {
          ...commonHeaders(request, config),
          "content-type": "text/plain; version=0.0.4; charset=utf-8",
        },
      })
    }

    if (request.method === "GET" && url.pathname === "/v1/models") {
      try {
        const models = await listModels(client)
        return json(createModelResponse(models), 200, {}, request)
      } catch (error) {
        await safeLog(client, "error", "Failed to list proxy models", {
          error: error instanceof Error ? error.message : String(error),
        })
        return internalError("Failed to load models from OpenCode.", 500, request)
      }
    }

    if (request.method === "POST" && url.pathname === "/v1/chat/completions") {
      let body
      try {
        body = await readJsonBody(request, config.maxRequestBytes, context.signal)
      } catch (error) {
        return badRequest(error.message, error.status ?? 400, request)
      }
      captureRequestPayload(capture, url.pathname, body)

      if (!body.model) {
        return badRequest("The 'model' field is required.", 400, request)
      }

      if (!Array.isArray(body.messages) || body.messages.length === 0) {
        return badRequest("The 'messages' field must contain at least one message.", 400, request)
      }

      const callerTools = applyOpenAIToolChoice(parseOpenAITools(body), body.tool_choice)
      let format
      let controls
      try {
        validateUnsupportedControls(body)
        format = structuredFormat(body)
        if (format && callerTools.length > 0) throw new ProxyError("Structured output cannot be combined with tools.", 400, "invalid_request")
        controls = generationControls(body)
      } catch (error) {
        return badRequest(error.message, error.status ?? 400, request)
      }

      let candidates
      try {
        const providerOverride = request.headers.get("x-opencode-provider")
        candidates = await resolveModelCandidates(client, body.model, providerOverride, config.aliases)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await safeLog(client, "error", "Proxy completion failed", {
          error: message,
          requestedModel: body.model,
        })
        return badRequest(error instanceof ProxyError ? message : "The requested model is unavailable.", error.status ?? 400, request)
      }

      let prepared
      try {
        prepared = await prepareCanonicalRequest(adaptOpenAIChat(body), config, context.signal, candidates)
      } catch (error) {
        return badRequest(error.message, error.status ?? 400, request, error.code)
      }
      const { messages, system, media } = prepared
      if (!messages[0].content.trim() && media.length === 0) {
        return badRequest("No text content was found in the supplied messages.", 400, request)
      }
      const requestOptions = { ...options, media, format, controls, variant: request.headers.get("x-opencode-variant") ?? undefined }
      let model = candidates[0]

      if (body.stream) {
        const completionID = `chatcmpl_${crypto.randomUUID().replace(/-/g, "")}`
        const now = Math.floor(Date.now() / 1000)

        const queue = createSseQueue()
        let emitted = false

        async function* generateSse() {
          const runPromise = executeStreamingWithFallback(candidates, (candidate) => executePromptStreaming(
            client,
            candidate,
            messages,
            system,
            (delta) => {
              emitted = true
              const chunk = JSON.stringify({
                id: completionID,
                object: "chat.completion.chunk",
                created: now,
                model: model.id,
                choices: [{ index: 0, delta: { role: "assistant", content: delta }, finish_reason: null }],
              })
              queue.enqueue(`data: ${chunk}\n\n`)
            },
            callerTools,
            requestOptions,
          ), () => emitted)
            .then(({ result: streamResult, model: selectedModel }) => {
              model = selectedModel
              if (!emitted && streamResult.content && !(streamResult.toolCalls?.length > 0)) {
                emitted = true
                const chunk = JSON.stringify({ id: completionID, object: "chat.completion.chunk", created: now, model: model.id, choices: [{ index: 0, delta: { role: "assistant", content: streamResult.content }, finish_reason: null }] })
                queue.enqueue(`data: ${chunk}\n\n`)
              }
              const toolCalls = streamResult.toolCalls ?? []
              if (toolCalls.length > 0) {
                const toolCallChunk = JSON.stringify({
                  id: completionID,
                  object: "chat.completion.chunk",
                  created: now,
                  model: model.id,
                  choices: [
                    {
                      index: 0,
                      delta: {
                        role: "assistant",
                        tool_calls: toolCalls.map((call, index) => ({
                          index,
                          id: call.id,
                          type: "function",
                          function: {
                            name: call.name,
                            arguments: JSON.stringify(call.arguments ?? {}),
                          },
                        })),
                      },
                      finish_reason: null,
                    },
                  ],
                })
                queue.enqueue(`data: ${toolCallChunk}\n\n`)
              }

              const finalChunk = JSON.stringify({
                id: completionID,
                object: "chat.completion.chunk",
                created: now,
                model: model.id,
                choices: [
                  {
                    index: 0,
                    delta: {},
                    finish_reason: toolCalls.length > 0 ? "tool_calls" : mapFinishReason(streamResult.finish),
                  },
                ],
                usage: {
                  prompt_tokens: streamResult.tokens.input,
                  completion_tokens: streamResult.tokens.output,
                  total_tokens: streamResult.tokens.input + streamResult.tokens.output,
                },
              })
              queue.enqueue(`data: ${finalChunk}\n\ndata: [DONE]\n\n`)
            })
            .catch(async (err) => {
              const streamError = err instanceof Error ? err.message : String(err)
              await safeLog(client, "error", "Proxy streaming completion failed", {
                error: streamError,
                requestedModel: body.model,
              })
              const errChunk = JSON.stringify({
                error: { message: upstreamErrorMessage(err), type: "server_error" },
              })
              queue.enqueue(`data: ${errChunk}\n\ndata: [DONE]\n\n`)
            })
            .finally(() => {
              queue.finish()
            })

          yield* queue.generateChunks()

          await runPromise
        }

        deferredCleanup = true
        return sseResponse(commonHeaders(request, config), generateSse(), {
          onCancel: (reason) => context.abort(reason),
          onDone: streamCleanup,
        })
      }

      try {
        const executed = await executeWithFallback(candidates, (candidate) =>
          executePrompt(client, body, candidate, messages, system, callerTools, requestOptions))
        model = executed.model
        return json(createChatCompletionResponse(executed.result, model), 200, {}, request)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await safeLog(client, "error", "Proxy completion failed", {
          error: message,
          requestedModel: body.model,
        })
        return badRequest(upstreamErrorMessage(error), error.status ?? 502, request)
      }
    }

    if (request.method === "POST" && url.pathname === "/v1/responses") {
      let body
      try {
        body = await readJsonBody(request, config.maxRequestBytes, context.signal)
      } catch (error) {
        return badRequest(error.message, error.status ?? 400, request)
      }
      captureRequestPayload(capture, url.pathname, body)

      if (!body.model) {
        return badRequest("The 'model' field is required.", 400, request)
      }

      const callerTools = applyOpenAIToolChoice(parseOpenAITools(body), body.tool_choice)
      let format
      let controls
      try {
        validateUnsupportedControls(body)
        format = structuredFormat(body)
        if (format && callerTools.length > 0) throw new ProxyError("Structured output cannot be combined with tools.", 400, "invalid_request")
        controls = generationControls(body)
      } catch (error) {
        return badRequest(error.message, error.status ?? 400, request)
      }

      let candidates
      try {
        const providerOverride = request.headers.get("x-opencode-provider")
        candidates = await resolveModelCandidates(client, body.model, providerOverride, config.aliases)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await safeLog(client, "error", "Proxy responses call failed", {
          error: message,
          requestedModel: body.model,
        })
        return badRequest(error instanceof ProxyError ? message : "The requested model is unavailable.", error.status ?? 400, request)
      }

      let prepared
      try {
        prepared = await prepareCanonicalRequest(adaptOpenAIResponses(body), config, context.signal, candidates)
      } catch (error) {
        return badRequest(error.message, error.status ?? 400, request, error.code)
      }
      const { messages, system, media } = prepared
      if (!messages[0].content.trim() && media.length === 0) {
        return badRequest("The 'input' field must contain at least one text message.", 400, request)
      }
      const requestOptions = { ...options, media, format, controls, variant: request.headers.get("x-opencode-variant") ?? body.reasoning?.effort ?? undefined }
      let model = candidates[0]

      if (body.stream) {
        const responseID = `resp_${crypto.randomUUID().replace(/-/g, "")}`
        const itemID = `msg_${crypto.randomUUID().replace(/-/g, "")}`
        const now = Math.floor(Date.now() / 1000)

        const queue = createSseQueue()
        let emitted = false

        function sseEvent(eventType, data) {
          return `event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`
        }

        async function* generateSse() {
          queue.enqueue(
            sseEvent("response.created", {
              type: "response.created",
              response: {
                id: responseID,
                object: "response",
                created_at: now,
                status: "in_progress",
                model: model.id,
                output: [],
              },
            }),
          )
          let partIndex = 0
          // Accumulate delta tokens so we can populate `text` on output_text.done and content_part.done per the
          // OpenAI Responses API SSE spec (https://platform.openai.com/docs/api-reference/responses-streaming).
          let accumulatedText = ""
          const runPromise = executeStreamingWithFallback(candidates, (candidate) => executePromptStreaming(
            client,
            candidate,
            messages,
            system,
            (delta) => {
              emitted = true
              if (partIndex === 0) {
                queue.enqueue(
                  sseEvent("response.output_item.added", {
                    type: "response.output_item.added",
                    output_index: 0,
                    item: { id: itemID, type: "message", status: "in_progress", role: "assistant", content: [] },
                  }),
                )
                queue.enqueue(
                  sseEvent("response.content_part.added", {
                    type: "response.content_part.added",
                    item_id: itemID,
                    output_index: 0,
                    content_index: 0,
                    part: { type: "output_text", text: "", annotations: [] },
                  }),
                )
                partIndex++
              }
              accumulatedText += delta
              queue.enqueue(
                sseEvent("response.output_text.delta", {
                  type: "response.output_text.delta",
                  item_id: itemID,
                  output_index: 0,
                  content_index: 0,
                  delta,
                }),
              )
            },
            callerTools,
            requestOptions,
          ), () => emitted)
            .then(({ result: streamResult, model: selectedModel }) => {
              model = selectedModel
              if (!emitted && streamResult.content && !(streamResult.toolCalls?.length > 0)) {
                accumulatedText = streamResult.content
                emitted = true
                queue.enqueue(sseEvent("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: itemID, type: "message", status: "in_progress", role: "assistant", content: [] } }))
                queue.enqueue(sseEvent("response.content_part.added", { type: "response.content_part.added", item_id: itemID, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }))
                queue.enqueue(sseEvent("response.output_text.delta", { type: "response.output_text.delta", item_id: itemID, output_index: 0, content_index: 0, delta: accumulatedText }))
                partIndex = 1
              }
              const toolCalls = streamResult.toolCalls ?? []
              if (toolCalls.length > 0) {
                // Each parallel tool call is its own output item with a distinct output_index.
                const outputItems = toolCalls.map((call, index) => {
                  const args = JSON.stringify(call.arguments ?? {})
                  const callItemID = `fc_${crypto.randomUUID().replace(/-/g, "")}`
                  const outputIndex = index
                  queue.enqueue(
                    sseEvent("response.output_item.added", {
                      type: "response.output_item.added",
                      output_index: outputIndex,
                      item: {
                        id: callItemID,
                        type: "function_call",
                        status: "in_progress",
                        call_id: call.id,
                        name: call.name,
                        arguments: "",
                      },
                    }),
                  )
                  queue.enqueue(
                    sseEvent("response.function_call_arguments.delta", {
                      type: "response.function_call_arguments.delta",
                      item_id: callItemID,
                      output_index: outputIndex,
                      delta: args,
                    }),
                  )
                  queue.enqueue(
                    sseEvent("response.function_call_arguments.done", {
                      type: "response.function_call_arguments.done",
                      item_id: callItemID,
                      output_index: outputIndex,
                      arguments: args,
                    }),
                  )
                  const completedItem = {
                    id: callItemID,
                    type: "function_call",
                    status: "completed",
                    call_id: call.id,
                    name: call.name,
                    arguments: args,
                  }
                  queue.enqueue(
                    sseEvent("response.output_item.done", {
                      type: "response.output_item.done",
                      output_index: outputIndex,
                      item: completedItem,
                    }),
                  )
                  return completedItem
                })
                queue.enqueue(
                  sseEvent("response.completed", {
                    type: "response.completed",
                    response: {
                      id: responseID,
                      object: "response",
                      created_at: now,
                      status: "completed",
                      model: model.id,
                      // The Responses API includes the final `output` array on
                      // response.completed (mirroring the empty one on
                      // response.created). Clients such as langchainjs-openai
                      // build the aggregated message from it and throw on
                      // `response.output.map(...)` when the field is missing.
                      output: outputItems,
                      usage: {
                        input_tokens: streamResult.tokens.input,
                        output_tokens: streamResult.tokens.output,
                        total_tokens: streamResult.tokens.input + streamResult.tokens.output,
                      },
                    },
                  }),
                )
                return
              }

              queue.enqueue(
                sseEvent("response.output_text.done", {
                  type: "response.output_text.done",
                  item_id: itemID,
                  output_index: 0,
                  content_index: 0,
                  text: accumulatedText,
                }),
              )
              if (partIndex > 0) {
                // Only emit content_part.done if content_part.added was emitted (i.e. at least one delta arrived).
                // Keeps the content-part lifecycle symmetric per the OpenAI Responses API spec.
                queue.enqueue(
                  sseEvent("response.content_part.done", {
                    type: "response.content_part.done",
                    item_id: itemID,
                    output_index: 0,
                    content_index: 0,
                    part: { type: "output_text", text: accumulatedText, annotations: [] },
                  }),
                )
              }
              const completedMessage = {
                id: itemID,
                type: "message",
                status: "completed",
                role: "assistant",
                content: [{ type: "output_text", text: accumulatedText, annotations: [] }],
              }
              queue.enqueue(
                sseEvent("response.output_item.done", {
                  type: "response.output_item.done",
                  output_index: 0,
                  item: completedMessage,
                }),
              )
              queue.enqueue(
                sseEvent("response.completed", {
                  type: "response.completed",
                  response: {
                    id: responseID,
                    object: "response",
                    created_at: now,
                    status: "completed",
                    model: model.id,
                    // See the tool-call branch above: `output` is required here,
                    // and the message item must carry its content so clients can
                    // build the final answer from `response.output`.
                    output: [completedMessage],
                    usage: {
                      input_tokens: streamResult.tokens.input,
                      output_tokens: streamResult.tokens.output,
                      total_tokens: streamResult.tokens.input + streamResult.tokens.output,
                    },
                  },
                }),
              )
            })
            .catch(async (err) => {
              const errMsg = err instanceof Error ? err.message : String(err)
              await safeLog(client, "error", "Proxy streaming responses call failed", {
                error: errMsg,
                requestedModel: body.model,
              })
              queue.enqueue(
                sseEvent("response.failed", {
                  type: "response.failed",
                  response: {
                    id: responseID,
                    object: "response",
                    created_at: now,
                    status: "failed",
                    error: { message: upstreamErrorMessage(err), code: "server_error" },
                  },
                }),
              )
            })
            .finally(() => {
              queue.finish()
            })

          yield* queue.generateChunks()

          await runPromise
        }

        deferredCleanup = true
        return sseResponse(commonHeaders(request, config), generateSse(), {
          onCancel: (reason) => context.abort(reason),
          onDone: streamCleanup,
        })
      }

      try {
        const executed = await executeWithFallback(candidates, (candidate) =>
          executePrompt(client, body, candidate, messages, system, callerTools, requestOptions))
        model = executed.model
        return json(createResponsesApiResponse(executed.result, model), 200, {}, request)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await safeLog(client, "error", "Proxy responses call failed", {
          error: message,
          requestedModel: body.model,
        })
        return badRequest(upstreamErrorMessage(error), error.status ?? 502, request)
      }
    }

    // -----------------------------------------------------------------------
    // Anthropic Messages API  POST /v1/messages
    // -----------------------------------------------------------------------

    if (request.method === "POST" && url.pathname === "/v1/messages") {
      let body
      try {
        body = await readJsonBody(request, config.maxRequestBytes, context.signal)
      } catch (error) {
        return anthropicBadRequest(error.message, error.status ?? 400, request)
      }
      captureRequestPayload(capture, url.pathname, body)

      if (!body.model) {
        return anthropicBadRequest("The 'model' field is required.", 400, request)
      }

      if (!Array.isArray(body.messages) || body.messages.length === 0) {
        return anthropicBadRequest("The 'messages' field must contain at least one message.", 400, request)
      }

      const callerTools = applyAnthropicToolChoice(parseAnthropicTools(body), body.tool_choice)
      let controls
      try {
        validateUnsupportedControls(body)
        controls = generationControls(body)
      } catch (error) {
        return anthropicBadRequest(error.message, error.status ?? 400, request)
      }

      let candidates
      try {
        const providerOverride = request.headers.get("x-opencode-provider")
        candidates = await resolveModelCandidates(client, body.model, providerOverride, config.aliases)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await safeLog(client, "error", "Anthropic proxy call failed (model resolve)", { error: message, requestedModel: body.model })
        return anthropicBadRequest(error instanceof ProxyError ? message : "The requested model is unavailable.", error.status ?? 400, request)
      }

      let prepared
      try {
        prepared = await prepareCanonicalRequest(adaptAnthropic(body), config, context.signal, candidates)
      } catch (error) {
        return anthropicBadRequest(error.message, error.status ?? 400, request)
      }
      const { messages, system, media } = prepared
      if (!messages[0].content.trim() && media.length === 0) {
        return anthropicBadRequest("No text content was found in the supplied messages.", 400, request)
      }
      const requestOptions = { ...options, media, controls, variant: request.headers.get("x-opencode-variant") ?? undefined }
      let model = candidates[0]

      if (body.stream) {
        const msgID = `msg_${crypto.randomUUID().replace(/-/g, "")}`
        const queue = createSseQueue()
        let emitted = false

        function sseEvent(eventType, data) {
          return `event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`
        }

        async function* generateSse() {
          queue.enqueue(sseEvent("message_start", {
            type: "message_start",
            message: {
              id: msgID,
              type: "message",
              role: "assistant",
              content: [],
              model: model.id,
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 0, output_tokens: 0 },
            },
          }))

          let textBlockStarted = false
          const runPromise = executeStreamingWithFallback(candidates, (candidate) => executePromptStreaming(
            client,
            candidate,
            messages,
            system,
            (delta) => {
              emitted = true
              if (!textBlockStarted) {
                queue.enqueue(sseEvent("content_block_start", {
                  type: "content_block_start",
                  index: 0,
                  content_block: { type: "text", text: "" },
                }))
                textBlockStarted = true
              }
              queue.enqueue(sseEvent("content_block_delta", {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: delta },
              }))
            },
            callerTools,
            requestOptions,
          ), () => emitted)
            .then(({ result: streamResult, model: selectedModel }) => {
              model = selectedModel
              if (!emitted && streamResult.content && !(streamResult.toolCalls?.length > 0)) {
                emitted = true
                textBlockStarted = true
                queue.enqueue(sseEvent("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }))
                queue.enqueue(sseEvent("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: streamResult.content } }))
              }
              const toolCalls = streamResult.toolCalls ?? []
              if (toolCalls.length > 0) {
                if (textBlockStarted) {
                  queue.enqueue(sseEvent("content_block_stop", { type: "content_block_stop", index: 0 }))
                }
                // Each parallel tool call is a separate tool_use content block. Block
                // indexes follow the (optional) leading text block at index 0.
                const baseIndex = textBlockStarted ? 1 : 0
                toolCalls.forEach((call, i) => {
                  const blockIndex = baseIndex + i
                  const argsJson = JSON.stringify(call.arguments ?? {})
                  queue.enqueue(sseEvent("content_block_start", {
                    type: "content_block_start",
                    index: blockIndex,
                    content_block: { type: "tool_use", id: call.id, name: call.name, input: {} },
                  }))
                  queue.enqueue(sseEvent("content_block_delta", {
                    type: "content_block_delta",
                    index: blockIndex,
                    delta: { type: "input_json_delta", partial_json: argsJson },
                  }))
                  queue.enqueue(sseEvent("content_block_stop", { type: "content_block_stop", index: blockIndex }))
                })
                queue.enqueue(sseEvent("message_delta", {
                  type: "message_delta",
                  delta: { stop_reason: "tool_use", stop_sequence: null },
                  usage: { output_tokens: streamResult.tokens.output },
                }))
                queue.enqueue(sseEvent("message_stop", { type: "message_stop" }))
                return
              }

              if (!textBlockStarted) {
                queue.enqueue(sseEvent("content_block_start", {
                  type: "content_block_start",
                  index: 0,
                  content_block: { type: "text", text: "" },
                }))
              }
              queue.enqueue(sseEvent("content_block_stop", { type: "content_block_stop", index: 0 }))
              queue.enqueue(sseEvent("message_delta", {
                type: "message_delta",
                delta: {
                  stop_reason: mapFinishReasonToAnthropic(streamResult.finish),
                  stop_sequence: null,
                },
                usage: { output_tokens: streamResult.tokens.output },
              }))
              queue.enqueue(sseEvent("message_stop", { type: "message_stop" }))
            })
            .catch(async (err) => {
              const errMsg = err instanceof Error ? err.message : String(err)
              await safeLog(client, "error", "Anthropic proxy streaming call failed", { error: errMsg, requestedModel: body.model })
              queue.enqueue(sseEvent("error", { type: "error", error: { type: "api_error", message: upstreamErrorMessage(err) } }))
            })
            .finally(() => {
              queue.finish()
            })

          yield* queue.generateChunks()
          await runPromise
        }

        deferredCleanup = true
        return sseResponse(commonHeaders(request, config), generateSse(), {
          onCancel: (reason) => context.abort(reason),
          onDone: streamCleanup,
        })
      }

      try {
        const executed = await executeWithFallback(candidates, (candidate) =>
          executePrompt(client, body, candidate, messages, system, callerTools, requestOptions))
        model = executed.model
        return json(createAnthropicResponse(executed.result, model), 200, {}, request)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await safeLog(client, "error", "Anthropic proxy call failed", { error: message, requestedModel: body.model })
        return anthropicInternalError(upstreamErrorMessage(error), error.status ?? 502, request)
      }
    }

    // -----------------------------------------------------------------------
    // Google Gemini API  POST /v1beta/models/:model:generateContent (non-streaming)
    //                    POST /v1beta/models/:model:streamGenerateContent (streaming)
    // -----------------------------------------------------------------------

    const isGeminiNonStream = request.method === "POST" && url.pathname.endsWith(":generateContent")
    const isGeminiStream = request.method === "POST" && url.pathname.endsWith(":streamGenerateContent")

    if (isGeminiNonStream || isGeminiStream) {
      const geminiModelName = geminiModelFromPath(url.pathname)
      if (!geminiModelName) {
        return badRequest("Could not extract model name from URL.", 400, request)
      }

      let body
      try {
        body = await readJsonBody(request, config.maxRequestBytes, context.signal)
      } catch (error) {
        return badRequest(error.message, error.status ?? 400, request)
      }
      captureRequestPayload(capture, url.pathname, body)
      if (capture?.entry) capture.entry.model = geminiModelName

      if (!Array.isArray(body.contents) || body.contents.length === 0) {
        return badRequest("The 'contents' field must contain at least one item.", 400, request)
      }

      const callerTools = applyGeminiToolChoice(parseGeminiTools(body), body.toolConfig)
      let format
      let controls
      try {
        format = structuredFormat(body)
        controls = generationControls(body)
      } catch (error) {
        return badRequest(error.message, error.status ?? 400, request)
      }

      let candidates
      try {
        const providerOverride = request.headers.get("x-opencode-provider")
        candidates = await resolveModelCandidates(client, geminiModelName, providerOverride, config.aliases)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await safeLog(client, "error", "Gemini proxy call failed (model resolve)", { error: message, requestedModel: geminiModelName })
        return badRequest(error instanceof ProxyError ? message : "The requested model is unavailable.", error.status ?? 400, request)
      }

      let prepared
      try {
        prepared = await prepareCanonicalRequest(adaptGemini(body), config, context.signal, candidates)
      } catch (error) {
        return badRequest(error.message, error.status ?? 400, request, error.code)
      }
      const { messages, system, media } = prepared
      if (!messages[0].content.trim() && media.length === 0) {
        return badRequest("No text content was found in the supplied contents.", 400, request)
      }
      const requestOptions = { ...options, media, format, controls, variant: request.headers.get("x-opencode-variant") ?? undefined }
      if (isGeminiStream) {
        const queue = createSseQueue()
        let emitted = false

        async function* generateNdJson() {
          const runPromise = executeStreamingWithFallback(candidates, (candidate) => executePromptStreaming(
            client,
            candidate,
            messages,
            system,
            (delta) => {
              emitted = true
              const chunk = JSON.stringify(createGeminiResponse(delta, null, null))
              queue.enqueue(chunk + "\n")
            },
            callerTools,
            requestOptions,
          ), () => emitted)
            .then(({ result: streamResult }) => {
              if (!emitted && streamResult.content && !(streamResult.toolCalls?.length > 0)) {
                emitted = true
                queue.enqueue(JSON.stringify(createGeminiResponse(streamResult.content, null, null)) + "\n")
              }
              const toolCalls = streamResult.toolCalls ?? []
              if (toolCalls.length > 0) {
                queue.enqueue(JSON.stringify(createGeminiResponse("", null, null, toolCalls)) + "\n")
              }
              const finalChunk = JSON.stringify(createGeminiResponse("", streamResult.finish, streamResult.tokens))
              queue.enqueue(finalChunk + "\n")
            })
            .catch(async (err) => {
              const errMsg = err instanceof Error ? err.message : String(err)
              await safeLog(client, "error", "Gemini proxy streaming call failed", { error: errMsg, requestedModel: geminiModelName })
              const errChunk = JSON.stringify({ error: { code: 502, message: upstreamErrorMessage(err), status: "UNAVAILABLE" } })
              queue.enqueue(errChunk + "\n")
            })
            .finally(() => {
              queue.finish()
            })

          yield* queue.generateChunks()
          await runPromise
        }

        deferredCleanup = true
        return streamResponse({
          ...commonHeaders(request, config),
          "content-type": "application/x-ndjson; charset=utf-8",
        }, generateNdJson(), {
          onCancel: (reason) => context.abort(reason),
          onDone: streamCleanup,
        })
      }

      try {
        const executed = await executeWithFallback(candidates, (candidate) =>
          executePrompt(client, body, candidate, messages, system, callerTools, requestOptions))
        const result = executed.result
        const finish = result.completion.data.info?.finish
        const tokens = result.completion.data.info?.tokens
        return json(createGeminiResponse(result.content, finish, tokens, result.toolCalls), 200, {}, request)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await safeLog(client, "error", "Gemini proxy call failed", { error: message, requestedModel: geminiModelName })
        return badRequest(upstreamErrorMessage(error), error.status ?? 502, request)
      }
    }

    return text("Not found", 404, request, config)
    } finally {
      if (!deferredCleanup) {
        releaseSlot()
        context.finish()
        safeLog(client, "info", "Proxy request completed", {
          method: request.method,
          path: url.pathname,
          durationMs: Date.now() - started,
        })
      }
    }
  }

  return async (request) => {
    refreshConfig()
    const started = Date.now()
    const url = new URL(request.url)
    const loggable = request.method !== "OPTIONS"
      && !url.pathname.startsWith("/api/")
      && url.pathname !== "/ui"
      && url.pathname !== "/ui/"
      && url.pathname !== "/favicon.ico"
    const logEntry = loggable
      ? requestLog.start({
          time: new Date(started).toISOString(),
          method: request.method,
          path: url.pathname,
          search: url.search,
          status: null,
          durationMs: null,
          streaming: false,
          passthrough: false,
          requestId: null,
          model: null,
          format: requestFormatLabel(url.pathname),
          stream: null,
          messageCount: null,
          toolNames: [],
          providerOverride: request.headers.get("x-opencode-provider") ?? null,
          variant: request.headers.get("x-opencode-variant") ?? null,
          body: null,
          bodyTruncated: false,
          bodyBytes: 0,
          toolCalls: [],
          responsePreview: null,
          responseBytes: 0,
          responseTruncated: false,
        })
      : null
    const response = await handleRequest(request, logEntry ? { entry: logEntry } : {})
    const details = {
      method: request.method,
      pathname: url.pathname,
      status: response.status,
    }
    if (logEntry) {
      logEntry.status = response.status
      logEntry.passthrough = response.headers.get("x-opencode-passthrough") === "true"
      logEntry.requestId = response.headers.get("x-request-id") ?? null
    }
    const contentType = response.headers.get("content-type") ?? ""
    const streaming = contentType.includes("text/event-stream") || contentType.includes("application/x-ndjson")
    if (streaming && response.body) {
      if (logEntry) logEntry.streaming = true
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let capturedText = ""
      let capturedBytes = 0
      let totalBytes = 0
      let captureTruncated = false
      const finish = once(() => {
        const durationMs = Date.now() - started
        getMetrics().recordHttpCompletion({ ...details, durationMs })
        if (logEntry) {
          logEntry.durationMs = durationMs
          logEntry.responseBytes = totalBytes
          logEntry.responseTruncated = captureTruncated
          const text = capturedText + decoder.decode()
          if (text) {
            logEntry.responsePreview = text.slice(0, CAPTURE_RESPONSE_PREVIEW_CHARS)
            logEntry.toolCalls = extractToolCallsFromText(text)
          }
        }
      })
      const body = new ReadableStream({
        async pull(controller) {
          try {
            const { done, value } = await reader.read()
            if (done) {
              controller.close()
              finish()
            } else {
              if (logEntry && value) {
                totalBytes += value.byteLength
                if (!captureTruncated && capturedBytes < CAPTURE_STREAM_LIMIT_BYTES) {
                  const remaining = CAPTURE_STREAM_LIMIT_BYTES - capturedBytes
                  const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value
                  capturedText += decoder.decode(slice, { stream: true })
                  capturedBytes += slice.byteLength
                  if (value.byteLength > remaining) captureTruncated = true
                } else if (value.byteLength > 0) {
                  captureTruncated = true
                }
              }
              controller.enqueue(value)
            }
          } catch (error) {
            controller.error(error)
            finish()
          }
        },
        async cancel(reason) {
          try {
            await reader.cancel(reason)
          } finally {
            finish()
          }
        },
      })
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
    }
    const durationMs = Date.now() - started
    getMetrics().recordHttpCompletion({ ...details, durationMs })
    if (logEntry) {
      logEntry.durationMs = durationMs
      if (contentType.includes("application/json") && typeof response.clone === "function") {
        try {
          const clone = response.clone()
          clone.text().then((text) => {
            logEntry.responseBytes = Buffer.byteLength(text, "utf8")
            logEntry.responsePreview = text.slice(0, CAPTURE_RESPONSE_PREVIEW_CHARS)
            logEntry.toolCalls = extractToolCallsFromText(text)
          }).catch(() => {})
        } catch {
          // Response cloning is best-effort capture only.
        }
      }
    }
    return response
  }
}

async function startProxyServer(client) {
  const state = getState()
  if (state.started) {
    return null
  }

  let hostname
  let port
  let config
  try {
    const fileInfo = inspectUnifiedConfigFile()
    if (fileInfo.error) {
      throw new ProxyError(`Invalid config file ${fileInfo.path}: ${fileInfo.error}`, 500, "invalid_config")
    }
    config = loadConfig()
    hostname = config.server.host
    port = config.server.port
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ProxyError("Proxy port must be between 1 and 65535.", 500, "invalid_config")
    const loopback = isLoopbackHost(hostname)
    if (!loopback && config.tokens.length === 0) {
      throw new ProxyError("A bearer token is required when binding beyond loopback.", 500, "invalid_config")
    }
  } catch (error) {
    await safeLog(client, "warn", "OpenAI proxy configuration is invalid", {
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }

  let server
  try {
    server = Bun.serve({
      hostname,
      port,
      idleTimeout: resolveIdleTimeoutSeconds(config),
      fetch: createProxyFetchHandler(client, { hostname, port, startedAt: Date.now() }),
    })
  } catch (error) {
    // Never fail OpenCode startup because the proxy port is busy.
    await safeLog(client, "warn", "OpenAI proxy server failed to start", {
      hostname,
      port,
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }

  state.started = true
  state.server = server

  // Safe teardown: reap stale leaked "Proxy:" sessions now and periodically
  // (fire-and-forget; never blocks or fails startup).
  state.sweepTimer = scheduleSessionSweeps(client)

  await safeLog(client, "info", "OpenAI proxy server started", {
    hostname,
    port,
    protected: config.tokens.length > 0,
  })
  return server
}

export const OpenAIProxyPlugin = async ({ client }) => {
  const server = await startProxyServer(client)
  if (!server) {
    return {}
  }

  return {
    "chat.params": async (input, output) => {
      const controls = getState().generationControls?.get(input.sessionID)
      if (!controls) return
      if (controls.temperature !== undefined) output.temperature = controls.temperature
      if (controls.topP !== undefined) output.topP = controls.topP
      if (controls.topK !== undefined) output.topK = controls.topK
      if (controls.maxTokens !== undefined) {
        output.maxOutputTokens = capMaxTokens(controls.maxTokens, output.maxOutputTokens, input.model?.limit?.output)
      }
    },
  }
}

// OpenCode V2 loads one plugin instance per location, all in the same process. The proxy server is
// shared: it serves requests through the first live instance and moves on to another one when that
// instance unloads, stopping only when the last one is gone.
export async function setupV2(ctx) {
  const state = getState()
  const backend = createV2Backend(ctx)
  await backend.install()

  state.v2Backends ??= []
  state.v2Backends.push(backend)
  if (!state.v2Client) {
    const current = () => state.v2Backends[0]
    state.v2Client = {
      v2: true,
      listModels: (...args) => current().listModels(...args),
      runTurn: (...args) => current().runTurn(...args),
      log: (...args) => current().log(...args),
    }
  }

  const server = await startProxyServer(state.v2Client)
  if (server) state.v2Server = server

  return async () => {
    state.v2Backends = state.v2Backends.filter((entry) => entry !== backend)
    if (state.v2Backends.length > 0 || !state.v2Server) return
    const owned = state.v2Server
    state.v2Server = undefined
    state.v2Client = undefined
    state.started = false
    state.server = undefined
    await owned.stop(true)
  }
}

// One default export serves both OpenCode generations: V1 invokes `server`,
// V2 invokes `setup` (https://opencode.ai/v2/docs/build/plugins/migrate-v1).
//
// V1: opencode's plugin loader (readV1Plugin in
// packages/opencode/src/plugin/shared.ts) prefers a default export of this
// shape and invokes only `server`. Without it, the loader falls back to the
// legacy path, which invokes EVERY function-typed export as if it were the
// plugin — the pure helpers (buildPrompt, mapFinishReason, ...) then throw on
// the plugin-init argument and every worker logs "failed to load plugin"
// (see issue #86). Exporting the descriptor keeps all named exports intact
// for direct imports and tests.
export default { id: "opencode-llm-proxy", setup: setupV2, server: OpenAIProxyPlugin }
