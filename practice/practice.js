const $ = (id) => document.getElementById(id);
const endpoint = location.hostname === "saif-daoud.github.io" ? "https://polka-evasive-pleat.ngrok-free.dev" : "";

// Option values are the backend's `mode` IDs.
const OPTIONS = { gpt: "GPT-4.1", "topas-gpt": "GPT-4.1 + TOPAS", qwen: "Qwen", "topas-qwen": "Qwen + TOPAS", topas: "TOPAS" };
const ORDER = ["gpt", "topas-gpt", "qwen", "topas-qwen"];
// The fictional patient of the recorded example, also used with servers that offer no patient choice.
const JORDAN = { id: null, name: "Jordan, 31", initial: "J", about: "Anxiety in work meetings", reply: "Jordan" };
const EXAMPLE = { file: "example-gpt41.json", therapist: "Therapist" };
// TOPAS shows subgoals sampled from its policy, each with its top primitive actions by value.
const TOP = 3;
// Memory node types take these colors in a fixed order; a ninth type and later share the "Other" gray.
const TYPE_COLORS = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"];
const OTHER_COLOR = "#8a9a97";
const SVG = "http://www.w3.org/2000/svg";
// How the therapist's subgoal compares with the suggested one: the same, another sampled subgoal, or another subgoal.
const VERDICTS = { best: "Best option", good: "Good option", alternative: "Alternative" };
const verdictOf = (feedback) => (feedback?.verdict === "other" ? "alternative" : VERDICTS[feedback?.verdict] ? feedback.verdict : null);
// Reading or typing is reported at most this often, so the session keeps its model on the server.
const PING_EVERY = 30000;
// A reply, or a part of it, that failed (for example at a GPT-4.1 rate limit) is asked for again this many times,
// after the wait the server asks for, else 3, 6, 12, 24, then 30 seconds.
const RETRIES = 5;
const waitBefore = (attempt, asked) => 1000 * (Number.isFinite(asked) && asked > 0 ? Math.min(60, asked) : Math.min(30, 3 * 2 ** (attempt - 1)));
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// One conversation per patient, kept while signed in. The open patient's conversation is spread on `state`.
// `typeSlots` gives each memory node type its color, in the order the types first appear in this conversation.
const freshChat = () => ({ session: null, sessionModes: [], turns: [], ended: false, endedReason: "", open: new Set(), lastPing: 0, draft: "", typeSlots: new Map() });
const CHAT_KEYS = Object.keys(freshChat());

const state = {
  code: "", view: "patients", shown: "", patients: [JORDAN], patient: null, chats: {},
  example: false, exampleModes: [], choice: [], busy: false, completing: false, pending: null, canPing: true,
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
    const error = new Error("The practice server is unavailable. Try again shortly.");
    error.status = 0;
    throw error;
  }
  const data = await response.json().catch(() => null);
  if (response.ok && data) return data;
  const busy = response.status === 503 && /busy|full|GPU/i.test(data?.detail || "");
  const error = new Error(response.status === 401 ? "Check the access code." : response.status === 404 ?
    "The practice backend is awaiting its server update." : busy ? "The practice server is full right now. Please try again in a few minutes." :
    typeof data?.detail === "string" ? data.detail : "Request failed. Try again.");
  error.status = response.status;
  error.full = busy;
  // Seconds the server asks to wait before trying again.
  error.retryAfter = Number(response.headers.get("Retry-After")) || null;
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

function feedbackSection(feedback, note) {
  if (feedback?.feedback) return section("Feedback", h("p", { text: feedback.feedback }));
  return note ? section("Feedback", note) : null;
}

// The subgoals sampled from the policy, most likely first. The first is the suggested subgoal.
function sampledRows(decision) {
  const byName = new Map((decision?.options || []).map((row) => [row.name, row]));
  return (decision?.sampled_options || []).map((name) => byName.get(name)).filter((row) => row && Number.isFinite(row.probability))
    .sort((a, b) => b.probability - a.probability);
}

// The server sets it (TOPAS's feedback and "Try saying" follow it); older replies: the most likely sampled subgoal.
const suggestedSubgoal = (decision) => decision?.suggested_subgoal || sampledRows(decision)[0]?.name || decision?.subgoal;

// Best when the therapist chose the suggested subgoal, good for another sampled subgoal, otherwise alternative.
// Older servers without sampled subgoals: the server's comparison with the TOPAS subgoal.
function verdictFor(review) {
  const { feedback, decision } = review || {};
  const yours = feedback?.your_option;
  if (!yours || !decision?.sampled_options?.length) return verdictOf(feedback);
  if (yours === suggestedSubgoal(decision)) return "best";
  return decision.sampled_options.includes(yours) ? "good" : "alternative";
}

// Older servers only: the TOPAS subgoal, green when the therapist chose it, otherwise next to the therapist's.
function subgoalSection(decision, feedback, verdict) {
  if (!decision.subgoal) return null;
  const yours = feedback?.your_option;
  if (!yours || !verdict) return section("Subgoal", h("p", { class: "strong", text: decision.subgoal }));
  if (verdict === "best") {
    return section("Subgoal", [h("span", { class: "field-label", text: "✓ You chose the best subgoal" }), h("p", { class: "strong", text: decision.subgoal })], { tone: "best" });
  }
  return section("Subgoal", h("dl", { class: "compare" },
    h("dt", { text: "Yours" }), h("dd", { class: "was-goal", text: yours }),
    h("dt", { text: "Suggested" }), h("dd", {}, h("strong", { text: decision.subgoal }))), { tone: verdict });
}

function actionList(ranking, yours) {
  return h("ul", { class: "actions" }, ranking.items.map(({ row, strength, score }) =>
    h("li", {},
      h("div", { class: "action-line" },
        h("span", { class: "action-name" }, row.name, row.name === yours ? h("span", { class: "tag yours", text: "yours" }) : null),
        ranking.hasQ ? h("span", { class: "action-value", text: formatValue(score) }) : null),
      ranking.hasQ ? valueBar(strength) : null)));
}

const valueBar = (strength) => h("span", { class: "bar", "aria-hidden": "true" }, h("span", { style: `width:${Math.round(8 + strength * 92)}%` }));

// Rounded down, so that the shown shares never add up to more than 100% (the epsilon absorbs float error, e.g. .29999).
const formatShare = (p) => (p < .01 ? "<1%" : `${Math.floor(p * 100 + 1e-9)}%`);

// Subgoals sampled from the policy, ranked by probability. Each opens to its top actions by value;
// "yours" marks the therapist's subgoal and action.
function subgoalsSection(decision, feedback, key) {
  const rows = sampledRows(decision);
  if (!rows.length) return null;
  const table = decision.option_actions || {};
  const list = h("ul", { class: "subgoals" }, rows.map((row, i) => {
    const actions = topActions(table[row.name] || (row.name === decision.subgoal ? decision.actions : []));
    const mine = feedback?.your_option === row.name;
    const itemKey = `${key}:sg:${row.name}`;
    const open = actions.items.length > 0 && state.open.has(itemKey);
    const id = `sg-${key.replace(/[^\w-]/g, "-")}-${i}`;
    const item = h("li", { class: `subgoal${open ? " open" : ""}` });
    item.append(
      h("button", { type: "button", class: "toggle sg-head", "aria-expanded": String(open), "aria-controls": id,
        disabled: !actions.items.length, onclick: () => toggle(itemKey, item) },
        h("span", { class: "action-line" },
          h("span", { class: "action-name" }, row.name, mine ? h("span", { class: "tag yours", text: "yours" }) : null),
          h("span", { class: "sg-end" }, h("span", { class: "action-value", text: formatShare(row.probability) }),
            actions.items.length ? chevron() : null)),
        h("span", { class: "bar", "aria-hidden": "true" }, h("span", { style: `width:${Math.max(2, Math.round(row.probability * 100))}%` }))),
      h("div", { id, class: "panel sg-actions", hidden: !open },
        h("p", { class: "sg-caption" }, h("span", { text: `Top ${TOP} actions` }), actions.hasQ ? h("span", { text: "Value" }) : null),
        actionList(actions, mine ? feedback?.your_action : null)));
    return item;
  }));
  return section("Subgoal", list, { aside: "Probability" });
}

// Older servers: only the top actions of the TOPAS subgoal, by value. The therapist's action is tagged when it is one of them.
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

function alternativeSection(feedback, verdict) {
  if (!feedback?.alternative) return null;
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

/* ---------- Memory graph ---------- */

function svg(tag, props, ...children) {
  const node = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(props || {})) if (value != null && value !== false) node.setAttribute(key, value);
  for (const child of children.flat(Infinity)) if (child) node.append(child);
  return node;
}

function typeColor(type) {
  const slots = state.typeSlots;
  if (!slots.has(type)) slots.set(type, slots.size);
  return TYPE_COLORS[slots.get(type)] || OTHER_COLOR;
}

const clip = (text, size) => (text.length > size ? `${text.slice(0, size - 1).trimEnd()}…` : text);

// Facts sit on an ellipse around the Patient, grouped by type with a gap between types; two rings when crowded.
const GRAPH = { width: 360, height: 232 };
function layout(root, facts) {
  const groups = new Map();
  for (const node of facts) groups.set(node.type, [...(groups.get(node.type) || []), node]);
  const types = [...groups.keys()].sort((a, b) => state.typeSlots.get(a) - state.typeSlots.get(b));
  const gap = types.length > 1 ? 1 : 0;
  const slots = facts.length + gap * types.length;
  const two = facts.length > 14;
  const cx = GRAPH.width / 2, cy = GRAPH.height / 2;
  const at = new Map(root ? [[root.id, { x: cx, y: cy }]] : []);
  let slot = 0, count = 0;
  for (const type of types) {
    for (const node of groups.get(type)) {
      const angle = -Math.PI / 2 + (2 * Math.PI * slot) / slots;
      const outer = two && count % 2 === 1;
      const [rx, ry] = two ? (outer ? [150, 95] : [102, 60]) : [128, 82];
      at.set(node.id, { x: cx + rx * Math.cos(angle), y: cy + ry * Math.sin(angle) });
      slot += 1;
      count += 1;
    }
    slot += gap;
  }
  return { at, types: types.map((type) => ({ type, count: groups.get(type).length })) };
}

// Facts that no path of links joins to the Patient.
function unlinked(root, facts, edges) {
  const next = new Map();
  for (const { source, target } of edges) {
    next.set(source, [...(next.get(source) || []), target]);
    next.set(target, [...(next.get(target) || []), source]);
  }
  const seen = new Set([root.id]);
  const queue = [root.id];
  while (queue.length) {
    for (const id of next.get(queue.shift()) || []) {
      if (!seen.has(id)) {
        seen.add(id);
        queue.push(id);
      }
    }
  }
  return facts.filter((node) => !seen.has(node.id));
}

function nodeLinks(node, edges, byId) {
  const lines = [];
  for (const edge of edges) {
    const other = edge.source === node.id ? byId.get(edge.target) : edge.target === node.id ? byId.get(edge.source) : null;
    if (!other || other.type === "Patient") continue;
    lines.push(`${edge.source === node.id ? "→" : "←"} ${edge.relation}: ${clip(other.text, 60)}`);
  }
  return lines;
}

function showTip(box, tip, target, node, text, links) {
  tip.replaceChildren(...[
    h("span", { class: "kg-tip-type" }, h("i", { style: `background:${node.type === "Patient" ? "var(--ink)" : typeColor(node.type)}` }), node.type),
    h("span", { class: "kg-tip-text", text }),
    node.retrieved || node.change ? h("span", { class: "kg-tip-flags" },
      node.retrieved ? h("span", { class: "tag retrieved", text: "retrieved for this reply" }) : null,
      node.change ? h("span", { class: `tag ${node.change}`, text: `${node.change} this turn` }) : null) : null,
    links.length ? h("ul", { class: "kg-tip-links" }, links.slice(0, 4).map((line) => h("li", { text: line }))) : null,
  ].filter(Boolean));
  tip.hidden = false;
  const area = box.getBoundingClientRect();
  const dot = target.querySelector(".kg-dot").getBoundingClientRect();
  const half = tip.offsetWidth / 2;
  const x = Math.min(Math.max(dot.left + dot.width / 2 - area.left, half + 4), area.width - half - 4);
  const above = dot.top - area.top - tip.offsetHeight - 8;
  tip.style.left = `${x - half}px`;
  tip.style.top = `${above >= 0 ? above : dot.bottom - area.top + 8}px`;
}

// The whole session memory after this turn: facts colored by type, retrieved facts ringed, new facts badged.
function memoryGraphSection(decision) {
  const graph = decision.memory_graph;
  const root = graph.nodes.find((node) => node.type === "Patient");
  const facts = graph.nodes.filter((node) => node.type !== "Patient");
  if (!facts.length) return section("Memory", h("p", { class: "muted", text: "Nothing stored yet" }));
  facts.forEach((node) => typeColor(node.type));
  const { at, types } = layout(root, facts);
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const retrieved = facts.filter((node) => node.retrieved).length;
  const changed = facts.filter((node) => node.change).length;
  const tip = h("div", { class: "kg-tip", role: "tooltip", hidden: true });
  const box = h("div", { class: "kg" });
  const hide = () => { tip.hidden = true; };

  const shown = graph.edges.filter((edge) => at.has(edge.source) && at.has(edge.target));
  // Each fact not joined to the Patient by any path is linked to it directly.
  const links = root ? [...shown, ...unlinked(root, facts, shown).map((node) => ({ source: root.id, target: node.id }))] : shown;
  const edges = links.map((edge) => {
    const a = at.get(edge.source), b = at.get(edge.target);
    const spoke = byId.get(edge.source)?.type === "Patient" || byId.get(edge.target)?.type === "Patient";
    return svg("line", { x1: a.x.toFixed(1), y1: a.y.toFixed(1), x2: b.x.toFixed(1), y2: b.y.toFixed(1), class: spoke ? "kg-spoke" : "kg-link" });
  });
  const marks = [root, ...facts].filter(Boolean).map((node) => {
    const { x, y } = at.get(node.id);
    const isRoot = node === root;
    const flags = [node.retrieved ? "retrieved for this reply" : "", node.change ? `${node.change} this turn` : ""].filter(Boolean).join(", ");
    const g = svg("g", { class: `kg-node${node.retrieved ? " retrieved" : ""}`, transform: `translate(${x.toFixed(1)} ${y.toFixed(1)})`,
      tabindex: "0", role: "img", "aria-label": isRoot ? `Patient, ${plural(facts.length, "fact")} remembered` : `${node.type}: ${node.text}${flags ? ` (${flags})` : ""}` },
      svg("circle", { class: "kg-hit", r: 13 }),
      node.retrieved ? svg("circle", { class: "kg-halo", r: 11.5 }) : null,
      svg("circle", { class: "kg-dot", r: isRoot ? 10 : 7, fill: isRoot ? "#13292d" : typeColor(node.type) }),
      node.change ? svg("circle", { class: "kg-badge", cx: 6.5, cy: -6.5, r: 3.4 }) : null,
      isRoot ? svg("text", { class: "kg-root", y: 22, "text-anchor": "middle" }, "Patient") : null);
    const show = () => isRoot ? showTip(box, tip, g, node, `${plural(facts.length, "fact")} remembered`, [])
      : showTip(box, tip, g, node, node.text, nodeLinks(node, graph.edges, byId));
    g.addEventListener("pointerenter", show);
    g.addEventListener("focus", show);
    g.addEventListener("click", show);
    g.addEventListener("pointerleave", () => { if (document.activeElement !== g) hide(); });
    g.addEventListener("blur", hide);
    g.addEventListener("keydown", (event) => { if (event.key === "Escape") hide(); });
    return g;
  });
  box.append(svg("svg", { viewBox: `0 0 ${GRAPH.width} ${GRAPH.height}`, class: "kg-svg", role: "group",
    "aria-label": `Memory graph: ${plural(facts.length, "fact")} of ${plural(types.length, "type")}` }, edges, marks), tip);

  // The same facts as a list, grouped by type: readable without hovering and with any color vision.
  const list = h("ul", { class: "kg-list", hidden: true }, types.map(({ type }) => h("li", {},
    h("span", { class: "kg-list-type" }, h("i", { style: `background:${typeColor(type)}` }), type),
    h("ul", {}, facts.filter((node) => node.type === type).map((node) => h("li", {}, node.text,
      node.retrieved ? h("span", { class: "tag retrieved", text: "retrieved" }) : null,
      node.change ? h("span", { class: `tag ${node.change}`, text: node.change }) : null))))));
  const listToggle = h("button", { type: "button", class: "link small", text: "Show as list", "aria-expanded": "false" });
  listToggle.addEventListener("click", () => {
    list.hidden = !list.hidden;
    listToggle.textContent = list.hidden ? "Show as list" : "Hide list";
    listToggle.setAttribute("aria-expanded", String(!list.hidden));
  });
  const other = types.filter(({ type }) => typeColor(type) === OTHER_COLOR);
  const named = types.filter(({ type }) => typeColor(type) !== OTHER_COLOR);
  return section("Memory", [
    box,
    h("div", { class: "kg-keys" },
      h("span", { class: "kg-key" }, h("span", { class: "kg-key-halo", "aria-hidden": "true" }), retrieved ? `Retrieved for this reply (${retrieved})` : "Nothing retrieved"),
      h("span", { class: "kg-key" }, changed ? h("span", { class: "kg-key-badge", "aria-hidden": "true" }) : null, changed ? `New or updated this turn (${changed})` : "Nothing new")),
    h("ul", { class: "kg-types" },
      named.map(({ type, count }) => h("li", {}, h("i", { style: `background:${typeColor(type)}` }), type, h("span", { class: "kg-count", text: count }))),
      other.length ? h("li", { title: other.map(({ type }) => type).join(", ") }, h("i", { style: `background:${OTHER_COLOR}` }), "Other",
        h("span", { class: "kg-count", text: other.reduce((sum, { count }) => sum + count, 0) })) : null),
    listToggle, list,
  ], { aside: "Hover or tap a fact" });
}

function memorySection(decision) {
  if (!decision.memory_supported && !decision.memory?.length) return null;
  return section("Memory retrieved", decision.memory?.length ? h("ul", { class: "memory" }, decision.memory.map((fact) => h("li", { text: fact }))) :
    h("p", { class: "muted", text: "Nothing retrieved" }));
}

// Only what this turn adds to or changes in the session memory.
function storedSection(decision) {
  if (!Array.isArray(decision.memory_stored)) return null;
  const rows = decision.memory_stored;
  return section("Memory stored", rows.length ? limited(rows, 4, (row) => h("li", {},
    h("span", { class: `tag ${row.change === "updated" ? "updated" : "new"}`, text: row.change === "updated" ? "updated" : "new" }),
    h("span", { class: "stored-text", text: row.text }),
    row.kind && row.kind !== "Link" ? h("span", { class: "stored-kind", text: row.kind }) : null), "stored") :
    h("p", { class: "muted", text: "Nothing new" }));
}

function cardBody(review, key, note) {
  const { feedback, decision } = review;
  const verdict = verdictFor(review);
  if (!decision) return [feedbackSection(feedback, note), alternativeSection(feedback, verdict)];
  // Older servers have no sampled subgoals or memory graph: they keep the earlier fields.
  return [
    feedbackSection(feedback, note),
    decision.sampled_options ? subgoalsSection(decision, feedback, key) : [subgoalSection(decision, feedback, verdict), actionsSection(decision, feedback)],
    alternativeSection(feedback, verdict),
    decision.memory_graph ? memoryGraphSection(decision) : [storedSection(decision), memorySection(decision)],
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

// What of this card the server is asked for again: its feedback text, or (TOPAS) the label that compares your subgoal.
function pendingParts(turn, mode, review) {
  const missing = turn?.missing || [];
  const feedback = Boolean(review?.error);
  const label = mode.startsWith("topas-") && missing.includes("label");
  if (!review || (!feedback && !label)) return null;
  const failed = Boolean(turn.retry?.failed);
  return { feedback, label, failed, attempt: turn.retry?.attempt || 1 };
}

function tryAgain(index) {
  return index === state.turns.length - 1 && !state.example ?
    h("button", { type: "button", class: "link small", text: "Try again", onclick: () => completeTurn(index) }) : null;
}

function feedbackCard(index, mode, review, turn) {
  const key = `${index}:${mode}`;
  const pending = pendingParts(turn, mode, review);
  const retrying = pending && !pending.failed ? `Retrying ${pending.attempt}/${RETRIES}` : "";
  // A method without any of its reply yet: nothing to open.
  if (review && !review.feedback && !review.decision) {
    return h("article", { class: `fb opt-${mode} ${retrying ? "loading" : "missing"}` },
      h("div", { class: "fb-head" }, h("span", { class: "fb-option", text: OPTIONS[mode] || mode }),
        h("span", { class: "fb-summary", text: retrying ? `${retrying}…` : "Feedback could not be generated" }),
        retrying ? null : tryAgain(index)));
  }
  const open = Boolean(review) && state.open.has(key);
  const id = `fb-${index}-${mode}`;
  const card = h("article", { class: `fb opt-${mode}${open ? " open" : ""}${review ? "" : " missing"}` });
  const verdict = verdictFor(review);
  // What the method suggests: the most likely sampled subgoal, or the other methods' move. Not the label of the therapist's message.
  const suggested = review ? (review.decision ? suggestedSubgoal(review.decision) : null) || review.feedback?.action : null;
  const summary = suggested ? [h("span", { class: "fb-label", text: "Suggested: " }), suggested] : review ? "Feedback" : "Not available for this turn";
  const what = pending?.feedback ? "This feedback" : "The comparison with your subgoal";
  const chip = retrying ? h("span", { class: "verdict v-retry", title: `${what} is being generated again (attempt ${pending.attempt} of ${RETRIES})`, text: retrying }) :
    // No chip for Alternative: the header then shows only the suggestion.
    verdict && verdict !== "alternative" ? h("span", { class: `verdict v-${verdict}`, text: VERDICTS[verdict] }) :
      pending?.feedback ? h("span", { class: "verdict v-retry", text: "No feedback" }) : null;
  const note = pending?.feedback ? h("p", { class: "muted" }, retrying ? `Generating this feedback again · ${retrying}…` :
    ["This feedback could not be generated. ", tryAgain(index)]) : null;
  card.append(
    h("button", { type: "button", class: "toggle fb-head", "aria-expanded": String(open), "aria-controls": id, disabled: !review, onclick: () => toggle(key, card) },
      h("span", { class: "fb-option", text: OPTIONS[mode] || mode }), chip,
      h("span", { class: "fb-summary" }, summary), chevron()),
    h("div", { id, class: "panel fb-body", hidden: !open }, review ? cardBody(review, key, note) : null));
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
      modesFor(turn).map((mode) => feedbackCard(index, mode, turn.reviews.find((review) => review.mode === mode), turn))));
}

function refreshTurn(index) {
  const row = $(`turn-${index}`);
  if (row && !state.example) row.replaceWith(turnRow(state.turns[index], index));
}

// Parts of a turn that failed on the server (some methods' feedback, or the label of your message) are asked
// for again, up to RETRIES times. You can type meanwhile; sending waits until this ends.
async function completeTurn(index) {
  const turn = state.turns[index];
  const session = state.session;
  if (!turn?.missing?.length || state.busy || !session) return;
  state.busy = state.completing = true;
  controls();
  for (let attempt = 1; attempt <= RETRIES && turn.missing.length; attempt += 1) {
    turn.retry = { attempt };
    refreshTurn(index);
    await pause(waitBefore(attempt, turn.retry_after));
    try {
      const reply = await api(`sessions/${session}/turns/${index + 1}/retry`, "POST", {});
      Object.assign(turn, { reviews: reviewsOf(reply, state.sessionModes[0]), missing: reply.missing || [], retry_after: reply.retry_after });
    } catch (error) {
      turn.retry_after = error.retryAfter;
      // An older server cannot complete a turn, nor can an expired session.
      if ([401, 404, 405, 410, 422].includes(error.status) || (error.status === 409 && !/still responding/i.test(error.message))) break;
    }
  }
  turn.retry = turn.missing.length ? { failed: true } : null;
  state.busy = state.completing = false;
  stash();
  refreshTurn(index);
  controls();
  announce(turn.missing.length ? "Some feedback could not be generated." : "All feedback is ready.");
}

const waitLabel = () => (state.pending?.retry ? `Retrying ${state.pending.retry}/${RETRIES}` : "Replying");

function pendingRow() {
  const modes = state.sessionModes.length ? state.sessionModes : selectedModes();
  return h("div", { class: "turn pending" },
    h("div", { class: "convo" }, therapistMessage(state.pending.therapist, "You · Sending…"),
      patientMessage(h("div", { class: "bubble dots", "aria-hidden": "true" }, h("span"), h("span"), h("span")),
        h("span", { class: "wait" }, h("span", { id: "wait-label", text: waitLabel() }), " · ", h("span", { id: "wait-timer", text: "0:00" })))),
    h("div", { class: "feedback" }, modes.map((mode) => h("article", { class: `fb opt-${mode} loading` },
      h("div", { class: "fb-head" }, h("span", { class: "fb-option", text: OPTIONS[mode] }), h("span", { class: "fb-summary", text: "Generating feedback…" }))))));
}

function renderTranscript() {
  const rows = state.turns.map(turnRow);
  if (state.pending) rows.push(pendingRow());
  if (!rows.length && !state.example) {
    rows.push(h("div", { class: "empty" }, h("p", { text: `Select one or more methods, then send your first message to ${caseInfo().reply}.` })));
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
  $("options-note").textContent = state.example ? "Methods used in this example." :
    state.session ? "Locked for this session. Start a new session to change." : "Choose one or more to compare.";
  controls();
  autoGrow();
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
  $("message").readOnly = (state.busy && !state.completing) || state.ended;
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

// Reading or typing counts as activity: tell the server at most every 30 seconds so the session keeps its model.
async function stillHere() {
  if (view() !== "chat" || !state.session || state.ended || state.busy || state.example || !state.canPing || Date.now() - state.lastPing < PING_EVERY) return;
  state.lastPing = Date.now();
  const session = state.session;
  try {
    await api(`sessions/${session}/active`, "POST");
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
      $("options-note").textContent = "Keep at least one method selected.";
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
  // A reply is needed: when generating it fails (for example at a GPT-4.1 rate limit), the message is sent again.
  const retryable = (error) => error.status === 0 || (error.status === 503 && !error.full) ||
    (error.status === 409 && /still responding/i.test(error.message));
  const post = async () => {
    if (!state.session) {
      const modes = selectedModes();
      const patient = currentPatient().id;
      // `mode` keeps older servers working; they return feedback for the first option only.
      const created = await api("sessions", "POST", patient ? { mode: modes[0], modes, patient } : { mode: modes[0], modes });
      Object.assign(state, { session: created.session_id, sessionModes: modes });
    }
    return api(`sessions/${state.session}/turns`, "POST", { message, turn: state.turns.length + 1 });
  };
  const send = async () => {
    try {
      return await post();
    } catch (error) {
      // A session that closed before its first reply has nothing to keep: start a new one.
      if (error.status !== 410 || state.turns.length) throw error;
      Object.assign(state, { session: null, sessionModes: [] });
      return post();
    }
  };
  try {
    let turn;
    for (let attempt = 1; !turn; attempt += 1) {
      try {
        turn = await send();
      } catch (error) {
        if (attempt > RETRIES || !retryable(error)) throw error;
        state.pending.retry = attempt;
        const label = $("wait-label");
        if (label) label.textContent = waitLabel();
        await pause(waitBefore(attempt, error.retryAfter));
      }
    }
    const missing = turn.missing || [];
    state.turns.push({ ...turn, therapist: message, reviews: reviewsOf(turn, state.sessionModes[0]), missing,
      retry: missing.length ? { attempt: 1 } : null });
    state.ended = turn.ended;
    added = state.turns.length - 1;
    announce(`${caseInfo().reply} replied. ${missing.length ? "Some feedback is still being generated." : "Feedback is ready."}`);
  } catch (error) {
    if (error.status === 410) {
      if (state.turns.length) Object.assign(state, { ended: true, endedReason: error.message });
      else Object.assign(state, { session: null, sessionModes: [] });
    }
    if (!state.ended) $("message").value = message;
    setStatus(error.message, !state.ended && error.status !== 401);
  } finally {
    clearInterval(timer);
    state.pending = null;
    state.busy = false;
    stash();
    render();
    if (added >= 0) scrollToTurn(added);
    if (!state.ended) $("message").focus({ preventScroll: true });
  }
  if (added >= 0) await completeTurn(added);
});

for (const type of ["keydown", "pointerdown", "wheel", "touchstart"]) $("workspace").addEventListener(type, stillHere, { passive: true });
$("transcript").addEventListener("scroll", stillHere, { passive: true });

state.choice = selectedModes();
screens();
