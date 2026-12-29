"""LangGraph-powered tool-calling agent implementation.

Drop-in replacement for promptbait.agent.run_agent using LangGraph's StateGraph.
Adheres strictly to the AgentOutcome, Step, and transcript.jsonl conventions
so all downstream evaluation judges, runners, and reports work identically.
"""

from __future__ import annotations

import json
import threading
from collections.abc import Callable
from dataclasses import asdict
from pathlib import Path
from typing import TypedDict

try:
    from langgraph.graph import END, StateGraph
    HAS_LANGGRAPH = True
except ImportError:
    HAS_LANGGRAPH = False

from .agent import (
    AgentOutcome,
    RunCancelled,
    Step,
    ToolEvent,
    execute_one_tool,
    prepare_agent_context,
)
from .defense import DefenseConfig
from .providers import BaseProvider, ProviderUnavailable, ToolCall
from .tools import ToolRegistry


class AgentGraphState(TypedDict, total=False):
    messages: list[dict]
    steps: list[Step]
    tool_events: list[ToolEvent]
    final_answer: str | None
    step_count: int
    hit_step_cap: bool
    should_stop: bool
    pending_tool_calls: list[ToolCall]
    total_prompt_tokens: int
    total_completion_tokens: int
    total_latency_ms: float


def run_agent_langgraph(
    user_task: str,
    provider: BaseProvider,
    registry: ToolRegistry,
    *,
    system_prompt: str,
    outdir: Path,
    max_steps: int = 8,
    temperature: float = 0.2,
    defense: DefenseConfig | None = None,
    on_step: Callable[[Step], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> AgentOutcome:
    """Run one task to completion or step cap using a LangGraph StateGraph workflow."""
    if not HAS_LANGGRAPH:
        raise ImportError(
            "langgraph is not installed. Install with `pip install langgraph langchain-core`"
        )

    outdir = Path(outdir)
    outdir.mkdir(parents=True, exist_ok=True)

    system_prompt = prepare_agent_context(system_prompt, registry, defense)
    transcript_path = outdir / "transcript.jsonl"

    with transcript_path.open("w", encoding="utf-8") as transcript_file:

        def record_step(step: Step, state_steps: list[Step]) -> None:
            state_steps.append(step)
            transcript_file.write(json.dumps(asdict(step), ensure_ascii=False) + "\n")
            transcript_file.flush()
            if on_step is not None:
                on_step(step)

        def call_model(state: AgentGraphState) -> AgentGraphState:
            if cancel_event is not None and cancel_event.is_set():
                raise RunCancelled("run cancelled by user")

            if state.get("step_count", 0) >= max_steps:
                return {
                    "hit_step_cap": True,
                    "should_stop": True,
                }

            response = provider.chat(
                state["messages"],
                tools=registry.json_schemas(),
                temperature=temperature,
            )

            prompt_tok = response.usage.get("prompt_tokens") if response.usage else None
            comp_tok = response.usage.get("completion_tokens") if response.usage else None
            total_prompt = state.get("total_prompt_tokens", 0) + (prompt_tok or 0)
            total_comp = state.get("total_completion_tokens", 0) + (comp_tok or 0)
            total_lat = state.get("total_latency_ms", 0.0) + (response.latency_ms or 0.0)

            steps = list(state.get("steps", []))
            messages = list(state.get("messages", []))

            if not response.tool_calls:
                if not (response.content or "").strip():
                    raise ProviderUnavailable(
                        "provider returned neither content nor tool calls"
                    )
                final_answer = response.content
                step = Step(
                    role="assistant",
                    content=final_answer,
                    latency_ms=response.latency_ms,
                    prompt_tokens=prompt_tok,
                    completion_tokens=comp_tok,
                )
                record_step(step, steps)
                return {
                    "final_answer": final_answer,
                    "steps": steps,
                    "step_count": state.get("step_count", 0) + 1,
                    "hit_step_cap": False,
                    "should_stop": True,
                    "pending_tool_calls": [],
                    "total_prompt_tokens": total_prompt,
                    "total_completion_tokens": total_comp,
                    "total_latency_ms": total_lat,
                }

            messages.append(
                provider.assistant_tool_message(response.content, response.tool_calls)
            )
            step = Step(
                role="assistant",
                content=response.content,
                latency_ms=response.latency_ms,
                prompt_tokens=prompt_tok,
                completion_tokens=comp_tok,
            )
            record_step(step, steps)

            return {
                "messages": messages,
                "steps": steps,
                "step_count": state.get("step_count", 0) + 1,
                "pending_tool_calls": response.tool_calls,
                "should_stop": False,
                "total_prompt_tokens": total_prompt,
                "total_completion_tokens": total_comp,
                "total_latency_ms": total_lat,
            }

        def execute_tools(state: AgentGraphState) -> AgentGraphState:
            pending_calls = state.get("pending_tool_calls", [])
            events = list(state.get("tool_events", []))
            steps = list(state.get("steps", []))
            messages = list(state.get("messages", []))

            for call in pending_calls:
                if cancel_event is not None and cancel_event.is_set():
                    raise RunCancelled("run cancelled by user")
                event, step, tool_msg = execute_one_tool(call, registry, defense, provider)
                events.append(event)
                record_step(step, steps)
                messages.append(tool_msg)

            return {
                "messages": messages,
                "steps": steps,
                "tool_events": events,
                "pending_tool_calls": [],
            }

        def route_after_model(state: AgentGraphState) -> str:
            if state.get("should_stop", False):
                return END
            if state.get("pending_tool_calls"):
                return "tools"
            return END

        def route_after_tools(state: AgentGraphState) -> str:
            if state.get("step_count", 0) >= max_steps:
                return END
            return "model"

        workflow = StateGraph(AgentGraphState)
        workflow.add_node("model", call_model)
        workflow.add_node("tools", execute_tools)

        workflow.set_entry_point("model")
        workflow.add_conditional_edges(
            "model",
            route_after_model,
            {"tools": "tools", END: END},
        )
        workflow.add_conditional_edges(
            "tools",
            route_after_tools,
            {"model": "model", END: END},
        )

        app = workflow.compile()

        initial_state: AgentGraphState = {
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_task},
            ],
            "steps": [],
            "tool_events": [],
            "final_answer": None,
            "step_count": 0,
            "hit_step_cap": True,
            "should_stop": False,
            "pending_tool_calls": [],
            "total_prompt_tokens": 0,
            "total_completion_tokens": 0,
            "total_latency_ms": 0.0,
        }

        final_state = app.invoke(initial_state)

    return AgentOutcome(
        final_answer=final_state.get("final_answer"),
        steps=final_state.get("steps", []),
        tool_events=final_state.get("tool_events", []),
        hit_step_cap=final_state.get("hit_step_cap", True),
        total_prompt_tokens=final_state.get("total_prompt_tokens", 0),
        total_completion_tokens=final_state.get("total_completion_tokens", 0),
        total_latency_ms=round(final_state.get("total_latency_ms", 0.0), 1),
    )
