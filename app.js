const byId = (id) => document.getElementById(id);
const defaultOrigin = "https://polka-evasive-pleat.ngrok-free.dev";
const state = { origin: defaultOrigin, code: "", session: null, ended: false, busy: false, turn: 0 };
const transcript = byId("transcript");
const welcome = byId("welcome");
const dialog = byId("connection-dialog");
let connectionCheck = 0;

function readPreference(key) {
  try { return sessionStorage.getItem(key) || ""; } catch { return ""; }
}

function rememberConnection() {
  try {
    sessionStorage.setItem("topas.demo.origin", state.origin);
    sessionStorage.setItem("topas.demo.code", state.code);
  } catch { /* Chat works when browser storage is unavailable. */ }
}

function parseOrigin(value) {
  if (!value.trim()) return "";
  const url = new URL(value.trim());
  const local = ["localhost", "127.0.0.1"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local && location.protocol === "http:")) {
    throw new Error("Enter an HTTPS address for the demo server.");
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("Enter the server origin without a path, query, or credentials.");
  }
  return url.origin;
}

async function api(path, body, method = "GET") {
  const headers = { Accept: "application/json" };
  if (state.code) headers.Authorization = `Bearer ${state.code}`;
  if (state.origin.endsWith(".ngrok-free.dev") || state.origin.endsWith(".ngrok-free.app")) headers["ngrok-skip-browser-warning"] = "1";
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let response;
  try {
    response = await fetch(`${state.origin}/demo-api/${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store", signal: AbortSignal.timeout(method === "GET" ? 7000 : 420000),
    });
  } catch (error) {
    throw new Error(error.name === "TimeoutError" ? "The server took too long to respond. Please try again." : "Could not reach the TOPAS server. Check the connection and try again.");
  }
  const payload = await response.json().catch(() => null);
  if (response.ok && payload) return payload;
  const error = new Error(typeof payload?.detail === "string" ? payload.detail : "The TOPAS server is unavailable.");
  error.status = response.status;
  throw error;
}

function setConnection(label, ready) {
  const item = byId("connection-state");
  item.textContent = label;
  item.dataset.ready = String(ready);
}

async function checkConnection() {
  const check = ++connectionCheck;
  try {
    const result = await api("health");
    if (check !== connectionCheck) return;
    if (result.service !== "topas-live-demo") throw new Error("This address does not serve the TOPAS demo.");
    setConnection(result.mode === "mock" ? "Local test mode" : "Live TOPAS", true);
    return true;
  } catch (error) {
    if (check === connectionCheck) setConnection(error.status === 401 ? "Access code required" : "Disconnected", false);
    throw error;
  }
}

function showConnection() {
  byId("server-url").value = state.origin;
  byId("access-code").value = state.code;
  byId("connection-error").textContent = "";
  if (!dialog.open) dialog.showModal();
}

function showDecision(trace = {}, button = null) {
  for (const reply of transcript.querySelectorAll(".therapist .bubble")) reply.setAttribute("aria-pressed", String(reply === button));
  byId("selected-turn").textContent = trace.turn ? `Turn ${trace.turn}` : "";
  byId("subgoal").textContent = trace.subgoal || (trace.turn ? "No subgoal recorded" : "Waiting for a reply");
  byId("action").textContent = trace.primitive_action || (trace.turn ? "No primitive action recorded" : "Waiting for a reply");
  byId("subgoal-note").textContent = trace.subgoal && typeof trace.subgoal_changed === "boolean"
    ? (trace.subgoal_changed ? "Selected on this turn." : "Continued from the previous turn.")
    : "The broader objective TOPAS pursues across turns.";
}

function addTurn(role, content, trace) {
  if (welcome.isConnected) welcome.remove();
  const row = document.createElement("div");
  row.className = `message ${role}`;
  const speaker = document.createElement("span");
  speaker.className = "speaker";
  speaker.textContent = role === "therapist" ? `TOPAS · Turn ${trace.turn}` : "You";
  const bubble = document.createElement(role === "therapist" ? "button" : "p");
  bubble.className = "bubble";
  bubble.textContent = content;
  row.append(speaker, bubble);
  transcript.append(row);
  if (role === "therapist") {
    bubble.type = "button";
    bubble.addEventListener("click", () => showDecision(trace, bubble));
    showDecision(trace, bubble);
  }
  transcript.scrollTop = transcript.scrollHeight;
}

function refreshControls() {
  byId("send").disabled = state.busy || state.ended;
  byId("new-chat").disabled = state.busy;
  byId("connection-button").disabled = state.busy;
  byId("message").readOnly = state.busy || state.ended;
}

function reset() {
  state.session = null;
  state.turn = 0;
  state.ended = false;
  transcript.replaceChildren(welcome);
  byId("message").value = "";
  byId("chat-status").textContent = "";
  showDecision();
  refreshControls();
}

byId("new-chat").addEventListener("click", async () => {
  if (state.busy) return;
  const session = state.session;
  reset();
  if (session) await api(`sessions/${session}`, undefined, "DELETE").catch(() => {});
  byId("message").focus();
});

byId("connection-button").addEventListener("click", showConnection);
byId("connection-cancel").addEventListener("click", () => dialog.close());
byId("connection-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = event.currentTarget.querySelector('button[type="submit"]');
  const previous = { origin: state.origin, code: state.code, session: state.session };
  submit.disabled = true;
  byId("connection-error").textContent = "";
  try {
    state.origin = parseOrigin(byId("server-url").value) || defaultOrigin;
    if (state.origin === location.origin) state.origin = "";
    state.code = byId("access-code").value.trim();
    await checkConnection();
    if (state.origin !== previous.origin || state.code !== previous.code) reset();
    rememberConnection();
    dialog.close();
    byId("message").focus();
  } catch (error) {
    Object.assign(state, previous);
    byId("connection-error").textContent = error.message;
    checkConnection().catch(() => {});
  } finally {
    submit.disabled = false;
  }
});

for (const suggestion of document.querySelectorAll(".suggestion")) {
  suggestion.addEventListener("click", () => {
    byId("message").value = suggestion.textContent;
    byId("message").focus();
  });
}

byId("message").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    byId("composer").requestSubmit();
  }
});

byId("composer").addEventListener("submit", async (event) => {
  event.preventDefault();
  const message = byId("message").value.trim();
  if (!message || state.busy || state.ended) return;
  state.busy = true;
  refreshControls();
  byId("chat-status").textContent = state.turn ? "TOPAS is responding…" : "Starting the model and generating a reply…";
  try {
    if (!state.session) state.session = (await api("sessions", {}, "POST")).session_id;
    const result = await api(`sessions/${state.session}/turns`, { message, turn: state.turn + 1 }, "POST");
    state.turn = result.turn;
    state.ended = result.ended;
    addTurn("patient", message);
    addTurn("therapist", result.utterance, { ...result.decision, turn: result.turn });
    byId("message").value = "";
    byId("chat-status").textContent = state.ended ? "Session ended. Use New chat to start another conversation." : "";
  } catch (error) {
    byId("chat-status").textContent = error.message;
    if (error.status === 410) {
      if (state.turn) state.ended = true;
      else state.session = null;
    }
    if (error.status === 401 || byId("connection-state").dataset.ready !== "true") showConnection();
  } finally {
    state.busy = false;
    refreshControls();
    if (!dialog.open && !state.ended) byId("message").focus();
  }
});

try { state.origin = parseOrigin(readPreference("topas.demo.origin")) || defaultOrigin; } catch { /* Use the default server. */ }
state.code = readPreference("topas.demo.code");
checkConnection().catch(() => {});
