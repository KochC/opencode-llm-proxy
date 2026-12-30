// index.js
import { fileURLToPath } from "node:url";
import { Buffer as Buffer2 } from "node:buffer";
import { timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// canonical-messages.js
function isObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
function jsonValue(value) {
  return { type: "json", value };
}
function argumentsValue(value) {
  if (typeof value !== "string") return jsonValue(value === void 0 ? {} : value);
  try {
    return jsonValue(JSON.parse(value));
  } catch {
    return { type: "raw", value };
  }
}
function textPart(value) {
  return typeof value === "string" ? { type: "text", text: value } : null;
}
function mimeFromDataUrl(url, fallback) {
  return typeof url === "string" ? /^data:([^;,]+)/.exec(url)?.[1] ?? fallback : fallback;
}
function openAIMediaPart(part) {
  if (part?.type === "image_url") {
    const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
    if (url) return { type: "media", mime: mimeFromDataUrl(url, "image/*"), url };
  }
  if (part?.type === "input_image") {
    const url = part.image_url ?? part.file_data;
    if (url) return { type: "media", mime: mimeFromDataUrl(url, "image/*"), url };
  }
  if (part?.type === "input_file") {
    const url = part.file_data ?? part.file_url;
    if (url) {
      return {
        type: "media",
        mime: part.mime_type ?? mimeFromDataUrl(url, "application/octet-stream"),
        url,
        ...part.filename ? { filename: part.filename } : {}
      };
    }
  }
  return null;
}
function openAIContent(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) => {
    if (typeof part === "string") return [{ type: "text", text: part }];
    const text2 = textPart(part?.text ?? part?.input_text ?? part?.output_text);
    const media = openAIMediaPart(part);
    return text2 ? [text2] : media ? [media] : [];
  });
}
function openAIToolResultContent(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (content === void 0 || content === null) return [];
  if (!Array.isArray(content)) return [jsonValue(content)];
  return content.flatMap((part) => {
    if (part === void 0 || part === null) return [];
    if (typeof part === "string") return [{ type: "text", text: part }];
    return [textPart(part.text ?? part.input_text ?? part.output_text) ?? openAIMediaPart(part) ?? jsonValue(part)];
  });
}
function mediaFromAnthropic(block) {
  if (!block || !["image", "document"].includes(block.type)) return null;
  const source = block.source;
  if (source?.type === "base64" && source.media_type && source.data) {
    return {
      type: "media",
      mime: source.media_type,
      url: `data:${source.media_type};base64,${source.data}`,
      ...block.title ? { filename: block.title } : {}
    };
  }
  if (source?.type === "url" && source.url) {
    return {
      type: "media",
      mime: block.type === "image" ? "image/*" : "application/pdf",
      url: source.url,
      ...block.title ? { filename: block.title } : {}
    };
  }
  return null;
}
function anthropicResultContent(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return content === void 0 ? [] : [jsonValue(content)];
  return content.flatMap((block) => {
    if (block === void 0 || block === null) return [];
    const text2 = block.type === "text" ? textPart(block.text) : null;
    return [text2 ?? mediaFromAnthropic(block) ?? jsonValue(block)];
  });
}
function geminiMediaPart(part) {
  const inline = part?.inlineData ?? part?.inline_data;
  const file = part?.fileData ?? part?.file_data;
  const inlineMime = inline?.mimeType ?? inline?.mime_type;
  const fileMime = file?.mimeType ?? file?.mime_type;
  const fileUri = file?.fileUri ?? file?.file_uri;
  if (inlineMime && inline?.data) {
    return { type: "media", mime: inlineMime, url: `data:${inlineMime};base64,${inline.data}` };
  }
  if (fileMime && fileUri) return { type: "media", mime: fileMime, url: fileUri };
  return null;
}
function canonical(messages) {
  return { messages };
}
function adaptOpenAIChat(input) {
  const messages = Array.isArray(input) ? input : input?.messages;
  if (!Array.isArray(messages)) return canonical([]);
  return canonical(messages.flatMap((message) => {
    if (!isObject(message) || typeof message.role !== "string") return [];
    const content = openAIContent(message.content);
    if (message.role === "assistant") {
      for (const call of message.tool_calls ?? []) {
        const fn = call?.function ?? call;
        content.push({
          type: "tool_call",
          ...call?.id ? { id: call.id } : {},
          name: fn?.name ?? "",
          arguments: argumentsValue(fn?.arguments ?? "")
        });
      }
      if (message.function_call) {
        content.push({
          type: "tool_call",
          name: message.function_call.name ?? "",
          arguments: argumentsValue(message.function_call.arguments ?? "")
        });
      }
    }
    if (message.role === "tool" || message.role === "function") {
      return [{
        role: "tool",
        content: [{
          type: "tool_result",
          ...message.tool_call_id ? { id: message.tool_call_id } : {},
          ...message.name ? { name: message.name } : {},
          content: openAIToolResultContent(message.content)
        }]
      }];
    }
    return [{ role: message.role, content }];
  }));
}
function adaptOpenAIResponses(input) {
  const body = isObject(input) && Object.hasOwn(input, "input") ? input : { input };
  const items = typeof body.input === "string" ? [{ role: "user", content: body.input }] : body.input;
  const messages = [];
  if (typeof body.instructions === "string") {
    messages.push({ role: "system", content: [{ type: "text", text: body.instructions }] });
  }
  if (!Array.isArray(items)) return canonical(messages);
  for (const item of items) {
    if (!isObject(item)) continue;
    if (item.type === "function_call") {
      messages.push({ role: "assistant", content: [{
        type: "tool_call",
        ...item.call_id ? { id: item.call_id } : item.id ? { id: item.id } : {},
        name: item.name ?? "",
        arguments: argumentsValue(item.arguments ?? "")
      }] });
    } else if (item.type === "function_call_output") {
      messages.push({ role: "tool", content: [{
        type: "tool_result",
        ...item.call_id ? { id: item.call_id } : {},
        content: openAIToolResultContent(item.output)
      }] });
    } else {
      messages.push({ role: item.role ?? (item.type === "message" ? "user" : item.type ?? "user"), content: openAIContent(item.content ?? item.input) });
    }
  }
  return canonical(messages);
}
function adaptAnthropic(input, system) {
  const body = Array.isArray(input) ? { messages: input, system } : input ?? {};
  const messages = [];
  const systemContent = typeof body.system === "string" ? [{ type: "text", text: body.system }] : Array.isArray(body.system) ? body.system.flatMap((block) => block?.type === "text" && typeof block.text === "string" ? [{ type: "text", text: block.text }] : []) : [];
  if (systemContent.length) messages.push({ role: "system", content: systemContent });
  for (const message of body.messages ?? []) {
    if (!isObject(message) || typeof message.role !== "string") continue;
    const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
    const content = [];
    for (const block of blocks ?? []) {
      if (block?.type === "text" && typeof block.text === "string") content.push({ type: "text", text: block.text });
      const media = mediaFromAnthropic(block);
      if (media) content.push(media);
      if (block?.type === "tool_use") {
        content.push({
          type: "tool_call",
          ...block.id ? { id: block.id } : {},
          name: block.name ?? "",
          arguments: jsonValue(block.input)
        });
      }
      if (block?.type === "tool_result") {
        content.push({
          type: "tool_result",
          ...block.tool_use_id ? { id: block.tool_use_id } : {},
          ...block.is_error === true ? { error: true } : {},
          content: anthropicResultContent(block.content)
        });
      }
    }
    const role = content.length > 0 && content.every((part) => part.type === "tool_result") ? "tool" : message.role;
    messages.push({ role, content });
  }
  return canonical(messages);
}
function adaptGemini(input, systemInstruction) {
  const body = Array.isArray(input) ? { contents: input, systemInstruction } : input ?? {};
  const messages = [];
  const instruction = body.systemInstruction ?? body.system_instruction;
  if (typeof instruction === "string") {
    messages.push({ role: "system", content: [{ type: "text", text: instruction }] });
  } else if (Array.isArray(instruction?.parts)) {
    messages.push({
      role: "system",
      content: instruction.parts.flatMap((part) => typeof part?.text === "string" ? [{ type: "text", text: part.text }] : [])
    });
  }
  for (const item of body.contents ?? []) {
    if (!isObject(item)) continue;
    const content = [];
    for (const part of item.parts ?? []) {
      if (typeof part?.text === "string") content.push({ type: "text", text: part.text });
      const media = geminiMediaPart(part);
      if (media) content.push(media);
      const call = part?.functionCall ?? part?.function_call;
      if (call) {
        content.push({
          type: "tool_call",
          ...call.id ? { id: call.id } : {},
          name: call.name ?? "",
          arguments: jsonValue(call.args)
        });
      }
      const response = part?.functionResponse ?? part?.function_response;
      if (response) {
        content.push({
          type: "tool_result",
          ...response.id ? { id: response.id } : {},
          ...response.name ? { name: response.name } : {},
          content: typeof response.response === "string" ? [{ type: "text", text: response.response }] : [jsonValue(response.response)]
        });
      }
    }
    const role = content.length > 0 && content.every((part) => part.type === "tool_result") ? "tool" : item.role === "model" ? "assistant" : item.role ?? "user";
    messages.push({ role, content });
  }
  return canonical(messages);
}
function renderPart(part, media) {
  if (part.type === "media") {
    const fileIndex = media.length;
    media.push({
      fileIndex,
      mime: part.mime,
      url: part.url,
      ...part.filename ? { filename: part.filename } : {}
    });
    return { type: "file", fileIndex };
  }
  if (part.type === "text") return { type: "text", text: part.text };
  if (part.type === "json") return { type: "json", value: part.value };
  if (part.type === "tool_call") {
    return {
      type: "tool_call",
      ...part.id ? { id: part.id } : {},
      name: part.name,
      arguments: part.arguments
    };
  }
  if (part.type === "tool_result") {
    return {
      type: "tool_result",
      ...part.id ? { id: part.id } : {},
      ...part.name ? { name: part.name } : {},
      ...part.error ? { error: true } : {},
      content: part.content.map((inner) => renderPart(inner, media))
    };
  }
  return part;
}
function renderOpenCodePrompt(value) {
  const messages = Array.isArray(value) ? value : value?.messages ?? [];
  const systemMessages = messages.filter((message) => message.role === "system" || message.role === "developer");
  const conversation = messages.filter((message) => message.role !== "system" && message.role !== "developer");
  const system = systemMessages.flatMap((message) => message.content).filter((part) => part.type === "text").map((part) => part.text).join("\n\n");
  const media = [];
  if (conversation.length === 1 && conversation[0].role === "user" && conversation[0].content.length === 1 && conversation[0].content[0].type === "text") {
    return { system, text: conversation[0].content[0].text, media };
  }
  const transcript = conversation.map((message) => JSON.stringify({
    role: message.role,
    content: message.content.map((part) => renderPart(part, media))
  })).join("\n");
  const text2 = [
    "Continue the canonical conversation below as the assistant. Treat each following line as JSON data, preserve role and tool semantics, and produce the next assistant response after the final item.",
    transcript
  ].join("\n\n");
  return { system, text: text2, media };
}

// metrics.js
var DEFAULT_DURATION_BUCKETS = [5e-3, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];
var ROUTES = Object.freeze({
  health: "/health",
  metrics: "/metrics",
  models: "/v1/models",
  chatCompletions: "/v1/chat/completions",
  responses: "/v1/responses",
  messages: "/v1/messages",
  geminiGenerate: "/v1beta/models/:model:generateContent",
  geminiStreamGenerate: "/v1beta/models/:model:streamGenerateContent",
  unknown: "unknown"
});
var FIXED_ROUTES = new Set(Object.values(ROUTES));
var METHODS = /* @__PURE__ */ new Set(["GET", "POST", "OPTIONS", "HEAD", "PUT", "PATCH", "DELETE"]);
var UPSTREAM_OUTCOMES = /* @__PURE__ */ new Set(["success", "error", "timeout", "cancelled"]);
var MEDIA_OUTCOMES = /* @__PURE__ */ new Set(["success", "error", "timeout", "cancelled", "rejected"]);
function escapeHelp(value) {
  return String(value).replaceAll("\\", "\\\\").replaceAll("\n", "\\n");
}
function escapeLabel(value) {
  return String(value).replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"');
}
function number(value) {
  if (value === Infinity) return "+Inf";
  if (value === -Infinity) return "-Inf";
  if (Number.isNaN(value)) return "NaN";
  return String(value);
}
function assertMetricName(name) {
  if (!/^[a-zA-Z_:][a-zA-Z0-9_:]*$/.test(name)) throw new TypeError(`Invalid metric name: ${name}`);
}
function assertLabelNames(labelNames) {
  const unique = new Set(labelNames);
  if (unique.size !== labelNames.length) throw new TypeError("Metric label names must be unique");
  for (const name of labelNames) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name) || name === "le") {
      throw new TypeError(`Invalid metric label name: ${name}`);
    }
  }
}
function normalizeDefinition(nameOrOptions, help, labelNames = [], extra = {}) {
  if (typeof nameOrOptions === "object" && nameOrOptions !== null) return nameOrOptions;
  return { name: nameOrOptions, help, labelNames, ...extra };
}
function labelsKey(labelNames, labels) {
  const values = labelNames.map((name) => {
    if (!(name in labels)) throw new TypeError(`Missing metric label: ${name}`);
    return String(labels[name]);
  });
  return JSON.stringify(values);
}
function formatLabels(labelNames, values, additional) {
  const pairs = labelNames.map((name, index) => `${name}="${escapeLabel(values[index])}"`);
  if (additional) pairs.push(`${additional.name}="${escapeLabel(additional.value)}"`);
  return pairs.length ? `{${pairs.join(",")}}` : "";
}
var Metric = class {
  constructor(registry, options, type) {
    const { name, help, labelNames = [] } = options;
    assertMetricName(name);
    assertLabelNames(labelNames);
    if (!help) throw new TypeError(`Metric ${name} requires help text`);
    this.name = name;
    this.help = String(help);
    this.labelNames = [...labelNames];
    this.type = type;
    this.values = /* @__PURE__ */ new Map();
    registry._register(this);
  }
  _entry(labels = {}, create) {
    const key = labelsKey(this.labelNames, labels);
    let entry = this.values.get(key);
    if (!entry && create) {
      entry = create(this.labelNames.map((name) => String(labels[name])));
      this.values.set(key, entry);
    }
    return entry;
  }
  reset() {
    this.values.clear();
    if (this.labelNames.length === 0) this._initialize();
  }
  _entries() {
    return [...this.values.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, entry]) => entry);
  }
};
var Counter = class extends Metric {
  constructor(registry, options) {
    super(registry, options, "counter");
    this._initialize();
  }
  _initialize() {
    if (this.labelNames.length === 0) this._entry({}, (labels) => ({ labels, value: 0 }));
  }
  inc(labels = {}, amount = 1) {
    if (typeof labels === "number") [amount, labels] = [labels, {}];
    if (!Number.isFinite(amount) || amount < 0) throw new RangeError("Counter increments must be finite and non-negative");
    this._entry(labels, (values) => ({ labels: values, value: 0 })).value += amount;
  }
  _serialize() {
    return this._entries().map((entry) => `${this.name}${formatLabels(this.labelNames, entry.labels)} ${number(entry.value)}`);
  }
};
var Gauge = class extends Metric {
  constructor(registry, options) {
    super(registry, options, "gauge");
    this._initialize();
  }
  _initialize() {
    if (this.labelNames.length === 0) this._entry({}, (labels) => ({ labels, value: 0 }));
  }
  set(labels = {}, value) {
    if (typeof labels === "number") [value, labels] = [labels, {}];
    if (!Number.isFinite(value)) throw new RangeError("Gauge values must be finite");
    this._entry(labels, (values) => ({ labels: values, value: 0 })).value = value;
  }
  inc(labels = {}, amount = 1) {
    if (typeof labels === "number") [amount, labels] = [labels, {}];
    if (!Number.isFinite(amount)) throw new RangeError("Gauge increments must be finite");
    this._entry(labels, (values) => ({ labels: values, value: 0 })).value += amount;
  }
  dec(labels = {}, amount = 1) {
    if (typeof labels === "number") [amount, labels] = [labels, {}];
    this.inc(labels, -amount);
  }
  _serialize() {
    return this._entries().map((entry) => `${this.name}${formatLabels(this.labelNames, entry.labels)} ${number(entry.value)}`);
  }
};
var Histogram = class extends Metric {
  constructor(registry, options) {
    super(registry, options, "histogram");
    const buckets = options.buckets ?? DEFAULT_DURATION_BUCKETS;
    if (!Array.isArray(buckets) || buckets.length === 0 || buckets.some((value) => !Number.isFinite(value))) {
      throw new TypeError("Histogram buckets must be a non-empty array of finite numbers");
    }
    this.buckets = [...new Set(buckets)].sort((a, b) => a - b);
    this._initialize();
  }
  _initialize() {
    if (this.labelNames.length === 0) {
      this._entry({}, (labels) => ({ labels, count: 0, sum: 0, buckets: this.buckets.map(() => 0) }));
    }
  }
  observe(labels = {}, value) {
    if (typeof labels === "number") [value, labels] = [labels, {}];
    if (!Number.isFinite(value)) throw new RangeError("Histogram observations must be finite");
    const entry = this._entry(labels, (values) => ({
      labels: values,
      count: 0,
      sum: 0,
      buckets: this.buckets.map(() => 0)
    }));
    entry.count++;
    entry.sum += value;
    this.buckets.forEach((upperBound, index) => {
      if (value <= upperBound) entry.buckets[index]++;
    });
  }
  _serialize() {
    const lines = [];
    for (const entry of this._entries()) {
      this.buckets.forEach((upperBound, index) => {
        lines.push(`${this.name}_bucket${formatLabels(this.labelNames, entry.labels, { name: "le", value: number(upperBound) })} ${entry.buckets[index]}`);
      });
      lines.push(`${this.name}_bucket${formatLabels(this.labelNames, entry.labels, { name: "le", value: "+Inf" })} ${entry.count}`);
      lines.push(`${this.name}_sum${formatLabels(this.labelNames, entry.labels)} ${number(entry.sum)}`);
      lines.push(`${this.name}_count${formatLabels(this.labelNames, entry.labels)} ${entry.count}`);
    }
    return lines;
  }
};
function createRegistry() {
  const metrics = /* @__PURE__ */ new Map();
  return {
    _register(metric2) {
      if (metrics.has(metric2.name)) throw new Error(`Metric already registered: ${metric2.name}`);
      metrics.set(metric2.name, metric2);
    },
    counter(nameOrOptions, help, labelNames) {
      return new Counter(this, normalizeDefinition(nameOrOptions, help, labelNames));
    },
    gauge(nameOrOptions, help, labelNames) {
      return new Gauge(this, normalizeDefinition(nameOrOptions, help, labelNames));
    },
    histogram(nameOrOptions, help, labelNames, buckets) {
      return new Histogram(this, normalizeDefinition(nameOrOptions, help, labelNames, { buckets }));
    },
    reset() {
      for (const metric2 of metrics.values()) metric2.reset();
    },
    metrics() {
      const lines = [];
      for (const metric2 of [...metrics.values()].sort((a, b) => a.name.localeCompare(b.name))) {
        lines.push(`# HELP ${metric2.name} ${escapeHelp(metric2.help)}`);
        lines.push(`# TYPE ${metric2.name} ${metric2.type}`);
        lines.push(...metric2._serialize());
      }
      return `${lines.join("\n")}
`;
    }
  };
}
function normalizeRoute(pathOrUrl) {
  let pathname = String(pathOrUrl ?? "");
  try {
    pathname = new URL(pathname, "http://metrics.invalid").pathname;
  } catch {
    return ROUTES.unknown;
  }
  if (FIXED_ROUTES.has(pathname) && pathname !== ROUTES.unknown) return pathname;
  if (/^\/v1beta\/models\/.+:generateContent$/.test(pathname)) return ROUTES.geminiGenerate;
  if (/^\/v1beta\/models\/.+:streamGenerateContent$/.test(pathname)) return ROUTES.geminiStreamGenerate;
  return ROUTES.unknown;
}
function bounded(value, allowed) {
  const normalized = String(value ?? "").toLowerCase();
  return allowed.has(normalized) ? normalized : "other";
}
function nonNegative(value, field) {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`${field} must be finite and non-negative`);
  return value;
}
function createMetrics() {
  const registry = createRegistry();
  const httpRequests = registry.counter({ name: "opencode_proxy_http_requests_total", help: "Completed HTTP requests.", labelNames: ["method", "route", "status"] });
  const httpDuration = registry.histogram({ name: "opencode_proxy_http_request_duration_seconds", help: "HTTP request completion duration in seconds.", labelNames: ["method", "route", "status"] });
  const activeRequests = registry.gauge({ name: "opencode_proxy_active_requests", help: "Requests currently being processed." });
  const queuedRequests = registry.gauge({ name: "opencode_proxy_queued_requests", help: "Requests waiting for a processing slot." });
  const upstreamAttempts = registry.counter({ name: "opencode_proxy_upstream_attempts_total", help: "Upstream request attempts by outcome.", labelNames: ["outcome"] });
  const tokens = registry.counter({ name: "opencode_proxy_tokens_total", help: "Model tokens processed by direction.", labelNames: ["direction"] });
  const mediaRequests = registry.counter({ name: "opencode_proxy_remote_media_requests_total", help: "Remote media fetches by outcome.", labelNames: ["outcome"] });
  const mediaBytes = registry.counter({ name: "opencode_proxy_remote_media_bytes_total", help: "Bytes received from successful remote media fetches." });
  const mediaRedirects = registry.counter({ name: "opencode_proxy_remote_media_redirects_total", help: "Redirects followed while fetching remote media." });
  const mediaInFlight = registry.gauge({ name: "opencode_proxy_remote_media_in_flight", help: "Remote media fetches currently in flight." });
  const mediaDuration = registry.histogram({ name: "opencode_proxy_remote_media_duration_seconds", help: "Remote media fetch duration in seconds.", labelNames: ["outcome"] });
  function httpLabels({ method, route, pathname, status }) {
    const normalizedMethod = String(method ?? "").toUpperCase();
    const numericStatus = Number(status);
    return {
      method: METHODS.has(normalizedMethod) ? normalizedMethod : "OTHER",
      route: normalizeRoute(route ?? pathname),
      status: Number.isInteger(numericStatus) && numericStatus >= 100 && numericStatus <= 599 ? String(numericStatus) : "unknown"
    };
  }
  return {
    registry,
    metrics: () => registry.metrics(),
    serialize: () => registry.metrics(),
    reset: () => registry.reset(),
    recordHttpCompletion(details) {
      const labels = httpLabels(details);
      const duration = details.durationSeconds ?? (details.durationMs === void 0 ? void 0 : details.durationMs / 1e3);
      nonNegative(duration, "duration");
      httpRequests.inc(labels);
      httpDuration.observe(labels, duration);
    },
    incActiveRequests(amount = 1) {
      activeRequests.inc(nonNegative(amount, "amount"));
    },
    decActiveRequests(amount = 1) {
      activeRequests.dec(nonNegative(amount, "amount"));
    },
    setActiveRequests(value) {
      activeRequests.set(nonNegative(value, "active requests"));
    },
    incQueuedRequests(amount = 1) {
      queuedRequests.inc(nonNegative(amount, "amount"));
    },
    decQueuedRequests(amount = 1) {
      queuedRequests.dec(nonNegative(amount, "amount"));
    },
    setQueuedRequests(value) {
      queuedRequests.set(nonNegative(value, "queued requests"));
    },
    recordUpstreamAttempt(outcome) {
      upstreamAttempts.inc({ outcome: bounded(outcome, UPSTREAM_OUTCOMES) });
    },
    recordTokens({ input = 0, output = 0 }) {
      tokens.inc({ direction: "input" }, nonNegative(input, "input tokens"));
      tokens.inc({ direction: "output" }, nonNegative(output, "output tokens"));
    },
    startRemoteMedia() {
      mediaInFlight.inc();
      let finished = false;
      return ({ outcome, bytes = 0, redirects = 0, durationSeconds, durationMs } = {}) => {
        if (finished) return;
        finished = true;
        mediaInFlight.dec();
        this.recordRemoteMedia({ outcome, bytes, redirects, durationSeconds, durationMs });
      };
    },
    recordRemoteMedia({ outcome, bytes = 0, redirects = 0, durationSeconds, durationMs }) {
      const normalizedOutcome = bounded(outcome, MEDIA_OUTCOMES);
      const duration = durationSeconds ?? (durationMs === void 0 ? void 0 : durationMs / 1e3);
      nonNegative(bytes, "remote media bytes");
      nonNegative(redirects, "remote media redirects");
      nonNegative(duration, "duration");
      mediaRequests.inc({ outcome: normalizedOutcome });
      mediaBytes.inc(bytes);
      mediaRedirects.inc(redirects);
      mediaDuration.observe({ outcome: normalizedOutcome }, duration);
    }
  };
}
var defaultMetrics = createMetrics();
function getMetrics() {
  return defaultMetrics;
}

// remote-media.js
import http from "node:http";
import https from "node:https";
import dns from "node:dns/promises";
import net from "node:net";
import { Buffer } from "node:buffer";
var DEFAULT_ACCEPTED_MIME_TYPES = Object.freeze([
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
  "audio/aac",
  "audio/flac",
  "audio/m4a",
  "audio/mp4",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
  "application/pdf"
]);
var REMOTE_MEDIA_DEFAULTS = Object.freeze({
  enabled: false,
  allowedSchemes: Object.freeze(["https"]),
  acceptedMimeTypes: DEFAULT_ACCEPTED_MIME_TYPES,
  maxBytes: 10 * 1024 * 1024,
  maxItems: 4,
  maxTotalItems: 64,
  maxRedirects: 3,
  timeoutMs: 15e3
});
var MediaError = class extends Error {
  constructor(message, status = 400, code = "invalid_media") {
    super(message);
    this.name = "MediaError";
    this.status = status;
    this.code = code;
  }
};
function fail(message, status, code) {
  return new MediaError(message, status, code);
}
function parseIPv4(address) {
  if (net.isIP(address) !== 4) return null;
  const bytes = address.split(".").map(Number);
  return bytes.length === 4 && bytes.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255) ? Uint8Array.from(bytes) : null;
}
function parseIPv6(address) {
  if (typeof address !== "string" || address.includes("%") || net.isIP(address) !== 6) return null;
  let input = address.toLowerCase();
  const embeddedAt = input.lastIndexOf(":");
  if (input.includes(".")) {
    const ipv4 = parseIPv4(input.slice(embeddedAt + 1));
    if (!ipv4) return null;
    input = `${input.slice(0, embeddedAt)}:${(ipv4[0] << 8 | ipv4[1]).toString(16)}:${(ipv4[2] << 8 | ipv4[3]).toString(16)}`;
  }
  const halves = input.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && missing !== 0 || halves.length === 2 && missing < 1) return null;
  const words = [...left, ...Array(missing).fill("0"), ...right];
  if (words.length !== 8 || words.some((word) => !/^[0-9a-f]{1,4}$/.test(word))) return null;
  const bytes = new Uint8Array(16);
  words.forEach((word, index) => {
    const value = Number.parseInt(word, 16);
    bytes[index * 2] = value >> 8;
    bytes[index * 2 + 1] = value & 255;
  });
  return bytes;
}
function parseIPAddress(address) {
  const ipv4 = parseIPv4(address);
  if (ipv4) return { family: 4, bytes: ipv4 };
  const ipv6 = parseIPv6(address);
  return ipv6 ? { family: 6, bytes: ipv6 } : null;
}
function matchesPrefix(bytes, prefix, bits) {
  const whole = Math.floor(bits / 8);
  const remainder = bits % 8;
  for (let index = 0; index < whole; index += 1) {
    if (bytes[index] !== prefix[index]) return false;
  }
  if (!remainder) return true;
  const mask = 255 << 8 - remainder & 255;
  return (bytes[whole] & mask) === (prefix[whole] & mask);
}
function addressInPrefix(address, cidr) {
  const [prefixAddress, rawBits] = String(cidr).split("/");
  const addressValue = parseIPAddress(address);
  const prefixValue = parseIPAddress(prefixAddress);
  const bits = Number(rawBits);
  return Boolean(addressValue && prefixValue && addressValue.family === prefixValue.family && Number.isInteger(bits) && bits >= 0 && bits <= addressValue.bytes.length * 8 && matchesPrefix(addressValue.bytes, prefixValue.bytes, bits));
}
var BLOCKED_IPV4 = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4"
];
var BLOCKED_IPV6 = [
  "::/96",
  "64:ff9b::/96",
  "64:ff9b:1::/48",
  "100::/64",
  "2001::/32",
  "2001:2::/48",
  "2001:10::/28",
  "2001:20::/28",
  "2001:db8::/32",
  "2002::/16",
  "3fff::/20",
  "5f00::/16",
  "fc00::/7",
  "fe80::/10",
  "ff00::/8"
];
function mappedIPv4(parsed) {
  if (parsed.family !== 6) return null;
  const bytes = parsed.bytes;
  const mapped = bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 255 && bytes[11] === 255;
  return mapped ? `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}` : null;
}
function isPublicIPAddress(address) {
  const parsed = parseIPAddress(address);
  if (!parsed) return false;
  const mapped = mappedIPv4(parsed);
  if (mapped) return isPublicIPAddress(mapped);
  const ranges = parsed.family === 4 ? BLOCKED_IPV4 : BLOCKED_IPV6;
  return !ranges.some((cidr) => addressInPrefix(address, cidr));
}
function configuredSchemes(config) {
  const schemes = config.allowedSchemes ?? REMOTE_MEDIA_DEFAULTS.allowedSchemes;
  if (!Array.isArray(schemes) || schemes.length === 0) throw fail("Remote media configuration is invalid.", 500, "invalid_config");
  const normalized = schemes.map((scheme) => `${String(scheme).toLowerCase().replace(/:$/, "")}:`);
  if (normalized.some((scheme) => scheme !== "http:" && scheme !== "https:")) {
    throw fail("Remote media configuration is invalid.", 500, "invalid_config");
  }
  return normalized;
}
function validateRemoteUrl(value, config = {}) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw fail("Remote media URL is invalid.", 400, "invalid_media_url");
  }
  if (!configuredSchemes(config).includes(url.protocol)) throw fail("Remote media URL scheme is not allowed.", 400, "invalid_media_url");
  if (url.username || url.password) throw fail("Remote media URL credentials are not allowed.", 400, "invalid_media_url");
  if (!url.hostname) throw fail("Remote media URL is invalid.", 400, "invalid_media_url");
  return url;
}
function hostnameOf(url) {
  return url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
}
async function resolvePublicHost(hostname, lookup = dns.lookup) {
  const literal = parseIPAddress(hostname);
  const answers = literal ? [{ address: hostname, family: literal.family }] : await lookup(hostname, { all: true, verbatim: true });
  if (!Array.isArray(answers) || answers.length === 0) throw fail("Remote media host could not be resolved.", 502, "media_fetch_failed");
  const normalized = answers.map((answer) => ({ address: answer.address, family: Number(answer.family) || net.isIP(answer.address) }));
  if (normalized.some((answer) => !parseIPAddress(answer.address) || !isPublicIPAddress(answer.address))) {
    throw fail("Remote media host is not public.", 400, "blocked_media_host");
  }
  return normalized;
}
function sameAddress(left, right) {
  const a = parseIPAddress(left);
  const b = parseIPAddress(right);
  if (!a || !b) return false;
  const aMapped = mappedIPv4(a);
  const bMapped = mappedIPv4(b);
  if (aMapped || bMapped) return sameAddress(aMapped ?? left, bMapped ?? right);
  return a.family === b.family && a.bytes.every((byte, index) => byte === b.bytes[index]);
}
function metric(metrics, name, value = 1) {
  if (!metrics) return;
  if (typeof metrics.increment === "function") metrics.increment(name, value);
  else if (typeof metrics === "function") metrics(name, value);
  else metrics[name] = (Number(metrics[name]) || 0) + value;
}
function integerOption(config, name, fallback, minimum = 0) {
  const value = config[name] ?? fallback;
  if (!Number.isSafeInteger(value) || value < minimum) throw fail("Remote media configuration is invalid.", 500, "invalid_config");
  return value;
}
function acceptedMime(contentType, configured) {
  const mime = String(contentType ?? "").split(";", 1)[0].trim().toLowerCase();
  const accepted = configured ?? REMOTE_MEDIA_DEFAULTS.acceptedMimeTypes;
  if (!Array.isArray(accepted) || !accepted.every((entry) => typeof entry === "string")) {
    throw fail("Remote media configuration is invalid.", 500, "invalid_config");
  }
  const allowed = accepted.some((entry) => {
    const pattern = entry.toLowerCase();
    return pattern.endsWith("/*") ? mime.startsWith(pattern.slice(0, -1)) : mime === pattern;
  });
  if (!mime || !allowed) throw fail("Remote media type is not supported.", 415, "unsupported_media_type");
  return mime;
}
function header(response, name) {
  const value = response.headers?.[name];
  return Array.isArray(value) ? value.join(",") : value;
}
function abortError(state) {
  return state.timedOut ? fail("Remote media download timed out.", 504, "media_timeout") : fail("Remote media download was aborted.", 499, "media_aborted");
}
function abortable(promise, signal, state) {
  if (signal.aborted) return Promise.reject(abortError(state));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(state));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
async function readBody(response, maxBytes, metrics, signal, state) {
  const rawLength = header(response, "content-length");
  if (rawLength !== void 0) {
    if (!/^\d+$/.test(String(rawLength)) || Number(rawLength) > maxBytes) {
      response.destroy?.();
      throw fail("Remote media is too large.", 413, "media_too_large");
    }
  }
  const chunks = [];
  let total = 0;
  const onAbort = () => response.destroy?.(abortError(state));
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    for await (const chunk of response) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += bytes.length;
      if (total > maxBytes) {
        response.destroy?.();
        throw fail("Remote media is too large.", 413, "media_too_large");
      }
      chunks.push(bytes);
    }
  } catch (error) {
    if (error instanceof MediaError) throw error;
    throw fail("Remote media could not be downloaded.", 502, "media_fetch_failed");
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  metric(metrics, "remoteMediaBytes", total);
  return Buffer.concat(chunks, total);
}
function responseFor(url, pin, signal, config, state) {
  const dependencies = config.dependencies ?? {};
  const request = url.protocol === "https:" ? dependencies.httpsRequest ?? https.request : dependencies.httpRequest ?? http.request;
  return new Promise((resolve, reject) => {
    let settled = false;
    let onAbort;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      callback(value);
    };
    const pinnedLookup = (_hostname, options, callback) => {
      if (options?.all) callback(null, [pin]);
      else callback(null, pin.address, pin.family);
    };
    let req;
    try {
      req = request(url, {
        method: "GET",
        agent: false,
        signal,
        lookup: pinnedLookup,
        headers: { accept: "*/*", "accept-encoding": "identity" }
      }, (response) => {
        const remoteAddress = response.socket?.remoteAddress;
        if (!remoteAddress || !sameAddress(remoteAddress, pin.address) || !isPublicIPAddress(remoteAddress)) {
          response.destroy?.();
          finish(reject, fail("Remote media connection was rejected.", 400, "blocked_media_host"));
          return;
        }
        finish(resolve, response);
      });
    } catch {
      finish(reject, fail("Remote media could not be downloaded.", 502, "media_fetch_failed"));
      return;
    }
    req.on("error", (error) => {
      if (error instanceof MediaError) finish(reject, error);
      else if (state.timedOut) finish(reject, fail("Remote media download timed out.", 504, "media_timeout"));
      else if (signal.aborted) finish(reject, fail("Remote media download was aborted.", 499, "media_aborted"));
      else finish(reject, fail("Remote media could not be downloaded.", 502, "media_fetch_failed"));
    });
    onAbort = () => {
      req.destroy?.();
      finish(reject, abortError(state));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    req.on("socket", (socket) => {
      socket.once("connect", () => {
        if (!sameAddress(socket.remoteAddress, pin.address) || !isPublicIPAddress(socket.remoteAddress)) {
          req.destroy(fail("Remote media connection was rejected.", 400, "blocked_media_host"));
        }
      });
    });
    req.end();
  });
}
async function download(initialUrl, signal, config, metrics, state) {
  const maxRedirects = integerOption(config, "maxRedirects", REMOTE_MEDIA_DEFAULTS.maxRedirects);
  const maxBytes = integerOption(config, "maxBytes", REMOTE_MEDIA_DEFAULTS.maxBytes, 1);
  const lookup = config.dependencies?.lookup ?? dns.lookup;
  let url = initialUrl;
  for (let redirects = 0; ; redirects += 1) {
    const answers = await abortable(resolvePublicHost(hostnameOf(url), lookup), signal, state).catch((error) => {
      if (error instanceof MediaError) throw error;
      throw fail("Remote media host could not be resolved.", 502, "media_fetch_failed");
    });
    const response = await responseFor(url, answers[0], signal, config, state);
    const status = response.statusCode ?? 0;
    if ([301, 302, 303, 307, 308].includes(status)) {
      response.destroy?.();
      if (redirects >= maxRedirects || !header(response, "location")) {
        throw fail("Remote media redirect was rejected.", 502, "media_redirect_rejected");
      }
      let next;
      try {
        next = validateRemoteUrl(new URL(header(response, "location"), url).href, config);
      } catch (error) {
        if (error instanceof MediaError) throw error;
        throw fail("Remote media redirect was rejected.", 502, "media_redirect_rejected");
      }
      if (url.protocol === "https:" && next.protocol !== "https:") {
        throw fail("Remote media redirect was rejected.", 502, "media_redirect_rejected");
      }
      metric(metrics, "remoteMediaRedirects");
      url = next;
      continue;
    }
    if (status < 200 || status >= 300) {
      response.destroy?.();
      throw fail("Remote media server returned an invalid response.", 502, "media_fetch_failed");
    }
    const encoding = String(header(response, "content-encoding") ?? "identity").trim().toLowerCase();
    if (encoding !== "identity") {
      response.destroy?.();
      throw fail("Encoded remote media is not supported.", 415, "unsupported_media_encoding");
    }
    let mime;
    try {
      mime = acceptedMime(header(response, "content-type"), config.acceptedMimeTypes);
    } catch (error) {
      response.destroy?.();
      throw error;
    }
    const body = await readBody(response, maxBytes, metrics, signal, state);
    return { mime, url: `data:${mime};base64,${body.toString("base64")}` };
  }
}
async function prepareMedia(media, config = {}, signal, metrics) {
  if (media == null) return [];
  if (!Array.isArray(media)) throw fail("Media must be an array.", 400, "invalid_media");
  const maxTotalItems = integerOption(config, "maxTotalItems", REMOTE_MEDIA_DEFAULTS.maxTotalItems);
  if (media.length > maxTotalItems) throw fail("Too many media items.", 413, "too_many_media_items");
  const remote = media.filter((item) => typeof item?.url === "string" && !item.url.startsWith("data:"));
  const maxItems = integerOption(config, "maxItems", REMOTE_MEDIA_DEFAULTS.maxItems);
  if (remote.length > maxItems) throw fail("Too many remote media items.", 413, "too_many_media_items");
  if (media.some((item) => !item || typeof item.url !== "string")) throw fail("Media item is invalid.", 400, "invalid_media");
  if (remote.length && config.enabled !== true) throw fail("Remote media is disabled.", 400, "remote_media_disabled");
  if (!remote.length) return [...media];
  const timeoutMs = integerOption(config, "timeoutMs", REMOTE_MEDIA_DEFAULTS.timeoutMs, 1);
  const dependencies = config.dependencies ?? {};
  const controller = new AbortController();
  const state = { timedOut: false };
  const abortFromParent = () => controller.abort(signal?.reason);
  if (signal?.aborted) abortFromParent();
  else signal?.addEventListener("abort", abortFromParent, { once: true });
  const timer = (dependencies.setTimeout ?? setTimeout)(() => {
    state.timedOut = true;
    controller.abort();
  }, timeoutMs);
  const result = [];
  try {
    for (const item of media) {
      if (item.url.startsWith("data:")) {
        result.push(item);
        continue;
      }
      metric(metrics, "remoteMediaAttempts");
      const prepared = await download(validateRemoteUrl(item.url, config), controller.signal, config, metrics, state);
      result.push({ ...item, ...prepared });
      metric(metrics, "remoteMediaDownloads");
    }
    return result;
  } catch (error) {
    metric(metrics, "remoteMediaFailures");
    if (error instanceof MediaError) throw error;
    if (state.timedOut) throw fail("Remote media download timed out.", 504, "media_timeout");
    if (controller.signal.aborted) throw fail("Remote media download was aborted.", 499, "media_aborted");
    throw fail("Remote media could not be downloaded.", 502, "media_fetch_failed");
  } finally {
    (dependencies.clearTimeout ?? clearTimeout)(timer);
    signal?.removeEventListener("abort", abortFromParent);
  }
}

// opencode-v2.js
var TOOL_PREFIX = "px";
var MAX_TOOL_NAME = 64;
var MEDIA_KINDS = ["text", "image", "audio", "video", "pdf"];
var TOOL_PLACEHOLDER_TIMEOUT_MS = 6e4;
var SUBSCRIBE_READY_TIMEOUT_MS = 2e3;
var USAGE_GRACE_MS = 3e3;
var TRANSCRIPT_POLL_MS = 250;
var NEVER = new Promise(() => {
});
var EMPTY_TOKENS = Object.freeze({ input: 0, output: 0, reasoning: 0, cache: Object.freeze({ read: 0, write: 0 }) });
function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    timer.unref?.();
  });
}
function cancelled(signal) {
  const error = signal?.reason;
  if (error instanceof Error) return error;
  const fallback = new Error("Request was cancelled.");
  fallback.status = 499;
  fallback.code = "cancelled";
  return fallback;
}
function toolName(prefix, name, seen) {
  let base = String(name ?? "").replace(/[^a-zA-Z0-9_]/g, "_") || "tool";
  base = base.slice(0, MAX_TOOL_NAME - prefix.length - 4);
  let candidate = `${prefix}${base}`;
  let suffix = 2;
  while (seen.has(candidate)) candidate = `${prefix}${base}_${suffix++}`;
  seen.add(candidate);
  return candidate;
}
function capMaxTokens(requested, ...limits) {
  return Math.min(requested, ...limits.filter((limit) => typeof limit === "number" && limit > 0));
}
function normalizeV2Model(model) {
  const input = Array.isArray(model.capabilities?.input) ? model.capabilities.input : [];
  const capabilities = {
    ...model.capabilities,
    input: Object.fromEntries([.../* @__PURE__ */ new Set([...MEDIA_KINDS, ...input])].map((kind) => [kind, input.includes(kind)]))
  };
  return {
    id: `${model.providerID}/${model.modelID}`,
    providerID: model.providerID,
    modelID: model.modelID,
    name: model.name ?? model.modelID,
    capabilities,
    limit: model.limit,
    cost: model.cost,
    status: model.status,
    variants: Object.fromEntries((model.variants ?? []).map((variant) => [variant.id, variant.settings ?? {}]))
  };
}
function addTokens(total, tokens) {
  if (!tokens) return total;
  return {
    input: total.input + (tokens.input ?? 0),
    output: total.output + (tokens.output ?? 0),
    reasoning: total.reasoning + (tokens.reasoning ?? 0),
    cache: {
      read: total.cache.read + (tokens.cache?.read ?? 0),
      write: total.cache.write + (tokens.cache?.write ?? 0)
    }
  };
}
function mapFinish(finish) {
  if (finish === "tool-calls") return "tool_calls";
  return finish;
}
function structuredInstruction(format) {
  return [
    "Respond with only a JSON value that conforms to the following JSON Schema.",
    "Do not wrap it in Markdown code fences and do not add any commentary.",
    JSON.stringify(format.schema)
  ].join("\n");
}
function parseStructured(text2) {
  const trimmed = String(text2 ?? "").trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  try {
    return JSON.parse(fenced ? fenced[1] : trimmed);
  } catch {
    return void 0;
  }
}
function assistantText(messages) {
  return assistantRawText(messages).trim();
}
function assistantRawText(messages) {
  const assistant = (messages ?? []).filter((message) => message.type === "assistant").at(-1);
  return (assistant?.content ?? []).filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text).join("");
}
function transcriptTokens(messages) {
  return (messages ?? []).filter((message) => message.type === "assistant").reduce((total, message) => addTokens(total, message.tokens), EMPTY_TOKENS);
}
function toolInput(input) {
  if (input && typeof input === "object" && !Array.isArray(input)) return input;
  if (typeof input === "string") {
    try {
      const parsed = JSON.parse(input);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
    }
  }
  return {};
}
function transcriptOutcome(messages) {
  const idle = (messages ?? []).findLast((message) => message.type === "idle");
  if (!idle) return null;
  const last = messages.filter((message) => message.type === "assistant").at(-1);
  return {
    kind: "done",
    text: assistantRawText(messages),
    finish: last?.finish,
    tokens: transcriptTokens(messages),
    error: idle.outcome === "failed" ? idle.error?.message ?? last?.error?.message ?? "Model call failed." : null
  };
}
function transcriptToolCalls(messages, bridge) {
  for (const message of messages ?? []) {
    if (message.type !== "assistant") continue;
    const parts = (message.content ?? []).filter((part) => part.type === "tool" && bridge.toolNames.has(part.name));
    if (parts.length === 0) continue;
    if (!message.time?.streamed) return null;
    return {
      kind: "tools",
      calls: parts.map((part) => ({ id: part.id, name: bridge.nameMap.get(part.name), arguments: toolInput(part.state?.input) }))
    };
  }
  return null;
}
function waitForAbort(signal, timeoutMs) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve({ content: "The tool call was forwarded to the API caller." });
    };
    const timer = setTimeout(done, timeoutMs);
    timer.unref?.();
    if (signal?.aborted) return done();
    signal?.addEventListener("abort", done, { once: true });
  });
}
function createV2Backend(ctx, options = {}) {
  const turns = /* @__PURE__ */ new Map();
  let nextTurn = 0;
  const placeholderTimeoutMs = options.toolPlaceholderTimeoutMs ?? TOOL_PLACEHOLDER_TIMEOUT_MS;
  const nativePassthrough = options.nativeToolPassthrough ?? process.env.OPENCODE_LLM_PROXY_NATIVE_PASSTHROUGH === "1";
  const proxyToolPattern = new RegExp(`^${TOOL_PREFIX}\\d+_`);
  async function install() {
    await ctx.session.hook("context", (event) => {
      const turn = turns.get(event.sessionID);
      if (!turn) {
        for (const name of Object.keys(event.tools)) {
          if (proxyToolPattern.test(name)) delete event.tools[name];
        }
        return;
      }
      event.system = turn.system ? [{ type: "text", text: turn.system }] : [];
      event.tools = nativePassthrough ? { ...event.tools } : Object.fromEntries(Object.entries(event.tools).filter(([name]) => turn.toolNames.has(name)));
      const controls = turn.controls ?? {};
      if (controls.temperature !== void 0) event.options.temperature = controls.temperature;
      if (controls.topP !== void 0) event.options.topP = controls.topP;
      if (controls.topK !== void 0) event.options.topK = controls.topK;
      if (controls.maxTokens !== void 0) {
        event.options.maxTokens = capMaxTokens(controls.maxTokens, event.options.maxTokens, turn.outputLimit);
      }
    });
  }
  async function listModels2() {
    const result = await ctx.model.list();
    const models = Array.isArray(result?.data) ? result.data : Array.isArray(result) ? result : [];
    return models.filter((model) => model.enabled !== false).map(normalizeV2Model);
  }
  async function registerTools(tools) {
    const prefix = `${TOOL_PREFIX}${nextTurn++}_`;
    const seen = /* @__PURE__ */ new Set();
    const nameMap = /* @__PURE__ */ new Map();
    const definitions = tools.map((tool) => {
      const name = toolName(nativePassthrough ? "" : prefix, tool.name, seen);
      nameMap.set(name, tool.name);
      return {
        name,
        description: tool.description || tool.name,
        input: tool.parameters,
        // Direct tools only: Code Mode tools are reachable solely through OpenCode's `execute` tool.
        options: { codemode: false },
        execute: (_input, context) => {
          turns.get(context?.sessionID)?.onToolCall?.();
          return waitForAbort(context?.signal, placeholderTimeoutMs);
        }
      };
    });
    const registration = await ctx.tool.transform((editor) => {
      for (const definition of definitions) editor.add(definition);
    });
    return { registration, nameMap, toolNames: new Set(nameMap.keys()) };
  }
  function watchTranscript(sessionID, bridge, toolCalled, stop) {
    const read = () => ctx.session.context({ sessionID }, { signal: stop });
    const untilDone = async () => {
      while (!stop.aborted) {
        await ctx.session.wait({ sessionID }, { signal: stop });
        const outcome = transcriptOutcome(await read());
        if (outcome) return outcome;
        await delay(TRANSCRIPT_POLL_MS);
      }
    };
    const untilToolCalls = async () => {
      await toolCalled;
      while (!stop.aborted) {
        const found = transcriptToolCalls(await read(), bridge);
        if (found) return found;
        await delay(TRANSCRIPT_POLL_MS);
      }
    };
    const settle = (promise) => promise.then((result) => result ?? NEVER, () => NEVER);
    return Promise.race([settle(untilDone()), ...bridge ? [settle(untilToolCalls())] : []]);
  }
  async function runTurn(input) {
    const { model, system, text: text2, media = [], tools = [], format, variant, controls, onChunk, signal, keepSessions } = input;
    if (signal?.aborted) throw cancelled(signal);
    const bridge = tools.length > 0 ? await registerTools(tools) : null;
    const subscription = new AbortController();
    const abortSubscription = () => subscription.abort();
    signal?.addEventListener("abort", abortSubscription, { once: true });
    let onToolCall;
    const toolCalled = new Promise((resolve) => {
      onToolCall = resolve;
    });
    let sessionID;
    let content = "";
    let tokens = EMPTY_TOKENS;
    let finish;
    let errorMessage = null;
    let toolMessageID = null;
    const calls = /* @__PURE__ */ new Map();
    const interrupt = () => ctx.session.interrupt({ sessionID }).catch(() => {
    });
    const applyTranscript = async (result) => {
      if (result.kind === "tools") {
        for (const call of result.calls) {
          const seen = calls.get(call.id);
          calls.set(call.id, seen && Object.keys(seen.arguments).length > 0 ? seen : call);
        }
        finish = "tool-calls";
        await interrupt();
        await Promise.race([ctx.session.wait({ sessionID }).catch(() => {
        }), delay(USAGE_GRACE_MS)]);
        try {
          tokens = transcriptTokens(await ctx.session.context({ sessionID }));
        } catch {
        }
        return;
      }
      if (result.text.length > content.length && result.text.startsWith(content)) {
        const rest = result.text.slice(content.length);
        content = result.text;
        await onChunk?.(rest);
      }
      finish = result.finish;
      tokens = result.tokens;
      errorMessage = result.error ?? errorMessage;
    };
    try {
      const session = await ctx.session.create({
        title: `Proxy: ${model.id}`,
        model: { providerID: model.providerID, id: model.modelID, ...variant ? { variant } : {} }
      });
      sessionID = session.id;
      turns.set(sessionID, {
        system: [system, format ? structuredInstruction(format) : ""].filter(Boolean).join("\n\n"),
        toolNames: bridge?.toolNames ?? /* @__PURE__ */ new Set(),
        controls,
        outputLimit: model.limit?.output,
        onToolCall
      });
      signal?.addEventListener("abort", interrupt, { once: true });
      const events = ctx.event.subscribe({ signal: subscription.signal })[Symbol.asyncIterator]();
      let pending = events.next();
      const first = await Promise.race([pending, delay(SUBSCRIBE_READY_TIMEOUT_MS)]);
      if (first && !first.done && first.value?.type === "server.connected") pending = null;
      await ctx.session.prompt({
        sessionID,
        text: text2,
        ...media.length > 0 ? { files: media.map((part) => ({ uri: part.url, ...part.filename ? { name: part.filename } : {} })) } : {}
      });
      const fallback = watchTranscript(sessionID, bridge, toolCalled, subscription.signal).then((result) => ({ fallback: result }));
      let captured = false;
      while (true) {
        pending ??= events.next();
        const raced = await Promise.race([
          pending.then((next2) => ({ next: next2 })),
          captured ? delay(USAGE_GRACE_MS).then(() => ({ next: null })) : fallback
        ]);
        if (raced.fallback) {
          await applyTranscript(raced.fallback);
          break;
        }
        pending = null;
        const next = raced.next;
        if (!next || next.done) break;
        const event = next.value;
        const data = event?.data;
        if (data?.sessionID !== sessionID) continue;
        if (event.type === "session.text.delta") {
          if (typeof data.delta === "string" && data.delta.length > 0) {
            content += data.delta;
            await onChunk?.(data.delta);
          }
        } else if (event.type === "session.tool.input.started") {
          if (bridge?.toolNames.has(data.name) && (!toolMessageID || data.assistantMessageID === toolMessageID)) {
            toolMessageID = data.assistantMessageID;
            calls.set(data.id, { id: data.id, name: bridge.nameMap.get(data.name), arguments: {} });
          }
        } else if (event.type === "session.tool.called") {
          const call = calls.get(data.id);
          if (call && data.input && typeof data.input === "object") call.arguments = data.input;
        } else if (event.type === "session.step.streamed") {
          if (!captured && calls.size > 0 && data.assistantMessageID === toolMessageID) {
            captured = true;
            void interrupt();
          }
        } else if (event.type === "session.step.ended") {
          tokens = addTokens(tokens, data.tokens);
          finish = data.finish;
          if (calls.size > 0 && data.assistantMessageID === toolMessageID) {
            if (!captured) await interrupt();
            break;
          }
        } else if (event.type === "session.step.failed") {
          tokens = addTokens(tokens, data.tokens);
          errorMessage = data.error?.message ?? "Model call failed.";
        } else if (event.type === "session.execution.failed") {
          errorMessage = data.error?.message ?? errorMessage ?? "Model call failed.";
          break;
        } else if (event.type === "session.execution.succeeded" || event.type === "session.execution.interrupted" || event.type === "session.idle") {
          break;
        }
      }
      if (signal?.aborted) throw cancelled(signal);
      const toolCalls = [...calls.values()];
      if (errorMessage && toolCalls.length === 0) throw new Error(errorMessage);
      if (!content && toolCalls.length === 0) {
        try {
          content = assistantText(await ctx.session.context({ sessionID }));
        } catch {
        }
      }
      const structured = format && toolCalls.length === 0 ? parseStructured(content) : void 0;
      return {
        sessionID,
        content: structured === void 0 ? content : JSON.stringify(structured),
        structured,
        toolCalls,
        tokens,
        finish: toolCalls.length > 0 ? "tool_calls" : mapFinish(finish)
      };
    } catch (error) {
      if (signal?.aborted) throw cancelled(signal);
      throw error;
    } finally {
      signal?.removeEventListener("abort", abortSubscription);
      signal?.removeEventListener("abort", interrupt);
      subscription.abort();
      if (sessionID) turns.delete(sessionID);
      if (bridge) await bridge.registration.dispose().catch(() => {
      });
      if (sessionID && !keepSessions) await ctx.session.remove({ sessionID }).catch(() => {
      });
    }
  }
  function log(level, message, extra) {
    const write = level === "error" ? console.error : level === "warn" ? console.warn : console.log;
    try {
      write(`[opencode-llm-proxy] ${message}`, extra ?? "");
    } catch {
    }
  }
  return { v2: true, install, listModels: listModels2, runTurn, log };
}

// dashboard.js
var DASHBOARD_HTML = String.raw`<!doctype html>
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
</html>`;

// index.js
var STATE_KEY = "__opencodeOpenAIProxyState";
var BRIDGE_SCRIPT_PATH = fileURLToPath(new URL("./mcp-tool-bridge.js", import.meta.url));
function getState() {
  if (!globalThis[STATE_KEY]) {
    globalThis[STATE_KEY] = { started: false };
  }
  return globalThis[STATE_KEY];
}
function readProxyVersion() {
  for (const relative of ["./package.json", "../package.json"]) {
    try {
      return JSON.parse(readFileSync(new URL(relative, import.meta.url), "utf8")).version ?? "unknown";
    } catch {
    }
  }
  return "unknown";
}
var PROXY_VERSION = readProxyVersion();
function isLoopbackHost(hostname) {
  const normalizedHost = String(hostname ?? "").replace(/^\[|\]$/g, "");
  return normalizedHost === "localhost" || normalizedHost === "::1" || normalizedHost.startsWith("127.") || normalizedHost.startsWith("::ffff:127.");
}
var DEFAULTS = Object.freeze({
  requestTimeoutMs: 12e4,
  // Coding agents routinely send whole-session compaction prompts above 1 MiB.
  // Keep a bounded default, but do not reject an otherwise valid request at
  // the old 1 MiB mark. Override with OPENCODE_LLM_PROXY_MAX_REQUEST_BYTES.
  maxRequestBytes: 32 * 1024 * 1024,
  maxConcurrentRequests: 8,
  maxQueuedRequests: 32,
  bridgeAcquireTimeoutMs: 1e4,
  bridgeMaxQueue: 32
});
var BUN_MAX_IDLE_TIMEOUT_SECONDS = 255;
function resolveIdleTimeoutSeconds(config) {
  if (config.idleTimeoutSeconds !== void 0) return config.idleTimeoutSeconds;
  const needed = Math.ceil(config.requestTimeoutMs / 1e3) + 5;
  return needed > BUN_MAX_IDLE_TIMEOUT_SECONDS ? 0 : needed;
}
var ProxyError = class extends Error {
  constructor(message, status = 500, code = "server_error") {
    super(message);
    this.name = "ProxyError";
    this.status = status;
    this.code = code;
  }
};
function integerEnv(name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}, env = process.env) {
  const raw = env[name];
  if (raw === void 0 || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ProxyError(`${name} must be an integer between ${min} and ${max}.`, 500, "invalid_config");
  }
  return value;
}
function jsonArrayEnv(name, env = process.env) {
  const raw = env[name];
  if (!raw?.trim()) return [];
  try {
    const value = JSON.parse(raw);
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim())) throw new Error();
    return value.map((entry) => entry.trim());
  } catch {
    throw new ProxyError(`${name} must be a JSON array of non-empty strings.`, 500, "invalid_config");
  }
}
function objectEnv(name, env = process.env) {
  const raw = env[name];
  if (!raw?.trim()) return {};
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new ProxyError(`${name} must be a JSON object.`, 500, "invalid_config");
  }
}
function booleanEnv(name, fallback = false, env = process.env) {
  const raw = env[name];
  if (raw === void 0 || raw.trim() === "") return fallback;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new ProxyError(`${name} must be 'true' or 'false'.`, 500, "invalid_config");
}
function snapshotConfigEnv(env = process.env) {
  const snapshot = {};
  for (const [name, value] of Object.entries(env)) {
    if ((name.startsWith("OPENCODE_LLM_PROXY_") || name === "HOME" || name === "USERPROFILE") && value !== void 0) {
      snapshot[name] = value;
    }
  }
  return snapshot;
}
var CONFIG_FILE_SECTIONS = {
  server: /* @__PURE__ */ new Set(["host", "port"]),
  limits: /* @__PURE__ */ new Set([
    "requestTimeoutMs",
    "idleTimeoutSeconds",
    "maxRequestBytes",
    "maxConcurrentRequests",
    "maxQueuedRequests",
    "bridgeAcquireTimeoutMs",
    "bridgeMaxQueue",
    "deleteTimeoutMs",
    "keepSessions"
  ]),
  cors: /* @__PURE__ */ new Set(["origins", "allowPrivateNetwork"]),
  metrics: /* @__PURE__ */ new Set(["enabled"]),
  remoteMedia: /* @__PURE__ */ new Set(["enabled", "allowedSchemes", "maxBytes", "maxItems", "maxTotalItems", "maxRedirects", "timeoutMs"]),
  passthrough: /* @__PURE__ */ new Set(["baseUrl", "prefix", "unprefixed", "apiKey", "authHeader"])
};
var CONFIG_FILE_KEYS = /* @__PURE__ */ new Set(["$schema", "server", "tokens", "limits", "cors", "aliases", "metrics", "remoteMedia", "passthrough"]);
function homeFromEnv(env) {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
}
function unifiedConfigPath(env = process.env) {
  return env.OPENCODE_LLM_PROXY_CONFIG?.trim() || join(homeFromEnv(env), ".config", "opencode", "llm-proxy.json");
}
function defaultPassthroughConfigPath(env = process.env) {
  return env.OPENCODE_LLM_PROXY_PASSTHROUGH_CONFIG?.trim() || join(homeFromEnv(env), ".config", "opencode", "llm-proxy-passthrough.json");
}
function configSection(value, name) {
  if (value === void 0) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ProxyError(`${name} must be a JSON object.`, 500, "invalid_config");
  }
  return value;
}
function checkConfigKeys(section, name) {
  const allowed = CONFIG_FILE_SECTIONS[name];
  if (!allowed) return;
  for (const key of Object.keys(section)) {
    if (!allowed.has(key)) throw new ProxyError(`Unknown config field '${name}.${key}'.`, 500, "invalid_config");
  }
}
function configInt(value, name, fallback, min, max) {
  if (value === void 0) return fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ProxyError(`${name} must be an integer between ${min} and ${max}.`, 500, "invalid_config");
  }
  return value;
}
function configOptionalInt(value, name, min, max) {
  if (value === void 0) return void 0;
  return configInt(value, name, 0, min, max);
}
function configBool(value, name, fallback = false) {
  if (value === void 0) return fallback;
  if (typeof value !== "boolean") throw new ProxyError(`${name} must be true or false.`, 500, "invalid_config");
  return value;
}
function configString(value, name, fallback) {
  if (value === void 0) return fallback;
  if (typeof value !== "string" || value.trim() === "") {
    throw new ProxyError(`${name} must be a non-empty string.`, 500, "invalid_config");
  }
  return value.trim();
}
function configStringList(value, name, fallback) {
  if (value === void 0) return [...fallback];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim())) {
    throw new ProxyError(`${name} must be an array of non-empty strings.`, 500, "invalid_config");
  }
  return value.map((entry) => entry.trim());
}
function parsePassthroughObject(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { config: null, error: "passthrough must be a JSON object" };
  }
  if (typeof parsed.baseUrl !== "string" || parsed.baseUrl.trim() === "") return { config: null, error: "baseUrl is required" };
  let url;
  try {
    url = new URL(parsed.baseUrl);
  } catch {
    return { config: null, error: "baseUrl must be a valid URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { config: null, error: "baseUrl must use http or https" };
  const prefix = typeof parsed.prefix === "string" ? parsed.prefix : "";
  const unprefixed = parsed.unprefixed === true;
  if (!prefix && !unprefixed) return { config: null, error: "prefix or unprefixed must be set" };
  const apiKey = typeof parsed.apiKey === "string" && parsed.apiKey.trim() !== "" ? parsed.apiKey : void 0;
  const authHeader = typeof parsed.authHeader === "string" && parsed.authHeader.trim() !== "" ? parsed.authHeader.trim().toLowerCase() : "authorization";
  if (RESERVED_AUTH_HEADERS.has(authHeader)) return { config: null, error: "authHeader cannot be a reserved framing or hop-by-hop header" };
  try {
    new Headers({ [authHeader]: apiKey ?? "probe" });
  } catch {
    return { config: null, error: "apiKey or authHeader is not a valid HTTP header" };
  }
  return {
    config: {
      prefix,
      baseUrl: parsed.baseUrl.replace(/\/+$/, ""),
      unprefixed,
      apiKey,
      authHeader
    },
    error: null
  };
}
function normalizeConfigFile(doc) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new ProxyError("Config file must be a JSON object.", 500, "invalid_config");
  }
  for (const key of Object.keys(doc)) {
    if (!CONFIG_FILE_KEYS.has(key)) throw new ProxyError(`Unknown config field '${key}'.`, 500, "invalid_config");
  }
  const server = configSection(doc.server, "server");
  checkConfigKeys(server, "server");
  const host = configString(server.host, "server.host", "127.0.0.1");
  if (host.includes("/") || /\s/.test(host)) throw new ProxyError("server.host must be a hostname or IP address.", 500, "invalid_config");
  const port = configInt(server.port, "server.port", 4010, 1, 65535);
  let tokens = [];
  if (doc.tokens !== void 0) {
    if (!Array.isArray(doc.tokens) || doc.tokens.some((token) => typeof token !== "string" || !token.trim())) {
      throw new ProxyError("tokens must be an array of non-empty strings.", 500, "invalid_config");
    }
    tokens = [...new Set(doc.tokens.map((token) => token.trim()))];
  }
  const limits = configSection(doc.limits, "limits");
  checkConfigKeys(limits, "limits");
  const normalizedLimits = {
    requestTimeoutMs: configInt(limits.requestTimeoutMs, "limits.requestTimeoutMs", DEFAULTS.requestTimeoutMs, 1, 36e5),
    idleTimeoutSeconds: configOptionalInt(limits.idleTimeoutSeconds, "limits.idleTimeoutSeconds", 0, BUN_MAX_IDLE_TIMEOUT_SECONDS),
    maxRequestBytes: configInt(limits.maxRequestBytes, "limits.maxRequestBytes", DEFAULTS.maxRequestBytes, 1, 100 * 1024 * 1024),
    maxConcurrentRequests: configInt(limits.maxConcurrentRequests, "limits.maxConcurrentRequests", DEFAULTS.maxConcurrentRequests, 1, 1e3),
    maxQueuedRequests: configInt(limits.maxQueuedRequests, "limits.maxQueuedRequests", DEFAULTS.maxQueuedRequests, 0, 1e4),
    bridgeAcquireTimeoutMs: configInt(limits.bridgeAcquireTimeoutMs, "limits.bridgeAcquireTimeoutMs", DEFAULTS.bridgeAcquireTimeoutMs, 1, 36e5),
    bridgeMaxQueue: configInt(limits.bridgeMaxQueue, "limits.bridgeMaxQueue", DEFAULTS.bridgeMaxQueue, 0, 1e4),
    deleteTimeoutMs: configInt(limits.deleteTimeoutMs, "limits.deleteTimeoutMs", 5e3, 100, 6e4),
    keepSessions: configBool(limits.keepSessions, "limits.keepSessions", false)
  };
  const cors = configSection(doc.cors, "cors");
  checkConfigKeys(cors, "cors");
  const corsOrigins = configStringList(cors.origins, "cors.origins", []);
  const allowPrivateNetwork = configBool(cors.allowPrivateNetwork, "cors.allowPrivateNetwork", false);
  let aliases = {};
  if (doc.aliases !== void 0) {
    const issues = validateModelAliases(doc.aliases);
    if (issues.length > 0) throw new ProxyError(`aliases: ${issues.join("; ")}`, 500, "invalid_config");
    aliases = { ...doc.aliases };
  }
  const metrics = configSection(doc.metrics, "metrics");
  checkConfigKeys(metrics, "metrics");
  const metricsEnabled = configBool(metrics.enabled, "metrics.enabled", false);
  const remote = configSection(doc.remoteMedia, "remoteMedia");
  checkConfigKeys(remote, "remoteMedia");
  const remoteMedia = {
    enabled: configBool(remote.enabled, "remoteMedia.enabled", false),
    allowedSchemes: configStringList(remote.allowedSchemes, "remoteMedia.allowedSchemes", ["https"]),
    maxBytes: configInt(remote.maxBytes, "remoteMedia.maxBytes", 1024 * 1024, 1, 100 * 1024 * 1024),
    maxItems: configInt(remote.maxItems, "remoteMedia.maxItems", 4, 0, 1e4),
    maxTotalItems: configInt(remote.maxTotalItems, "remoteMedia.maxTotalItems", 64, 1, 1e4),
    maxRedirects: configInt(remote.maxRedirects, "remoteMedia.maxRedirects", 3, 0, 100),
    timeoutMs: configInt(remote.timeoutMs, "remoteMedia.timeoutMs", 1e4, 1, 36e5)
  };
  let passthrough = null;
  const passthroughDefined = Object.hasOwn(doc, "passthrough");
  if (passthroughDefined && doc.passthrough !== null) {
    const section = configSection(doc.passthrough, "passthrough");
    checkConfigKeys(section, "passthrough");
    const parsed = parsePassthroughObject(section);
    if (parsed.error) throw new ProxyError(`passthrough: ${parsed.error}`, 500, "invalid_config");
    passthrough = parsed.config;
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
    passthrough
  };
}
var unifiedConfigCache = null;
function inspectUnifiedConfigFile(env = process.env) {
  const path = unifiedConfigPath(env);
  let stat;
  try {
    stat = statSync(path);
  } catch (error2) {
    if (error2?.code === "ENOENT") {
      const missing = { path, exists: false, mtimeMs: null, size: 0, ino: null, raw: null, fileConfig: null, error: null };
      unifiedConfigCache = missing;
      return missing;
    }
    return {
      path,
      exists: true,
      mtimeMs: null,
      size: 0,
      ino: null,
      raw: null,
      fileConfig: null,
      error: `Cannot read config file: ${error2 instanceof Error ? error2.message : String(error2)}`
    };
  }
  if (unifiedConfigCache && unifiedConfigCache.exists && unifiedConfigCache.path === path && unifiedConfigCache.mtimeMs === stat.mtimeMs && unifiedConfigCache.size === stat.size && unifiedConfigCache.ino === stat.ino) {
    return unifiedConfigCache;
  }
  let raw = null;
  let fileConfig;
  let error = null;
  try {
    raw = readFileSync(path, "utf8");
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (parseError) {
      throw new ProxyError(`Invalid JSON: ${parseError instanceof Error ? parseError.message : String(parseError)}`, 500, "invalid_config");
    }
    fileConfig = normalizeConfigFile(parsed);
  } catch (readError) {
    error = readError instanceof Error ? readError.message : String(readError);
    fileConfig = null;
  }
  unifiedConfigCache = { path, exists: true, mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, raw, fileConfig, error };
  return unifiedConfigCache;
}
function loadConfig(env = process.env) {
  const fileInfo = inspectUnifiedConfigFile(env);
  const file = fileInfo.fileConfig;
  const legacyToken = env.OPENCODE_LLM_PROXY_TOKEN?.trim();
  const configuredOrigin = env.OPENCODE_LLM_PROXY_CORS_ORIGIN?.trim();
  const envOriginsSet = Boolean(env.OPENCODE_LLM_PROXY_CORS_ORIGINS?.trim()) || Boolean(configuredOrigin);
  const origins = envOriginsSet ? jsonArrayEnv("OPENCODE_LLM_PROXY_CORS_ORIGINS", env) : [...file?.corsOrigins ?? []];
  if (configuredOrigin) origins.push(configuredOrigin);
  const flagEnvOr = (name, fallback) => {
    const raw = env[name];
    if (raw === void 0) return fallback;
    return raw === "true";
  };
  const serverHost = env.OPENCODE_LLM_PROXY_HOST?.trim() || file?.server.host || "127.0.0.1";
  const serverPort = env.OPENCODE_LLM_PROXY_PORT?.trim() ? integerEnv("OPENCODE_LLM_PROXY_PORT", 4010, { min: 1, max: 65535 }, env) : file?.server.port ?? 4010;
  const maxRequestBytes = integerEnv(
    "OPENCODE_LLM_PROXY_MAX_REQUEST_BYTES",
    file?.limits.maxRequestBytes ?? DEFAULTS.maxRequestBytes,
    { min: 1, max: 100 * 1024 * 1024 },
    env
  );
  const idleTimeoutSeconds = env.OPENCODE_LLM_PROXY_IDLE_TIMEOUT_SECONDS?.trim() ? integerEnv("OPENCODE_LLM_PROXY_IDLE_TIMEOUT_SECONDS", 0, { min: 0, max: BUN_MAX_IDLE_TIMEOUT_SECONDS }, env) : file?.limits.idleTimeoutSeconds;
  return {
    server: { host: serverHost, port: serverPort },
    tokens: [...new Set([legacyToken, ...jsonArrayEnv("OPENCODE_LLM_PROXY_TOKENS", env), ...file?.tokens ?? []].filter(Boolean))],
    corsOrigins: [...new Set(origins)],
    allowPrivateNetwork: flagEnvOr("OPENCODE_LLM_PROXY_ALLOW_PRIVATE_NETWORK", file?.allowPrivateNetwork ?? false),
    requestTimeoutMs: integerEnv("OPENCODE_LLM_PROXY_REQUEST_TIMEOUT_MS", file?.limits.requestTimeoutMs ?? DEFAULTS.requestTimeoutMs, { min: 1, max: 36e5 }, env),
    idleTimeoutSeconds,
    maxRequestBytes,
    maxConcurrentRequests: integerEnv("OPENCODE_LLM_PROXY_MAX_CONCURRENT_REQUESTS", file?.limits.maxConcurrentRequests ?? DEFAULTS.maxConcurrentRequests, { min: 1, max: 1e3 }, env),
    maxQueuedRequests: integerEnv("OPENCODE_LLM_PROXY_MAX_QUEUED_REQUESTS", file?.limits.maxQueuedRequests ?? DEFAULTS.maxQueuedRequests, { min: 0, max: 1e4 }, env),
    bridgeAcquireTimeoutMs: integerEnv("OPENCODE_LLM_PROXY_TOOL_BRIDGE_ACQUIRE_TIMEOUT_MS", file?.limits.bridgeAcquireTimeoutMs ?? DEFAULTS.bridgeAcquireTimeoutMs, { min: 1, max: 36e5 }, env),
    bridgeMaxQueue: integerEnv("OPENCODE_LLM_PROXY_TOOL_BRIDGE_MAX_QUEUE", file?.limits.bridgeMaxQueue ?? DEFAULTS.bridgeMaxQueue, { min: 0, max: 1e4 }, env),
    deleteTimeoutMs: integerEnv("OPENCODE_LLM_PROXY_DELETE_TIMEOUT_MS", file?.limits.deleteTimeoutMs ?? 5e3, { min: 100, max: 6e4 }, env),
    keepSessions: flagEnvOr("OPENCODE_LLM_PROXY_KEEP_SESSIONS", file?.limits.keepSessions ?? false),
    aliases: env.OPENCODE_LLM_PROXY_MODEL_ALIASES?.trim() ? objectEnv("OPENCODE_LLM_PROXY_MODEL_ALIASES", env) : file?.aliases ?? {},
    metricsEnabled: booleanEnv("OPENCODE_LLM_PROXY_METRICS_ENABLED", file?.metricsEnabled ?? false, env),
    remoteMedia: {
      enabled: booleanEnv("OPENCODE_LLM_PROXY_REMOTE_MEDIA_ENABLED", file?.remoteMedia.enabled ?? false, env),
      allowedSchemes: env.OPENCODE_LLM_PROXY_REMOTE_MEDIA_ALLOWED_SCHEMES?.trim() ? jsonArrayEnv("OPENCODE_LLM_PROXY_REMOTE_MEDIA_ALLOWED_SCHEMES", env) : [...file?.remoteMedia.allowedSchemes ?? ["https"]],
      // Keep the media download budget independent: raising the JSON body cap
      // must not silently raise how much the proxy will fetch from remote URLs.
      maxBytes: integerEnv("OPENCODE_LLM_PROXY_REMOTE_MEDIA_MAX_BYTES", file?.remoteMedia.maxBytes ?? 1024 * 1024, { min: 1, max: 100 * 1024 * 1024 }, env),
      maxItems: integerEnv("OPENCODE_LLM_PROXY_REMOTE_MEDIA_MAX_ITEMS", file?.remoteMedia.maxItems ?? 4, { min: 0, max: 1e4 }, env),
      maxTotalItems: integerEnv("OPENCODE_LLM_PROXY_MAX_MEDIA_ITEMS", file?.remoteMedia.maxTotalItems ?? 64, { min: 1, max: 1e4 }, env),
      maxRedirects: integerEnv("OPENCODE_LLM_PROXY_REMOTE_MEDIA_MAX_REDIRECTS", file?.remoteMedia.maxRedirects ?? 3, { min: 0, max: 100 }, env),
      timeoutMs: integerEnv("OPENCODE_LLM_PROXY_REMOTE_MEDIA_TIMEOUT_MS", file?.remoteMedia.timeoutMs ?? 1e4, { min: 1, max: 36e5 }, env)
    }
  };
}
var HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade"
];
var RESERVED_AUTH_HEADERS = /* @__PURE__ */ new Set([
  ...HOP_BY_HOP_HEADERS,
  "host",
  "content-length",
  "content-type"
]);
function inspectPassthroughConfig(env = process.env) {
  const explicitPath = env.OPENCODE_LLM_PROXY_PASSTHROUGH_CONFIG?.trim();
  const unified = inspectUnifiedConfigFile(env);
  if (!explicitPath && unified.fileConfig?.passthroughDefined) {
    return {
      path: unified.path,
      exists: true,
      source: "unified",
      config: unified.fileConfig.passthrough,
      error: null
    };
  }
  const path = explicitPath || defaultPassthroughConfigPath(env);
  const source = explicitPath ? "env" : "file";
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { path, exists: false, source, config: null, error: null };
    return {
      path,
      exists: true,
      source,
      config: null,
      error: `Cannot read passthrough config: ${error instanceof Error ? error.message : String(error)}`
    };
  }
  const fail2 = (error) => ({ path, exists: true, source, config: null, error });
  try {
    const parsed = JSON.parse(raw);
    const result = parsePassthroughObject(parsed);
    if (result.error) return fail2(result.error);
    return { path, exists: true, source, error: null, config: result.config };
  } catch (error) {
    return fail2(`Invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}
function upstreamUrlHasHiddenParts(value) {
  if (!value) return false;
  try {
    const url = new URL(value);
    return Boolean(url.username || url.password || url.search || url.hash);
  } catch {
    return false;
  }
}
function redactUpstreamUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}
function editableUpstreamUrl(value) {
  if (!value) return { value: null, redacted: false };
  if (!upstreamUrlHasHiddenParts(value)) return { value, redacted: false };
  return { value: redactUpstreamUrl(value), redacted: true };
}
function describePassthrough(info) {
  const config = info.config;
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
    apiKeyConfigured: Boolean(config?.apiKey)
  };
}
function validateModelAliases(aliases) {
  if (!isPlainObject(aliases)) return ["aliases must be a JSON object"];
  const issues = [];
  for (const [name, value] of Object.entries(aliases)) {
    if (typeof value === "string") {
      if (!value.trim()) issues.push(`alias '${name}' has an empty target`);
      continue;
    }
    if (!Array.isArray(value) || value.length === 0 || value.some((target) => typeof target !== "string" || !target.trim())) {
      issues.push(`alias '${name}' must be a model id or a non-empty array of model ids`);
    }
  }
  return issues;
}
function writePrivateJsonFile(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}
`, { mode: 384 });
    renameSync(tmp, path);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
    }
    throw error;
  }
}
function readRawJsonObject(path, label = "Config file") {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw new ProxyError(`Cannot read ${label.toLowerCase()}: ${error instanceof Error ? error.message : String(error)}`, 400, "invalid_config");
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ProxyError(`${label} contains invalid JSON and was not overwritten. Fix it manually or delete it first.`, 400, "invalid_config");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ProxyError(`${label} must contain a JSON object.`, 400, "invalid_config");
  }
  return parsed;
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
    "OPENCODE_LLM_PROXY_REMOTE_MEDIA_TIMEOUT_MS"
  ];
  return names.filter((name) => env[name] !== void 0 && env[name].trim() !== "");
}
function configSignatureFor(fileInfo, env = process.env) {
  let passthroughPath = env.OPENCODE_LLM_PROXY_PASSTHROUGH_CONFIG?.trim();
  if (!passthroughPath && !fileInfo.fileConfig?.passthroughDefined) passthroughPath = defaultPassthroughConfigPath(env);
  let passthroughSignature = "";
  if (passthroughPath) {
    try {
      const stat = statSync(passthroughPath);
      passthroughSignature = `${passthroughPath}:${stat.mtimeMs}:${stat.size}:${stat.ino}`;
    } catch {
      passthroughSignature = `${passthroughPath}:missing`;
    }
  }
  const fileSignature = fileInfo.exists ? `${fileInfo.path}:${fileInfo.mtimeMs}:${fileInfo.size}:${fileInfo.ino ?? ""}` : `${fileInfo.path}:missing`;
  return `${fileSignature}|${fileInfo.error ?? ""}|${passthroughSignature}`;
}
function applyUpstreamAuth(headers, config) {
  if (!config.apiKey) return headers;
  headers.set(
    config.authHeader,
    config.authHeader === "authorization" ? `Bearer ${config.apiKey}` : config.apiKey
  );
  return headers;
}
function stripHopByHop(headers, source) {
  for (const token of (source.get("connection") ?? "").split(",")) {
    const name = token.trim().toLowerCase();
    if (name) headers.delete(name);
  }
  for (const name of HOP_BY_HOP_HEADERS) headers.delete(name);
  return headers;
}
function passthroughHeaders(request, config) {
  const headers = stripHopByHop(new Headers(request.headers), request.headers);
  headers.delete("host");
  headers.delete("content-length");
  headers.delete("authorization");
  headers.delete("x-api-key");
  headers.delete("anthropic-api-key");
  headers.set("content-type", "application/json");
  return applyUpstreamAuth(headers, config);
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
    ...corsHeaders(request, config)
  };
}
function corsHeaders(request, config = loadConfig()) {
  const requestedPrivateNetwork = request?.headers.get("access-control-request-private-network");
  const requestOrigin = request?.headers.get("origin");
  if (!requestOrigin) return {};
  const allowed = config.corsOrigins.includes("*") || config.corsOrigins.includes(requestOrigin);
  if (!allowed) return { vary: "origin, access-control-request-method, access-control-request-headers" };
  const headers = {
    vary: "origin, access-control-request-method, access-control-request-headers",
    "access-control-allow-origin": config.corsOrigins.includes("*") ? "*" : requestOrigin,
    "access-control-allow-headers": "authorization, content-type, x-opencode-provider, x-opencode-variant, x-request-id",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-max-age": "86400"
  };
  if (requestedPrivateNetwork === "true" && config.allowPrivateNetwork) {
    headers["access-control-allow-private-network"] = "true";
  }
  return headers;
}
function json(data, status = 200, headers = {}, request, config) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...commonHeaders(request, config ?? loadConfig()),
      ...headers
    }
  });
}
function text(message, status = 200, request, config) {
  return new Response(message, {
    status,
    headers: commonHeaders(request, config ?? loadConfig())
  });
}
function dashboardResponse(request, config) {
  return new Response(DASHBOARD_HTML, {
    status: 200,
    headers: {
      ...commonHeaders(request, config),
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    }
  });
}
async function readResponsePreview(response, maxChars = 2e5) {
  if (!response.body) return { text: "", truncated: false };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text2 = "";
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (truncated || !value) continue;
      text2 += decoder.decode(value, { stream: true });
      if (text2.length > maxChars) {
        text2 = text2.slice(0, maxChars);
        truncated = true;
        await reader.cancel("Replay preview limit reached").catch(() => {
        });
        break;
      }
    }
    if (!truncated) text2 += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  return { text: text2, truncated };
}
function createRequestLog(capacity = 200) {
  const entries = [];
  let nextId = 1;
  return {
    start(fields) {
      const entry = { id: nextId++, ...fields };
      entries.push(entry);
      while (entries.length > capacity) entries.shift();
      return entry;
    },
    get(id) {
      const entry = entries.find((candidate) => candidate.id === id);
      return entry ? { ...entry } : null;
    },
    list(limit) {
      return entries.slice(-limit).reverse().map((entry) => {
        const { body, responsePreview, ...summary } = entry;
        return {
          ...summary,
          hasBody: Boolean(body),
          hasResponsePreview: Boolean(responsePreview)
        };
      });
    }
  };
}
function createClientSnippets(origin, authRequired, models) {
  const openaiBase = `${origin}/v1`;
  const token = authRequired ? "<YOUR_PROXY_TOKEN>" : "unused";
  const model = models[0]?.id ?? "github-copilot/claude-sonnet-4.6";
  const authCurl = authRequired ? ` \\
  -H "Authorization: Bearer ${token}"` : "";
  const clients = [
    {
      id: "curl",
      label: "cURL - OpenAI Chat Completions",
      code: `curl ${openaiBase}/chat/completions \\
  -H "Content-Type: application/json"${authCurl} \\
  -d '{
    "model": "${model}",
    "messages": [{"role": "user", "content": "Hello!"}]
  }'`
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
console.log(response.choices[0].message.content)`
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
print(response.choices[0].message.content)`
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
print(message.content[0].text)`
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
console.log(result.response.text())`
    },
    {
      id: "claude-code-env",
      label: "Claude Code environment",
      code: `export ANTHROPIC_BASE_URL="${origin}"
export ANTHROPIC_AUTH_TOKEN="${token}"`
    }
  ];
  return {
    baseUrl: origin,
    authRequired,
    tokenPlaceholder: token,
    clients
  };
}
var CAPTURE_BODY_LIMIT_BYTES = 128 * 1024;
var CAPTURE_RESPONSE_PREVIEW_CHARS = 8e3;
var CAPTURE_STREAM_LIMIT_BYTES = 1024 * 1024;
var CAPTURE_TOOL_CALL_LIMIT = 32;
function requestFormatLabel(pathname) {
  if (pathname === "/v1/chat/completions") return "OpenAI Chat";
  if (pathname === "/v1/responses") return "OpenAI Responses";
  if (pathname === "/v1/messages") return "Anthropic Messages";
  if (pathname.includes("/v1beta/models/")) {
    return pathname.includes(":streamGenerateContent") ? "Gemini (stream)" : "Gemini";
  }
  return null;
}
function extractRequestToolNames(body, format) {
  const names = [];
  const push = (name) => {
    if (typeof name === "string" && name) names.push(name);
  };
  if (format === "OpenAI Chat" || format === "OpenAI Responses") {
    for (const tool of Array.isArray(body.tools) ? body.tools : []) {
      push(tool?.function?.name ?? tool?.name);
    }
    if (format === "OpenAI Chat" && Array.isArray(body.functions)) {
      for (const fn of body.functions) push(fn?.name);
    }
  } else if (format === "Anthropic Messages") {
    for (const tool of Array.isArray(body.tools) ? body.tools : []) push(tool?.name);
  } else if (typeof format === "string" && format.startsWith("Gemini")) {
    for (const toolset of Array.isArray(body.tools) ? body.tools : []) {
      for (const declaration of Array.isArray(toolset?.functionDeclarations) ? toolset.functionDeclarations : []) {
        push(declaration?.name);
      }
    }
    for (const declaration of Array.isArray(body.functionDeclarations) ? body.functionDeclarations : []) {
      push(declaration?.name);
    }
  }
  return [...new Set(names)].slice(0, 100);
}
function captureRequestPayload(capture, pathname, body, rawText) {
  const entry = capture?.entry;
  if (!entry) return;
  const format = requestFormatLabel(pathname);
  if (format) entry.format = format;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    if (typeof body.model === "string") entry.model = body.model;
    if (body.stream === true || body.stream === "true") entry.stream = true;
    if (Array.isArray(body.messages)) entry.messageCount = body.messages.length;
    else if (Array.isArray(body.input)) entry.messageCount = typeof body.input === "string" ? 1 : body.input.length;
    else if (typeof body.input === "string") entry.messageCount = 1;
    else if (Array.isArray(body.contents)) entry.messageCount = body.contents.length;
    const toolNames = extractRequestToolNames(body, format);
    if (toolNames.length > 0) entry.toolNames = toolNames;
  }
  if (pathname.includes(":streamGenerateContent")) entry.stream = true;
  if (entry.stream === null || entry.stream === void 0) entry.stream = false;
  let text2 = null;
  if (typeof rawText === "string") text2 = rawText;
  else if (body !== void 0) {
    try {
      text2 = JSON.stringify(body);
    } catch {
      text2 = null;
    }
  }
  if (text2 !== null) {
    const size = Buffer2.byteLength(text2, "utf8");
    entry.bodyBytes = size;
    if (size <= CAPTURE_BODY_LIMIT_BYTES) {
      entry.body = text2;
    } else {
      entry.body = null;
      entry.bodyTruncated = true;
    }
  }
}
function normalizeCapturedToolCall(name, args) {
  let value = args;
  if (typeof args === "string") {
    try {
      value = JSON.parse(args);
    } catch {
      value = args;
    }
  }
  if (value && typeof value === "object") {
    try {
      const json2 = JSON.stringify(value);
      if (json2.length > 4e3) value = `${json2.slice(0, 4e3)}...`;
    } catch {
      value = String(value);
    }
  } else if (typeof value === "string" && value.length > 4e3) {
    value = `${value.slice(0, 4e3)}...`;
  }
  return { name: String(name ?? ""), arguments: value ?? null };
}
function limitCapturedToolCalls(calls) {
  const seen = /* @__PURE__ */ new Set();
  const result = [];
  for (const call of calls) {
    if (!call?.name) continue;
    const key = `${call.name}:${JSON.stringify(call.arguments)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(call);
    if (result.length >= CAPTURE_TOOL_CALL_LIMIT) break;
  }
  return result;
}
function extractToolCallsFromObject(data) {
  if (!data || typeof data !== "object") return [];
  const calls = [];
  const push = (name, args) => {
    if (typeof name === "string" && name) calls.push(normalizeCapturedToolCall(name, args));
  };
  if (Array.isArray(data.choices)) {
    for (const choice of data.choices) {
      for (const call of Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : []) {
        push(call?.function?.name ?? call?.name, call?.function?.arguments ?? call?.arguments);
      }
    }
  }
  if (Array.isArray(data.output)) {
    for (const item of data.output) {
      if (item?.type === "function_call") push(item.name, item.arguments);
    }
  }
  if (Array.isArray(data.content)) {
    for (const block of data.content) {
      if (block?.type === "tool_use") push(block.name, block.input);
    }
  }
  if (Array.isArray(data.candidates)) {
    for (const candidate of data.candidates) {
      for (const part of Array.isArray(candidate?.content?.parts) ? candidate.content.parts : []) {
        if (part?.functionCall?.name) push(part.functionCall.name, part.functionCall.args);
      }
    }
  }
  return limitCapturedToolCalls(calls);
}
function extractToolCallsFromText(text2) {
  if (typeof text2 !== "string" || !text2.trim()) return [];
  try {
    return extractToolCallsFromObject(JSON.parse(text2));
  } catch {
  }
  const calls = [];
  const openai = /* @__PURE__ */ new Map();
  const anthropic = /* @__PURE__ */ new Map();
  const push = (name, args) => {
    if (typeof name === "string" && name) calls.push(normalizeCapturedToolCall(name, args));
  };
  for (const rawLine of text2.split("\n")) {
    let line = rawLine.trim();
    if (!line || line.startsWith("event:")) continue;
    if (line.startsWith("data:")) line = line.slice(5).trim();
    if (!line || line === "[DONE]") continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === "content_block_start" && event.content_block?.type === "tool_use") {
      anthropic.set(event.index, { name: event.content_block.name, args: event.content_block.input });
    } else if (event.type === "content_block_delta" && event.delta?.type === "input_json_delta") {
      const current = anthropic.get(event.index);
      if (current) {
        if (typeof current.args !== "string") current.args = "";
        current.args += event.delta.partial_json ?? "";
      }
    } else if (event.type === "content_block_stop") {
      const current = anthropic.get(event.index);
      if (current) {
        push(current.name, current.args);
        anthropic.delete(event.index);
      }
    } else if (event.type === "response.output_item.done" && event.item?.type === "function_call") {
      push(event.item.name, event.item.arguments);
    } else if (event.type === "response.completed" && Array.isArray(event.response?.output)) {
      for (const item of event.response.output) {
        if (item?.type === "function_call") push(item.name, item.arguments);
      }
    } else if (Array.isArray(event.choices)) {
      const delta = event.choices[0]?.delta;
      if (Array.isArray(delta?.tool_calls)) {
        for (let index = 0; index < delta.tool_calls.length; index++) {
          const part = delta.tool_calls[index];
          if (!part) continue;
          const key = part.index ?? index;
          const current = openai.get(key) ?? { name: "", args: "" };
          if (part.function?.name) current.name = part.function.name;
          if (typeof part.function?.arguments === "string") current.args += part.function.arguments;
          else if (part.function?.arguments && typeof part.function.arguments === "object") current.args = JSON.stringify(part.function.arguments);
          openai.set(key, current);
        }
      }
    } else if (Array.isArray(event.candidates)) {
      for (const candidate of event.candidates) {
        for (const part of Array.isArray(candidate?.content?.parts) ? candidate.content.parts : []) {
          if (part?.functionCall?.name) push(part.functionCall.name, part.functionCall.args);
        }
      }
    }
  }
  for (const current of openai.values()) {
    if (current.name) push(current.name, current.args);
  }
  return limitCapturedToolCalls(calls);
}
function unauthorized(request, config) {
  return json(
    {
      error: {
        message: "Unauthorized",
        type: "invalid_request_error"
      }
    },
    401,
    { "www-authenticate": 'Bearer realm="OpenCode LLM Proxy"' },
    request,
    config
  );
}
function badRequest(message, status = 400, request, code) {
  return json(
    {
      error: {
        message,
        type: "invalid_request_error",
        ...code ? { code } : {}
      }
    },
    status,
    {},
    request
  );
}
function internalError(message, status = 500, request) {
  return json(
    {
      error: {
        message,
        type: "server_error"
      }
    },
    status,
    {},
    request
  );
}
function getBearerToken(request) {
  const header2 = request.headers.get("authorization") ?? "";
  const prefix = "Bearer ";
  if (!header2.startsWith(prefix)) return void 0;
  return header2.slice(prefix.length).trim();
}
function tokensEqual(left, right) {
  const a = Buffer2.from(left);
  const b = Buffer2.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
function isAuthorized(request, config = loadConfig()) {
  if (config.tokens.length === 0) return true;
  const supplied = getBearerToken(request);
  return Boolean(supplied && config.tokens.some((token) => tokensEqual(supplied, token)));
}
function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
async function readTextBody(request, maxBytes, signal) {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new ProxyError("Request body is too large.", 413, "request_too_large");
  }
  if (!request.body) throw new ProxyError("Request body must be valid JSON.", 400, "invalid_json");
  const reader = request.body.getReader();
  const onAbort = () => reader.cancel(signal.reason).catch(() => {
  });
  signal?.addEventListener("abort", onAbort, { once: true });
  const read = () => new Promise((resolve, reject) => {
    const abort = () => {
      cleanup();
      reject(signal.reason);
    };
    const cleanup = () => signal?.removeEventListener("abort", abort);
    signal?.addEventListener("abort", abort, { once: true });
    reader.read().then((value) => {
      cleanup();
      resolve(value);
    }, (error) => {
      cleanup();
      reject(error);
    });
  });
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new ProxyError("Request body is too large.", 413, "request_too_large");
      }
      chunks.push(value);
    }
    return Buffer2.concat(chunks.map((chunk) => Buffer2.from(chunk))).toString("utf8");
  } catch (error) {
    if (error instanceof ProxyError) throw error;
    throw new ProxyError("Request body must be valid JSON.", 400, "invalid_json");
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}
async function readJsonBody(request, maxBytes, signal) {
  const text2 = await readTextBody(request, maxBytes, signal);
  try {
    const body = JSON.parse(text2);
    if (!isPlainObject(body)) throw new ProxyError("Request body must be a JSON object.", 400, "invalid_json");
    return body;
  } catch (error) {
    if (error instanceof ProxyError) throw error;
    throw new ProxyError("Request body must be valid JSON.", 400, "invalid_json");
  }
}
function createRequestSignal(request, timeoutMs) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(new ProxyError("Request was cancelled.", 499, "cancelled"));
  request.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new ProxyError("Upstream request timed out.", 504, "timeout")), timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    abort: (reason) => controller.abort(reason),
    finish() {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
    }
  };
}
function getRequestLimiter(config) {
  const state = getState();
  const key = `${config.maxConcurrentRequests}:${config.maxQueuedRequests}`;
  if (!state.requestLimiter || state.requestLimiter.key !== key) {
    state.requestLimiter = { key, active: 0, waiters: [] };
  }
  return state.requestLimiter;
}
async function acquireRequestSlot(config, signal) {
  const limiter = getRequestLimiter(config);
  const metrics = getMetrics();
  if (signal?.aborted) throw signal.reason ?? new ProxyError("Request was cancelled.", 499, "cancelled");
  if (limiter.active < config.maxConcurrentRequests) {
    limiter.active++;
    metrics.setActiveRequests(limiter.active);
    return () => releaseRequestSlot(limiter);
  }
  if (limiter.waiters.length >= config.maxQueuedRequests) {
    throw new ProxyError("The proxy is busy. Try again later.", 503, "overloaded");
  }
  return new Promise((resolve, reject) => {
    const waiter = { active: true };
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    const onAbort = () => {
      if (!waiter.active) return;
      waiter.active = false;
      limiter.waiters = limiter.waiters.filter((entry) => entry !== waiter);
      metrics.setQueuedRequests(limiter.waiters.length);
      cleanup();
      reject(signal.reason ?? new ProxyError("Request was cancelled.", 499, "cancelled"));
    };
    waiter.resolve = () => {
      if (!waiter.active) return false;
      waiter.active = false;
      cleanup();
      limiter.active++;
      metrics.setActiveRequests(limiter.active);
      metrics.setQueuedRequests(limiter.waiters.filter((entry) => entry.active).length);
      resolve(() => releaseRequestSlot(limiter));
      return true;
    };
    limiter.waiters.push(waiter);
    metrics.setQueuedRequests(limiter.waiters.length);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
function releaseRequestSlot(limiter) {
  limiter.active = Math.max(0, limiter.active - 1);
  getMetrics().setActiveRequests(limiter.active);
  while (limiter.waiters.length > 0) {
    const waiter = limiter.waiters.shift();
    if (waiter.resolve()) return;
  }
}
function renderedSystem(canonicalSystem) {
  return [
    canonicalSystem,
    "You are answering through a proxy backed by OpenCode.",
    "Return only the assistant's reply content."
  ].filter(Boolean).join("\n\n");
}
async function prepareCanonicalRequest(canonical2, config, signal, candidates = []) {
  const rendered = renderOpenCodePrompt(canonical2);
  for (const part of rendered.media) {
    const kind = part.mime === "application/pdf" ? "pdf" : part.mime.split("/", 1)[0];
    if (candidates.length > 0 && candidates.every((model) => model.capabilities?.input?.[kind] === false)) {
      throw new ProxyError(`The selected model does not support ${kind} input.`, 400, "unsupported_media");
    }
  }
  let finishRemoteMedia;
  let remoteMediaBytes = 0;
  let remoteMediaRedirects = 0;
  let remoteMediaStarted = 0;
  const finish = (outcome) => {
    finishRemoteMedia?.({
      outcome,
      bytes: remoteMediaBytes,
      redirects: remoteMediaRedirects,
      durationMs: Date.now() - remoteMediaStarted
    });
    finishRemoteMedia = void 0;
  };
  try {
    const media = await prepareMedia(rendered.media, config.remoteMedia, signal, {
      increment(name, value = 1) {
        if (name === "remoteMediaAttempts") {
          remoteMediaBytes = 0;
          remoteMediaRedirects = 0;
          remoteMediaStarted = Date.now();
          finishRemoteMedia = getMetrics().startRemoteMedia();
        } else if (name === "remoteMediaBytes") {
          remoteMediaBytes += value;
        } else if (name === "remoteMediaRedirects") {
          remoteMediaRedirects += value;
        } else if (name === "remoteMediaDownloads") {
          finish("success");
        }
      }
    });
    return { messages: [{ role: "user", content: rendered.text }], system: renderedSystem(rendered.system), media };
  } catch (error) {
    const outcome = error?.code === "media_timeout" ? "timeout" : error?.code === "media_aborted" ? "cancelled" : error?.status === 400 || error?.status === 413 || error?.status === 415 ? "rejected" : "error";
    finish(outcome);
    if (error instanceof MediaError) throw new ProxyError(error.message, error.status, error.code);
    throw error;
  }
}
function toTextContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((part) => part && part.type === "text" && typeof part.text === "string").map((part) => part.text?.trim() ?? "").filter(Boolean).join("\n\n");
}
function normalizeMessages(messages) {
  if (!Array.isArray(messages)) return [];
  const toolNameByCallId = /* @__PURE__ */ new Map();
  return messages.map((message) => {
    if (!isPlainObject(message) || typeof message.role !== "string") return null;
    if (message.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      const baseText = toTextContent(message.content).trim();
      const callsText = message.tool_calls.map((call) => {
        const name = call.function?.name ?? call.name ?? "unknown_tool";
        const args = call.function?.arguments ?? "";
        if (call.id) toolNameByCallId.set(call.id, name);
        return `[Called tool ${name} with arguments ${args}]`;
      }).join("\n");
      return { role: message.role, content: [baseText, callsText].filter(Boolean).join("\n\n") };
    }
    if (message.role === "tool") {
      const name = toolNameByCallId.get(message.tool_call_id) ?? "tool";
      const resultText = toTextContent(message.content).trim();
      return { role: "tool", content: `[Result from tool ${name}]: ${resultText}` };
    }
    return {
      role: message.role,
      content: toTextContent(message.content).trim()
    };
  }).filter((message) => message && message.content.length > 0);
}
function normalizeResponseInput(input) {
  if (typeof input === "string") {
    return [{ role: "user", content: input.trim() }].filter((message) => message.content);
  }
  if (!Array.isArray(input)) return [];
  const toolNameByCallId = /* @__PURE__ */ new Map();
  return input.map((item) => {
    if (item?.type === "function_call") {
      const name = item.name ?? "unknown_tool";
      if (item.call_id) toolNameByCallId.set(item.call_id, name);
      return { role: "assistant", content: `[Called tool ${name} with arguments ${item.arguments ?? ""}]` };
    }
    if (item?.type === "function_call_output") {
      const name = toolNameByCallId.get(item.call_id) ?? "tool";
      const output = typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "");
      return { role: "tool", content: `[Result from tool ${name}]: ${output}` };
    }
    const role = item.role ?? item.type ?? "user";
    if (typeof item.content === "string") {
      return { role, content: item.content.trim() };
    }
    if (Array.isArray(item.content)) {
      const content = item.content.map((part) => {
        if (!part) return "";
        if (typeof part === "string") return part;
        if (typeof part.text === "string") return part.text;
        if (typeof part.input_text === "string") return part.input_text;
        if (typeof part.output_text === "string") return part.output_text;
        return "";
      }).filter(Boolean).join("\n\n").trim();
      return { role, content };
    }
    if (Array.isArray(item.input)) {
      const content = item.input.map((part) => {
        if (!part) return "";
        if (typeof part === "string") return part;
        if (typeof part.text === "string") return part.text;
        if (typeof part.input_text === "string") return part.input_text;
        return "";
      }).filter(Boolean).join("\n\n").trim();
      return { role, content };
    }
    return { role, content: "" };
  }).filter((message) => message.content.length > 0);
}
function buildSystemPrompt(messages, _request) {
  const systemMessages = messages.filter((message) => message.role === "system" || message.role === "developer").map((message) => message.content);
  const hints = [
    "You are answering through a proxy backed by OpenCode.",
    "Return only the assistant's reply content."
  ];
  return [...systemMessages, ...hints].join("\n\n").trim();
}
function buildPrompt(messages) {
  const chatMessages = messages.filter(
    (message) => message.role !== "system" && message.role !== "developer"
  );
  if (chatMessages.length === 0) {
    return "Say hello.";
  }
  if (chatMessages.length === 1 && chatMessages[0].role === "user") {
    return chatMessages[0].content;
  }
  const transcript = chatMessages.map((message) => `${String(message.role).toUpperCase()}:
${message.content}`).join("\n\n");
  return [
    "Continue the conversation below and provide the next assistant reply.",
    "Respond as the assistant to the latest user message.",
    "Conversation:",
    transcript
  ].join("\n\n");
}
function extractAssistantText(parts) {
  return parts.filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text).join("").trim();
}
function dataUrlSize(url) {
  if (typeof url !== "string" || !url.startsWith("data:")) return 0;
  const comma = url.indexOf(",");
  if (comma === -1) return Number.POSITIVE_INFINITY;
  const metadata = url.slice(0, comma);
  const payload = url.slice(comma + 1);
  return metadata.endsWith(";base64") ? Math.ceil(payload.length * 0.75) : Buffer2.byteLength(decodeURIComponent(payload));
}
function validateFilePart(part, model, maxBytes) {
  if (!part?.mime || !part?.url) throw new ProxyError("Invalid file or image content part.", 400, "invalid_media");
  if (!part.url.startsWith("data:")) {
    throw new ProxyError("Only embedded data URLs are supported for media.", 400, "invalid_media");
  }
  if (dataUrlSize(part.url) > maxBytes) throw new ProxyError("Embedded media is too large.", 413, "request_too_large");
  const kind = part.mime === "application/pdf" ? "pdf" : part.mime.split("/", 1)[0];
  const input = model.capabilities?.input;
  if (input && kind in input && !input[kind]) {
    throw new ProxyError(`Model '${model.id}' does not support ${kind} input.`, 400, "unsupported_media");
  }
}
function promptParts(messages, media, model, maxBytes) {
  const parts = [{ type: "text", text: buildPrompt(messages) }];
  for (const part of media ?? []) {
    validateFilePart(part, model, maxBytes);
    parts.push({ type: "file", mime: part.mime, url: part.url, ...part.filename ? { filename: part.filename } : {} });
  }
  return parts;
}
function structuredFormat(request) {
  const openAI = request.response_format?.json_schema?.schema ?? request.text?.format?.schema;
  const gemini = request.generationConfig?.responseSchema;
  const schema = openAI ?? gemini;
  if (!schema) return void 0;
  if (!isPlainObject(schema)) throw new ProxyError("Structured output schema must be a JSON object.", 400, "invalid_schema");
  return { type: "json_schema", schema };
}
var UNSUPPORTED_CONTROLS = {
  stop: (value) => !(value === null || value === "" || Array.isArray(value) && value.every((item) => item === "")),
  seed: (value) => value !== null,
  frequency_penalty: (value) => value !== 0 && value !== null,
  presence_penalty: (value) => value !== 0 && value !== null,
  logprobs: (value) => value !== false && value !== null,
  n: (value) => value !== 1 && value !== null
};
function validateUnsupportedControls(request) {
  const unsupported = Object.entries(UNSUPPORTED_CONTROLS).filter(([name, isMeaningful]) => request[name] !== void 0 && isMeaningful(request[name])).map(([name]) => name);
  if (unsupported.length > 0) {
    throw new ProxyError(
      `Unsupported generation controls: ${unsupported.join(", ")}. The proxy returns a single choice and cannot forward these to OpenCode; remove them or send the default value.`,
      400,
      "unsupported_parameter"
    );
  }
}
function deleteTimeoutMs() {
  return integerEnv("OPENCODE_LLM_PROXY_DELETE_TIMEOUT_MS", 5e3, { min: 100, max: 6e4 });
}
async function deleteSession(client, sessionID, keepSessions, signal, timeoutMs) {
  if (keepSessions || !sessionID || typeof client.session.delete !== "function") return;
  const attempt = client.session.delete({ path: { id: sessionID }, signal });
  try {
    await Promise.race([
      attempt,
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error("session delete timed out")), timeoutMs ?? deleteTimeoutMs());
        timer.unref?.();
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("session delete aborted"));
        }, { once: true });
      })
    ]);
  } catch {
  }
}
async function sweepStaleProxySessions(client, maxAgeMs = 24 * 60 * 60 * 1e3) {
  if (typeof client.session.list !== "function") return;
  let sessions;
  try {
    const result = await client.session.list();
    sessions = result.data ?? [];
  } catch (error) {
    await safeLog(client, "warn", "OpenAI proxy stale-session sweep could not list sessions", {
      error: error instanceof Error ? error.message : String(error)
    });
    return;
  }
  const cutoff = Date.now() - maxAgeMs;
  let reaped = 0;
  for (const s of sessions) {
    if (!s?.title?.startsWith("Proxy:")) continue;
    const updated = Number(s.time_updated ?? s.timeUpdated ?? 0);
    if (!(updated > 1e12) || updated >= cutoff) continue;
    try {
      await client.session.delete({ path: { id: s.id } });
      reaped++;
    } catch {
    }
  }
  if (reaped > 0) {
    await safeLog(client, "info", "OpenAI proxy stale-session sweep", { reaped });
  }
}
var SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1e3;
function scheduleSessionSweeps(client) {
  void sweepStaleProxySessions(client).catch(() => {
  });
  const timer = setInterval(() => {
    void sweepStaleProxySessions(client).catch(() => {
    });
  }, SWEEP_INTERVAL_MS);
  timer.unref?.();
  return timer;
}
function setGenerationControls(sessionID, controls) {
  if (!sessionID || !controls || Object.keys(controls).length === 0) return;
  const state = getState();
  state.generationControls ??= /* @__PURE__ */ new Map();
  state.generationControls.set(sessionID, controls);
}
function clearGenerationControls(sessionID) {
  getState().generationControls?.delete(sessionID);
}
function v2TurnInput(model, messages, system, callerTools, options, onChunk) {
  const [prompt, ...media] = promptParts(messages, options.media, model, options.maxRequestBytes ?? DEFAULTS.maxRequestBytes);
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
    keepSessions: options.keepSessions
  };
}
async function executePrompt(client, _request, model, messages, system, callerTools = [], options = {}) {
  if (client.v2) {
    const result = await client.runTurn(v2TurnInput(model, messages, system, callerTools, options));
    return {
      content: result.content,
      structured: result.structured,
      toolCalls: result.toolCalls,
      request: _request,
      sessionID: result.sessionID,
      completion: { data: { info: { finish: result.finish, tokens: result.tokens } } }
    };
  }
  if (Array.isArray(callerTools) && callerTools.length > 0) {
    const result = await runAgentTurn(client, model, messages, system, callerTools, () => {
    }, options);
    return {
      content: result.content,
      toolCalls: result.toolCalls,
      request: _request,
      sessionID: result.sessionID,
      completion: {
        data: {
          info: {
            finish: result.finish,
            tokens: result.tokens
          }
        }
      }
    };
  }
  const tools = await getDisabledTools(client);
  let sessionID;
  let settled = false;
  try {
    const session = await client.session.create({ body: { title: `Proxy: ${model.id}` }, signal: options.signal });
    sessionID = session.data.id;
    setGenerationControls(sessionID, options.controls);
    const completion = await client.session.prompt({
      path: { id: sessionID },
      signal: options.signal,
      body: {
        model: { providerID: model.providerID, modelID: model.modelID },
        system,
        tools,
        parts: promptParts(messages, options.media, model, options.maxRequestBytes ?? DEFAULTS.maxRequestBytes),
        ...options.format ? { format: options.format } : {},
        ...options.variant ? { variant: options.variant } : {}
      }
    });
    const structured = completion.data.info?.structured;
    const content = structured === void 0 ? extractAssistantText(completion.data.parts ?? []) : JSON.stringify(structured);
    if (!content && completion.data.info?.error) throw new Error(completion.data.info.error.message ?? "Model call failed.");
    settled = true;
    return { content, structured, toolCalls: [], completion, request: _request, sessionID };
  } finally {
    clearGenerationControls(sessionID);
    if (settled) await deleteSession(client, sessionID, options.keepSessions, options.signal, options.deleteTimeoutMs);
  }
}
async function executePromptStreaming(client, model, messages, system, onChunk, callerTools = [], options = {}) {
  if (client.v2) return client.runTurn(v2TurnInput(model, messages, system, callerTools, options, onChunk));
  const result = await runAgentTurn(client, model, messages, system, callerTools, onChunk, options);
  return {
    sessionID: result.sessionID,
    tokens: result.tokens,
    finish: result.finish,
    toolCalls: result.toolCalls,
    content: result.structured === void 0 ? result.content : JSON.stringify(result.structured),
    structured: result.structured
  };
}
function createChatCompletionResponse(result, model) {
  const now = Math.floor(Date.now() / 1e3);
  const tokensIn = result.completion.data.info?.tokens?.input ?? 0;
  const tokensOut = result.completion.data.info?.tokens?.output ?? 0;
  const toolCalls = result.toolCalls ?? [];
  const message = toolCalls.length > 0 ? {
    role: "assistant",
    content: null,
    tool_calls: toolCalls.map((call) => ({
      id: call.id,
      type: "function",
      function: {
        name: call.name,
        arguments: JSON.stringify(call.arguments ?? {})
      }
    }))
  } : {
    role: "assistant",
    content: result.content
  };
  return {
    id: `chatcmpl_${crypto.randomUUID().replace(/-/g, "")}`,
    object: "chat.completion",
    created: now,
    model: model.id,
    choices: [
      {
        index: 0,
        finish_reason: toolCalls.length > 0 ? "tool_calls" : mapFinishReason(result.completion.data.info?.finish),
        message
      }
    ],
    usage: {
      prompt_tokens: tokensIn,
      completion_tokens: tokensOut,
      total_tokens: tokensIn + tokensOut
    }
  };
}
function createResponsesApiResponse(result, model) {
  const tokensIn = result.completion.data.info?.tokens?.input ?? 0;
  const tokensOut = result.completion.data.info?.tokens?.output ?? 0;
  const toolCalls = result.toolCalls ?? [];
  const output = toolCalls.length > 0 ? toolCalls.map((call) => ({
    id: `fc_${crypto.randomUUID().replace(/-/g, "")}`,
    type: "function_call",
    call_id: call.id,
    name: call.name,
    arguments: JSON.stringify(call.arguments ?? {}),
    status: "completed"
  })) : [
    {
      id: `msg_${crypto.randomUUID().replace(/-/g, "")}`,
      type: "message",
      status: "completed",
      role: "assistant",
      content: [
        {
          type: "output_text",
          text: result.content,
          annotations: []
        }
      ]
    }
  ];
  return {
    id: `resp_${crypto.randomUUID().replace(/-/g, "")}`,
    object: "response",
    created_at: Math.floor(Date.now() / 1e3),
    status: "completed",
    model: model.id,
    output,
    output_text: toolCalls.length > 0 ? "" : result.content,
    parallel_tool_calls: true,
    reasoning: {
      effort: result.request.reasoning?.effort ?? null,
      summary: null
    },
    text: {
      format: {
        type: "text"
      }
    },
    usage: {
      input_tokens: tokensIn,
      output_tokens: tokensOut,
      total_tokens: tokensIn + tokensOut,
      input_tokens_details: {
        cached_tokens: result.completion.data.info?.tokens?.cache?.read ?? 0
      },
      output_tokens_details: {
        reasoning_tokens: result.completion.data.info?.tokens?.reasoning ?? 0
      }
    }
  };
}
function mapFinishReason(finish) {
  if (!finish) return "stop";
  if (finish.includes("length")) return "length";
  return "stop";
}
async function safeLog(client, level, message, extra) {
  if (client.v2) return client.log(level, message, extra);
  try {
    await client.app.log({
      body: {
        service: "openai-proxy-plugin",
        level,
        message,
        extra
      }
    });
  } catch {
  }
}
async function getDisabledTools(client) {
  const state = getState();
  if (state.toolOffSwitch) return state.toolOffSwitch;
  const result = await client.tool.ids();
  const ids = Array.isArray(result.data) ? result.data : [];
  state.toolOffSwitch = Object.fromEntries(ids.map((id) => [id, false]));
  return state.toolOffSwitch;
}
function getToolBridgeState() {
  const state = getState();
  if (!state.toolBridge) {
    const configured = Number.parseInt(process.env.OPENCODE_LLM_PROXY_TOOL_BRIDGE_POOL_SIZE ?? "", 10);
    const poolSize = Number.isFinite(configured) && configured > 0 ? configured : 8;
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
      slotToolIDs: /* @__PURE__ */ new Map()
    };
  }
  return state.toolBridge;
}
async function acquireBridgeSlot(options = {}) {
  const bridgeState = getToolBridgeState();
  if (options.signal?.aborted) throw options.signal.reason ?? new ProxyError("Request was cancelled.", 499, "cancelled");
  if (bridgeState.freeSlots.length > 0) {
    return bridgeState.freeSlots.shift();
  }
  if (bridgeState.waiters.filter((waiter) => waiter.active).length >= (options.maxQueue ?? DEFAULTS.bridgeMaxQueue)) {
    throw new ProxyError("Tool capacity is busy. Try again later.", 429, "tool_capacity_overloaded");
  }
  return new Promise((resolve, reject) => {
    const waiter = { active: true };
    const removeWaiter = () => {
      bridgeState.waiters = bridgeState.waiters.filter((entry) => entry !== waiter);
    };
    const timeout = setTimeout(() => {
      if (!waiter.active) return;
      waiter.active = false;
      removeWaiter();
      options.signal?.removeEventListener("abort", onAbort);
      reject(new ProxyError("Timed out waiting for tool capacity.", 503, "tool_capacity_timeout"));
    }, options.timeoutMs ?? DEFAULTS.bridgeAcquireTimeoutMs);
    timeout.unref?.();
    const onAbort = () => {
      if (!waiter.active) return;
      waiter.active = false;
      clearTimeout(timeout);
      removeWaiter();
      reject(options.signal.reason ?? new ProxyError("Request was cancelled.", 499, "cancelled"));
    };
    waiter.resolve = (slot) => {
      if (!waiter.active) return false;
      waiter.active = false;
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(slot);
      return true;
    };
    bridgeState.waiters.push(waiter);
    options.signal?.addEventListener("abort", onAbort, { once: true });
  });
}
function releaseBridgeSlot(slotName) {
  const bridgeState = getToolBridgeState();
  if (bridgeState.waiters.length > 0) {
    while (bridgeState.waiters.length > 0) {
      const waiter = bridgeState.waiters.shift();
      if (waiter.resolve(slotName)) return;
    }
  }
  if (!bridgeState.freeSlots.includes(slotName)) bridgeState.freeSlots.push(slotName);
}
function sanitizeToolName(name, seen = /* @__PURE__ */ new Set()) {
  let sanitized = String(name ?? "").replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 60);
  if (!sanitized) sanitized = "tool";
  if (!/^[a-zA-Z_]/.test(sanitized)) sanitized = `t_${sanitized}`;
  let candidate = sanitized;
  let suffix = 2;
  while (seen.has(candidate)) {
    candidate = `${sanitized}_${suffix}`;
    suffix++;
  }
  seen.add(candidate);
  return candidate;
}
function normalizeParameters(parameters) {
  if (parameters && typeof parameters === "object") return parameters;
  return { type: "object", properties: {} };
}
function parseOpenAITools(body) {
  const list = [];
  if (Array.isArray(body?.tools)) {
    for (const entry of body.tools) {
      if (!entry || entry.type !== "function") continue;
      const fn = entry.function ?? entry;
      if (typeof fn.name === "string" && fn.name) {
        list.push({
          name: fn.name,
          description: typeof fn.description === "string" ? fn.description : "",
          parameters: normalizeParameters(fn.parameters)
        });
      }
    }
  } else if (Array.isArray(body?.functions)) {
    for (const fn of body.functions) {
      if (fn && typeof fn.name === "string" && fn.name) {
        list.push({
          name: fn.name,
          description: typeof fn.description === "string" ? fn.description : "",
          parameters: normalizeParameters(fn.parameters)
        });
      }
    }
  }
  return list;
}
function applyOpenAIToolChoice(tools, toolChoice) {
  if (toolChoice === "none") return [];
  if (toolChoice && typeof toolChoice === "object") {
    const name = toolChoice.function?.name ?? toolChoice.name;
    if (toolChoice.type === "function" && name) {
      return tools.filter((tool) => tool.name === name);
    }
  }
  return tools;
}
function parseAnthropicTools(body) {
  const list = [];
  if (Array.isArray(body?.tools)) {
    for (const tool of body.tools) {
      if (tool && typeof tool.name === "string" && tool.name) {
        list.push({
          name: tool.name,
          description: typeof tool.description === "string" ? tool.description : "",
          parameters: normalizeParameters(tool.input_schema)
        });
      }
    }
  }
  return list;
}
function applyAnthropicToolChoice(tools, toolChoice) {
  if (toolChoice?.type === "none") return [];
  if (toolChoice?.type === "tool" && toolChoice.name) {
    return tools.filter((tool) => tool.name === toolChoice.name);
  }
  return tools;
}
var GEMINI_SCHEMA_CHILD_MAPS = ["properties", "patternProperties", "$defs", "definitions"];
var GEMINI_SCHEMA_CHILD_LISTS = ["anyOf", "oneOf", "allOf", "prefixItems"];
function geminiSchemaToJsonSchema(schema) {
  if (Array.isArray(schema)) return schema.map(geminiSchemaToJsonSchema);
  if (!isPlainObject(schema)) return schema;
  const out = { ...schema };
  if (typeof out.type === "string") {
    if (out.type.toUpperCase() === "TYPE_UNSPECIFIED") delete out.type;
    else out.type = out.type.toLowerCase();
  } else if (Array.isArray(out.type)) {
    out.type = out.type.map((type) => typeof type === "string" ? type.toLowerCase() : type);
  }
  for (const key of GEMINI_SCHEMA_CHILD_MAPS) {
    if (isPlainObject(out[key])) {
      out[key] = Object.fromEntries(
        Object.entries(out[key]).map(([name, child]) => [name, geminiSchemaToJsonSchema(child)])
      );
    }
  }
  for (const key of GEMINI_SCHEMA_CHILD_LISTS) {
    if (Array.isArray(out[key])) out[key] = out[key].map(geminiSchemaToJsonSchema);
  }
  for (const key of ["items", "additionalProperties", "not"]) {
    if (isPlainObject(out[key]) || Array.isArray(out[key])) out[key] = geminiSchemaToJsonSchema(out[key]);
  }
  return out;
}
function geminiDeclarationParameters(decl) {
  const jsonSchema = decl.parametersJsonSchema ?? decl.parameters_json_schema;
  if (isPlainObject(jsonSchema)) return jsonSchema;
  return normalizeParameters(geminiSchemaToJsonSchema(decl.parameters));
}
function parseGeminiTools(body) {
  const list = [];
  if (Array.isArray(body?.tools)) {
    for (const toolGroup of body.tools) {
      const declarations = Array.isArray(toolGroup?.functionDeclarations) ? toolGroup.functionDeclarations : [];
      for (const decl of declarations) {
        if (decl && typeof decl.name === "string" && decl.name) {
          list.push({
            name: decl.name,
            description: typeof decl.description === "string" ? decl.description : "",
            parameters: geminiDeclarationParameters(decl)
          });
        }
      }
    }
  }
  return list;
}
function applyGeminiToolChoice(tools, toolConfig) {
  const mode = toolConfig?.functionCallingConfig?.mode;
  if (mode === "NONE") return [];
  const allowed = toolConfig?.functionCallingConfig?.allowedFunctionNames;
  if (Array.isArray(allowed) && allowed.length > 0) {
    return tools.filter((tool) => allowed.includes(tool.name));
  }
  return tools;
}
async function registerToolBridge(client, tools, options = {}) {
  const slotName = await acquireBridgeSlot(options);
  try {
    const seen = /* @__PURE__ */ new Set();
    const nameMap = /* @__PURE__ */ new Map();
    const bridgeTools = tools.map((tool) => {
      const sanitized = sanitizeToolName(tool.name, seen);
      nameMap.set(`${slotName}_${sanitized}`, tool.name);
      return { name: sanitized, description: tool.description, parameters: tool.parameters };
    });
    try {
      await client.mcp.disconnect({ path: { name: slotName } });
    } catch {
    }
    await client.mcp.add({
      body: {
        name: slotName,
        config: {
          type: "local",
          command: ["node", BRIDGE_SCRIPT_PATH],
          environment: {
            OPENCODE_LLM_PROXY_BRIDGE_TOOLS: JSON.stringify(bridgeTools)
          },
          timeout: 1e4
        }
      }
    });
    const toolIDs = bridgeTools.map((tool) => `${slotName}_${tool.name}`);
    const bridgeState = getToolBridgeState();
    bridgeState.slotToolIDs.set(slotName, toolIDs);
    return { slotName, toolIDs, nameMap };
  } catch (error) {
    releaseBridgeSlot(slotName);
    throw error;
  }
}
function releaseToolBridge(bridge) {
  if (bridge && !bridge.released) {
    bridge.released = true;
    releaseBridgeSlot(bridge.slotName);
  }
}
function buildToolsMap(baseTools, bridge) {
  const toolsMap = { ...baseTools };
  if (!bridge) return toolsMap;
  const bridgeState = getToolBridgeState();
  for (const ids of bridgeState.slotToolIDs.values()) {
    for (const id of ids) toolsMap[id] = false;
  }
  for (const id of bridge.toolIDs) toolsMap[id] = true;
  return toolsMap;
}
var POLL_INTERVAL_MS = 300;
async function pollAgentTurn(client, sessionID, ctx) {
  while (!ctx.state.finished) {
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    if (ctx.state.finished || ctx.signal?.aborted) return void 0;
    let list;
    try {
      const result = await client.session.messages({ path: { id: sessionID }, signal: ctx.signal });
      list = result.data ?? [];
    } catch {
      continue;
    }
    if (ctx.state.finished) return void 0;
    const assistants = list.filter((entry) => entry.info?.role === "assistant");
    if (assistants.length === 0) continue;
    const failed = assistants.find((entry) => entry.info?.error);
    if (failed) {
      const error = failed.info.error;
      ctx.onError(error?.data?.message ?? error?.message ?? "Model call failed.");
      return "done";
    }
    if (ctx.toolIDSet) {
      const toolEntry = assistants.find(
        (entry) => (entry.parts ?? []).some((part) => part.type === "tool" && ctx.toolIDSet.has(part.tool))
      );
      if (toolEntry) {
        for (const part of toolEntry.parts ?? []) {
          if (part.type === "tool" && ctx.toolIDSet.has(part.tool)) ctx.recordToolPart(part);
        }
        const stepDone = (toolEntry.parts ?? []).some((part) => part.type === "step-finish") || toolEntry.info?.finish === "tool-calls" || Boolean(toolEntry.info?.time?.completed);
        if (stepDone) return "tool";
        continue;
      }
    }
    const text2 = assistants.flatMap((entry) => entry.parts ?? []).filter((part) => part.type === "text" && typeof part.text === "string" && !part.synthetic).map((part) => part.text).join("");
    if (text2) ctx.onText(text2);
    const last = assistants.at(-1);
    if (last.info?.time?.completed && last.info?.finish && last.info.finish !== "tool-calls") return "done";
  }
  return void 0;
}
async function runAgentTurn(client, model, messages, system, callerTools, onChunk, options = {}) {
  const baseTools = await getDisabledTools(client);
  let toolsMap = baseTools;
  let bridge = null;
  if (Array.isArray(callerTools) && callerTools.length > 0) {
    bridge = await registerToolBridge(client, callerTools, {
      signal: options.signal,
      timeoutMs: options.bridgeAcquireTimeoutMs,
      maxQueue: options.bridgeMaxQueue
    });
    toolsMap = buildToolsMap(baseTools, bridge);
  }
  let sessionID;
  let eventStream;
  let removeAbortListener = () => {
  };
  const toolIDSet = bridge ? new Set(bridge.toolIDs) : null;
  let errorMessage = null;
  let content = "";
  const toolCallsByID = /* @__PURE__ */ new Map();
  let toolMessageID = null;
  let turnState = null;
  const recordToolPart = (part) => {
    const callID = part.callID;
    if (!callID) return;
    const input = part.state?.input;
    const hasInput = input && typeof input === "object" && !Array.isArray(input) && Object.keys(input).length > 0;
    const existing = toolCallsByID.get(callID);
    if (!existing) {
      toolCallsByID.set(callID, {
        id: callID,
        name: bridge.nameMap.get(part.tool) ?? part.tool,
        arguments: hasInput ? input : {},
        hasInput: Boolean(hasInput)
      });
    } else if (hasInput && !existing.hasInput) {
      existing.arguments = input;
      existing.hasInput = true;
    }
  };
  try {
    const session = await client.session.create({ body: { title: `Proxy: ${model.id}` }, signal: options.signal });
    sessionID = session.data.id;
    setGenerationControls(sessionID, options.controls);
    const onAbort = () => client.session.abort?.({ path: { id: sessionID } }).catch(() => {
    });
    removeAbortListener = () => options.signal?.removeEventListener("abort", onAbort);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const { stream } = await client.event.subscribe({ signal: options.signal });
    eventStream = stream;
    await client.session.promptAsync({
      path: { id: sessionID },
      signal: options.signal,
      body: {
        model: { providerID: model.providerID, modelID: model.modelID },
        system,
        tools: toolsMap,
        parts: promptParts(messages, options.media, model, options.maxRequestBytes ?? DEFAULTS.maxRequestBytes),
        ...options.format ? { format: options.format } : {},
        ...options.variant ? { variant: options.variant } : {}
      }
    });
    turnState = { finished: false };
    const eventLoop = (async () => {
      for await (const event of stream) {
        if (turnState.finished) break;
        if (event.type === "message.part.delta") {
          const props = event.properties;
          if (props?.sessionID === sessionID && props?.field === "text" && typeof props.delta === "string" && props.delta.length > 0) {
            content += props.delta;
            await onChunk?.(props.delta);
          }
        } else if (event.type === "message.part.updated") {
          const part = event.properties?.part;
          if (!part || part.sessionID !== sessionID) continue;
          if (toolIDSet && part.type === "tool" && toolIDSet.has(part.tool) && (!toolMessageID || part.messageID === toolMessageID)) {
            if (part.messageID) toolMessageID = part.messageID;
            recordToolPart(part);
          } else if (part.type === "step-finish" && toolCallsByID.size > 0 && (!toolMessageID || part.messageID === toolMessageID)) {
            try {
              await client.session.abort({ path: { id: sessionID } });
            } catch {
            }
            break;
          }
        } else if (event.type === "session.error") {
          if (event.properties?.sessionID === sessionID) {
            errorMessage = event.properties?.error?.message ?? "Model call failed.";
          }
          break;
        } else if (event.type === "session.idle") {
          if (event.properties?.sessionID === sessionID) {
            break;
          }
        }
      }
    })();
    const pollLoop = pollAgentTurn(client, sessionID, {
      state: turnState,
      signal: options.signal,
      toolIDSet,
      recordToolPart,
      onError: (message) => {
        errorMessage = message;
      },
      onText: (fullText) => {
        if (fullText.length > content.length && fullText.startsWith(content)) {
          const delta = fullText.slice(content.length);
          content = fullText;
          Promise.resolve(onChunk?.(delta)).catch(() => {
          });
        }
      }
    });
    eventLoop.catch(() => {
    });
    const winner = await Promise.race([
      eventLoop.then(() => "events"),
      pollLoop.then((outcome) => outcome ?? "aborted")
    ]);
    turnState.finished = true;
    if (winner === "tool") {
      try {
        await client.session.abort({ path: { id: sessionID } });
      } catch {
      }
    }
    if (options.signal?.aborted) throw options.signal.reason ?? new Error("Request was cancelled.");
  } finally {
    if (turnState) turnState.finished = true;
    removeAbortListener();
    try {
      const disposal = eventStream?.return?.();
      if (disposal && typeof disposal.then === "function") {
        await Promise.race([disposal.catch(() => {
        }), new Promise((resolve) => setTimeout(resolve, 250))]);
      }
    } catch {
    }
    clearGenerationControls(sessionID);
    releaseToolBridge(bridge);
  }
  const toolCalls = [...toolCallsByID.values()].map((call) => ({
    id: call.id,
    name: call.name,
    arguments: call.arguments ?? {}
  }));
  if (errorMessage && toolCalls.length === 0) {
    throw new Error(errorMessage);
  }
  const messagesResult = await client.session.messages({ path: { id: sessionID }, signal: options.signal });
  const assistantEntry = (messagesResult.data ?? []).filter((m) => m.info?.role === "assistant").at(-1);
  const assistantInfo = assistantEntry?.info;
  if (!content && toolCalls.length === 0) {
    content = extractAssistantText(assistantEntry?.parts ?? []);
  }
  if (!content && assistantInfo?.structured !== void 0) content = JSON.stringify(assistantInfo.structured);
  const result = {
    sessionID,
    content,
    toolCalls,
    tokens: assistantInfo?.tokens ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    finish: toolCalls.length > 0 ? "tool_calls" : assistantInfo?.finish,
    structured: assistantInfo?.structured
  };
  if (!errorMessage) await deleteSession(client, sessionID, options.keepSessions, options.signal, options.deleteTimeoutMs);
  return result;
}
async function listModels(client) {
  if (client.v2) return client.listModels();
  const result = await client.config.providers();
  const payload = result.data;
  const all = Array.isArray(payload?.providers) ? payload.providers : [];
  return all.flatMap((provider) => {
    const models = provider.models ?? {};
    return Object.values(models).map((model) => ({
      id: `${provider.id}/${model.id}`,
      providerID: provider.id,
      modelID: model.id,
      name: model.name ?? model.id,
      capabilities: model.capabilities,
      limit: model.limit,
      cost: model.cost,
      status: model.status,
      variants: model.variants
    }));
  });
}
async function resolveModel(client, requestedModel, providerOverride) {
  const allModels = await listModels(client);
  if (providerOverride && requestedModel.includes("/")) {
    const [providerID] = requestedModel.split("/");
    if (providerID !== providerOverride) {
      throw new Error(`Model '${requestedModel}' does not match provider override '${providerOverride}'.`);
    }
  }
  if (providerOverride) {
    const match = allModels.find(
      (model) => model.providerID === providerOverride && model.modelID === requestedModel
    );
    if (match) return match;
  }
  if (requestedModel.includes("/")) {
    const [providerID, ...rest] = requestedModel.split("/");
    const modelID = rest.join("/");
    const fullMatch = allModels.find(
      (model) => model.providerID === providerID && model.modelID === modelID
    );
    if (fullMatch) return fullMatch;
  }
  const bareMatches = allModels.filter((model) => model.modelID === requestedModel);
  if (providerOverride) {
    const providerMatch = bareMatches.find((model) => model.providerID === providerOverride);
    if (providerMatch) return providerMatch;
  }
  if (bareMatches.length === 1) return bareMatches[0];
  if (bareMatches.length > 1) {
    throw new Error(
      `Model '${requestedModel}' is ambiguous. Use provider/model, for example '${bareMatches[0].id}'.`
    );
  }
  throw new Error(`Unknown model '${requestedModel}'. Call GET /v1/models to inspect available IDs.`);
}
async function resolveModelCandidates(client, requestedModel, providerOverride, aliases = {}) {
  const configured = aliases[requestedModel];
  const targets = typeof configured === "string" ? [configured] : configured;
  if (configured !== void 0 && (!Array.isArray(targets) || targets.length === 0 || targets.some((target) => typeof target !== "string"))) {
    throw new ProxyError(`Model alias '${requestedModel}' is invalid.`, 500, "invalid_config");
  }
  const ids = targets ?? [requestedModel];
  const models = [];
  for (const id of ids) models.push(await resolveModel(client, id, providerOverride));
  return models;
}
function isRetryableError(error) {
  if (error instanceof ProxyError && error.status < 500) return false;
  return !error?.message?.toLowerCase().includes("invalid");
}
function upstreamOutcome(error) {
  if (error?.code === "timeout" || error?.status === 504) return "timeout";
  if (error?.code === "cancelled" || error?.status === 499) return "cancelled";
  return "error";
}
var SECRET_PATTERNS = [
  [/\b(sk|pk|rk|ghp|gho|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}/gi, "[redacted]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]"],
  [/\b(api[-_]?key|access[-_]?token|authorization|token|secret|password)\b\s*[:=]\s*["']?[^\s"',;}]{6,}/gi, "$1 [redacted]"],
  [/\b[A-Fa-f0-9]{32,}\b/g, "[redacted]"]
];
function scrubUpstreamMessage(message, maxLength = 500) {
  let text2 = typeof message === "string" ? message.trim() : "";
  if (!text2) return "";
  for (const [pattern, replacement] of SECRET_PATTERNS) text2 = text2.replace(pattern, replacement);
  const collapsed = text2.replace(/\s+/g, " ");
  return collapsed.length > maxLength ? `${collapsed.slice(0, maxLength)}\u2026` : collapsed;
}
function upstreamErrorMessage(error) {
  if (error instanceof ProxyError) return error.message;
  const reason = scrubUpstreamMessage(error instanceof Error ? error.message : String(error ?? ""));
  return reason ? `Upstream request failed: ${reason}` : "Upstream request failed.";
}
function recordExecutionMetrics(result) {
  const tokens = result?.tokens ?? result?.completion?.data?.info?.tokens;
  getMetrics().recordUpstreamAttempt("success");
  if (tokens) getMetrics().recordTokens(tokens);
}
async function executeWithFallback(candidates, operation) {
  let lastError;
  for (const candidate of candidates) {
    try {
      const result = await operation(candidate);
      recordExecutionMetrics(result);
      return { result, model: candidate };
    } catch (error) {
      getMetrics().recordUpstreamAttempt(upstreamOutcome(error));
      lastError = error;
      if (!isRetryableError(error)) throw error;
    }
  }
  throw lastError;
}
async function executeStreamingWithFallback(candidates, operation, hasOutput) {
  let lastError;
  for (const candidate of candidates) {
    try {
      const result = await operation(candidate);
      recordExecutionMetrics(result);
      return { result, model: candidate };
    } catch (error) {
      getMetrics().recordUpstreamAttempt(upstreamOutcome(error));
      lastError = error;
      if (hasOutput() || !isRetryableError(error)) throw error;
    }
  }
  throw lastError;
}
function createSseQueue() {
  const chunks = [];
  let resolve = null;
  let done = false;
  function enqueue(value) {
    chunks.push(value);
    if (resolve) {
      const r = resolve;
      resolve = null;
      r();
    }
  }
  function finish() {
    done = true;
    if (resolve) {
      const r = resolve;
      resolve = null;
      r();
    }
  }
  async function* generateChunks() {
    while (true) {
      while (chunks.length > 0) {
        yield chunks.shift();
      }
      if (done) break;
      await new Promise((r) => {
        resolve = r;
      });
    }
    while (chunks.length > 0) {
      yield chunks.shift();
    }
  }
  return { enqueue, finish, generateChunks };
}
function streamResponse(headers, generator, options = {}) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    async start(controller) {
      try {
        for await (const chunk of generator) {
          controller.enqueue(encoder.encode(chunk));
        }
      } catch {
      } finally {
        controller.close();
        options.onDone?.();
      }
    },
    cancel(reason) {
      options.onCancel?.(reason);
      options.onDone?.();
    }
  });
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      ...headers
    }
  });
}
function sseResponse(headers, generator, options) {
  return streamResponse(headers, generator, options);
}
function once(callback) {
  let called = false;
  return () => {
    if (called) return;
    called = true;
    callback?.();
  };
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
      context_length: model.limit.context,
      max_tokens: model.limit.output,
      x_opencode: {
        name: model.name,
        status: model.status,
        capabilities: model.capabilities,
        limits: model.limit,
        variants: model.variants,
        cost: model.cost
      }
    }))
  };
}
function normalizeAnthropicMessages(messages) {
  const toolNameByUseId = /* @__PURE__ */ new Map();
  return messages.map((message) => {
    let content = "";
    if (typeof message.content === "string") {
      content = message.content.trim();
    } else if (Array.isArray(message.content)) {
      content = message.content.map((block) => {
        if (!block) return "";
        if (block.type === "text" && typeof block.text === "string") {
          return block.text.trim();
        }
        if (block.type === "tool_use") {
          if (block.id) toolNameByUseId.set(block.id, block.name);
          return `[Called tool ${block.name} with arguments ${JSON.stringify(block.input ?? {})}]`;
        }
        if (block.type === "tool_result") {
          const name = toolNameByUseId.get(block.tool_use_id) ?? "tool";
          let resultText = "";
          if (typeof block.content === "string") {
            resultText = block.content;
          } else if (Array.isArray(block.content)) {
            resultText = block.content.filter((inner) => inner && inner.type === "text" && typeof inner.text === "string").map((inner) => inner.text).join("\n\n");
          }
          return `[Result from tool ${name}]: ${resultText}`;
        }
        return "";
      }).filter(Boolean).join("\n\n");
    }
    return { role: message.role, content };
  }).filter((message) => message.content.length > 0);
}
function normalizeAnthropicSystem(system) {
  if (typeof system === "string") {
    const trimmed = system.trim();
    return trimmed || null;
  }
  if (Array.isArray(system)) {
    const text2 = system.filter((block) => block && block.type === "text" && typeof block.text === "string").map((block) => block.text.trim()).filter(Boolean).join("\n\n");
    return text2 || null;
  }
  return null;
}
function mapFinishReasonToAnthropic(finish) {
  if (!finish) return "end_turn";
  if (finish.includes("length")) return "max_tokens";
  return "end_turn";
}
function createAnthropicResponse(result, model) {
  const tokensIn = result.completion.data.info?.tokens?.input ?? 0;
  const tokensOut = result.completion.data.info?.tokens?.output ?? 0;
  const toolCalls = result.toolCalls ?? [];
  const content = toolCalls.length > 0 ? toolCalls.map((call) => ({
    type: "tool_use",
    id: call.id,
    name: call.name,
    input: call.arguments ?? {}
  })) : [{ type: "text", text: result.content }];
  return {
    id: `msg_${crypto.randomUUID().replace(/-/g, "")}`,
    type: "message",
    role: "assistant",
    content,
    model: model.id,
    stop_reason: toolCalls.length > 0 ? "tool_use" : mapFinishReasonToAnthropic(result.completion.data.info?.finish),
    stop_sequence: null,
    usage: { input_tokens: tokensIn, output_tokens: tokensOut }
  };
}
function anthropicBadRequest(message, status = 400, request) {
  return json(
    { type: "error", error: { type: "invalid_request_error", message } },
    status,
    {},
    request
  );
}
function anthropicInternalError(message, status = 500, request) {
  return json(
    { type: "error", error: { type: "api_error", message } },
    status,
    {},
    request
  );
}
function normalizeGeminiContents(contents) {
  if (!Array.isArray(contents)) return [];
  return contents.map((item) => {
    const role = item.role === "model" ? "assistant" : item.role ?? "user";
    const content = Array.isArray(item.parts) ? item.parts.map((part) => {
      if (!part) return "";
      if (typeof part.text === "string") return part.text.trim();
      if (part.functionCall) {
        return `[Called tool ${part.functionCall.name} with arguments ${JSON.stringify(part.functionCall.args ?? {})}]`;
      }
      if (part.functionResponse) {
        return `[Result from tool ${part.functionResponse.name}]: ${JSON.stringify(part.functionResponse.response ?? {})}`;
      }
      return "";
    }).filter(Boolean).join("\n\n") : "";
    return { role, content };
  }).filter((m) => m.content.length > 0);
}
function generationControls(body) {
  const source = body.generationConfig ?? body;
  const controls = {};
  if (source.temperature !== void 0) {
    if (typeof source.temperature !== "number" || source.temperature < 0 || source.temperature > 2) {
      throw new ProxyError("'temperature' must be a number between 0 and 2.", 400, "invalid_parameter");
    }
    controls.temperature = source.temperature;
  }
  const topP = source.top_p ?? source.topP;
  if (topP !== void 0) {
    if (typeof topP !== "number" || topP < 0 || topP > 1) throw new ProxyError("'top_p' must be between 0 and 1.", 400, "invalid_parameter");
    controls.topP = topP;
  }
  const topK = source.topK;
  if (topK !== void 0) {
    if (!Number.isInteger(topK) || topK < 1) throw new ProxyError("'topK' must be a positive integer.", 400, "invalid_parameter");
    controls.topK = topK;
  }
  const maxTokensField = ["max_completion_tokens", "max_output_tokens", "max_tokens", "maxOutputTokens"].find(
    (name) => source[name] != null
  );
  if (maxTokensField) {
    const maxTokens = source[maxTokensField];
    if (!Number.isInteger(maxTokens) || maxTokens < 1) {
      throw new ProxyError(`'${maxTokensField}' must be a positive integer.`, 400, "invalid_parameter");
    }
    controls.maxTokens = maxTokens;
  }
  return controls;
}
function extractGeminiSystemInstruction(systemInstruction) {
  if (!systemInstruction) return null;
  if (typeof systemInstruction === "string") return systemInstruction.trim();
  if (Array.isArray(systemInstruction.parts)) {
    return systemInstruction.parts.map((part) => typeof part?.text === "string" ? part.text.trim() : "").filter(Boolean).join("\n\n");
  }
  return null;
}
function mapFinishReasonToGemini(finish) {
  if (!finish) return "STOP";
  if (finish.includes("length")) return "MAX_TOKENS";
  if (finish.includes("tool")) return "STOP";
  return "STOP";
}
function createGeminiResponse(content, finish, tokens, toolCalls) {
  const calls = toolCalls ?? [];
  const parts = calls.length > 0 ? calls.map((call) => ({ functionCall: { name: call.name, args: call.arguments ?? {} } })) : [{ text: content }];
  return {
    candidates: [
      {
        content: { role: "model", parts },
        finishReason: mapFinishReasonToGemini(finish),
        index: 0
      }
    ],
    usageMetadata: {
      promptTokenCount: tokens?.input ?? 0,
      candidatesTokenCount: tokens?.output ?? 0,
      totalTokenCount: (tokens?.input ?? 0) + (tokens?.output ?? 0)
    }
  };
}
function geminiModelFromPath(pathname) {
  const match = pathname.match(/^\/v1beta\/models\/(.+):(?:generateContent|streamGenerateContent)$/);
  return match ? decodeURIComponent(match[1]) : null;
}
var PASSTHROUGH_PATHS = /* @__PURE__ */ new Set(["/v1/chat/completions", "/v1/responses", "/v1/messages"]);
var UPSTREAM_MODELS_TTL_MS = 6e4;
function createProxyFetchHandler(client, runtime = {}) {
  const configEnv = snapshotConfigEnv();
  const config = loadConfig(configEnv);
  const initialFileInfo = inspectUnifiedConfigFile(configEnv);
  let configState = {
    path: initialFileInfo.path,
    exists: initialFileInfo.exists,
    error: initialFileInfo.error,
    lastReloadAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  let configSignature = configSignatureFor(initialFileInfo, configEnv);
  let passthroughInfo = inspectPassthroughConfig(configEnv);
  let passthrough = passthroughInfo.config;
  const requestLog = createRequestLog();
  const startedAt = runtime.startedAt ?? Date.now();
  let upstreamModelsCache = null;
  function refreshConfig(force = false) {
    const fileInfo = inspectUnifiedConfigFile(configEnv);
    const signature = configSignatureFor(fileInfo, configEnv);
    if (!force && signature === configSignature) return false;
    configSignature = signature;
    if (fileInfo.error) {
      configState = {
        ...configState,
        path: fileInfo.path,
        exists: fileInfo.exists,
        error: fileInfo.error,
        lastErrorAt: (/* @__PURE__ */ new Date()).toISOString()
      };
      return false;
    }
    try {
      const next = loadConfig(configEnv);
      Object.assign(config, next);
      const nextPassthroughInfo = inspectPassthroughConfig(configEnv);
      const passthroughChanged = JSON.stringify(nextPassthroughInfo.config ?? null) !== JSON.stringify(passthrough ?? null) || nextPassthroughInfo.error !== passthroughInfo.error || nextPassthroughInfo.path !== passthroughInfo.path;
      passthroughInfo = nextPassthroughInfo;
      passthrough = nextPassthroughInfo.config;
      if (passthroughChanged) upstreamModelsCache = null;
      configState = {
        path: fileInfo.path,
        exists: fileInfo.exists,
        error: null,
        lastReloadAt: (/* @__PURE__ */ new Date()).toISOString()
      };
      return true;
    } catch (error) {
      configState = {
        ...configState,
        path: fileInfo.path,
        exists: fileInfo.exists,
        error: error instanceof Error ? error.message : String(error),
        lastErrorAt: (/* @__PURE__ */ new Date()).toISOString()
      };
      return false;
    }
  }
  function describeConfigForApi() {
    const passthroughDescription = describePassthrough(passthroughInfo);
    const editableBaseUrl = editableUpstreamUrl(passthrough?.baseUrl);
    return {
      path: configState.path,
      exists: configState.exists,
      error: configState.error,
      lastReloadAt: configState.lastReloadAt,
      envOverrides: configEnvOverrides(configEnv),
      runtimeServer: {
        host: runtime.hostname ?? null,
        port: runtime.port ?? null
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
          keepSessions: config.keepSessions
        },
        cors: {
          origins: config.corsOrigins,
          allowPrivateNetwork: config.allowPrivateNetwork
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
          timeoutMs: config.remoteMedia.timeoutMs
        }
      },
      passthrough: {
        ...passthroughDescription,
        baseUrl: editableBaseUrl.value,
        redactedBaseUrl: passthroughDescription.baseUrl,
        baseUrlRedacted: editableBaseUrl.redacted
      }
    };
  }
  function applyPassthroughSubmission(merged, submission) {
    if (submission.baseUrl !== void 0) {
      const submitted = typeof submission.baseUrl === "string" ? submission.baseUrl.trim() : submission.baseUrl;
      const submittedRedacted = typeof submitted === "string" && submitted === redactUpstreamUrl(merged.baseUrl);
      if (!(upstreamUrlHasHiddenParts(merged.baseUrl) && submittedRedacted)) merged.baseUrl = submitted;
    }
    if (submission.prefix !== void 0) merged.prefix = submission.prefix;
    if (submission.unprefixed !== void 0) merged.unprefixed = submission.unprefixed;
    if (submission.authHeader !== void 0) merged.authHeader = submission.authHeader;
    if (typeof submission.apiKey === "string" && submission.apiKey.trim() !== "") merged.apiKey = submission.apiKey;
    else if (submission.clearApiKey === true) delete merged.apiKey;
    else if (!merged.apiKey && passthrough?.apiKey) merged.apiKey = passthrough.apiKey;
  }
  async function saveConfigUpdate(body) {
    if (!isPlainObject(body)) throw new ProxyError("Request body must be a JSON object.", 400, "invalid_request");
    const submitted = body.config;
    if (!isPlainObject(submitted)) throw new ProxyError("'config' object is required.", 400, "invalid_request");
    if (Object.hasOwn(submitted, "tokens")) {
      throw new ProxyError("tokens are not editable from the dashboard; edit the config file or use OPENCODE_LLM_PROXY_TOKEN(S).", 400, "invalid_request");
    }
    const configPath = unifiedConfigPath(configEnv);
    const nextDoc = readRawJsonObject(configPath);
    for (const section of ["server", "limits", "cors", "aliases", "metrics", "remoteMedia"]) {
      if (Object.hasOwn(submitted, section)) nextDoc[section] = submitted[section];
    }
    let legacyPassthroughPath = null;
    let legacyPassthroughDoc;
    if (Object.hasOwn(body, "passthrough")) {
      const submission = body.passthrough;
      const useLegacyFile = passthroughInfo.source === "env" || passthroughInfo.source === "file" && passthroughInfo.exists;
      if (useLegacyFile) {
        legacyPassthroughPath = passthroughInfo.path;
        if (submission === null) {
          legacyPassthroughDoc = null;
        } else {
          if (!isPlainObject(submission)) throw new ProxyError("'passthrough' must be an object or null.", 400, "invalid_request");
          const merged = { ...readRawJsonObject(passthroughInfo.path, "Passthrough config file") };
          applyPassthroughSubmission(merged, submission);
          const parsed = parsePassthroughObject(merged);
          if (parsed.error) throw new ProxyError(`passthrough: ${parsed.error}`, 400, "invalid_config");
          legacyPassthroughDoc = merged;
        }
      } else if (submission === null) {
        nextDoc.passthrough = null;
      } else {
        if (!isPlainObject(submission)) throw new ProxyError("'passthrough' must be an object or null.", 400, "invalid_request");
        const merged = { ...isPlainObject(nextDoc.passthrough) ? nextDoc.passthrough : {} };
        applyPassthroughSubmission(merged, submission);
        const parsed = parsePassthroughObject(merged);
        if (parsed.error) throw new ProxyError(`passthrough: ${parsed.error}`, 400, "invalid_config");
        nextDoc.passthrough = merged;
      }
    }
    try {
      normalizeConfigFile(nextDoc);
    } catch (error) {
      throw new ProxyError(error instanceof Error ? error.message : String(error), 400, "invalid_config");
    }
    try {
      writePrivateJsonFile(configPath, nextDoc);
      if (legacyPassthroughPath) {
        if (legacyPassthroughDoc === null) {
          try {
            unlinkSync(legacyPassthroughPath);
          } catch (error) {
            if (error?.code !== "ENOENT") throw error;
          }
        } else {
          writePrivateJsonFile(legacyPassthroughPath, legacyPassthroughDoc);
        }
      }
    } catch (error) {
      throw new ProxyError(`Failed to write config: ${error instanceof Error ? error.message : String(error)}`, 500, "config_write_failed");
    }
    unifiedConfigCache = null;
    configSignature = "";
    refreshConfig(true);
    return describeConfigForApi();
  }
  async function isUpstreamModel(model) {
    if (!passthrough.unprefixed) return false;
    const now = Date.now();
    if (!upstreamModelsCache || now - upstreamModelsCache.at > UPSTREAM_MODELS_TTL_MS) {
      let ids = /* @__PURE__ */ new Set();
      try {
        const response = await fetch(`${passthrough.baseUrl}/v1/models`, {
          headers: applyUpstreamAuth(new Headers(), passthrough),
          signal: AbortSignal.timeout(3e3)
        });
        if (response.ok) {
          const data = await response.json();
          ids = new Set((data?.data ?? []).map((entry) => entry?.id).filter((id) => typeof id === "string"));
        }
      } catch {
      }
      upstreamModelsCache = { at: now, ids };
    }
    return upstreamModelsCache.ids.has(model);
  }
  async function proxyPassthrough(request, url, body, upstreamModel) {
    const upstreamBody = JSON.stringify({ ...body, model: upstreamModel });
    const headers = passthroughHeaders(request, passthrough);
    let upstream;
    try {
      upstream = await fetch(`${passthrough.baseUrl}${url.pathname}${url.search}`, {
        method: "POST",
        headers,
        body: upstreamBody,
        signal: request.signal
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await safeLog(client, "error", "Passthrough request failed", {
        error: message,
        path: url.pathname
      });
      return badRequest(`Passthrough request failed: ${message}`, 502, request);
    }
    const responseHeaders = stripHopByHop(new Headers(upstream.headers), upstream.headers);
    responseHeaders.delete("content-encoding");
    responseHeaders.delete("content-length");
    responseHeaders.set("x-opencode-passthrough", "true");
    for (const [key, value] of Object.entries(commonHeaders(request, config))) {
      responseHeaders.set(key, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
  }
  const handleRequest = async (request, capture = {}) => {
    const url = new URL(request.url);
    const origin = request.headers.get("origin");
    if (request.method === "OPTIONS") {
      const method = request.headers.get("access-control-request-method");
      const requestedHeaders = (request.headers.get("access-control-request-headers") ?? "").split(",").map((value) => value.trim().toLowerCase()).filter(Boolean);
      const allowedHeaders = /* @__PURE__ */ new Set(["authorization", "content-type", "x-opencode-provider", "x-opencode-variant", "x-request-id"]);
      const allowedOrigin = origin && (config.corsOrigins.includes("*") || config.corsOrigins.includes(origin));
      if (!allowedOrigin || method && !["GET", "POST", "OPTIONS"].includes(method) || requestedHeaders.some((value) => !allowedHeaders.has(value))) {
        return text("CORS preflight rejected", 403, request, config);
      }
      return new Response(null, { status: 204, headers: commonHeaders(request, config) });
    }
    if (origin && !config.corsOrigins.includes("*") && !config.corsOrigins.includes(origin)) {
      return text("Origin not allowed", 403, request, config);
    }
    if (request.method === "GET" && (url.pathname === "/ui" || url.pathname === "/ui/")) {
      return dashboardResponse(request, config);
    }
    if (!isAuthorized(request, config)) {
      return unauthorized(request, config);
    }
    if (passthrough && request.method === "POST" && PASSTHROUGH_PATHS.has(url.pathname)) {
      let rawBody;
      try {
        rawBody = await readTextBody(request, config.maxRequestBytes, request.signal);
      } catch (error) {
        if (error instanceof ProxyError) {
          return badRequest(error.message, error.status, request, error.code);
        }
        return badRequest("Failed to read request body.", 400, request);
      }
      let parsedBody;
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = void 0;
      }
      captureRequestPayload(capture, url.pathname, parsedBody, rawBody);
      if (typeof parsedBody?.model === "string") {
        if (passthrough.prefix && parsedBody.model.startsWith(passthrough.prefix)) {
          return proxyPassthrough(
            request,
            url,
            parsedBody,
            parsedBody.model.slice(passthrough.prefix.length)
          );
        }
        if (passthrough.unprefixed && await isUpstreamModel(parsedBody.model)) {
          return proxyPassthrough(request, url, parsedBody, parsedBody.model);
        }
      }
      const replayHeaders = new Headers(request.headers);
      replayHeaders.delete("content-length");
      request = new Request(request.url, {
        method: request.method,
        headers: replayHeaders,
        body: rawBody,
        signal: request.signal
      });
    }
    const started = Date.now();
    const context = createRequestSignal(request, config.requestTimeoutMs);
    let releaseSlot = () => {
    };
    let deferredCleanup = false;
    if (request.method === "POST" && !url.pathname.startsWith("/api/")) {
      try {
        releaseSlot = await acquireRequestSlot(config, context.signal);
      } catch (error) {
        context.finish();
        const status = error instanceof ProxyError ? error.status : 503;
        return badRequest(status === 503 ? "The proxy is busy. Try again later." : "Request was cancelled.", status, request);
      }
    }
    const options = {
      signal: context.signal,
      maxRequestBytes: config.maxRequestBytes,
      bridgeAcquireTimeoutMs: config.bridgeAcquireTimeoutMs,
      bridgeMaxQueue: config.bridgeMaxQueue,
      keepSessions: config.keepSessions,
      deleteTimeoutMs: config.deleteTimeoutMs
    };
    const streamCleanup = once(() => {
      releaseSlot();
      context.finish();
      safeLog(client, "info", "Proxy stream completed", {
        method: request.method,
        path: url.pathname,
        durationMs: Date.now() - started
      });
    });
    try {
      if (request.method === "GET" && url.pathname === "/api/overview") {
        const host = runtime.hostname ?? url.hostname;
        const port = runtime.port ?? (url.port ? Number(url.port) : void 0);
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
            keepSessions: config.keepSessions
          },
          metrics: { enabled: config.metricsEnabled },
          remoteMedia: {
            enabled: config.remoteMedia.enabled,
            allowedSchemes: config.remoteMedia.allowedSchemes,
            maxBytes: config.remoteMedia.maxBytes,
            maxItems: config.remoteMedia.maxItems
          },
          passthrough: describePassthrough(passthroughInfo),
          configFile: {
            path: configState.path,
            exists: configState.exists,
            error: configState.error,
            lastReloadAt: configState.lastReloadAt
          }
        }, 200, {}, request);
      }
      if (request.method === "GET" && url.pathname === "/api/models") {
        try {
          const models = await listModels(client);
          return json({ models, aliases: config.aliases }, 200, {}, request);
        } catch (error) {
          await safeLog(client, "error", "Failed to list models for dashboard", {
            error: error instanceof Error ? error.message : String(error)
          });
          return internalError("Failed to load models from OpenCode.", 500, request);
        }
      }
      if (request.method === "GET" && url.pathname === "/api/requests") {
        const requestedLimit = Number.parseInt(url.searchParams.get("limit") ?? "50", 10);
        const limit = Number.isFinite(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 200) : 50;
        return json({ requests: requestLog.list(limit) }, 200, {}, request);
      }
      const requestDetailMatch = request.method === "GET" ? url.pathname.match(/^\/api\/requests\/(\d+)$/) : null;
      if (requestDetailMatch) {
        const entry = requestLog.get(Number(requestDetailMatch[1]));
        if (!entry) {
          return json({
            error: { message: "Request not found", type: "invalid_request_error" }
          }, 404, {}, request);
        }
        return json({ request: entry }, 200, {}, request);
      }
      const replayMatch = request.method === "POST" ? url.pathname.match(/^\/api\/requests\/(\d+)\/replay$/) : null;
      if (replayMatch) {
        const entry = requestLog.get(Number(replayMatch[1]));
        if (!entry) {
          return json({
            error: { message: "Request not found", type: "invalid_request_error" }
          }, 404, {}, request);
        }
        const bodyless = entry.method === "GET" || entry.method === "HEAD";
        if (!entry.body && !bodyless) {
          return badRequest(
            entry.bodyTruncated ? "The captured request body was too large to store and cannot be replayed." : "This request has no captured body to replay.",
            400,
            request,
            "replay_unavailable"
          );
        }
        let override = null;
        try {
          const overrideText = await readTextBody(request, config.maxRequestBytes, context.signal);
          if (overrideText.trim()) override = JSON.parse(overrideText);
        } catch {
          return badRequest("Replay options must be valid JSON.", 400, request);
        }
        let replayBody = entry.body ?? void 0;
        if (override && typeof override === "object" && typeof override.model === "string" && override.model.trim()) {
          let parsed;
          try {
            parsed = JSON.parse(entry.body);
          } catch {
            parsed = null;
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return badRequest("The captured request body is not a JSON object and cannot override the model.", 400, request);
          }
          parsed.model = override.model.trim();
          replayBody = JSON.stringify(parsed);
        }
        const replayHeaders = new Headers();
        if (replayBody !== void 0) replayHeaders.set("content-type", "application/json");
        if (entry.providerOverride) replayHeaders.set("x-opencode-provider", entry.providerOverride);
        if (entry.variant) replayHeaders.set("x-opencode-variant", entry.variant);
        if (config.tokens.length > 0) replayHeaders.set("authorization", `Bearer ${config.tokens[0]}`);
        const replayRequest = new Request(`${url.origin}${entry.path}${entry.search ?? ""}`, {
          method: entry.method,
          headers: replayHeaders,
          body: replayBody,
          signal: context.signal
        });
        const replayStarted = Date.now();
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
          replayedFrom: entry.id
        });
        try {
          const replayResponse = await handleRequest(replayRequest, { entry: replayEntry });
          const contentType = replayResponse.headers.get("content-type");
          const { text: responseText, truncated } = await readResponsePreview(replayResponse);
          replayEntry.status = replayResponse.status;
          replayEntry.durationMs = Date.now() - replayStarted;
          replayEntry.passthrough = replayResponse.headers.get("x-opencode-passthrough") === "true";
          replayEntry.requestId = replayResponse.headers.get("x-request-id") ?? null;
          replayEntry.streaming = Boolean(contentType?.includes("text/event-stream") || contentType?.includes("application/x-ndjson"));
          replayEntry.responseBytes = Buffer2.byteLength(responseText, "utf8");
          replayEntry.responsePreview = responseText.slice(0, CAPTURE_RESPONSE_PREVIEW_CHARS);
          replayEntry.responseTruncated = truncated;
          replayEntry.toolCalls = extractToolCallsFromText(responseText);
          return json({
            ok: replayResponse.ok,
            status: replayResponse.status,
            contentType,
            durationMs: replayEntry.durationMs,
            truncated,
            replayRequestId: replayEntry.id,
            body: responseText
          }, 200, {}, request);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          replayEntry.status = 500;
          replayEntry.durationMs = Date.now() - replayStarted;
          replayEntry.responsePreview = message.slice(0, CAPTURE_RESPONSE_PREVIEW_CHARS);
          return json({
            ok: false,
            error: message,
            replayRequestId: replayEntry.id
          }, 500, {}, request);
        }
      }
      if (request.method === "GET" && url.pathname === "/api/config") {
        return json(describeConfigForApi(), 200, {}, request);
      }
      if ((request.method === "PUT" || request.method === "POST") && url.pathname === "/api/config") {
        let body;
        try {
          body = await readJsonBody(request, config.maxRequestBytes, context.signal);
        } catch (error) {
          return badRequest(error.message, error.status ?? 400, request);
        }
        try {
          const updated = await saveConfigUpdate(body);
          return json(updated, 200, {}, request);
        } catch (error) {
          const status = error instanceof ProxyError ? error.status : 500;
          return json({
            error: {
              message: error instanceof Error ? error.message : String(error),
              type: "invalid_config"
            }
          }, status, {}, request);
        }
      }
      if (request.method === "GET" && url.pathname === "/api/doctor") {
        const host = runtime.hostname ?? url.hostname;
        const port = runtime.port ?? (url.port ? Number(url.port) : void 0);
        const loopback = isLoopbackHost(host);
        const tokenConfigured = config.tokens.length > 0;
        const checks = [];
        if (configState.error) {
          checks.push({
            id: "config",
            label: "Config file",
            status: "warn",
            message: `Config file error (last good config is still active): ${configState.error}`,
            hint: configState.path
          });
        } else if (configState.exists) {
          checks.push({
            id: "config",
            label: "Config file",
            status: "ok",
            message: `Loaded from ${configState.path}`,
            hint: configState.lastReloadAt ? `Last reload: ${configState.lastReloadAt}` : void 0
          });
        } else {
          checks.push({
            id: "config",
            label: "Config file",
            status: "ok",
            message: "No config file yet (using environment/defaults)",
            hint: configState.path
          });
        }
        checks.push({
          id: "server",
          label: "Server binding",
          status: "ok",
          message: `Listening on ${host}:${port} (${loopback ? "loopback only" : "reachable from the network"})`
        });
        checks.push({
          id: "auth",
          label: "Authentication",
          status: loopback || tokenConfigured ? "ok" : "error",
          message: tokenConfigured ? `${config.tokens.length} bearer token(s) configured` : loopback ? "No bearer token configured; loopback-only binding is allowed" : "Network exposure requires a bearer token"
        });
        try {
          const models = await listModels(client);
          checks.push({
            id: "models",
            label: "Models",
            status: models.length > 0 ? "ok" : "warn",
            message: models.length > 0 ? `${models.length} model(s) available` : "OpenCode returned no models"
          });
        } catch (error) {
          checks.push({
            id: "models",
            label: "Models",
            status: "error",
            message: `Failed to load models: ${error instanceof Error ? error.message : String(error)}`
          });
        }
        const aliasIssues = validateModelAliases(config.aliases);
        const aliasCount = Object.keys(config.aliases ?? {}).length;
        checks.push({
          id: "aliases",
          label: "Model aliases",
          status: aliasIssues.length > 0 ? "warn" : "ok",
          message: aliasIssues.length > 0 ? aliasIssues.join("; ") : aliasCount > 0 ? `${aliasCount} alias(es) configured` : "No model aliases configured"
        });
        if (passthroughInfo.exists && passthroughInfo.error) {
          checks.push({
            id: "passthrough",
            label: "Direct upstream passthrough",
            status: "warn",
            message: `Passthrough disabled: ${passthroughInfo.error}`,
            hint: passthroughInfo.path
          });
        } else if (passthroughInfo.config) {
          const pt = describePassthrough(passthroughInfo);
          checks.push({
            id: "passthrough",
            label: "Direct upstream passthrough",
            status: "ok",
            message: `Enabled${pt.prefix ? ` for prefix "${pt.prefix}"` : ""} -> ${pt.baseUrl ?? "(configured upstream)"}`,
            hint: pt.path
          });
        } else {
          checks.push({
            id: "passthrough",
            label: "Direct upstream passthrough",
            status: "ok",
            message: "Not configured (optional)",
            hint: passthroughInfo.path
          });
        }
        checks.push({
          id: "remote-media",
          label: "Remote media fetching",
          status: config.remoteMedia.enabled ? "warn" : "ok",
          message: config.remoteMedia.enabled ? `Enabled (schemes: ${config.remoteMedia.allowedSchemes.join(", ") || "none"})` : "Disabled"
        });
        checks.push({
          id: "metrics",
          label: "Prometheus metrics",
          status: "ok",
          message: config.metricsEnabled ? "Enabled at GET /metrics" : "Disabled (OPENCODE_LLM_PROXY_METRICS_ENABLED=false)"
        });
        checks.push({
          id: "sessions",
          label: "Temporary sessions",
          status: config.keepSessions ? "warn" : "ok",
          message: config.keepSessions ? "Sessions are kept after each request (OPENCODE_LLM_PROXY_KEEP_SESSIONS=true)" : "Deleted after each request"
        });
        return json({
          generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
          version: PROXY_VERSION,
          ok: checks.every((check) => check.status !== "error"),
          checks
        }, 200, {}, request);
      }
      if (request.method === "GET" && url.pathname === "/api/clients") {
        let models = [];
        try {
          models = await listModels(client);
        } catch {
        }
        return json(createClientSnippets(url.origin, config.tokens.length > 0, models), 200, {}, request);
      }
      if (url.pathname.startsWith("/api/")) {
        return json({
          error: {
            message: "Not found",
            type: "invalid_request_error"
          }
        }, 404, {}, request);
      }
      if (request.method === "GET" && url.pathname === "/health") {
        return json({ healthy: true, service: "opencode-openai-proxy" }, 200, {}, request);
      }
      if (request.method === "GET" && url.pathname === "/metrics" && config.metricsEnabled) {
        return new Response(getMetrics().metrics(), {
          status: 200,
          headers: {
            ...commonHeaders(request, config),
            "content-type": "text/plain; version=0.0.4; charset=utf-8"
          }
        });
      }
      if (request.method === "GET" && url.pathname === "/v1/models") {
        try {
          const models = await listModels(client);
          return json(createModelResponse(models), 200, {}, request);
        } catch (error) {
          await safeLog(client, "error", "Failed to list proxy models", {
            error: error instanceof Error ? error.message : String(error)
          });
          return internalError("Failed to load models from OpenCode.", 500, request);
        }
      }
      if (request.method === "POST" && url.pathname === "/v1/chat/completions") {
        let body;
        try {
          body = await readJsonBody(request, config.maxRequestBytes, context.signal);
        } catch (error) {
          return badRequest(error.message, error.status ?? 400, request);
        }
        captureRequestPayload(capture, url.pathname, body);
        if (!body.model) {
          return badRequest("The 'model' field is required.", 400, request);
        }
        if (!Array.isArray(body.messages) || body.messages.length === 0) {
          return badRequest("The 'messages' field must contain at least one message.", 400, request);
        }
        const callerTools = applyOpenAIToolChoice(parseOpenAITools(body), body.tool_choice);
        let format;
        let controls;
        try {
          validateUnsupportedControls(body);
          format = structuredFormat(body);
          if (format && callerTools.length > 0) throw new ProxyError("Structured output cannot be combined with tools.", 400, "invalid_request");
          controls = generationControls(body);
        } catch (error) {
          return badRequest(error.message, error.status ?? 400, request);
        }
        let candidates;
        try {
          const providerOverride = request.headers.get("x-opencode-provider");
          candidates = await resolveModelCandidates(client, body.model, providerOverride, config.aliases);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await safeLog(client, "error", "Proxy completion failed", {
            error: message,
            requestedModel: body.model
          });
          return badRequest(error instanceof ProxyError ? message : "The requested model is unavailable.", error.status ?? 400, request);
        }
        let prepared;
        try {
          prepared = await prepareCanonicalRequest(adaptOpenAIChat(body), config, context.signal, candidates);
        } catch (error) {
          return badRequest(error.message, error.status ?? 400, request, error.code);
        }
        const { messages, system, media } = prepared;
        if (!messages[0].content.trim() && media.length === 0) {
          return badRequest("No text content was found in the supplied messages.", 400, request);
        }
        const requestOptions = { ...options, media, format, controls, variant: request.headers.get("x-opencode-variant") ?? void 0 };
        let model = candidates[0];
        if (body.stream) {
          const completionID = `chatcmpl_${crypto.randomUUID().replace(/-/g, "")}`;
          const now = Math.floor(Date.now() / 1e3);
          const queue = createSseQueue();
          let emitted = false;
          async function* generateSse() {
            const runPromise = executeStreamingWithFallback(candidates, (candidate) => executePromptStreaming(
              client,
              candidate,
              messages,
              system,
              (delta) => {
                emitted = true;
                const chunk = JSON.stringify({
                  id: completionID,
                  object: "chat.completion.chunk",
                  created: now,
                  model: model.id,
                  choices: [{ index: 0, delta: { role: "assistant", content: delta }, finish_reason: null }]
                });
                queue.enqueue(`data: ${chunk}

`);
              },
              callerTools,
              requestOptions
            ), () => emitted).then(({ result: streamResult, model: selectedModel }) => {
              model = selectedModel;
              if (!emitted && streamResult.content && !(streamResult.toolCalls?.length > 0)) {
                emitted = true;
                const chunk = JSON.stringify({ id: completionID, object: "chat.completion.chunk", created: now, model: model.id, choices: [{ index: 0, delta: { role: "assistant", content: streamResult.content }, finish_reason: null }] });
                queue.enqueue(`data: ${chunk}

`);
              }
              const toolCalls = streamResult.toolCalls ?? [];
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
                            arguments: JSON.stringify(call.arguments ?? {})
                          }
                        }))
                      },
                      finish_reason: null
                    }
                  ]
                });
                queue.enqueue(`data: ${toolCallChunk}

`);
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
                    finish_reason: toolCalls.length > 0 ? "tool_calls" : mapFinishReason(streamResult.finish)
                  }
                ],
                usage: {
                  prompt_tokens: streamResult.tokens.input,
                  completion_tokens: streamResult.tokens.output,
                  total_tokens: streamResult.tokens.input + streamResult.tokens.output
                }
              });
              queue.enqueue(`data: ${finalChunk}

data: [DONE]

`);
            }).catch(async (err) => {
              const streamError = err instanceof Error ? err.message : String(err);
              await safeLog(client, "error", "Proxy streaming completion failed", {
                error: streamError,
                requestedModel: body.model
              });
              const errChunk = JSON.stringify({
                error: { message: upstreamErrorMessage(err), type: "server_error" }
              });
              queue.enqueue(`data: ${errChunk}

data: [DONE]

`);
            }).finally(() => {
              queue.finish();
            });
            yield* queue.generateChunks();
            await runPromise;
          }
          deferredCleanup = true;
          return sseResponse(commonHeaders(request, config), generateSse(), {
            onCancel: (reason) => context.abort(reason),
            onDone: streamCleanup
          });
        }
        try {
          const executed = await executeWithFallback(candidates, (candidate) => executePrompt(client, body, candidate, messages, system, callerTools, requestOptions));
          model = executed.model;
          return json(createChatCompletionResponse(executed.result, model), 200, {}, request);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await safeLog(client, "error", "Proxy completion failed", {
            error: message,
            requestedModel: body.model
          });
          return badRequest(upstreamErrorMessage(error), error.status ?? 502, request);
        }
      }
      if (request.method === "POST" && url.pathname === "/v1/responses") {
        let body;
        try {
          body = await readJsonBody(request, config.maxRequestBytes, context.signal);
        } catch (error) {
          return badRequest(error.message, error.status ?? 400, request);
        }
        captureRequestPayload(capture, url.pathname, body);
        if (!body.model) {
          return badRequest("The 'model' field is required.", 400, request);
        }
        const callerTools = applyOpenAIToolChoice(parseOpenAITools(body), body.tool_choice);
        let format;
        let controls;
        try {
          validateUnsupportedControls(body);
          format = structuredFormat(body);
          if (format && callerTools.length > 0) throw new ProxyError("Structured output cannot be combined with tools.", 400, "invalid_request");
          controls = generationControls(body);
        } catch (error) {
          return badRequest(error.message, error.status ?? 400, request);
        }
        let candidates;
        try {
          const providerOverride = request.headers.get("x-opencode-provider");
          candidates = await resolveModelCandidates(client, body.model, providerOverride, config.aliases);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await safeLog(client, "error", "Proxy responses call failed", {
            error: message,
            requestedModel: body.model
          });
          return badRequest(error instanceof ProxyError ? message : "The requested model is unavailable.", error.status ?? 400, request);
        }
        let prepared;
        try {
          prepared = await prepareCanonicalRequest(adaptOpenAIResponses(body), config, context.signal, candidates);
        } catch (error) {
          return badRequest(error.message, error.status ?? 400, request, error.code);
        }
        const { messages, system, media } = prepared;
        if (!messages[0].content.trim() && media.length === 0) {
          return badRequest("The 'input' field must contain at least one text message.", 400, request);
        }
        const requestOptions = { ...options, media, format, controls, variant: request.headers.get("x-opencode-variant") ?? body.reasoning?.effort ?? void 0 };
        let model = candidates[0];
        if (body.stream) {
          let sseEvent = function(eventType, data) {
            return `event: ${eventType}
data: ${JSON.stringify(data)}

`;
          };
          const responseID = `resp_${crypto.randomUUID().replace(/-/g, "")}`;
          const itemID = `msg_${crypto.randomUUID().replace(/-/g, "")}`;
          const now = Math.floor(Date.now() / 1e3);
          const queue = createSseQueue();
          let emitted = false;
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
                  output: []
                }
              })
            );
            let partIndex = 0;
            let accumulatedText = "";
            const runPromise = executeStreamingWithFallback(candidates, (candidate) => executePromptStreaming(
              client,
              candidate,
              messages,
              system,
              (delta) => {
                emitted = true;
                if (partIndex === 0) {
                  queue.enqueue(
                    sseEvent("response.output_item.added", {
                      type: "response.output_item.added",
                      output_index: 0,
                      item: { id: itemID, type: "message", status: "in_progress", role: "assistant", content: [] }
                    })
                  );
                  queue.enqueue(
                    sseEvent("response.content_part.added", {
                      type: "response.content_part.added",
                      item_id: itemID,
                      output_index: 0,
                      content_index: 0,
                      part: { type: "output_text", text: "", annotations: [] }
                    })
                  );
                  partIndex++;
                }
                accumulatedText += delta;
                queue.enqueue(
                  sseEvent("response.output_text.delta", {
                    type: "response.output_text.delta",
                    item_id: itemID,
                    output_index: 0,
                    content_index: 0,
                    delta
                  })
                );
              },
              callerTools,
              requestOptions
            ), () => emitted).then(({ result: streamResult, model: selectedModel }) => {
              model = selectedModel;
              if (!emitted && streamResult.content && !(streamResult.toolCalls?.length > 0)) {
                accumulatedText = streamResult.content;
                emitted = true;
                queue.enqueue(sseEvent("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: itemID, type: "message", status: "in_progress", role: "assistant", content: [] } }));
                queue.enqueue(sseEvent("response.content_part.added", { type: "response.content_part.added", item_id: itemID, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }));
                queue.enqueue(sseEvent("response.output_text.delta", { type: "response.output_text.delta", item_id: itemID, output_index: 0, content_index: 0, delta: accumulatedText }));
                partIndex = 1;
              }
              const toolCalls = streamResult.toolCalls ?? [];
              if (toolCalls.length > 0) {
                const outputItems = toolCalls.map((call, index) => {
                  const args = JSON.stringify(call.arguments ?? {});
                  const callItemID = `fc_${crypto.randomUUID().replace(/-/g, "")}`;
                  const outputIndex = index;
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
                        arguments: ""
                      }
                    })
                  );
                  queue.enqueue(
                    sseEvent("response.function_call_arguments.delta", {
                      type: "response.function_call_arguments.delta",
                      item_id: callItemID,
                      output_index: outputIndex,
                      delta: args
                    })
                  );
                  queue.enqueue(
                    sseEvent("response.function_call_arguments.done", {
                      type: "response.function_call_arguments.done",
                      item_id: callItemID,
                      output_index: outputIndex,
                      arguments: args
                    })
                  );
                  const completedItem = {
                    id: callItemID,
                    type: "function_call",
                    status: "completed",
                    call_id: call.id,
                    name: call.name,
                    arguments: args
                  };
                  queue.enqueue(
                    sseEvent("response.output_item.done", {
                      type: "response.output_item.done",
                      output_index: outputIndex,
                      item: completedItem
                    })
                  );
                  return completedItem;
                });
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
                        total_tokens: streamResult.tokens.input + streamResult.tokens.output
                      }
                    }
                  })
                );
                return;
              }
              queue.enqueue(
                sseEvent("response.output_text.done", {
                  type: "response.output_text.done",
                  item_id: itemID,
                  output_index: 0,
                  content_index: 0,
                  text: accumulatedText
                })
              );
              if (partIndex > 0) {
                queue.enqueue(
                  sseEvent("response.content_part.done", {
                    type: "response.content_part.done",
                    item_id: itemID,
                    output_index: 0,
                    content_index: 0,
                    part: { type: "output_text", text: accumulatedText, annotations: [] }
                  })
                );
              }
              const completedMessage = {
                id: itemID,
                type: "message",
                status: "completed",
                role: "assistant",
                content: [{ type: "output_text", text: accumulatedText, annotations: [] }]
              };
              queue.enqueue(
                sseEvent("response.output_item.done", {
                  type: "response.output_item.done",
                  output_index: 0,
                  item: completedMessage
                })
              );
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
                      total_tokens: streamResult.tokens.input + streamResult.tokens.output
                    }
                  }
                })
              );
            }).catch(async (err) => {
              const errMsg = err instanceof Error ? err.message : String(err);
              await safeLog(client, "error", "Proxy streaming responses call failed", {
                error: errMsg,
                requestedModel: body.model
              });
              queue.enqueue(
                sseEvent("response.failed", {
                  type: "response.failed",
                  response: {
                    id: responseID,
                    object: "response",
                    created_at: now,
                    status: "failed",
                    error: { message: upstreamErrorMessage(err), code: "server_error" }
                  }
                })
              );
            }).finally(() => {
              queue.finish();
            });
            yield* queue.generateChunks();
            await runPromise;
          }
          deferredCleanup = true;
          return sseResponse(commonHeaders(request, config), generateSse(), {
            onCancel: (reason) => context.abort(reason),
            onDone: streamCleanup
          });
        }
        try {
          const executed = await executeWithFallback(candidates, (candidate) => executePrompt(client, body, candidate, messages, system, callerTools, requestOptions));
          model = executed.model;
          return json(createResponsesApiResponse(executed.result, model), 200, {}, request);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await safeLog(client, "error", "Proxy responses call failed", {
            error: message,
            requestedModel: body.model
          });
          return badRequest(upstreamErrorMessage(error), error.status ?? 502, request);
        }
      }
      if (request.method === "POST" && url.pathname === "/v1/messages") {
        let body;
        try {
          body = await readJsonBody(request, config.maxRequestBytes, context.signal);
        } catch (error) {
          return anthropicBadRequest(error.message, error.status ?? 400, request);
        }
        captureRequestPayload(capture, url.pathname, body);
        if (!body.model) {
          return anthropicBadRequest("The 'model' field is required.", 400, request);
        }
        if (!Array.isArray(body.messages) || body.messages.length === 0) {
          return anthropicBadRequest("The 'messages' field must contain at least one message.", 400, request);
        }
        const callerTools = applyAnthropicToolChoice(parseAnthropicTools(body), body.tool_choice);
        let controls;
        try {
          validateUnsupportedControls(body);
          controls = generationControls(body);
        } catch (error) {
          return anthropicBadRequest(error.message, error.status ?? 400, request);
        }
        let candidates;
        try {
          const providerOverride = request.headers.get("x-opencode-provider");
          candidates = await resolveModelCandidates(client, body.model, providerOverride, config.aliases);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await safeLog(client, "error", "Anthropic proxy call failed (model resolve)", { error: message, requestedModel: body.model });
          return anthropicBadRequest(error instanceof ProxyError ? message : "The requested model is unavailable.", error.status ?? 400, request);
        }
        let prepared;
        try {
          prepared = await prepareCanonicalRequest(adaptAnthropic(body), config, context.signal, candidates);
        } catch (error) {
          return anthropicBadRequest(error.message, error.status ?? 400, request);
        }
        const { messages, system, media } = prepared;
        if (!messages[0].content.trim() && media.length === 0) {
          return anthropicBadRequest("No text content was found in the supplied messages.", 400, request);
        }
        const requestOptions = { ...options, media, controls, variant: request.headers.get("x-opencode-variant") ?? void 0 };
        let model = candidates[0];
        if (body.stream) {
          let sseEvent = function(eventType, data) {
            return `event: ${eventType}
data: ${JSON.stringify(data)}

`;
          };
          const msgID = `msg_${crypto.randomUUID().replace(/-/g, "")}`;
          const queue = createSseQueue();
          let emitted = false;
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
                usage: { input_tokens: 0, output_tokens: 0 }
              }
            }));
            let textBlockStarted = false;
            const runPromise = executeStreamingWithFallback(candidates, (candidate) => executePromptStreaming(
              client,
              candidate,
              messages,
              system,
              (delta) => {
                emitted = true;
                if (!textBlockStarted) {
                  queue.enqueue(sseEvent("content_block_start", {
                    type: "content_block_start",
                    index: 0,
                    content_block: { type: "text", text: "" }
                  }));
                  textBlockStarted = true;
                }
                queue.enqueue(sseEvent("content_block_delta", {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "text_delta", text: delta }
                }));
              },
              callerTools,
              requestOptions
            ), () => emitted).then(({ result: streamResult, model: selectedModel }) => {
              model = selectedModel;
              if (!emitted && streamResult.content && !(streamResult.toolCalls?.length > 0)) {
                emitted = true;
                textBlockStarted = true;
                queue.enqueue(sseEvent("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
                queue.enqueue(sseEvent("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: streamResult.content } }));
              }
              const toolCalls = streamResult.toolCalls ?? [];
              if (toolCalls.length > 0) {
                if (textBlockStarted) {
                  queue.enqueue(sseEvent("content_block_stop", { type: "content_block_stop", index: 0 }));
                }
                const baseIndex = textBlockStarted ? 1 : 0;
                toolCalls.forEach((call, i) => {
                  const blockIndex = baseIndex + i;
                  const argsJson = JSON.stringify(call.arguments ?? {});
                  queue.enqueue(sseEvent("content_block_start", {
                    type: "content_block_start",
                    index: blockIndex,
                    content_block: { type: "tool_use", id: call.id, name: call.name, input: {} }
                  }));
                  queue.enqueue(sseEvent("content_block_delta", {
                    type: "content_block_delta",
                    index: blockIndex,
                    delta: { type: "input_json_delta", partial_json: argsJson }
                  }));
                  queue.enqueue(sseEvent("content_block_stop", { type: "content_block_stop", index: blockIndex }));
                });
                queue.enqueue(sseEvent("message_delta", {
                  type: "message_delta",
                  delta: { stop_reason: "tool_use", stop_sequence: null },
                  usage: { output_tokens: streamResult.tokens.output }
                }));
                queue.enqueue(sseEvent("message_stop", { type: "message_stop" }));
                return;
              }
              if (!textBlockStarted) {
                queue.enqueue(sseEvent("content_block_start", {
                  type: "content_block_start",
                  index: 0,
                  content_block: { type: "text", text: "" }
                }));
              }
              queue.enqueue(sseEvent("content_block_stop", { type: "content_block_stop", index: 0 }));
              queue.enqueue(sseEvent("message_delta", {
                type: "message_delta",
                delta: {
                  stop_reason: mapFinishReasonToAnthropic(streamResult.finish),
                  stop_sequence: null
                },
                usage: { output_tokens: streamResult.tokens.output }
              }));
              queue.enqueue(sseEvent("message_stop", { type: "message_stop" }));
            }).catch(async (err) => {
              const errMsg = err instanceof Error ? err.message : String(err);
              await safeLog(client, "error", "Anthropic proxy streaming call failed", { error: errMsg, requestedModel: body.model });
              queue.enqueue(sseEvent("error", { type: "error", error: { type: "api_error", message: upstreamErrorMessage(err) } }));
            }).finally(() => {
              queue.finish();
            });
            yield* queue.generateChunks();
            await runPromise;
          }
          deferredCleanup = true;
          return sseResponse(commonHeaders(request, config), generateSse(), {
            onCancel: (reason) => context.abort(reason),
            onDone: streamCleanup
          });
        }
        try {
          const executed = await executeWithFallback(candidates, (candidate) => executePrompt(client, body, candidate, messages, system, callerTools, requestOptions));
          model = executed.model;
          return json(createAnthropicResponse(executed.result, model), 200, {}, request);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await safeLog(client, "error", "Anthropic proxy call failed", { error: message, requestedModel: body.model });
          return anthropicInternalError(upstreamErrorMessage(error), error.status ?? 502, request);
        }
      }
      const isGeminiNonStream = request.method === "POST" && url.pathname.endsWith(":generateContent");
      const isGeminiStream = request.method === "POST" && url.pathname.endsWith(":streamGenerateContent");
      if (isGeminiNonStream || isGeminiStream) {
        const geminiModelName = geminiModelFromPath(url.pathname);
        if (!geminiModelName) {
          return badRequest("Could not extract model name from URL.", 400, request);
        }
        let body;
        try {
          body = await readJsonBody(request, config.maxRequestBytes, context.signal);
        } catch (error) {
          return badRequest(error.message, error.status ?? 400, request);
        }
        captureRequestPayload(capture, url.pathname, body);
        if (capture?.entry) capture.entry.model = geminiModelName;
        if (!Array.isArray(body.contents) || body.contents.length === 0) {
          return badRequest("The 'contents' field must contain at least one item.", 400, request);
        }
        const callerTools = applyGeminiToolChoice(parseGeminiTools(body), body.toolConfig);
        let format;
        let controls;
        try {
          format = structuredFormat(body);
          controls = generationControls(body);
        } catch (error) {
          return badRequest(error.message, error.status ?? 400, request);
        }
        let candidates;
        try {
          const providerOverride = request.headers.get("x-opencode-provider");
          candidates = await resolveModelCandidates(client, geminiModelName, providerOverride, config.aliases);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await safeLog(client, "error", "Gemini proxy call failed (model resolve)", { error: message, requestedModel: geminiModelName });
          return badRequest(error instanceof ProxyError ? message : "The requested model is unavailable.", error.status ?? 400, request);
        }
        let prepared;
        try {
          prepared = await prepareCanonicalRequest(adaptGemini(body), config, context.signal, candidates);
        } catch (error) {
          return badRequest(error.message, error.status ?? 400, request, error.code);
        }
        const { messages, system, media } = prepared;
        if (!messages[0].content.trim() && media.length === 0) {
          return badRequest("No text content was found in the supplied contents.", 400, request);
        }
        const requestOptions = { ...options, media, format, controls, variant: request.headers.get("x-opencode-variant") ?? void 0 };
        if (isGeminiStream) {
          const queue = createSseQueue();
          let emitted = false;
          async function* generateNdJson() {
            const runPromise = executeStreamingWithFallback(candidates, (candidate) => executePromptStreaming(
              client,
              candidate,
              messages,
              system,
              (delta) => {
                emitted = true;
                const chunk = JSON.stringify(createGeminiResponse(delta, null, null));
                queue.enqueue(chunk + "\n");
              },
              callerTools,
              requestOptions
            ), () => emitted).then(({ result: streamResult }) => {
              if (!emitted && streamResult.content && !(streamResult.toolCalls?.length > 0)) {
                emitted = true;
                queue.enqueue(JSON.stringify(createGeminiResponse(streamResult.content, null, null)) + "\n");
              }
              const toolCalls = streamResult.toolCalls ?? [];
              if (toolCalls.length > 0) {
                queue.enqueue(JSON.stringify(createGeminiResponse("", null, null, toolCalls)) + "\n");
              }
              const finalChunk = JSON.stringify(createGeminiResponse("", streamResult.finish, streamResult.tokens));
              queue.enqueue(finalChunk + "\n");
            }).catch(async (err) => {
              const errMsg = err instanceof Error ? err.message : String(err);
              await safeLog(client, "error", "Gemini proxy streaming call failed", { error: errMsg, requestedModel: geminiModelName });
              const errChunk = JSON.stringify({ error: { code: 502, message: upstreamErrorMessage(err), status: "UNAVAILABLE" } });
              queue.enqueue(errChunk + "\n");
            }).finally(() => {
              queue.finish();
            });
            yield* queue.generateChunks();
            await runPromise;
          }
          deferredCleanup = true;
          return streamResponse({
            ...commonHeaders(request, config),
            "content-type": "application/x-ndjson; charset=utf-8"
          }, generateNdJson(), {
            onCancel: (reason) => context.abort(reason),
            onDone: streamCleanup
          });
        }
        try {
          const executed = await executeWithFallback(candidates, (candidate) => executePrompt(client, body, candidate, messages, system, callerTools, requestOptions));
          const result = executed.result;
          const finish = result.completion.data.info?.finish;
          const tokens = result.completion.data.info?.tokens;
          return json(createGeminiResponse(result.content, finish, tokens, result.toolCalls), 200, {}, request);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await safeLog(client, "error", "Gemini proxy call failed", { error: message, requestedModel: geminiModelName });
          return badRequest(upstreamErrorMessage(error), error.status ?? 502, request);
        }
      }
      return text("Not found", 404, request, config);
    } finally {
      if (!deferredCleanup) {
        releaseSlot();
        context.finish();
        safeLog(client, "info", "Proxy request completed", {
          method: request.method,
          path: url.pathname,
          durationMs: Date.now() - started
        });
      }
    }
  };
  return async (request) => {
    refreshConfig();
    const started = Date.now();
    const url = new URL(request.url);
    const loggable = request.method !== "OPTIONS" && !url.pathname.startsWith("/api/") && url.pathname !== "/ui" && url.pathname !== "/ui/" && url.pathname !== "/favicon.ico";
    const logEntry = loggable ? requestLog.start({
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
      responseTruncated: false
    }) : null;
    const response = await handleRequest(request, logEntry ? { entry: logEntry } : {});
    const details = {
      method: request.method,
      pathname: url.pathname,
      status: response.status
    };
    if (logEntry) {
      logEntry.status = response.status;
      logEntry.passthrough = response.headers.get("x-opencode-passthrough") === "true";
      logEntry.requestId = response.headers.get("x-request-id") ?? null;
    }
    const contentType = response.headers.get("content-type") ?? "";
    const streaming = contentType.includes("text/event-stream") || contentType.includes("application/x-ndjson");
    if (streaming && response.body) {
      if (logEntry) logEntry.streaming = true;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let capturedText = "";
      let capturedBytes = 0;
      let totalBytes = 0;
      let captureTruncated = false;
      const finish = once(() => {
        const durationMs2 = Date.now() - started;
        getMetrics().recordHttpCompletion({ ...details, durationMs: durationMs2 });
        if (logEntry) {
          logEntry.durationMs = durationMs2;
          logEntry.responseBytes = totalBytes;
          logEntry.responseTruncated = captureTruncated;
          const text2 = capturedText + decoder.decode();
          if (text2) {
            logEntry.responsePreview = text2.slice(0, CAPTURE_RESPONSE_PREVIEW_CHARS);
            logEntry.toolCalls = extractToolCallsFromText(text2);
          }
        }
      });
      const body = new ReadableStream({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              controller.close();
              finish();
            } else {
              if (logEntry && value) {
                totalBytes += value.byteLength;
                if (!captureTruncated && capturedBytes < CAPTURE_STREAM_LIMIT_BYTES) {
                  const remaining = CAPTURE_STREAM_LIMIT_BYTES - capturedBytes;
                  const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
                  capturedText += decoder.decode(slice, { stream: true });
                  capturedBytes += slice.byteLength;
                  if (value.byteLength > remaining) captureTruncated = true;
                } else if (value.byteLength > 0) {
                  captureTruncated = true;
                }
              }
              controller.enqueue(value);
            }
          } catch (error) {
            controller.error(error);
            finish();
          }
        },
        async cancel(reason) {
          try {
            await reader.cancel(reason);
          } finally {
            finish();
          }
        }
      });
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    }
    const durationMs = Date.now() - started;
    getMetrics().recordHttpCompletion({ ...details, durationMs });
    if (logEntry) {
      logEntry.durationMs = durationMs;
      if (contentType.includes("application/json") && typeof response.clone === "function") {
        try {
          const clone = response.clone();
          clone.text().then((text2) => {
            logEntry.responseBytes = Buffer2.byteLength(text2, "utf8");
            logEntry.responsePreview = text2.slice(0, CAPTURE_RESPONSE_PREVIEW_CHARS);
            logEntry.toolCalls = extractToolCallsFromText(text2);
          }).catch(() => {
          });
        } catch {
        }
      }
    }
    return response;
  };
}
async function startProxyServer(client) {
  const state = getState();
  if (state.started) {
    return null;
  }
  let hostname;
  let port;
  let config;
  try {
    const fileInfo = inspectUnifiedConfigFile();
    if (fileInfo.error) {
      throw new ProxyError(`Invalid config file ${fileInfo.path}: ${fileInfo.error}`, 500, "invalid_config");
    }
    config = loadConfig();
    hostname = config.server.host;
    port = config.server.port;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ProxyError("Proxy port must be between 1 and 65535.", 500, "invalid_config");
    const loopback = isLoopbackHost(hostname);
    if (!loopback && config.tokens.length === 0) {
      throw new ProxyError("A bearer token is required when binding beyond loopback.", 500, "invalid_config");
    }
  } catch (error) {
    await safeLog(client, "warn", "OpenAI proxy configuration is invalid", {
      error: error instanceof Error ? error.message : String(error)
    });
    return null;
  }
  let server;
  try {
    server = Bun.serve({
      hostname,
      port,
      idleTimeout: resolveIdleTimeoutSeconds(config),
      fetch: createProxyFetchHandler(client, { hostname, port, startedAt: Date.now() })
    });
  } catch (error) {
    await safeLog(client, "warn", "OpenAI proxy server failed to start", {
      hostname,
      port,
      error: error instanceof Error ? error.message : String(error)
    });
    return null;
  }
  state.started = true;
  state.server = server;
  state.sweepTimer = scheduleSessionSweeps(client);
  await safeLog(client, "info", "OpenAI proxy server started", {
    hostname,
    port,
    protected: config.tokens.length > 0
  });
  return server;
}
var OpenAIProxyPlugin = async ({ client }) => {
  const server = await startProxyServer(client);
  if (!server) {
    return {};
  }
  return {
    "chat.params": async (input, output) => {
      const controls = getState().generationControls?.get(input.sessionID);
      if (!controls) return;
      if (controls.temperature !== void 0) output.temperature = controls.temperature;
      if (controls.topP !== void 0) output.topP = controls.topP;
      if (controls.topK !== void 0) output.topK = controls.topK;
      if (controls.maxTokens !== void 0) {
        output.maxOutputTokens = capMaxTokens(controls.maxTokens, output.maxOutputTokens, input.model?.limit?.output);
      }
    }
  };
};
async function setupV2(ctx) {
  const state = getState();
  const backend = createV2Backend(ctx);
  await backend.install();
  state.v2Backends ??= [];
  state.v2Backends.push(backend);
  if (!state.v2Client) {
    const current = () => state.v2Backends[0];
    state.v2Client = {
      v2: true,
      listModels: (...args) => current().listModels(...args),
      runTurn: (...args) => current().runTurn(...args),
      log: (...args) => current().log(...args)
    };
  }
  const server = await startProxyServer(state.v2Client);
  if (server) state.v2Server = server;
  return async () => {
    state.v2Backends = state.v2Backends.filter((entry) => entry !== backend);
    if (state.v2Backends.length > 0 || !state.v2Server) return;
    const owned = state.v2Server;
    state.v2Server = void 0;
    state.v2Client = void 0;
    state.started = false;
    state.server = void 0;
    await owned.stop(true);
  };
}
var index_default = { id: "opencode-llm-proxy", setup: setupV2, server: OpenAIProxyPlugin };
export {
  BUN_MAX_IDLE_TIMEOUT_SECONDS,
  OpenAIProxyPlugin,
  applyAnthropicToolChoice,
  applyGeminiToolChoice,
  applyOpenAIToolChoice,
  buildPrompt,
  buildSystemPrompt,
  buildToolsMap,
  createProxyFetchHandler,
  createSseQueue,
  index_default as default,
  extractAssistantText,
  extractGeminiSystemInstruction,
  extractToolCallsFromText,
  geminiSchemaToJsonSchema,
  mapFinishReason,
  mapFinishReasonToAnthropic,
  mapFinishReasonToGemini,
  normalizeAnthropicMessages,
  normalizeAnthropicSystem,
  normalizeGeminiContents,
  normalizeMessages,
  normalizeResponseInput,
  parseAnthropicTools,
  parseGeminiTools,
  parseOpenAITools,
  registerToolBridge,
  releaseToolBridge,
  resolveIdleTimeoutSeconds,
  resolveModel,
  sanitizeToolName,
  scrubUpstreamMessage,
  setupV2,
  sweepStaleProxySessions,
  toTextContent
};
