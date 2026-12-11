"use strict";
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const uid = () => "q_" + Math.random().toString(36).slice(2, 8);
const LS = { cfg: "qj.config", eng: "qj.engine" };

const S = {
  step: 1, ds: null, textCols: [], questions: [], defaults: null,
  engine: JSON.parse(localStorage.getItem(LS.eng) || '{"kind":"mock","workers":4}'),
  job: null, results: [], rows: [], timer: null,
};

function toast(msg) { const t = $("#toast"); t.textContent = msg; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => t.hidden = true, 3200); }
let STATIC = false; // true cuando no hay servidor (GitHub Pages)
const jsonPost = b => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) });
const B = {
  defaults: () => STATIC ? StaticBackend.defaults() : api("/api/defaults"),
  sample: () => STATIC ? StaticBackend.sample() : api("/api/sample"),
  async parse(file) { if (STATIC) return StaticBackend.parse(file); const fd = new FormData(); fd.append("file", file); return api("/api/parse", { method: "POST", body: fd }); },
  testEngine: cfg => STATIC ? StaticBackend.testEngine(cfg) : api("/api/engine/test", jsonPost(cfg)),
  async startJob(p) { return STATIC ? StaticBackend.startJob(p) : api("/api/jobs", jsonPost(p)); },
  status: id => STATIC ? Promise.resolve(StaticBackend.status(id)) : api("/api/jobs/" + id),
  cancel: id => STATIC ? StaticBackend.cancel(id) : api(`/api/jobs/${id}/cancel`, { method: "POST" }),
};
async function api(url, opts) {
  const r = await fetch(url, opts);
  if (!r.ok) { let d = r.statusText; try { d = (await r.json()).detail || d; } catch { } throw new Error(typeof d === "string" ? d : JSON.stringify(d)); }
  return r.json();
}

/* ---------- navegación ---------- */
function go(n) {
  S.step = n;
  [1, 2, 3].forEach(i => $("#step" + i).hidden = i !== n);
  $$("#steps button").forEach(b => b.classList.toggle("on", +b.dataset.step === n));
  window.scrollTo(0, 0);
}
$$("#steps button").forEach(b => b.onclick = () => {
  const n = +b.dataset.step;
  if (n >= 2 && !S.ds) return toast("Cargue primero un dataset.");
  if (n === 3 && !S.job) return toast("Aún no se ha ejecutado ninguna clasificación.");
  go(n);
});
$$("[data-goto]").forEach(b => b.onclick = () => go(+b.dataset.goto));

/* ---------- paso 1: datos ---------- */
function setDataset(ds) {
  S.ds = ds;
  const guess = ds.columns.filter(c => /^(title|titulo|título|abstract|resumen|text|texto|descripcion|descripción)$/i.test(c));
  S.textCols = guess.length ? guess : ds.columns.slice(0, Math.min(2, ds.columns.length));
  $("#dataInfo").hidden = false;
  $("#dsName").textContent = ds.name;
  $("#dsCount").textContent = `${ds.rows.length} filas · ${ds.columns.length} columnas`;
  renderCols();
  const rows = ds.rows.slice(0, 6);
  $("#preview").innerHTML = "<thead><tr>" + ds.columns.map(c => `<th>${esc(c)}</th>`).join("") + "</tr></thead><tbody>" +
    rows.map(r => "<tr>" + ds.columns.map(c => `<td class="txt">${esc(r[c])}</td>`).join("") + "</tr>").join("") + "</tbody>";
}
function renderCols() {
  $("#colChips").innerHTML = S.ds.columns.map(c => `<span class="chip ${S.textCols.includes(c) ? "on" : ""}" data-c="${esc(c)}">${esc(c)}</span>`).join("");
  $$("#colChips .chip").forEach(ch => ch.onclick = () => {
    const c = ch.dataset.c;
    S.textCols = S.textCols.includes(c) ? S.textCols.filter(x => x !== c) : S.ds.columns.filter(x => x === c || S.textCols.includes(x));
    renderCols();
  });
}
async function upload(file) {
  try { setDataset(await B.parse(file)); toast("Dataset cargado."); }
  catch (e) { toast("Error: " + e.message); }
}
$("#file").onchange = e => e.target.files[0] && upload(e.target.files[0]);
$("#btnSample").onclick = async () => setDataset(await B.sample());
const drop = $("#drop");
["dragover", "dragenter"].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove("over"); }));
drop.addEventListener("drop", e => e.dataTransfer.files[0] && upload(e.dataTransfer.files[0]));

/* ---------- paso 2: preguntas ---------- */
const TYPE_NAME = { choice: "Elección", noul: "Sí / No", score: "Escala" };
function newQuestion(type) {
  const base = { id: uid(), type, name: "Nueva pregunta", instructions: "" };
  if (type === "choice") base.options = [{ label: "Opción A", description: "" }, { label: "Opción B", description: "" }];
  if (type === "noul") Object.assign(base, { true_label: "Sí", false_label: "No", true_criterion: "", false_criterion: "", threshold: 0.5 });
  if (type === "score") base.levels = [{ label: "Bajo", description: "" }, { label: "Alto", description: "" }];
  return base;
}
function saveCfg() { localStorage.setItem(LS.cfg, JSON.stringify({ text_columns: S.textCols, questions: S.questions })); }
function renderQuestions() {
  $("#questions").innerHTML = S.questions.map((q, qi) => {
    const list = q.type === "choice" ? q.options : q.type === "score" ? q.levels : null;
    const key = q.type === "choice" ? "options" : "levels";
    let body = `<label>Instrucción para el modelo<textarea data-q="${qi}" data-f="instructions">${esc(q.instructions)}</textarea></label>`;
    if (list) {
      body += `<div class="hint">${q.type === "score" ? "Niveles ordenados de menor a mayor." : "Una opción por etiqueta; la descripción define el criterio."}</div>` +
        list.map((o, oi) => `<div class="opt"><input data-q="${qi}" data-k="${key}" data-o="${oi}" data-f="label" value="${esc(o.label)}" placeholder="Etiqueta">
        <textarea data-q="${qi}" data-k="${key}" data-o="${oi}" data-f="description" placeholder="Criterio / descripción">${esc(o.description)}</textarea>
        <button class="btn sm danger" data-del-o="${qi},${oi},${key}" title="Eliminar">✕</button></div>`).join("") +
        `<button class="btn sm" data-add-o="${qi},${key}">+ ${q.type === "score" ? "Nivel" : "Opción"}</button>`;
    } else {
      body += `<div class="two"><label>Etiqueta si se cumple<input data-q="${qi}" data-f="true_label" value="${esc(q.true_label)}"></label>
        <label>Etiqueta si no se cumple<input data-q="${qi}" data-f="false_label" value="${esc(q.false_label)}"></label></div>
        <div class="two"><label>Criterio «se cumple»<textarea data-q="${qi}" data-f="true_criterion">${esc(q.true_criterion)}</textarea></label>
        <label>Criterio «no se cumple»<textarea data-q="${qi}" data-f="false_criterion">${esc(q.false_criterion)}</textarea></label></div>
        <label style="max-width:260px">Umbral de probabilidad (0–1)<input type="number" min="0" max="1" step="0.05" data-q="${qi}" data-f="threshold" value="${q.threshold}"></label>`;
    }
    return `<div class="card q"><div class="head"><span class="tag">${TYPE_NAME[q.type]}</span>
      <input data-q="${qi}" data-f="name" value="${esc(q.name)}" aria-label="Nombre de la pregunta">
      <button class="btn sm" data-mv="${qi},-1" title="Subir">↑</button><button class="btn sm" data-mv="${qi},1" title="Bajar">↓</button>
      <button class="btn sm" data-dup="${qi}">Duplicar</button><button class="btn sm danger" data-del="${qi}">Eliminar</button></div>${body}</div>`;
  }).join("") || `<div class="card hint">No hay preguntas. Añada una con los botones inferiores.</div>`;
}
$("#questions").addEventListener("input", e => {
  const d = e.target.dataset; if (d.f === undefined) return;
  const q = S.questions[+d.q];
  const tgt = d.k ? q[d.k][+d.o] : q;
  tgt[d.f] = d.f === "threshold" ? parseFloat(e.target.value) : e.target.value;
  saveCfg();
});
$("#questions").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  const d = b.dataset;
  if (d.del !== undefined) S.questions.splice(+d.del, 1);
  else if (d.dup !== undefined) { const c = structuredClone(S.questions[+d.dup]); c.id = uid(); c.name += " (copia)"; S.questions.splice(+d.dup + 1, 0, c); }
  else if (d.mv) { const [i, s] = d.mv.split(",").map(Number), j = i + s; if (j < 0 || j >= S.questions.length) return; [S.questions[i], S.questions[j]] = [S.questions[j], S.questions[i]]; }
  else if (d.addO) { const [i, k] = d.addO.split(","); S.questions[+i][k].push({ label: "", description: "" }); }
  else if (d.delO) { const [i, o, k] = d.delO.split(","); if (S.questions[+i][k].length <= 2) return toast("Se requieren al menos 2 elementos."); S.questions[+i][k].splice(+o, 1); }
  else return;
  saveCfg(); renderQuestions();
});
$$("[data-add]").forEach(b => b.onclick = () => { S.questions.push(newQuestion(b.dataset.add)); saveCfg(); renderQuestions(); });
$("#btnExportCfg").onclick = () => {
  const blob = new Blob([JSON.stringify({ text_columns: S.textCols, questions: S.questions }, null, 2)], { type: "application/json" });
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: "criterios.json" }); a.click();
};
$("#btnImportCfg").onclick = () => $("#cfgFile").click();
$("#cfgFile").onchange = async e => {
  try { const c = JSON.parse(await e.target.files[0].text()); if (!Array.isArray(c.questions)) throw 0; S.questions = c.questions; saveCfg(); renderQuestions(); toast("Criterios importados."); }
  catch { toast("Archivo de criterios no válido."); }
  e.target.value = "";
};
$("#btnResetCfg").onclick = () => { if (confirm("¿Restablecer las preguntas de ejemplo? Se perderán los cambios.")) { S.questions = structuredClone(S.defaults.questions); saveCfg(); renderQuestions(); } };

function validate() {
  if (!S.textCols.length) return "Seleccione al menos una columna de texto en el paso 1.";
  if (!S.questions.length) return "Defina al menos una pregunta.";
  for (const q of S.questions) {
    if (!q.instructions.trim()) return `«${q.name}»: falta la instrucción.`;
    const l = q.type === "choice" ? q.options : q.type === "score" ? q.levels : null;
    if (l && l.some(o => !o.label.trim())) return `«${q.name}»: hay etiquetas vacías.`;
    if (l && new Set(l.map(o => o.label)).size !== l.length) return `«${q.name}»: las etiquetas deben ser distintas.`;
    if (!l && (!q.true_label.trim() || !q.false_label.trim() || q.true_label === q.false_label)) return `«${q.name}»: las etiquetas Sí/No deben existir y ser distintas.`;
    if (!l && (!q.true_criterion.trim() || !q.false_criterion.trim())) return `«${q.name}»: faltan criterios.`;
  }
}

/* ---------- ejecución ---------- */
$("#btnRun").onclick = async () => {
  const err = validate(); if (err) return toast(err);
  try {
    const { job_id } = await B.startJob({ columns: S.ds.columns, rows: S.ds.rows, text_columns: S.textCols, questions: S.questions, engine: engineCfg(), workers: S.engine.workers || 4 });
    S.job = job_id; S.rows = S.ds.rows; S.results = []; S.runQs = structuredClone(S.questions);
    if (STATIC) { $("#expCsv").href = $("#expXlsx").href = "#"; $("#expCsv").onclick = e => { e.preventDefault(); StaticBackend.exportFile(S.job, "csv"); }; $("#expXlsx").onclick = e => { e.preventDefault(); StaticBackend.exportFile(S.job, "xlsx"); }; }
    else { $("#expCsv").onclick = $("#expXlsx").onclick = null; $("#expCsv").href = `/api/jobs/${job_id}/export?format=csv`; $("#expXlsx").href = `/api/jobs/${job_id}/export?format=xlsx`; }
    $("#btnCancel").hidden = false; $("#progressWrap").hidden = false;
    $("#runInfo").textContent = `Motor: ${$("#engineLabel").textContent.replace("Motor: ", "")} · ${S.rows.length} registros · ${S.runQs.length} preguntas`;
    go(3); poll();
  } catch (e) { toast(e.message); }
};
$("#btnCancel").onclick = () => B.cancel(S.job);
function poll() {
  clearTimeout(S.timer);
  S.timer = setTimeout(async () => {
    try {
      const st = await B.status(S.job);
      S.results = st.results;
      const pct = st.total ? Math.round(100 * st.done / st.total) : 0;
      $("#progressBar").style.width = pct + "%"; $("#progressTxt").textContent = `${st.done} / ${st.total}`;
      renderResults();
      if (st.status === "running") return poll();
      $("#btnCancel").hidden = true; $("#progressWrap").hidden = st.status === "done";
      if (st.status === "error") toast("Error: " + st.error);
      if (st.status === "cancelled") toast("Clasificación detenida.");
    } catch (e) { toast(e.message); }
  }, 700);
}

/* ---------- resultados ---------- */
const badgeClass = (q, label) => {
  const labels = q.type === "choice" ? q.options.map(o => o.label) : q.type === "score" ? q.levels.map(o => o.label) : [q.true_label, q.false_label];
  const i = labels.indexOf(label); return i < 0 ? "" : "c" + (i % 4);
};
const cellHtml = (q, r) => {
  if (!r) return '<span class="hint">…</span>';
  if (r.error) return `<span class="err" title="${esc(r.error)}">error</span>`;
  const c = r.confidence ?? 0;
  return `<span class="badge ${badgeClass(q, r.label)}">${esc(r.label)}</span><span class="conf" title="Confianza ${(c * 100).toFixed(0)} %"><i style="width:${c * 100}%"></i></span>`;
};
function renderResults() {
  const Q = S.runQs; if (!Q) return;
  // resumen
  $("#summary").innerHTML = Q.map((q, qi) => {
    const counts = {}; let n = 0;
    S.results.forEach(r => { const x = r && r[q.id]; if (x && x.label) { counts[x.label] = (counts[x.label] || 0) + 1; n++; } });
    return `<div class="card"><strong>${esc(q.name)}</strong><span class="hint"> · ${n} clasificados</span>` +
      Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([l, c]) =>
        `<div class="bar" data-fq="${qi}" data-fl="${esc(l)}"><b>${esc(l)}</b><div class="t"><i style="width:${100 * c / Math.max(n, 1)}%"></i></div><span>${c}</span></div>`).join("") + `</div>`;
  }).join("");
  $$("#summary .bar").forEach(b => b.onclick = () => { $("#fQuestion").value = b.dataset.fq; fillLabels(); $("#fLabel").value = b.dataset.fl; renderResults(); });
  // filtros
  const fq = $("#fQuestion");
  if (fq.options.length !== Q.length + 1) { fq.innerHTML = '<option value="">Todas las preguntas</option>' + Q.map((q, i) => `<option value="${i}">${esc(q.name)}</option>`).join(""); }
  const text = $("#search").value.toLowerCase(), qi = fq.value, lab = $("#fLabel").value, low = $("#fLow").checked;
  const idx = [];
  S.rows.forEach((row, i) => {
    const res = S.results[i];
    if (text && !S.textCols.some(c => String(row[c] ?? "").toLowerCase().includes(text))) return;
    if (qi !== "" && lab) { const x = res && res[Q[+qi].id]; if (!x || x.label !== lab) return; }
    if (low) { const xs = Q.map(q => res && res[q.id]).filter(Boolean); if (!xs.some(x => (x.confidence ?? 1) < 0.6 || x.error)) return; }
    idx.push(i);
  });
  $("#fCount").textContent = `${idx.length} de ${S.rows.length}`;
  const first = S.textCols[0];
  $("#results").innerHTML = "<thead><tr><th>#</th>" + S.textCols.slice(0, 2).map(c => `<th>${esc(c)}</th>`).join("") + Q.map(q => `<th>${esc(q.name)}</th>`).join("") + "</tr></thead><tbody>" +
    idx.slice(0, 1000).map(i => `<tr data-i="${i}"><td>${i + 1}</td>` + S.textCols.slice(0, 2).map(c => `<td class="txt">${esc(S.rows[i][c])}</td>`).join("") +
      Q.map(q => `<td>${cellHtml(q, S.results[i] && S.results[i][q.id])}</td>`).join("") + "</tr>").join("") + "</tbody>";
  if (idx.length > 1000) $("#fCount").textContent += " (se muestran 1000; exporte para ver todo)";
}
function fillLabels() {
  const qi = $("#fQuestion").value, sel = $("#fLabel"); sel.innerHTML = '<option value="">Todas las etiquetas</option>';
  if (qi === "") return; const q = S.runQs[+qi];
  const labels = q.type === "choice" ? q.options : q.type === "score" ? q.levels : [{ label: q.true_label }, { label: q.false_label }];
  labels.forEach(o => sel.insertAdjacentHTML("beforeend", `<option>${esc(o.label)}</option>`));
}
$("#fQuestion").onchange = () => { fillLabels(); renderResults(); };
["#fLabel", "#fLow"].forEach(s => $(s).onchange = renderResults);
$("#search").oninput = renderResults;
$("#results").addEventListener("click", e => { const tr = e.target.closest("tr[data-i]"); if (tr) openDrawer(+tr.dataset.i); });
function openDrawer(i) {
  const row = S.rows[i], res = S.results[i] || {};
  let h = `<h2>Registro ${i + 1}</h2><dl>` + S.ds.columns.map(c => `<dt>${esc(c)}</dt><dd>${esc(row[c])}</dd>`).join("") + "</dl><h2 style='margin-top:22px'>Clasificación</h2>";
  S.runQs.forEach(q => {
    const r = res[q.id];
    h += `<div class="card"><strong>${esc(q.name)}</strong><div style="margin:6px 0">${cellHtml(q, r)}</div>`;
    if (r && r.probabilities) h += Object.entries(r.probabilities).map(([l, p]) => `<div class="bar"><b>${esc(l)}</b><div class="t"><i style="width:${p * 100}%"></i></div><span>${(p * 100).toFixed(1)}%</span></div>`).join("");
    if (r && r.score !== undefined) h += `<div class="hint">Puntuación esperada: ${r.score.toFixed(2)} (0 = primer nivel)</div>`;
    if (r && r.error) h += `<div class="err">${esc(r.error)}</div>`;
    h += "</div>";
  });
  $("#drawerBody").innerHTML = h; $("#drawer").hidden = false;
}
$("#drawerClose").onclick = () => $("#drawer").hidden = true;
document.addEventListener("keydown", e => e.key === "Escape" && ($("#drawer").hidden = true));

/* ---------- motor ---------- */
function engineCfg() { const e = S.engine; return { kind: e.kind, base_url: e.base_url || "", model: e.model || "", api_key: e.api_key || "", model_dir: e.model_dir || "" }; }
function engineUi() {
  const k = $("#engKind").value;
  $("#engOpenai").hidden = k !== "openai"; $("#engLocal").hidden = k !== "local";
}
function refreshEngineBadge() {
  const names = { mock: "demo", openai: "API", local: "local" };
  $("#engineLabel").textContent = "Motor: " + names[S.engine.kind]; $("#engineDot").classList.toggle("ok", S.engine.kind !== "mock");
}
$("#btnEngine").onclick = () => {
  const e = S.engine;
  $("#engKind").value = e.kind; $("#engUrl").value = e.base_url || ""; $("#engModel").value = e.model || ""; $("#engKey").value = e.api_key || "";
  $("#engDir").value = e.model_dir || ""; $("#engWorkers").value = e.workers || 4; $("#engStatus").textContent = ""; engineUi(); $("#engineDlg").showModal();
};
$("#engKind").onchange = engineUi;
function readEngineForm() { return { kind: $("#engKind").value, base_url: $("#engUrl").value.trim(), model: $("#engModel").value.trim(), api_key: $("#engKey").value, model_dir: $("#engDir").value.trim(), workers: +$("#engWorkers").value || 4 }; }
$("#engTest").onclick = async () => {
  const st = $("#engStatus"); st.textContent = "Probando…";
  const r = await B.testEngine(readEngineForm());
  st.textContent = r.ok ? "Conexión correcta." : "Error: " + r.detail;
};
$("#engineDlg").addEventListener("close", () => {
  if ($("#engineDlg").returnValue !== "ok") return;
  S.engine = readEngineForm(); localStorage.setItem(LS.eng, JSON.stringify(S.engine)); refreshEngineBadge();
});

/* ---------- arranque ---------- */
(async function init() {
  try { const r = await fetch("/api/defaults"); STATIC = !(r.ok && (r.headers.get("content-type") || "").includes("json")); } catch { STATIC = true; }
  if (STATIC) {
    document.body.classList.add("static");
    $('#engKind option[value="local"]').remove();
    if (S.engine.kind === "local") S.engine.kind = "mock";
    $("#staticNote").hidden = false;
  }
  S.defaults = await B.defaults();
  const saved = JSON.parse(localStorage.getItem(LS.cfg) || "null");
  S.questions = saved?.questions?.length ? saved.questions : structuredClone(S.defaults.questions);
  renderQuestions(); refreshEngineBadge(); go(1);
})();
