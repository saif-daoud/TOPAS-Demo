const $ = (id) => document.getElementById(id);
const endpoint = location.hostname === "saif-daoud.github.io" ? "https://polka-evasive-pleat.ngrok-free.dev" : "";

// Option values are the backend's `mode` IDs.
const OPTIONS = { gpt: "GPT-4.1", "topas-gpt": "GPT-4.1 + TOPAS", qwen: "Qwen", "topas-qwen": "Qwen + TOPAS", topas: "TOPAS" };
const ORDER = ["gpt", "topas-gpt", "qwen", "topas-qwen"];
// The fictional patient of the recorded example, also used with servers that offer no patient choice.
const JORDAN = { id: null, name: "Jordan, 31", initial: "J", about: "Anxiety in work meetings", reply: "Jordan" };
const EXAMPLE = { file: "example-gpt41.json", therapist: "Therapist" };
// TOPAS shows the top primitive actions of its subgoal, by value.
const TOP = 3;
// How the therapist's subgoal compares with TOPAS: its subgoal, another of the top subgoals by value, or another subgoal.
const VERDICTS = { best: "Best option", good: "Good option", alternative: "Alternative" };
const verdictOf = (feedback) => (feedback?.verdict === "other" ? "alternative" : VERDICTS[feedback?.verdict] ? feedback.verdict : null);
// After this many idle seconds (the server reports its own value) the session gives its model back; the next message resumes it.
const IDLE_DEFAULT = 180;
const PING_EVERY = 30000;

// One conversation per patient, kept while signed in. The open patient's conversation is spread on `state`.
const freshChat = () => ({ session: null, sessionModes: [], turns: [], ended: false, endedReason: "", open: new Set(), paused: false, lastSeen: 0, lastPing: 0, draft: "" });
const CHAT_KEYS = Object.keys(freshChat());

const state = {
  code: "", view: "patients", shown: "", patients: [JORDAN], patient: null, chats: {},
  example: false, exampleModes: [], choice: [], busy: false, pending: null, idle: IDLE_DEFAULT, canPing: true,
  ...freshChat(),
};
let timer = null;

/* ---------- Helpers ---------- */

function h(tag, props, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value == null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat(Infinity)) if (child != null && child !== false) node.append(child);
  return node;
}

function chevron() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "chev");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "M6 9l6 6 6-6");
  svg.append(path);
  return svg;
}

const asList = (value) => (Array.isArray(value) ? value : value == null ? [] : [value]);
const known = (value) => asList(value).filter((item) => item != null && item !== "" && String(item).toLowerCase() !== "unknown");
const plural = (n, word) => `${n} ${n === 1 ? word : `${word}s`}`;
const firstName = (name) => name.split(/[\s,]/)[0];
const optionInputs = () => [...document.querySelectorAll('input[name="option"]')];
const byOrder = (modes) => [...modes].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
const selectedModes = () => byOrder(optionInputs().filter((input) => input.checked).map((input) => input.value));
const setSelected = (modes) => { for (const input of optionInputs()) input.checked = modes.includes(input.value); };
const choosing = () => state.patients.length > 1;
const chatKey = (id) => id ?? "jordan";
const patientById = (id) => state.patients.find((item) => item.id === id) || state.patients[0];
const currentPatient = () => (state.example ? JORDAN : patientById(state.patient));
const conditionOf = (patient) => patient.condition || (patient.about || "").split(" · ")[0];
const view = () => (state.example ? "chat" : !state.code ? "login" : choosing() && state.patient === null ? "patients" : choosing() ? state.view : "chat");

function caseInfo() {
  const patient = currentPatient();
  const about = patient.occupation ? [conditionOf(patient), patient.occupation].filter(Boolean).join(" · ") : patient.about;
  return { patient: patient.name, initial: patient.initial, about: `${about} · Simulated patient`,
    reply: patient.reply || firstName(patient.name), therapist: state.example ? EXAMPLE.therapist : "You" };
}

// Older servers return one `feedback` and `decision`; newer ones return `reviews`, one per option.
function reviewsOf(turn, mode) {
  return Array.isArray(turn.reviews) ? turn.reviews : [{ mode, feedback: turn.feedback ?? null, decision: turn.decision ?? null }];
}

/* ---------- Conversations per patient ---------- */

function stash() {
  if (state.example || !state.code) return;
  const chat = Object.fromEntries(CHAT_KEYS.map((key) => [key, state[key]]));
  chat.draft = $("message").value;
  state.chats[chatKey(state.patient)] = chat;
}

function restore(id) {
  state.patient = id;
  Object.assign(state, freshChat(), state.chats[chatKey(id)] || {});
  $("message").value = state.draft || "";
  setSelected(state.session ? state.sessionModes : state.choice);
  setStatus("");
}

function chatOf(id) {
  return id === state.patient && !state.example ? state : state.chats[chatKey(id)];
}

// Leaving a patient keeps the conversation; the server gives its model to others until the next message.
function leaveChat() {
  stash();
  if (state.session && !state.ended) api(`sessions/${state.session}/pause`, "POST").catch(() => {});
}

function openPatient(id) {
  if (state.busy) return;
  if (id !== state.patient) {
    leaveChat();
    restore(id);
  }
  state.view = "chat";
  screens();
  $("message").focus();
}

function showPatients() {
  if (state.busy || state.example) return;
  leaveChat();
  state.view = "patients";
  screens();
}

/* ---------- API ---------- */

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
  const busy = response.status === 503 && /busy|full|GPU/i.test(data?.detail || "");
  const error = new Error(response.status === 401 ? "Check the access code." : response.status === 404 ?
    "The practice backend is awaiting its server update." : busy ? "The practice server is full right now. Please try again in a few minutes." :
    typeof data?.detail === "string" ? data.detail : "Request failed. Try again.");
  error.status = response.status;
  throw error;
}

/* ---------- Feedback content ---------- */

// The TOP actions by value, or by probability when values are missing.
function topActions(rows = []) {
  const hasQ = rows.some((row) => Number.isFinite(row.q));
  const score = (row) => (hasQ ? row.q : row.probability);
  const scored = rows.filter((row) => Number.isFinite(score(row))).sort((a, b) => score(b) - score(a));
  if (!scored.length) return { hasQ, items: [] };
  // Bars place each value between the lowest and the highest action of the subgoal.
  const high = score(scored[0]);
  const span = high - score(scored[scored.length - 1]);
  return { hasQ, items: scored.slice(0, TOP).map((row) => ({ row, strength: span > 1e-9 ? 1 - (high - score(row)) / span : 1, score: score(row) })) };
}

const formatValue = (value) => `${value < 0 ? "−" : ""}${Math.abs(value).toFixed(2)}`;

// Every part of the feedback is a titled field; `tone` colors it by verdict.
function section(title, content, { aside, tone, css } = {}) {
  return h("section", { class: "fb-section" },
    h("h4", {}, h("span", { text: title }), aside ? h("span", { class: "aside", text: aside }) : null),
    h("div", { class: ["field", tone ? `v-${tone}` : "", css || ""].join(" ").trim() }, content));
}

function limited(items, limit, render, css) {
  const list = h("ul", { class: css }, items.map((item, i) => {
    const row = render(item);
    if (i >= limit) row.hidden = true;
    return row;
  }));
  if (items.length <= limit) return list;
  const more = h("button", { type: "button", class: "link small", text: `Show ${items.length - limit} more` });
  more.addEventListener("click", () => {
    for (const row of list.children) row.hidden = false;
    more.remove();
  });
  return h("div", {}, list, more);
}

function stateRow(row) {
  const name = h("span", { class: "state-name", text: row.name });
  if (Array.isArray(row.value) && known(row.previous).length) {
    // For multi-valued dimensions, show only what was added or removed.
    const before = known(row.previous);
    const after = known(row.value);
    return h("li", {}, name, h("span", { class: "state-value" },
      after.filter((item) => !before.includes(item)).map((item) => h("span", { class: "plus", text: `+ ${item}` })),
      before.filter((item) => !after.includes(item)).map((item) => h("span", { class: "minus", text: `− ${item}` }))));
  }
  const now = known(row.value).join(", ") || "unknown";
  const before = known(row.previous).join(", ");
  return h("li", {}, name,
    h("span", { class: "state-value" }, before ? [h("span", { class: "was", text: before }), h("span", { class: "arrow", text: " → " })] : null, h("strong", { text: now })));
}

function feedbackSection(feedback) {
  return feedback?.feedback ? section("Feedback", h("p", { text: feedback.feedback })) : null;
}

// Subgoal level: green when the therapist chose the TOPAS subgoal, otherwise the TOPAS subgoal is the alternative.
function subgoalSection(decision, feedback) {
  if (!decision.subgoal) return null;
  const yours = feedback?.your_option;
  const verdict = verdictOf(feedback);
  if (!yours || !verdict) return section("Subgoal", h("p", { class: "strong", text: decision.subgoal }));
  if (verdict === "best") {
    return section("Subgoal", [h("span", { class: "field-label", text: "✓ You chose the best subgoal" }), h("p", { class: "strong", text: decision.subgoal })], { tone: "best" });
  }
  return section("Subgoal", h("dl", { class: "compare" },
    h("dt", { text: "Yours" }), h("dd", { class: "was-goal", text: yours }),
    h("dt", { text: "Alternative" }), h("dd", {}, h("strong", { text: decision.subgoal }))), { tone: verdict });
}

// Only the top actions of the TOPAS subgoal, by value. The therapist's action is tagged when it is one of them.
function actionsSection(decision, feedback) {
  const ranking = topActions(decision.actions);
  if (!ranking.items.length) return null;
  const yours = feedback?.your_option === decision.subgoal ? feedback?.your_action : null;
  return section(`Top ${TOP} actions for this subgoal`, h("ul", { class: "actions" }, ranking.items.map(({ row, strength, score }) =>
    h("li", {},
      h("div", { class: "action-line" },
        h("span", { class: "action-name" }, row.name, row.name === yours ? h("span", { class: "tag yours", text: "yours" }) : null),
        ranking.hasQ ? h("span", { class: "action-value", text: formatValue(score) }) : null),
      ranking.hasQ ? h("span", { class: "bar", "aria-hidden": "true" }, h("span", { style: `width:${Math.round(8 + strength * 92)}%` })) : null))),
  { aside: ranking.hasQ ? "Value" : null });
}

function alternativeSection(feedback) {
  if (!feedback?.alternative) return null;
  const verdict = verdictOf(feedback);
  return section(verdict === "best" ? "Another way to say it" : "Try saying", h("p", { class: "say", text: feedback.alternative }), { tone: verdict, css: "quote" });
}

function conversationState(states = []) {
  const changed = states.filter((row) => row.changed);
  if (!changed.length) return section("Conversation state", h("p", { class: "muted", text: "No changes" }));
  if (changed.every((row) => row.previous == null)) {
    return section("Conversation state", h("p", { class: "muted", text: `First reading of the conversation (${plural(changed.length, "dimension")})` }));
  }
  return section("Conversation state changes", limited(changed, 4, stateRow, "states"));
}

function memorySection(decision) {
  if (!decision.memory_supported && !decision.memory?.length) return null;
  return section("Memory retrieved", decision.memory?.length ? h("ul", { class: "memory" }, decision.memory.map((fact) => h("li", { text: fact }))) :
    h("p", { class: "muted", text: "Nothing retrieved" }));
}

// Only what this turn adds to or changes in the session memory. TOPAS updates it when a subgoal ends.
function storedSection(decision) {
  if (!Array.isArray(decision.memory_stored)) return null;
  const rows = decision.memory_stored;
  return section("Memory stored this turn", rows.length ? limited(rows, 4, (row) => h("li", {},
    h("span", { class: `tag ${row.change === "updated" ? "updated" : "new"}`, text: row.change === "updated" ? "updated" : "new" }),
    h("span", { class: "stored-text", text: row.text }),
    row.kind && row.kind !== "Link" ? h("span", { class: "stored-kind", text: row.kind }) : null), "stored") :
    h("p", { class: "muted", text: "Nothing new. Memory is updated when a subgoal ends." }));
}

function cardBody(review) {
  const { feedback, decision } = review;
  if (!decision) return [feedbackSection(feedback), alternativeSection(feedback)];
  return [
    feedbackSection(feedback),
    subgoalSection(decision, feedback),
    actionsSection(decision, feedback),
    alternativeSection(feedback),
    storedSection(decision),
    memorySection(decision),
    conversationState(decision.states),
  ];
}

function toggle(key, container) {
  const open = !state.open.has(key);
  if (open) state.open.add(key);
  else state.open.delete(key);
  container.classList.toggle("open", open);
  container.querySelector(":scope > .toggle").setAttribute("aria-expanded", String(open));
  container.querySelector(":scope > .panel").hidden = !open;
}

function feedbackCard(index, mode, review) {
  const key = `${index}:${mode}`;
  const open = Boolean(review) && state.open.has(key);
  const id = `fb-${index}-${mode}`;
  const card = h("article", { class: `fb opt-${mode}${open ? " open" : ""}${review ? "" : " missing"}` });
  const verdict = verdictOf(review?.feedback);
  // TOPAS cards name the subgoal the verdict refers to; the others name their suggested move.
  const summary = review ? review.decision?.subgoal || review.feedback?.action || "Feedback" : "Not available for this turn";
  card.append(
    h("button", { type: "button", class: "toggle fb-head", "aria-expanded": String(open), "aria-controls": id, disabled: !review, onclick: () => toggle(key, card) },
      h("span", { class: "fb-option", text: OPTIONS[mode] || mode }),
      verdict ? h("span", { class: `verdict v-${verdict}`, text: VERDICTS[verdict] }) : null,
      h("span", { class: "fb-summary", text: summary }), chevron()),
    h("div", { id, class: "panel fb-body", hidden: !open }, review ? cardBody(review) : null));
  return card;
}

/* ---------- Conversation ---------- */

function patientChanges(turn, index) {
  const rows = (turn.patient_states || []).filter((row) => row.changed && (known(row.value).join() !== known(row.previous).join()));
  if (!rows.length) return null;
  const key = `${index}:patient`;
  const open = state.open.has(key);
  const box = h("div", { class: `patient-state${open ? " open" : ""}` });
  box.append(
    h("button", { type: "button", class: "toggle state-toggle", "aria-expanded": String(open), onclick: () => toggle(key, box) }, `State changes (${rows.length})`, chevron()),
    h("div", { class: "panel", hidden: !open }, h("ul", { class: "states" }, rows.map(stateRow))));
  return box;
}

function therapistMessage(text, label) {
  return h("div", { class: "msg therapist" }, h("span", { class: "who", text: label }), h("p", { class: "bubble", text }));
}

function patientMessage(body, extra) {
  const info = caseInfo();
  return h("div", { class: "msg patient" }, h("span", { class: "avatar sm", "aria-hidden": "true", text: info.initial }),
    h("div", { class: "msg-body" }, h("span", { class: "who", text: info.reply }), body, extra));
}

function modesFor(turn) {
  if (state.example) return state.exampleModes;
  return state.sessionModes.length ? state.sessionModes : turn.reviews.map((review) => review.mode);
}

function turnRow(turn, index) {
  const info = caseInfo();
  return h("div", { class: "turn", id: `turn-${index}` },
    h("div", { class: "convo" }, therapistMessage(turn.therapist, `${info.therapist} · Turn ${index + 1}`),
      patientMessage(h("p", { class: "bubble", text: turn.utterance }), patientChanges(turn, index))),
    h("div", { class: "feedback", role: "group", "aria-label": `Feedback on turn ${index + 1}` },
      modesFor(turn).map((mode) => feedbackCard(index, mode, turn.reviews.find((review) => review.mode === mode)))));
}

function pendingRow() {
  const modes = state.sessionModes.length ? state.sessionModes : selectedModes();
  return h("div", { class: "turn pending" },
    h("div", { class: "convo" }, therapistMessage(state.pending.therapist, "You · Sending…"),
      patientMessage(h("div", { class: "bubble dots", "aria-hidden": "true" }, h("span"), h("span"), h("span")),
        h("span", { class: "wait" }, "Replying · ", h("span", { id: "wait-timer", text: "0:00" })))),
    h("div", { class: "feedback" }, modes.map((mode) => h("article", { class: `fb opt-${mode} loading` },
      h("div", { class: "fb-head" }, h("span", { class: "fb-option", text: OPTIONS[mode] }), h("span", { class: "fb-summary", text: "Generating feedback…" }))))));
}

function renderTranscript() {
  const rows = state.turns.map(turnRow);
  if (state.pending) rows.push(pendingRow());
  if (!rows.length && !state.example) {
    rows.push(h("div", { class: "empty" }, h("p", { text: `Select one or more options, then send your first message to ${caseInfo().reply}.` })));
  }
  $("transcript").replaceChildren(...rows);
}

/* ---------- Patients ---------- */

function chatStatus(id) {
  const chat = chatOf(id);
  if (!chat?.turns.length) return { text: "Not started", action: "Start" };
  if (chat.ended) return { text: `Ended after ${plural(chat.turns.length, "turn")}`, action: "View" };
  return { text: `In progress · ${plural(chat.turns.length, "turn")}`, action: "Continue", active: true };
}

function renderPatients() {
  $("patient-grid").replaceChildren(...state.patients.map((patient) => {
    const status = chatStatus(patient.id);
    const condition = conditionOf(patient);
    return h("article", { class: `patient-card${status.active ? " active" : ""}`, onclick: (event) => { if (!event.target.closest("button")) openPatient(patient.id); } },
      h("div", { class: "pc-head" },
        h("span", { class: "avatar", "aria-hidden": "true", text: patient.initial }),
        h("div", {}, h("h2", { text: patient.name }),
          h("p", { class: "pc-meta", text: [patient.person, patient.occupation].filter(Boolean).join(" · ") || patient.about }))),
      condition ? h("span", { class: `condition c-${condition.toLowerCase().replace(/\W+/g, "-")}`, text: condition }) : null,
      patient.summary ? h("p", { class: "pc-summary", text: patient.summary }) : null,
      h("div", { class: "pc-foot" },
        h("span", { class: `pc-status${status.active ? " active" : ""}`, text: status.text }),
        h("button", { type: "button", class: `btn small${status.action === "View" ? "" : " primary"}`,
          "aria-label": `${status.action}: ${patient.name}`, text: status.action, onclick: () => openPatient(patient.id) })));
  }));
}

/* ---------- Screens and controls ---------- */

function render() {
  const info = caseInfo();
  $("patient-avatar").textContent = info.initial;
  $("patient-name").textContent = info.patient;
  $("patient-about").textContent = info.about;
  $("change-patient").hidden = state.example || !state.code || !choosing();
  $("message").placeholder = `Message ${info.reply}…`;
  renderTranscript();
  const banner = state.example ? { text: "This is a recorded example.", action: state.code ? "Back to practice" : "Sign in to practice" } :
    state.ended ? { text: state.endedReason || `${info.reply} ended the session.`, action: "New session" } : null;
  $("banner").hidden = !banner;
  if (banner) {
    $("banner-text").textContent = banner.text;
    $("banner-action").textContent = banner.action;
  }
  $("composer").hidden = Boolean(banner);
  $("options-note").textContent = state.example ? "Options used in this example." :
    state.session ? "Locked for this session. Start a new session to change." : "Choose one or more to compare.";
  controls();
  autoGrow();
  watchIdle();
}

function screens() {
  const current = view();
  if (current !== state.shown) window.scrollTo(0, 0);
  state.shown = current;
  $("login").hidden = current !== "login";
  $("patients-screen").hidden = current !== "patients";
  $("workspace").hidden = current !== "chat";
  $("nav").hidden = current === "login";
  $("example").textContent = state.example ? "Exit example" : "Example";
  $("patients-nav").hidden = state.example || !state.code || !choosing() || current === "patients";
  $("new-session").hidden = state.example || !state.code || current !== "chat";
  $("access").textContent = state.code ? "Sign out" : "Sign in";
  if (current === "patients") renderPatients();
  else render();
  controls();
}

function controls() {
  for (const id of ["example", "example-cta", "access", "new-session", "banner-action", "patients-nav", "change-patient"]) $(id).disabled = state.busy;
  for (const button of document.querySelectorAll(".pc-foot button")) button.disabled = state.busy;
  for (const input of optionInputs()) input.disabled = state.busy || state.example || Boolean(state.session);
  $("message").readOnly = state.busy || state.ended;
  $("send").disabled = state.busy || state.ended;
}

function autoGrow() {
  const box = $("message");
  box.style.height = "auto";
  box.style.height = box.scrollHeight ? `${Math.min(box.scrollHeight, 176)}px` : "";
}

function setStatus(message, retry = false) {
  $("chat-status").textContent = message;
  $("retry").hidden = !retry;
}

function announce(message) {
  $("announce").textContent = "";
  requestAnimationFrame(() => { $("announce").textContent = message; });
}

function scrollToTurn(index) {
  const transcript = $("transcript");
  const row = $(`turn-${index}`);
  if (row) transcript.scrollTop += row.getBoundingClientRect().top - transcript.getBoundingClientRect().top - 8;
}

/* ---------- Inactivity ---------- */

const minutes = (seconds) => (seconds % 60 ? `${seconds} seconds` : plural(seconds / 60, "minute"));
const touch = () => { state.lastSeen = Date.now(); };

// Reading or typing counts as activity: tell the server at most every 30 seconds so the session keeps its model.
async function stillHere() {
  if (view() !== "chat" || !state.session || state.ended || state.busy || state.example || !state.canPing || Date.now() - state.lastPing < PING_EVERY) return;
  state.lastPing = Date.now();
  const session = state.session;
  try {
    const result = await api(`sessions/${session}/active`, "POST");
    state.idle = result.idle_seconds || state.idle;
    if (state.session === session) touch();
  } catch (error) {
    if (error.status === 410 && state.session === session) expire(error.message);
    else if (error.status === 404 || error.status === 405) state.canPing = false; // older server: only messages count
  }
}

// The server no longer has this session (it expired or the server restarted).
function expire(message) {
  if (!state.session || state.ended) return;
  if (!state.turns.length) Object.assign(state, { session: null, sessionModes: [] });
  else Object.assign(state, { ended: true, endedReason: message });
  render();
}

// Without activity the server gives the model to others. The session is kept: the next message continues it.
function watchIdle() {
  const live = view() === "chat" && state.session && !state.ended && !state.busy && !state.example && state.turns.length;
  if (live && !state.paused && state.lastSeen && Date.now() - state.lastSeen >= state.idle * 1000) state.paused = true;
  const text = live && state.paused ?
    `Paused after ${minutes(state.idle)} without activity, so others can use the model. Your next message picks up where you left off.` : "";
  if ($("idle-note").textContent !== text) $("idle-note").textContent = text;
}

/* ---------- Example, sessions and sign-in ---------- */

async function loadExample() {
  state.busy = true;
  controls();
  try {
    const result = await fetch(EXAMPLE.file);
    if (!result.ok) throw new Error("Example unavailable.");
    const example = await result.json();
    const modes = byOrder(example.modes || [example.mode || "gpt"]);
    stash();
    Object.assign(state, freshChat(), { example: true, exampleModes: modes,
      turns: example.turns.map((turn) => ({ ...turn, reviews: reviewsOf(turn, modes[0]) })) });
    setSelected(modes);
    setStatus("");
    screens();
    $("transcript").scrollTop = 0;
  } catch (error) {
    if (state.code || state.example) setStatus(error.message);
    else $("login-status").textContent = error.message;
  } finally {
    state.busy = false;
    controls();
  }
}

// Leaving the example brings back the open patient's conversation and the options the visitor had selected.
function leaveExample() {
  state.example = false;
  if (state.code) restore(state.patient);
  else {
    Object.assign(state, freshChat());
    setSelected(state.choice);
  }
  screens();
}

async function toggleExample() {
  if (state.busy) return;
  if (state.example) {
    leaveExample();
    return;
  }
  await loadExample();
}

// Start the open patient's conversation again.
async function newSession() {
  if (state.busy) return;
  if (state.turns.length && !state.ended && !confirm(`Start over with ${caseInfo().reply}? This conversation and its feedback will be cleared.`)) return;
  state.busy = true;
  controls();
  if (state.session) await api(`sessions/${state.session}`, "DELETE").catch(() => {});
  const draft = $("message").value;
  Object.assign(state, freshChat(), { busy: false });
  $("message").value = draft;
  setSelected(state.choice);
  stash();
  setStatus("");
  render();
  $("message").focus();
}

async function signOut() {
  if (state.busy) return;
  stash();
  const started = Object.values(state.chats).some((chat) => chat.turns.length && !chat.ended);
  if (started && !confirm("Sign out? Your conversations with the patients will be cleared.")) return;
  state.busy = true;
  controls();
  await Promise.all(Object.values(state.chats).filter((chat) => chat.session).map((chat) => api(`sessions/${chat.session}`, "DELETE").catch(() => {})));
  Object.assign(state, freshChat(), { code: "", chats: {}, patient: null, view: "patients", example: false, busy: false });
  $("message").value = "";
  setSelected(state.choice);
  setStatus("");
  screens();
  $("access-code").focus();
}

// Servers without a patient choice keep the fictional patient.
async function loadPatients() {
  let patients = [];
  try {
    patients = (await api("patients")).patients || [];
  } catch {
    patients = [];
  }
  state.patients = patients.length ? patients : [JORDAN];
  state.patient = patients.length > 1 ? null : state.patients[0].id;
  state.view = patients.length > 1 ? "patients" : "chat";
}

/* ---------- Events ---------- */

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
    await loadPatients();
    if (state.example) leaveExample();
    else screens();
    if (view() === "chat") $("message").focus();
  } catch (error) {
    $("login-status").textContent = error.message;
  } finally {
    state.busy = false;
    controls();
    submit.disabled = false;
  }
});

$("access").addEventListener("click", () => {
  if (state.code) signOut();
  else {
    if (state.example) leaveExample();
    $("access-code").focus();
  }
});

$("example").addEventListener("click", toggleExample);
$("example-cta").addEventListener("click", toggleExample);
$("new-session").addEventListener("click", newSession);
$("patients-nav").addEventListener("click", showPatients);
$("change-patient").addEventListener("click", showPatients);

$("banner-action").addEventListener("click", () => {
  if (!state.example) return newSession();
  leaveExample();
  if (state.code) $("message").focus();
  else $("access-code").focus();
});

for (const input of optionInputs()) {
  input.addEventListener("change", () => {
    if (!selectedModes().length) {
      input.checked = true;
      $("options-note").textContent = "Keep at least one option selected.";
      return;
    }
    state.choice = selectedModes();
    render();
  });
}

$("message").addEventListener("input", autoGrow);
$("message").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $("composer").requestSubmit();
  }
});
$("retry").addEventListener("click", () => $("composer").requestSubmit());

$("composer").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!state.code || state.example || state.busy || state.ended) return;
  const message = $("message").value.trim();
  if (!message) return;
  state.busy = true;
  state.pending = { therapist: message };
  setStatus("");
  $("message").value = "";
  render();
  $("transcript").scrollTop = $("transcript").scrollHeight;
  const started = Date.now();
  timer = setInterval(() => {
    const seconds = Math.floor((Date.now() - started) / 1000);
    const clock = $("wait-timer");
    if (clock) clock.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  }, 1000);
  let added = -1;
  const post = async () => {
    if (!state.session) {
      const modes = selectedModes();
      const patient = currentPatient().id;
      // `mode` keeps older servers working; they return feedback for the first option only.
      const created = await api("sessions", "POST", patient ? { mode: modes[0], modes, patient } : { mode: modes[0], modes });
      Object.assign(state, { session: created.session_id, sessionModes: modes, idle: created.idle_seconds || IDLE_DEFAULT });
    }
    return api(`sessions/${state.session}/turns`, "POST", { message, turn: state.turns.length + 1 });
  };
  try {
    let turn;
    try {
      turn = await post();
    } catch (error) {
      // A session that closed before its first reply has nothing to keep: start a new one.
      if (error.status !== 410 || state.turns.length) throw error;
      Object.assign(state, { session: null, sessionModes: [] });
      turn = await post();
    }
    state.turns.push({ ...turn, therapist: message, reviews: reviewsOf(turn, state.sessionModes[0]) });
    state.ended = turn.ended;
    state.paused = false;
    added = state.turns.length - 1;
    announce(`${caseInfo().reply} replied. Feedback is ready.`);
  } catch (error) {
    if (error.status === 410) {
      if (state.turns.length) Object.assign(state, { ended: true, endedReason: error.message });
      else Object.assign(state, { session: null, sessionModes: [] });
    }
    if (!state.ended) $("message").value = message;
    setStatus(error.message, !state.ended && error.status !== 401);
  } finally {
    clearInterval(timer);
    touch();
    state.pending = null;
    state.busy = false;
    stash();
    render();
    if (added >= 0) scrollToTurn(added);
    if (!state.ended) $("message").focus({ preventScroll: true });
  }
});

for (const type of ["keydown", "pointerdown", "wheel", "touchstart"]) $("workspace").addEventListener(type, stillHere, { passive: true });
$("transcript").addEventListener("scroll", stillHere, { passive: true });
setInterval(watchIdle, 1000);

state.choice = selectedModes();
screens();
