import { DEFAULT_SETTINGS, PROVIDER_PRESETS } from "./lib.js";

const enabledToggle = document.getElementById("enabledToggle");
const autoTranslateToggle = document.getElementById("autoTranslateToggle");
const tabBtnModel = document.getElementById("tabBtnModel");
const tabBtnMcp = document.getElementById("tabBtnMcp");
const tabModel = document.getElementById("tabModel");
const tabMcp = document.getElementById("tabMcp");
const mcpCountBadge = document.getElementById("mcpCountBadge");

const presetsEl = document.getElementById("presets");
const providerSelect = document.getElementById("providerSelect");
const endpointInput = document.getElementById("endpointInput");
const modelInput = document.getElementById("modelInput");
const apiKeyInput = document.getElementById("apiKeyInput");
const toggleKeyBtn = document.getElementById("toggleKeyBtn");
const statusBar = document.getElementById("statusBar");
const pageDiagText = document.getElementById("pageDiagText");
const rescanBtn = document.getElementById("rescanBtn");
const testBtn = document.getElementById("testBtn");
const saveBtn = document.getElementById("saveBtn");
const clearCacheBtn = document.getElementById("clearCacheBtn");

const mcpEnabledToggle = document.getElementById("mcpEnabledToggle");
const mcpServerList = document.getElementById("mcpServerList");
const mcpFormTitle = document.getElementById("mcpFormTitle");
const mcpNameInput = document.getElementById("mcpNameInput");
const mcpUrlInput = document.getElementById("mcpUrlInput");
const mcpTokenInput = document.getElementById("mcpTokenInput");
const mcpToggleTokenBtn = document.getElementById("mcpToggleTokenBtn");
const mcpStatusBar = document.getElementById("mcpStatusBar");
const mcpTestBtn = document.getElementById("mcpTestBtn");
const mcpSaveBtn = document.getElementById("mcpSaveBtn");
const mcpCancelEditBtn = document.getElementById("mcpCancelEditBtn");

let mcpEnabled = true;
let mcpServers = [];
let editingServerId = "";
let draftTools = [];
let draftServerInfo = { name: "", version: "" };

const CONTEXT_INVALIDATED_RE = /Extension context invalidated|context invalidated/i;
const POPUP_RELOAD_HINT = "扩展已更新，请关闭并重新打开扩展弹窗";

function isContextInvalidatedError(err) {
  return CONTEXT_INVALIDATED_RE.test(String((err && err.message) || err || ""));
}

async function sendRuntimeMessage(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch (err) {
    if (isContextInvalidatedError(err)) {
      const friendly = new Error(POPUP_RELOAD_HINT);
      friendly.isContextInvalidated = true;
      throw friendly;
    }
    throw err;
  }
}

function showStatus(el, msg, isError) {
  el.hidden = false;
  el.textContent = msg;
  el.className = `status ${isError ? "err" : "ok"}`;
}

window.addEventListener("unhandledrejection", (event) => {
  const err = event.reason;
  const isCtx = (err && err.isContextInvalidated) || isContextInvalidatedError(err);
  const msg = isCtx ? POPUP_RELOAD_HINT : String((err && err.message) || err || "操作失败");
  showStatus(statusBar, msg, true);
  event.preventDefault();
});

function switchTab(tab) {
  const isMcp = tab === "mcp";
  tabBtnModel.classList.toggle("active", !isMcp);
  tabBtnModel.setAttribute("aria-selected", String(!isMcp));
  tabBtnMcp.classList.toggle("active", isMcp);
  tabBtnMcp.setAttribute("aria-selected", String(isMcp));
  tabModel.hidden = isMcp;
  tabMcp.hidden = !isMcp;
}

tabBtnModel.addEventListener("click", () => switchTab("model"));
tabBtnMcp.addEventListener("click", () => switchTab("mcp"));

function readForm() {
  return {
    enabled: enabledToggle.checked,
    autoTranslate: autoTranslateToggle.checked,
    provider: providerSelect.value,
    endpoint: endpointInput.value.trim(),
    model: modelInput.value.trim(),
    apiKey: apiKeyInput.value.trim(),
  };
}

function highlightActivePreset() {
  const curProvider = providerSelect.value;
  const curEndpoint = endpointInput.value.trim();
  presetsEl.querySelectorAll(".preset-chip").forEach((btn) => {
    const match =
      btn.dataset.provider === curProvider && curEndpoint.startsWith(btn.dataset.endpoint);
    btn.classList.toggle("active", match);
  });
}

function renderPresets() {
  while (presetsEl.firstChild) presetsEl.firstChild.remove();
  for (const preset of PROVIDER_PRESETS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "preset-chip";
    btn.textContent = preset.label;
    btn.dataset.provider = preset.provider;
    btn.dataset.endpoint = preset.endpoint;
    btn.addEventListener("click", () => {
      providerSelect.value = preset.provider;
      endpointInput.value = preset.endpoint;
      modelInput.value = preset.model;
      highlightActivePreset();
    });
    presetsEl.appendChild(btn);
  }
}

function updateMcpBadge() {
  const totalTools = mcpEnabled
    ? mcpServers
        .filter((s) => s && s.enabled !== false)
        .reduce((acc, s) => acc + (Array.isArray(s.tools) ? s.tools.length : 0), 0)
    : 0;
  if (totalTools > 0) {
    mcpCountBadge.hidden = false;
    mcpCountBadge.textContent = String(totalTools);
  } else {
    mcpCountBadge.hidden = true;
  }
}

function resetMcpForm() {
  editingServerId = "";
  draftTools = [];
  draftServerInfo = { name: "", version: "" };
  mcpNameInput.value = "";
  mcpUrlInput.value = "";
  mcpTokenInput.value = "";
  mcpFormTitle.textContent = "添加 Streamable HTTP MCP Server";
  mcpSaveBtn.textContent = "保存 Server";
  mcpCancelEditBtn.hidden = true;
}

function startEditServer(srv) {
  editingServerId = srv.id;
  draftTools = Array.isArray(srv.tools) ? srv.tools : [];
  draftServerInfo = srv.serverInfo || { name: "", version: "" };
  mcpNameInput.value = srv.name || "";
  mcpUrlInput.value = srv.url || "";
  mcpTokenInput.value = srv.authToken || "";
  mcpFormTitle.textContent = `编辑 MCP Server：${srv.name || ""}`;
  mcpSaveBtn.textContent = "更新 Server";
  mcpCancelEditBtn.hidden = false;
}

async function persistMcpState(showMsg, okText) {
  const resp = await sendRuntimeMessage({
    type: "mcp-save-servers",
    mcpEnabled,
    mcpServers,
  });
  if (resp && resp.ok && resp.settings) {
    mcpEnabled = resp.settings.mcpEnabled !== false;
    mcpServers = Array.isArray(resp.settings.mcpServers) ? resp.settings.mcpServers : [];
    mcpEnabledToggle.checked = mcpEnabled;
    renderMcpServerList();
    updateMcpBadge();
    if (showMsg) showStatus(mcpStatusBar, okText || "MCP 配置已保存", false);
    return true;
  }
  showStatus(mcpStatusBar, (resp && resp.error) || "保存 MCP 配置失败", true);
  return false;
}

function renderMcpServerList() {
  while (mcpServerList.firstChild) mcpServerList.firstChild.remove();
  if (!Array.isArray(mcpServers) || mcpServers.length === 0) {
    const empty = document.createElement("div");
    empty.className = "mcp-empty";
    empty.textContent = "暂未添加 MCP Server（支持 Streamable HTTP）";
    mcpServerList.appendChild(empty);
    return;
  }

  for (const srv of mcpServers) {
    const card = document.createElement("div");
    card.className = `mcp-card${srv.enabled === false ? " disabled" : ""}`;

    const head = document.createElement("div");
    head.className = "mcp-card-head";

    const title = document.createElement("div");
    title.className = "mcp-card-title";
    title.textContent = srv.name || "MCP Server";
    head.appendChild(title);

    const meta = document.createElement("div");
    meta.className = "mcp-card-meta";

    const countBadge = document.createElement("span");
    countBadge.className = "tab-badge";
    const tCount = Array.isArray(srv.tools) ? srv.tools.length : 0;
    countBadge.textContent = `${tCount} tools`;
    meta.appendChild(countBadge);

    const sw = document.createElement("label");
    sw.className = "switch switch-sm";
    sw.title = "启用/禁用此 Server";
    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.checked = srv.enabled !== false;
    chk.addEventListener("change", async () => {
      srv.enabled = chk.checked;
      await persistMcpState(false);
    });
    const slider = document.createElement("span");
    slider.className = "slider";
    sw.appendChild(chk);
    sw.appendChild(slider);
    meta.appendChild(sw);

    head.appendChild(meta);
    card.appendChild(head);

    const urlEl = document.createElement("div");
    urlEl.className = "mcp-url";
    urlEl.textContent = srv.url || "";
    urlEl.title = srv.url || "";
    card.appendChild(urlEl);

    if (tCount > 0) {
      const toolsRow = document.createElement("div");
      toolsRow.className = "mcp-tools-row";
      for (const tool of srv.tools.slice(0, 8)) {
        const chip = document.createElement("span");
        chip.className = "mcp-tool-chip";
        chip.textContent = tool.name;
        if (tool.description) chip.title = tool.description;
        toolsRow.appendChild(chip);
      }
      if (tCount > 8) {
        const more = document.createElement("span");
        more.className = "mcp-tool-chip";
        more.textContent = `+${tCount - 8}`;
        toolsRow.appendChild(more);
      }
      card.appendChild(toolsRow);
    }

    const actions = document.createElement("div");
    actions.className = "mcp-card-actions";

    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.className = "mcp-mini-btn";
    refreshBtn.textContent = "刷新 Tools";
    refreshBtn.addEventListener("click", async () => {
      refreshBtn.disabled = true;
      refreshBtn.textContent = "拉取中…";
      try {
        const resp = await sendRuntimeMessage({
          type: "mcp-test-server",
          server: srv,
        });
        if (resp && resp.ok) {
          srv.tools = resp.tools || [];
          srv.serverInfo = resp.serverInfo || {};
          await persistMcpState(
            true,
            `已刷新 ${srv.name}：${srv.tools.length} 个 Tools（${resp.latencyMs} ms）`
          );
        } else {
          showStatus(mcpStatusBar, (resp && resp.error) || "刷新失败", true);
        }
      } finally {
        refreshBtn.disabled = false;
        refreshBtn.textContent = "刷新 Tools";
      }
    });

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "mcp-mini-btn";
    editBtn.textContent = "编辑";
    editBtn.addEventListener("click", () => startEditServer(srv));

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "mcp-mini-btn danger";
    delBtn.textContent = "删除";
    delBtn.addEventListener("click", async () => {
      mcpServers = mcpServers.filter((item) => item.id !== srv.id);
      if (editingServerId === srv.id) resetMcpForm();
      await persistMcpState(true, `已删除 ${srv.name}`);
    });

    actions.appendChild(refreshBtn);
    actions.appendChild(editBtn);
    actions.appendChild(delBtn);
    card.appendChild(actions);
    mcpServerList.appendChild(card);
  }
}

function applyToForm(s) {
  const cfg = { ...DEFAULT_SETTINGS, ...(s || {}) };
  enabledToggle.checked = cfg.enabled !== false;
  autoTranslateToggle.checked = cfg.autoTranslate !== false;
  providerSelect.value = cfg.provider || "gemini";
  endpointInput.value = cfg.endpoint || "";
  modelInput.value = cfg.model || "";
  apiKeyInput.value = cfg.apiKey || "";
  highlightActivePreset();

  mcpEnabled = cfg.mcpEnabled !== false;
  mcpServers = Array.isArray(cfg.mcpServers) ? cfg.mcpServers : [];
  mcpEnabledToggle.checked = mcpEnabled;
  renderMcpServerList();
  updateMcpBadge();
}

async function saveImmediately(silent) {
  const resp = await sendRuntimeMessage({
    type: "save-settings",
    settings: readForm(),
  });
  if (resp && resp.ok) {
    if (!silent) showStatus(statusBar, "配置已保存，x.com 页面立即生效。", false);
    applyToForm(resp.settings);
  } else {
    showStatus(statusBar, (resp && resp.error) || "保存失败", true);
  }
}

toggleKeyBtn.addEventListener("click", () => {
  apiKeyInput.type = apiKeyInput.type === "password" ? "text" : "password";
});

mcpToggleTokenBtn.addEventListener("click", () => {
  mcpTokenInput.type = mcpTokenInput.type === "password" ? "text" : "password";
});

providerSelect.addEventListener("change", () => {
  const style = providerSelect.value;
  const preset = PROVIDER_PRESETS.find((p) => p.provider === style);
  if (
    preset &&
    (!endpointInput.value.trim() || PROVIDER_PRESETS.some((p) => endpointInput.value.trim() === p.endpoint))
  ) {
    endpointInput.value = preset.endpoint;
  }
  if (
    preset &&
    (!modelInput.value.trim() || PROVIDER_PRESETS.some((p) => modelInput.value.trim() === p.model))
  ) {
    modelInput.value = preset.model;
  }
  highlightActivePreset();
});

endpointInput.addEventListener("input", highlightActivePreset);

enabledToggle.addEventListener("change", () => saveImmediately(true));
autoTranslateToggle.addEventListener("change", () => saveImmediately(true));

mcpEnabledToggle.addEventListener("change", async () => {
  mcpEnabled = mcpEnabledToggle.checked;
  await persistMcpState(false);
});

mcpCancelEditBtn.addEventListener("click", () => {
  resetMcpForm();
  mcpStatusBar.hidden = true;
});

function readMcpDraft() {
  return {
    id: editingServerId || undefined,
    name: mcpNameInput.value.trim(),
    url: mcpUrlInput.value.trim(),
    authToken: mcpTokenInput.value.trim(),
    enabled: true,
    tools: draftTools,
    serverInfo: draftServerInfo,
  };
}

mcpTestBtn.addEventListener("click", async () => {
  const draft = readMcpDraft();
  if (!draft.url) {
    showStatus(mcpStatusBar, "请先填写 MCP Server URL", true);
    return;
  }
  mcpTestBtn.disabled = true;
  mcpTestBtn.textContent = "连接中…";
  try {
    const resp = await sendRuntimeMessage({
      type: "mcp-test-server",
      server: draft,
    });
    if (resp && resp.ok) {
      draftTools = Array.isArray(resp.tools) ? resp.tools : [];
      draftServerInfo = resp.serverInfo || { name: "", version: "" };
      if (!mcpNameInput.value.trim() && draftServerInfo.name) {
        mcpNameInput.value = draftServerInfo.name;
      }
      showStatus(
        mcpStatusBar,
        `连接成功：${draftServerInfo.name || "MCP"} · 拉取到 ${draftTools.length} 个 Tools（${resp.latencyMs} ms），记得点“保存 Server”`,
        false
      );
    } else {
      showStatus(mcpStatusBar, (resp && resp.error) || "连接失败", true);
    }
  } finally {
    mcpTestBtn.disabled = false;
    mcpTestBtn.textContent = "连接拉取 Tools";
  }
});

mcpSaveBtn.addEventListener("click", async () => {
  const draft = readMcpDraft();
  if (!draft.url) {
    showStatus(mcpStatusBar, "请填写 MCP Server URL", true);
    return;
  }
  mcpSaveBtn.disabled = true;
  try {
    // Auto-discover tools if user clicked Save without testing first
    if (!draft.tools || draft.tools.length === 0) {
      const testResp = await sendRuntimeMessage({
        type: "mcp-test-server",
        server: draft,
      });
      if (testResp && testResp.ok) {
        draft.tools = testResp.tools || [];
        draft.serverInfo = testResp.serverInfo || {};
        if (!draft.name && draft.serverInfo.name) draft.name = draft.serverInfo.name;
      } else {
        showStatus(
          mcpStatusBar,
          `无法连接 MCP Server：${(testResp && testResp.error) || "请检查地址与鉴权"}`,
          true
        );
        return;
      }
    }

    const prevList = mcpServers.slice();
    if (editingServerId) {
      const idx = mcpServers.findIndex((s) => s.id === editingServerId);
      if (idx >= 0) {
        mcpServers[idx] = { ...mcpServers[idx], ...draft, id: editingServerId };
      } else {
        mcpServers.push(draft);
      }
    } else {
      mcpServers.push(draft);
    }

    const ok = await persistMcpState(
      true,
      `已保存 ${draft.name || "MCP Server"}（${draft.tools.length} 个 Tools）`
    );
    if (ok) {
      resetMcpForm();
    } else {
      mcpServers = prevList;
    }
  } finally {
    mcpSaveBtn.disabled = false;
  }
});

saveBtn.addEventListener("click", async () => {
  saveBtn.disabled = true;
  try {
    await saveImmediately(false);
  } finally {
    saveBtn.disabled = false;
  }
});

testBtn.addEventListener("click", async () => {
  testBtn.disabled = true;
  testBtn.textContent = "测试中…";
  try {
    const resp = await sendRuntimeMessage({
      type: "test-connection",
      settings: readForm(),
    });
    if (resp && resp.ok) {
      showStatus(statusBar, `连接成功（${resp.latencyMs} ms）`, false);
    } else {
      showStatus(statusBar, (resp && resp.error) || "连接失败", true);
    }
  } finally {
    testBtn.disabled = false;
    testBtn.textContent = "测试连接";
  }
});

clearCacheBtn.addEventListener("click", async () => {
  const resp = await sendRuntimeMessage({ type: "clear-cache" });
  if (resp && resp.ok) {
    showStatus(statusBar, "已清空译文与词典缓存。", false);
  } else {
    showStatus(statusBar, "清空缓存失败", true);
  }
});

async function refreshPageDiagnostic(forceInjectAndScan) {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id || !tab.url) {
      pageDiagText.textContent = "未检测到当前标签页";
      return;
    }
    const isX = /^https:\/\/(x|twitter)\.com\//i.test(tab.url);
    if (!isX) {
      pageDiagText.textContent = "当前不在 x.com 页面";
      return;
    }
    if (forceInjectAndScan) {
      try {
        await chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: ["theme.css", "styles.css"] });
      } catch {
        // ignore
      }
      try {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
      } catch {
        // ignore
      }
    }
    try {
      const resp = await chrome.tabs.sendMessage(tab.id, {
        type: forceInjectAndScan ? "xt-rescan" : "xt-status",
      });
      if (resp && resp.ok) {
        pageDiagText.textContent =
          `当前页：${resp.tweetCount} 条推文 · ${resp.boxCount} 个译文块` +
          (resp.lastError ? ` · 错误: ${resp.lastError}` : "");
        return;
      }
    } catch {
      if (!forceInjectAndScan) {
        await refreshPageDiagnostic(true);
        return;
      }
      pageDiagText.textContent = "脚本未注入，请刷新一次 x.com 页面";
    }
  } catch (err) {
    const msg = isContextInvalidatedError(err) ? POPUP_RELOAD_HINT : String(err?.message || err);
    pageDiagText.textContent = `状态检查失败: ${msg}`;
  }
}

rescanBtn.addEventListener("click", async () => {
  rescanBtn.disabled = true;
  try {
    await refreshPageDiagnostic(true);
  } finally {
    rescanBtn.disabled = false;
  }
});

async function init() {
  renderPresets();
  try {
    const resp = await sendRuntimeMessage({ type: "get-settings" });
    if (resp && resp.ok) {
      applyToForm(resp.settings);
    } else {
      applyToForm(DEFAULT_SETTINGS);
    }
  } catch (err) {
    applyToForm(DEFAULT_SETTINGS);
    if ((err && err.isContextInvalidated) || isContextInvalidatedError(err)) {
      showStatus(statusBar, POPUP_RELOAD_HINT, true);
      return;
    }
  }
  refreshPageDiagnostic(false);
}

init();
