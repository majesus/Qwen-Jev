"""API FastAPI: carga de datasets, trabajos de clasificación y exportación."""
from __future__ import annotations

import json
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import quote

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import tabular
from .engines import Engine, build_state, make_engine

ROOT = Path(__file__).resolve().parent.parent
STATIC = Path(__file__).parent / "static"
app = FastAPI(title="Qwen-Jev Screening")

JOBS: dict[str, dict] = {}
_ENGINES: dict[str, Engine] = {}
_LOCK = threading.Lock()


class Job(BaseModel):
    columns: list[str]
    rows: list[dict]
    text_columns: list[str]
    questions: list[dict]
    engine: dict
    workers: int = 4


def _engine(cfg: dict) -> Engine:
    key = json.dumps(cfg, sort_keys=True)
    with _LOCK:
        if key not in _ENGINES:
            _ENGINES[key] = make_engine(cfg)  # el modelo local se carga una sola vez
        return _ENGINES[key]


def _validate(q: dict) -> None:
    t = q.get("type")
    if t == "choice" and len(q.get("options", [])) < 2:
        raise ValueError(f"«{q.get('name')}»: se requieren al menos 2 opciones.")
    if t == "score" and len(q.get("levels", [])) < 2:
        raise ValueError(f"«{q.get('name')}»: se requieren al menos 2 niveles.")
    if t not in ("choice", "noul", "score"):
        raise ValueError(f"Tipo de pregunta desconocido: {t}")


def _run(job_id: str, job: Job) -> None:
    st = JOBS[job_id]
    try:
        for q in job.questions:
            _validate(q)
        engine = _engine(job.engine)
        # El modelo local no es seguro para hilos: se serializa.
        workers = 1 if job.engine.get("kind") == "local" else max(1, min(job.workers, 16))

        def work(i: int) -> None:
            if st["cancel"]:
                return
            state = build_state(job.rows[i], job.text_columns)
            res = {}
            for q in job.questions:
                try:
                    res[q["id"]] = engine.run(state, q)
                except Exception as e:  # error por celda, no aborta el trabajo
                    res[q["id"]] = {"error": str(e)[:300]}
            st["results"][i] = res
            st["done"] += 1

        with ThreadPoolExecutor(workers) as ex:
            list(ex.map(work, range(len(job.rows))))
        st["status"] = "cancelled" if st["cancel"] else "done"
    except Exception as e:
        st["status"], st["error"] = "error", str(e)


@app.get("/api/defaults")
def defaults():
    return json.loads((ROOT / "data" / "default_config.json").read_text(encoding="utf-8"))


@app.get("/api/sample")
def sample():
    p = ROOT / "data" / "sample_dataset.csv"
    cols, rows = tabular.parse_file(p.name, p.read_bytes())
    return {"name": p.name, "columns": cols, "rows": rows}


@app.post("/api/parse")
async def parse(file: UploadFile = File(...)):
    try:
        cols, rows = tabular.parse_file(file.filename or "", await file.read())
    except Exception as e:
        raise HTTPException(400, str(e))
    return {"name": file.filename, "columns": cols, "rows": rows}


@app.post("/api/engine/test")
def test_engine(cfg: dict):
    try:
        return {"ok": True, "detail": _engine(cfg).check()}
    except Exception as e:
        return {"ok": False, "detail": str(e)[:300]}


@app.post("/api/jobs")
def create_job(job: Job):
    if not job.rows:
        raise HTTPException(400, "El dataset no contiene filas.")
    if not job.text_columns:
        raise HTTPException(400, "Seleccione al menos una columna de texto.")
    if not job.questions:
        raise HTTPException(400, "Defina al menos una pregunta.")
    jid = uuid.uuid4().hex[:12]
    JOBS[jid] = {"status": "running", "done": 0, "total": len(job.rows), "results": [None] * len(job.rows),
                 "cancel": False, "error": None, "columns": job.columns, "rows": job.rows, "questions": job.questions}
    threading.Thread(target=_run, args=(jid, job), daemon=True).start()
    return {"job_id": jid}


@app.get("/api/jobs/{jid}")
def job_status(jid: str):
    st = JOBS.get(jid)
    if not st:
        raise HTTPException(404, "Trabajo no encontrado.")
    return {k: st[k] for k in ("status", "done", "total", "results", "error")}


@app.post("/api/jobs/{jid}/cancel")
def cancel(jid: str):
    if jid in JOBS:
        JOBS[jid]["cancel"] = True
    return {"ok": True}


@app.get("/api/jobs/{jid}/export")
def export(jid: str, format: str = "csv"):
    st = JOBS.get(jid)
    if not st:
        raise HTTPException(404, "Trabajo no encontrado.")
    head, rows = tabular.flatten(st["columns"], st["rows"], st["results"], st["questions"])
    if format == "xlsx":
        data, mime = tabular.to_xlsx(head, rows), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    else:
        data, mime = tabular.to_csv(head, rows), "text/csv; charset=utf-8"
    fname = quote(f"clasificacion.{'xlsx' if format == 'xlsx' else 'csv'}")
    return Response(data, media_type=mime, headers={"Content-Disposition": f"attachment; filename*=UTF-8''{fname}"})


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")


app.mount("/static", StaticFiles(directory=STATIC), name="static")
