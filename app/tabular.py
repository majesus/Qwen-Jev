"""Lectura y escritura de CSV/XLSX."""
from __future__ import annotations

import csv
import io
from typing import Any

from openpyxl import Workbook, load_workbook

MAX_ROWS = 20_000


def parse_file(name: str, data: bytes) -> tuple[list[str], list[dict[str, Any]]]:
    lower = name.lower()
    if lower.endswith((".xlsx", ".xlsm")):
        ws = load_workbook(io.BytesIO(data), read_only=True, data_only=True).active
        it = ws.iter_rows(values_only=True)
        header = next(it, None)
        if not header:
            raise ValueError("El archivo está vacío.")
        cols = _unique([str(h).strip() if h is not None else f"columna_{i+1}" for i, h in enumerate(header)])
        rows = [dict(zip(cols, ["" if v is None else v for v in r])) for r in it if any(v is not None for v in r)]
    elif lower.endswith((".csv", ".tsv", ".txt")):
        text = data.decode("utf-8-sig", errors="replace")
        try:
            dialect = csv.Sniffer().sniff(text[:4096], delimiters=",;\t|")
        except csv.Error:
            dialect = csv.excel
        reader = csv.reader(io.StringIO(text), dialect)
        header = next(reader, None)
        if not header:
            raise ValueError("El archivo está vacío.")
        cols = _unique([h.strip() or f"columna_{i+1}" for i, h in enumerate(header)])
        rows = [dict(zip(cols, r)) for r in reader if any(c.strip() for c in r)]
    else:
        raise ValueError("Formato no admitido. Utilice CSV, TSV o XLSX.")
    if len(rows) > MAX_ROWS:
        raise ValueError(f"El archivo supera el máximo de {MAX_ROWS} filas.")
    return cols, rows


def _unique(cols: list[str]) -> list[str]:
    seen: dict[str, int] = {}
    out = []
    for c in cols:
        seen[c] = seen.get(c, 0) + 1
        out.append(c if seen[c] == 1 else f"{c}_{seen[c]}")
    return out


def flatten(columns, rows, results, questions) -> tuple[list[str], list[list[Any]]]:
    head = list(columns)
    for q in questions:
        head += [f"{q['name']} · etiqueta", f"{q['name']} · confianza"]
        if q["type"] == "score":
            head.append(f"{q['name']} · puntuación")
        head.append(f"{q['name']} · probabilidades")
    out = []
    for row, res in zip(rows, results):
        line = [row.get(c, "") for c in columns]
        for q in questions:
            r = (res or {}).get(q["id"]) or {}
            if "error" in r:
                line += [f"ERROR: {r['error']}", "", ] + (["" ] if q["type"] == "score" else []) + [""]
                continue
            conf = r.get("confidence")
            line += [r.get("label", ""), round(conf, 4) if conf is not None else ""]
            if q["type"] == "score":
                line.append(round(r["score"], 3) if "score" in r else "")
            line.append("; ".join(f"{k}={v:.3f}" for k, v in (r.get("probabilities") or {}).items()))
        out.append(line)
    return head, out


def to_csv(head, rows) -> bytes:
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(head)
    w.writerows(rows)
    return ("﻿" + buf.getvalue()).encode("utf-8")  # BOM: Excel abre bien los acentos


def to_xlsx(head, rows) -> bytes:
    wb = Workbook()
    ws = wb.active
    ws.title = "Clasificación"
    ws.append(head)
    for r in rows:
        ws.append(r)
    ws.freeze_panes = "A2"
    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()
