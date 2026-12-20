// Lightweight, spec-compliant MCP (Model Context Protocol) Streamable HTTP
// client for Chrome Extension MV3 (zero external dependencies).
// Supports JSON-RPC 2.0 over HTTP POST returning either application/json or
// text/event-stream (SSE), with Mcp-Session-Id persistence and Bearer auth.

import { validateEndpoint } from "./lib.js";

const MCP_PROTOCOL_VERSION = "2025-03-26";
const DEFAULT_TIMEOUT_MS = 15000;

export function validateMcpServerConfig(raw) {
  const id =
    String(raw?.id || "").trim() ||
    `mcp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const name = String(raw?.name || "").trim().slice(0, 60) || "MCP Server";
  const url = validateEndpoint(raw?.url || "");
  const authToken = String(raw?.authToken || "").trim().slice(0, 512);
  const enabled = raw?.enabled !== false;
  const rawTools = Array.isArray(raw?.tools) ? raw.tools.slice(0, 100) : [];
  const tools = rawTools
    .map((t) => ({
      name: String(t?.name || "").trim().slice(0, 100),
      description: String(t?.description || "").trim().slice(0, 400),
      inputSchema:
        t?.inputSchema && typeof t.inputSchema === "object" && !Array.isArray(t.inputSchema)
          ? t.inputSchema
          : { type: "object", properties: {} },
    }))
    .filter((t) => t.name);
  const rawInfo = raw?.serverInfo && typeof raw.serverInfo === "object" ? raw.serverInfo : {};
  const serverInfo = {
    name: String(rawInfo.name || "").trim().slice(0, 80),
    version: String(rawInfo.version || "").trim().slice(0, 40),
  };
  return { id, name, url, authToken, enabled, tools, serverInfo };
}

export function buildMcpHeaders(server, sessionId) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
  };
  if (sessionId) headers["Mcp-Session-Id"] = sessionId;
  const token = String(server?.authToken || "").trim();
  if (token) {
    headers["Authorization"] = /^bearer\s+/i.test(token) ? token : `Bearer ${token}`;
  }
  return headers;
}

export function parseSseJsonRpcMessages(sseText) {
  const messages = [];
  const blocks = String(sseText || "").split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines = [];
    for (const rawLine of block.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join("\n").trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload);
      if (parsed && typeof parsed === "object") messages.push(parsed);
    } catch {
      // ignore non-JSON SSE chunks
    }
  }
  return messages;
}

export function extractMcpToolResultText(result) {
  if (!result || typeof result !== "object") return String(result || "");
  if (Array.isArray(result.content)) {
    const parts = [];
    for (const item of result.content) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "text" && typeof item.text === "string") {
        parts.push(item.text);
      } else if (item.type === "resource" && item.resource && typeof item.resource.text === "string") {
        parts.push(item.resource.text);
      } else {
        try {
          parts.push(JSON.stringify(item));
        } catch {
          // ignore unserializable item
        }
      }
    }
    const joined = parts.join("\n").trim();
    if (joined) return joined.slice(0, 4000);
  }
  if (result.structuredContent !== undefined) {
    try {
      return JSON.stringify(result.structuredContent, null, 2).slice(0, 4000);
    } catch {
      // ignore
    }
  }
  try {
    return JSON.stringify(result).slice(0, 4000);
  } catch {
    return "OK";
  }
}

async function postJsonRpc(server, payload, sessionId, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const url = validateEndpoint(server.url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: buildMcpHeaders(server, sessionId),
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const nextSessionId =
      resp.headers.get("mcp-session-id") || resp.headers.get("Mcp-Session-Id") || sessionId || "";

    if (!resp.ok) {
      let detail = "";
      try {
        detail = (await resp.text()).trim().slice(0, 220);
      } catch {
        // ignore body read error
      }
      const err = new Error(detail ? `MCP HTTP ${resp.status}: ${detail}` : `MCP HTTP ${resp.status}`);
      err.httpStatus = resp.status;
      throw err;
    }

    if (resp.status === 202 || resp.status === 204) {
      return { sessionId: nextSessionId, message: null };
    }

    const ct = (resp.headers.get("content-type") || "").toLowerCase();
    const text = await resp.text();
    if (!text.trim()) {
      return { sessionId: nextSessionId, message: null };
    }

    if (ct.includes("text/event-stream")) {
      const msgs = parseSseJsonRpcMessages(text);
      const match =
        payload.id !== undefined
          ? msgs.find((m) => m.id === payload.id) || msgs[msgs.length - 1]
          : msgs[msgs.length - 1];
      if (match && match.error) {
        throw new Error(
          `MCP Error ${match.error.code ?? ""}: ${match.error.message || "Unknown error"}`.trim()
        );
      }
      return { sessionId: nextSessionId, message: match || null };
    }

    const parsed = JSON.parse(text);
    if (parsed && parsed.error) {
      throw new Error(
        `MCP Error ${parsed.error.code ?? ""}: ${parsed.error.message || "Unknown error"}`.trim()
      );
    }
    return { sessionId: nextSessionId, message: parsed };
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error("MCP Server 连接超时");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function mcpConnectAndListTools(server) {
  const started = Date.now();
  const initRes = await postJsonRpc(
    server,
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: {
          name: "x-bilingual-translator",
          version: "1.1.0",
        },
      },
    },
    ""
  );
  const sessionId = initRes.sessionId;
  const serverInfo = initRes.message?.result?.serverInfo || {};

  try {
    await postJsonRpc(
      server,
      {
        jsonrpc: "2.0",
        method: "notifications/initialized",
      },
      sessionId,
      5000
    );
  } catch {
    // Some lightweight servers omit notification handling
  }

  const listRes = await postJsonRpc(
    server,
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    },
    sessionId
  );

  const rawTools = Array.isArray(listRes.message?.result?.tools)
    ? listRes.message.result.tools
    : [];
  const tools = rawTools
    .slice(0, 100)
    .map((t) => ({
      name: String(t?.name || "").trim().slice(0, 100),
      description: String(t?.description || "").trim().slice(0, 400),
      inputSchema:
        t?.inputSchema && typeof t.inputSchema === "object" && !Array.isArray(t.inputSchema)
          ? t.inputSchema
          : { type: "object", properties: {} },
    }))
    .filter((t) => t.name);

  return {
    ok: true,
    sessionId,
    serverInfo: {
      name: String(serverInfo.name || server.name || "MCP Server").slice(0, 80),
      version: String(serverInfo.version || "").slice(0, 40),
    },
    tools,
    latencyMs: Date.now() - started,
  };
}

export async function mcpCallTool(server, toolName, args, existingSessionId = "") {
  let sessionId = existingSessionId;
  if (!sessionId) {
    const initRes = await postJsonRpc(
      server,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "x-bilingual-translator", version: "1.1.0" },
        },
      },
      ""
    );
    sessionId = initRes.sessionId;
    try {
      await postJsonRpc(
        server,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        sessionId,
        4000
      );
    } catch {
      // ignore notification errors
    }
  }

  const callRes = await postJsonRpc(
    server,
    {
      jsonrpc: "2.0",
      id: Date.now() % 1000000,
      method: "tools/call",
      params: {
        name: toolName,
        arguments: args && typeof args === "object" ? args : {},
      },
    },
    sessionId
  );

  const result = callRes.message?.result || {};
  return {
    ok: !result.isError,
    isError: !!result.isError,
    sessionId: callRes.sessionId || sessionId,
    text: extractMcpToolResultText(result),
    raw: result,
  };
}
