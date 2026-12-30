// ============================================================
// Jarvis PWA - App Logic
// ============================================================

const STORAGE_KEYS = {
  chats: "jarvis_chats_v3",
  config: "jarvis_config_v3",
};

const DEFAULT_CONFIG = {
  endpoint: "",
  apiKey: "",
  model: "gpt-4o-mini",
  systemPrompt: "You are Jarvis, a helpful AI assistant. پاسخ‌ها را به فارسی بده.",
  temperature: 0.7,
  maxTokens: 4096,
  stream: true,
};

const PRESETS = {
  openai: {
    endpoint: "https://api.openai.com/v1/chat/completions",
    model: "gpt-4o-mini",
  },
  openrouter: {
    endpoint: "https://openrouter.ai/api/v1/chat/completions",
    model: "openai/gpt-4o-mini",
  },
  groq: {
    endpoint: "https://api.groq.com/openai/v1/chat/completions",
    model: "llama-3.3-70b-versatile",
  },
  ollama: {
    endpoint: "http://localhost:11434/v1/chat/completions",
    model: "llama3.2",
  },
};

// ============================================================
// Utilities
// ============================================================

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function escapeHtml(s) {
  const d = document.createElement("div");
  d.textContent = s;
  return d.innerHTML;
}

function relativeTime(ts) {
  const d = Date.now() - ts;
  const m = Math.floor(d / 60000);
  if (m < 1) return "هم‌اکنون";
  if (m < 60) return `${m} دقیقه پیش`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} ساعت پیش`;
  const day = Math.floor(h / 24);
  if (day < 30) return `${day} روز پیش`;
  return new Date(ts).toLocaleDateString("fa-IR");
}

function renderMarkdown(text) {
  if (!text) return "";
  try {
    marked.setOptions({ breaks: true, gfm: true });
    const html = marked.parse(text);
    return DOMPurify.sanitize(html, { ADD_ATTR: ["target", "rel"] });
  } catch {
    return escapeHtml(text);
  }
}

function enhanceMarkdown(container) {
  container.querySelectorAll("pre code").forEach((block) => {
    try { if (window.Prism) Prism.highlightElement(block); } catch {}
    const pre = block.parentElement;
    if (pre.parentElement?.classList.contains("code-wrap")) return;
    const wrap = document.createElement("div");
    wrap.className = "code-wrap";
    pre.parentElement.insertBefore(wrap, pre);
    wrap.appendChild(pre);
    const btn = document.createElement("button");
    btn.className = "code-copy";
    btn.textContent = "کپی";
    btn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(block.textContent);
        btn.textContent = "✓";
        setTimeout(() => (btn.textContent = "کپی"), 1200);
      } catch {}
    };
    wrap.appendChild(btn);
  });
  container.querySelectorAll("a").forEach((a) => {
    a.target = "_blank";
    a.rel = "noopener noreferrer";
  });
}

// ============================================================
// API
// ============================================================

async function* streamChat(cfg, messages, signal) {
  const body = {
    model: cfg.model,
    messages: [
      ...(cfg.systemPrompt ? [{ role: "system", content: cfg.systemPrompt }] : []),
      ...messages,
    ],
    stream: !!cfg.stream,
    temperature: Number(cfg.temperature) || 0.7,
    max_tokens: Number(cfg.maxTokens) || 4096,
  };

  const headers = { "Content-Type": "application/json" };
  if (cfg.apiKey) headers["Authorization"] = `Bearer ${cfg.apiKey}`;

  const res = await fetch(cfg.endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    const errText = await res.text();
    let errMsg = `HTTP ${res.status}`;
    try {
      const j = JSON.parse(errText);
      errMsg += `: ${j.error?.message || j.message || errText.slice(0, 200)}`;
    } catch {
      errMsg += `: ${errText.slice(0, 200)}`;
    }
    throw new Error(errMsg);
  }

  const contentType = res.headers.get("content-type") || "";

  if (cfg.stream && contentType.includes("text/event-stream")) {
    yield* readSSE(res);
    return;
  }

  const data = await res.json();
  const text = data.choices?.[0]?.message?.content || data.response || data.text || "";
  if (text) yield text;
}

async function* readSSE(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";

    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith("data:")) continue;
      const data = t.slice(5).trim();
      if (data === "[DONE]") continue;
      try {
        const json = JSON.parse(data);
        const delta = json.choices?.[0]?.delta?.content;
        if (delta) yield delta;
      } catch {}
    }
  }
}

async function testConnection(cfg) {
  const headers = { "Content-Type": "application/json" };
  if (cfg.apiKey) headers["Authorization"] = `Bearer ${cfg.apiKey}`;

  const res = await fetch(cfg.endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: cfg.model,
      messages: [{ role: "user", content: "Say OK" }],
      max_tokens: 10,
      stream: false,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  const text = data.choices?.[0]?.message?.content || data.response || "";
  return text || "(پاسخ خالی)";
}

// ============================================================
// App
// ============================================================

class JarvisApp {
  constructor() {
    this.chats = this.loadChats();
    this.config = this.loadConfig();
    this.currentChatId = null;
    this.isGenerating = false;
    this.abortController = null;
    this.installPrompt = null;

    this.els = {};
    this.cacheEls();
    this.bindEvents();
    this.initChat();
    this.registerSW();
    this.setupInstall();
  }

  cacheEls() {
    const ids = [
      "messages", "input", "sendBtn", "newChatBtn", "clearBtn",
      "chatList", "chatTitle", "sidebar", "menuBtn", "overlay",
      "exportBtn", "importBtn", "importFile", "installBtn",
      "settingsBtn", "settingsModal", "closeSettings",
      "cfgEndpoint", "cfgApiKey", "cfgModel", "cfgSystem",
      "cfgTemp", "cfgMaxTokens", "cfgStream",
      "testBtn", "testResult", "cancelSettings", "saveSettings",
    ];
    ids.forEach((id) => (this.els[id] = document.getElementById(id)));
  }

  // ---------- Config ----------
  loadConfig() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEYS.config) || "{}");
      return { ...DEFAULT_CONFIG, ...saved };
    } catch {
      return { ...DEFAULT_CONFIG };
    }
  }
  saveConfig() {
    localStorage.setItem(STORAGE_KEYS.config, JSON.stringify(this.config));
  }
  isConfigured() {
    return !!(this.config.endpoint && this.config.endpoint.trim());
  }

  // ---------- Chats ----------
  loadChats() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEYS.chats) || "[]");
    } catch {
      return [];
    }
  }
  saveChats() {
    localStorage.setItem(STORAGE_KEYS.chats, JSON.stringify(this.chats));
  }

  initChat() {
    if (this.chats.length === 0) this.createChat();
    else {
      this.currentChatId = this.chats[0].id;
      this.renderAll();
    }
  }

  createChat() {
    const chat = {
      id: uid(),
      title: "گفتگوی جدید",
      messages: [],
      createdAt: Date.now(),
    };
    this.chats.unshift(chat);
    this.currentChatId = chat.id;
    this.saveChats();
    this.renderAll();
  }

  getCurrentChat() {
    return this.chats.find((c) => c.id === this.currentChatId);
  }

  switchChat(id) {
    this.currentChatId = id;
    this.renderAll();
    this.closeSidebar();
  }

  deleteChat(id, e) {
    e.stopPropagation();
    if (!confirm("این گفتگو حذف شود؟")) return;
    this.chats = this.chats.filter((c) => c.id !== id);
    if (this.currentChatId === id) {
      this.currentChatId = this.chats[0]?.id || null;
      if (!this.currentChatId) return this.createChat();
    }
    this.saveChats();
    this.renderAll();
  }

  renameChat(id, e) {
    e.stopPropagation();
    const chat = this.chats.find((c) => c.id === id);
    if (!chat) return;
    const name = prompt("عنوان جدید:", chat.title);
    if (name && name.trim()) {
      chat.title = name.trim();
      this.saveChats();
      this.renderAll();
    }
  }

  // ---------- Render ----------
  renderAll() {
    this.renderChatList();
    this.renderMessages();
    const chat = this.getCurrentChat();
    this.els.chatTitle.textContent = chat?.title || "Jarvis";
  }

  renderChatList() {
    this.els.chatList.innerHTML = "";
    this.chats.forEach((chat) => {
      const el = document.createElement("div");
      el.className = "chat-item" + (chat.id === this.currentChatId ? " active" : "");
      el.innerHTML = `
        <span>${escapeHtml(chat.title)}</span>
        <div class="actions">
          <button class="ren" title="تغییر نام">✎</button>
          <button class="del" title="حذف">✕</button>
        </div>`;
      el.onclick = () => this.switchChat(chat.id);
      el.querySelector(".ren").onclick = (e) => this.renameChat(chat.id, e);
      el.querySelector(".del").onclick = (e) => this.deleteChat(chat.id, e);
      this.els.chatList.appendChild(el);
    });
  }

  renderMessages() {
    const chat = this.getCurrentChat();
    this.els.messages.innerHTML = "";

    if (!chat || chat.messages.length === 0) {
      const configured = this.isConfigured();
      this.els.messages.innerHTML = `
        <div class="welcome">
          <h2>👋 سلام!</h2>
          <p>من Jarvis هستم. ${configured ? `مدل فعال: <b>${escapeHtml(this.config.model)}</b>` : "برای شروع، ابتدا API خودت رو تنظیم کن."}</p>
          ${configured ? "" : '<button class="setup-cta" onclick="window.jarvis.openSettings()">⚙️ تنظیم API</button>'}
        </div>`;
      return;
    }
    chat.messages.forEach((msg, idx) => this.appendMessageDOM(msg, idx));
    this.scrollToBottom();
  }

  appendMessageDOM(msg, idx) {
    const div = document.createElement("div");
    div.className = `message ${msg.role}`;

    const avatar = document.createElement("div");
    avatar.className = "avatar";
    avatar.textContent = msg.role === "user" ? "👤" : "🤖";

    const body = document.createElement("div");
    body.className = "msg-body";

    if (msg.role === "assistant") {
      const meta = document.createElement("div");
      meta.className = "msg-meta";
      meta.textContent = msg.time ? relativeTime(msg.time) : "";
      body.appendChild(meta);
    }

    const bubble = document.createElement("div");
    bubble.className = "bubble";
    if (msg.role === "user") {
      bubble.textContent = msg.content;
    } else {
      bubble.innerHTML = renderMarkdown(msg.content);
      enhanceMarkdown(bubble);
    }
    body.appendChild(bubble);

    const actions = document.createElement("div");
    actions.className = "msg-actions";
    actions.innerHTML = `
      <button class="copy">📋 کپی</button>
      ${msg.role === "user" ? '<button class="edit">✎ ویرایش</button>' : ""}
      ${msg.role === "assistant" ? '<button class="regen">🔄 بازتولید</button>' : ""}
      <button class="danger del">🗑️ حذف</button>
    `;
    body.appendChild(actions);

    div.appendChild(avatar);
    div.appendChild(body);

    actions.querySelector(".copy").onclick = async () => {
      try {
        await navigator.clipboard.writeText(msg.content);
        const b = actions.querySelector(".copy");
        b.textContent = "✓ کپی شد";
        setTimeout(() => (b.textContent = "📋 کپی"), 1200);
      } catch {}
    };
    actions.querySelector(".del").onclick = () => {
      const chat = this.getCurrentChat();
      chat.messages.splice(idx, 1);
      this.saveChats();
      this.renderAll();
    };
    const editBtn = actions.querySelector(".edit");
    if (editBtn) editBtn.onclick = () => this.editUserMessage(idx);
    const regenBtn = actions.querySelector(".regen");
    if (regenBtn) regenBtn.onclick = () => this.regenerateAssistant(idx);

    this.els.messages.appendChild(div);
    return { div, bubble, body };
  }

  async editUserMessage(idx) {
    const chat = this.getCurrentChat();
    const msg = chat.messages[idx];
    if (!msg || msg.role !== "user") return;
    const newContent = prompt("متن جدید:", msg.content);
    if (newContent === null || !newContent.trim()) return;

    chat.messages = chat.messages.slice(0, idx);
    chat.messages.push({ role: "user", content: newContent.trim(), time: Date.now() });
    this.saveChats();
    this.renderAll();
    await this.runGeneration();
  }

  async regenerateAssistant(idx) {
    if (this.isGenerating) return;
    const chat = this.getCurrentChat();
    chat.messages = chat.messages.slice(0, idx);
    this.saveChats();
    this.renderAll();
    await this.runGeneration();
  }

  async sendMessage() {
    const text = this.els.input.value.trim();
    if (!text || this.isGenerating) return;

    if (!this.isConfigured()) {
      this.openSettings();
      return;
    }

    const chat = this.getCurrentChat();
    if (!chat) return;

    if (chat.messages.length === 0) {
      chat.title = text.slice(0, 40);
      this.renderChatList();
      this.els.chatTitle.textContent = chat.title;
    }

    chat.messages.push({ role: "user", content: text, time: Date.now() });
    this.saveChats();
    this.renderMessages();

    this.els.input.value = "";
    this.els.input.style.height = "auto";
    this.updateSendBtn();

    await this.runGeneration();
  }

  async runGeneration() {
    const chat = this.getCurrentChat();
    if (!chat) return;
    if (chat.messages.at(-1)?.role !== "user") return;

    this.isGenerating = true;
    this.updateSendBtn();

    const assistant = { role: "assistant", content: "", time: Date.now() };
    chat.messages.push(assistant);
    this.saveChats();
    this.renderAll();

    const lastEl = this.els.messages.lastElementChild;
    const bubble = lastEl?.querySelector(".bubble");
    if (bubble) bubble.classList.add("typing");

    this.abortController = new AbortController();
    let fullText = "";

    try {
      const history = chat.messages
        .slice(0, -1)
        .map(({ role, content }) => ({ role, content }));

      for await (const chunk of streamChat(this.config, history, this.abortController.signal)) {
        fullText += chunk;
        assistant.content = fullText;
        if (bubble) {
          bubble.innerHTML = renderMarkdown(fullText);
          enhanceMarkdown(bubble);
          this.scrollToBottom();
        }
      }

      if (!fullText) {
        assistant.content = "⚠️ پاسخ خالی از سرور دریافت شد.";
      }
    } catch (err) {
      if (err.name === "AbortError") {
        assistant.content = fullText || "(متوقف شد)";
      } else {
        assistant.content = `⚠️ خطا: ${err.message}\n\n💡 اگه مشکل ادامه داشت، تنظیمات API رو بررسی کن.`;
      }
    } finally {
      if (bubble) bubble.classList.remove("typing");
      this.isGenerating = false;
      this.abortController = null;
      this.saveChats();
      this.renderAll();
      this.updateSendBtn();
      this.scrollToBottom();
    }
  }

  scrollToBottom() {
    requestAnimationFrame(() => {
      this.els.messages.scrollTop = this.els.messages.scrollHeight;
    });
  }

  updateSendBtn() {
    if (this.isGenerating) {
      this.els.sendBtn.textContent = "■";
      this.els.sendBtn.classList.add("stop");
      this.els.sendBtn.disabled = false;
      this.els.sendBtn.onclick = () => this.abortController?.abort();
    } else {
      this.els.sendBtn.textContent = "➤";
      this.els.sendBtn.classList.remove("stop");
      this.els.sendBtn.disabled = !this.els.input.value.trim();
      this.els.sendBtn.onclick = () => this.sendMessage();
    }
  }

  closeSidebar() {
    this.els.sidebar.classList.remove("open");
    this.els.overlay.classList.add("hidden");
  }

  // ---------- Settings modal ----------
  openSettings() {
    const c = this.config;
    this.els.cfgEndpoint.value = c.endpoint || "";
    this.els.cfgApiKey.value = c.apiKey || "";
    this.els.cfgModel.value = c.model || "";
    this.els.cfgSystem.value = c.systemPrompt || "";
    this.els.cfgTemp.value = c.temperature ?? 0.7;
    this.els.cfgMaxTokens.value = c.maxTokens ?? 4096;
    this.els.cfgStream.checked = c.stream !== false;
    this.els.testResult.className = "test-result hidden";
    this.els.settingsModal.classList.remove("hidden");
    this.closeSidebar();
  }

  closeSettings() {
    this.els.settingsModal.classList.add("hidden");
  }

  readSettingsForm() {
    return {
      endpoint: this.els.cfgEndpoint.value.trim(),
      apiKey: this.els.cfgApiKey.value.trim(),
      model: this.els.cfgModel.value.trim() || "gpt-4o-mini",
      systemPrompt: this.els.cfgSystem.value.trim(),
      temperature: parseFloat(this.els.cfgTemp.value) || 0.7,
      maxTokens: parseInt(this.els.cfgMaxTokens.value) || 4096,
      stream: this.els.cfgStream.checked,
    };
  }

  saveSettingsFromForm() {
    const cfg = this.readSettingsForm();
    if (!cfg.endpoint) {
      this.showTestResult("error", "❌ لطفاً API Endpoint رو وارد کن.");
      return;
    }
    this.config = cfg;
    this.saveConfig();
    this.closeSettings();
    this.renderMessages();
    this.showToast("✅ تنظیمات ذخیره شد");
  }

  async testConnectionFromForm() {
    const cfg = this.readSettingsForm();
    if (!cfg.endpoint) {
      this.showTestResult("error", "❌ لطفاً API Endpoint رو وارد کن.");
      return;
    }
    this.showTestResult("loading", "⏳ در حال تست اتصال...");
    try {
      const reply = await testConnection(cfg);
      this.showTestResult("success", `✅ اتصال موفق! پاسخ سرور: "${reply}"`);
    } catch (err) {
      this.showTestResult("error", `❌ خطا: ${err.message}`);
    }
  }

  showTestResult(type, msg) {
    const el = this.els.testResult;
    el.className = `test-result ${type}`;
    el.textContent = msg;
  }

  showToast(msg) {
    const t = document.createElement("div");
    t.textContent = msg;
    t.style.cssText = `
      position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%);
      background: var(--accent); color: white; padding: 10px 20px;
      border-radius: 8px; font-size: 13px; z-index: 200;
      box-shadow: 0 4px 12px rgba(0,0,0,0.3);
      animation: fadeIn 0.2s ease;
    `;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 2200);
  }

  // ---------- Export / Import ----------
  exportChats() {
    const data = JSON.stringify(this.chats, null, 2);
    const blob = new Blob([data], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `jarvis-chats-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async importChats(e) {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const imported = JSON.parse(text);
      if (!Array.isArray(imported)) throw new Error("فرمت نامعتبر");
      if (!confirm(`تعداد ${imported.length} گفتگو اضافه شود؟`)) return;
      imported.forEach((c) => {
        c.id = uid();
        c.messages = (c.messages || []).map((m) => ({ ...m }));
      });
      this.chats = [...imported, ...this.chats];
      this.currentChatId = this.chats[0].id;
      this.saveChats();
      this.renderAll();
      this.showToast(`✅ ${imported.length} گفتگو وارد شد`);
    } catch (err) {
      alert("خطا در خواندن فایل: " + err.message);
    } finally {
      e.target.value = "";
    }
  }

  // ---------- Events ----------
  bindEvents() {
    this.els.sendBtn.onclick = () => this.sendMessage();

    this.els.input.addEventListener("input", () => {
      this.els.input.style.height = "auto";
      this.els.input.style.height = Math.min(this.els.input.scrollHeight, 200) + "px";
      this.updateSendBtn();
    });

    this.els.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        if (!this.isGenerating) this.sendMessage();
      }
    });

    this.els.newChatBtn.onclick = () => {
      this.createChat();
      this.closeSidebar();
    };

    this.els.clearBtn.onclick = () => {
      const chat = this.getCurrentChat();
      if (!chat) return;
      if (confirm("پیام‌های این گفتگو پاک شود؟")) {
        chat.messages = [];
        chat.title = "گفتگوی جدید";
        this.saveChats();
        this.renderAll();
      }
    };

    this.els.menuBtn.onclick = () => {
      this.els.sidebar.classList.toggle("open");
      this.els.overlay.classList.toggle("hidden");
    };
    this.els.overlay.onclick = () => this.closeSidebar();

    this.els.exportBtn.onclick = () => this.exportChats();
    this.els.importBtn.onclick = () => this.els.importFile.click();
    this.els.importFile.onchange = (e) => this.importChats(e);
    this.els.installBtn.onclick = () => this.installPWA();

    // Settings
    this.els.settingsBtn.onclick = () => this.openSettings();
    this.els.closeSettings.onclick = () => this.closeSettings();
    this.els.cancelSettings.onclick = () => this.closeSettings();
    this.els.saveSettings.onclick = () => this.saveSettingsFromForm();
    this.els.testBtn.onclick = () => this.testConnectionFromForm();

    // Preset buttons
    document.querySelectorAll(".preset-btn").forEach((btn) => {
      btn.onclick = () => {
        const p = PRESETS[btn.dataset.preset];
        if (!p) return;
        this.els.cfgEndpoint.value = p.endpoint;
        this.els.cfgModel.value = p.model;
      };
    });

    // Close modal on backdrop click
    this.els.settingsModal.addEventListener("click", (e) => {
      if (e.target === this.els.settingsModal) this.closeSettings();
    });
  }

  // ---------- PWA ----------
  registerSW() {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker
        .register("./sw.js")
        .catch((err) => console.warn("SW registration failed:", err));
    }
  }

  setupInstall() {
    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      this.installPrompt = e;
      this.els.installBtn.classList.remove("hidden");
    });
    window.addEventListener("appinstalled", () => {
      this.installPrompt = null;
      this.els.installBtn.classList.add("hidden");
    });
  }

  async installPWA() {
    if (!this.installPrompt) return;
    this.installPrompt.prompt();
    const { outcome } = await this.installPrompt.userChoice;
    if (outcome === "accepted") {
      this.els.installBtn.classList.add("hidden");
    }
    this.installPrompt = null;
  }
}

window.addEventListener("DOMContentLoaded", () => {
  window.jarvis = new JarvisApp();
});