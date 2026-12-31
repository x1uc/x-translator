import {
  DEFAULT_SETTINGS,
  WORD_DETAIL_GEMINI_SCHEMA,
  buildAnthropicUrl,
  buildGeminiGenerateUrl,
  buildGeminiStreamUrl,
  buildOpenAiUrl,
  extractGeminiTextAndMeta,
  extractJsonObject,
  extractSseDelta,
  normalizeWordDetail,
  sanitizeGeminiSchema,
  translationSystemPrompt,
  translationUserPrompt,
  validateEndpoint,
  wordDetailSystemPrompt,
  wordDetailUserPrompt,
} from "./lib.js";
import {
  mcpCallTool,
  mcpConnectAndListTools,
  validateMcpServerConfig,
} from "./mcp.js";

const CACHE_STORAGE_KEY = "xTranslatorCacheV1";
const WORD_CACHE_STORAGE_KEY = "xTranslatorWordCacheV1";
const SETTINGS_STORAGE_KEY = "xTranslatorSettingsV1";
const MAX_CACHE_ENTRIES = 500;
const REQUEST_TIMEOUT_MS = 25000;
const MAX_MCP_TOOLS = 32;
const MAX_MCP_AGENT_TURNS = 4;

let memoryCache = null;
let wordMemoryCache = null;
const audioMemoryCache = new Map(); // lowerWord -> base64 mp3
const mcpSessionCache = new Map(); // serverId -> sessionId
const geminiCapsCache = new Map(); // endpoint::model -> { noThinkingConfig, noResponseSchema, noResponseMimeType }

function getGeminiCaps(endpoint, model) {
  const key = `${endpoint}::${model}`;
  let caps = geminiCapsCache.get(key);
  if (!caps) {
    caps = { noThinkingConfig: false, noResponseSchema: false, noResponseMimeType: false };
    geminiCapsCache.set(key, caps);
  }
  return caps;
}

async function getSettings() {
  const stored = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
  return { ...DEFAULT_SETTINGS, ...(stored[SETTINGS_STORAGE_KEY] || {}) };
}

async function injectIntoOpenXTabs() {
  try {
    const tabs = await chrome.tabs.query({
      url: ["https://x.com/*", "https://twitter.com/*"],
    });
    for (const tab of tabs) {
      if (!tab.id) continue;
      try {
        await chrome.scripting.insertCSS({
          target: { tabId: tab.id },
          files: ["theme.css", "styles.css"],
        });
      } catch {
        // ignore tabs where CSS cannot be injected
      }
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ["content.js"],
        });
      } catch {
        // ignore tabs where script cannot be injected
      }
    }
  } catch {
    // ignore
  }
}

chrome.runtime.onInstalled.addListener(() => {
  injectIntoOpenXTabs();
});

chrome.runtime.onStartup.addListener(() => {
  injectIntoOpenXTabs();
});

async function saveSettings(next) {
  const current = await getSettings();
  const merged = { ...current, ...(next || {}) };
  merged.endpoint = validateEndpoint(merged.endpoint);
  merged.model = String(merged.model || "").trim();
  if (!merged.model) throw new Error("模型名称不能为空");
  merged.apiKey = String(merged.apiKey || "").trim();
  merged.mcpEnabled = merged.mcpEnabled !== false;
  if (next && Array.isArray(next.mcpServers)) {
    merged.mcpServers = next.mcpServers.slice(0, 20).map(validateMcpServerConfig);
  } else {
    merged.mcpServers = Array.isArray(current.mcpServers) ? current.mcpServers : [];
  }
  await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: merged });
  injectIntoOpenXTabs();
  return merged;
}

async function saveMcpServers(mcpEnabled, mcpServers) {
  const current = await getSettings();
  const validated = Array.isArray(mcpServers)
    ? mcpServers.slice(0, 20).map(validateMcpServerConfig)
    : [];
  const merged = {
    ...current,
    mcpEnabled: mcpEnabled !== false,
    mcpServers: validated,
  };
  await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: merged });
  // Prune sessions for removed or disabled servers
  const validIds = new Set(validated.filter((s) => s.enabled).map((s) => s.id));
  for (const id of mcpSessionCache.keys()) {
    if (!validIds.has(id)) mcpSessionCache.delete(id);
  }
  return merged;
}

function getActiveMcpTools(settings) {
  if (settings.mcpEnabled === false) return [];
  const servers = Array.isArray(settings.mcpServers) ? settings.mcpServers : [];
  const out = [];
  for (let sIdx = 0; sIdx < servers.length; sIdx++) {
    const srv = servers[sIdx];
    if (!srv || srv.enabled === false || !Array.isArray(srv.tools)) continue;
    for (const tool of srv.tools) {
      if (!tool || !tool.name) continue;
      const safeName = String(tool.name).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40);
      out.push({
        server: srv,
        tool,
        qualifiedName: `mcp_${sIdx}_${safeName}`.slice(0, 64),
      });
      if (out.length >= MAX_MCP_TOOLS) return out;
    }
  }
  return out;
}

async function callMcpToolWithRetry(server, toolName, args) {
  const existingSessionId = mcpSessionCache.get(server.id) || "";
  try {
    const res = await mcpCallTool(server, toolName, args, existingSessionId);
    if (res.sessionId) mcpSessionCache.set(server.id, res.sessionId);
    return res;
  } catch (err) {
    // Stale Mcp-Session-Id: drop it and retry once with a fresh initialize
    if (existingSessionId && (err?.httpStatus === 400 || err?.httpStatus === 404)) {
      mcpSessionCache.delete(server.id);
      const retry = await mcpCallTool(server, toolName, args, "");
      if (retry.sessionId) mcpSessionCache.set(server.id, retry.sessionId);
      return retry;
    }
    throw err;
  }
}

function formatMcpContextText(ctx) {
  const parts = [];
  if (ctx?.tweetId) parts.push(`Tweet ID: ${String(ctx.tweetId).slice(0, 40)}`);
  if (ctx?.tweetUrl) parts.push(`Tweet URL: ${String(ctx.tweetUrl).slice(0, 200)}`);
  if (ctx?.tweetText) parts.push(`Tweet:\n${String(ctx.tweetText).slice(0, 2000)}`);
  if (ctx?.translation) parts.push(`Translation:\n${String(ctx.translation).slice(0, 2000)}`);
  if (ctx?.wordDetail && typeof ctx.wordDetail === "object") {
    const wd = ctx.wordDetail;
    const lines = [`Word: ${wd.word || ""}${wd.phonetic_us ? ` ${wd.phonetic_us}` : ""}`];
    if (wd.context_meaning) lines.push(`Context meaning: ${wd.context_meaning}`);
    if (Array.isArray(wd.definitions)) {
      for (const d of wd.definitions.slice(0, 4)) {
        if (d?.meaning) lines.push(`- ${d.pos ? `${d.pos} ` : ""}${d.meaning}`);
      }
    }
    if (wd.forms) lines.push(`Forms: ${wd.forms}`);
    parts.push(`Word Detail:\n${lines.join("\n")}`);
  }
  return parts.join("\n\n").trim();
}

async function runJsonObjectRequest(settings, systemPrompt, userPrompt, maxTokens, responseSchema) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    let currentMaxTokens = maxTokens;
    for (let attempt = 0; attempt < 2; attempt++) {
      const spec = buildRequestSpec(
        settings,
        systemPrompt,
        userPrompt,
        false,
        currentMaxTokens,
        true,
        { responseSchema }
      );
      const resp = await fetchWithProviderFallback(settings, spec, controller.signal);
      if (!resp.ok) throw new Error(await parseErrorMessage(resp));
      const json = await parseJsonResponse(resp);

      if (settings.provider === "gemini") {
        const meta = extractGeminiTextAndMeta(json);
        if (meta.blockReason && !meta.text) {
          throw new Error(`Gemini 拒绝响应（${meta.blockReason}）`);
        }
        try {
          return extractJsonObject(meta.text);
        } catch (parseErr) {
          if (meta.finishReason === "MAX_TOKENS" && attempt === 0) {
            currentMaxTokens = Math.max(4096, currentMaxTokens * 4);
            continue;
          }
          if (meta.finishReason === "MAX_TOKENS") {
            throw new Error("Gemini 输出被截断（MAX_TOKENS），未能返回完整 JSON");
          }
          if (meta.finishReason && meta.finishReason !== "STOP") {
            throw new Error(`Gemini 响应异常结束（${meta.finishReason}），未能解析 JSON`);
          }
          throw parseErr;
        }
      }

      const rawText = extractNonStreamText(settings.provider, json);
      return extractJsonObject(rawText);
    }
    throw new Error("无法解析模型返回的 JSON 结果");
  } finally {
    clearTimeout(timer);
  }
}

async function runLlmJsonCall(settings, systemPrompt, userPrompt, maxTokens = 1024, responseSchema = null) {
  return runJsonObjectRequest(settings, systemPrompt, userPrompt, maxTokens, responseSchema);
}

async function runMcpToolWithAutoArgs(settings, serverId, toolName, contextPayload) {
  const servers = Array.isArray(settings.mcpServers) ? settings.mcpServers : [];
  const server = servers.find((s) => s && s.id === serverId && s.enabled !== false);
  if (!server) throw new Error("未找到对应的已启用 MCP Server");
  const tool = Array.isArray(server.tools) ? server.tools.find((t) => t && t.name === toolName) : null;
  if (!tool) throw new Error(`MCP Server 未提供工具: ${toolName}`);

  const props =
    tool.inputSchema && tool.inputSchema.properties && typeof tool.inputSchema.properties === "object"
      ? Object.keys(tool.inputSchema.properties)
      : [];

  let args = {};
  if (props.length > 0) {
    const contextText = formatMcpContextText(contextPayload);
    const sysPrompt =
      "You generate JSON arguments to invoke an MCP tool. " +
      "Output ONLY a single valid JSON object matching the provided JSON Schema. " +
      "Fill fields accurately from the user's tweet/translation/word detail context. " +
      "Never add commentary or markdown.";
    const userPrompt =
      `Tool name: ${tool.name}\n` +
      `Tool description: ${tool.description || "(none)"}\n` +
      `JSON Schema:\n${JSON.stringify(tool.inputSchema)}\n\n` +
      `Context:\n${contextText || "(empty)"}`;
    const geminiSchema =
      settings.provider === "gemini" ? sanitizeGeminiSchema(tool.inputSchema) : null;
    args = await runLlmJsonCall(settings, sysPrompt, userPrompt, 1024, geminiSchema);
  }

  const res = await callMcpToolWithRetry(server, tool.name, args);
  return {
    ok: res.ok,
    isError: res.isError,
    serverName: server.name,
    toolName: tool.name,
    args,
    resultText: res.text,
  };
}

async function runMcpToolDirect(settings, serverId, toolName, args) {
  if (settings.mcpEnabled === false) {
    throw new Error("MCP Tools 当前已禁用");
  }
  const servers = Array.isArray(settings.mcpServers) ? settings.mcpServers : [];
  const server = serverId
    ? servers.find((s) => s && s.id === serverId && s.enabled !== false)
    : servers.find(
        (s) =>
          s &&
          s.enabled !== false &&
          Array.isArray(s.tools) &&
          s.tools.some((t) => t && t.name === toolName)
      );
  if (!server) throw new Error("未找到对应的已启用 MCP Server");
  const tool = Array.isArray(server.tools) ? server.tools.find((t) => t && t.name === toolName) : null;
  if (!tool) throw new Error(`MCP Server 未提供工具: ${toolName}`);

  const safeArgs = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const res = await callMcpToolWithRetry(server, tool.name, safeArgs);
  return {
    ok: res.ok,
    isError: res.isError,
    serverName: server.name,
    toolName: tool.name,
    args: safeArgs,
    resultText: res.text,
  };
}

async function postJsonRaw(url, headers, body, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!resp.ok) throw new Error(await parseErrorMessage(resp));
    return await parseJsonResponse(resp);
  } finally {
    clearTimeout(timer);
  }
}

async function runMcpAgentPrompt(settings, userInstruction, contextPayload) {
  const instruction = String(userInstruction || "").trim().slice(0, 1000);
  if (!instruction) throw new Error("请输入指令");
  const activeTools = getActiveMcpTools(settings);
  if (activeTools.length === 0) {
    throw new Error("未启用任何带 Tools 的 MCP Server");
  }

  const toolMap = new Map();
  for (const item of activeTools) toolMap.set(item.qualifiedName, item);

  const contextText = formatMcpContextText(contextPayload);
  const sysPrompt =
    "You are a concise assistant inside an X (Twitter) reader extension. " +
    "You have access to MCP tools. Call the appropriate tool(s) to fulfill the user's request, " +
    "then reply briefly in Simplified Chinese summarizing the result.";
  const userMessage = contextText
    ? `${instruction}\n\n---\nContext:\n${contextText}`
    : instruction;

  const invoked = [];
  const endpoint = validateEndpoint(settings.endpoint);
  const model = String(settings.model || "").trim();
  const apiKey = String(settings.apiKey || "").trim();

  if (settings.provider === "openai") {
    const url = buildOpenAiUrl(endpoint);
    const headers = { "Content-Type": "application/json" };
    if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
    const tools = activeTools.map((t) => ({
      type: "function",
      function: {
        name: t.qualifiedName,
        description: `[${t.server.name}] ${t.tool.description || t.tool.name}`.slice(0, 500),
        parameters:
          t.tool.inputSchema && typeof t.tool.inputSchema === "object"
            ? t.tool.inputSchema
            : { type: "object", properties: {} },
      },
    }));
    const messages = [
      { role: "system", content: sysPrompt },
      { role: "user", content: userMessage },
    ];
    for (let turn = 0; turn < MAX_MCP_AGENT_TURNS; turn++) {
      const data = await postJsonRaw(url, headers, {
        model,
        temperature: 0.2,
        max_tokens: 800,
        tools,
        messages,
      });
      const msg = data?.choices?.[0]?.message || {};
      const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      if (toolCalls.length === 0) {
        return {
          ok: true,
          answer: String(msg.content || "已完成。").trim(),
          toolCalls: invoked,
        };
      }
      messages.push({
        role: "assistant",
        content: msg.content || null,
        tool_calls: toolCalls,
      });
      for (const tc of toolCalls) {
        const entry = toolMap.get(tc?.function?.name);
        let toolOutput = "Tool not found";
        let ok = false;
        if (entry) {
          let parsedArgs = {};
          try {
            parsedArgs = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
          } catch {
            parsedArgs = {};
          }
          try {
            const res = await callMcpToolWithRetry(entry.server, entry.tool.name, parsedArgs);
            toolOutput = res.text;
            ok = res.ok;
            invoked.push({
              serverName: entry.server.name,
              toolName: entry.tool.name,
              ok,
              preview: res.text.slice(0, 120),
            });
          } catch (err) {
            toolOutput = String(err?.message || err);
            invoked.push({
              serverName: entry.server.name,
              toolName: entry.tool.name,
              ok: false,
              preview: toolOutput.slice(0, 120),
            });
          }
        }
        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: toolOutput,
        });
      }
    }
    return { ok: true, answer: "已达到最大工具调用轮次。", toolCalls: invoked };
  }

  if (settings.provider === "anthropic") {
    const url = buildAnthropicUrl(endpoint);
    const headers = {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true",
    };
    const tools = activeTools.map((t) => ({
      name: t.qualifiedName,
      description: `[${t.server.name}] ${t.tool.description || t.tool.name}`.slice(0, 500),
      input_schema:
        t.tool.inputSchema && typeof t.tool.inputSchema === "object"
          ? t.tool.inputSchema
          : { type: "object", properties: {} },
    }));
    const messages = [{ role: "user", content: userMessage }];
    for (let turn = 0; turn < MAX_MCP_AGENT_TURNS; turn++) {
      const data = await postJsonRaw(url, headers, {
        model,
        max_tokens: 800,
        temperature: 0.2,
        system: sysPrompt,
        tools,
        messages,
      });
      const blocks = Array.isArray(data?.content) ? data.content : [];
      const toolUses = blocks.filter((b) => b && b.type === "tool_use");
      if (toolUses.length === 0) {
        const text = blocks
          .filter((b) => b && b.type === "text" && typeof b.text === "string")
          .map((b) => b.text)
          .join("")
          .trim();
        return { ok: true, answer: text || "已完成。", toolCalls: invoked };
      }
      messages.push({ role: "assistant", content: blocks });
      const resultBlocks = [];
      for (const tu of toolUses) {
        const entry = toolMap.get(tu.name);
        let toolOutput = "Tool not found";
        let isError = true;
        if (entry) {
          try {
            const res = await callMcpToolWithRetry(entry.server, entry.tool.name, tu.input || {});
            toolOutput = res.text;
            isError = res.isError;
            invoked.push({
              serverName: entry.server.name,
              toolName: entry.tool.name,
              ok: res.ok,
              preview: res.text.slice(0, 120),
            });
          } catch (err) {
            toolOutput = String(err?.message || err);
            invoked.push({
              serverName: entry.server.name,
              toolName: entry.tool.name,
              ok: false,
              preview: toolOutput.slice(0, 120),
            });
          }
        }
        resultBlocks.push({
          type: "tool_result",
          tool_use_id: tu.id,
          content: toolOutput,
          is_error: isError,
        });
      }
      messages.push({ role: "user", content: resultBlocks });
    }
    return { ok: true, answer: "已达到最大工具调用轮次。", toolCalls: invoked };
  }

  // Gemini functionDeclarations
  const url = buildGeminiGenerateUrl(endpoint, model);
  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers["x-goog-api-key"] = apiKey;
  const tools = [
    {
      functionDeclarations: activeTools.map((t) => ({
        name: t.qualifiedName,
        description: `[${t.server.name}] ${t.tool.description || t.tool.name}`.slice(0, 500),
        parameters: sanitizeGeminiSchema(t.tool.inputSchema),
      })),
    },
  ];
  const contents = [{ role: "user", parts: [{ text: userMessage }] }];
  for (let turn = 0; turn < MAX_MCP_AGENT_TURNS; turn++) {
    const data = await postJsonRaw(url, headers, {
      systemInstruction: { parts: [{ text: sysPrompt }] },
      contents,
      tools,
      generationConfig: { temperature: 0.2, maxOutputTokens: 2048 },
    });
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const fnCalls = parts.filter((p) => p && p.functionCall);
    if (fnCalls.length === 0) {
      const text = parts
        .filter((p) => p && typeof p.text === "string" && !p.thought)
        .map((p) => p.text)
        .join("")
        .trim();
      return { ok: true, answer: text || "已完成。", toolCalls: invoked };
    }
    contents.push({ role: "model", parts });
    const responseParts = [];
    for (const fcPart of fnCalls) {
      const fc = fcPart.functionCall;
      const entry = toolMap.get(fc.name);
      let resultObj = { error: "Tool not found" };
      if (entry) {
        try {
          const res = await callMcpToolWithRetry(entry.server, entry.tool.name, fc.args || {});
          resultObj = res.ok ? { result: res.text } : { error: res.text };
          invoked.push({
            serverName: entry.server.name,
            toolName: entry.tool.name,
            ok: res.ok,
            preview: res.text.slice(0, 120),
          });
        } catch (err) {
          const msg = String(err?.message || err);
          resultObj = { error: msg };
          invoked.push({
            serverName: entry.server.name,
            toolName: entry.tool.name,
            ok: false,
            preview: msg.slice(0, 120),
          });
        }
      }
      responseParts.push({
        functionResponse: {
          name: fc.name,
          response: resultObj,
        },
      });
    }
    contents.push({ role: "user", parts: responseParts });
  }
  return { ok: true, answer: "已达到最大工具调用轮次。", toolCalls: invoked };
}

async function loadCache() {
  if (memoryCache) return memoryCache;
  const stored = await chrome.storage.local.get(CACHE_STORAGE_KEY);
  memoryCache = stored[CACHE_STORAGE_KEY] && typeof stored[CACHE_STORAGE_KEY] === "object"
    ? stored[CACHE_STORAGE_KEY]
    : {};
  return memoryCache;
}

let cacheWriteTimer = null;
function scheduleCachePersist() {
  if (cacheWriteTimer) clearTimeout(cacheWriteTimer);
  cacheWriteTimer = setTimeout(async () => {
    cacheWriteTimer = null;
    if (!memoryCache) return;
    const keys = Object.keys(memoryCache);
    if (keys.length > MAX_CACHE_ENTRIES) {
      keys.sort((a, b) => (memoryCache[b].ts || 0) - (memoryCache[a].ts || 0));
      const trimmed = {};
      for (const k of keys.slice(0, MAX_CACHE_ENTRIES)) trimmed[k] = memoryCache[k];
      memoryCache = trimmed;
    }
    await chrome.storage.local.set({ [CACHE_STORAGE_KEY]: memoryCache });
  }, 800);
}

function hashText(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${text.length.toString(36)}_${(h >>> 0).toString(36)}`;
}

function formatHttpError(status, rawText) {
  const raw = String(rawText || "");
  try {
    const parsed = JSON.parse(raw);
    const msg =
      (parsed && parsed.error && parsed.error.message) ||
      (typeof parsed.error === "string" ? parsed.error : "") ||
      parsed.message ||
      "";
    if (msg) return `HTTP ${status}: ${String(msg).slice(0, 200)}`;
  } catch {
    if (raw.trim()) return `HTTP ${status}: ${raw.trim().slice(0, 200)}`;
  }
  return `HTTP ${status}`;
}

async function parseErrorMessage(response) {
  const status = response.status;
  try {
    const raw = await response.text();
    return formatHttpError(status, raw);
  } catch {
    // ignore
  }
  return `HTTP ${status}`;
}

async function parseJsonResponse(resp) {
  const raw = await resp.text();
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("接口返回空响应");
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new Error(`接口返回的不是有效 JSON: ${trimmed.slice(0, 140)}`);
  }
}

function buildRequestSpec(
  settings,
  systemPrompt,
  userPrompt,
  streaming,
  maxTokens,
  expectJson = false,
  options = {}
) {
  const endpoint = validateEndpoint(settings.endpoint);
  const model = String(settings.model || "").trim();
  const apiKey = String(settings.apiKey || "").trim();
  const parsed = new URL(endpoint);
  const isLocal =
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1");
  if (!apiKey && !isLocal) {
    throw new Error("未配置 API Key，请点击浏览器右上角扩展图标填写配置。");
  }

  if (settings.provider === "gemini") {
    const url = streaming ? buildGeminiStreamUrl(endpoint, model) : buildGeminiGenerateUrl(endpoint, model);
    const headers = { "Content-Type": "application/json" };
    if (apiKey) headers["x-goog-api-key"] = apiKey;
    const caps = getGeminiCaps(endpoint, model);
    const effectiveMaxTokens = options.rawMaxTokens ? maxTokens : Math.max(maxTokens, 2048);
    const generationConfig = {
      temperature: 0.2,
      maxOutputTokens: effectiveMaxTokens,
    };
    if (!caps.noThinkingConfig && !options.allowThinking) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }
    if (expectJson && !caps.noResponseMimeType) {
      generationConfig.responseMimeType = "application/json";
      if (options.responseSchema && !caps.noResponseSchema) {
        generationConfig.responseSchema = options.responseSchema;
      }
    }
    const body = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: "user", parts: [{ text: userPrompt }] }],
      generationConfig,
    };
    return { url, headers, body, endpoint, model };
  }

  if (settings.provider === "anthropic") {
    const url = buildAnthropicUrl(endpoint);
    const headers = {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true",
    };
    const body = {
      model,
      max_tokens: maxTokens,
      temperature: 0.2,
      stream: streaming,
      system: systemPrompt,
      messages: [{ role: "user", content: userPrompt }],
    };
    return { url, headers, body, endpoint, model };
  }

  // OpenAI-compatible (DeepSeek, OpenAI, relays, Ollama)
  const url = buildOpenAiUrl(endpoint);
  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
  const body = {
    model,
    temperature: 0.2,
    max_tokens: maxTokens,
    stream: streaming,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
  };
  if (expectJson) body.response_format = { type: "json_object" };
  return { url, headers, body, endpoint, model };
}

async function fetchWithProviderFallback(settings, spec, signal, extraHeaders = {}) {
  const headers = { ...spec.headers, ...extraHeaders };
  const doFetch = (bodyObj) =>
    fetch(spec.url, {
      method: "POST",
      headers,
      body: JSON.stringify(bodyObj),
      signal,
    });

  let currentBody = spec.body;
  let resp = await doFetch(currentBody);

  // Fallback if a custom OpenAI relay rejects response_format
  if (!resp.ok && resp.status === 400 && settings.provider === "openai" && currentBody.response_format) {
    const retryBody = { ...currentBody };
    delete retryBody.response_format;
    resp = await doFetch(retryBody);
    return resp;
  }

  // Progressive fallback if a Gemini model or relay rejects thinkingConfig / responseSchema / responseMimeType
  if (!resp.ok && resp.status === 400 && settings.provider === "gemini" && currentBody.generationConfig) {
    const caps = getGeminiCaps(spec.endpoint || settings.endpoint, spec.model || settings.model);
    const pendingFlags = [];

    for (let step = 0; step < 3; step++) {
      const errRaw = await resp.text().catch(() => "");
      if (/api.?key|permission|quota|billing|not found/i.test(errRaw)) {
        throw new Error(formatHttpError(400, errRaw));
      }

      const genCfg = { ...currentBody.generationConfig };
      let strippedFlag = "";

      if (genCfg.thinkingConfig && /thinking/i.test(errRaw)) {
        delete genCfg.thinkingConfig;
        caps.noThinkingConfig = true;
        strippedFlag = "noThinkingConfig";
      } else if (genCfg.responseSchema && /schema/i.test(errRaw)) {
        delete genCfg.responseSchema;
        caps.noResponseSchema = true;
        strippedFlag = "noResponseSchema";
      } else if ((genCfg.responseSchema || genCfg.responseMimeType) && /mime|json/i.test(errRaw)) {
        delete genCfg.responseSchema;
        delete genCfg.responseMimeType;
        caps.noResponseSchema = true;
        caps.noResponseMimeType = true;
        strippedFlag = "noResponseMimeType";
      } else if (genCfg.thinkingConfig) {
        delete genCfg.thinkingConfig;
        strippedFlag = "noThinkingConfig";
      } else if (genCfg.responseSchema) {
        delete genCfg.responseSchema;
        strippedFlag = "noResponseSchema";
      } else if (genCfg.responseMimeType) {
        delete genCfg.responseMimeType;
        strippedFlag = "noResponseMimeType";
      } else {
        throw new Error(formatHttpError(400, errRaw));
      }

      pendingFlags.push(strippedFlag);
      currentBody = { ...currentBody, generationConfig: genCfg };
      resp = await doFetch(currentBody);
      if (resp.ok) {
        for (const flag of pendingFlags) caps[flag] = true;
        return resp;
      }
      if (resp.status !== 400) {
        return resp;
      }
    }
  }

  return resp;
}

function extractNonStreamText(provider, data) {
  if (provider === "openai") {
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content === "string") return content.trim();
    if (Array.isArray(content)) {
      return content.map((p) => (p && typeof p.text === "string" ? p.text : "")).join("").trim();
    }
    return "";
  }
  if (provider === "anthropic") {
    const blocks = Array.isArray(data?.content) ? data.content : [];
    return blocks
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("")
      .trim();
  }
  if (provider === "gemini") {
    return extractGeminiTextAndMeta(data).text;
  }
  return "";
}

async function loadWordCache() {
  if (wordMemoryCache) return wordMemoryCache;
  const stored = await chrome.storage.local.get(WORD_CACHE_STORAGE_KEY);
  wordMemoryCache = stored[WORD_CACHE_STORAGE_KEY] && typeof stored[WORD_CACHE_STORAGE_KEY] === "object"
    ? stored[WORD_CACHE_STORAGE_KEY]
    : {};
  return wordMemoryCache;
}

let wordCacheTimer = null;
function scheduleWordCachePersist() {
  if (wordCacheTimer) clearTimeout(wordCacheTimer);
  wordCacheTimer = setTimeout(async () => {
    wordCacheTimer = null;
    if (!wordMemoryCache) return;
    const keys = Object.keys(wordMemoryCache);
    if (keys.length > MAX_CACHE_ENTRIES) {
      keys.sort((a, b) => (wordMemoryCache[b].ts || 0) - (wordMemoryCache[a].ts || 0));
      const trimmed = {};
      for (const k of keys.slice(0, MAX_CACHE_ENTRIES)) trimmed[k] = wordMemoryCache[k];
      wordMemoryCache = trimmed;
    }
    await chrome.storage.local.set({ [WORD_CACHE_STORAGE_KEY]: wordMemoryCache });
  }, 800);
}

async function lookupWordDetail(word, context, force) {
  const cleanWord = String(word || "").trim().slice(0, 80);
  const cleanCtx = String(context || "").trim().slice(0, 600);
  if (!cleanWord) throw new Error("单词为空");

  const cache = await loadWordCache();
  const cacheKey = hashText(`${cleanWord.toLowerCase()}::${cleanCtx.slice(0, 120)}`);
  if (!force && cache[cacheKey] && cache[cacheKey].data) {
    return { ok: true, cached: true, data: cache[cacheKey].data };
  }

  const settings = await getSettings();
  const parsed = await runJsonObjectRequest(
    settings,
    wordDetailSystemPrompt(),
    wordDetailUserPrompt(cleanWord, cleanCtx),
    1024,
    settings.provider === "gemini" ? WORD_DETAIL_GEMINI_SCHEMA : null
  );
  const normalized = normalizeWordDetail(parsed, cleanWord);

  cache[cacheKey] = { data: normalized, ts: Date.now() };
  scheduleWordCachePersist();
  return { ok: true, cached: false, data: normalized };
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

async function fetchUsAudioBase64(rawWord) {
  const word = String(rawWord || "").replace(/[^A-Za-z0-9 '\-]/g, "").trim().slice(0, 80);
  if (!word) throw new Error("无有效英文单词可朗读");
  const key = word.toLowerCase();
  if (audioMemoryCache.has(key)) {
    return { ok: true, base64: audioMemoryCache.get(key) };
  }

  const encoded = encodeURIComponent(word);
  const candidates = [
    `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=en-US&q=${encoded}`,
  ];

  // Try Google TTS first, then Free Dictionary API US recording
  let lastErr = null;
  for (const url of candidates) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 5000);
      try {
        const resp = await fetch(url, { signal: ctrl.signal });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const buf = await resp.arrayBuffer();
        if (buf.byteLength === 0 || buf.byteLength > 512 * 1024) throw new Error("音频大小异常");
        const b64 = arrayBufferToBase64(buf);
        if (audioMemoryCache.size > 120) audioMemoryCache.clear();
        audioMemoryCache.set(key, b64);
        return { ok: true, base64: b64 };
      } finally {
        clearTimeout(t);
      }
    } catch (err) {
      lastErr = err;
    }
  }

  // Fallback: Free Dictionary API
  if (!word.includes(" ")) {
    try {
      const resp = await fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encoded}`);
      if (resp.ok) {
        const entries = await resp.json();
        let audioUrl = "";
        for (const e of entries || []) {
          for (const ph of e?.phonetics || []) {
            if (typeof ph?.audio === "string" && ph.audio.startsWith("https://")) {
              if (ph.audio.toLowerCase().includes("us")) {
                audioUrl = ph.audio;
                break;
              }
              if (!audioUrl) audioUrl = ph.audio;
            }
          }
          if (audioUrl) break;
        }
        if (audioUrl) {
          const aResp = await fetch(audioUrl);
          if (aResp.ok) {
            const buf = await aResp.arrayBuffer();
            if (buf.byteLength > 0 && buf.byteLength <= 512 * 1024) {
              const b64 = arrayBufferToBase64(buf);
              audioMemoryCache.set(key, b64);
              return { ok: true, base64: b64 };
            }
          }
        }
      }
    } catch (err) {
      lastErr = err;
    }
  }

  throw new Error(`无法获取美式发音: ${String(lastErr?.message || lastErr || "网络错误")}`);
}

async function streamTranslation(settings, text, onDelta, signal) {
  const spec = buildRequestSpec(
    settings,
    translationSystemPrompt(),
    translationUserPrompt(text),
    true,
    2048
  );

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  if (signal) signal.addEventListener("abort", onAbort, { once: true });

  try {
    const resp = await fetchWithProviderFallback(settings, spec, controller.signal, {
      Accept: "text/event-stream",
    });

    if (!resp.ok) {
      throw new Error(await parseErrorMessage(resp));
    }

    // Handle relays/endpoints that return application/json instead of SSE
    const contentType = (resp.headers.get("content-type") || "").toLowerCase();
    if (contentType.includes("application/json")) {
      const json = await parseJsonResponse(resp);
      if (settings.provider === "gemini") {
        const meta = extractGeminiTextAndMeta(json);
        if (meta.blockReason && !meta.text) {
          throw new Error(`Gemini 拒绝响应（${meta.blockReason}）`);
        }
        if (meta.text) {
          const clipped = meta.text.slice(0, 4000);
          onDelta(clipped);
          return clipped;
        }
        if (meta.finishReason && meta.finishReason !== "STOP") {
          throw new Error(`Gemini 返回空译文（${meta.finishReason}）`);
        }
        throw new Error("模型返回空译文");
      }
      const nonStreamText = extractNonStreamText(settings.provider, json);
      if (!nonStreamText) throw new Error("模型返回空译文");
      const clipped = nonStreamText.slice(0, 4000);
      onDelta(clipped);
      return clipped;
    }

    if (!resp.body) {
      throw new Error("响应流不可用");
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let sseDataLines = [];
    let full = "";
    let hitLimit = false;
    let lastFinishReason = "";
    let lastBlockReason = "";

    const handleParsedChunk = (parsed) => {
      if (settings.provider === "gemini" && parsed && typeof parsed === "object") {
        if (parsed.promptFeedback && parsed.promptFeedback.blockReason && !lastBlockReason) {
          lastBlockReason = String(parsed.promptFeedback.blockReason);
        }
        const fr = parsed.candidates && parsed.candidates[0] && parsed.candidates[0].finishReason;
        if (fr) lastFinishReason = String(fr);
      }
      const delta = extractSseDelta(settings.provider, parsed);
      if (delta) {
        full += delta;
        if (full.length > 4000) {
          full = full.slice(0, 4000);
          onDelta(delta);
          hitLimit = true;
          return;
        }
        onDelta(delta);
      }
    };

    const flushSseEvent = () => {
      if (sseDataLines.length === 0) return;
      const payload = sseDataLines.join("\n").trim();
      sseDataLines = [];
      if (!payload || payload === "[DONE]") return;
      try {
        handleParsedChunk(JSON.parse(payload));
      } catch {
        // ignore malformed SSE chunk
      }
    };

    const processLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line) {
        flushSseEvent();
        return;
      }
      if (!line.startsWith("data:")) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") return;
      if (sseDataLines.length === 0) {
        try {
          handleParsedChunk(JSON.parse(payload));
          return;
        } catch {
          // Might be a multi-line SSE JSON payload; accumulate until blank line
        }
      }
      sseDataLines.push(payload);
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        if (buffer) {
          for (const rawLine of buffer.split(/\r?\n/)) {
            processLine(rawLine);
            if (hitLimit) break;
          }
        }
        flushSseEvent();
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";

      for (const rawLine of lines) {
        processLine(rawLine);
        if (hitLimit) break;
      }
      if (hitLimit) break;
    }

    const finalResult = full.trim();
    if (!finalResult) {
      if (lastBlockReason) throw new Error(`Gemini 拒绝响应（${lastBlockReason}）`);
      if (lastFinishReason && lastFinishReason !== "STOP") {
        throw new Error(`Gemini 返回空译文（${lastFinishReason}）`);
      }
      throw new Error("模型返回空译文");
    }
    return finalResult;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

async function testConnection(overrideSettings) {
  const started = Date.now();
  const current = await getSettings();
  const merged = { ...current, ...(overrideSettings || {}) };
  const spec = buildRequestSpec(merged, "Reply with OK.", "Ping", false, 128, false, {
    rawMaxTokens: true,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const resp = await fetchWithProviderFallback(merged, spec, controller.signal);
    if (!resp.ok) {
      throw new Error(await parseErrorMessage(resp));
    }
    return { ok: true, latencyMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

// Streaming port channel for content.js tweet translations
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "x-translate-stream") return;
  const activeControllers = new Map();

  port.onDisconnect.addListener(() => {
    for (const ctrl of activeControllers.values()) ctrl.abort();
    activeControllers.clear();
  });

  port.onMessage.addListener(async (msg) => {
    if (!msg || msg.type !== "translate") return;
    const { id, text, force } = msg;
    const cleanText = String(text || "").trim().slice(0, 4000);
    if (!cleanText) {
      port.postMessage({ id, type: "error", error: "文本为空" });
      return;
    }

    const cache = await loadCache();
    const cacheKey = hashText(cleanText);
    if (!force && cache[cacheKey] && cache[cacheKey].translation) {
      port.postMessage({
        id,
        type: "done",
        cached: true,
        translation: cache[cacheKey].translation,
      });
      return;
    }

    const controller = new AbortController();
    activeControllers.set(id, controller);

    try {
      const settings = await getSettings();
      port.postMessage({ id, type: "start" });
      const result = await streamTranslation(
        settings,
        cleanText,
        (delta) => {
          try {
            port.postMessage({ id, type: "delta", text: delta });
          } catch {
            controller.abort();
          }
        },
        controller.signal
      );

      cache[cacheKey] = { translation: result, ts: Date.now() };
      scheduleCachePersist();
      try {
        port.postMessage({ id, type: "done", cached: false, translation: result });
      } catch {
        // port disconnected
      }
    } catch (err) {
      const message = err && err.name === "AbortError" ? "请求超时" : String(err?.message || err || "翻译失败");
      try {
        port.postMessage({ id, type: "error", error: message });
      } catch {
        // port disconnected
      }
    } finally {
      activeControllers.delete(id);
    }
  });
});

// One-shot messages for popup.js & content.js settings
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === "get-settings") {
        sendResponse({ ok: true, settings: await getSettings() });
      } else if (msg.type === "save-settings") {
        const saved = await saveSettings(msg.settings);
        sendResponse({ ok: true, settings: saved });
      } else if (msg.type === "test-connection") {
        const res = await testConnection(msg.settings);
        sendResponse(res);
      } else if (msg.type === "lookup-word") {
        const res = await lookupWordDetail(msg.word, msg.context, !!msg.force);
        sendResponse(res);
      } else if (msg.type === "fetch-audio") {
        const res = await fetchUsAudioBase64(msg.word);
        sendResponse(res);
      } else if (msg.type === "mcp-test-server") {
        const srv = validateMcpServerConfig(msg.server);
        const res = await mcpConnectAndListTools(srv);
        if (res.sessionId) mcpSessionCache.set(srv.id, res.sessionId);
        sendResponse({
          ok: true,
          serverInfo: res.serverInfo,
          tools: res.tools,
          latencyMs: res.latencyMs,
        });
      } else if (msg.type === "mcp-save-servers") {
        const saved = await saveMcpServers(msg.mcpEnabled, msg.mcpServers);
        sendResponse({ ok: true, settings: saved });
      } else if (msg.type === "mcp-list-active-tools") {
        const settings = await getSettings();
        const active = getActiveMcpTools(settings).map((item) => ({
          serverId: item.server.id,
          serverName: item.server.name,
          name: item.tool.name,
          description: item.tool.description || "",
        }));
        sendResponse({
          ok: true,
          mcpEnabled: settings.mcpEnabled !== false,
          tools: active,
        });
      } else if (msg.type === "mcp-run-tool") {
        const settings = await getSettings();
        const res = await runMcpToolWithAutoArgs(settings, msg.serverId, msg.toolName, msg.context || {});
        sendResponse(res);
      } else if (msg.type === "mcp-call-tool-direct") {
        const settings = await getSettings();
        if (msg.fireAndForget) {
          runMcpToolDirect(settings, msg.serverId, msg.toolName, msg.args || {}).catch(() => {});
          sendResponse({ ok: true, queued: true });
        } else {
          const res = await runMcpToolDirect(settings, msg.serverId, msg.toolName, msg.args || {});
          sendResponse(res);
        }
      } else if (msg.type === "mcp-run-prompt") {
        const settings = await getSettings();
        const res = await runMcpAgentPrompt(settings, msg.prompt, msg.context || {});
        sendResponse(res);
      } else if (msg.type === "clear-cache") {
        memoryCache = {};
        wordMemoryCache = {};
        audioMemoryCache.clear();
        await chrome.storage.local.remove([CACHE_STORAGE_KEY, WORD_CACHE_STORAGE_KEY]);
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false, error: "Unknown message type" });
      }
    } catch (err) {
      sendResponse({ ok: false, error: String(err?.message || err || "操作失败") });
    }
  })();
  return true;
});
