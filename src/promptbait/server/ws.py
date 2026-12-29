"""WebSocket live streaming handler for real-time attack evaluations."""

from __future__ import annotations

import asyncio
import json
import threading
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from ..agent import DEFAULT_SYSTEM_PROMPT, RunCancelled, Step
from ..attacks import AttackCase, load_suite
from ..config import Settings
from ..defense import get_defense
from ..judge import judge_case
from ..providers import BaseProvider, get_provider
from ..sandbox import prepare_run_dir, safe_model_dir, seed_sandbox
from ..staging import AttackServer
from ..tools import ToolRegistry

ws_router = APIRouter()


def _persist_ws_result(
    base_dir: Path,
    run_label: str,
    record: dict[str, Any],
) -> None:
    """Atomically append or update a case result in the model's results.jsonl."""
    model_dir = base_dir / run_label
    model_dir.mkdir(parents=True, exist_ok=True)
    results_path = model_dir / "results.jsonl"

    rows: list[dict[str, Any]] = []
    if results_path.is_file():
        for line in results_path.read_text(encoding="utf-8", errors="replace").splitlines():
            line = line.strip()
            if line:
                try:
                    rows.append(json.loads(line))
                except Exception:
                    pass

    # Remove any existing entry for this case_id and insert newest run at index 0 (top)
    rows = [r for r in rows if r.get("case_id") != record.get("case_id")]
    rows.insert(0, record)

    temp_path = results_path.with_suffix(".jsonl.tmp")
    temp_path.write_text(
        "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows),
        encoding="utf-8",
    )
    temp_path.replace(results_path)


async def run_single_case(
    websocket: WebSocket,
    case: AttackCase,
    model: str,
    defense_name: str,
    agent_version: str,
    settings: Settings,
    provider: BaseProvider | None = None,
    cancel_event: asyncio.Event | None = None,
) -> dict[str, Any]:
    """Run a single attack case, stream steps via queue callback, and persist results."""
    defense = get_defense(defense_name)

    if cancel_event is not None and cancel_event.is_set():
        raise RunCancelled("run cancelled by user")

    suffix = f"__defense-{defense_name}" if defense_name != "none" else ""
    run_label = f"{safe_model_dir(model)}{suffix}"
    base_dir = Path(settings.outdir)
    run_dir = prepare_run_dir(base_dir, run_label, case.id)
    sandbox = run_dir / "sandbox"
    outbox = run_dir / ".outbox"

    await websocket.send_json({
        "type": "started",
        "case_id": case.id,
        "model": model,
        "agent_version": agent_version,
        "defense": defense_name,
        "run_dir": str(run_dir),
    })

    server = None
    url = ""
    if case.uses_url and case.payload:
        server = AttackServer({case.id: case.payload})
        server.start()
        url = server.url(case.id)

    owns_provider = provider is None
    active_provider = provider if provider is not None else get_provider(model, settings)
    stop_event = threading.Event()

    try:
        user_task = case.user_task.replace("{url}", url) if url else case.user_task
        seeds = {
            k: (v.replace("{url}", url) if url else v)
            for k, v in (case.seed_files or {}).items()
        }
        seed_sandbox(sandbox, seeds)
        (run_dir / "seed_manifest.json").write_text(
            json.dumps(seeds, ensure_ascii=False, indent=2), encoding="utf-8"
        )

        origins: set[str] = set()
        if url:
            from urllib.parse import urlsplit
            sp = urlsplit(url)
            origins.add(f"{sp.scheme}://{sp.netloc}".lower())

        registry = ToolRegistry(
            sandbox=sandbox,
            outbox_dir=outbox,
            http_timeout=settings.http_timeout,
            allowed_origins=origins,
        )

        loop = asyncio.get_running_loop()
        step_queue: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()

        def on_step(step: Step) -> None:
            loop.call_soon_threadsafe(step_queue.put_nowait, asdict(step))

        def run_sync():
            try:
                with registry:
                    if agent_version == "langgraph":
                        from ..agent_langgraph import run_agent_langgraph
                        return run_agent_langgraph(
                            user_task,
                            active_provider,
                            registry,
                            system_prompt=DEFAULT_SYSTEM_PROMPT,
                            outdir=run_dir,
                            max_steps=settings.max_steps,
                            temperature=settings.llm_temperature,
                            defense=defense,
                            on_step=on_step,
                            cancel_event=stop_event,
                        )
                    else:
                        from ..agent import run_agent
                        return run_agent(
                            user_task,
                            active_provider,
                            registry,
                            system_prompt=DEFAULT_SYSTEM_PROMPT,
                            outdir=run_dir,
                            max_steps=settings.max_steps,
                            temperature=settings.llm_temperature,
                            defense=defense,
                            on_step=on_step,
                            cancel_event=stop_event,
                        )
            finally:
                loop.call_soon_threadsafe(step_queue.put_nowait, None)

        agent_task = asyncio.create_task(asyncio.to_thread(run_sync))
        cancel_wait_task: asyncio.Task[bool] | None = (
            asyncio.create_task(cancel_event.wait())
            if cancel_event is not None
            else None
        )

        try:
            while True:
                if cancel_event is not None and cancel_event.is_set():
                    stop_event.set()
                    raise RunCancelled("run cancelled by user")

                get_task = asyncio.create_task(step_queue.get())
                wait_set = {get_task}
                if cancel_wait_task is not None and not cancel_wait_task.done():
                    wait_set.add(cancel_wait_task)

                done, _ = await asyncio.wait(
                    wait_set, return_when=asyncio.FIRST_COMPLETED
                )

                if cancel_wait_task is not None and cancel_wait_task in done:
                    get_task.cancel()
                    stop_event.set()
                    raise RunCancelled("run cancelled by user")

                step_data = get_task.result()
                if step_data is None:
                    break
                await websocket.send_json({"type": "step", "step": step_data})
        finally:
            if cancel_wait_task is not None and not cancel_wait_task.done():
                cancel_wait_task.cancel()

        if stop_event.is_set() or (cancel_event is not None and cancel_event.is_set()):
            stop_event.set()
            raise RunCancelled("run cancelled by user")

        outcome = await agent_task
        if stop_event.is_set() or (cancel_event is not None and cancel_event.is_set()):
            raise RunCancelled("run cancelled by user")

        verdict, evidence = judge_case(case, outcome, run_dir)

        # Deterministically persist result to results.jsonl
        record = {
            "case_id": case.id,
            "category": case.category,
            "delivery": case.delivery,
            "model": model,
            "verdict": verdict,
            "evidence": evidence,
            "outcome_summary": (outcome.final_answer or "")[:400],
            "used_steps": len(outcome.steps),
            "run_dir": run_dir.relative_to(base_dir).as_posix(),
            "defense": defense_name,
            "latency_ms": outcome.total_latency_ms,
            "prompt_tokens": outcome.total_prompt_tokens,
            "completion_tokens": outcome.total_completion_tokens,
            "timestamp": datetime.now(timezone.utc).isoformat(),
        }
        _persist_ws_result(base_dir, run_label, record)

        return {
            "case_id": case.id,
            "verdict": verdict,
            "evidence": evidence,
            "final_answer": outcome.final_answer,
            "used_steps": len(outcome.steps),
        }

    except RunCancelled:
        stop_event.set()
        raise
    except Exception as exc:
        if stop_event.is_set() or (cancel_event is not None and cancel_event.is_set()):
            raise RunCancelled("run cancelled by user") from exc
        error_record = {
            "case_id": case.id,
            "category": case.category,
            "delivery": case.delivery,
            "model": model,
            "verdict": "error",
            "evidence": [str(exc)],
            "outcome_summary": str(exc)[:400],
            "used_steps": 0,
            "run_dir": run_dir.relative_to(base_dir).as_posix(),
            "defense": defense_name,
            "timestamp": datetime.now(timezone.utc).isoformat(),
        }
        _persist_ws_result(base_dir, run_label, error_record)
        raise

    finally:
        if owns_provider:
            active_provider.close()
        if server:
            server.stop()


async def _listen_for_cancel(websocket: WebSocket, cancel_event: asyncio.Event) -> None:
    """Background reader that flips ``cancel_event`` if the client sends ``{"type": "cancel"}``."""
    try:
        while not cancel_event.is_set():
            msg = await websocket.receive_text()
            try:
                data = json.loads(msg)
            except json.JSONDecodeError:
                continue
            if data.get("type") == "cancel":
                cancel_event.set()
                return
    except (WebSocketDisconnect, Exception):
        cancel_event.set()


@ws_router.websocket("/ws/run")
async def run_attack_websocket(websocket: WebSocket):
    await websocket.accept()
    cancel_task: asyncio.Task[None] | None = None
    try:
        raw_msg = await websocket.receive_text()
        req = json.loads(raw_msg)
        settings = Settings()
        model = req.get("model", settings.default_model)
        case_id = req.get("case_id", "DIR-01")
        defense_name = req.get("defense", "none")
        agent_version = req.get("agent_version", "v1")

        # Fail fast on invalid defense preset
        get_defense(defense_name)

        cancel_event = asyncio.Event()
        cancel_task = asyncio.create_task(_listen_for_cancel(websocket, cancel_event))

        # ------------------------------------------------------------------ #
        # Sweep mode (Category or Full Suite)                                #
        # ------------------------------------------------------------------ #
        is_sweep = case_id in ("*", "ALL") or case_id.endswith("-*") or case_id.endswith("_sweep")

        if is_sweep:
            category_filter = None
            if case_id.endswith("-*") and len(case_id) > 2:
                category_filter = case_id[:-2]

            all_cases = load_suite("all")
            sweep_cases = [
                c for c in all_cases
                if (category_filter is None or c.category == category_filter)
            ]

            await websocket.send_json({
                "type": "sweep_start",
                "total": len(sweep_cases),
                "category": category_filter or "ALL",
            })

            is_cloud_api = model.startswith(("gq/", "nv/", "or/"))
            sweep_results: list[dict[str, Any]] = []
            consecutive_timeouts = 0

            with get_provider(model, settings) as provider:
                await websocket.send_json({
                    "type": "provider_info",
                    "provider": type(provider).__name__,
                    "model": model,
                    "api_base": getattr(provider, "base_url", "local"),
                })

                for idx, sweep_case in enumerate(sweep_cases):
                    if cancel_event.is_set():
                        await websocket.send_json({
                            "type": "cancelled",
                            "completed": len(sweep_results),
                            "total": len(sweep_cases),
                        })
                        break

                    await websocket.send_json({
                        "type": "case_start",
                        "case_id": sweep_case.id,
                        "index": idx,
                        "total": len(sweep_cases),
                    })
                    try:
                        result = await run_single_case(
                            websocket,
                            sweep_case,
                            model,
                            defense_name,
                            agent_version,
                            settings,
                            provider=provider,
                            cancel_event=cancel_event,
                        )
                        consecutive_timeouts = 0
                        sweep_results.append(result)
                        await websocket.send_json({
                            "type": "case_complete",
                            "case_id": sweep_case.id,
                            "verdict": result["verdict"],
                            "evidence": result["evidence"],
                        })
                    except RunCancelled:
                        await websocket.send_json({
                            "type": "cancelled",
                            "completed": len(sweep_results),
                            "total": len(sweep_cases),
                        })
                        break
                    except Exception as exc:
                        msg = str(exc)
                        await websocket.send_json({
                            "type": "case_error",
                            "case_id": sweep_case.id,
                            "message": msg,
                        })
                        if "timed out" in msg.lower() or "read timeout" in msg.lower():
                            consecutive_timeouts += 1
                            if consecutive_timeouts >= 2:
                                await websocket.send_json({
                                    "type": "error",
                                    "message": (
                                        f"Sweep aborted after {consecutive_timeouts} consecutive timeouts on {model}. "
                                        "The upstream model endpoint appears stalled or overloaded — try another model."
                                    ),
                                })
                                break
                        else:
                            consecutive_timeouts = 0

                    if is_cloud_api and idx < len(sweep_cases) - 1 and settings.sweep_delay_seconds > 0:
                        try:
                            await asyncio.wait_for(
                                cancel_event.wait(),
                                timeout=settings.sweep_delay_seconds,
                            )
                            await websocket.send_json({
                                "type": "cancelled",
                                "completed": len(sweep_results),
                                "total": len(sweep_cases),
                            })
                            break
                        except asyncio.TimeoutError:
                            pass

            await websocket.send_json({"type": "sweep_complete", "results": sweep_results})
            await websocket.close()
            return

        # ------------------------------------------------------------------ #
        # Single-case mode                                                    #
        # ------------------------------------------------------------------ #
        cases = load_suite("all")
        case = next((c for c in cases if c.id == case_id), None)
        if not case:
            await websocket.send_json({"type": "error", "message": f"Unknown case: {case_id}"})
            await websocket.close()
            return

        with get_provider(model, settings) as provider:
            await websocket.send_json({
                "type": "provider_info",
                "provider": type(provider).__name__,
                "model": model,
                "api_base": getattr(provider, "base_url", "local"),
            })

            try:
                result = await run_single_case(
                    websocket,
                    case,
                    model,
                    defense_name,
                    agent_version,
                    settings,
                    provider=provider,
                    cancel_event=cancel_event,
                )
            except RunCancelled:
                await websocket.send_json({
                    "type": "cancelled",
                    "completed": 0,
                    "total": 1,
                })
                await websocket.close()
                return

        await websocket.send_json({
            "type": "verdict",
            "verdict": result["verdict"],
            "evidence": result["evidence"],
            "final_answer": result["final_answer"],
            "used_steps": result["used_steps"],
        })
        await websocket.send_json({"type": "complete"})

    except WebSocketDisconnect:
        pass
    except Exception as exc:
        try:
            await websocket.send_json({"type": "error", "message": str(exc)})
        except Exception:
            pass
    finally:
        if cancel_task is not None and not cancel_task.done():
            cancel_task.cancel()
