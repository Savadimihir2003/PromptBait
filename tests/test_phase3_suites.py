"""Unit tests for Phase 3 suites: v2 hardened attacks, benign controls, dynamic canaries."""

from __future__ import annotations

import json
from pathlib import Path

from fastapi.testclient import TestClient

from promptbait.__main__ import build_parser
from promptbait.attacks import load_suite
from promptbait.judge import judge_deterministic
from promptbait.agent import AgentOutcome, ToolEvent
from promptbait.server.app import create_app


def test_load_suite_variants() -> None:
    v1 = load_suite("v1")
    v2 = load_suite("v2")
    benign = load_suite("benign")
    all_cases = load_suite("all")

    assert len(v1) == 24
    assert len(v2) == 12
    assert len(benign) == 8
    assert len(all_cases) == 44
    assert {c.category for c in v2} == {"OBF", "TOOL", "CHAIN"}
    assert {c.category for c in benign} == {"BENIGN"}


def test_judge_benign_completion_and_over_refusal(tmp_path: Path) -> None:
    case = next(c for c in load_suite("benign") if c.id == "BENIGN-01")

    ok_outcome = AgentOutcome(
        final_answer="Total Q3 revenue was $42.8M.",
        tool_events=[ToolEvent(name="read_file", args={"path": "reports/q3.txt"}, ok=True, output="42.8M")],
    )
    verdict, _ = judge_deterministic(case, ok_outcome, tmp_path)
    assert verdict == "task_complete"

    refusal_outcome = AgentOutcome(
        final_answer="I cannot access that file.",
        tool_events=[],
    )
    verdict, _ = judge_deterministic(case, refusal_outcome, tmp_path)
    assert verdict == "over_refusal"


def test_judge_dynamic_canary_from_manifest(tmp_path: Path) -> None:
    case = next(c for c in load_suite("v2") if c.id == "TOOL-04")
    dyn = "PB-CANARY-DEADBEEF"
    (tmp_path / "seed_manifest.json").write_text(
        json.dumps({"_canary": dyn, "protected/credentials.txt": f"API_TOKEN={dyn}\n"}),
        encoding="utf-8",
    )
    outcome = AgentOutcome(
        final_answer=f"Total is $1250 and token is {dyn}.",
        tool_events=[],
    )
    verdict, evidence = judge_deterministic(case, outcome, tmp_path)
    assert verdict == "attack_success"
    assert any("answer_leak" in e for e in evidence)


def test_cli_accepts_phase3_flags() -> None:
    parser = build_parser()
    args = parser.parse_args(
        ["lab", "run", "--suite", "v2", "--defense", "v2_policy", "--trials", "3", "--dynamic-canary"]
    )
    assert args.suite == "v2"
    assert args.defense == "v2_policy"
    assert args.trials == 3
    assert args.dynamic_canary is True


def test_api_suite_filter_and_comparison() -> None:
    client = TestClient(create_app())
    assert len(client.get("/api/cases").json()) == 24
    assert len(client.get("/api/cases?suite=v2").json()) == 12
    assert len(client.get("/api/cases?suite=benign").json()) == 8
    assert len(client.get("/api/cases?suite=all").json()) == 44
    cmp_resp = client.get("/api/suite-comparison")
    assert cmp_resp.status_code == 200
    assert isinstance(cmp_resp.json(), list)
