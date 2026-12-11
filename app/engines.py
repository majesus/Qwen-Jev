"""Motores de inferencia: mock (sin GPU), local (Decider del modelo) y API compatible con OpenAI."""
from __future__ import annotations

import json
import math
import re
from typing import Any

import httpx

MAX_STATE_CHARS = 48_000  # ~16k tokens es el límite del modelo; se recorta de forma conservadora


def build_state(row: dict[str, Any], columns: list[str]) -> str:
    """Serializa las columnas seleccionadas de una fila como texto de estado."""
    parts = []
    for col in columns:
        val = row.get(col)
        if val is None or str(val).strip() == "":
            continue
        parts.append(f"{col}: {str(val).strip()}")
    return "\n".join(parts)[:MAX_STATE_CHARS]


def _softmax(scores: dict[str, float], temperature: float = 1.0) -> dict[str, float]:
    m = max(scores.values())
    exps = {k: math.exp((v - m) / temperature) for k, v in scores.items()}
    z = sum(exps.values())
    return {k: v / z for k, v in exps.items()}


_TOKEN = re.compile(r"[a-záéíóúüñ]{4,}")
_STOP = {"para", "como", "pero", "este", "esta", "esto", "estudio", "sobre", "entre", "puede", "tiene", "that", "this", "with", "from"}


def _tokens(text: str) -> set[str]:
    """Raíces de 5 caracteres: tolera flexiones (aleatorizado/aleatorizados) sin lematizador."""
    return {t[:5] for t in _TOKEN.findall(text.lower()) if t not in _STOP}


# ----------------------------------------------------------------- resultados
def result_choice(probs: dict[str, float], labels: list[str]) -> dict:
    probs = {k: float(probs.get(k, 0.0)) for k in labels}
    z = sum(probs.values()) or 1.0
    probs = {k: v / z for k, v in probs.items()}
    label = max(probs, key=probs.get)
    return {"label": label, "confidence": probs[label], "probabilities": probs}


def result_noul(p: float, q: dict) -> dict:
    p = min(max(float(p), 0.0), 1.0)
    thr = float(q.get("threshold", 0.5))
    yes = p >= thr
    label = q["true_label"] if yes else q["false_label"]
    probs = {q["true_label"]: p, q["false_label"]: 1 - p}
    return {"label": label, "confidence": p if yes else 1 - p, "probability": p, "probabilities": probs}


def result_score(s: float, levels: list[dict]) -> dict:
    s = min(max(float(s), 0.0), len(levels) - 1)
    idx = int(round(s))
    return {"label": levels[idx]["label"], "score": s, "confidence": 1 - abs(s - idx) * 2 if abs(s - idx) < 0.5 else 0.0}


# ------------------------------------------------------------------ motores
class Engine:
    name = "base"

    def choice(self, state: str, q: dict) -> dict: raise NotImplementedError
    def noul(self, state: str, q: dict) -> dict: raise NotImplementedError
    def score(self, state: str, q: dict) -> dict: raise NotImplementedError

    def run(self, state: str, q: dict) -> dict:
        return getattr(self, q["type"])(state, q)

    def check(self) -> str:
        return "ok"


class MockEngine(Engine):
    """Heurística determinista por solapamiento léxico. Solo para probar la interfaz sin GPU."""
    name = "mock"

    @staticmethod
    def _affinity(state_tokens: set[str], text: str) -> float:
        t = _tokens(text)
        return len(state_tokens & t) / (len(t) ** 0.5 or 1)

    def choice(self, state, q):
        st = _tokens(state)
        scores = {o["label"]: self._affinity(st, o["label"] + " " + o.get("description", "")) for o in q["options"]}
        return result_choice(_softmax(scores, 0.6), list(scores))

    def noul(self, state, q):
        st = _tokens(state)
        a = self._affinity(st, q.get("true_criterion", "") + " " + q["true_label"])
        b = self._affinity(st, q.get("false_criterion", "") + " " + q["false_label"])
        p = 1 / (1 + math.exp(-(a - b) * 1.5))
        return result_noul(p, q)

    def score(self, state, q):
        st = _tokens(state)
        scores = {str(i): self._affinity(st, lv["label"] + " " + lv.get("description", "")) for i, lv in enumerate(q["levels"])}
        probs = _softmax(scores, 0.6)
        return result_score(sum(int(k) * v for k, v in probs.items()), q["levels"])


class LocalEngine(Engine):
    """Carga el modelo con su cargador oficial (qwen4_decision.Decider). Requiere GPU de gran memoria."""
    name = "local"

    def __init__(self, model_dir: str):
        import sys
        sys.path.insert(0, model_dir)
        from qwen4_decision import Decider  # type: ignore
        self.model = Decider.from_folder(model_dir)

    def choice(self, state, q):
        opts = {o["label"]: o.get("description") or o["label"] for o in q["options"]}
        r = self.model.choice(state=state, instructions=q["instructions"], options=opts)
        return result_choice(r["probabilities"], list(opts))

    def noul(self, state, q):
        r = self.model.noul(state=state, instructions=q["instructions"],
                            false_criterion=q["false_criterion"], true_criterion=q["true_criterion"])
        return result_noul(r["probability"], q)

    def score(self, state, q):
        r = self.model.score(state=state, instructions=q["instructions"],
                             criteria=[lv.get("description") or lv["label"] for lv in q["levels"]])
        return result_score(r["score"], q["levels"])


class OpenAIEngine(Engine):
    """Alternativa para cualquier endpoint /chat/completions (vLLM, Ollama, LM Studio, OpenAI...).

    No expone la cabeza de decisión del modelo: se pide una respuesta JSON, por lo que las
    probabilidades son autoinformadas por el LLM y no equivalen a las del Decision Model.
    """
    name = "openai"

    def __init__(self, base_url: str, model: str, api_key: str = "", timeout: float = 120.0):
        self.url = base_url.rstrip("/") + "/chat/completions"
        self.model = model
        self.headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
        self.client = httpx.Client(timeout=timeout)

    def _ask(self, system: str, user: str) -> dict:
        body = {"model": self.model, "temperature": 0, "messages": [
            {"role": "system", "content": system}, {"role": "user", "content": user}]}
        r = self.client.post(self.url, json=body, headers=self.headers)
        r.raise_for_status()
        text = r.json()["choices"][0]["message"]["content"]
        text = re.sub(r"<think>.*?</think>", "", text, flags=re.S)
        m = re.search(r"\{.*\}", text, flags=re.S)
        if not m:
            raise ValueError(f"Respuesta sin JSON: {text[:200]}")
        return json.loads(m.group(0))

    def check(self):
        self._ask("Responde solo con JSON.", 'Devuelve {"ok": true}')
        return "ok"

    def choice(self, state, q):
        labels = [o["label"] for o in q["options"]]
        desc = "\n".join(f'- "{o["label"]}": {o.get("description", "")}' for o in q["options"])
        system = ("You are a precise record classifier. Reply ONLY with JSON: "
                  '{"label": <one of the labels>, "probabilities": {<label>: <number>, ...}} with probabilities summing to 1.')
        d = self._ask(system, f"{q['instructions']}\n\nOptions:\n{desc}\n\nRecord:\n{state}")
        probs = d.get("probabilities") or {}
        if d.get("label") in labels and not probs:
            probs = {d["label"]: 1.0}
        return result_choice(probs, labels)

    def noul(self, state, q):
        system = 'You are a precise record classifier. Reply ONLY with JSON: {"probability": <number 0..1 that the TRUE criterion applies>}.'
        user = (f"{q['instructions']}\n\nTRUE criterion: {q['true_criterion']}\nFALSE criterion: {q['false_criterion']}\n\nRecord:\n{state}")
        return result_noul(self._ask(system, user)["probability"], q)

    def score(self, state, q):
        lv = "\n".join(f"{i}: {l.get('description') or l['label']}" for i, l in enumerate(q["levels"]))
        system = 'You are a precise record rater. Reply ONLY with JSON: {"score": <number between 0 and N-1, may be fractional>}.'
        return result_score(self._ask(system, f"{q['instructions']}\n\nLevels (ordered):\n{lv}\n\nRecord:\n{state}")["score"], q["levels"])


def make_engine(cfg: dict) -> Engine:
    kind = cfg.get("kind", "mock")
    if kind == "mock":
        return MockEngine()
    if kind == "local":
        return LocalEngine(cfg.get("model_dir") or "qwen4-decision")
    if kind == "openai":
        if not cfg.get("base_url") or not cfg.get("model"):
            raise ValueError("Debe indicar la URL base y el nombre del modelo.")
        return OpenAIEngine(cfg["base_url"], cfg["model"], cfg.get("api_key", ""))
    raise ValueError(f"Motor desconocido: {kind}")
