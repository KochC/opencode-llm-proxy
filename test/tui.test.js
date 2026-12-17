import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import defaultPlugin, { createTuiPlugin, proxyBaseUrl, proxyDashboardUrl, proxyStatus, proxyToken } from "../tui.js"

test("TUI plugin is exported through ./tui and exposes the expected definition", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  assert.equal(pkg.exports["./tui"], "./tui.js")
  assert.ok(pkg.files.includes("tui.js"))
  assert.equal(defaultPlugin.id, "opencode-llm-proxy.tui")
  assert.equal(typeof defaultPlugin.setup, "function")
})

test("proxy URL helpers normalize wildcard binds, IPv6 hosts, and config-file server settings", () => {
  assert.equal(proxyBaseUrl({ OPENCODE_LLM_PROXY_HOST: "0.0.0.0", OPENCODE_LLM_PROXY_PORT: "4099" }), "http://127.0.0.1:4099")
  assert.equal(proxyDashboardUrl({ OPENCODE_LLM_PROXY_HOST: "0.0.0.0", OPENCODE_LLM_PROXY_PORT: "4099" }), "http://127.0.0.1:4099/ui")
  assert.equal(proxyBaseUrl({ OPENCODE_LLM_PROXY_HOST: "::1", OPENCODE_LLM_PROXY_PORT: "4010" }), "http://[::1]:4010")
  assert.equal(proxyBaseUrl({}), "http://127.0.0.1:4010")

  const dir = mkdtempSync(join(tmpdir(), "llm-proxy-tui-url-"))
  const configPath = join(dir, "llm-proxy.json")
  writeFileSync(configPath, JSON.stringify({ server: { host: "127.0.0.1", port: 4321 } }))
  assert.equal(proxyBaseUrl({ HOME: dir, OPENCODE_LLM_PROXY_CONFIG: configPath }), "http://127.0.0.1:4321")
  assert.equal(proxyBaseUrl({ OPENCODE_LLM_PROXY_CONFIG: configPath, OPENCODE_LLM_PROXY_PORT: "4400" }), "http://127.0.0.1:4400")
})

test("proxyToken reads env token, token list, then config file tokens", () => {
  assert.equal(proxyToken({ OPENCODE_LLM_PROXY_TOKEN: " single " }), "single")
  assert.equal(proxyToken({ OPENCODE_LLM_PROXY_TOKENS: '["first","second"]' }), "first")
  const dir = mkdtempSync(join(tmpdir(), "llm-proxy-tui-"))
  const configPath = join(dir, "llm-proxy.json")
  writeFileSync(configPath, JSON.stringify({ tokens: ["file-token"] }))
  assert.equal(proxyToken({ OPENCODE_LLM_PROXY_CONFIG: configPath, HOME: dir }), "file-token")
  assert.equal(proxyToken({ HOME: dir, OPENCODE_LLM_PROXY_CONFIG: join(dir, "missing.json") }), undefined)
})

test("TUI plugin registers /llm-proxy and handles url, status, and open", async () => {
  const layers = []
  const toasts = []
  const opened = []
  const fetchCalls = []
  const context = {
    keymap: {
      layer(factory) {
        layers.push(factory())
      },
    },
    ui: {
      toast: {
        show(options) {
          toasts.push(options)
        },
      },
    },
  }
  const plugin = createTuiPlugin({
    env: { OPENCODE_LLM_PROXY_HOST: "127.0.0.1", OPENCODE_LLM_PROXY_PORT: "4310", OPENCODE_LLM_PROXY_TOKEN: "tui-token" },
    openUrl(url) {
      opened.push(url)
      return true
    },
    async fetchOverview(baseUrl, token) {
      fetchCalls.push({ baseUrl, token })
      return {
        version: "1.2.3",
        v2: true,
        auth: { required: true },
        passthrough: { enabled: true, prefix: "up/" },
      }
    },
  })

  plugin.setup(context)
  assert.equal(layers.length, 1)
  assert.equal(layers[0].mode, "global")
  assert.equal(layers[0].commands.length, 1)
  const command = layers[0].commands[0]
  assert.equal(command.id, "opencode-llm-proxy.dashboard")
  assert.equal(command.palette, true)
  assert.equal(command.slash.name, "llm-proxy")
  assert.deepEqual(command.slash.aliases, ["llmproxy"])
  assert.equal(command.enabled(), true)

  await command.run("url")
  assert.equal(toasts.at(-1).message, "http://127.0.0.1:4310/ui")
  assert.equal(opened.length, 0)

  await command.run("status")
  assert.deepEqual(fetchCalls.at(-1), { baseUrl: "http://127.0.0.1:4310", token: "tui-token" })
  assert.match(toasts.at(-1).message, /v1\.2\.3/)
  assert.match(toasts.at(-1).message, /OpenCode V2/)
  assert.match(toasts.at(-1).message, /passthrough up\//)
  assert.equal(opened.length, 0)

  await command.run("")
  assert.deepEqual(opened, ["http://127.0.0.1:4310/ui"])
  assert.match(toasts.at(-1).message, /opened in browser/)
})

test("TUI status explains connected, config-error, auth-protected, and unreachable proxies", async () => {
  const connected = proxyStatus({ version: "1.2.3", v2: true, auth: { required: false }, configFile: { error: null }, passthrough: { enabled: false } }, {})
  assert.equal(connected.label, "● LLM proxy connected")
  assert.equal(connected.tone, "ok")
  assert.match(connected.message, /OpenCode V2/)

  const configError = proxyStatus({ version: "1.2.3", auth: { required: false }, configFile: { error: "Invalid JSON" } }, {})
  assert.equal(configError.label, "! LLM proxy config")
  assert.equal(configError.tone, "warning")
  assert.match(configError.message, /config error/)

  const toasts = []
  const context = {
    keymap: { layer(factory) { this.layerValue = factory() } },
    ui: { toast: { show(options) { toasts.push(options) } } },
  }

  const authPlugin = createTuiPlugin({
    env: {},
    fetchOverview: async () => ({ authRequired: true }),
  })
  authPlugin.setup(context)
  await context.keymap.layerValue.commands[0].run("status")
  assert.match(toasts.at(-1).message, /requires a bearer token/)
  assert.equal(toasts.at(-1).variant, "warning")

  const unreachablePlugin = createTuiPlugin({
    env: {},
    fetchOverview: async () => ({ error: "connect ECONNREFUSED" }),
  })
  unreachablePlugin.setup(context)
  await context.keymap.layerValue.commands[0].run("status")
  assert.match(toasts.at(-1).message, /not reachable \(connect ECONNREFUSED\)/)
  assert.equal(toasts.at(-1).variant, "error")

  const healthyPlugin = createTuiPlugin({
    env: {},
    fetchOverview: async () => ({ version: "1.2.3", v2: true, auth: { required: false }, passthrough: { enabled: false } }),
  })
  healthyPlugin.setup(context)
  await context.keymap.layerValue.commands[0].run("status")
  assert.equal(toasts.at(-1).variant, "success")
})

test("TUI plugin registers live footer status slots and updates them with proxy status", async () => {
  const theme = {
    muted: "#888",
    text: {
      base: "#fff",
      muted: "#aaa",
      feedback: {
        success: { base: "#1f0" },
        warning: { base: "#fa0" },
        error: { base: "#f00" },
      },
    },
  }
  let signalValue
  let setSignal
  const runtime = {
    createSignal(initial) {
      signalValue = initial
      setSignal = (next) => {
        signalValue = typeof next === "function" ? next(signalValue) : next
      }
      return [() => signalValue, setSignal]
    },
    jsx(type, props) {
      return { type, props }
    },
  }
  const slots = []
  const toasts = []
  const layer = { commands: [] }
  const context = {
    theme,
    keymap: {
      layer(factory) {
        Object.assign(layer, factory())
      },
    },
    ui: {
      toast: { show(options) { toasts.push(options) } },
      slot(claim) {
        const entry = { ...claim, removed: false }
        slots.push(entry)
        return () => {
          entry.removed = true
        }
      },
    },
  }
  let overview = {
    version: "1.13.1",
    v2: true,
    auth: { required: true },
    configFile: { error: null },
    passthrough: { enabled: false },
  }
  const plugin = createTuiPlugin({
    env: { OPENCODE_LLM_PROXY_HOST: "127.0.0.1", OPENCODE_LLM_PROXY_PORT: "4010" },
    runtime,
    statusPollMs: 60_000,
    fetchOverview: async () => overview,
    openUrl: () => true,
  })
  const cleanup = plugin.setup(context)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(slots.length, 3)
  assert.equal(slots[0].append, "home.footer.status")
  assert.equal(slots[1].append, "prompt.footer.status")
  assert.equal(slots[2].prepend, "sidebar.content")
  let rendered = slots[0].render()
  assert.equal(slots[2].render().props.children, "● LLM proxy connected")
  assert.equal(rendered.type, "text")
  assert.equal(rendered.props.children, "● LLM proxy connected")
  assert.equal(rendered.props.fg, "#1f0")

  const command = layer.commands[0]
  overview = { authRequired: true }
  await command.run("status")
  assert.equal(toasts.at(-1).variant, "warning")
  rendered = slots[0].render()
  assert.equal(rendered.props.children, "● LLM proxy auth")
  assert.equal(rendered.props.fg, "#fa0")

  overview = { error: "connect ECONNREFUSED" }
  await command.run("status")
  assert.equal(toasts.at(-1).variant, "error")
  rendered = slots[0].render()
  assert.equal(rendered.props.children, "○ LLM proxy offline")
  assert.equal(rendered.props.fg, "#f00")

  overview = { version: "1.13.1", v2: true, auth: { required: false }, configFile: { error: "Invalid JSON" } }
  await command.run("status")
  rendered = slots[0].render()
  assert.equal(rendered.props.children, "! LLM proxy config")
  assert.equal(rendered.props.fg, "#fa0")

  cleanup()
  assert.ok(slots.every((slot) => slot.removed))
})
