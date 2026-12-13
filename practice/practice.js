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
// How the therapist's subgoal and action compare with TOPAS (the server labels the message with the TOPAS action space).
const VERDICTS = { best: "Best option", good: "Good option", other: "Try another" };
// After this many idle seconds (the server reports its own value) the session gives its model back; the next message resumes it.
const IDLE_DEFAULT = 180;
const PING_EVERY = 30000;

const state = {
  code: "", session: null, sessionModes: [], turns: [], example: false, exampleModes: [], choice: [],
  patients: [JORDAN], patient: null, busy: false, ended: false, endedReason: "", pending: null, open: new Set(),
  idle: IDLE_DEFAULT, lastSeen: 0, lastPing: 0, canPing: true, paused: false,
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
const currentPatient = () => (state.example ? JORDAN : state.patients.find((item) => item.id === state.patient) || state.patients[0]);
function caseInfo() {
  const patient = currentPatient();
  return { patient: patient.name, initial: patient.initial, about: `${patient.about} · Simulated patient`,
    reply: patient.reply || firstName(patient.name), therapist: state.example ? EXAMPLE.therapist : "You" };
}
const optionInputs = () => [...document.querySelectorAll('input[name="option"]')];
const byOrder = (modes) => [...modes].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
const selectedModes = () => byOrder(optionInputs().filter((input) => input.checked).map((input) => input.value));
const setSelected = (modes) => { for (const input of optionInputs()) input.checked = modes.includes(input.value); };

// Older servers return one `feedback` and `decision`; newer ones return `reviews`, one per option.
function reviewsOf(turn, mode) {
  return Array.isArray(turn.reviews) ? turn.reviews : [{ mode, feedback: turn.feedback ?? null, decision: turn.decision ?? null }];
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

// The TOP actions by value (by probability when values are missing), and the TOPAS action if it is not among them.
function topActions(rows = []) {
  const hasQ = rows.some((row) => Number.isFinite(row.q));
  const score = (row) => (hasQ ? row.q : row.probability);
  const scored = rows.filter((row) => Number.isFinite(score(row))).sort((a, b) => score(b) - score(a));
  if (!scored.length) return { hasQ, items: [] };
  const items = scored.slice(0, TOP);
  const chosen = scored.find((row) => row.selected);
  if (chosen && !items.includes(chosen)) items.push(chosen);
  // Bars place each value between the lowest and the highest action of the subgoal.
  const high = score(scored[0]);
  const span = high - score(scored[scored.length - 1]);
  return { hasQ, items: items.map((row) => ({ row, strength: span > 1e-9 ? 1 - (high - score(row)) / span : 1, score: score(row) })) };
}

const formatValue = (value) => `${value < 0 ? "−" : ""}${Math.abs(value).toFixed(2)}`;

function section(title, content, aside) {
  return h("section", { class: "fb-section" }, h("h4", {}, h("span", { text: title }), aside ? h("span", { class: "aside", text: aside }) : null), content);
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

function actionsSection(decision, feedback) {
  const ranking = topActions(decision.actions);
  if (!ranking.items.length) return decision.action ? section("Suggested action", h("p", { class: "strong", text: decision.action })) : null;
  // The therapist's action is placed among them only when it serves the same subgoal.
  const sameSubgoal = feedback?.your_option === decision.subgoal;
  const yours = sameSubgoal ? feedback?.your_action : null;
  const verdict = feedback?.verdict;
  const listed = ranking.items.some(({ row }) => row.name === yours);
  const note = !feedback?.your_option ? null : !sameSubgoal ?
    (feedback.your_action ? h("p", { class: "muted small", text: `Your action, ${feedback.your_action}, serves another subgoal.` }) : null) :
    !listed ? h("p", { class: "yours-note v-other", text: yours ? `Your action, ${yours}, is not in the top ${TOP}.` : "Your message did not match an action of this subgoal." }) : null;
  return section(`Top ${TOP} actions for this subgoal`, [
    h("ul", { class: "actions" }, ranking.items.map(({ row, strength, score }) => {
      const mine = row.name === yours;
      return h("li", { class: [row.selected ? "selected" : "", mine ? `yours v-${verdict}` : ""].join(" ").trim() || null },
        h("div", { class: "action-line" },
          h("span", { class: "action-name" }, row.name, row.selected ? h("span", { class: "tag", text: "TOPAS" }) : null,
            mine ? h("span", { class: "tag yours", text: "yours" }) : null),
          ranking.hasQ ? h("span", { class: "action-value", text: formatValue(score) }) : null),
        ranking.hasQ ? h("span", { class: "bar", "aria-hidden": "true" }, h("span", { style: `width:${Math.round(8 + strength * 92)}%` })) : null);
    })),
    note,
  ], ranking.hasQ ? "Value" : null);
}

// Subgoal level: green when the therapist chose the TOPAS subgoal, otherwise the TOPAS subgoal is the alternative, in red.
function subgoalSection(decision, feedback) {
  if (!decision.subgoal) return null;
  const yours = feedback?.your_option;
  if (!yours) return section("Subgoal", h("p", { class: "strong", text: decision.subgoal }));
  if (yours === decision.subgoal) {
    return section("Subgoal", h("div", { class: "pick v-best" }, h("span", { class: "pick-label", text: "✓ You chose the best subgoal" }), h("p", { class: "strong", text: decision.subgoal })));
  }
  return section("Subgoal", h("div", { class: "pick v-other" },
    h("p", {}, h("span", { class: "pick-label", text: "Yours" }), h("span", { class: "was-goal", text: yours })),
    h("p", {}, h("span", { class: "pick-label", text: "Alternative" }), h("strong", { text: decision.subgoal }))));
}

function alternativeSection(feedback) {
  if (!feedback?.alternative) return null;
  const verdict = feedback.verdict;
  return section(verdict === "best" ? "Another way to say it" : "Try saying",
    h("blockquote", { class: VERDICTS[verdict] ? `v-${verdict}` : null, text: feedback.alternative }));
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
  const text = feedback?.feedback ? section("Feedback", h("p", { text: feedback.feedback })) : null;
  if (!decision) return [text, alternativeSection(feedback)];
  return [
    text,
    subgoalSection(decision, feedback),
    alternativeSection(feedback),
    actionsSection(decision, feedback),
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
  const verdict = review?.feedback?.verdict;
  const yours = verdict === "best" || verdict === "good" ? review.feedback.your_action : null;
  const summary = review ? yours || review.decision?.action || review.feedback?.action || "Feedback" : "Not available for this turn";
  card.append(
    h("button", { type: "button", class: "toggle fb-head", "aria-expanded": String(open), "aria-controls": id, disabled: !review, onclick: () => toggle(key, card) },
      h("span", { class: "fb-option", text: OPTIONS[mode] || mode }),
      VERDICTS[verdict] ? h("span", { class: `verdict v-${verdict}`, text: VERDICTS[verdict] }) : null,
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
    const choose = state.patients.length > 1 ? "Choose a patient and one or more options" : "Select one or more options";
    rows.push(h("div", { class: "empty" }, h("p", { text: `${choose}, then send your first message to ${caseInfo().reply}.` })));
  }
  $("transcript").replaceChildren(...rows);
}

/* ---------- Screens and controls ---------- */

function render() {
  const info = caseInfo();
  const choosing = !state.example && state.patients.length > 1;
  $("patient-avatar").textContent = info.initial;
  $("patient-name").textContent = info.patient;
  $("patient-name").hidden = choosing;
  $("patient-label").hidden = !choosing;
  $("patient").hidden = !choosing;
  if (choosing) $("patient").value = currentPatient().id;
  $("patient-about").textContent = choosing ? info.about.split(" · ").slice(1).join(" · ") : info.about;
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
    state.session ? (state.patients.length > 1 ? "Patient and options are locked for this session. Start a new session to change." :
      "Locked for this session. Start a new session to change.") : "Choose one or more to compare.";
  controls();
  autoGrow();
  watchIdle();
}

function screens() {
  const inSession = Boolean(state.code || state.example);
  if (inSession === $("workspace").hidden) window.scrollTo(0, 0);
  $("login").hidden = inSession;
  $("workspace").hidden = !inSession;
  $("nav").hidden = !inSession;
  $("example").textContent = state.example ? "Exit example" : "Example";
  $("new-session").hidden = state.example || !state.code;
  $("access").textContent = state.code ? "Sign out" : "Sign in";
  render();
}

function controls() {
  for (const id of ["example", "example-cta", "access", "new-session", "banner-action"]) $(id).disabled = state.busy;
  for (const input of optionInputs()) input.disabled = state.busy || state.example || Boolean(state.session);
  $("patient").disabled = state.busy || state.example || Boolean(state.session);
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

function confirmLeave() {
  return !state.turns.length || state.example || state.ended || confirm("Leave this session? The conversation and its feedback will be cleared.");
}

async function clearSession(keepDraft = false) {
  if (state.session) await api(`sessions/${state.session}`, "DELETE").catch(() => {});
  Object.assign(state, { session: null, sessionModes: [], turns: [], ended: false, endedReason: "", pending: null, open: new Set(), lastPing: 0, paused: false });
  if (!keepDraft) $("message").value = "";
  setStatus("");
  render();
}

/* ---------- Inactivity ---------- */

const minutes = (seconds) => (seconds % 60 ? `${seconds} seconds` : plural(seconds / 60, "minute"));
const touch = () => { state.lastSeen = Date.now(); };

// Reading or typing counts as activity: tell the server at most every 30 seconds so the session keeps its model.
async function stillHere() {
  if (!state.session || state.ended || state.busy || state.example || !state.canPing || Date.now() - state.lastPing < PING_EVERY) return;
  state.lastPing = Date.now();
  try {
    const result = await api(`sessions/${state.session}/active`, "POST");
    state.idle = result.idle_seconds || state.idle;
    touch();
  } catch (error) {
    if (error.status === 410) expire(error.message);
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
  const live = state.session && !state.ended && !state.busy && !state.example && state.turns.length;
  if (live && !state.paused && Date.now() - state.lastSeen >= state.idle * 1000) state.paused = true;
  const text = live && state.paused ?
    `Paused after ${minutes(state.idle)} without activity, so others can use the model. Your next message picks up where you left off.` : "";
  if ($("idle-note").textContent !== text) $("idle-note").textContent = text;
}

async function loadExample() {
  state.busy = true;
  controls();
  try {
    const result = await fetch(EXAMPLE.file);
    if (!result.ok) throw new Error("Example unavailable.");
    const example = await result.json();
    const modes = byOrder(example.modes || [example.mode || "gpt"]);
    await clearSession();
    state.choice = selectedModes();
    state.example = true;
    state.exampleModes = modes;
    state.turns = example.turns.map((turn) => ({ ...turn, reviews: reviewsOf(turn, modes[0]) }));
    setSelected(modes);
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

// Leaving the example brings back the options the visitor had selected.
async function leaveExample() {
  await clearSession();
  if (state.example) setSelected(state.choice);
  state.example = false;
}

async function toggleExample() {
  if (state.busy) return;
  if (state.example) {
    await leaveExample();
    screens();
    return;
  }
  if (!confirmLeave()) return;
  await loadExample();
}

async function newSession() {
  if (state.busy || !confirmLeave()) return;
  state.busy = true;
  controls();
  await clearSession(true);
  state.busy = false;
  controls();
  $("message").focus();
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
  if (!state.patients.some((item) => item.id === state.patient)) state.patient = state.patients[0].id;
  $("patient").replaceChildren(...state.patients.map((item) =>
    h("option", { value: item.id ?? "", text: `${item.name} · ${item.about.split(" · ")[0]}` })));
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
  if (state.busy || !confirmLeave()) return;
  state.busy = true;
  controls();
  await leaveExample();
  state.code = "";
  state.busy = false;
  screens();
  $("access-code").focus();
});

$("example").addEventListener("click", toggleExample);
$("example-cta").addEventListener("click", toggleExample);
$("new-session").addEventListener("click", newSession);

$("banner-action").addEventListener("click", async () => {
  if (!state.example) return newSession();
  await leaveExample();
  screens();
  (state.code ? $("message") : $("access-code")).focus();
});

$("patient").addEventListener("change", (event) => {
  state.patient = event.target.value;
  render();
});

for (const input of optionInputs()) {
  input.addEventListener("change", () => {
    if (!selectedModes().length) {
      input.checked = true;
      $("options-note").textContent = "Keep at least one option selected.";
      return;
    }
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
    render();
    if (added >= 0) scrollToTurn(added);
    if (!state.ended) $("message").focus({ preventScroll: true });
  }
});

for (const type of ["keydown", "pointerdown", "wheel", "touchstart"]) $("workspace").addEventListener(type, stillHere, { passive: true });
$("transcript").addEventListener("scroll", stillHere, { passive: true });
setInterval(watchIdle, 1000);

screens();
