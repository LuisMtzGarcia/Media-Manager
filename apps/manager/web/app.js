import { renderMessages } from "./render.js";
import { enablePush } from "./push.js";

const $ = (id) => document.getElementById(id);
const loginView = $("login-view");
const chatView = $("chat-view");
const pairForm = $("pair-form");
const pairCode = $("pair-code");
const pairLabel = $("pair-label");
const pairSubmit = $("pair-submit");
const pairStatus = $("pair-status");
const messagesEl = $("messages");
const messageForm = $("message-form");
const messageInput = $("message-input");
const sendButton = $("send-button");
const retryButton = $("retry-button");
const sendStatus = $("send-status");
const connectionStatus = $("connection-status");
const refreshButton = $("refresh-button");
const pushButton = $("push-button");
const pushStatus = $("push-status");
const showTitles = $("show-titles");

const state = {
  session: null,
  messages: [],
  seen: new Set(),
  lastId: 0,
  eventSource: null,
  reconnectTimer: null,
  sending: false,
  pending: null,
};

function setStatus(element, text, error = false) {
  element.textContent = text;
  element.classList.toggle("error", Boolean(error));
}

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(path, {
    credentials: "same-origin",
    cache: "no-store",
    ...options,
    headers,
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    const error = new Error("request failed");
    error.status = response.status;
    throw error;
  }
  return data;
}

function newMid() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function mergeMessage(message) {
  if (!message || message.id === undefined || message.id === null) return;
  const id = String(message.id);
  if (state.seen.has(id)) return;
  state.seen.add(id);
  state.messages.push({ ...message, id });
  state.messages.sort((a, b) => {
    try {
      return BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0;
    } catch {
      return String(a.id).localeCompare(String(b.id));
    }
  });
  const numeric = Number(id);
  if (Number.isFinite(numeric) && numeric > state.lastId) state.lastId = numeric;
}

function render() {
  renderMessages(messagesEl, state.messages, (value) => void sendMessage(value));
}

function showLogin() {
  chatView.hidden = true;
  loginView.hidden = false;
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
}

function showChat() {
  loginView.hidden = true;
  chatView.hidden = false;
}

async function loadHistory() {
  for (let page = 0; page < 10; page++) {
    const data = await api(`/api/history?after=${state.lastId}&limit=100`);
    const messages = Array.isArray(data.messages) ? data.messages : [];
    for (const message of messages) mergeMessage(message);
    if (messages.length < 100) break;
  }
  render();
}

function connectEvents() {
  if (!("EventSource" in window)) return;
  if (state.eventSource) state.eventSource.close();
  if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
  const source = new EventSource("/api/events");
  state.eventSource = source;
  source.onopen = () => setStatus(connectionStatus, "Connected");
  source.addEventListener("message", (event) => {
    try {
      mergeMessage(JSON.parse(event.data));
      render();
    } catch {
      // ignore malformed event
    }
  });
  source.onerror = () => {
    setStatus(connectionStatus, "Reconnecting…");
    source.close();
    if (state.eventSource === source) state.eventSource = null;
    state.reconnectTimer = setTimeout(() => {
      if (state.session) connectEvents();
    }, 2500);
  };
}

async function refresh() {
  if (!state.session) return;
  try {
    await loadHistory();
    connectEvents();
  } catch (error) {
    if (error.status === 401) showLogin();
  }
}

async function sendMessage(text, mid) {
  const value = String(text ?? "").trim();
  if (!value || state.sending) return;
  const messageMid = mid || state.pending?.mid || newMid();
  state.sending = true;
  sendButton.disabled = true;
  retryButton.hidden = true;
  setStatus(sendStatus, "Sending…");
  try {
    const data = await api("/api/message", {
      method: "POST",
      body: JSON.stringify({ mid: messageMid, text: value }),
    });
    mergeMessage(data.inbound);
    mergeMessage(data.message);
    render();
    if (messageInput.value.trim() === value) messageInput.value = "";
    state.pending = null;
    setStatus(sendStatus, "");
  } catch (error) {
    if (error.status === 401) {
      showLogin();
      return;
    }
    state.pending = { mid: messageMid, text: value };
    retryButton.hidden = false;
    setStatus(
      sendStatus,
      error.status === 429
        ? "Too many messages. Wait a moment and retry."
        : "Message not sent. Retry keeps the same message id.",
      true,
    );
  } finally {
    state.sending = false;
    sendButton.disabled = false;
  }
}

async function loadSession() {
  try {
    const session = await api("/api/session");
    state.session = session;
    showTitles.checked = Boolean(session.showTitles);
    showChat();
    await loadHistory();
    connectEvents();
  } catch (error) {
    state.session = null;
    showLogin();
  }
}

pairForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const code = pairCode.value.trim();
  if (!code) {
    setStatus(pairStatus, "Enter the pairing code from the PC.", true);
    return;
  }
  pairSubmit.disabled = true;
  setStatus(pairStatus, "Pairing…");
  try {
    await api("/api/pair", {
      method: "POST",
      body: JSON.stringify({ code, label: pairLabel.value.trim() }),
    });
    pairCode.value = "";
    setStatus(pairStatus, "");
    await loadSession();
  } catch {
    setStatus(pairStatus, "Pairing failed. Check the code or create a new one on the PC.", true);
  } finally {
    pairSubmit.disabled = false;
  }
});

messageForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = messageInput.value;
  const mid = state.pending && state.pending.text === text.trim() ? state.pending.mid : undefined;
  void sendMessage(text, mid);
});

retryButton.addEventListener("click", () => {
  if (state.pending) void sendMessage(state.pending.text, state.pending.mid);
});

refreshButton.addEventListener("click", () => void refresh());

showTitles.addEventListener("change", async () => {
  try {
    await api("/api/settings", {
      method: "POST",
      body: JSON.stringify({ showTitles: showTitles.checked }),
    });
    setStatus(pushStatus, showTitles.checked ? "Notifications may show titles." : "Notifications stay generic.");
  } catch {
    showTitles.checked = !showTitles.checked;
    setStatus(pushStatus, "Could not save that setting.", true);
  }
});

pushButton.addEventListener("click", () => {
  void enablePush(api, (text, error) => setStatus(pushStatus, text, error));
});

window.addEventListener("online", () => void refresh());
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void refresh();
});

void loadSession();
