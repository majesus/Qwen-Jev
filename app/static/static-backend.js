"use strict";
/* Backend en el navegador para GitHub Pages: sustituye a la API FastAPI.
   Motores: demo y API compatible con OpenAI (el servidor debe permitir CORS). */
const StaticBackend = (() => {
  const MAX_ROWS = 20000, MAX_CHARS = 48000;
  const jobs = {};

  /* ---- lectura de ficheros ---- */
  function parseCSV(text) {
    text = text.replace(/^﻿/, "");
    const first = text.split(/\r?\n/, 1)[0];
    const delim = [",", ";", "\t", "|"].map(d => [d, first.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
    const rows = []; let row = [], cell = "", q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
      else if (c === '"') q = true;
      else if (c === delim) { row.push(cell); cell = ""; }
      else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
      else cell += c;
    }
    if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
    return rows.filter(r => r.some(c => String(c).trim() !== ""));
  }
  function toDataset(name, matrix) {
    if (!matrix.length) throw new Error("El archivo está vacío.");
    const seen = {};
    const columns = matrix[0].map((h, i) => {
      let c = String(h ?? "").trim() || `columna_${i + 1}`;
      seen[c] = (seen[c] || 0) + 1; return seen[c] === 1 ? c : `${c}_${seen[c]}`;
    });
    const rows = matrix.slice(1).map(r => Object.fromEntries(columns.map((c, i) => [c, r[i] ?? ""])));
    if (rows.length > MAX_ROWS) throw new Error(`El archivo supera el máximo de ${MAX_ROWS} filas.`);
    return { name, columns, rows };
  }
  async function loadXlsxLib() {
    if (window.XLSX) return;
    await new Promise((ok, ko) => { const s = document.createElement("script"); s.src = "static/vendor/xlsx.full.min.js"; s.onload = ok; s.onerror = () => ko(new Error("No se pudo cargar el lector XLSX.")); document.head.append(s); });
  }
  async function parse(file) {
    const n = file.name.toLowerCase();
    if (/\.(xlsx|xlsm)$/.test(n)) {
      await loadXlsxLib();
      const wb = XLSX.read(await file.arrayBuffer(), { type: "array" });
      return toDataset(file.name, XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: "", blankrows: false }));
    }
    if (/\.(csv|tsv|txt)$/.test(n)) return toDataset(file.name, parseCSV(await file.text()));
    throw new Error("Formato no admitido. Utilice CSV, TSV o XLSX.");
  }

  /* ---- motores ---- */
  const buildState = (row, cols) => cols.map(c => [c, String(row[c] ?? "").trim()]).filter(x => x[1]).map(x => `${x[0]}: ${x[1]}`).join("\n").slice(0, MAX_CHARS);
  const STOP = new Set(["para", "como", "pero", "este", "esta", "esto", "estudio", "sobre", "entre", "puede", "tiene", "that", "this", "with", "from"]);
  const toks = t => new Set((t.toLowerCase().match(/[a-záéíóúüñ]{4,}/g) || []).filter(w => !STOP.has(w)).map(w => w.slice(0, 5)));
  const aff = (st, text) => { const t = toks(text); let n = 0; t.forEach(x => st.has(x) && n++); return n / (Math.sqrt(t.size) || 1); };
  const softmax = (arr, T) => { const m = Math.max(...arr), e = arr.map(v => Math.exp((v - m) / T)), z = e.reduce((a, b) => a + b, 0); return e.map(v => v / z); };
  const rChoice = (probs, labels) => {
    let p = labels.map(l => Number(probs[l]) || 0); const z = p.reduce((a, b) => a + b, 0) || 1; p = p.map(v => v / z);
    const i = p.indexOf(Math.max(...p)); return { label: labels[i], confidence: p[i], probabilities: Object.fromEntries(labels.map((l, k) => [l, p[k]])) };
  };
  const rNoul = (p, q) => {
    p = Math.min(Math.max(Number(p), 0), 1); const yes = p >= (q.threshold ?? 0.5);
    return { label: yes ? q.true_label : q.false_label, confidence: yes ? p : 1 - p, probability: p, probabilities: { [q.true_label]: p, [q.false_label]: 1 - p } };
  };
  const rScore = (s, lv) => {
    s = Math.min(Math.max(Number(s), 0), lv.length - 1); const i = Math.round(s), d = Math.abs(s - i);
    return { label: lv[i].label, score: s, confidence: d < 0.5 ? 1 - 2 * d : 0 };
  };
  const mock = {
    choice(state, q) { const st = toks(state), L = q.options.map(o => o.label); return rChoice(Object.fromEntries(softmax(q.options.map(o => aff(st, o.label + " " + (o.description || ""))), 0.6).map((p, i) => [L[i], p])), L); },
    noul(state, q) { const st = toks(state); const a = aff(st, (q.true_criterion || "") + " " + q.true_label), b = aff(st, (q.false_criterion || "") + " " + q.false_label); return rNoul(1 / (1 + Math.exp(-(a - b) * 1.5)), q); },
    score(state, q) { const st = toks(state), p = softmax(q.levels.map(l => aff(st, l.label + " " + (l.description || ""))), 0.6); return rScore(p.reduce((s, v, i) => s + i * v, 0), q.levels); },
  };
  async function ask(cfg, system, user) {
    const r = await fetch(cfg.base_url.replace(/\/+$/, "") + "/chat/completions", {
      method: "POST", headers: { "Content-Type": "application/json", ...(cfg.api_key ? { Authorization: "Bearer " + cfg.api_key } : {}) },
      body: JSON.stringify({ model: cfg.model, temperature: 0, messages: [{ role: "system", content: system }, { role: "user", content: user }] }),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    let t = (await r.json()).choices[0].message.content.replace(/<think>[\s\S]*?<\/think>/g, "");
    const m = t.match(/\{[\s\S]*\}/); if (!m) throw new Error("Respuesta sin JSON: " + t.slice(0, 150));
    return JSON.parse(m[0]);
  }
  const SYS = {
    choice: 'You are a precise record classifier. Reply ONLY with JSON: {"label": <one of the labels>, "probabilities": {<label>: <number>, ...}} with probabilities summing to 1.',
    noul: 'You are a precise record classifier. Reply ONLY with JSON: {"probability": <number 0..1 that the TRUE criterion applies>}.',
    score: 'You are a precise record rater. Reply ONLY with JSON: {"score": <number between 0 and N-1, may be fractional>}.',
  };
  const remote = {
    async choice(cfg, state, q) {
      const L = q.options.map(o => o.label), desc = q.options.map(o => `- "${o.label}": ${o.description || ""}`).join("\n");
      const d = await ask(cfg, SYS.choice, `${q.instructions}\n\nOptions:\n${desc}\n\nRecord:\n${state}`);
      let p = d.probabilities || {}; if (!Object.keys(p).length && L.includes(d.label)) p = { [d.label]: 1 };
      return rChoice(p, L);
    },
    async noul(cfg, state, q) { return rNoul((await ask(cfg, SYS.noul, `${q.instructions}\n\nTRUE criterion: ${q.true_criterion}\nFALSE criterion: ${q.false_criterion}\n\nRecord:\n${state}`)).probability, q); },
    async score(cfg, state, q) { const lv = q.levels.map((l, i) => `${i}: ${l.description || l.label}`).join("\n"); return rScore((await ask(cfg, SYS.score, `${q.instructions}\n\nLevels (ordered):\n${lv}\n\nRecord:\n${state}`)).score, q.levels); },
  };
  const runOne = (cfg, state, q) => cfg.kind === "mock" ? Promise.resolve(mock[q.type](state, q)) : remote[q.type](cfg, state, q);
  const needRemote = cfg => { if (cfg.kind === "local") throw new Error("El modelo local no está disponible en la versión estática."); if (cfg.kind === "openai" && (!cfg.base_url || !cfg.model)) throw new Error("Debe indicar la URL base y el nombre del modelo."); };

  /* ---- API equivalente a la del servidor ---- */
  async function testEngine(cfg) {
    try { needRemote(cfg); if (cfg.kind === "openai") await ask(cfg, "Responde solo con JSON.", 'Devuelve {"ok": true}'); return { ok: true, detail: "ok" }; }
    catch (e) { return { ok: false, detail: e.message + (cfg.kind === "openai" ? " (¿el servidor permite CORS desde este origen?)" : "") }; }
  }
  function startJob(p) {
    needRemote(p.engine);
    const id = Math.random().toString(36).slice(2, 10);
    const st = jobs[id] = { status: "running", done: 0, total: p.rows.length, results: new Array(p.rows.length).fill(null), error: null, cancel: false, p };
    const workers = p.engine.kind === "mock" ? 4 : Math.max(1, Math.min(p.workers || 4, 16)); let next = 0;
    const lane = async () => {
      while (!st.cancel && next < p.rows.length) {
        const i = next++, state = buildState(p.rows[i], p.text_columns), res = {};
        for (const q of p.questions) { try { res[q.id] = await runOne(p.engine, state, q); } catch (e) { res[q.id] = { error: String(e.message || e).slice(0, 300) }; } }
        st.results[i] = res; st.done++;
        if (p.engine.kind === "mock" && i % 20 === 0) await new Promise(r => setTimeout(r));
      }
    };
    Promise.all(Array.from({ length: workers }, lane)).then(() => st.status = st.cancel ? "cancelled" : "done").catch(e => { st.status = "error"; st.error = e.message; });
    return { job_id: id };
  }
  const status = id => { const s = jobs[id]; return { status: s.status, done: s.done, total: s.total, results: s.results.slice(), error: s.error }; };
  const cancel = id => { if (jobs[id]) jobs[id].cancel = true; };

  /* ---- exportación ---- */
  function flatten(id) {
    const { p, results } = jobs[id], head = [...p.columns];
    p.questions.forEach(q => { head.push(`${q.name} · etiqueta`, `${q.name} · confianza`); if (q.type === "score") head.push(`${q.name} · puntuación`); head.push(`${q.name} · probabilidades`); });
    const rows = p.rows.map((row, i) => {
      const line = p.columns.map(c => row[c] ?? "");
      p.questions.forEach(q => {
        const r = (results[i] || {})[q.id] || {};
        if (r.error) { line.push("ERROR: " + r.error, "", ...(q.type === "score" ? [""] : []), ""); return; }
        line.push(r.label ?? "", r.confidence != null ? +r.confidence.toFixed(4) : "");
        if (q.type === "score") line.push(r.score != null ? +r.score.toFixed(3) : "");
        line.push(Object.entries(r.probabilities || {}).map(([k, v]) => `${k}=${v.toFixed(3)}`).join("; "));
      });
      return line;
    });
    return [head, ...rows];
  }
  async function exportFile(id, format) {
    const m = flatten(id); let blob, name;
    if (format === "xlsx") { await loadXlsxLib(); const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(m), "Clasificación"); blob = new Blob([XLSX.write(wb, { type: "array", bookType: "xlsx" })], { type: "application/octet-stream" }); name = "clasificacion.xlsx"; }
    else { const esc = v => /[",\n\r;]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v); blob = new Blob(["﻿" + m.map(r => r.map(esc).join(",")).join("\r\n")], { type: "text/csv;charset=utf-8" }); name = "clasificacion.csv"; }
    Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: name }).click();
  }
  async function defaults() { return (await fetch("data/default_config.json")).json(); }
  async function sample() { const d = toDataset("sample_dataset.csv", parseCSV(await (await fetch("data/sample_dataset.csv")).text())); return d; }
  return { parse, defaults, sample, testEngine, startJob, status, cancel, exportFile };
})();
