import io
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

from fastapi.testclient import TestClient
from openpyxl import Workbook

from app.main import app

c = TestClient(app)


def _run(engine, rows=None, cols=None):
    d, s = c.get("/api/defaults").json(), c.get("/api/sample").json()
    rows = rows or s["rows"][:5]
    jid = c.post("/api/jobs", json={"columns": s["columns"], "rows": rows, "text_columns": ["title", "abstract"],
                                    "questions": d["questions"], "engine": engine}).json()["job_id"]
    for _ in range(100):
        st = c.get(f"/api/jobs/{jid}").json()
        if st["status"] != "running":
            return jid, st
        time.sleep(0.05)
    raise AssertionError("timeout")


def test_mock_job_and_exports():
    jid, st = _run({"kind": "mock"})
    assert st["status"] == "done" and st["done"] == 5
    r = st["results"][0]
    assert set(r) == {"q_decision", "q_rct", "q_relevancia"}
    assert abs(sum(r["q_decision"]["probabilities"].values()) - 1) < 1e-6
    assert c.get(f"/api/jobs/{jid}/export?format=csv").content.startswith(b"\xef\xbb\xbf")
    assert c.get(f"/api/jobs/{jid}/export?format=xlsx").content[:2] == b"PK"


def test_parse_xlsx_and_csv():
    wb = Workbook(); ws = wb.active; ws.append(["title", "abstract"]); ws.append(["a", "b"])
    buf = io.BytesIO(); wb.save(buf)
    r = c.post("/api/parse", files={"file": ("x.xlsx", buf.getvalue())}).json()
    assert r["columns"] == ["title", "abstract"] and r["rows"] == [{"title": "a", "abstract": "b"}]
    r = c.post("/api/parse", files={"file": ("x.csv", "a;b\n1;2\n".encode())}).json()
    assert r["rows"] == [{"a": "1", "b": "2"}]
    assert c.post("/api/parse", files={"file": ("x.pdf", b"x")}).status_code == 400


def test_validation_errors():
    d = c.get("/api/defaults").json()
    bad = [{"id": "x", "name": "n", "type": "choice", "instructions": "i", "options": [{"label": "a"}]}]
    jid = c.post("/api/jobs", json={"columns": ["t"], "rows": [{"t": "x"}], "text_columns": ["t"], "questions": bad, "engine": {"kind": "mock"}}).json()["job_id"]
    time.sleep(0.3)
    assert c.get(f"/api/jobs/{jid}").json()["status"] == "error"


def test_openai_engine_against_fake_server():
    class H(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            sysmsg = body["messages"][0]["content"]
            out = ('{"label":"Incluir","probabilities":{"Incluir":0.8,"Excluir":0.1,"Revisar":0.1}}' if '"label"' in sysmsg
                   else '{"probability":0.9}' if "probability" in sysmsg else '{"score":1.8}')
            data = json.dumps({"choices": [{"message": {"content": out}}]}).encode()
            self.send_response(200); self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)
        def log_message(self, *a): pass
    srv = HTTPServer(("127.0.0.1", 0), H); threading.Thread(target=srv.serve_forever, daemon=True).start()
    cfg = {"kind": "openai", "base_url": f"http://127.0.0.1:{srv.server_port}/v1", "model": "m"}
    assert c.post("/api/engine/test", json=cfg).json()["ok"]
    _, st = _run(cfg, rows=c.get("/api/sample").json()["rows"][:2])
    r = st["results"][0]
    assert r["q_decision"]["label"] == "Incluir" and r["q_rct"]["label"] == "Sí" and r["q_relevancia"]["label"] == "Alta"
    srv.shutdown()
