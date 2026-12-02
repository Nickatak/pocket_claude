/**
 * The phone's chat UI. Commands and catch-up go over REST, and the one
 * live update per assistant message arrives over SSE.
 *
 * Each assistant message has a status (running | complete | stopped |
 * error), and its bubble follows it: a running bubble shows "Thinking..."
 * with animated dots, and a terminal bubble shows the reply. The server
 * sends only the final reply, so there is nothing to show in between.
 */

// -- State --

// Null on a new chat until its first send returns an ID.
let currentConversationId = null;
let eventSource = null;

// Bumped by every sync and by starting a new chat. A sync draws its result
// only if no newer one has started since, so a slow fetch for a conversation
// that is no longer open, or an older fetch that lands last, is dropped.
let syncGeneration = 0;

// -- DOM refs --

const messagesContainer = document.getElementById("messages");
const promptInput = document.getElementById("prompt-input");
const sendBtn = document.getElementById("send-btn");
const stopBtn = document.getElementById("stop-btn");
const sidebar = document.getElementById("sidebar");
const sidebarBtn = document.getElementById("sidebar-btn");
const sidebarCloseBtn = document.getElementById("sidebar-close-btn");
const conversationList = document.getElementById("conversation-list");
const newChatBtn = document.getElementById("new-chat-btn");
const tokenBanner = document.getElementById("token-banner");

// -- API helpers --

/** Throws on any non-2xx with the server's own `error` text, so callers can show the real reason. */
async function api(path, options = {}) {
  const response = await fetch(`/api${path}`, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({ error: response.statusText }));

    throw new Error(error.error || response.statusText);
  }

  return response.json();
}

// -- SSE connection --

/**
 * Connect to the SSE stream for a conversation. Receives one
 * message_transition event per assistant message. If the connection
 * drops, the client can catch up via REST - no data is lost.
 */
function connectSSE(conversationId) {
  disconnectSSE();

  eventSource = new EventSource(`/api/conversations/${conversationId}/events`);

  // The first `connected` follows a sync the caller just did. Any later one
  // is EventSource reconnecting on its own, which means the server went away.
  let hasConnectedBefore = false;

  eventSource.onmessage = (event) => {
    const data = JSON.parse(event.data);

    switch (data.type) {
      case "message_transition":
        applyTerminal(data.messageId, data.status, data.content);
        break;

      case "connected":
        // A restarted server marks prompts it lost as stopped without
        // sending any event, so a bubble still showing "Thinking..." is
        // re-fetched rather than left spinning.
        if (hasConnectedBefore && messagesContainer.querySelector(".message.assistant.running")) {
          syncConversationState().catch((error) => console.error("Failed to re-read the conversation:", error));
        }

        hasConnectedBefore = true;
        break;
    }
  };

  eventSource.onerror = () => {
    // SSE auto-reconnects. Server-down state surfaces as the running
    // bubble staying as a placeholder until the connection comes back.
  };
}

function disconnectSSE() {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
}

// -- Message rendering --

/**
 * Render a message row from the server. Branches on role and status:
 *   - user: always terminal, just renders content
 *   - assistant running: placeholder bubble with dots
 *   - assistant terminal: bubble with content (markdown-rendered)
 */
function renderMessage(msg) {
  const div = document.createElement("div");
  div.className = `message ${msg.role}`;

  // Error bubbles made on the phone have no ID; they are never looked up.
  if (msg.id) div.dataset.messageId = msg.id;

  if (msg.role === "user") {
    div.textContent = msg.content || "";
  } else if (msg.status === "running") {
    div.classList.add("running");
    div.innerHTML = 'Thinking<span class="thinking-dots"></span>';
  } else {
    div.classList.add(msg.status);
    div.innerHTML = renderMarkdown(msg.content);
  }

  messagesContainer.appendChild(div);
  scrollToBottom();
}

/**
 * Find a running assistant bubble by id and replace its placeholder
 * with terminal content. Does nothing if the bubble is already terminal:
 * the sync after a send can draw the reply before its event arrives.
 */
function applyTerminal(messageId, status, content) {
  const bubble = messagesContainer.querySelector(
    `.message.assistant[data-message-id="${CSS.escape(messageId)}"]`
  );
  if (!bubble) return;
  if (!bubble.classList.contains("running")) return;

  bubble.classList.remove("running");
  bubble.classList.add(status);
  bubble.innerHTML = renderMarkdown(content);
  scrollToBottom();
  syncProcessingButtons();
}

// -- Processing state --

/**
 * Send and Stop follow whether a running bubble is on screen, so every
 * render path gets the right buttons by calling this.
 */
function syncProcessingButtons() {
  const runningBubble = messagesContainer.querySelector(".message.assistant.running");
  const processing = runningBubble !== null;
  sendBtn.style.display = processing ? "none" : "flex";
  stopBtn.style.display = processing ? "flex" : "none";
}

// -- State sync --

/**
 * Re-render the conversation from the database. Called wherever the event
 * stream may have missed something: after a send, on opening a
 * conversation, on returning to the app, and when the stream reconnects.
 *
 * The screen is replaced only once the fetch has succeeded, so a failed
 * fetch leaves what was there.
 */
async function syncConversationState() {
  if (!currentConversationId) return;

  const generation = ++syncGeneration;
  const msgs = await api(`/conversations/${currentConversationId}/messages`);

  if (generation !== syncGeneration) return;

  messagesContainer.innerHTML = "";

  for (const msg of msgs) {
    renderMessage(msg);
  }

  syncProcessingButtons();
}

// -- Send / stop --

/**
 * Nothing is drawn on send: the prompt and its "Thinking..." bubble appear
 * when the sync after the POST re-renders from the database.
 *
 * The input is emptied at once, so a second tap while the POST is in flight
 * has nothing to send. The saved draft is kept until the server accepts the
 * prompt, and if it does not, the text goes back into the input.
 */
async function sendMessage() {
  const text = promptInput.value.trim();
  if (!text) return;

  // Don't allow concurrent sends
  if (messagesContainer.querySelector(".message.assistant.running")) return;

  promptInput.value = "";
  autoResize();

  let result;

  try {
    const endpoint = currentConversationId || "new";

    result = await api(`/conversations/${endpoint}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: text }),
    });
  } catch (error) {
    // Anything typed while the POST was in flight is kept instead.
    if (!promptInput.value) {
      promptInput.value = text;
      autoResize();
    }

    renderMessage({
      role: "assistant",
      status: "error",
      content: `Error: ${error.message}`,
    });

    syncProcessingButtons();

    return;
  }

  // Only the sent text's draft: one typed during the POST stays saved.
  if (sessionStorage.getItem("rc_draft")?.trim() === text) {
    sessionStorage.removeItem("rc_draft");
  }

  if (!currentConversationId) {
    currentConversationId = result.conversationId;
    localStorage.setItem("rc_conversation_id", currentConversationId);
  }

  // The sync covers a reply that finished before the event stream was
  // attached. A failed sync does not undo the send: the prompt is already
  // running on the server.
  try {
    await syncConversationState();
  } catch (error) {
    renderMessage({
      role: "assistant",
      status: "error",
      content: `Sent, but the conversation could not be reloaded: ${error.message}`,
    });
  }

  connectSSE(currentConversationId);
}

/** The bubble changes when the stopped event or a sync arrives, not here. */
async function stopExecution() {
  if (!currentConversationId) return;

  try {
    await api(`/conversations/${currentConversationId}/stop`, {
      method: "POST",
    });
  } catch (error) {
    console.error("Failed to stop:", error);
  }
}

// -- Conversation management --

async function loadConversations() {
  try {
    const conversations = await api("/conversations");
    conversationList.innerHTML = "";

    for (const conv of conversations) {
      const item = document.createElement("div");
      item.className = "conv-item";
      if (conv.id === currentConversationId) item.classList.add("active");

      const title = conv.title || "Untitled";
      const time = new Date(conv.updatedAt).toLocaleDateString();

      item.innerHTML = `
        <div class="conv-title">${escapeHtml(title)}</div>
        <div class="conv-time">${time}</div>
      `;

      item.addEventListener("click", () => openConversation(conv.id));
      conversationList.appendChild(item);
    }
  } catch (error) {
    console.error("Failed to load conversations:", error);
  }
}

/** Remembered in localStorage, so a reload reopens it. */
async function openConversation(conversationId) {
  currentConversationId = conversationId;
  localStorage.setItem("rc_conversation_id", conversationId);
  closeSidebar();
  disconnectSSE();

  try {
    await syncConversationState();
    connectSSE(conversationId);
  } catch (error) {
    console.error("Failed to open conversation:", error);

    // The previous conversation is still drawn; it is not the one now open.
    messagesContainer.innerHTML = "";

    renderMessage({
      role: "assistant",
      status: "error",
      content: `Error loading conversation: ${error.message}`,
    });
  }
}

/** Nothing reaches the server until the first send, which goes to the `new` route. */
function startNewChat() {
  syncGeneration++;
  currentConversationId = null;
  localStorage.removeItem("rc_conversation_id");
  messagesContainer.innerHTML = "";
  disconnectSSE();
  syncProcessingButtons();
  promptInput.focus();
}

// -- Token expiry --

/**
 * The server knows when the Claude subscription token ends; nothing else
 * would say so before every prompt starts failing. Show a banner inside
 * the warning window and after expiry, and nothing otherwise.
 */
async function checkTokenExpiry() {
  try {
    const expiry = await api("/token-expiry");
    const date = expiry.expiresAt ? new Date(expiry.expiresAt).toLocaleDateString() : "";

    tokenBanner.classList.toggle("expired", expiry.state === "expired");

    if (expiry.state === "expiring") {
      const days = expiry.daysLeft === 1 ? "1 day" : `${expiry.daysLeft} days`;

      tokenBanner.textContent = `Claude token expires in ${days} (${date}). Mint a new one with claude setup-token.`;
      tokenBanner.hidden = false;
    } else if (expiry.state === "expired") {
      tokenBanner.textContent = `Claude token expired on ${date}. Prompts will fail until it is replaced.`;
      tokenBanner.hidden = false;
    } else {
      tokenBanner.hidden = true;
    }
  } catch (error) {
    console.error("Failed to check token expiry:", error);
  }
}

// -- Sidebar --

function openSidebar() {
  loadConversations();
  sidebar.classList.add("open");
}

function closeSidebar() {
  sidebar.classList.remove("open");
}

// -- Utilities --

function scrollToBottom() {
  messagesContainer.scrollTop = messagesContainer.scrollHeight;
}

/** Titles are prompt text, so they go into the sidebar escaped, never as HTML. */
function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text;

  return div.innerHTML;
}

function autoResize() {
  promptInput.style.height = "auto";

  // The textarea is border-box and scrollHeight leaves out the border.
  const border = promptInput.offsetHeight - promptInput.clientHeight;
  promptInput.style.height = promptInput.scrollHeight + border + "px";

  // Past the CSS max-height the text is taller than the box, so it scrolls.
  const overflowing = promptInput.scrollHeight > promptInput.clientHeight;
  promptInput.style.overflowY = overflowing ? "auto" : "hidden";
}

// -- Event listeners --

sendBtn.addEventListener("click", sendMessage);
stopBtn.addEventListener("click", stopExecution);
sidebarBtn.addEventListener("click", openSidebar);
sidebarCloseBtn.addEventListener("click", closeSidebar);
newChatBtn.addEventListener("click", startNewChat);

// The draft lives in sessionStorage: it survives a reload, not a closed tab.
promptInput.addEventListener("input", () => {
  autoResize();
  sessionStorage.setItem("rc_draft", promptInput.value);
});

// Ctrl+Enter to send on desktop, Enter adds newline on mobile
promptInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    sendMessage();
  }
});

// Re-sync when the page becomes visible. Mobile PWAs (and Chrome under
// memory pressure) suspend backgrounded tabs, killing the SSE connection.
// If a message_transition fires while we're suspended, the in-memory SSE
// emitter drops it - so on resume, pull authoritative state from the DB.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;

  // A PWA can sit in the background for days, so the warning is
  // re-checked on every return, not just at load.
  checkTokenExpiry();

  // Mobile browsers may drop the textarea's inline height on suspend/resume,
  // collapsing a multi-line draft back to a single visible line.
  if (promptInput.value) autoResize();
  if (!currentConversationId) return;
  if (!messagesContainer.querySelector(".message.assistant.running")) return;

  syncConversationState().catch((error) => console.error("Failed to re-read the conversation:", error));
});

// -- Init --

checkTokenExpiry();

const savedDraft = sessionStorage.getItem("rc_draft");

if (savedDraft) {
  promptInput.value = savedDraft;
  autoResize();
}

const savedConversationId = localStorage.getItem("rc_conversation_id");

if (savedConversationId) {
  openConversation(savedConversationId);
} else {
  syncProcessingButtons();
}
