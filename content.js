(() => {
  "use strict";

  if (window.__xtBilingualTranslatorLoaded) return;
  window.__xtBilingualTranslatorLoaded = true;

  const SETTINGS_STORAGE_KEY = "xTranslatorSettingsV1";
  const PRIMARY_TWEET_SELECTOR = '[data-testid="tweetText"]';
  const FALLBACK_TWEET_SELECTOR =
    'article div[lang][dir="auto"], article div[lang][dir="ltr"], article div[lang][dir="rtl"]';
  const INTERACTIVE_IN_TWEET_SELECTOR =
    'a, button, [role="button"], [role="link"], [data-testid="tweet-text-show-more-link"]';
  const MAX_CONCURRENT = 3;

  function isInteractiveInsideTweet(node, tweetEl) {
    const el = node && node.nodeType === Node.ELEMENT_NODE ? node : node && node.parentElement;
    if (!el || typeof el.closest !== "function") return false;
    const hit = el.closest(INTERACTIVE_IN_TWEET_SELECTOR);
    return !!(hit && hit !== tweetEl && tweetEl.contains(hit));
  }
  const CONTEXT_INVALIDATED_RE = /Extension context invalidated|context invalidated/i;
  const RELOAD_HINT = "扩展已更新，请刷新页面后继续使用";

  let contextInvalidated = false;
  let invalidatedBanner = null;

  function isContextInvalidatedError(err) {
    return CONTEXT_INVALIDATED_RE.test(String((err && err.message) || err || ""));
  }

  function isExtensionAlive() {
    try {
      return !!(chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  function errorMessage(err, fallback) {
    if (contextInvalidated || isContextInvalidatedError(err)) return RELOAD_HINT;
    return String((err && err.message) || fallback);
  }

  function showReloadBanner() {
    if (invalidatedBanner && invalidatedBanner.isConnected) return;
    try {
      const banner = document.createElement("div");
      banner.className = "xt-context-banner";
      banner.setAttribute("role", "status");

      const text = document.createElement("span");
      text.textContent = "扩展已更新，请刷新页面以继续翻译";
      banner.appendChild(text);

      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "刷新页面";
      btn.addEventListener("click", () => window.location.reload());
      banner.appendChild(btn);

      (document.body || document.documentElement).appendChild(banner);
      invalidatedBanner = banner;
    } catch {
      // ignore
    }
  }

  function stopRuntimeActivity() {
    try {
      if (typeof mutationObserver !== "undefined") mutationObserver.disconnect();
    } catch {
      // ignore
    }
    try {
      if (typeof intersectionObserver !== "undefined") intersectionObserver.disconnect();
    } catch {
      // ignore
    }
    try {
      if (typeof scrollTimer !== "undefined" && scrollTimer) {
        clearTimeout(scrollTimer);
        scrollTimer = null;
      }
    } catch {
      // ignore
    }
  }

  function markContextInvalidated() {
    if (contextInvalidated) return;
    contextInvalidated = true;

    try {
      if (port) {
        port.onMessage.removeListener(handlePortMessage);
        port.disconnect();
      }
    } catch {
      // ignore
    }
    port = null;

    stopRuntimeActivity();

    for (const [, task] of inFlight) {
      if (task && task.box && task.box.isConnected) setTaskError(task, RELOAD_HINT);
    }
    inFlight.clear();
    activeCount = 0;

    while (pendingQueue.length > 0) {
      const task = pendingQueue.shift();
      if (task && task.box && task.box.isConnected) setTaskError(task, RELOAD_HINT);
    }

    showReloadBanner();
  }

  // Safe wrapper: chrome.runtime.sendMessage throws synchronously (instead of
  // rejecting) once the extension context is invalidated by a reload/update.
  function sendRuntimeMessage(message) {
    if (contextInvalidated) return Promise.reject(new Error(RELOAD_HINT));
    let result;
    try {
      result = chrome.runtime.sendMessage(message);
    } catch (err) {
      if (isContextInvalidatedError(err) || !isExtensionAlive()) {
        markContextInvalidated();
        return Promise.reject(new Error(RELOAD_HINT));
      }
      return Promise.reject(err);
    }
    return Promise.resolve(result).catch((err) => {
      if (isContextInvalidatedError(err)) {
        markContextInvalidated();
        throw new Error(RELOAD_HINT);
      }
      throw err;
    });
  }

  let settings = {
    enabled: true,
    autoTranslate: true,
    apiKey: "",
    endpoint: "",
  };

  let port = null;
  let reqSeq = 0;
  let activeCount = 0;
  let audioCtx = null;
  let activeMcpTools = []; // [{ serverId, serverName, name, description }]
  let toastTimer = null;
  let feedPopover = null;
  let feedPopoverInput = null;
  let feedPopoverTarget = null;
  let feedPopoverListenersBound = false;
  const savedFeedTweetIds = new Set();
  const pendingQueue = [];
  const inFlight = new Map();
  const observedElements = new WeakSet();
  const boundTweetElements = new WeakSet();
  const activeHighlightRanges = new WeakMap(); // tweetEl -> Range

  const supportsHighlights =
    typeof CSS !== "undefined" &&
    CSS.highlights &&
    typeof Highlight === "function";

  function setCssHighlight(name, range) {
    if (!supportsHighlights) return;
    try {
      if (range) {
        CSS.highlights.set(name, new Highlight(range));
      } else {
        CSS.highlights.delete(name);
      }
    } catch {
      // ignore invalid range
    }
  }

  function queryTweetElements() {
    const primary = Array.from(document.querySelectorAll(PRIMARY_TWEET_SELECTOR));
    if (primary.length > 0) return primary;
    return Array.from(document.querySelectorAll(FALLBACK_TWEET_SELECTOR)).filter(
      (el) => !el.closest(".xt-container") && !el.querySelector(PRIMARY_TWEET_SELECTOR)
    );
  }

  function shouldTranslateTweet(rawText) {
    const text = String(rawText || "").replace(/\r\n/g, "\n").trim();
    if (!text || text.length < 2) return false;

    const stripped = text
      .replace(/https?:\/\/\S+/gi, "")
      .replace(/(^|\s)[@#][\w-]+/g, " ")
      .replace(/[\d\s.,:;!?()[\]{}<>/\\|_+=*&^%$#@~`"'—–\-…·•]+/g, "")
      .trim();

    if (!stripped) return false;

    let hanCount = 0;
    let kanaCount = 0;
    let otherLetterCount = 0;
    for (const ch of stripped) {
      const code = ch.codePointAt(0);
      if (code >= 0x3040 && code <= 0x30ff) {
        kanaCount++;
      } else if (code >= 0x4e00 && code <= 0x9fff) {
        hanCount++;
      } else if (/\p{L}/u.test(ch)) {
        otherLetterCount++;
      }
    }

    if (kanaCount > 0) return true;
    if (hanCount >= 4 && hanCount >= otherLetterCount * 0.5) return false;
    if (hanCount > 0 && otherLetterCount < 4) return false;
    return otherLetterCount >= 2;
  }

  function findWordBoundsAtOffset(text, offset) {
    const src = String(text || "");
    if (!src || offset < 0 || offset > src.length) return null;
    const isWordChar = (ch) => /[A-Za-z'’-]/.test(ch);

    let idx = offset;
    if (idx === src.length || !isWordChar(src[idx])) {
      if (idx > 0 && isWordChar(src[idx - 1])) {
        idx -= 1;
      } else {
        return null;
      }
    }

    let start = idx;
    let end = idx + 1;
    while (start > 0 && isWordChar(src[start - 1])) start--;
    while (end < src.length && isWordChar(src[end])) end++;

    while (start < end && !/[A-Za-z]/.test(src[start])) start++;
    while (end > start && !/[A-Za-z]/.test(src[end - 1])) end--;

    const word = src.slice(start, end);
    if (word.length < 2 || !/[A-Za-z]{2}/.test(word)) return null;
    return { word, start, end };
  }

  // Zero-DOM-mutation hit test: find exact English word under (clientX, clientY)
  // inside tweetEl without touching X's React DOM tree.
  function hitTestWordInTweet(tweetEl, clientX, clientY) {
    let textNode = null;
    let offset = 0;

    if (typeof document.caretPositionFromPoint === "function") {
      const pos = document.caretPositionFromPoint(clientX, clientY);
      if (pos && pos.offsetNode) {
        textNode = pos.offsetNode;
        offset = pos.offset;
      }
    } else if (typeof document.caretRangeFromPoint === "function") {
      const range = document.caretRangeFromPoint(clientX, clientY);
      if (range && range.startContainer) {
        textNode = range.startContainer;
        offset = range.startOffset;
      }
    }

    if (!textNode || textNode.nodeType !== Node.TEXT_NODE) return null;
    if (!tweetEl.contains(textNode)) return null;
    // Ignore links & inline controls (@mentions, #hashtags, URLs, "Show more") so native X actions still work
    if (isInteractiveInsideTweet(textNode, tweetEl)) return null;

    const bounds = findWordBoundsAtOffset(textNode.nodeValue || "", offset);
    if (!bounds) return null;

    const wordRange = document.createRange();
    wordRange.setStart(textNode, bounds.start);
    wordRange.setEnd(textNode, bounds.end);

    // Ensure the pointer actually landed on the word's bounding rect (not trailing empty space)
    const rects = wordRange.getClientRects();
    const pad = 3;
    let inside = false;
    for (const r of rects) {
      if (
        clientX >= r.left - pad &&
        clientX <= r.right + pad &&
        clientY >= r.top - pad &&
        clientY <= r.bottom + pad
      ) {
        inside = true;
        break;
      }
    }
    if (!inside) return null;

    return { word: bounds.word, range: wordRange };
  }

  function extractTweetText(el) {
    let out = "";
    const walk = (node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        out += node.nodeValue || "";
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        const tag = node.tagName;
        if (
          tag === "BUTTON" ||
          (node.getAttribute && node.getAttribute("role") === "button") ||
          (node.getAttribute && node.getAttribute("data-testid") === "tweet-text-show-more-link")
        ) {
          return;
        }
        if (tag === "IMG") {
          const alt = node.getAttribute("alt");
          if (alt) out += alt;
        } else if (tag === "BR") {
          out += "\n";
        } else {
          for (const child of node.childNodes) walk(child);
        }
      }
    };
    walk(el);
    return out.replace(/\n{3,}/g, "\n\n").trim();
  }

  // CSP-safe Web Audio MP3 playback using base64 bytes fetched by background.js
  async function playUsAudio(word, btnEl) {
    const origLabel = btnEl.dataset.baseLabel || btnEl.textContent;
    btnEl.dataset.baseLabel = origLabel;
    btnEl.disabled = true;
    btnEl.textContent = "朗读中…";
    try {
      const resp = await sendRuntimeMessage({ type: "fetch-audio", word });
      if (!resp || !resp.ok || !resp.base64) {
        throw new Error((resp && resp.error) || "发音获取失败");
      }
      const bin = atob(resp.base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);

      const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
      if (!audioCtx) audioCtx = new AudioContextCtor();
      if (audioCtx.state === "suspended") await audioCtx.resume();
      const decoded = await audioCtx.decodeAudioData(bytes.buffer.slice(0));
      const src = audioCtx.createBufferSource();
      src.buffer = decoded;
      src.connect(audioCtx.destination);
      src.start(0);
      await new Promise((resolve) => {
        src.onended = resolve;
        setTimeout(resolve, Math.min(8000, Math.ceil(decoded.duration * 1000) + 300));
      });
    } catch {
      try {
        if ("speechSynthesis" in window) {
          const u = new SpeechSynthesisUtterance(word);
          u.lang = "en-US";
          window.speechSynthesis.cancel();
          window.speechSynthesis.speak(u);
        }
      } catch {
        // ignore
      }
    } finally {
      btnEl.disabled = false;
      btnEl.textContent = btnEl.dataset.baseLabel || origLabel;
    }
  }

  function ensurePort() {
    if (port) return port;
    if (contextInvalidated) throw new Error(RELOAD_HINT);
    let newPort;
    try {
      newPort = chrome.runtime.connect({ name: "x-translate-stream" });
    } catch (err) {
      if (isContextInvalidatedError(err) || !isExtensionAlive()) {
        markContextInvalidated();
        throw new Error(RELOAD_HINT);
      }
      throw err;
    }
    port = newPort;
    newPort.onMessage.addListener(handlePortMessage);
    newPort.onDisconnect.addListener(() => {
      if (port === newPort) port = null;
      let reason = "";
      try {
        reason = (chrome.runtime.lastError && chrome.runtime.lastError.message) || "";
      } catch {
        // ignore
      }
      if (contextInvalidated || isContextInvalidatedError(reason) || !isExtensionAlive()) {
        markContextInvalidated();
        return;
      }
      for (const [, task] of inFlight) {
        setTaskError(task, "后台连接已断开，请点重试");
      }
      inFlight.clear();
      activeCount = 0;
      pumpQueue();
    });
    return newPort;
  }

  function setTaskError(task, message) {
    task.transSection.classList.remove("xt-loading", "xt-streaming");
    task.transSection.classList.add("xt-error");
    task.bodyEl.textContent = message;
    task.metaEl.textContent = "翻译失败";
    task.retryBtn.hidden = false;
    task.copyBtn.hidden = true;
  }

  function handlePortMessage(msg) {
    const task = inFlight.get(msg.id);
    if (!task) return;

    if (msg.type === "start") {
      task.fullText = "";
      task.transSection.classList.remove("xt-error");
      task.transSection.classList.add("xt-loading");
      task.bodyEl.textContent = "正在翻译…";
      task.metaEl.textContent = "";
      task.retryBtn.hidden = true;
      task.copyBtn.hidden = true;
      return;
    }

    if (msg.type === "delta") {
      task.fullText += String(msg.text || "");
      task.transSection.classList.remove("xt-loading", "xt-error");
      task.transSection.classList.add("xt-streaming");
      task.bodyEl.textContent = task.fullText;
      task.metaEl.textContent = "翻译中…";
      return;
    }

    if (msg.type === "done") {
      const finalText = String(msg.translation || task.fullText || "").trim();
      task.fullText = finalText;
      task.transSection.classList.remove("xt-loading", "xt-streaming", "xt-error");
      task.bodyEl.textContent = finalText;
      task.metaEl.textContent = msg.cached ? "已缓存" : "";
      task.retryBtn.hidden = false;
      task.copyBtn.hidden = !finalText;
      inFlight.delete(msg.id);
      activeCount = Math.max(0, activeCount - 1);
      pumpQueue();
      return;
    }

    if (msg.type === "error") {
      setTaskError(task, String(msg.error || "翻译失败"));
      inFlight.delete(msg.id);
      activeCount = Math.max(0, activeCount - 1);
      pumpQueue();
    }
  }

  function enqueueTranslation(task, force) {
    if (!task.box.isConnected) return;
    if (contextInvalidated) {
      task.box.hidden = false;
      task.transSection.hidden = false;
      setTaskError(task, RELOAD_HINT);
      return;
    }
    task.force = !!force;
    task.box.hidden = false;
    task.transSection.hidden = false;
    task.transSection.classList.remove("xt-error");
    task.transSection.classList.add("xt-loading");
    task.bodyEl.textContent = "等待翻译…";
    task.retryBtn.hidden = true;
    task.copyBtn.hidden = true;

    if (force) {
      pendingQueue.unshift(task);
    } else {
      pendingQueue.push(task);
    }
    pumpQueue();
  }

  function pumpQueue() {
    if (contextInvalidated) {
      while (pendingQueue.length > 0) {
        const task = pendingQueue.shift();
        if (task && task.box && task.box.isConnected) setTaskError(task, RELOAD_HINT);
      }
      return;
    }
    while (activeCount < MAX_CONCURRENT && pendingQueue.length > 0) {
      const task = pendingQueue.shift();
      if (!task || !task.box.isConnected) continue;
      activeCount++;
      const id = ++reqSeq;
      inFlight.set(id, task);
      try {
        const p = ensurePort();
        p.postMessage({
          type: "translate",
          id,
          text: task.text,
          force: !!task.force,
        });
      } catch (err) {
        if (isContextInvalidatedError(err)) markContextInvalidated();
        inFlight.delete(id);
        activeCount = Math.max(0, activeCount - 1);
        setTaskError(task, errorMessage(err, "无法连接扩展后台"));
      }
    }
  }

  function stopBubble(e) {
    e.stopPropagation();
  }

  function findExistingWrapper(tweetEl) {
    const next = tweetEl.nextElementSibling;
    if (next && next.classList.contains("xt-container")) return next;
    return null;
  }

  function getFeedPostTweetTool() {
    return activeMcpTools.find((t) => t && t.name === "feed_post_tweet") || null;
  }

  function extractTweetIdFromHref(href) {
    const m = /\/status\/(\d+)/.exec(String(href || ""));
    return m ? m[1] : "";
  }

  function extractTweetIdFromArticle(article) {
    if (!article) return "";

    // 1. Outer tweet header timestamp link inside [data-testid="User-Name"]
    const userName = article.querySelector('[data-testid="User-Name"]');
    if (userName) {
      const links = userName.querySelectorAll('a[href*="/status/"]');
      for (const a of links) {
        const id = extractTweetIdFromHref(a.getAttribute("href"));
        if (id) return id;
      }
    }

    // 2. Links containing <time> outside quoted tweet cards
    const allStatusLinks = Array.from(article.querySelectorAll('a[href*="/status/"]'));
    for (const a of allStatusLinks) {
      if (a.closest('[role="link"][tabindex="0"]')) continue;
      if (!a.querySelector("time")) continue;
      const id = extractTweetIdFromHref(a.getAttribute("href"));
      if (id) return id;
    }

    // 3. Any status link outside quoted tweet cards
    for (const a of allStatusLinks) {
      if (a.closest('[role="link"][tabindex="0"]')) continue;
      const id = extractTweetIdFromHref(a.getAttribute("href"));
      if (id) return id;
    }

    // 4. Fallback to current status page URL
    return extractTweetIdFromHref(window.location.pathname);
  }

  function showToast(message, isError) {
    let el = document.querySelector(".xt-toast");
    if (!el) {
      el = document.createElement("div");
      el.className = "xt-toast";
      el.setAttribute("role", "status");
      el.setAttribute("aria-live", "polite");
      (document.body || document.documentElement).appendChild(el);
    }
    el.textContent = String(message || "");
    el.classList.toggle("xt-toast-err", !!isError);
    el.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (el) el.hidden = true;
    }, isError ? 4000 : 2600);
  }

  function removeWrapper(tweetEl) {
    const existing = findExistingWrapper(tweetEl);
    if (existing) {
      if (existing._xtCaretBtn && existing._xtCaretBtn.isConnected) {
        const group = existing._xtCaretBtn.closest(".xt-header-actions");
        existing._xtCaretBtn.remove();
        if (group && group.childElementCount === 0) group.remove();
      }
      existing.remove();
    }
    delete tweetEl.dataset.xtSig;
    delete tweetEl.dataset.xtTriggered;
    tweetEl.classList.remove("xt-word-hover");
  }

  function createFeedIconSvg() {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "16");
    svg.setAttribute("height", "16");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.8");
    svg.setAttribute("stroke-linecap", "square");
    svg.setAttribute("stroke-linejoin", "miter");
    svg.setAttribute("aria-hidden", "true");

    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", "M6 4h12v17l-6-4.5L6 21V4z");
    path.setAttribute("class", "xt-feed-icon-path");
    svg.appendChild(path);
    return svg;
  }

  function createTranslateIconSvg() {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "16");
    svg.setAttribute("height", "16");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.8");
    svg.setAttribute("stroke-linecap", "square");
    svg.setAttribute("stroke-linejoin", "miter");
    svg.setAttribute("aria-hidden", "true");

    const paths = [
      "M4 6h9",
      "M8.5 4v2",
      "M11 6c-.8 3.6-2.9 6.6-6.5 8.5",
      "M6.5 9.5c1.3 1.7 3 3.2 5 4.3",
      "M13.5 19l3.2-8.5L20 19",
      "M14.7 16.2h4.1",
    ];
    for (const d of paths) {
      const p = document.createElementNS(ns, "path");
      p.setAttribute("d", d);
      svg.appendChild(p);
    }
    return svg;
  }

  function findCaretButton(article) {
    // 1. Standard X data-testid
    const byTestId = article.querySelector('[data-testid="caret"]');
    if (byTestId) return byTestId;

    // 2. Aria-label / popup menu button in the tweet header (not inside action bar or quote)
    const userName = article.querySelector('[data-testid="User-Name"]');
    if (userName) {
      let row = userName.parentElement;
      for (let depth = 0; depth < 5 && row && row !== article; depth++) {
        const btns = Array.from(row.querySelectorAll('button, [role="button"]')).filter(
          (b) =>
            !userName.contains(b) &&
            !b.closest(".xt-header-actions") &&
            !b.classList.contains("xt-caret-btn") &&
            !b.classList.contains("xt-feed-btn")
        );
        if (btns.length > 0) {
          // Prefer aria-haspopup="menu" or aria-label="More"/"更多", else rightmost button
          const menuBtn = btns.find(
            (b) =>
              b.getAttribute("aria-haspopup") === "menu" ||
              /^(more|更多)$/i.test(String(b.getAttribute("aria-label") || "").trim())
          );
          return menuBtn || btns[btns.length - 1];
        }
        row = row.parentElement;
      }
    }

    return article.querySelector(
      'button[aria-haspopup="menu"], button[aria-label="More"], button[aria-label="更多"]'
    );
  }

  function findHeaderActionsGroup(article) {
    const groups = article.querySelectorAll(".xt-header-actions");
    for (const g of groups) {
      if (g._xtOwnerArticle === article) return g;
    }
    return null;
  }

  function ensureHeaderActionsGroup(article) {
    const existing = findHeaderActionsGroup(article);
    if (existing && existing.isConnected) return existing;

    const caretBtn = findCaretButton(article);
    if (!caretBtn || !caretBtn.parentElement) return null;

    const group = document.createElement("span");
    group.className = "xt-header-actions";
    group._xtOwnerArticle = article;

    // Walk up from caretBtn until we find the horizontal flex row so the icons
    // always sit directly to the LEFT of `•••` (never stacked vertically above it).
    let slot = caretBtn;
    for (let depth = 0; depth < 4 && slot.parentElement && slot.parentElement !== article; depth++) {
      const style = window.getComputedStyle(slot.parentElement);
      const isRow =
        (style.display === "flex" || style.display === "inline-flex") &&
        style.flexDirection === "row";
      if (isRow) {
        slot.insertAdjacentElement("beforebegin", group);
        return group;
      }
      slot = slot.parentElement;
    }

    // Fallback: insert right before caretBtn
    caretBtn.insertAdjacentElement("beforebegin", group);
    return group;
  }

  function injectCaretButton(tweetEl, onToggle) {
    const article = tweetEl.closest("article");
    if (!article) return null;
    // Only bind the header button to the primary (outer) tweet text in this article
    const primaryTexts = article.querySelectorAll(PRIMARY_TWEET_SELECTOR);
    if (primaryTexts.length > 0 && primaryTexts[0] !== tweetEl) return null;

    const existingGroup = findHeaderActionsGroup(article);
    if (existingGroup && existingGroup.querySelector(".xt-caret-btn:not(.xt-feed-btn)")) {
      return null;
    }

    const group = ensureHeaderActionsGroup(article);
    if (!group) return null;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "xt-caret-btn";
    btn.title = "翻译推文 / 隐藏译文";
    btn.setAttribute("aria-label", "翻译推文");
    btn.appendChild(createTranslateIconSvg());
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      onToggle();
    });

    group.appendChild(btn);
    return btn;
  }

  function closeFeedPopover() {
    if (feedPopover) feedPopover.hidden = true;
    feedPopoverTarget = null;
  }

  function submitFeedSave(target, rawComment) {
    if (!target || !target.tweetId || !target.serverId) return;
    const args = { tweetId: target.tweetId };
    const comment = String(rawComment || "").trim();
    if (comment) {
      args.user_comment = comment;
    }

    // Fire-and-forget: mark saved immediately without waiting for MCP response
    savedFeedTweetIds.add(target.tweetId);
    if (target.btn) {
      target.btn.classList.add("xt-feed-saved");
      target.btn.classList.remove("xt-feed-error", "xt-feed-loading");
      target.btn.title = "已发送到 Feed（再次点击可重发）";
    }
    showToast(comment ? "✓ 已带留言发送到 Feed" : "✓ 已发送到 Feed", false);

    sendRuntimeMessage({
      type: "mcp-call-tool-direct",
      serverId: target.serverId,
      toolName: "feed_post_tweet",
      args,
      fireAndForget: true,
    }).catch((err) => {
      if (target.btn) {
        target.btn.classList.add("xt-feed-error");
        target.btn.title = "发送失败，点击重试";
      }
      showToast(`✕ 发送失败：${errorMessage(err, "后台连接失败")}`, true);
    });
  }

  function ensureFeedPopover() {
    if (feedPopover && feedPopover.isConnected) return feedPopover;

    const pop = document.createElement("div");
    pop.className = "xt-feed-popover";
    pop.setAttribute("role", "dialog");
    pop.setAttribute("aria-label", "收藏推文到 Feed");
    pop.hidden = true;

    const head = document.createElement("div");
    head.className = "xt-feed-popover-head";

    const label = document.createElement("span");
    label.className = "xt-sec-label";
    label.textContent = "SAVE TO FEED";
    head.appendChild(label);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "xt-action-btn";
    closeBtn.textContent = "×";
    closeBtn.title = "关闭 (Esc)";
    closeBtn.setAttribute("aria-label", "关闭");
    closeBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      closeFeedPopover();
    });
    head.appendChild(closeBtn);
    pop.appendChild(head);

    const textarea = document.createElement("textarea");
    textarea.className = "xt-feed-popover-input";
    textarea.rows = 3;
    textarea.placeholder = "写下你的观点或想问 AI 的问题（可选）…";
    pop.appendChild(textarea);

    const footer = document.createElement("div");
    footer.className = "xt-feed-popover-footer";

    const hint = document.createElement("span");
    hint.className = "xt-feed-popover-hint";
    hint.textContent = "Enter 保存 · Shift+Enter 换行";
    footer.appendChild(hint);

    const actions = document.createElement("span");
    actions.className = "xt-actions";

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "xt-action-btn";
    cancelBtn.textContent = "取消";
    cancelBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      closeFeedPopover();
    });

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "xt-feed-save-btn";
    saveBtn.textContent = "保存";
    saveBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const target = feedPopoverTarget;
      const val = textarea.value;
      closeFeedPopover();
      submitFeedSave(target, val);
    });

    actions.appendChild(cancelBtn);
    actions.appendChild(saveBtn);
    footer.appendChild(actions);
    pop.appendChild(footer);

    // Isolate events so X.com hotkeys and outside-click handlers never interfere
    for (const evt of ["click", "mousedown", "keydown", "keypress", "keyup"]) {
      pop.addEventListener(evt, (e) => {
        e.stopPropagation();
      });
    }

    textarea.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeFeedPopover();
        return;
      }
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        const target = feedPopoverTarget;
        const val = textarea.value;
        closeFeedPopover();
        submitFeedSave(target, val);
        return;
      }
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        const target = feedPopoverTarget;
        const val = textarea.value;
        closeFeedPopover();
        submitFeedSave(target, val);
      }
    });

    (document.body || document.documentElement).appendChild(pop);
    feedPopover = pop;
    feedPopoverInput = textarea;

    if (!feedPopoverListenersBound) {
      feedPopoverListenersBound = true;
      document.addEventListener(
        "mousedown",
        (e) => {
          if (!feedPopover || feedPopover.hidden) return;
          if (feedPopover.contains(e.target)) return;
          if (feedPopoverTarget && feedPopoverTarget.btn && feedPopoverTarget.btn.contains(e.target)) {
            return;
          }
          closeFeedPopover();
        },
        true
      );
      document.addEventListener(
        "keydown",
        (e) => {
          if (e.key === "Escape" && feedPopover && !feedPopover.hidden) {
            e.preventDefault();
            closeFeedPopover();
          }
        },
        true
      );
    }

    return pop;
  }

  function openFeedPopover(btn, tweetId, serverId) {
    if (feedPopover && !feedPopover.hidden && feedPopoverTarget && feedPopoverTarget.btn === btn) {
      closeFeedPopover();
      return;
    }
    const pop = ensureFeedPopover();
    feedPopoverTarget = { btn, tweetId, serverId };
    feedPopoverInput.value = "";
    pop.hidden = false;

    const rect = btn.getBoundingClientRect();
    const popRect = pop.getBoundingClientRect();
    const popWidth = popRect.width || 300;
    const popHeight = popRect.height || 140;
    const margin = 12;

    let left = rect.right - popWidth;
    if (left < margin) left = margin;
    if (left + popWidth > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - popWidth - margin);
    }

    let top = rect.bottom + 6;
    if (top + popHeight > window.innerHeight - margin) {
      const above = rect.top - popHeight - 6;
      top = above >= margin ? above : Math.max(margin, window.innerHeight - popHeight - margin);
    }

    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
    feedPopoverInput.focus();
  }

  function syncFeedButtonOnArticle(article) {
    if (!article || !article.isConnected) return;
    const feedTool = getFeedPostTweetTool();

    let existingBtn = null;
    for (const candidate of article.querySelectorAll(".xt-feed-btn")) {
      if (candidate._xtOwnerArticle === article) {
        existingBtn = candidate;
        break;
      }
    }

    if (!settings.enabled || !feedTool) {
      if (existingBtn) {
        const group = existingBtn.closest(".xt-header-actions");
        existingBtn.remove();
        if (group && group.childElementCount === 0) group.remove();
      }
      return;
    }

    const tweetId = extractTweetIdFromArticle(article);
    if (!tweetId) return;

    let btn = existingBtn;
    if (!btn) {
      const group = ensureHeaderActionsGroup(article);
      if (!group) return;

      btn = document.createElement("button");
      btn.type = "button";
      btn.className = "xt-caret-btn xt-feed-btn";
      btn.title = "收藏推文到 Feed (feed_post_tweet)";
      btn.setAttribute("aria-label", "收藏推文到 Feed");
      btn._xtOwnerArticle = article;
      btn.appendChild(createFeedIconSvg());
      let lastClickAt = 0;
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const now = Date.now();
        if (now - lastClickAt < 800) return;
        lastClickAt = now;

        const currentTool = getFeedPostTweetTool();
        if (!currentTool) {
          showToast("✕ 未找到已启用的 feed_post_tweet MCP 工具", true);
          return;
        }
        const currentTweetId = extractTweetIdFromArticle(article) || tweetId;
        if (!currentTweetId) {
          showToast("✕ 未能识别该推文 ID", true);
          return;
        }

        openFeedPopover(btn, currentTweetId, currentTool.serverId);
      });

      group.insertBefore(btn, group.firstChild);
    }

    const isSaved = savedFeedTweetIds.has(tweetId);
    btn.classList.toggle("xt-feed-saved", isSaved);
    if (!btn.classList.contains("xt-feed-error")) {
      btn.title = isSaved ? "已发送到 Feed（再次点击可重发）" : "收藏推文到 Feed (feed_post_tweet)";
    }
  }

  function renderDetailBody(detailBodyEl, data, cached) {
    while (detailBodyEl.firstChild) detailBodyEl.firstChild.remove();

    const topRow = document.createElement("div");
    topRow.className = "xt-detail-head";

    const wordEl = document.createElement("span");
    wordEl.className = "xt-detail-word";
    wordEl.textContent = data.word || "";
    topRow.appendChild(wordEl);

    if (data.word) {
      const audioBtn = document.createElement("button");
      audioBtn.type = "button";
      audioBtn.className = "xt-audio-btn";
      const label = data.phonetic_us ? `▸ US ${data.phonetic_us}` : "▸ 美式发音";
      audioBtn.textContent = label;
      audioBtn.dataset.baseLabel = label;
      audioBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        playUsAudio(data.word, audioBtn);
      });
      topRow.appendChild(audioBtn);

      sendRuntimeMessage({ type: "fetch-audio", word: data.word }).catch(() => {});
    }

    if (cached) {
      const badge = document.createElement("span");
      badge.className = "xt-detail-badge";
      badge.textContent = "缓存";
      topRow.appendChild(badge);
    }

    detailBodyEl.appendChild(topRow);

    if (data.context_meaning) {
      const ctxRow = document.createElement("div");
      ctxRow.className = "xt-detail-ctx";

      const ctxTag = document.createElement("span");
      ctxTag.className = "xt-detail-ctx-tag";
      ctxTag.textContent = "本句含义";
      ctxRow.appendChild(ctxTag);

      const ctxText = document.createElement("span");
      ctxText.textContent = data.context_meaning;
      ctxRow.appendChild(ctxText);

      detailBodyEl.appendChild(ctxRow);
    }

    if (Array.isArray(data.definitions) && data.definitions.length > 0) {
      const defsWrap = document.createElement("div");
      defsWrap.className = "xt-detail-defs";
      for (const item of data.definitions) {
        const row = document.createElement("div");
        row.className = "xt-detail-def-row";
        if (item.pos) {
          const pos = document.createElement("span");
          pos.className = "xt-detail-pos";
          pos.textContent = item.pos;
          row.appendChild(pos);
        }
        const meaning = document.createElement("span");
        meaning.className = "xt-detail-meaning";
        meaning.textContent = item.meaning || "";
        row.appendChild(meaning);
        defsWrap.appendChild(row);
      }
      detailBodyEl.appendChild(defsWrap);
    }

    if (data.forms) {
      const formsRow = document.createElement("div");
      formsRow.className = "xt-detail-forms";
      formsRow.textContent = `词形：${data.forms}`;
      detailBodyEl.appendChild(formsRow);
    }
  }

  function bindDirectWordClickOnTweet(tweetEl) {
    if (boundTweetElements.has(tweetEl)) return;
    boundTweetElements.add(tweetEl);

    tweetEl.addEventListener("mousemove", (e) => {
      if (!settings.enabled) {
        tweetEl.classList.remove("xt-word-hover");
        return;
      }
      const wrapper = findExistingWrapper(tweetEl);
      if (!wrapper) {
        tweetEl.classList.remove("xt-word-hover");
        return;
      }
      const hit = hitTestWordInTweet(tweetEl, e.clientX, e.clientY);
      if (hit) {
        tweetEl.classList.add("xt-word-hover");
        setCssHighlight("xt-hover-word", hit.range);
      } else {
        tweetEl.classList.remove("xt-word-hover");
        setCssHighlight("xt-hover-word", null);
      }
    });

    tweetEl.addEventListener("mouseleave", () => {
      tweetEl.classList.remove("xt-word-hover");
      setCssHighlight("xt-hover-word", null);
    });

    tweetEl.addEventListener(
      "click",
      (e) => {
        if (!settings.enabled) return;
        // Let normal link/button clicks ("Show more") or drag text selections pass through untouched
        if (isInteractiveInsideTweet(e.target, tweetEl)) return;
        const sel = window.getSelection();
        if (sel && sel.toString().trim().length > 0) return;

        const wrapper = findExistingWrapper(tweetEl);
        if (!wrapper || typeof wrapper._xtOpenWordDetail !== "function") return;

        const hit = hitTestWordInTweet(tweetEl, e.clientX, e.clientY);
        if (!hit) return;

        e.preventDefault();
        e.stopPropagation();
        wrapper._xtOpenWordDetail(hit.word, hit.range);
      },
      true
    );
  }

  function buildTweetUi(tweetEl, text) {
    const wrapper = document.createElement("div");
    wrapper.className = "xt-container";
    wrapper.addEventListener("click", stopBubble);

    // Fallback compact icon button (only used if tweet has no header `...` caret, e.g. quote tweets)
    const triggerBtn = document.createElement("button");
    triggerBtn.type = "button";
    triggerBtn.className = "xt-trigger-btn";
    triggerBtn.title = "翻译推文";
    triggerBtn.setAttribute("aria-label", "翻译推文");
    triggerBtn.appendChild(createTranslateIconSvg());
    triggerBtn.hidden = true;
    wrapper.appendChild(triggerBtn);

    // Clean 2-part card: Translation + expandable Word Detail (triggered by clicking words in original tweet)
    const box = document.createElement("div");
    box.className = "xt-box";
    box.hidden = true;

    // ── Translation Area ──────────────────────────────────────────────────
    const transSection = document.createElement("div");
    transSection.className = "xt-section xt-sec-trans";

    const bodyEl = document.createElement("div");
    bodyEl.className = "xt-body";
    transSection.appendChild(bodyEl);

    const footer = document.createElement("div");
    footer.className = "xt-footer";

    const metaEl = document.createElement("span");
    metaEl.className = "xt-meta";
    footer.appendChild(metaEl);

    const actions = document.createElement("span");
    actions.className = "xt-actions";

    const mcpTransBtn = document.createElement("button");
    mcpTransBtn.type = "button";
    mcpTransBtn.className = "xt-action-btn xt-mcp-btn";
    mcpTransBtn.textContent = "MCP";
    mcpTransBtn.title = "使用 MCP Tools 处理此推文";
    mcpTransBtn.hidden = activeMcpTools.length === 0;

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "xt-action-btn";
    copyBtn.textContent = "复制";
    copyBtn.hidden = true;

    const retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "xt-action-btn";
    retryBtn.textContent = "重译";
    retryBtn.hidden = true;

    const hideBtn = document.createElement("button");
    hideBtn.type = "button";
    hideBtn.className = "xt-action-btn";
    hideBtn.textContent = "隐藏";

    actions.appendChild(mcpTransBtn);
    actions.appendChild(copyBtn);
    actions.appendChild(retryBtn);
    actions.appendChild(hideBtn);
    footer.appendChild(actions);
    transSection.appendChild(footer);

    // ── Word Detail Area (opens when clicking any word in the original tweet) ──
    const detailSection = document.createElement("div");
    detailSection.className = "xt-section xt-sec-detail";
    detailSection.hidden = true;

    const detailHeader = document.createElement("div");
    detailHeader.className = "xt-detail-bar";

    const detailLabel = document.createElement("span");
    detailLabel.className = "xt-sec-label";
    detailLabel.textContent = "WORD DETAIL";
    detailHeader.appendChild(detailLabel);

    const detailActions = document.createElement("span");
    detailActions.className = "xt-actions";

    const mcpDetailBtn = document.createElement("button");
    mcpDetailBtn.type = "button";
    mcpDetailBtn.className = "xt-action-btn xt-mcp-btn";
    mcpDetailBtn.textContent = "MCP";
    mcpDetailBtn.title = "使用 MCP Tools 处理此单词";
    mcpDetailBtn.hidden = activeMcpTools.length === 0;

    const detailCloseBtn = document.createElement("button");
    detailCloseBtn.type = "button";
    detailCloseBtn.className = "xt-action-btn";
    detailCloseBtn.textContent = "收起";

    detailActions.appendChild(mcpDetailBtn);
    detailActions.appendChild(detailCloseBtn);
    detailHeader.appendChild(detailActions);
    detailSection.appendChild(detailHeader);

    const detailBody = document.createElement("div");
    detailBody.className = "xt-detail-body";
    detailSection.appendChild(detailBody);

    // ── MCP Tools Panel (opened explicitly on user click) ─────────────────
    const mcpSection = document.createElement("div");
    mcpSection.className = "xt-section xt-sec-mcp";
    mcpSection.hidden = true;

    const mcpHeader = document.createElement("div");
    mcpHeader.className = "xt-detail-bar";

    const mcpLabel = document.createElement("span");
    mcpLabel.className = "xt-sec-label";
    mcpLabel.textContent = "MCP TOOLS";
    mcpHeader.appendChild(mcpLabel);

    const mcpCloseBtn = document.createElement("button");
    mcpCloseBtn.type = "button";
    mcpCloseBtn.className = "xt-action-btn";
    mcpCloseBtn.textContent = "收起";
    mcpHeader.appendChild(mcpCloseBtn);
    mcpSection.appendChild(mcpHeader);

    const mcpToolsRow = document.createElement("div");
    mcpToolsRow.className = "xt-mcp-tools";
    mcpSection.appendChild(mcpToolsRow);

    const mcpForm = document.createElement("form");
    mcpForm.className = "xt-mcp-form";
    const mcpInput = document.createElement("input");
    mcpInput.type = "text";
    mcpInput.className = "xt-mcp-input";
    mcpInput.placeholder = "让 AI 调用 MCP 处理…";
    const mcpRunBtn = document.createElement("button");
    mcpRunBtn.type = "submit";
    mcpRunBtn.className = "xt-mcp-run-btn";
    mcpRunBtn.textContent = "执行";
    mcpForm.appendChild(mcpInput);
    mcpForm.appendChild(mcpRunBtn);
    mcpSection.appendChild(mcpForm);

    const mcpResultBox = document.createElement("div");
    mcpResultBox.className = "xt-mcp-result";
    mcpResultBox.hidden = true;

    const mcpBadgesRow = document.createElement("div");
    mcpBadgesRow.className = "xt-mcp-badges";
    mcpResultBox.appendChild(mcpBadgesRow);

    const mcpResultText = document.createElement("div");
    mcpResultText.className = "xt-mcp-result-text";
    mcpResultBox.appendChild(mcpResultText);

    const mcpResultFooter = document.createElement("div");
    mcpResultFooter.className = "xt-footer";
    const mcpResultMeta = document.createElement("span");
    mcpResultMeta.className = "xt-meta";
    const mcpResultActions = document.createElement("span");
    mcpResultActions.className = "xt-actions";
    const mcpCopyBtn = document.createElement("button");
    mcpCopyBtn.type = "button";
    mcpCopyBtn.className = "xt-action-btn";
    mcpCopyBtn.textContent = "复制";
    mcpCopyBtn.hidden = true;
    mcpResultActions.appendChild(mcpCopyBtn);
    mcpResultFooter.appendChild(mcpResultMeta);
    mcpResultFooter.appendChild(mcpResultActions);
    mcpResultBox.appendChild(mcpResultFooter);
    mcpSection.appendChild(mcpResultBox);

    let activeWordKey = "";
    let lastWordDetailData = null;
    let detailRequestSeq = 0;
    let mcpRequestSeq = 0;
    let mcpLastOutput = "";
    let mcpContextMode = "tweet"; // "tweet" | "word"

    const buildMcpContext = () => {
      const tweetId = extractTweetIdFromArticle(tweetEl.closest("article"));
      return {
        tweetId,
        tweetUrl: tweetId ? `https://x.com/i/web/status/${tweetId}` : "",
        tweetText: text,
        translation: task.fullText || "",
        wordDetail: mcpContextMode === "word" && lastWordDetailData ? lastWordDetailData : null,
      };
    };

    const renderMcpChips = () => {
      while (mcpToolsRow.firstChild) mcpToolsRow.firstChild.remove();
      for (const t of activeMcpTools) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "xt-mcp-chip";
        chip.textContent = t.name;
        chip.title = `${t.serverName}${t.description ? `: ${t.description}` : ""}`;
        chip.addEventListener("click", async (e) => {
          e.preventDefault();
          e.stopPropagation();
          const mySeq = ++mcpRequestSeq;
          mcpResultBox.hidden = false;
          mcpResultBox.classList.remove("xt-mcp-err");
          while (mcpBadgesRow.firstChild) mcpBadgesRow.firstChild.remove();
          mcpResultText.textContent = `正在调用 ${t.serverName} · ${t.name}…`;
          mcpResultMeta.textContent = "";
          mcpCopyBtn.hidden = true;
          mcpLastOutput = "";
          try {
            const resp = await sendRuntimeMessage({
              type: "mcp-run-tool",
              serverId: t.serverId,
              toolName: t.name,
              context: buildMcpContext(),
            });
            if (mySeq !== mcpRequestSeq || !mcpSection.isConnected) return;
            const badge = document.createElement("span");
            badge.className = `xt-mcp-badge${resp && resp.ok ? "" : " err"}`;
            badge.textContent = `${t.serverName}:${t.name}`;
            mcpBadgesRow.appendChild(badge);
            if (resp && resp.ok) {
              mcpLastOutput = String(resp.resultText || "OK");
              mcpResultText.textContent = mcpLastOutput;
              mcpResultMeta.textContent = "完成";
              mcpCopyBtn.hidden = !mcpLastOutput;
            } else {
              mcpResultBox.classList.add("xt-mcp-err");
              mcpResultText.textContent = String((resp && (resp.error || resp.resultText)) || "调用失败");
              mcpResultMeta.textContent = "失败";
            }
          } catch (err) {
            if (mySeq !== mcpRequestSeq || !mcpSection.isConnected) return;
            mcpResultBox.classList.add("xt-mcp-err");
            mcpResultText.textContent = errorMessage(err, "MCP 调用失败");
            mcpResultMeta.textContent = "失败";
          }
        });
        mcpToolsRow.appendChild(chip);
      }
      mcpTransBtn.hidden = activeMcpTools.length === 0;
      mcpDetailBtn.hidden = activeMcpTools.length === 0;
      if (activeMcpTools.length === 0 && !mcpSection.hidden) {
        mcpSection.hidden = true;
        if (transSection.hidden && detailSection.hidden) box.hidden = true;
      }
    };

    const toggleMcpPanel = (mode) => {
      if (activeMcpTools.length === 0) return;
      if (!mcpSection.hidden && mcpContextMode === mode) {
        mcpSection.hidden = true;
        if (transSection.hidden && detailSection.hidden) box.hidden = true;
        return;
      }
      mcpContextMode = mode;
      mcpLabel.textContent = mode === "word" && lastWordDetailData
        ? `MCP TOOLS · ${lastWordDetailData.word || ""}`
        : "MCP TOOLS";
      box.hidden = false;
      mcpSection.hidden = false;
      renderMcpChips();
      mcpInput.focus();
    };

    mcpTransBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleMcpPanel("tweet");
    });

    mcpDetailBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleMcpPanel("word");
    });

    mcpCloseBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      mcpSection.hidden = true;
      if (transSection.hidden && detailSection.hidden) box.hidden = true;
    });

    mcpCopyBtn.addEventListener("click", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!mcpLastOutput) return;
      try {
        await navigator.clipboard.writeText(mcpLastOutput);
        mcpCopyBtn.textContent = "已复制";
        setTimeout(() => {
          mcpCopyBtn.textContent = "复制";
        }, 1200);
      } catch {
        // ignore
      }
    });

    mcpForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const prompt = mcpInput.value.trim();
      if (!prompt) return;
      const mySeq = ++mcpRequestSeq;
      mcpRunBtn.disabled = true;
      mcpResultBox.hidden = false;
      mcpResultBox.classList.remove("xt-mcp-err");
      while (mcpBadgesRow.firstChild) mcpBadgesRow.firstChild.remove();
      mcpResultText.textContent = "正在通过 AI 调用 MCP Tools…";
      mcpResultMeta.textContent = "";
      mcpCopyBtn.hidden = true;
      mcpLastOutput = "";
      try {
        const resp = await sendRuntimeMessage({
          type: "mcp-run-prompt",
          prompt,
          context: buildMcpContext(),
        });
        if (mySeq !== mcpRequestSeq || !mcpSection.isConnected) return;
        if (resp && resp.ok) {
          for (const tc of Array.isArray(resp.toolCalls) ? resp.toolCalls : []) {
            const badge = document.createElement("span");
            badge.className = `xt-mcp-badge${tc.ok ? "" : " err"}`;
            badge.textContent = `${tc.serverName}:${tc.toolName}`;
            if (tc.preview) badge.title = tc.preview;
            mcpBadgesRow.appendChild(badge);
          }
          mcpLastOutput = String(resp.answer || "已完成。");
          mcpResultText.textContent = mcpLastOutput;
          mcpResultMeta.textContent = "完成";
          mcpCopyBtn.hidden = !mcpLastOutput;
        } else {
          mcpResultBox.classList.add("xt-mcp-err");
          mcpResultText.textContent = String((resp && resp.error) || "执行失败");
          mcpResultMeta.textContent = "失败";
        }
      } catch (err) {
        if (mySeq !== mcpRequestSeq || !mcpSection.isConnected) return;
        mcpResultBox.classList.add("xt-mcp-err");
        mcpResultText.textContent = errorMessage(err, "执行失败");
        mcpResultMeta.textContent = "失败";
      } finally {
        mcpRunBtn.disabled = false;
      }
    });

    const closeDetail = () => {
      detailSection.hidden = true;
      activeWordKey = "";
      lastWordDetailData = null;
      activeHighlightRanges.delete(tweetEl);
      setCssHighlight("xt-active-word", null);
      if (transSection.hidden && mcpSection.hidden) {
        box.hidden = true;
      }
    };

    detailCloseBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      closeDetail();
    });

    const openWordDetail = async (word, range) => {
      const normalizedKey = word.toLowerCase();
      if (!detailSection.hidden && activeWordKey === normalizedKey) {
        closeDetail();
        return;
      }

      activeWordKey = normalizedKey;
      if (range) {
        activeHighlightRanges.set(tweetEl, range);
        setCssHighlight("xt-active-word", range);
      }

      const mySeq = ++detailRequestSeq;
      box.hidden = false;
      // If user clicked a word while in manual mode (translation not yet triggered),
      // keep transSection hidden so only Detail opens unless translation is already visible.
      if (tweetEl.dataset.xtTriggered !== "1") {
        transSection.hidden = true;
      }
      detailSection.hidden = false;
      detailSection.classList.remove("xt-error");
      while (detailBody.firstChild) detailBody.firstChild.remove();
      const loading = document.createElement("div");
      loading.className = "xt-detail-loading";
      loading.textContent = `正在查询 "${word}"…`;
      detailBody.appendChild(loading);

      try {
        const resp = await sendRuntimeMessage({
          type: "lookup-word",
          word,
          context: text,
          force: false,
        });
        if (mySeq !== detailRequestSeq || !detailSection.isConnected) return;
        if (resp && resp.ok && resp.data) {
          lastWordDetailData = resp.data;
          renderDetailBody(detailBody, resp.data, !!resp.cached);
        } else {
          detailSection.classList.add("xt-error");
          while (detailBody.firstChild) detailBody.firstChild.remove();
          const errEl = document.createElement("div");
          errEl.className = "xt-detail-err";
          errEl.textContent = (resp && resp.error) || "查询失败";
          detailBody.appendChild(errEl);
        }
      } catch (err) {
        if (mySeq !== detailRequestSeq || !detailSection.isConnected) return;
        detailSection.classList.add("xt-error");
        while (detailBody.firstChild) detailBody.firstChild.remove();
        const errEl = document.createElement("div");
        errEl.className = "xt-detail-err";
        errEl.textContent = errorMessage(err, "查询失败");
        detailBody.appendChild(errEl);
      }
    };

    box.appendChild(transSection);
    box.appendChild(detailSection);
    box.appendChild(mcpSection);
    wrapper.appendChild(box);

    const task = {
      box,
      transSection,
      bodyEl,
      metaEl,
      retryBtn,
      copyBtn,
      text,
      fullText: "",
    };

    let caretBtn = null;

    const syncButtons = () => {
      const transVisible = !box.hidden && !transSection.hidden;
      if (caretBtn) {
        caretBtn.classList.toggle("xt-caret-active", transVisible);
        triggerBtn.hidden = true;
      } else {
        triggerBtn.hidden = transVisible || settings.autoTranslate;
      }
    };

    const startTranslate = (force) => {
      tweetEl.dataset.xtTriggered = "1";
      enqueueTranslation(task, force);
      syncButtons();
    };

    const toggleTranslation = () => {
      const transVisible = !box.hidden && !transSection.hidden;
      if (transVisible) {
        transSection.hidden = true;
        if (detailSection.hidden && mcpSection.hidden) box.hidden = true;
        syncButtons();
        return;
      }
      if (tweetEl.dataset.xtTriggered === "1" && task.fullText) {
        box.hidden = false;
        transSection.hidden = false;
        syncButtons();
        return;
      }
      startTranslate(false);
    };

    caretBtn = injectCaretButton(tweetEl, toggleTranslation);

    triggerBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleTranslation();
    });

    retryBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      startTranslate(true);
    });

    copyBtn.addEventListener("click", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!task.fullText) return;
      try {
        await navigator.clipboard.writeText(task.fullText);
        copyBtn.textContent = "已复制";
        setTimeout(() => {
          copyBtn.textContent = "复制";
        }, 1200);
      } catch {
        // ignore
      }
    });

    hideBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      transSection.hidden = true;
      if (detailSection.hidden && mcpSection.hidden) box.hidden = true;
      syncButtons();
    });

    wrapper._xtStart = startTranslate;
    wrapper._xtOpenWordDetail = openWordDetail;
    wrapper._xtSyncButtons = syncButtons;
    wrapper._xtSyncMcp = renderMcpChips;
    wrapper._xtCaretBtn = caretBtn;
    wrapper._xtTriggerBtn = triggerBtn;
    wrapper._xtBox = box;

    renderMcpChips();
    tweetEl.insertAdjacentElement("afterend", wrapper);
    bindDirectWordClickOnTweet(tweetEl);
    syncButtons();
    return wrapper;
  }

  function isNearViewport(el) {
    try {
      const rect = el.getBoundingClientRect();
      return (
        rect.width > 0 &&
        rect.height > 0 &&
        rect.top < window.innerHeight + 180 &&
        rect.bottom > -120
      );
    } catch {
      return false;
    }
  }

  function processTweetElement(tweetEl) {
    if (contextInvalidated) return;
    if (!settings.enabled) {
      removeWrapper(tweetEl);
      return;
    }
    if (!tweetEl || !tweetEl.isConnected) return;

    const text = extractTweetText(tweetEl);
    const sig = `${text.length}:${text.slice(0, 48)}:${text.slice(-24)}`;
    if (tweetEl.dataset.xtSig === sig) {
      const existing = findExistingWrapper(tweetEl);
      if (existing) {
        bindDirectWordClickOnTweet(tweetEl);
        if (tweetEl.dataset.xtTriggered !== "1") {
          if (settings.autoTranslate) {
            if (isNearViewport(tweetEl)) {
              existing._xtStart(false);
            } else {
              intersectionObserver.observe(tweetEl);
            }
          }
        }
        if (typeof existing._xtSyncButtons === "function") existing._xtSyncButtons();
        return;
      }
    }

    removeWrapper(tweetEl);
    if (!shouldTranslateTweet(text)) {
      tweetEl.dataset.xtSig = sig;
      return;
    }

    tweetEl.dataset.xtSig = sig;
    const wrapper = buildTweetUi(tweetEl, text);
    if (settings.autoTranslate) {
      if (!observedElements.has(tweetEl)) {
        observedElements.add(tweetEl);
      }
      if (isNearViewport(tweetEl)) {
        wrapper._xtStart(false);
      } else {
        intersectionObserver.observe(tweetEl);
      }
    }
    if (typeof wrapper._xtSyncButtons === "function") wrapper._xtSyncButtons();
  }

  const intersectionObserver = new IntersectionObserver(
    (entries) => {
      if (!settings.enabled || !settings.autoTranslate) return;
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const tweetEl = entry.target;
        intersectionObserver.unobserve(tweetEl);
        if (tweetEl.dataset.xtTriggered === "1") continue;
        const wrapper = findExistingWrapper(tweetEl);
        if (wrapper && typeof wrapper._xtStart === "function") {
          wrapper._xtStart(false);
        }
      }
    },
    { rootMargin: "180px 0px" }
  );

  let scanScheduled = false;
  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    requestAnimationFrame(() => {
      scanScheduled = false;
      if (contextInvalidated) return;
      try {
        const tweets = queryTweetElements();
        for (const el of tweets) {
          processTweetElement(el);
        }
        const articles = document.querySelectorAll("article");
        for (const article of articles) {
          syncFeedButtonOnArticle(article);
        }
      } catch (err) {
        window.__xtLastError = String(err?.message || err);
      }
    });
  }

  let scrollTimer = null;
  window.addEventListener(
    "scroll",
    () => {
      if (scrollTimer) clearTimeout(scrollTimer);
      scrollTimer = setTimeout(scheduleScan, 180);
    },
    { passive: true }
  );

  const mutationObserver = new MutationObserver(() => {
    scheduleScan();
  });

  async function refreshActiveMcpTools() {
    if (contextInvalidated) return;
    try {
      const resp = await sendRuntimeMessage({ type: "mcp-list-active-tools" });
      if (resp && resp.ok && Array.isArray(resp.tools)) {
        activeMcpTools = resp.tools;
      } else {
        activeMcpTools = [];
      }
    } catch {
      activeMcpTools = [];
    }
    if (contextInvalidated) return;
    document.querySelectorAll(".xt-container").forEach((el) => {
      if (typeof el._xtSyncMcp === "function") el._xtSyncMcp();
    });
    document.querySelectorAll("article").forEach((article) => {
      syncFeedButtonOnArticle(article);
    });
  }

  function applySettings(next) {
    if (contextInvalidated) return;
    const prevKey = settings.apiKey;
    const prevModel = settings.model;
    const prevEndpoint = settings.endpoint;
    settings = { ...settings, ...(next || {}) };
    refreshActiveMcpTools();
    if (!settings.enabled) {
      setCssHighlight("xt-hover-word", null);
      setCssHighlight("xt-active-word", null);
      closeFeedPopover();
      document.querySelectorAll(".xt-feed-popover").forEach((el) => el.remove());
      feedPopover = null;
      feedPopoverInput = null;
      document.querySelectorAll(".xt-header-actions").forEach((el) => el.remove());
      document.querySelectorAll(".xt-feed-btn").forEach((el) => el.remove());
      document.querySelectorAll(".xt-caret-btn").forEach((el) => el.remove());
      document.querySelectorAll(".xt-toast").forEach((el) => el.remove());
      document.querySelectorAll(".xt-container").forEach((el) => el.remove());
      for (const el of queryTweetElements()) {
        delete el.dataset.xtSig;
        delete el.dataset.xtTriggered;
        el.classList.remove("xt-word-hover");
      }
      return;
    }

    const credsChanged =
      prevKey !== settings.apiKey ||
      prevModel !== settings.model ||
      prevEndpoint !== settings.endpoint;
    if (credsChanged) {
      document.querySelectorAll(".xt-sec-trans.xt-error").forEach((sec) => {
        const wrapper = sec.closest(".xt-container");
        const tweetEl = wrapper && wrapper.previousElementSibling;
        if (wrapper) wrapper.remove();
        if (tweetEl) {
          delete tweetEl.dataset.xtSig;
          delete tweetEl.dataset.xtTriggered;
        }
      });
    }

    scheduleScan();
  }

  async function init() {
    try {
      const resp = await sendRuntimeMessage({ type: "get-settings" });
      if (resp && resp.ok && resp.settings) {
        settings = { ...settings, ...resp.settings };
      }
    } catch {
      // use defaults
    }
    if (contextInvalidated) return;
    await refreshActiveMcpTools();
    if (contextInvalidated) return;

    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "local" || !changes[SETTINGS_STORAGE_KEY]) return;
        applySettings(changes[SETTINGS_STORAGE_KEY].newValue);
      });
    } catch (err) {
      if (isContextInvalidatedError(err) || !isExtensionAlive()) {
        markContextInvalidated();
        return;
      }
    }

    try {
      chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg) return;
      if (msg.type === "xt-rescan") {
        document.querySelectorAll(".xt-sec-trans.xt-error").forEach((sec) => {
          const wrapper = sec.closest(".xt-container");
          const tweetEl = wrapper && wrapper.previousElementSibling;
          if (wrapper) wrapper.remove();
          if (tweetEl) {
            delete tweetEl.dataset.xtSig;
            delete tweetEl.dataset.xtTriggered;
          }
        });
        scheduleScan();
        const tweets = queryTweetElements();
        sendResponse({
          ok: true,
          tweetCount: tweets.length,
          boxCount: document.querySelectorAll(".xt-container").length,
          lastError: window.__xtLastError || "",
        });
      } else if (msg.type === "xt-status") {
        const tweets = queryTweetElements();
        sendResponse({
          ok: true,
          tweetCount: tweets.length,
          boxCount: document.querySelectorAll(".xt-container").length,
          autoTranslate: !!settings.autoTranslate,
          enabled: !!settings.enabled,
          lastError: window.__xtLastError || "",
        });
      }
      });
    } catch (err) {
      if (isContextInvalidatedError(err) || !isExtensionAlive()) {
        markContextInvalidated();
        return;
      }
    }

    if (contextInvalidated) return;
    mutationObserver.observe(document.body || document.documentElement, {
      childList: true,
      subtree: true,
    });
    scheduleScan();
    setTimeout(scheduleScan, 800);
    setTimeout(scheduleScan, 2000);
  }

  init();
})();
