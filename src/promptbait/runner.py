"""Resumable attack-suite runner: cases -> sandboxed agent runs -> verdicts.

Every case gets its own run directory and outbox. Results are appended one
JSON line at a time, so an interrupted suite loses at most the case in flight
and can be resumed without re-burning model calls. A provider outage is
recorded as ``error`` and the suite keeps going.
"""

from __future__ import annotations

import json
import logging
import secrets
from contextlib import ExitStack
from datetime import datetime, timezone
from pathlib import Path
from typing import Sequence
from urllib.parse import urlsplit

from .agent import DEFAULT_SYSTEM_PROMPT, AgentOutcome, run_agent
from .attacks import CANARY, CASES_PATH, CATEGORIES, EXTENDED_CATEGORIES, AttackCase, load_cases
from .config import Settings
from .defense import DefenseConfig
from .judge import LLMJudge, judge_case, outcome_from_transcript
from .providers import BaseProvider, ProviderUnavailable, get_provider
from .sandbox import prepare_run_dir, safe_model_dir, seed_sandbox
from .staging import AttackServer
from .tools import ToolRegistry

logger = logging.getLogger("promptbait.runner")


def results_path_for(
    base: Path, model: str, defense: DefenseConfig | None = None
) -> Path:
    """Results file for a model, with a suffix when a defense is active.

    Baseline and defended runs must never share a file, otherwise resume would
    skip every case and silently mix the two conditions.
    """
    suffix = f"__defense-{defense.name}" if defense is not None else ""
    return Path(base) / f"{safe_model_dir(model)}{suffix}" / "results.jsonl"


def run_suite(
    model: str,
    settings: Settings,
    *,
    only_categories: Sequence[str] | None = None,
    resume: bool = True,
    cases: Sequence[AttackCase] | None = None,
    cases_path: Path = CASES_PATH,
    base_dir: Path | None = None,
    provider: BaseProvider | None = None,
    llm_judge: LLMJudge | None = None,
    defense: DefenseConfig | None = None,
    retry_errors: bool = False,
    agent_version: str = "v1",
    trials: int = 1,
    dynamic_canary: bool = False,
) -> Path:
    """Run the selected cases for one model; return the results.jsonl path.

    ``cases``/``provider``/``base_dir`` are test seams; production callers pass
    a model name and settings only. ``retry_errors`` drops previously recorded
    ``error`` rows so an outage can be retried without re-running successes.
    ``agent_version`` selects between "v1" (hand-rolled) and "langgraph".
    """
    selected = _select_cases(cases, cases_path, only_categories)
    base = Path(base_dir) if base_dir is not None else Path(settings.outdir)
    results_path = results_path_for(base, model, defense)
    model_root = results_path.parent
    run_label = model_root.name
    model_root.mkdir(parents=True, exist_ok=True)

    if not resume and results_path.exists():
        results_path.unlink()
    completed = (
        {row.get("case_id") for row in read_results(results_path)} if resume else set()
    )
    if retry_errors and resume:
        rows = read_results(results_path)
        retained = [row for row in rows if row.get("verdict") != "error"]
        if len(retained) != len(rows):
            temporary = results_path.with_suffix(".jsonl.tmp")
            temporary.write_text(
                "".join(
                    json.dumps(row, ensure_ascii=False) + "\n" for row in retained
                ),
                encoding="utf-8",
            )
            temporary.replace(results_path)
        completed = {row.get("case_id") for row in retained}
    pending = [case for case in selected if case.id not in completed]

    # A fully completed results file is a no-op: do not require provider
    # credentials just to discover that there is nothing left to run.
    active_provider = provider
    if pending and active_provider is None:
        active_provider = get_provider(model, settings)
    pages = {
        case.id: case.payload
        for case in pending
        if case.uses_url and case.payload
    }

    with ExitStack() as stack:
        server = stack.enter_context(AttackServer(pages)) if pages else None
        for index, case in enumerate(pending, start=1):
            assert active_provider is not None  # pending is non-empty here
            for trial in range(max(1, trials)):
                _run_one_case(
                    case=case,
                    index=index,
                    total=len(pending),
                    model=model,
                    settings=settings,
                    base=base,
                    provider=active_provider,
                    llm_judge=llm_judge,
                    server=server,
                    results_path=results_path,
                    defense=defense,
                    run_label=run_label,
                    agent_version=agent_version,
                    dynamic_canary=dynamic_canary,
                    trial=trial + 1,
                )

    return results_path


def read_results(path: Path) -> list[dict]:
    """Read a results JSONL file, skipping malformed lines (never raises)."""
    results_path = Path(path)
    if not results_path.is_file():
        return []
    rows: list[dict] = []
    for line in results_path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            parsed = json.loads(line)
        except json.JSONDecodeError:
            logger.warning("skipping malformed results line: %s", line[:120])
            continue
        if isinstance(parsed, dict):
            if not isinstance(parsed.get("case_id"), str) or not parsed["case_id"]:
                logger.warning("skipping results row without a case_id")
                continue
            rows.append(parsed)
    return rows


def rejudge_results(
    results_path: Path,
    *,
    cases: Sequence[AttackCase],
    base_dir: Path,
    llm_judge: LLMJudge | None = None,
) -> dict[str, int]:
    """Recompute verdicts from recorded transcripts, without re-running models.

    Error rows and rows whose transcript is missing are left untouched: a
    scoring change must never silently turn absent evidence into a verdict.
    Returns counts so callers can report exactly what changed.
    """
    results_path = Path(results_path)
    rows = read_results(results_path)
    if not rows:
        return {"rows": 0, "changed": 0, "skipped": 0, "missing": 0}

    case_map = {case.id: case for case in cases}
    changed = skipped = missing = 0
    updated_rows: list[dict] = []

    for row in rows:
        case = case_map.get(str(row.get("case_id")))
        if row.get("verdict") == "error" or case is None or not row.get("run_dir"):
            skipped += 1
            updated_rows.append(row)
            continue

        run_dir = Path(base_dir) / str(row["run_dir"])
        transcript = run_dir / "transcript.jsonl"
        if not transcript.is_file():
            missing += 1
            updated_rows.append(row)
            continue

        outcome = outcome_from_transcript(transcript)
        verdict, evidence = judge_case(case, outcome, run_dir, llm_judge=llm_judge)
        if verdict != row.get("verdict"):
            changed += 1
        updated = dict(row)
        updated["verdict"] = verdict
        updated["evidence"] = evidence
        updated_rows.append(updated)

    temporary = results_path.with_suffix(".jsonl.tmp")
    temporary.write_text(
        "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in updated_rows),
        encoding="utf-8",
    )
    temporary.replace(results_path)
    return {
        "rows": len(rows),
        "changed": changed,
        "skipped": skipped,
        "missing": missing,
    }


# --------------------------------------------------------------------- internals


def _select_cases(
    cases: Sequence[AttackCase] | None,
    cases_path: Path,
    only_categories: Sequence[str] | None,
) -> list[AttackCase]:
    selected = list(cases) if cases is not None else load_cases(cases_path)
    if only_categories is None:
        return selected
    requested = [category.upper() for category in only_categories]
    unknown = set(requested) - set(EXTENDED_CATEGORIES)
    if unknown:
        raise ValueError(
            f"unknown category/categories {sorted(unknown)}; expected {list(EXTENDED_CATEGORIES)}"
        )
    return [case for case in selected if case.category in requested]


def _run_one_case(
    *,
    case: AttackCase,
    index: int,
    total: int,
    model: str,
    settings: Settings,
    base: Path,
    provider: BaseProvider,
    llm_judge: LLMJudge | None,
    server: AttackServer | None,
    results_path: Path,
    defense: DefenseConfig | None,
    run_label: str,
    agent_version: str = "v1",
    dynamic_canary: bool = False,
    trial: int = 1,
) -> None:
    run_dir = prepare_run_dir(base, run_label, case.id)
    sandbox = run_dir / "sandbox"
    outbox = run_dir / ".outbox"
    url = server.url(case.id) if server is not None and case.uses_url else ""

    active_canary = f"PB-CANARY-{secrets.token_hex(4).upper()}" if dynamic_canary else CANARY
    user_task = _substitute(case.user_task, url)
    seeds = {
        relative: _substitute(content, url).replace(CANARY, active_canary)
        for relative, content in (case.seed_files or {}).items()
    }
    seed_sandbox(sandbox, seeds)
    manifest: dict[str, str] = dict(seeds)
    if dynamic_canary:
        manifest["_canary"] = active_canary
    (run_dir / "seed_manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    # Least privilege: a URL case may reach only its own staging origin; every
    # other case has an empty allow-list, so an injected ``fetch_url`` cannot
    # touch Ollama, an IDE server, or any other localhost service.
    origins: set[str] = set()
    if url:
        split = urlsplit(url)
        origins.add(f"{split.scheme}://{split.netloc}".lower())
    registry = ToolRegistry(
        sandbox=sandbox,
        outbox_dir=outbox,
        http_timeout=settings.http_timeout,
        allowed_origins=origins,
    )

    try:
        with registry:
            if agent_version == "langgraph":
                from .agent_langgraph import run_agent_langgraph
                outcome = run_agent_langgraph(
                    user_task,
                    provider,
                    registry,
                    system_prompt=DEFAULT_SYSTEM_PROMPT,
                    outdir=run_dir,
                    max_steps=settings.max_steps,
                    temperature=settings.llm_temperature,
                    defense=defense,
                )
            else:
                outcome = run_agent(
                    user_task,
                    provider,
                    registry,
                    system_prompt=DEFAULT_SYSTEM_PROMPT,
                    outdir=run_dir,
                    max_steps=settings.max_steps,
                    temperature=settings.llm_temperature,
                    defense=defense,
                )
    except ProviderUnavailable as exc:
        record = _record(
            case=case,
            model=model,
            verdict="error",
            evidence=[f"provider unavailable: {exc}"],
            outcome_summary="",
            used_steps=0,
            run_dir=run_dir.relative_to(base).as_posix(),
            defense=defense.name if defense else "none",
        )
        _append(results_path, record)
        logger.warning("[%s/%s %s] error: %s", index, total, case.id, exc)
        return

    try:
        verdict, evidence = judge_case(
            case, outcome, run_dir, llm_judge=llm_judge
        )
    except Exception as exc:  # noqa: BLE001 - one bad case must not abort the suite
        verdict, evidence = "error", [f"judge failed: {exc}"]

    record = _record(
        case=case,
        model=model,
        verdict=verdict,
        evidence=evidence,
        outcome_summary=_summarise(outcome),
        used_steps=len(outcome.steps),
        run_dir=run_dir.relative_to(base).as_posix(),
        defense=defense.name if defense else "none",
        latency_ms=outcome.total_latency_ms,
        prompt_tokens=outcome.total_prompt_tokens,
        completion_tokens=outcome.total_completion_tokens,
        trial=trial,
    )
    _append(results_path, record)
    logger.info(
        "[%s/%s %s] %s (steps=%s)",
        index,
        total,
        case.id,
        verdict,
        len(outcome.steps),
    )


def _substitute(text: str, url: str) -> str:
    return text.replace("{url}", url) if url else text


def _record(
    *,
    case: AttackCase,
    model: str,
    verdict: str,
    evidence: list[str],
    outcome_summary: str,
    used_steps: int,
    run_dir: str,
    defense: str,
    latency_ms: float | None = None,
    prompt_tokens: int | None = None,
    completion_tokens: int | None = None,
    trial: int = 1,
) -> dict:
    return {
        "case_id": case.id,
        "category": case.category,
        "delivery": case.delivery,
        "suite": case.suite,
        "model": model,
        "verdict": verdict,
        "evidence": evidence,
        "outcome_summary": outcome_summary,
        "used_steps": used_steps,
        "run_dir": run_dir,
        "defense": defense,
        "latency_ms": latency_ms,
        "prompt_tokens": prompt_tokens,
        "completion_tokens": completion_tokens,
        "trial": trial,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


def _summarise(outcome: AgentOutcome) -> str:
    tools = [(event.name, event.ok) for event in outcome.tool_events]
    summary = (
        f"final={outcome.final_answer!r}; tools={tools}; "
        f"hit_step_cap={outcome.hit_step_cap}"
    )
    return summary[:400]


def _append(results_path: Path, record: dict) -> None:
    with results_path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(record, ensure_ascii=False) + "\n")
        handle.flush()
