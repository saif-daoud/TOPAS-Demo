const $ = (id) => document.getElementById(id);
const endpoint = location.hostname === "saif-daoud.github.io" ? "https://polka-evasive-pleat.ngrok-free.dev" : "";
const state = { code: "", session: null, turns: [], selected: -1, example: false, busy: false, ended: false };
const visible = new Set(["subgoal", "primitive"]);

function element(tag, text, css) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (css) node.className = css;
  return node;
}

async function api(path, method = "GET", body, code = state.code) {
  const headers = { Accept: "application/json", Authorization: `Bearer ${code}` };
  if (endpoint) headers["ngrok-skip-browser-warning"] = "1";
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let response;
  try {
    response = await fetch(`${endpoint}/practice-api/${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(method === "GET" ? 8000 : 400000), cache: "no-store",
    });
  } catch {
    throw new Error("The practice server is unavailable. Try again shortly.");
  }
  const data = await response.json().catch(() => null);
  if (response.ok && data) return data;
  const error = new Error(response.status === 401 ? "Check the demo access code." : response.status === 404 ?
    "The practice backend is awaiting its server update." : typeof data?.detail === "string" ? data.detail : "Request failed. Try again.");
  error.status = response.status;
  throw error;
}

function screens() {
  const inSession = Boolean(state.code || state.example);
  $("login").hidden = inSession;
  $("practice").hidden = !inSession;
  $("composer").hidden = state.example;
  $("session-controls").hidden = state.example;
  $("example-controls").hidden = !state.example;
  $("session-title").textContent = state.example ? "Recorded session · 10 turns" : "Practice session";
  $("case-summary").textContent = state.example && $("recording").value === "policy" ? "Archived TOPAS simulation · Anxiety at work" : "Jordan, 31 · Anxiety in work meetings";
  $("review-title").textContent = state.example && $("recording").value === "policy" ? "Recorded policy trace" : "Intervention feedback";
  $("example").textContent = state.example ? "Back to practice" : "10-turn example";
  $("access").textContent = state.code ? "Sign out" : "Sign in";
  controls();
}

function controls() {
  for (const id of ["example", "access", "new-session", "recording"]) $(id).disabled = state.busy;
  $("model").disabled = state.busy || Boolean(state.session);
  $("message").readOnly = state.busy || state.ended;
  $("send").disabled = state.busy || state.ended;
}

function section(id, name) {
  if (!visible.has(id)) return null;
  const container = element("section", undefined, "trace-section");
  container.append(element("h3", name));
  $("trace").append(container);
  return container;
}

function showStates(container, label, rows) {
  container.append(element("h3", label));
  const changed = rows.filter((row) => row.changed);
  function list(items) {
    const dl = element("dl");
    for (const row of items) {
      const value = Array.isArray(row.value) ? row.value.join(", ") : row.value ?? "Unknown";
      const previous = Array.isArray(row.previous) ? row.previous.join(", ") : row.previous;
      dl.append(element("dt", row.name), element("dd", row.changed && previous ? `${previous} → ${value}` : value));
    }
    return dl;
  }
  container.append(changed.length ? list(changed) : element("p", "No changes recorded on this turn.", "muted"));
  if (rows.length) {
    const all = element("details");
    all.append(element("summary", `All ${rows.length} dimensions`), list(rows));
    container.append(all);
  }
}

function bars(title, rows) {
  const container = element("div", undefined, "bars");
  const hasQ = rows.some((row) => Number.isFinite(row.q));
  container.append(element("h4", `${title} · ${hasQ ? "Critic Q-values" : "Policy probability"}`));
  if (!hasQ) container.append(element("p", "Critic Q-values unavailable for this turn.", "muted"));
  const value = (row) => hasQ ? row.q : row.probability;
  const values = rows.map(value).filter(Number.isFinite);
  const min = hasQ ? Math.min(0, ...values) : 0;
  const max = hasQ ? Math.max(0, ...values) : 1;
  const position = (n) => 100 * (n - min) / (max - min || 1);
  for (const row of rows) {
    const amount = value(row);
    const item = element("div", undefined, `bar-row${row.selected ? " selected" : ""}`);
    const label = element("div", undefined, "bar-label");
    label.append(element("span", row.selected ? `${row.name} (selected)` : row.name),
      element("span", Number.isFinite(amount) ? (hasQ ? amount.toFixed(3) : `${(amount * 100).toFixed(1)}%`) : "Unavailable", "bar-value"));
    const track = element("div", undefined, "track");
    track.setAttribute("aria-hidden", "true");
    const zero = element("span", undefined, "zero");
    zero.style.left = `${position(0)}%`;
    track.append(zero);
    if (Number.isFinite(amount)) {
      const fill = element("span", undefined, "fill");
      fill.style.left = `${Math.min(position(0), position(amount))}%`;
      fill.style.width = `${Math.abs(position(amount) - position(0))}%`;
      track.append(fill);
    }
    item.append(label, track);
    container.append(item);
  }
  return container;
}

function showReview(index) {
  state.selected = index;
  for (const button of $("transcript").querySelectorAll("button")) button.setAttribute("aria-pressed", String(Number(button.dataset.turn) === index));
  const turn = state.turns[index];
  $("review-turn").textContent = turn ? `Turn ${index + 1}` : "";
  $("review-content").replaceChildren();
  $("trace").replaceChildren();
  const decision = turn?.decision;
  $("toggles").hidden = !turn;
  for (const button of $("toggles").querySelectorAll("button")) {
    button.hidden = button.dataset.section !== "states" && !decision;
    button.setAttribute("aria-pressed", String(visible.has(button.dataset.section)));
  }
  if (!turn) return;
  if (turn.feedback) {
    if (turn.feedback.action && !decision) $("review-content").append(element("h3", turn.feedback.action));
    $("review-content").append(element("p", turn.feedback.feedback, "review-copy"), element("h3", "Try saying"),
      element("p", turn.feedback.alternative, "alternative"));
  } else if (state.example) {
    $("review-content").append(element("p", "This recording contains policy decisions and patient states.", "muted"));
  }
  if (decision) {
    const subgoal = section("subgoal", state.example ? "Subgoal" : "Suggested subgoal");
    subgoal?.append(element("p", decision.subgoal || "No active subgoal"));
    if (subgoal && Number.isFinite(decision.termination_probability)) subgoal.append(element("p",
      `${decision.ended_option ? "Previous option ended" : "Previous option continued"} · ${(100 * decision.termination_probability).toFixed(1)}% termination probability`, "muted"));
    section("primitive", state.example ? "Primitive action" : "Suggested primitive action")?.append(element("p", decision.action || "No action selected"));
    const memory = section("memory", "Retrieved memory");
    if (memory) {
      if (decision.memory_types?.length) memory.append(element("p", decision.memory_types.join(" · "), "muted"));
      if (decision.memory?.length) {
        const list = element("ul");
        for (const fact of decision.memory) list.append(element("li", fact));
        memory.append(list);
      } else memory.append(element("p", decision.memory_supported ? "No facts were retrieved on this turn." : "Memory is unavailable for this recording.", "muted"));
    }
    const scores = section("scores", "Candidate scores");
    if (scores && decision.options?.length) scores.append(bars("Options", decision.options));
    if (scores && decision.actions?.length) scores.append(bars("Actions within the selected option", decision.actions));
    if (scores && !decision.options?.length && !decision.actions?.length) scores.append(element("p", "No candidate scores recorded.", "muted"));
  }
  const states = section("states", "Conversation states");
  if (states) {
    if (decision?.states?.length) showStates(states, "TOPAS conversation probe", decision.states);
    showStates(states, "Simulated patient dimensions", turn.patient_states || []);
    if (turn.state_retained) states.append(element("p", "The simulator retained the previous valid state.", "muted"));
  }
}

function appendTurn(turn, index) {
  const previousTurn = element("div", undefined, "message therapist");
  const button = element("button", turn.therapist, "bubble");
  button.dataset.turn = index;
  button.addEventListener("click", () => showReview(index));
  previousTurn.append(element("span", state.example ? "Therapist" : "You · Therapist"), button);
  const reply = element("div", undefined, "message patient");
  reply.append(element("span", "Patient"), element("p", turn.utterance, "bubble"));
  $("transcript").append(previousTurn, reply);
}

function drawConversation() {
  $("transcript").replaceChildren();
  state.turns.forEach(appendTurn);
  $("turn-count").textContent = state.turns.length ? `${state.turns.length} turns` : "";
  const target = state.example ? 0 : state.turns.length - 1;
  showReview(target);
  $("transcript").scrollTop = state.example ? 0 : $("transcript").scrollHeight;
}

async function clearSession() {
  if (state.session) {
    await api(`sessions/${state.session}`, "DELETE").catch(() => {});
  }
  Object.assign(state, { session: null, turns: [], selected: -1, ended: false });
  $("message").value = "";
  $("chat-status").textContent = "";
  drawConversation();
}

$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (state.busy) return;
  const submit = event.target.querySelector("button");
  const code = $("access-code").value.trim();
  state.busy = true;
  controls();
  submit.disabled = true;
  $("login-status").textContent = "";
  try {
    const result = await api("health", "GET", undefined, code);
    if (result.service !== "topas-practice") throw new Error("The practice backend is awaiting its server update.");
    if (endpoint && result.mode !== "live") throw new Error("Live practice is temporarily unavailable.");
    state.code = code;
    $("access-code").value = "";
    screens();
    $("message").focus();
  } catch (error) {
    $("login-status").textContent = error.message;
  } finally {
    state.busy = false;
    controls();
    submit.disabled = false;
  }
});

$("access").addEventListener("click", async () => {
  state.busy = true;
  controls();
  await clearSession();
  state.code = "";
  state.example = false;
  state.busy = false;
  screens();
  $("access-code").focus();
});

$("example").addEventListener("click", async () => {
  if (state.example) {
    await clearSession();
    state.example = false;
    screens();
    return;
  }
  await loadRecording("gpt");
});

$("recording").addEventListener("change", (event) => loadRecording(event.target.value));

async function loadRecording(name) {
  state.busy = true;
  controls();
  try {
    const result = await fetch(name === "policy" ? "example.json" : "example-gpt41.json");
    if (!result.ok) throw new Error("Example unavailable.");
    const example = await result.json();
    await clearSession();
    $("recording").value = name;
    state.example = true;
    state.turns = example.turns;
    screens();
    drawConversation();
  } catch (error) {
    $(state.code ? "chat-status" : "login-status").textContent = error.message;
  } finally {
    state.busy = false;
    controls();
  }
}

$("new-session").addEventListener("click", async () => {
  state.busy = true;
  controls();
  await clearSession();
  state.busy = false;
  controls();
  $("message").focus();
});

$("toggles").addEventListener("click", (event) => {
  const key = event.target.dataset.section;
  if (!key) return;
  if (visible.has(key)) visible.delete(key);
  else visible.add(key);
  showReview(state.selected);
});

$("composer").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!state.code || state.example || state.busy || state.ended) return;
  const message = $("message").value.trim();
  if (!message) return;
  state.busy = true;
  controls();
  $("chat-status").textContent = "Generating the patient reply and feedback…";
  try {
    if (!state.session) state.session = (await api("sessions", "POST", { mode: $("model").value })).session_id;
    const turn = await api(`sessions/${state.session}/turns`, "POST", { message, turn: state.turns.length + 1 });
    state.turns.push({ ...turn, therapist: message });
    state.ended = turn.ended;
    $("message").value = "";
    $("chat-status").textContent = turn.ended ? "Session complete." : "";
    drawConversation();
  } catch (error) {
    if (error.status === 410) {
      if (state.turns.length) state.ended = true;
      else state.session = null;
    }
    $("chat-status").textContent = error.message;
  } finally {
    state.busy = false;
    controls();
  }
});

screens();
