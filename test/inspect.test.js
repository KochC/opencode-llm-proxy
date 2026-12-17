import assert from "node:assert/strict"
import { Buffer } from "node:buffer"
import { mkdtempSync } from "node:fs"
import http from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { beforeEach } from "node:test"

import { createProxyFetchHandler, extractToolCallsFromText } from "../index.js"

beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("OPENCODE_LLM_PROXY_")) delete process.env[name]
  }
  process.env.HOME = mkdtempSync(join(tmpdir(), "llm-proxy-inspect-home-"))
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

function createToolCallClient() {
  let capturedSlotName = null
  return {
    app: { log: async () => {} },
    tool: { ids: async () => ({ data: [] }) },
    config: {
      providers: async () => ({
        data: {
          providers: [{
            id: "openai",
            models: {
              first: { id: "first", name: "First Model", capabilities: { input: ["text"], tools: true }, limit: { context: 100000, output: 4096 }, status: "active" },
              second: { id: "second", name: "Second Model", capabilities: { input: ["text"], tools: true }, limit: { context: 100000, output: 4096 }, status: "active" },
            },
          }],
        },
      }),
    },
    mcp: {
      disconnect: async () => {
        throw new Error("not connected")
      },
      add: async ({ body }) => {
        capturedSlotName = body.name
        return { data: {} }
      },
    },
    session: {
      create: async () => ({ data: { id: "sess-tool-1" } }),
      promptAsync: async () => {},
      abort: async () => ({ data: true }),
      delete: async () => ({ data: true }),
      messages: async () => ({
        data: [{
          info: {
            role: "assistant",
            tokens: { input: 5, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
            finish: "tool_calls",
          },
          parts: [],
        }],
      }),
    },
    event: {
      subscribe: async () => ({
        stream: (async function* () {
          const tool = `${capturedSlotName}_get_weather`
          yield {
            type: "message.part.updated",
            properties: {
              part: { sessionID: "sess-tool-1", messageID: "msg-1", type: "tool", tool, callID: "call_1", state: { status: "pending", input: {} } },
            },
          }
          yield {
            type: "message.part.updated",
            properties: {
              part: { sessionID: "sess-tool-1", messageID: "msg-1", type: "tool", tool, callID: "call_1", state: { status: "running", input: { city: "NYC" } } },
            },
          }
          yield {
            type: "message.part.updated",
            properties: { part: { sessionID: "sess-tool-1", messageID: "msg-1", type: "step-finish" } },
          }
        })(),
      }),
    },
  }
}

async function startServer(client) {
  const handler = createProxyFetchHandler(client)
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

test("extractToolCallsFromText handles streaming and non-streaming shapes across API formats", () => {
  const openaiSse = [
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"lookup","arguments":"{\\"q\\":"}}]}}]}',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"x\\"}"}}]},"finish_reason":"tool_calls"}]}',
    "data: [DONE]",
  ].join("\n")
  assert.deepEqual(extractToolCallsFromText(openaiSse), [{ name: "lookup", arguments: { q: "x" } }])

  const anthropicSse = [
    'event: content_block_start',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"search","input":{}}}',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"q\\":\\"a"}}',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"b\\"}"}}',
    'data: {"type":"content_block_stop","index":0}',
  ].join("\n")
  assert.deepEqual(extractToolCallsFromText(anthropicSse), [{ name: "search", arguments: { q: "ab" } }])

  const responsesSse = [
    'data: {"type":"response.output_item.done","item":{"type":"function_call","name":"read_file","arguments":"{\\"path\\":\\"a.txt\\"}"}}',
  ].join("\n")
  assert.deepEqual(extractToolCallsFromText(responsesSse), [{ name: "read_file", arguments: { path: "a.txt" } }])

  const geminiNdjson = [
    '{"candidates":[{"content":{"parts":[{"functionCall":{"name":"weather","args":{"city":"Paris"}}}]}}]}',
    '{"candidates":[{"content":{"parts":[{"text":"done"}]},"finishReason":"STOP"}]}',
  ].join("\n")
  assert.deepEqual(extractToolCallsFromText(geminiNdjson), [{ name: "weather", arguments: { city: "Paris" } }])

  const responsesJson = JSON.stringify({
    output: [{ type: "function_call", name: "lookup", arguments: '{"q":"z"}' }],
  })
  assert.deepEqual(extractToolCallsFromText(responsesJson), [{ name: "lookup", arguments: { q: "z" } }])

  const anthropicJson = JSON.stringify({
    content: [{ type: "tool_use", name: "lookup", input: { q: "y" } }],
  })
  assert.deepEqual(extractToolCallsFromText(anthropicJson), [{ name: "lookup", arguments: { q: "y" } }])
})

test("request log captures body/tools and detail/replay endpoints work", async (t) => {
  const server = await startServer(createMockClient())
  t.after(server.close)

  await request(`${server.url}/v1/models`)
  const invalid = await request(`${server.url}/v1/chat/completions`, {
    method: "POST",
    body: {
      model: "first",
      messages: [],
      tools: [{
        type: "function",
        function: { name: "lookup", description: "Look something up", parameters: { type: "object", properties: { q: { type: "string" } } } },
      }],
    },
  })
  assert.equal(invalid.status, 400)

  await new Promise((resolve) => setTimeout(resolve, 20))

  const list = JSON.parse((await request(`${server.url}/api/requests`)).text)
  const chatSummary = list.requests.find((entry) => entry.path === "/v1/chat/completions")
  const modelsSummary = list.requests.find((entry) => entry.path === "/v1/models")
  assert.ok(chatSummary)
  assert.ok(modelsSummary)
  assert.equal(chatSummary.model, "first")
  assert.equal(chatSummary.format, "OpenAI Chat")
  assert.equal(chatSummary.messageCount, 0)
  assert.deepEqual(chatSummary.toolNames, ["lookup"])
  assert.equal(chatSummary.hasBody, true)
  assert.equal(Object.hasOwn(chatSummary, "body"), false)
  assert.equal(chatSummary.status, 400)
  assert.equal(modelsSummary.method, "GET")
  assert.equal(modelsSummary.hasBody, false)

  const detail = JSON.parse((await request(`${server.url}/api/requests/${chatSummary.id}`)).text)
  assert.equal(detail.request.model, "first")
  assert.match(detail.request.body, /"lookup"/)
  assert.match(detail.request.body, /"messages":\[\]/)
  assert.equal(detail.request.responsePreview.includes("at least one message"), true)

  const replay = JSON.parse((await request(`${server.url}/api/requests/${chatSummary.id}/replay`, {
    method: "POST",
    body: {},
  })).text)
  assert.equal(replay.status, 400)
  assert.equal(replay.ok, false)
  assert.match(replay.body, /at least one message/)

  const modelsReplay = JSON.parse((await request(`${server.url}/api/requests/${modelsSummary.id}/replay`, {
    method: "POST",
    body: {},
  })).text)
  assert.equal(modelsReplay.status, 200)
  assert.equal(modelsReplay.ok, true)
  assert.match(modelsReplay.body, /openai\/first/)

  const missing = await request(`${server.url}/api/requests/99999/replay`, {
    method: "POST",
    body: {},
  })
  assert.equal(missing.status, 404)
})

test("request inspector captures successful and streaming tool calls and replay logs a new request", async (t) => {
  const server = await startServer(createToolCallClient())
  t.after(server.close)

  const tools = [{
    type: "function",
    function: {
      name: "get_weather",
      description: "Get the weather",
      parameters: { type: "object", properties: { city: { type: "string" } } },
    },
  }]
  const chat = await request(`${server.url}/v1/chat/completions`, {
    method: "POST",
    body: {
      model: "first",
      messages: [{ role: "user", content: "Weather in NYC?" }],
      tools,
    },
  })
  assert.equal(chat.status, 200)
  assert.match(chat.text, /get_weather/)

  let summary
  let detail
  const deadline = Date.now() + 1000
  while (!summary || !detail?.request?.responsePreview || detail.request.toolCalls.length === 0) {
    if (Date.now() >= deadline) throw new Error("response capture did not complete")
    const list = JSON.parse((await request(`${server.url}/api/requests`)).text)
    summary = list.requests.find((entry) => entry.path === "/v1/chat/completions")
    if (summary) {
      detail = JSON.parse((await request(`${server.url}/api/requests/${summary.id}`)).text)
    }
    if (!detail?.request?.responsePreview || !detail?.request?.toolCalls?.length) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }
  assert.equal(summary.status, 200)
  assert.equal(summary.model, "first")
  assert.equal(summary.format, "OpenAI Chat")
  assert.deepEqual(summary.toolNames, ["get_weather"])
  assert.equal(summary.stream, false)
  assert.equal(summary.hasBody, true)
  assert.equal(summary.hasResponsePreview, true)
  assert.deepEqual(summary.toolCalls, [{ name: "get_weather", arguments: { city: "NYC" } }])
  assert.match(detail.request.body, /Weather in NYC/)
  assert.match(detail.request.responsePreview, /"finish_reason":"tool_calls"/)
  assert.deepEqual(detail.request.toolCalls, [{ name: "get_weather", arguments: { city: "NYC" } }])

  const replay = JSON.parse((await request(`${server.url}/api/requests/${summary.id}/replay`, {
    method: "POST",
    body: { model: "second" },
  })).text)
  assert.equal(replay.ok, true)
  assert.equal(replay.status, 200)
  assert.ok(replay.replayRequestId > summary.id)
  assert.match(replay.body, /"model":"openai\/second"/)
  assert.match(replay.body, /"name":"get_weather"/)

  const replayDetail = JSON.parse((await request(`${server.url}/api/requests/${replay.replayRequestId}`)).text)
  assert.equal(replayDetail.request.replayedFrom, summary.id)
  assert.equal(replayDetail.request.model, "second")
  assert.deepEqual(replayDetail.request.toolCalls, [{ name: "get_weather", arguments: { city: "NYC" } }])

  const stream = await request(`${server.url}/v1/chat/completions`, {
    method: "POST",
    body: {
      model: "first",
      stream: true,
      messages: [{ role: "user", content: "Weather in NYC?" }],
      tools,
    },
  })
  assert.equal(stream.status, 200)
  assert.match(stream.text, /"tool_calls"/)
  const listAfterStream = JSON.parse((await request(`${server.url}/api/requests`)).text)
  const streamSummary = listAfterStream.requests.find((entry) => entry.stream === true && entry.method === "POST")
  assert.ok(streamSummary)
  assert.equal(streamSummary.status, 200)
  assert.equal(streamSummary.streaming, true)
  assert.deepEqual(streamSummary.toolCalls, [{ name: "get_weather", arguments: { city: "NYC" } }])
  const streamDetail = JSON.parse((await request(`${server.url}/api/requests/${streamSummary.id}`)).text)
  assert.equal(streamDetail.request.stream, true)
  assert.match(streamDetail.request.responsePreview, /"tool_calls"/)
})
