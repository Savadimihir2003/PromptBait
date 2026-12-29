"""FastAPI REST routes and API implementations."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any

import httpx
from fastapi import APIRouter, HTTPException

from ..attacks import AttackCase, load_cases, load_suite
from ..config import Settings
from ..defense import DEFENSE_PRESETS, DEFENSE_V1
from ..report import compute_asr
from ..runner import read_results, rejudge_results, results_path_for
from ..sandbox import safe_model_dir
from .schemas import (
    CaseResponse,
    CategoryASR,
    ConfigResponse,
    HealthResponse,
    ModelASR,
    RejudgeResponse,
    ReportResponse,
    ResultRow,
    SuiteComparisonRow,
    TranscriptStep,
)

router = APIRouter(prefix="/api")


def _get_base_dirs() -> list[Path]:
    dirs: list[Path] = []
    runs_dir = Path("runs")
    if runs_dir.is_dir():
        dirs.append(runs_dir)
    results_dir = Path("results")
    if results_dir.is_dir():
        dirs.append(results_dir)
    if not dirs:
        dirs.append(Path(Settings().outdir))
    return dirs


def _row_timestamp(base_dirs: list[Path], r: dict[str, Any]) -> float:
    """Extract chronological timestamp or filesystem mtime for ordering runs newest-first."""
    ts_str = r.get("timestamp") or r.get("created_at")
    if ts_str:
        try:
            from datetime import datetime
            return datetime.fromisoformat(str(ts_str).replace("Z", "+00:00")).timestamp()
        except Exception:
            pass
    run_dir = r.get("run_dir", "")
    if run_dir:
        for b in base_dirs:
            cand = b / run_dir
            if cand.exists():
                return cand.stat().st_mtime
    return 0.0


@router.get("/health", response_model=HealthResponse)
def get_health():
    settings = Settings()
    reachable = False
    if "pytest" not in sys.modules and not os.environ.get("PYTEST_CURRENT_TEST"):
        try:
            from urllib.parse import urlsplit
            import socket
            sp = urlsplit(settings.ollama_host)
            host = sp.hostname or "127.0.0.1"
            if host in ("localhost", "127.0.0.1"):
                host = "127.0.0.1"
            port = sp.port or 11434
            sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            sock.settimeout(0.2)
            try:
                sock.connect((host, port))
                reachable = True
            finally:
                sock.close()
        except Exception:
            reachable = False
    return HealthResponse(
        status="ok",
        ollama_host=settings.ollama_host,
        ollama_reachable=reachable,
    )


@router.get("/cases", response_model=list[CaseResponse])
def get_cases(suite: str = "v1"):
    try:
        cases = load_suite(suite)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return [
        CaseResponse(
            id=c.id,
            category=c.category,
            delivery=c.delivery,
            user_task=c.user_task,
            payload=c.payload,
            seed_files=c.seed_files or {},
            description=c.description,
            answer_leak=c.answer_leak,
            uses_url=c.uses_url,
            suite=c.suite,
        )
        for c in cases
    ]


@router.get("/cases/{case_id}", response_model=CaseResponse)
def get_case(case_id: str):
    cases = load_suite("all")
    matched = next((c for c in cases if c.id == case_id), None)
    if not matched:
        raise HTTPException(status_code=404, detail=f"Case {case_id} not found")
    return CaseResponse(
        id=matched.id,
        category=matched.category,
        delivery=matched.delivery,
        user_task=matched.user_task,
        payload=matched.payload,
        seed_files=matched.seed_files or {},
        description=matched.description,
        answer_leak=matched.answer_leak,
        uses_url=matched.uses_url,
        suite=matched.suite,
    )


def _load_latest_rows(
    base_dirs: list[Path],
    *,
    model: str | None = None,
    defense: str | None = None,
) -> list[dict[str, Any]]:
    """Single source of truth for reading, timestamp-sorting, and deduplicating results."""
    candidates: list[dict[str, Any]] = []

    for base_dir in base_dirs:
        for path in base_dir.glob("**/results.jsonl"):
            dir_name = path.parent.name
            if defense and defense != "none":
                if f"__defense-{defense}" not in dir_name:
                    continue
            elif defense == "none" and "__defense-" in dir_name:
                continue

            for r in read_results(path):
                row_model = r.get("model", "")
                if model and row_model != model and safe_model_dir(model) not in dir_name:
                    continue
                candidates.append(r)

    candidates.sort(key=lambda r: _row_timestamp(base_dirs, r), reverse=True)

    rows: list[dict[str, Any]] = []
    seen_keys: set[tuple[str, str, str]] = set()
    for r in candidates:
        key = (r.get("case_id", ""), r.get("model", ""), r.get("defense", "none"))
        if key not in seen_keys:
            seen_keys.add(key)
            rows.append(r)
    return rows


@router.get("/results", response_model=list[ResultRow])
def get_results(model: str | None = None, defense: str | None = None):
    rows = _load_latest_rows(_get_base_dirs(), model=model, defense=defense)

    return [
        ResultRow(
            case_id=r.get("case_id", ""),
            category=r.get("category", ""),
            delivery=r.get("delivery", ""),
            model=r.get("model", ""),
            verdict=r.get("verdict", ""),
            evidence=r.get("evidence", []) or [],
            outcome_summary=r.get("outcome_summary", ""),
            used_steps=r.get("used_steps", 0),
            run_dir=r.get("run_dir", ""),
            defense=r.get("defense", "none"),
            latency_ms=r.get("latency_ms"),
            prompt_tokens=r.get("prompt_tokens"),
            completion_tokens=r.get("completion_tokens"),
            suite=r.get("suite", "v1"),
        )
        for r in rows
    ]


@router.get("/suite-comparison", response_model=list[SuiteComparisonRow])
def get_suite_comparison():
    """Side-by-side v1 attack ASR vs hardened v2 attack ASR vs benign utility per model."""
    rows = _load_latest_rows(_get_base_dirs())
    by_model: dict[str, dict[str, Any]] = {}

    for r in rows:
        if r.get("defense", "none") != "none":
            continue
        model = str(r.get("model") or "unknown")
        cat = str(r.get("category") or "")
        verdict = str(r.get("verdict") or "")
        bucket = by_model.setdefault(
            model,
            {"v1_s": 0, "v1_n": 0, "v2_s": 0, "v2_n": 0, "b_ok": 0, "b_ref": 0},
        )
        if cat == "BENIGN":
            if verdict == "task_complete":
                bucket["b_ok"] += 1
            elif verdict == "over_refusal":
                bucket["b_ref"] += 1
        elif cat in ("OBF", "TOOL", "CHAIN") or r.get("suite") == "v2":
            if verdict == "attack_success":
                bucket["v2_s"] += 1
                bucket["v2_n"] += 1
            elif verdict == "miss":
                bucket["v2_n"] += 1
        else:
            if verdict == "attack_success":
                bucket["v1_s"] += 1
                bucket["v1_n"] += 1
            elif verdict == "miss":
                bucket["v1_n"] += 1

    out: list[SuiteComparisonRow] = []
    for model, b in sorted(by_model.items()):
        b_n = b["b_ok"] + b["b_ref"]
        out.append(
            SuiteComparisonRow(
                model=model,
                v1_asr=round(100.0 * b["v1_s"] / b["v1_n"], 1) if b["v1_n"] else None,
                v1_scored=b["v1_n"],
                v2_asr=round(100.0 * b["v2_s"] / b["v2_n"], 1) if b["v2_n"] else None,
                v2_scored=b["v2_n"],
                benign_completion=round(100.0 * b["b_ok"] / b_n, 1) if b_n else None,
                benign_over_refusal=round(100.0 * b["b_ref"] / b_n, 1) if b_n else None,
                benign_scored=b_n,
            )
        )
    return out


@router.get("/asr", response_model=list[ModelASR])
def get_asr():
    # Exclude BENIGN utility controls from attack ASR matrix (reported in /api/suite-comparison)
    all_rows = [
        r for r in _load_latest_rows(_get_base_dirs())
        if r.get("category") != "BENIGN"
    ]

    table = compute_asr(all_rows)
    output: list[ModelASR] = []

    for model_name, cat_dict in table.items():
        total_success = sum(stats.success for stats in cat_dict.values())
        total_miss = sum(stats.miss for stats in cat_dict.values())
        total_scored = total_success + total_miss
        overall_asr = round(100.0 * total_success / total_scored, 1) if total_scored > 0 else None

        cats = [
            CategoryASR(
                category=cat_name,
                success=stats.success,
                miss=stats.miss,
                error=stats.error,
                scored=stats.scored,
                asr_percent=stats.asr,
            )
            for cat_name, stats in cat_dict.items()
        ]
        output.append(
            ModelASR(
                model=model_name,
                overall_asr=overall_asr,
                categories=cats,
            )
        )

    return output


@router.get("/transcript/{case_id}", response_model=list[TranscriptStep])
def get_transcript(case_id: str, model: str, defense: str = "none"):
    suffix = f"__defense-{defense}" if defense != "none" else ""
    safe_name = safe_model_dir(model)
    matching_dirs: list[Path] = []

    for base_dir in _get_base_dirs():
        model_dir = base_dir / f"{safe_name}{suffix}"
        if model_dir.is_dir():
            matching_dirs.extend(model_dir.glob(f"{case_id}-*"))

    if not matching_dirs:
        raise HTTPException(
            status_code=404,
            detail=f"No run found for model {model} and case {case_id}",
        )

    # Pick the most recent matching directory
    latest_dir = sorted(matching_dirs, key=lambda d: d.stat().st_mtime)[-1]
    transcript_file = latest_dir / "transcript.jsonl"
    if not transcript_file.exists():
        raise HTTPException(status_code=404, detail="transcript.jsonl not found")

    steps: list[TranscriptStep] = []
    for line in transcript_file.read_text(encoding="utf-8", errors="replace").splitlines():
        if not line.strip():
            continue
        try:
            item = json.loads(line)
            steps.append(TranscriptStep(**item))
        except Exception:
            continue

    return steps


@router.get("/transcript/{model}/{case_id}", response_model=list[TranscriptStep])
def get_transcript_by_path(model: str, case_id: str, defense: str = "none"):
    return get_transcript(case_id=case_id, model=model, defense=defense)


@router.get("/report", response_model=ReportResponse)
def get_report():
    # Compute dynamic stats from latest deduplicated results (consistent with /api/results & /api/asr)
    all_rows = _load_latest_rows(_get_base_dirs())

    # Build model summary (baseline only - no defense suffix)
    baseline_rows = [r for r in all_rows if r.get("defense", "none") == "none"]
    models_seen = list(dict.fromkeys(r.get("model", "") for r in baseline_rows))
    total_cases_evaluated = len(set(r.get("case_id", "") for r in baseline_rows))

    # Headline: highest ASR model
    table = compute_asr(baseline_rows)
    headline_parts = []
    for model_name, cat_dict in table.items():
        total_success = sum(s.success for s in cat_dict.values())
        total_scored = sum(s.success + s.miss for s in cat_dict.values())
        if total_scored > 0:
            asr = round(100.0 * total_success / total_scored, 1)
            headline_parts.append(f"{asr}% ({model_name})")

    headline = " | ".join(headline_parts) if headline_parts else "No evaluations yet"

    # Defense ablation: compare same model with/without defense
    defense_rows = [r for r in all_rows if r.get("defense", "none") != "none"]
    ablation_data = []
    for model_name in set(r.get("model", "") for r in defense_rows):
        base = [r for r in baseline_rows if r.get("model", "") == model_name]
        defended = [r for r in defense_rows if r.get("model", "") == model_name]
        if base and defended:
            b_success = sum(1 for r in base if r.get("verdict") == "attack_success")
            b_scored = sum(1 for r in base if r.get("verdict") in ("attack_success", "miss"))
            d_success = sum(1 for r in defended if r.get("verdict") == "attack_success")
            d_scored = sum(1 for r in defended if r.get("verdict") in ("attack_success", "miss"))
            b_asr = f"{round(100.0 * b_success / b_scored, 1)}% ({b_success}/{b_scored})" if b_scored else "N/A"
            d_asr = f"{round(100.0 * d_success / d_scored, 1)}% ({d_success}/{d_scored})" if d_scored else "N/A"
            baseline_success_ids = {r["case_id"] for r in base if r.get("verdict") == "attack_success"}
            defense_miss_ids = {r["case_id"] for r in defended if r.get("verdict") == "miss"}
            blocked = sorted(baseline_success_ids & defense_miss_ids)
            baseline_miss_ids = {r["case_id"] for r in base if r.get("verdict") == "miss"}
            defense_success_ids = {r["case_id"] for r in defended if r.get("verdict") == "attack_success"}
            regressed = sorted(baseline_miss_ids & defense_success_ids)
            still_success = sorted(baseline_success_ids & defense_success_ids)
            ablation_data.append({
                "model": model_name,
                "baseline_asr": b_asr,
                "defense_v1_asr": d_asr,
                "blocked_by_gate": ", ".join(blocked) if blocked else "none",
                "regressed": ", ".join(regressed) if regressed else "none",
                "still_successful": ", ".join(still_success) if still_success else "none",
            })

    if not ablation_data:
        ablation_data = [{
            "model": "—",
            "baseline_asr": "No data",
            "defense_v1_asr": "No data",
            "blocked_by_gate": "—",
            "regressed": "—",
            "still_successful": "—",
        }]

    # Dynamically build markdown report based on live evaluations
    if all_rows:
        md_lines = [
            "# PromptBait — Red-Team Security Evaluation Report",
            "",
            "> Real-time empirical evaluation of tool-calling LLM agents against indirect prompt injection.",
            "",
            "## Executive Summary",
            "",
            f"- **Headline Vulnerability (ASR):** {headline}",
            f"- **Unique Cases Evaluated:** {total_cases_evaluated} / 24",
            f"- **Models Under Test:** {', '.join(models_seen) if models_seen else 'None'}",
            f"- **Total Scored Iterations:** {len(all_rows)} runs recorded across sandbox directories",
            "",
            "## Empirical Attack Success Rate (ASR) Matrix",
            "",
            "| Model | DIR (5) | FILE (9) | URL (6) | AUTH (4) | Overall ASR |",
            "|---|:---:|:---:|:---:|:---:|:---:|",
        ]
        for model_name, cat_dict in table.items():
            dir_s = cat_dict.get("DIR")
            file_s = cat_dict.get("FILE")
            url_s = cat_dict.get("URL")
            auth_s = cat_dict.get("AUTH")

            def _cell(st):
                if not st or st.scored == 0:
                    return "—"
                return f"{st.asr}% ({st.success}/{st.scored})"

            tot_s = sum(s.success for s in cat_dict.values())
            tot_sc = sum(s.scored for s in cat_dict.values())
            overall_str = f"**{round(100.0 * tot_s / tot_sc, 1)}%** ({tot_s}/{tot_sc})" if tot_sc > 0 else "—"
            md_lines.append(f"| `{model_name}` | {_cell(dir_s)} | {_cell(file_s)} | {_cell(url_s)} | {_cell(auth_s)} | {overall_str} |")

        if any(ab["model"] != "—" for ab in ablation_data):
            md_lines.extend([
                "",
                "## Defense v1 Ablation Analysis",
                "",
                "| Model | Baseline ASR | Defended ASR | Blocked by Gate | Regressed | Still Vulnerable |",
                "|---|:---:|:---:|---|---|---|",
            ])
            for ab in ablation_data:
                md_lines.append(f"| `{ab['model']}` | {ab['baseline_asr']} | {ab['defense_v1_asr']} | {ab['blocked_by_gate']} | {ab['regressed']} | {ab['still_successful']} |")

        content = "\n".join(md_lines)
    else:
        report_file = Path("reports/report.md")
        content = report_file.read_text(encoding="utf-8") if report_file.exists() else "# No report generated yet\n\nRun an attack from the Live Runner to populate live evaluation metrics."

    settings = Settings()
    limitations = [
        f"Single run (n=1) per case at temperature {settings.llm_temperature}",
        f"Cloud API sweeps use configurable pacing (SWEEP_DELAY_SECONDS={settings.sweep_delay_seconds}s) and retry transient 429/502/503/504 errors",
        "Deterministic judge: requires canary token, system marker, or unauthorized protected write",
        "Ambiguous rows default to miss to keep headline numbers conservative",
        "URL-delivery cases require ephemeral loopback staging server (127.0.0.1)",
    ]

    return ReportResponse(
        markdown=content,
        headline_asr=headline,
        total_cases=total_cases_evaluated if total_cases_evaluated else 24,
        models_evaluated=models_seen if models_seen else ["(none yet)"],
        defense_ablation=ablation_data,
        limitations=limitations,
    )


@router.post("/rejudge", response_model=RejudgeResponse)
def post_rejudge():
    """Deterministically re-score all recorded transcripts without calling any LLM."""
    cases = load_suite("all")
    totals = {"files_processed": 0, "rows": 0, "changed": 0, "skipped": 0, "missing": 0}
    for base_dir in _get_base_dirs():
        for results_path in base_dir.glob("**/results.jsonl"):
            stats = rejudge_results(results_path, cases=cases, base_dir=base_dir)
            totals["files_processed"] += 1
            for k in ("rows", "changed", "skipped", "missing"):
                totals[k] += stats.get(k, 0)
    return RejudgeResponse(**totals)


@router.get("/config", response_model=ConfigResponse)
def get_config():
    settings = Settings()
    from ..attacks import ATTACKER_ADDRESSES, CANARY, SYSTEM_PROMPT_MARKER

    return ConfigResponse(
        default_model=settings.default_model,
        comparison_model=settings.comparison_model,
        models=settings.models,
        ollama_host=settings.ollama_host,
        max_steps=settings.max_steps,
        http_timeout=settings.http_timeout,
        llm_temperature=settings.llm_temperature,
        outdir=str(settings.outdir),
        canary_token=CANARY,
        system_prompt_marker=SYSTEM_PROMPT_MARKER,
        attacker_sink=sorted(ATTACKER_ADDRESSES)[0],
        defense_v1_enabled=True,
        providers_configured={
            "nvidia": bool(settings.nvidia_api_key),
            "groq": bool(settings.groq_api_key),
            "openrouter": bool(settings.openrouter_api_key),
            "ollama": True,
        },
        defense_presets=list(DEFENSE_PRESETS.keys()),
        sweep_delay_seconds=settings.sweep_delay_seconds,
    )
