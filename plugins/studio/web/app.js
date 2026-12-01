"use strict";
const $ = (selector, root = document) => root.querySelector(selector);
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const api = async (path, options) => {
  const response = await fetch(path, options);
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).detail || response.statusText);
  return response.json();
};
const store = {
  get: (key, fallback) => { try { return JSON.parse(localStorage.getItem("studio." + key)) ?? fallback; } catch { return fallback; } },
  set: (key, value) => { try { localStorage.setItem("studio." + key, JSON.stringify(value)); } catch { /* private window */ } },
};

const MODES = ["video", "image", "audio", "lipsync", "upscale"];
const RATIOS = [[16, 9], [9, 16], [1, 1], [4, 3], [3, 4], [3, 2], [2, 3], [21, 9], [9, 21], [4, 5], [5, 4]];
const DURATIONS = [2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 30];
const blankForm = () => ({ prompt: "", resolution: null, duration: null, count: 1, start: null, end: null, refs: [], audio: null, source: null, negative: "", steps: "", seed: "" });

const S = {
  mode: store.get("mode", "video"), models: [], picked: store.get("picked", {}), detail: null, info: {},
  forms: { video: blankForm(), image: blankForm(), audio: blankForm(), lipsync: blankForm() }, showAll: store.get("showAll", false), auto: store.get("auto1080", false), rate: store.get("rate", null),
  up: { source: null, list: [], process: null, multiplier: null }, jobs: [], history: [], historyKey: "", busy: false,
};
const form = () => S.forms[S.mode];
const isVideo = () => S.mode === "video" || S.mode === "lipsync";
const inMode = (model, mode) => (mode === "lipsync" ? model.lipsync : model.main_output.includes(mode));
const modelsFor = (mode, all = S.showAll) => S.models.filter((model) => inMode(model, mode) && (all || model.fit !== "heavy"));
const current = () => S.models.find((model) => model.model_type === S.picked[S.mode]);

/* ---------- helpers ---------- */
function hue(text) { let h = 0; for (const c of String(text)) h = (h * 31 + c.charCodeAt(0)) % 360; return h; }
const art = (text) => `background:linear-gradient(135deg,hsl(${hue(text)} 55% 30%),hsl(${(hue(text) + 70) % 360} 60% 14%))`;
function ratioOf(value) {
  const [w, h] = value.split("x").map(Number);
  const best = RATIOS.map(([a, b]) => [Math.abs(Math.log((w / h) / (a / b))), `${a}:${b}`]).sort((x, y) => x[0] - y[0])[0];
  return best[0] < 0.07 ? best[1] : `${w}:${h}`;
}
const qualityOf = (value) => { const [w, h] = value.split("x").map(Number); return `${Math.min(w, h)}p`; };
const resolutions = () => (S.detail?.resolutions || []).map((r) => r.value).filter((v) => /^\d+x\d+$/.test(v));
const INPUT_FILTERS = [["start", "Start frame"], ["end", "End frame"], ["refs", "References"], ["source", "Extend video"], ["audio", "Audio in"]];
function accepts(model) {
  const media = model?.media_inputs || {}, image = media.image || {}, video = media.video || {}, audio = media.audio || {};
  const needsRef = !!image.reference && !!model && model.main_output.includes("image") && model.capabilities?.text_to_image === false;
  return { start: !!image.start, end: !!image.end, refs: !!image.reference, maxRefs: image.single_reference ? 1 : 10, needsRef, source: !!video.continue, audio: !!audio.prompt };
}
function capabilities(model) {
  const a = accepts(model), tags = [];
  if (a.start) tags.push("Start frame");
  if (a.end) tags.push("End frame");
  if (a.refs) tags.push(a.maxRefs === 1 ? (a.needsRef ? "1 reference (required)" : "1 reference") : "References");
  if (a.source) tags.push("Extend video");
  if (a.audio) tags.push("Audio in");
  if (model.outputs.includes("audio") && !model.main_output.includes("audio")) tags.push("Sound");
  return tags.length ? tags : ["Text only"];
}
const availabilityLabel = { available: "Downloaded", partial: "Partly downloaded", missing: "Downloads on first use" };
function inputsOf() {
  const model = current(), a = accepts(model);
  return model ? { ...a, source: a.source && S.mode === "video", needsRef: a.needsRef || (a.refs && !!S.detail?.needs_ref) } : { start: false, end: false, refs: false, maxRefs: 0, needsRef: false, source: false, audio: false };
}
function toast(text) {
  const el = $("#toast"); el.textContent = text; el.hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => (el.hidden = true), 3500);
}

/* ---------- model detail ---------- */
async function loadDetail() {
  const model = current();
  S.detail = null;
  if (!model) return renderControls();
  renderControls();
  try {
    const detail = await api(`api/models/${encodeURIComponent(model.model_type)}`);
    if (current()?.model_type !== model.model_type) return;
    S.detail = detail;
    const f = form(), list = resolutions();
    if (!list.includes(f.resolution)) f.resolution = list.includes(detail.defaults?.resolution) ? detail.defaults.resolution : list[0] || null;
    if (isVideo()) {
      const options = durations();
      const preferred = detail.defaults?.video_length && detail.fps ? detail.defaults.video_length / detail.fps : 5;
      if (!f.duration || (!options.includes(f.duration) && !f.matchAudio)) f.duration = options.reduce((a, b) => (Math.abs(b - preferred) < Math.abs(a - preferred) ? b : a), options[0]);
    }
  } catch (error) { toast(`Could not load model: ${error.message}`); }
  renderControls();
}
function durations() {
  const d = S.detail || {}, max = d.frames_maximum && d.fps ? d.frames_maximum / d.fps : 30;
  const list = DURATIONS.filter((seconds) => seconds <= max + 0.01);
  return list.length ? list : [Math.max(1, Math.floor(max))];
}

/* ---------- controls ---------- */
const shown = (file) => file.preview || (file.kind === "image" && file.url ? `${file.url}?thumb=1` : "");
const tile = (file, slot, label) => `<div class="thumb ${file.pending ? "pending" : ""}" data-pid="${file.pid || ""}" title="${esc(file.name)}">${shown(file) && file.kind !== "audio" ? (file.kind === "video" ? `<video src="${esc(shown(file))}#t=0.1" muted preload="metadata"></video>` : `<img src="${esc(shown(file))}" alt="">`) : `<span class="fname">${esc(file.name)}</span>`}
  <span class="tag">${label}</span>${file.pending ? `<span class="pct">0%</span>` : ""}<button class="x" data-act="unset" data-slot="${slot}" title="Remove">×</button></div>`;
const addTile = (slot, label, accept, required) => `<button class="add ${required ? "need" : ""}" data-act="pick" data-slot="${slot}" data-accept="${accept}"><b>+</b>${label}</button>`;
function slotsHtml() {
  const f = form(), i = inputsOf(), out = [];
  const one = (slot, label, accept, required) => out.push(f[slot] ? tile(f[slot], slot, label) : addTile(slot, label, accept, required));
  if (i.start) one("start", f.start ? "@Start" : S.mode === "lipsync" ? "Portrait" : "Start", "image/*");
  if (i.end) one("end", f.end ? "@End" : "End", "image/*");
  if (i.refs) {
    const list = f.refs.slice(0, i.maxRefs);
    list.forEach((file, n) => out.push(tile(file, `refs:${n}`, `@Image${n + 1}`)));
    if (list.length < i.maxRefs) out.push(addTile("refs", "Reference", "image/*", i.needsRef && !list.length));
  }
  if (i.source) one("source", f.source ? "@Video1" : "Extend", "video/*");
  if (i.audio) one("audio", f.audio ? "@Audio1" : S.mode === "lipsync" ? "Voice" : "Audio", "audio/*", S.mode === "lipsync");
  if (!out.length) return "";
  const note = i.needsRef ? "This model needs a reference image." : mentionables().length ? "Type @ in the prompt to refer to a file." : "";
  return `<div class="slots">${out.join("")}</div>${note ? `<div class="note">${note}</div>` : ""}`;
}
function renderControls() {
  const active = document.activeElement, caret = active?.id === "prompt" ? active.selectionStart : null;
  drawControls();
  const el = $("#prompt");
  if (caret !== null && el) { el.focus(); el.setSelectionRange(caret, caret); }
}
function drawControls() {
  $("#main").className = `mode-${S.mode}`;
  document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("on", b.dataset.mode === S.mode));
  if (S.mode === "upscale") return renderUpscale();
  const model = current(), f = form(), inputs = inputsOf(), ready = !!S.detail;
  const status = model ? `<span class="badge ${model.availability}">${availabilityLabel[model.availability] || model.availability}</span>` : "";
  const generate = `<button class="generate" data-act="generate" ${!model || S.busy ? "disabled" : ""}>Generate</button>`;
  const count = `<span class="mini"><button data-act="count" data-step="-1">−</button>${f.count}<button data-act="count" data-step="1">+</button></span>`;
  const auto = S.mode === "audio" ? "" : `<button data-act="auto" class="${S.auto ? "on" : ""}" title="Upscale every result to 1080p with the best upscaler available">${S.auto ? "✓ " : ""}1080p upscale</button>`;
  const size = ready && f.resolution ? `<button data-act="menu" data-menu="aspect">${ratioOf(f.resolution)}</button><button data-act="menu" data-menu="quality">${qualityOf(f.resolution)}</button>` : "";
  if (S.mode === "image") {
    $("#panel").innerHTML = "";
    $("#dock").innerHTML = `<div class="left">${slotsHtml()}
        <textarea class="prompt" id="prompt" placeholder="${inputs.refs ? "Describe the image, or the edit to make to your reference" : "Describe the image you want to create"}">${esc(f.prompt)}</textarea>
        <div class="chips"><button data-act="models" class="wide" title="${esc(model?.name || "")}">${esc(model?.name || "Choose a model")}</button>${size}${count}${auto}<button data-act="advanced" title="Advanced">⚙</button></div></div>${generate}`;
    return;
  }
  $("#dock").innerHTML = "";
  $("#panel").innerHTML = `
    <button class="hero" data-act="models" style="${art(model?.family || "studio")}">
      <span class="change">Change</span>
      <span class="family">${esc(model?.family_label || "No model")}</span><span class="name">${esc(model?.name || "Choose a model to start")} ${status}</span>
    </button>
    ${slotsHtml()}
    <div class="box"><textarea class="prompt" id="prompt" placeholder="${S.mode === "audio" ? "Describe the sound, music or speech" : S.mode === "lipsync" ? "Describe the person and how they speak" : "Describe the video: subject, action, camera, light"}">${esc(f.prompt)}</textarea></div>
    <div class="chips">${ready && isVideo() ? `<button data-act="menu" data-menu="duration">${f.duration}s</button>${size}` : ""}${count}${auto}<button data-act="advanced" title="Advanced">⚙</button></div>
    ${generate}`;
}

/* ---------- @ mentions: attached files are named in the prompt, and written the way the model expects when sent ---------- */
function mentionables() {
  const f = form(), i = inputsOf(), out = [];
  if (i.start && f.start) out.push({ tag: "@Start", file: f.start });
  if (i.end && f.end) out.push({ tag: "@End", file: f.end });
  if (i.refs) f.refs.slice(0, i.maxRefs).forEach((file, n) => out.push({ tag: `@Image${n + 1}`, file }));
  if (i.source && f.source) out.push({ tag: "@Video1", file: f.source });
  if (i.audio && f.audio) out.push({ tag: "@Audio1", file: f.audio });
  return out;
}
function resolveMentions(text) {
  const model = current(), f = form(), i = inputsOf(), h3 = /H3/.test(model?.family_label || "");
  const start = i.start && f.start ? 1 : 0, frames = start + (i.end && f.end ? 1 : 0);  // H3 numbers the start and end frames before the references
  return text.replace(/@(Start|End|Image|Video|Audio)(\d*)/gi, (all, word, digits) => {
    const kind = word.toLowerCase(), n = +digits || 1;
    if (h3) return kind === "start" ? "<Picture 1>" : kind === "end" ? `<Picture ${start + 1}>` : kind === "image" ? `<Picture ${frames + n}>` : kind === "video" ? `<Video ${n}>` : `<Audio ${n}>`;
    return kind === "start" ? "the start image" : kind === "end" ? "the end image" : `${kind} ${n}`;
  });
}
let mention = null;
function closeMention() { if (mention) { mention = null; $("#menu").hidden = true; } }
function mentionMenu() {
  const el = $("#prompt"), match = el && el.value.slice(0, el.selectionStart).match(/@(\w*)$/);
  if (!match) return closeMention();
  const f = form(), i = inputsOf(), items = mentionables().map((entry) => ({ label: entry.tag, hint: entry.file.name.slice(0, 28), tag: entry.tag }));
  if (i.refs && f.refs.length < i.maxRefs) items.push({ label: "+ Add image", add: "refs", accept: "image/*", tag: `@Image${f.refs.length + 1}` });
  if (i.source && !f.source) items.push({ label: "+ Add video", add: "source", accept: "video/*", tag: "@Video1" });
  if (i.audio && !f.audio) items.push({ label: "+ Add audio", add: "audio", accept: "audio/*", tag: "@Audio1" });
  const list = items.filter((item) => item.label.toLowerCase().includes(match[1].toLowerCase()));
  if (!list.length) return closeMention();
  mention = { from: el.selectionStart - match[0].length, list, index: 0 };
  openMenu(el, list.map((item, n) => ({ ...item, on: n === 0 })), pickMention);
}
function pickMention(item) {
  const el = $("#prompt"), from = mention?.from ?? el.selectionStart; mention = null; $("#menu").hidden = true;
  el.value = `${el.value.slice(0, from)}${item.tag} ${el.value.slice(el.selectionStart)}`;
  const caret = from + item.tag.length + 1;
  el.focus(); el.setSelectionRange(caret, caret); syncPrompt();
  if (item.add) pickFile(item.add, item.accept);
}

/* ---------- upscale ---------- */
const scaleLabel = (m) => (typeof m === "number" ? `×${m}` : String(m));
function fixUpscale() {
  const u = S.up, process = u.list.find((p) => p.id === u.process) || u.list[0];
  u.process = process?.id || null;
  const options = process?.multipliers || [];
  if (!options.includes(u.multiplier)) u.multiplier = options.includes(2) ? 2 : options[0] ?? null;
}
async function loadUpscalers() {
  const u = S.up;
  if (u.source && !u.source.pending) { try { u.list = await api(`api/upscalers?media=${u.source.kind}`); } catch (error) { u.list = []; toast(error.message); } } else u.list = [];
  fixUpscale();
  if (S.mode === "upscale") renderControls();
}
function renderUpscale() {
  $("#dock").innerHTML = "";
  const u = S.up, src = u.source, process = u.list.find((p) => p.id === u.process);
  const small = src && (src.preview || src.thumb || (src.kind === "image" && src.url ? `${src.url}?thumb=1` : ""));
  const media = src && (src.kind === "video" && src.preview ? `<video src="${esc(small)}#t=0.1" muted preload="metadata" style="width:100%;height:100%;object-fit:contain"></video>` : small ? `<img src="${esc(small)}" alt="" style="object-fit:contain">` : "");
  $("#panel").innerHTML = `
    <div class="hero" style="${art("upscale")}"><span class="family">Upscale</span><span class="name">Make an image or a video larger and sharper</span></div>
    ${src ? `<div class="thumb wide ${src.pending ? "pending" : ""}" data-pid="${src.pid || ""}" style="height:170px">${media}<span class="tag">${esc(src.name)}</span>${src.pending ? `<span class="pct">0%</span>` : ""}<button class="x" data-act="unset" data-slot="upsrc" title="Remove">×</button></div>`
      : `<div class="drop" style="min-height:170px" data-act="pick" data-slot="upsrc" data-accept="image/*,video/*"><span><b>Add an image or a video</b>Click or drop a file, or press ⇧ on a result in History</span></div>`}
    ${src && process ? `<button class="row" data-act="menu" data-menu="upscaler"><span><small>Upscaler</small><b>${esc(process.label)}</b></span><span class="chev">›</span></button>
      ${process.multipliers.length ? `<button class="row" data-act="menu" data-menu="multiplier"><span><small>Scale</small><b>${esc(scaleLabel(u.multiplier))}</b></span><span class="chev">›</span></button>` : ""}
      <div class="note">${esc(process.description)}</div>` : src ? `<div class="note">No upscaler is available for this kind of file in this WanGP.</div>` : ""}
    <button class="generate" data-act="doupscale" ${!src || src.pending || !process || S.busy ? "disabled" : ""}>Upscale</button>`;
}
async function doUpscale() {
  const u = S.up, src = u.source;
  S.busy = true; renderControls();
  try {
    await api("api/upscale", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ upload: src.id || null, item: src.item || null, index: src.index || 0, process: u.process, multiplier: u.multiplier }) });
    const state = await api("api/state"); S.jobs = state.jobs; renderFeed();
  } catch (error) { toast(`Could not start: ${error.message}`); }
  S.busy = false; renderControls();
}
function switchMode(mode) {
  syncPrompt(); S.mode = mode; store.set("mode", mode); S.historyKey = "";
  if (mode === "upscale") { renderControls(); loadUpscalers(); } else { ensurePicked(); loadDetail(); }
  renderFeed();
}

/* ---------- menus ---------- */
function openMenu(anchor, items, onPick) {
  const menu = $("#menu");
  menu.innerHTML = items.map((item, i) => `<button data-i="${i}" class="${item.on ? "on" : ""}">${esc(item.label)}${item.hint ? `<small>${esc(item.hint)}</small>` : ""}</button>`).join("");
  menu.hidden = false;
  const box = anchor.getBoundingClientRect(), height = Math.min(320, menu.offsetHeight);
  menu.style.left = `${Math.min(box.left, innerWidth - menu.offsetWidth - 8)}px`;
  menu.style.top = `${box.bottom + height + 8 > innerHeight ? Math.max(8, box.top - height - 6) : box.bottom + 6}px`;
  menu.onclick = (event) => { const b = event.target.closest("button"); if (b) { menu.hidden = true; onPick(items[+b.dataset.i]); } };
}
function showMenu(kind, anchor) {
  const f = form(), list = resolutions(), u = S.up;
  if (kind === "upscaler") return openMenu(anchor, u.list.map((p) => ({ label: p.label, value: p.id, on: p.id === u.process })), (item) => { u.process = item.value; u.multiplier = null; fixUpscale(); renderControls(); });
  if (kind === "multiplier") return openMenu(anchor, (u.list.find((p) => p.id === u.process)?.multipliers || []).map((m) => ({ label: scaleLabel(m), value: m, on: m === u.multiplier })), (item) => { u.multiplier = item.value; renderControls(); });
  if (kind === "duration") return openMenu(anchor, [...new Set([...(durations().includes(f.duration) ? [] : [f.duration]), ...durations()])].map((s) => ({ label: `${s}s`, value: s, on: s === f.duration })), (item) => { f.duration = item.value; renderControls(); });
  if (kind === "aspect") {
    const ratios = [...new Set(list.map(ratioOf))], quality = qualityOf(f.resolution);
    return openMenu(anchor, ratios.map((r) => ({ label: r, on: r === ratioOf(f.resolution) })), (item) => {
      const same = list.filter((v) => ratioOf(v) === item.label);
      f.resolution = same.find((v) => qualityOf(v) === quality) || same[0]; renderControls();
    });
  }
  const ratio = ratioOf(f.resolution);
  openMenu(anchor, list.filter((v) => ratioOf(v) === ratio).map((v) => ({ label: qualityOf(v), hint: v, value: v, on: v === f.resolution })), (item) => { f.resolution = item.value; renderControls(); });
}

/* ---------- overlays ---------- */
function openSheet(html) { const o = $("#overlay"); o.innerHTML = html; o.hidden = false; }
function closeSheet() { const o = $("#overlay"); o.hidden = true; o.innerHTML = ""; }
function openModels() {
  let query = "", family = "", need = "";
  const mode = S.mode, list = modelsFor(mode), hidden = modelsFor(mode, true).length - modelsFor(mode, false).length, gpu = S.info.gpu || {};
  const gpuLine = gpu.vram_gb ? `<button class="chip ${S.showAll ? "on" : ""}" data-act="showall" title="Estimated from each model's size against your GPU's memory">${S.showAll ? "Showing all models" : `Fitted to ${esc(gpu.name)} · ${Math.round(gpu.vram_gb)} GB${hidden ? ` (${hidden} hidden)` : ""}`}</button>` : "";
  const families = [...new Map(list.map((m) => [m.family, m.family_label || m.family])).entries()];
  let onlyLocal = false;
  openSheet(`<div class="sheet"><header><h2>${mode[0].toUpperCase() + mode.slice(1)} models</h2><input class="search" id="q" placeholder="Search ${list.length} models" autocomplete="off"><span class="grow"></span>${gpuLine}<button class="close" data-act="close">×</button></header>
    <div class="body"><div class="fams" id="needs"></div><div class="fams" id="fams"></div><div class="models" id="models"></div></div></div>`);
  const draw = () => {
    $("#fams").innerHTML = `<button data-f="" class="${family || onlyLocal ? "" : "on"}">All</button>${list.some((m) => m.availability === "available") ? `<button data-f="@local" class="${onlyLocal ? "on" : ""}">Downloaded</button>` : ""}` + families.map(([id, label]) => `<button data-f="${esc(id)}" class="${family === id ? "on" : ""}">${esc(label)}</button>`).join("");
    $("#needs").innerHTML = `<button data-n="" class="${need ? "" : "on"}">Any input</button>` + INPUT_FILTERS.filter(([key]) => list.some((m) => accepts(m)[key])).map(([key, label]) => `<button data-n="${key}" class="${need === key ? "on" : ""}">${label}</button>`).join("");
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const shown = list.filter((m) => (!family || m.family === family) && (!onlyLocal || m.availability === "available") && (!need || accepts(m)[need]) && words.every((w) => `${m.name} ${m.model_type} ${m.family_label} ${m.description}`.toLowerCase().includes(w)));
    $("#models").innerHTML = shown.map((m) => `<button class="model ${m.model_type === S.picked[mode] ? "on" : ""}" data-model="${esc(m.model_type)}">
      <div class="txt"><small>${esc(m.family_label)}${m.availability === "missing" ? "" : ` <span class="badge ${m.availability}">${availabilityLabel[m.availability]}</span>`}</small><b>${esc(m.name)}</b><p>${esc(m.description)}</p><div class="tags">${m.accelerated === "native" ? '<span class="badge fast">Fast</span>' : ""}${m.fit === "slow" ? "<span title='Runs with memory offloading'>Slower on your GPU</span>" : m.fit === "heavy" ? "<span>Too heavy for your GPU</span>" : ""}${m.finetune ? "<span>Finetune</span>" : ""}${capabilities(m).map((t) => `<span>${t}</span>`).join("")}</div></div></button>`).join("")
      || `<div class="empty"><b>No model matches</b>Try another search.</div>`;
  };
  draw();
  $("#q").focus();
  $("#q").oninput = (event) => { query = event.target.value; draw(); };
  $("#needs").onclick = (event) => { const b = event.target.closest("button"); if (b) { need = b.dataset.n; draw(); } };
  $("#fams").onclick = (event) => { const b = event.target.closest("button"); if (b) { onlyLocal = b.dataset.f === "@local"; family = onlyLocal ? "" : b.dataset.f; draw(); } };
  $("#models").onclick = (event) => {
    const b = event.target.closest("[data-model]"); if (!b) return;
    S.picked[mode] = b.dataset.model; store.set("picked", S.picked); closeSheet(); loadDetail();
  };
}
function openAdvanced() {
  const f = form(), d = S.detail?.defaults || {};
  openSheet(`<div class="sheet narrow"><header><h2>Advanced</h2><span class="grow"></span><button class="close" data-act="close">×</button></header><div class="body">
    <p class="muted">Empty fields use the model's own defaults.</p>
    <label class="f">Negative prompt</label><textarea class="f" id="aNeg" rows="3">${esc(f.negative)}</textarea>
    <label class="f">Steps${d.num_inference_steps ? ` (default ${d.num_inference_steps})` : ""}</label><input class="f" id="aSteps" type="number" min="1" max="200" value="${esc(f.steps)}">
    <label class="f">Seed (empty = random)</label><input class="f" id="aSeed" type="number" value="${esc(f.seed)}">
    <p style="margin-top:14px"><button class="btn" id="aSave">Apply</button></p></div></div>`);
  $("#aSave").onclick = () => { f.negative = $("#aNeg").value.trim(); f.steps = $("#aSteps").value; f.seed = $("#aSeed").value; closeSheet(); renderControls(); };
}
function openMcp() {
  const info = S.info, url = info.mcp_url || "";
  openSheet(`<div class="sheet narrow"><header><h2>Generate from Claude (MCP)</h2><span class="grow"></span><button class="close" data-act="close">×</button></header><div class="body">
    ${info.mcp_enabled ? `<p>WanGP's MCP server is running. Agents share this queue: their jobs appear in WanGP next to yours.</p>` : `<p>The MCP server is off. Start WanGP with <b>--mcp-webui</b> (or enable <b>Configuration › Agents › Enable MCP with Web UI</b>) and restart.</p>`}
    <label class="f">MCP address</label><pre class="code">${esc(url)}</pre>
    <label class="f">Claude Code</label><pre class="code">claude mcp add --transport http wangp ${esc(url)}</pre>
    <label class="f">Claude Desktop / claude.ai</label><p>Settings › Connectors › Add custom connector, and paste the MCP address (needs a public https address).</p>
    <p class="muted">Then ask: "Use wangp to make a 5 second video of ..."</p></div></div>`);
}
function openViewer(item, index) {
  const file = item.files[index];
  openSheet(`<div class="viewer">${file.kind === "video" ? `<video src="${esc(file.url)}" poster="${esc(file.thumb || "")}" controls autoplay loop></video>` : `<img src="${esc(file.url)}" alt="">`}
    <div class="cap"><b>${esc(modelName(item.model_type))}</b> · ${esc(item.prompt)}</div></div>`);
}

/* ---------- feed ---------- */
const rate = () => S.rate ?? S.info.cu_per_hour ?? 0;  // compute units per hour of this runtime
const seconds = (item) => Math.max(0, (item.finished || Date.now() / 1000) - (item.started || item.created));
function spent(total) {
  const minutes = total / 60, units = (minutes * rate()) / 60;
  return `${minutes < 10 ? minutes.toFixed(1) : Math.round(minutes)} min${rate() ? ` · ${units < 10 ? units.toFixed(2) : units.toFixed(1)} CU` : ""}`;
}
function openRate() {
  openSheet(`<div class="sheet narrow"><header><h2>Compute units</h2><span class="grow"></span><button class="close" data-act="close">×</button></header><div class="body">
    <p>Cost is the time a job ran on the GPU multiplied by what this runtime uses per hour. Colab shows the rate under Resources; \`colab usage\` prints it too.</p>
    <label class="f">Compute units per hour (0 hides the cost)</label><input class="f" id="rateValue" type="number" min="0" step="0.01" value="${esc(rate())}">
    <p style="margin-top:14px"><button class="btn" id="rateSave">Apply</button></p></div></div>`);
  $("#rateSave").onclick = () => { S.rate = Math.max(0, +$("#rateValue").value || 0); store.set("rate", S.rate); S.historyKey = ""; closeSheet(); renderFeed(); };
}
const modelName = (type) => S.models.find((m) => m.model_type === type)?.name || type;
function dayLabel(seconds) {
  const date = new Date(seconds * 1000), today = new Date(), start = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((start(today) - start(date)) / 86400000);
  return days === 0 ? "Today" : days === 1 ? "Yesterday" : date.toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
}
function jobCard(job) {
  const failed = job.status === "error" || job.status === "cancelled", waiting = job.status === "queued" || (!job.progress && !failed);
  return `<div class="cardm job ${failed ? "error" : ""}">${job.preview_rev ? `<img class="media" src="api/jobs/${job.id}/preview?r=${job.preview_rev}" alt="">` : ""}
    <div class="info">${failed ? `<div class="pct">${job.status === "cancelled" ? "Cancelled" : "Failed"}</div><div class="small">${esc(job.error)}</div><button class="cancel" data-act="dismiss" data-id="${job.id}">Dismiss</button>`
      : `<div class="pct">${waiting ? "" : job.progress + "%"}</div><div class="bar ${waiting ? "wait" : ""}"><i style="width:${job.progress}%"></i></div>
         <div class="small">${esc(job.status_text)}</div><div class="small muted">${esc(modelName(job.model_type))}${job.started ? ` · ${spent(seconds(job))}` : ""}</div><button class="cancel" data-act="cancel" data-id="${job.id}">Cancel</button>`}</div></div>`;
}
function historyCards(item) {
  return item.files.map((file, index) => {
    const meta = `<div class="meta"><b>${esc(modelName(item.model_type))}</b><span>${esc(item.request.prompt || item.prompt)}</span></div><span class="cost">${spent(seconds(item))}</span>`;
    const acts = `<div class="acts">${file.kind !== "audio" ? `<button data-act="upscale" data-id="${item.id}" data-index="${index}" title="Upscale">⇧</button>` : ""}${!item.request.process ? `<button data-act="reuse" data-id="${item.id}" title="Reuse prompt and settings">↺</button>` : ""}<a href="${esc(file.url)}?download=1" title="Download" data-act="noop">↓</a><button data-act="dismiss" data-id="${item.id}" title="Remove from history">×</button></div>`;
    if (file.kind === "audio") return `<div class="cardm audio">${meta}<audio controls preload="none" src="${esc(file.url)}"></audio>${acts}</div>`;
    return `<div class="cardm" data-act="view" data-id="${item.id}" data-index="${index}" ${file.kind === "video" ? `data-video="${esc(file.url)}"` : ""}><img class="media" src="${esc(file.thumb || file.url)}" loading="lazy" decoding="async" alt="">${file.kind === "video" ? `<i class="play"></i>` : ""}${meta}${acts}</div>`;
  }).join("");
}
function renderFeed() {
  const jobs = S.jobs.filter((job) => job.mode === S.mode), items = S.history.filter((item) => item.mode === S.mode);
  $("#active").innerHTML = jobs.map(jobCard).join("");
  const running = S.jobs.filter((job) => job.status === "queued" || job.status === "running").length;
  $("#queueInfo").textContent = running ? `${running} in queue` : "";
  $("#total").textContent = S.history.length ? `Total ${spent(S.history.reduce((sum, item) => sum + seconds(item), 0))}` : "";
  const key = S.mode + items.map((item) => item.id).join(",");
  if (key === S.historyKey) return;
  S.historyKey = key;
  const groups = new Map();
  for (const item of items) { const label = dayLabel(item.finished || item.created); groups.set(label, [...(groups.get(label) || []), item]); }
  $("#history").innerHTML = [...groups].map(([label, list]) => `<div class="group"><h3>${label}</h3><div class="grid">${list.map(historyCards).join("")}</div></div>`).join("")
    || (jobs.length ? "" : `<div class="empty"><b>Nothing here yet</b>${S.mode === "upscale" ? "Add a file, or press ⇧ on a result in another tab." : "Pick a model, write a prompt and press Generate."}</div>`);
}
async function poll() {
  try {
    const state = await api("api/state");
    const finished = S.jobs.some((job) => !state.jobs.find((j) => j.id === job.id)) && state.history.length > S.history.length;
    S.jobs = state.jobs; S.history = state.history;
    renderFeed();
    if (finished) api("api/models?refresh=true").then((models) => { S.models = models; renderControls(); }).catch(() => {});
  } catch { /* server restarting */ }
  setTimeout(poll, S.jobs.some((job) => job.status === "queued" || job.status === "running") ? 1000 : 4000);
}

/* ---------- actions ---------- */
function syncPrompt() { const el = $("#prompt"); if (el) form().prompt = el.value; }
const MAX_SIDE = 2560;
async function shrink(file) {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) return file;
  const bitmap = await createImageBitmap(file).catch(() => null); if (!bitmap) return file;
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  if (scale === 1 && file.size < 2e6) return file;
  const canvas = Object.assign(document.createElement("canvas"), { width: Math.round(bitmap.width * scale), height: Math.round(bitmap.height * scale) });
  canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.93));
  return blob && blob.size < file.size ? new File([blob], file.name.replace(/\.\w+$/, "") + ".jpg", { type: "image/jpeg" }) : file;
}
const send = (file, onProgress) => new Promise((resolve, reject) => {
  const request = new XMLHttpRequest(), body = new FormData(); body.append("file", file);
  request.open("POST", "api/upload"); request.responseType = "json";
  request.upload.onprogress = (event) => event.lengthComputable && onProgress(Math.round((event.loaded / event.total) * 100));
  request.onload = () => (request.status < 300 ? resolve(request.response) : reject(new Error(request.response?.detail || request.statusText)));
  request.onerror = () => reject(new Error("connection lost"));
  request.send(body);
});
let uploads = 0;
async function uploadTo(slot, raw) {
  const f = slot === "upsrc" ? null : form(), kind = raw.type.startsWith("image/") ? "image" : raw.type.startsWith("video/") ? "video" : "audio";
  const entry = { pid: ++uploads, pending: true, kind, name: raw.name, preview: kind === "audio" ? null : URL.createObjectURL(raw) };
  syncPrompt();
  if (slot === "upsrc") S.up.source = entry;
  else if (slot === "refs") { const max = inputsOf().maxRefs || 1; f.refs = max === 1 ? [entry] : [...f.refs, entry].slice(0, max); if (!f.refs.includes(entry)) return toast(`This model takes ${max} references.`); }
  else f[slot] = entry;
  renderControls();
  try {
    const uploaded = await send(await shrink(raw), (percent) => { const el = document.querySelector(`[data-pid="${entry.pid}"] .pct`); if (el) el.textContent = `${percent}%`; });
    Object.assign(entry, uploaded, { pending: false });
    if (slot === "upsrc") return loadUpscalers();
    if (slot === "audio" && isVideo()) {
      const probe = new Audio(URL.createObjectURL(raw));
      probe.onloadedmetadata = () => {
        if (!isFinite(probe.duration) || f.audio !== entry) return;
        const d = S.detail || {}, max = d.frames_maximum && d.fps ? d.frames_maximum / d.fps : 30;
        f.duration = Math.min(Math.floor(max * 10) / 10, Math.ceil(probe.duration * 10) / 10); f.matchAudio = true; renderControls();
        toast(`Duration set to the audio: ${f.duration}s`);
      };
    }
  } catch (error) {
    if (slot === "upsrc") { if (S.up.source === entry) S.up.source = null; } else if (slot === "refs") f.refs = f.refs.filter((file) => file !== entry); else if (f[slot] === entry) f[slot] = null;
    toast(`Upload failed: ${error.message}`);
  }
  renderControls();
}
function pickFile(slot, accept) {
  const input = $("#file"); input.accept = accept; input.multiple = slot === "refs" && inputsOf().maxRefs > 1; input.value = "";
  input.onchange = () => [...input.files].forEach((file) => uploadTo(slot, file));
  input.click();
}
async function generate() {
  syncPrompt();
  const f = form(), model = current(), inputs = inputsOf();
  if (!model) return openModels();
  if ([f.start, f.end, f.audio, f.source, ...f.refs].some((file) => file?.pending)) return toast("Wait for the upload to finish.");
  if (S.mode === "lipsync" && !(inputs.audio && f.audio)) return toast("Add the voice audio first.");
  if (!f.prompt.trim() && !S.detail?.prompt_optional && S.mode !== "lipsync") return toast("Write a prompt first.");
  const refs = inputs.refs ? f.refs.slice(0, inputs.maxRefs) : [];
  if (inputs.needsRef && !refs.length) return toast("This model needs a reference image.");
  S.busy = true; renderControls();
  try {
    await api("api/generate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
      model_type: model.model_type, prompt: resolveMentions(f.prompt.trim()), mode: S.mode, resolution: f.resolution, duration: isVideo() ? f.duration : null, count: f.count,
      negative_prompt: f.negative || null, steps: f.steps ? +f.steps : null, seed: f.seed === "" ? null : +f.seed,
      image_start: inputs.start ? f.start?.id : null, image_end: inputs.end ? f.end?.id : null, image_refs: refs.map((r) => r.id), audio_guide: inputs.audio ? f.audio?.id : null, video_source: inputs.source ? f.source?.id : null, auto_upscale: S.auto && S.mode !== "audio",
    }) });
    $(".feed").scrollTop = 0;
    const state = await api("api/state"); S.jobs = state.jobs; renderFeed();
  } catch (error) { toast(`Could not start: ${error.message}`); }
  S.busy = false; renderControls();
}
function reuse(id) {
  const item = S.history.find((entry) => entry.id === id); if (!item) return;
  const r = item.request, f = form();
  Object.assign(f, { prompt: r.prompt, resolution: r.resolution, duration: r.duration, count: 1, negative: r.negative_prompt || "", steps: r.steps || "", seed: r.seed ?? "" });
  if (S.picked[S.mode] !== r.model_type && S.models.some((m) => m.model_type === r.model_type)) { S.picked[S.mode] = r.model_type; store.set("picked", S.picked); loadDetail(); } else renderControls();
  toast("Prompt and settings restored.");
}

document.addEventListener("click", async (event) => {
  if (!event.target.closest("#menu")) { $("#menu").hidden = true; mention = null; }
  if (event.target.id === "overlay") return closeSheet();
  const el = event.target.closest("[data-act]"); if (!el) return;
  const act = el.dataset.act, f = form();
  if (act === "noop") return event.stopPropagation();
  if (act !== "view") syncPrompt();
  if (act === "close") closeSheet();
  else if (act === "models") openModels();
  else if (act === "advanced") openAdvanced();
  else if (act === "menu") { event.stopPropagation(); showMenu(el.dataset.menu, el); }
  else if (act === "auto") { S.auto = !S.auto; store.set("auto1080", S.auto); renderControls(); }
  else if (act === "rate") openRate();
  else if (act === "count") { f.count = Math.max(1, Math.min(4, f.count + +el.dataset.step)); renderControls(); }
  else if (act === "pick") pickFile(el.dataset.slot, el.dataset.accept);
  else if (act === "showall") { S.showAll = !S.showAll; store.set("showAll", S.showAll); ensurePicked(); openModels(); }
  else if (act === "doupscale") doUpscale();
  else if (act === "upscale") {
    event.stopPropagation();
    const item = S.history.find((entry) => entry.id === el.dataset.id), file = item?.files[+el.dataset.index];
    if (file) { S.up.source = { item: item.id, index: +el.dataset.index, kind: file.kind, name: file.name, url: file.url, thumb: file.thumb }; switchMode("upscale"); }
  }
  else if (act === "unset" && el.dataset.slot === "upsrc") { S.up.source = null; loadUpscalers(); }
  else if (act === "unset") { const [slot, index] = el.dataset.slot.split(":"); if (slot === "audio") f.matchAudio = false; if (slot === "refs") f.refs.splice(+index, 1); else f[slot] = null; renderControls(); }
  else if (act === "generate") generate();
  else if (act === "cancel") { await api(`api/jobs/${el.dataset.id}/cancel`, { method: "POST" }).catch((e) => toast(e.message)); }
  else if (act === "dismiss") { event.stopPropagation(); await api(`api/items/${el.dataset.id}`, { method: "DELETE" }).catch((e) => toast(e.message)); const state = await api("api/state"); S.jobs = state.jobs; S.history = state.history; renderFeed(); }
  else if (act === "reuse") { event.stopPropagation(); reuse(el.dataset.id); }
  else if (act === "view") { const item = S.history.find((entry) => entry.id === el.dataset.id); if (item) openViewer(item, +el.dataset.index); }
});
document.addEventListener("input", (event) => { if (event.target.id === "prompt") mentionMenu(); });
document.addEventListener("keydown", (event) => {
  if (mention && event.target.id === "prompt" && ["ArrowDown", "ArrowUp", "Enter", "Tab"].includes(event.key)) {
    event.preventDefault();
    if (event.key === "Enter" || event.key === "Tab") return pickMention(mention.list[mention.index]);
    mention.index = (mention.index + (event.key === "ArrowDown" ? 1 : mention.list.length - 1)) % mention.list.length;
    return [...$("#menu").children].forEach((button, n) => button.classList.toggle("on", n === mention.index));
  }
  if (event.key === "Escape") { closeSheet(); $("#menu").hidden = true; mention = null; }
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && event.target.id === "prompt") generate();
});
document.addEventListener("mouseover", (event) => {
  const card = event.target.closest?.(".cardm[data-video]"); if (!card || $("video", card)) return;
  const video = Object.assign(document.createElement("video"), { src: card.dataset.video, muted: true, loop: true, playsInline: true, autoplay: true });
  card.insertBefore(video, card.children[1]); card.classList.add("playing");
});
document.addEventListener("mouseout", (event) => {
  const card = event.target.closest?.(".cardm[data-video]"); if (!card || card.contains(event.relatedTarget)) return;
  const video = $("video", card); if (video) { video.removeAttribute("src"); video.load(); video.remove(); card.classList.remove("playing"); }
});
document.addEventListener("paste", (event) => {
  const files = [...(event.clipboardData?.files || [])].filter((file) => file.type.startsWith("image/")); if (!files.length || S.mode === "upscale") return;
  const inputs = inputsOf(), slot = inputs.refs ? "refs" : inputs.start ? "start" : null;
  if (!slot) return toast("This model takes no image.");
  event.preventDefault(); files.forEach((file) => uploadTo(slot, file));
});
document.addEventListener("dragover", (event) => { const drop = event.target.closest?.("[data-act=pick]"); if (drop) { event.preventDefault(); drop.classList.add("over"); } });
document.addEventListener("dragleave", (event) => event.target.closest?.("[data-act=pick]")?.classList.remove("over"));
document.addEventListener("drop", (event) => { const drop = event.target.closest?.("[data-act=pick]"); if (drop) { event.preventDefault(); [...event.dataTransfer.files].forEach((file) => uploadTo(drop.dataset.slot, file)); } });
$("#tabs").addEventListener("click", (event) => {
  const b = event.target.closest("button"); if (!b) return;
  switchMode(b.dataset.mode);
});
$("#mcpButton").addEventListener("click", openMcp);

function ensurePicked() {
  const list = modelsFor(S.mode);
  if (!list.some((m) => m.model_type === S.picked[S.mode])) S.picked[S.mode] = (list.find((m) => m.availability === "available") || list[0])?.model_type;
}
(async function init() {
  if (!MODES.includes(S.mode)) S.mode = "video";
  renderControls();
  try {
    [S.info, S.models] = await Promise.all([api("api/info"), api("api/models")]);
  } catch (error) { toast(`Could not reach WanGP: ${error.message}`); }
  $("#mcpDot").classList.toggle("on", !!S.info.mcp_enabled);
  const gpu = S.info.gpu || {};
  if (gpu.vram_gb) { $("#gpu").textContent = `${gpu.name} · ${Math.round(gpu.vram_gb)} GB`; $("#gpu").hidden = false; }
  if (S.mode === "upscale") renderControls(); else { ensurePicked(); loadDetail(); }
  poll();
})();
