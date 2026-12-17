// OpenCode V2 TUI plugin entrypoint (`./tui` export). Registers a `/llm-proxy`
// slash command, command-palette entry, and optional keybinding. The plugin is a
// plain `{ id, setup }` definition so it works without importing
// @opencode/plugin/tui at runtime; OpenCode resolves the TUI host APIs itself.

import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

function envValue(env, name) {
  const value = env[name]
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function readUnifiedConfig(env) {
  const home = envValue(env, "HOME") || envValue(env, "USERPROFILE") || homedir()
  const configPath = envValue(env, "OPENCODE_LLM_PROXY_CONFIG") || join(home, ".config", "opencode", "llm-proxy.json")
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8"))
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null
  } catch {
    // Missing or invalid config file.
    return null
  }
}

export function proxyBaseUrl(env = process.env) {
  const config = readUnifiedConfig(env)
  const configHost = typeof config?.server?.host === "string" && config.server.host.trim() ? config.server.host.trim() : undefined
  const rawHost = envValue(env, "OPENCODE_LLM_PROXY_HOST") || configHost || "127.0.0.1"
  const host = rawHost === "0.0.0.0" || rawHost === "::" || rawHost === "[::]" ? "127.0.0.1" : rawHost
  const configPort = Number.isInteger(config?.server?.port) && config.server.port >= 1 && config.server.port <= 65535
    ? String(config.server.port)
    : undefined
  const rawPort = envValue(env, "OPENCODE_LLM_PROXY_PORT") || configPort || "4010"
  const port = /^\d+$/.test(rawPort) ? rawPort : "4010"
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
  return `http://${formattedHost}:${port}`
}

export function proxyDashboardUrl(env = process.env) {
  return `${proxyBaseUrl(env)}/ui`
}

export function proxyToken(env = process.env) {
  const single = envValue(env, "OPENCODE_LLM_PROXY_TOKEN")
  if (single) return single
  const list = envValue(env, "OPENCODE_LLM_PROXY_TOKENS")
  if (list) {
    try {
      const tokens = JSON.parse(list)
      if (Array.isArray(tokens) && typeof tokens[0] === "string" && tokens[0].trim()) return tokens[0].trim()
    } catch {
      // Ignore malformed token list; the dashboard still prompts for a token.
    }
  }
  const parsed = readUnifiedConfig(env)
  if (Array.isArray(parsed?.tokens) && typeof parsed.tokens[0] === "string" && parsed.tokens[0].trim()) {
    return parsed.tokens[0].trim()
  }
  return undefined
}

function openInBrowser(url) {
  const platform = process.platform
  let command = "xdg-open"
  let args = [url]
  if (platform === "darwin") {
    command = "open"
  } else if (platform === "win32") {
    command = "cmd"
    args = ["/c", "start", "", url]
  }
  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true })
    child.on("error", () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}

async function fetchOverview(baseUrl, token) {
  try {
    const headers = token ? { authorization: `Bearer ${token}` } : {}
    const response = await fetch(`${baseUrl}/api/overview`, {
      headers,
      signal: AbortSignal.timeout(1500),
    })
    if (response.status === 401) return { authRequired: true }
    if (!response.ok) return { error: `HTTP ${response.status}` }
    return await response.json()
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

function statusMessage(url, overview) {
  if (!overview) return `${url} is not reachable. Start OpenCode with the plugin loaded.`
  if (overview.error) return `${url} is not reachable (${overview.error}).`
  if (overview.authRequired) return `${url} requires a bearer token; open the dashboard and enter it.`
  const parts = [
    `v${overview.version ?? "unknown"}`,
    overview.v2 ? "OpenCode V2" : "OpenCode V1",
    overview.auth?.required ? "bearer auth configured" : "no auth (loopback)",
    overview.passthrough?.enabled ? `passthrough ${overview.passthrough.prefix || overview.passthrough.baseUrl || "enabled"}` : "passthrough off",
  ]
  if (overview.configFile?.error) parts.push("config error (last good config active)")
  return `${url} - ${parts.join(", ")}`
}

export function proxyStatus(overview, env = process.env) {
  const url = proxyDashboardUrl(env)
  const message = statusMessage(url, overview)
  if (!overview || overview.error) return { tone: "error", label: "○ LLM proxy offline", message }
  if (overview.authRequired) return { tone: "warning", label: "● LLM proxy auth", message }
  if (overview.configFile?.error) return { tone: "warning", label: "! LLM proxy config", message }
  return { tone: "ok", label: "● LLM proxy connected", message }
}

function statusColor(context, tone) {
  const theme = context.theme ?? {}
  const text = theme.text ?? {}
  const feedback = text.feedback ?? {}
  if (tone === "ok") return feedback.success?.base ?? theme.success ?? text.base ?? theme.muted
  if (tone === "warning") return feedback.warning?.base ?? theme.warning ?? text.base
  if (tone === "error") return feedback.error?.base ?? theme.error ?? text.base
  return theme.muted ?? text.muted ?? text.base
}

function toastVariant(tone) {
  if (tone === "ok") return "success"
  if (tone === "warning") return "warning"
  if (tone === "error") return "error"
  return "info"
}

async function loadTuiRuntime() {
  const [solid, jsxRuntime] = await Promise.all([
    import("solid-js"),
    import("@opentui/solid/jsx-runtime"),
  ])
  return { createSignal: solid.createSignal, jsx: jsxRuntime.jsx }
}

const STATUS_POLL_MS = 8000

export function createTuiPlugin(deps = {}) {
  const env = deps.env ?? process.env
  const openUrl = deps.openUrl ?? openInBrowser
  const getOverview = deps.fetchOverview ?? fetchOverview
  const runtimePromise = deps.runtime ? Promise.resolve(deps.runtime) : null
  const pollMs = deps.statusPollMs ?? STATUS_POLL_MS

  return {
    id: "opencode-llm-proxy.tui",
    setup(context) {
      let disposed = false
      let stopSlots = null
      let updateStatus = null

      const registerStatusSlot = async () => {
        if (typeof context.ui?.slot !== "function") return
        let runtime
        try {
          runtime = await (runtimePromise ?? loadTuiRuntime())
        } catch {
          // Older TUI hosts may not expose the Solid/OpenTUI runtime. The
          // slash command still works without the footer status contribution.
          return
        }
        if (disposed || !runtime?.createSignal || !runtime?.jsx) return
        const [status, setStatus] = runtime.createSignal({
          tone: "muted",
          label: "○ LLM proxy checking",
          message: `${proxyDashboardUrl(env)} - checking...`,
        })
        updateStatus = (overview) => {
          if (!disposed) setStatus(proxyStatus(overview, env))
        }
        let refreshing = false
        const refresh = async () => {
          if (refreshing || disposed) return
          refreshing = true
          try {
            updateStatus(await getOverview(proxyBaseUrl(env), proxyToken(env)))
          } catch (error) {
            updateStatus({ error: error instanceof Error ? error.message : String(error) })
          } finally {
            refreshing = false
          }
        }
        refresh()
        const timer = setInterval(refresh, pollMs)
        timer.unref?.()
        const render = () => runtime.jsx("text", {
          get fg() {
            return statusColor(context, status().tone)
          },
          get children() {
            return status().label
          },
        })
        const unregisters = []
        const claims = [
          { append: "home.footer.status" },
          { append: "prompt.footer.status" },
          { prepend: "sidebar.content" },
        ]
        for (const claim of claims) {
          try {
            const unregister = context.ui.slot({ ...claim, render })
            if (typeof unregister === "function") unregisters.push(unregister)
          } catch {
            // A slot path may not exist on older TUI versions.
          }
        }
        stopSlots = () => {
          disposed = true
          clearInterval(timer)
          for (const unregister of unregisters) {
            try {
              unregister()
            } catch {
              // Ignore cleanup errors during TUI shutdown.
            }
          }
        }
      }
      registerStatusSlot().catch(() => {})

      context.keymap.layer(() => ({
        mode: "global",
        priority: 10,
        commands: [{
          id: "opencode-llm-proxy.dashboard",
          title: "Open LLM proxy dashboard",
          description: "Show proxy status or open the local dashboard in a browser",
          group: "LLM Proxy",
          palette: true,
          slash: { name: "llm-proxy", aliases: ["llmproxy"], arguments: true },
          enabled: () => true,
          suggested: true,
          run: async (input) => {
            const argument = String(input ?? "").trim().toLowerCase()
            const url = proxyDashboardUrl(env)
            if (argument === "url") {
              context.ui.toast.show({ title: "LLM proxy", message: url, variant: "info" })
              return
            }
            if (argument === "status") {
              const overview = await getOverview(proxyBaseUrl(env), proxyToken(env))
              updateStatus?.(overview)
              const status = proxyStatus(overview, env)
              context.ui.toast.show({
                title: "LLM proxy",
                message: status.message,
                variant: toastVariant(status.tone),
              })
              return
            }
            const opened = openUrl(url)
            context.ui.toast.show({
              title: "LLM proxy",
              message: opened ? `${url} - opened in browser` : `Open ${url} in your browser`,
              variant: "info",
            })
          },
        }],
      }))

      return () => {
        disposed = true
        stopSlots?.()
      }
    },
  }
}

export default createTuiPlugin()
