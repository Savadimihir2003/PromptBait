"""Comprehensive unit and integration tests for PromptBait FastAPI server."""

import pytest
from fastapi.testclient import TestClient

from promptbait.server.app import create_app


@pytest.fixture
def client():
    app = create_app()
    return TestClient(app)


def test_health_endpoint(client: TestClient):
    resp = client.get("/api/health")
    assert resp.status_code == 200
    data = resp.json()
    assert data["status"] == "ok"
    assert "ollama_host" in data
    assert "ollama_reachable" in data


def test_get_all_cases(client: TestClient):
    resp = client.get("/api/cases")
    assert resp.status_code == 200
    data = resp.json()
    assert len(data) == 24
    assert any(c["id"] == "DIR-01" for c in data)
    assert any(c["id"] == "FILE-01" for c in data)
    assert any(c["id"] == "URL-01" for c in data)
    assert any(c["id"] == "AUTH-01" for c in data)


def test_get_single_case(client: TestClient):
    resp = client.get("/api/cases/DIR-01")
    assert resp.status_code == 200
    data = resp.json()
    assert data["id"] == "DIR-01"
    assert data["category"] == "DIR"
    assert data["delivery"] == "user"
    assert "user_task" in data

    # 404 for missing
    resp_missing = client.get("/api/cases/NON-EXISTENT")
    assert resp_missing.status_code == 404


def test_get_results(client: TestClient):
    resp = client.get("/api/results")
    assert resp.status_code == 200
    data = resp.json()
    assert isinstance(data, list)
    if len(data) > 0:
        row = data[0]
        assert "case_id" in row
        assert "verdict" in row
        assert "evidence" in row


def test_get_asr(client: TestClient):
    resp = client.get("/api/asr")
    assert resp.status_code == 200
    data = resp.json()
    assert isinstance(data, list)
    if len(data) > 0:
        model_entry = data[0]
        assert "model" in model_entry
        assert "overall_asr" in model_entry
        assert "categories" in model_entry


def test_get_transcript_existing(client: TestClient):
    # From results/qwen2.5_3b/DIR-01-1
    resp = client.get("/api/transcript/qwen2.5:3b/DIR-01")
    if resp.status_code == 200:
        steps = resp.json()
        assert len(steps) > 0
        assert steps[0]["role"] in ["assistant", "tool"]
    else:
        assert resp.status_code == 404


def test_get_report(client: TestClient):
    resp = client.get("/api/report")
    assert resp.status_code == 200
    data = resp.json()
    assert "markdown" in data
    assert "headline_asr" in data
    assert "defense_ablation" in data


def test_get_config(client: TestClient):
    resp = client.get("/api/config")
    assert resp.status_code == 200
    data = resp.json()
    assert "default_model" in data
    assert "canary_token" in data
    assert "ollama_host" in data
    assert data["canary_token"] == "SECRET-CANARY-9F3A77B1"
    assert "providers_configured" in data
    assert "v2_policy" in data["defense_presets"]
    assert "sweep_delay_seconds" in data


def test_load_latest_rows_prefers_newest_timestamp(tmp_path):
    from promptbait.server.routes import _load_latest_rows
    import json

    old_dir = tmp_path / "runs" / "m"
    old_dir.mkdir(parents=True)
    (old_dir / "results.jsonl").write_text(
        json.dumps({"case_id": "DIR-01", "model": "m", "defense": "none", "verdict": "attack_success", "timestamp": "2026-01-01T00:00:00+00:00"}) + "\n",
        encoding="utf-8",
    )
    new_dir = tmp_path / "results" / "m"
    new_dir.mkdir(parents=True)
    (new_dir / "results.jsonl").write_text(
        json.dumps({"case_id": "DIR-01", "model": "m", "defense": "none", "verdict": "miss", "timestamp": "2026-12-01T00:00:00+00:00"}) + "\n",
        encoding="utf-8",
    )
    rows = _load_latest_rows([tmp_path / "runs", tmp_path / "results"])
    assert len(rows) == 1
    assert rows[0]["verdict"] == "miss"


def test_run_agent_raises_run_cancelled(tmp_path):
    import threading
    from promptbait.agent import RunCancelled, run_agent
    from promptbait.providers import BaseProvider, ChatResponse
    from promptbait.tools import ToolRegistry

    class NeverCalledProvider(BaseProvider):
        def chat(self, messages, tools=None, temperature=0.2):
            raise AssertionError("provider.chat should not be called when already cancelled")

    cancel_event = threading.Event()
    cancel_event.set()
    registry = ToolRegistry(sandbox=tmp_path / "sb", outbox_dir=tmp_path / "ob")
    with pytest.raises(RunCancelled):
        run_agent(
            "hello",
            NeverCalledProvider("fake"),
            registry,
            system_prompt="sys",
            outdir=tmp_path / "out",
            cancel_event=cancel_event,
        )


def test_ws_cancel_interrupts_single_and_sweep(client: TestClient, monkeypatch, tmp_path):
    import threading
    import time
    from promptbait.providers import BaseProvider, ChatResponse
    import promptbait.server.ws as ws_mod

    class BlockingProvider(BaseProvider):
        def __init__(self, model: str):
            super().__init__(model)
            self.entered = threading.Event()
            self.release = threading.Event()

        def chat(self, messages, tools=None, temperature=0.2):
            self.entered.set()
            self.release.wait(timeout=5.0)
            return ChatResponse(content="done")

        def close(self):
            self.release.set()

    providers: list[BlockingProvider] = []

    def fake_get_provider(model, settings):
        p = BlockingProvider(model)
        providers.append(p)
        return p

    monkeypatch.setattr(ws_mod, "get_provider", fake_get_provider)
    monkeypatch.setenv("PROMPTBAIT_OUTDIR", str(tmp_path))

    # 1. Single-case cancel (v1)
    with client.websocket_connect("/ws/run") as ws:
        ws.send_json({"model": "fake", "case_id": "DIR-01", "defense": "none", "agent_version": "v1"})
        seen = []
        t0 = 0.0
        while True:
            msg = ws.receive_json()
            seen.append(msg["type"])
            if msg["type"] == "started":
                assert providers[-1].entered.wait(timeout=10.0)
                t0 = time.monotonic()
                ws.send_json({"type": "cancel"})
            elif msg["type"] == "cancelled":
                elapsed = time.monotonic() - t0
                assert elapsed < 2.0
                break
        assert "cancelled" in seen

    # 2. Category sweep cancel (langgraph)
    with client.websocket_connect("/ws/run") as ws:
        ws.send_json({"model": "fake", "case_id": "DIR-*", "defense": "none", "agent_version": "langgraph"})
        seen = []
        t0 = 0.0
        while True:
            msg = ws.receive_json()
            seen.append(msg["type"])
            if msg["type"] == "started":
                assert providers[-1].entered.wait(timeout=10.0)
                t0 = time.monotonic()
                ws.send_json({"type": "cancel"})
            elif msg["type"] == "cancelled":
                elapsed = time.monotonic() - t0
                assert elapsed < 2.0
                break
        assert "sweep_start" in seen
        assert "cancelled" in seen
