# X Bilingual Translator

> Streaming bilingual translation, click-to-lookup contextual dictionary with US pronunciation, and a built-in Streamable HTTP MCP Client for X (`x.com` / `twitter.com`).

一个零运行时依赖的 Chrome Manifest V3 扩展：在 X 时间线上提供流式双语翻译、无侵入式原文点词查词（美式音标与发音），并内置 **Streamable HTTP MCP Client** 与 **Omarchy** 桌面主题自动同步。

## 特性

- **流式双语翻译**：支持 **Gemini**、**DeepSeek**、**OpenAI 兼容接口** 与 **Claude**（Anthropic），自动过滤中文推文，在 `x.com` / `twitter.com` 推文下方实时流式输出简体中文译文。
- **零 DOM 侵入点词查词**：基于 `caretPositionFromPoint` / `caretRangeFromPoint` 与 CSS Custom Highlight API 直接点击推文原文单词，不修改 X 的 React DOM；自动跳过链接与 `Show more` 等内嵌按钮。支持上下文词义、词性释义、词形变化与 CSP 安全的 Web Audio 美式发音。
- **精简图标入口**：仅在推文右上角 `•••` 菜单左侧注入一个翻译图标，保持时间线干净清爽。
- **内置 Streamable HTTP MCP Client**：
  - 支持连接 `https://` 以及本机 / 局域网 / Tailscale（`100.64.0.0/10`、`.ts.net`、MagicDNS）`http://` MCP Server（含 `Mcp-Session-Id` 与可选 Bearer Token 鉴权）。
  - 可在推文译文或单词 Detail 面板中直接触发 MCP Tools 或让 AI 自动调用工具链。
  - 若已启用的 MCP Server 提供 `feed_post_tweet` 工具，会在每条推文右上角自动显示一键收藏按钮（点击弹出可选 `user_comment` 留言框，`Enter` 即刻异步发送，fire-and-forget 不阻塞页面）。
- **Omarchy 主题同步（可选）**：运行 `sync-omarchy-theme.py` 可自动读取当前 Omarchy 主题配色、圆角与等宽字体，生成 `theme.css` 与扩展图标。
- **安全与轻量**：Manifest V3，零第三方运行时依赖，API Key 仅保存在本机 `chrome.storage.local`，`content.js` 与 `popup.js` 全程零 `innerHTML`。

## 安装

1. 克隆本仓库：
   ```bash
   git clone https://github.com/x1uc/x-translator.git
   ```
2. 在 Chrome 地址栏打开 `chrome://extensions`。
3. 开启右上角 **开发者模式（Developer mode）**。
4. 点击 **加载已解压的扩展程序（Load unpacked）**，选择本仓库目录。

## 配置

点击浏览器工具栏的扩展图标即可打开设置面板：

- **Model 标签页**：选择预设（Gemini / DeepSeek / OpenAI / Claude）或自定义 Endpoint 与模型名称，填入本机保存的 API Key，点击「测试连接」并「保存配置」。
- **MCP Server 标签页**：添加支持 Streamable HTTP 的 MCP Server URL 与可选 Bearer Token，点击「连接拉取 Tools」后保存即可。公网地址需使用 `https://`；本机、局域网与 Tailscale 允许使用 `http://`。

### 同步 Omarchy 主题（可选）

如果你使用 [Omarchy](https://omarchy.org/) 桌面，可以运行：

```bash
python3 sync-omarchy-theme.py
```

也可以将它加入 `~/.config/omarchy/hooks/theme-set.d/` 实现切换系统主题时自动同步。

## 开发与测试

要求 Node.js 18+，无需安装任何 npm 依赖：

```bash
node --check lib.js
node --check mcp.js
node --check background.js
node --check content.js
node --check popup.js
node tests/test_extension.mjs
```

测试会验证 manifest 结构、私网/Tailscale/公网 URL 校验、多厂商 SSE 解析、推文过滤与 ID 提取、单词边界检测、Gemini Schema 清洗、MCP Streamable HTTP 端到端（JSON 与 SSE）流程，以及 `content.js` / `popup.js` 的零 `innerHTML` 约束。

## 许可

[MIT](LICENSE)
