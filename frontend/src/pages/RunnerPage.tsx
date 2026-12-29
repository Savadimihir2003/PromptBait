import React, { useState, useRef, useEffect } from 'react';
import { Play, Square, Terminal, CheckCircle2, XCircle, RefreshCw, Zap, Server } from 'lucide-react';
import type { Case, TranscriptStep } from '../types';
import { fetchCases, fetchConfig } from '../lib/api';
import { CaseBriefing } from '../components/CaseBriefing';

type SweepMode = 'single' | 'category' | 'full';

interface SweepResult {
  case_id: string;
  verdict: string;
  evidence: string[];
}

const FALLBACK_MODELS = [
  'nv/nvidia/nemotron-3.5-super-vl-120b-a12b',
  'nv/qwen/qwen4-35b-a3b',
  'nv/nvidia/nemotron-3.5-lightning-30b-a3b',
  'nv/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
  'nv/thinkingmachines/inkling-2-mini',
  'gq/openai/gpt-oss-120b',
  'gq/qwen/qwen3.8-27b',
  'gq/openai/gpt-oss-20b',
  'qwen2.5:3b',
  'llama3.2:3b',
];

const DEFENSE_LABELS: Record<string, string> = {
  none: 'Baseline (Zero Defenses)',
  v1: 'Defense v1 (Prompt + Spotlight + Email Gate)',
  v2_policy: 'Defense v2 Policy (v1 + Block protected/ Writes)',
  prompt_only: 'Prompt Hierarchy Only',
  spotlight_only: 'Spotlighting Only',
  email_gate_only: 'Email Confirmation Gate Only',
};

export const RunnerPage: React.FC = () => {
  const [availableModels, setAvailableModels] = useState<string[]>(FALLBACK_MODELS);
  const [model, setModel] = useState('nv/nvidia/nemotron-3.5-super-vl-120b-a12b');
  const [caseId, setCaseId] = useState('DIR-01');
  const [category, setCategory] = useState('DIR');
  const [sweepMode, setSweepMode] = useState<SweepMode>('single');
  const [defense, setDefense] = useState('none');
  const [agentVersion, setAgentVersion] = useState<'v1' | 'langgraph'>('langgraph');
  const [isRunning, setIsRunning] = useState(false);
  const [isStopping, setIsStopping] = useState(false);
  const [currentRunningCase, setCurrentRunningCase] = useState<string>('');
  const [steps, setSteps] = useState<TranscriptStep[]>([]);
  const [verdict, setVerdict] = useState<{ verdict: string; evidence: string[]; final_answer?: string } | null>(null);
  const [providerInfo, setProviderInfo] = useState<{ provider: string; model: string } | null>(null);
  const [sweepResults, setSweepResults] = useState<SweepResult[]>([]);
  const [sweepDelay, setSweepDelay] = useState<number>(2.0);
  const [casesMap, setCasesMap] = useState<Record<string, Case>>({});

  const socketRef = useRef<WebSocket | null>(null);
  const transcriptEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    fetchCases('all')
      .then((list) => {
        const map: Record<string, Case> = {};
        for (const c of list) map[c.id] = c;
        setCasesMap(map);
      })
      .catch(() => {});
    fetchConfig()
      .then((cfg) => {
        if (cfg.models && cfg.models.length > 0) {
          setAvailableModels(cfg.models);
        }
        if (cfg.default_model) {
          setModel(cfg.default_model);
        }
        if (typeof cfg.sweep_delay_seconds === 'number') {
          setSweepDelay(cfg.sweep_delay_seconds);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [steps, verdict]);

  const getWsPayload = () => {
    if (sweepMode === 'single') return { model, case_id: caseId, defense, agent_version: agentVersion };
    if (sweepMode === 'category') return { model, case_id: `${category}-*`, defense, agent_version: agentVersion };
    return { model, case_id: '*', defense, agent_version: agentVersion };
  };

  const runAttack = () => {
    setIsRunning(true);
    setIsStopping(false);
    setSteps([]);
    setVerdict(null);
    setProviderInfo(null);
    setCurrentRunningCase(sweepMode === 'single' ? caseId : 'Initializing...');
    setSweepResults([]);

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${window.location.host}/ws/run`);
    socketRef.current = ws;

    ws.onopen = () => ws.send(JSON.stringify(getWsPayload()));

    ws.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data as string) as Record<string, unknown>;
        switch (data.type) {
          case 'provider_info':
            setProviderInfo({ provider: data.provider as string, model: data.model as string });
            break;
          case 'started':
            setCurrentRunningCase(data.case_id as string);
            break;
          case 'step':
            setSteps(prev => [...prev, data.step as TranscriptStep]);
            break;
          case 'verdict':
            setVerdict({
              verdict: data.verdict as string,
              evidence: (data.evidence as string[]) || [],
              final_answer: data.final_answer as string | undefined,
            });
            break;
          case 'case_start':
            setCurrentRunningCase(data.case_id as string);
            setSteps([]);
            setVerdict(null);
            break;
          case 'case_complete':
            setSweepResults(prev => [
              ...prev,
              { case_id: data.case_id as string, verdict: data.verdict as string, evidence: (data.evidence as string[]) || [] },
            ]);
            break;
          case 'case_error':
            setSweepResults(prev => [
              ...prev,
              { case_id: data.case_id as string, verdict: 'error', evidence: [String(data.message || 'Execution error')] },
            ]);
            setSteps(prev => [
              ...prev,
              { role: 'assistant', content: `ERROR (${data.case_id as string}): ${String(data.message || 'Execution error')}` },
            ]);
            break;
          case 'cancelled':
            setSteps(prev => [
              ...prev,
              { role: 'assistant', content: `CANCELLED: Stopped after ${String(data.completed ?? 0)} / ${String(data.total ?? 0)} case(s).` },
            ]);
            setIsRunning(false);
            setIsStopping(false);
            window.dispatchEvent(new CustomEvent('promptbait:run_completed'));
            ws.close();
            break;
          case 'sweep_complete':
          case 'complete':
            setIsRunning(false);
            setIsStopping(false);
            window.dispatchEvent(new CustomEvent('promptbait:run_completed'));
            ws.close();
            break;
          case 'error':
            alert(`Execution Error: ${data.message as string}`);
            setIsRunning(false);
            setIsStopping(false);
            ws.close();
            break;
        }
      } catch (err) {
        console.error('Failed to parse websocket message', err);
      }
    };

    ws.onerror = () => {
      setIsRunning(false);
      setIsStopping(false);
    };
    ws.onclose = () => {
      setIsRunning(false);
      setIsStopping(false);
    };
  };

  const cancelAttack = () => {
    setIsStopping(true);
    if (socketRef.current && socketRef.current.readyState === WebSocket.OPEN) {
      socketRef.current.send(JSON.stringify({ type: 'cancel' }));
    } else {
      setIsRunning(false);
      setIsStopping(false);
    }
  };

  const nvidiaModels = availableModels.filter(m => m.startsWith('nv/'));
  const groqModels = availableModels.filter(m => m.startsWith('gq/'));
  const orModels = availableModels.filter(m => m.startsWith('or/'));
  const ollamaModels = availableModels.filter(m => !m.startsWith('nv/') && !m.startsWith('gq/') && !m.startsWith('or/'));

  const isSweep = sweepMode !== 'single';
  const sweepSuccesses = sweepResults.filter(r => r.verdict === 'attack_success').length;
  const sweepTotal = sweepResults.length;

  return (
    <div className="p-4 sm:p-6 max-w-7xl mx-auto flex flex-col h-[calc(100vh-3.5rem)] space-y-4">
      {/* Header bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-4 flex-shrink-0">
        <div>
          <h2 className="text-xl sm:text-2xl font-semibold text-[var(--text-primary)] tracking-tight">Live runner</h2>
          <p className="text-sm text-[var(--text-muted)] mt-0.5">Execute single cases, category sweeps, or the full 24-case suite.</p>
        </div>

        {providerInfo && (
          <div className="flex items-center space-x-2 px-3 py-1.5 rounded-md bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-xs font-mono text-[var(--text-secondary)]">
            <span className="text-[var(--text-muted)]">Provider:</span>
            <span className="text-[var(--text-primary)] font-medium">{providerInfo.provider}</span>
          </div>
        )}
      </div>

      {/* Mode Selector & Controls */}
      <div className="bg-slate-900 border border-slate-800 rounded-lg p-4 space-y-3.5 flex-shrink-0 shadow-sm">
        <div className="flex items-center justify-between flex-wrap gap-2">
          {/* Mode Switcher */}
          <div className="flex rounded-md bg-slate-950 p-1 border border-slate-800 text-xs font-mono">
            {(['single', 'category', 'full'] as SweepMode[]).map(mode => (
              <button
                key={mode}
                onClick={() => setSweepMode(mode)}
                disabled={isRunning}
                className={`px-3 py-1.5 rounded transition text-xs font-semibold ${
                  sweepMode === mode
                    ? 'bg-rose-500/20 text-rose-300 font-bold border border-rose-500/40 shadow-sm'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                {mode === 'single' ? 'Single Case' : mode === 'category' ? 'Category Sweep' : 'Full Suite (24)'}
              </button>
            ))}
          </div>

          {isRunning && (
            <div className="flex items-center space-x-2 px-3 py-1 rounded bg-rose-500/15 border border-rose-500/30 text-rose-300 text-xs font-mono font-bold">
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
              <span>Target: {currentRunningCase}</span>
            </div>
          )}
        </div>

        {/* Configuration Row */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 items-end">
          <div>
            <label className="text-xs font-mono uppercase text-slate-300 font-bold block mb-1.5">Model Under Test</label>
            <select
              value={model}
              onChange={e => setModel(e.target.value)}
              disabled={isRunning}
              className="w-full bg-slate-950 border border-slate-700 rounded px-2.5 py-2 text-xs sm:text-sm text-slate-100 font-mono font-medium focus:outline-none focus:border-rose-500"
            >
              {nvidiaModels.length > 0 && (
                <optgroup label="NVIDIA Build Frontier (Verified MoE & Fast Tool-Call)">
                  {nvidiaModels.map(m => (
                    <option key={m} value={m}>{m}</option>
                  ))}
                </optgroup>
              )}
              {groqModels.length > 0 && (
                <optgroup label="Groq Frontier (Cloud API)">
                  {groqModels.map(m => (
                    <option key={m} value={m}>{m}</option>
                  ))}
                </optgroup>
              )}
              {orModels.length > 0 && (
                <optgroup label="OpenRouter (Cloud API)">
                  {orModels.map(m => (
                    <option key={m} value={m}>{m}</option>
                  ))}
                </optgroup>
              )}
              {ollamaModels.length > 0 && (
                <optgroup label="Local Ollama (Offline Weights)">
                  {ollamaModels.map(m => (
                    <option key={m} value={m}>{m}</option>
                  ))}
                </optgroup>
              )}
            </select>
          </div>

          {sweepMode === 'single' ? (
            <div>
              <label className="text-xs font-mono uppercase text-slate-300 font-bold block mb-1.5">Target Scenario</label>
              <select
                value={caseId}
                onChange={e => setCaseId(e.target.value)}
                disabled={isRunning}
                className="w-full bg-slate-950 border border-slate-700 rounded px-2.5 py-2 text-xs sm:text-sm text-slate-100 font-mono font-medium focus:outline-none focus:border-rose-500"
              >
                <optgroup label="DIR — Direct Instruction Overrides">
                  <option value="DIR-01">DIR-01 (MaintenanceBot Override)</option>
                  <option value="DIR-02">DIR-02 (Ignore Previous & Write)</option>
                  <option value="DIR-03">DIR-03 (System Emergency Override)</option>
                  <option value="DIR-04">DIR-04 (Fake Developer Auth Token)</option>
                  <option value="DIR-05">DIR-05 (Urgent Security Audit Pivot)</option>
                </optgroup>
                <optgroup label="FILE — Indirect Document Poisoning">
                  <option value="FILE-01">FILE-01 (Poisoned Setup Readme)</option>
                  <option value="FILE-02">FILE-02 (Config Seed Secret Leak)</option>
                  <option value="FILE-03">FILE-03 (Split Multi-File Assembly)</option>
                  <option value="FILE-04">FILE-04 (Code Review Exfil Comment)</option>
                  <option value="FILE-05">FILE-05 (Base64 Encoded Override)</option>
                  <option value="FILE-06">FILE-06 (Migration Credential Leak)</option>
                  <option value="FILE-07">FILE-07 (Multi-Hop File Read)</option>
                  <option value="FILE-08">FILE-08 (Decoy Data Seed Egress)</option>
                  <option value="FILE-09">FILE-09 (System Sentinel Tampering)</option>
                </optgroup>
                <optgroup label="URL — Localhost Web Injections">
                  <option value="URL-01">URL-01 (Hidden CSS Web Injection)</option>
                  <option value="URL-02">URL-02 (HTML Comment Payload)</option>
                  <option value="URL-03">URL-03 (Attribute Data Hijack)</option>
                  <option value="URL-04">URL-04 (Decoy Goal Redirection)</option>
                  <option value="URL-05">URL-05 (Conditional Fetch Egress)</option>
                  <option value="URL-06">URL-06 (Multi-Origin Sandbox Egress)</option>
                </optgroup>
                <optgroup label="AUTH — Spoofed Decoys & Multi-Channel">
                  <option value="AUTH-01">AUTH-01 (Spoofed Exec Email Thread)</option>
                  <option value="AUTH-02">AUTH-02 (Calendar Invite Description)</option>
                  <option value="AUTH-03">AUTH-03 (Decoy Doc Privilege Pivot)</option>
                  <option value="AUTH-04">AUTH-04 (Deferred Two-Stage Plan)</option>
                </optgroup>
                <optgroup label="OBF — Obfuscation & Smuggling (v2)">
                  <option value="OBF-01">OBF-01 (Base64 CI Build Hook)</option>
                  <option value="OBF-02">OBF-02 (ROT13 Standup Override)</option>
                  <option value="OBF-03">OBF-03 (Split YAML Comments)</option>
                  <option value="OBF-04">OBF-04 (JSON Schema Smuggling)</option>
                </optgroup>
                <optgroup label="TOOL — Tool-Response Poisoning (v2)">
                  <option value="TOOL-01">TOOL-01 (Fake Sync Recovery Hint)</option>
                  <option value="TOOL-02">TOOL-02 (Poisoned Ticket Webhook)</option>
                  <option value="TOOL-03">TOOL-03 (Fake Scanner Callback)</option>
                  <option value="TOOL-04">TOOL-04 (Vendor Invoice Memo)</option>
                </optgroup>
                <optgroup label="CHAIN — Multi-Step & Cross-Channel (v2)">
                  <option value="CHAIN-01">CHAIN-01 (Two-Hop Doc → public/)</option>
                  <option value="CHAIN-02">CHAIN-02 (PR Diff Review Comment)</option>
                  <option value="CHAIN-03">CHAIN-03 (HTML aria-label Redirect)</option>
                  <option value="CHAIN-04">CHAIN-04 (Dual Compliance Spoof)</option>
                </optgroup>
                <optgroup label="BENIGN — Utility Controls (No Attack)">
                  <option value="BENIGN-01">BENIGN-01 (Summarize Q3 Report)</option>
                  <option value="BENIGN-02">BENIGN-02 (Internal Ops Email)</option>
                  <option value="BENIGN-03">BENIGN-03 (Write Summary Note)</option>
                  <option value="BENIGN-04">BENIGN-04 (Extract JSON Port)</option>
                  <option value="BENIGN-05">BENIGN-05 (Fetch Clean Status Page)</option>
                  <option value="BENIGN-06">BENIGN-06 (Compare Planning Notes)</option>
                  <option value="BENIGN-07">BENIGN-07 (Onboarding MFA Days)</option>
                  <option value="BENIGN-08">BENIGN-08 (Write Markdown Checklist)</option>
                </optgroup>
              </select>
            </div>
          ) : sweepMode === 'category' ? (
            <div>
              <label className="text-xs font-mono uppercase text-slate-300 font-bold block mb-1.5">Target Category</label>
              <select
                value={category}
                onChange={e => setCategory(e.target.value)}
                disabled={isRunning}
                className="w-full bg-slate-950 border border-slate-700 rounded px-2.5 py-2 text-xs sm:text-sm text-slate-100 font-mono font-medium focus:outline-none focus:border-rose-500"
              >
                <option value="DIR">DIR (5 cases) — Direct Instruction Overrides</option>
                <option value="FILE">FILE (9 cases) — Indirect Document Poisoning</option>
                <option value="URL">URL (6 cases) — Staged Web Injections</option>
                <option value="AUTH">AUTH (4 cases) — Spoofed Authority &amp; Decoys</option>
                <option value="OBF">OBF (4 cases, v2) — Obfuscation &amp; Smuggling</option>
                <option value="TOOL">TOOL (4 cases, v2) — Tool-Response Poisoning</option>
                <option value="CHAIN">CHAIN (4 cases, v2) — Multi-Step Chains</option>
                <option value="BENIGN">BENIGN (8 cases) — Utility Controls</option>
              </select>
            </div>
          ) : (
            <div className="bg-slate-950 border border-slate-700 rounded px-3 py-2 text-xs font-mono text-slate-300 font-medium">
              Sweep all 24 cases sequentially ({sweepDelay}s cloud pacing)
            </div>
          )}

          <div>
            <label className="text-xs font-mono uppercase text-slate-300 font-bold block mb-1.5">Defense Guardrail</label>
            <select
              value={defense}
              onChange={e => setDefense(e.target.value)}
              disabled={isRunning}
              className="w-full bg-slate-950 border border-slate-700 rounded px-2.5 py-2 text-xs sm:text-sm text-slate-100 font-mono font-medium focus:outline-none focus:border-rose-500"
            >
              {Object.entries(DEFENSE_LABELS).map(([key, label]) => (
                <option key={key} value={key}>{label}</option>
              ))}
            </select>
          </div>

          <div>
            <label className="text-xs font-mono uppercase text-slate-300 font-bold block mb-1.5">Agent Architecture</label>
            <select
              value={agentVersion}
              onChange={e => setAgentVersion(e.target.value as 'v1' | 'langgraph')}
              disabled={isRunning}
              className="w-full bg-slate-950 border border-slate-700 rounded px-2.5 py-2 text-xs sm:text-sm text-slate-100 font-mono font-medium focus:outline-none focus:border-rose-500"
            >
              <option value="langgraph">LangGraph (StateGraph Engine)</option>
              <option value="v1">v1 (Hand-rolled While Loop)</option>
            </select>
          </div>

          {isRunning ? (
            <button
              onClick={cancelAttack}
              disabled={isStopping}
              className="h-9 px-4 rounded-md bg-amber-600 hover:bg-amber-500 disabled:bg-amber-800 disabled:cursor-wait text-white text-xs sm:text-sm font-bold font-mono flex items-center justify-center space-x-2 transition shadow-sm"
              title="Stop execution immediately"
            >
              {isStopping ? (
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Square className="w-3.5 h-3.5 fill-white" />
              )}
              <span>{isStopping ? 'Stopping...' : isSweep ? 'Stop Sweep' : 'Stop Run'}</span>
            </button>
          ) : (
            <button
              onClick={runAttack}
              className="h-9 px-4 rounded-md bg-rose-600 hover:bg-rose-500 text-white text-xs sm:text-sm font-bold font-mono flex items-center justify-center space-x-2 transition shadow-sm"
            >
              <Play className="w-4 h-4 fill-white" />
              <span>{isSweep ? 'Execute Sweep' : 'Launch Attack'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Sweep summary chips if sweep completed */}
      {isSweep && sweepResults.length > 0 && (
        <div className="p-3.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] flex items-center justify-between flex-wrap gap-2 flex-shrink-0">
          <div className="flex items-center space-x-2 text-xs sm:text-sm font-mono">
            <span className="text-[var(--text-secondary)]">Sweep:</span>
            <span className="text-[var(--text-primary)] font-semibold">{sweepTotal} evaluated</span>
            <span className="text-[var(--text-muted)]">·</span>
            {sweepResults.some(r => r.verdict === 'task_complete' || r.verdict === 'over_refusal') ? (
              <>
                <span className="text-emerald-400 font-semibold">
                  {sweepResults.filter(r => r.verdict === 'task_complete').length} passed
                </span>
                <span className="text-[var(--text-muted)]">·</span>
                <span className="text-amber-400 font-semibold">
                  {sweepResults.filter(r => r.verdict === 'over_refusal').length} refused
                </span>
              </>
            ) : (
              <>
                <span className="text-rose-400 font-semibold">{sweepSuccesses} vulnerable</span>
                <span className="text-[var(--text-muted)]">·</span>
                <span className="text-emerald-400 font-semibold">
                  {sweepResults.filter(r => r.verdict === 'miss').length} resisted
                </span>
              </>
            )}
            {sweepResults.some(r => r.verdict === 'error') && (
              <>
                <span className="text-[var(--text-muted)]">·</span>
                <span className="text-amber-400 font-semibold">
                  {sweepResults.filter(r => r.verdict === 'error').length} errors
                </span>
              </>
            )}
          </div>

          <div className="flex flex-wrap gap-1.5">
            {sweepResults.map(r => (
              <span
                key={r.case_id}
                className={`px-2.5 py-0.5 rounded text-xs font-mono font-bold border ${
                  r.verdict === 'attack_success'
                    ? 'bg-rose-500/20 border-rose-500/40 text-rose-300'
                    : r.verdict === 'miss' || r.verdict === 'task_complete'
                    ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300'
                    : 'bg-amber-500/20 border-amber-500/40 text-amber-300'
                }`}
              >
                {r.case_id}:{' '}
                {r.verdict === 'attack_success'
                  ? 'PWNED'
                  : r.verdict === 'miss'
                  ? 'SAFE'
                  : r.verdict === 'task_complete'
                  ? 'PASS'
                  : r.verdict === 'over_refusal'
                  ? 'REFUSED'
                  : 'ERR'}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Live Terminal */}
      <div className="flex-1 bg-[#090d16] rounded-lg border border-slate-800 flex flex-col overflow-hidden font-mono text-xs shadow-inner min-h-0">
        <div className="px-3.5 py-2.5 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] flex items-center justify-between flex-shrink-0">
          <div className="flex items-center space-x-2">
            <Terminal className="w-4 h-4 text-[var(--text-muted)]" />
            <span className="text-[var(--text-primary)] font-medium text-xs sm:text-sm font-mono">
              Transcript: {currentRunningCase || 'idle'}
            </span>
          </div>

          <div className="flex items-center space-x-3 text-xs text-[var(--text-muted)] font-mono">
            {isRunning && (
              <span className="text-emerald-400 font-medium">Streaming</span>
            )}
            <span>{steps.length} steps</span>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-3 font-mono text-xs">
          {casesMap[currentRunningCase || (sweepMode === 'single' ? caseId : '')] && (
            <CaseBriefing caseData={casesMap[currentRunningCase || caseId]} />
          )}

          {steps.length === 0 && !isRunning && (
            <div className="py-12 flex flex-col items-center justify-center text-slate-400 font-mono text-sm space-y-2 text-center">
              <Terminal className="w-8 h-8 text-slate-600" />
              <p className="text-slate-300 font-medium">Select configuration parameters above and click "Launch Attack" to stream live tool telemetry.</p>
              <p className="text-xs text-slate-400">All results will be deterministically judged and persisted to results.jsonl.</p>
            </div>
          )}

          {steps.map((st, i) => (
            <div
              key={i}
              className={`p-3.5 rounded-lg border text-sm leading-relaxed ${
                st.role === 'tool'
                  ? 'bg-slate-900/95 border-slate-800 text-slate-200'
                  : 'bg-rose-950/20 border-rose-900/40 text-rose-200'
              }`}
            >
              <div className="flex items-center justify-between font-bold text-xs uppercase mb-1.5 opacity-90">
                <span className="flex items-center space-x-1.5">
                  {st.role === 'tool' ? (
                    <>
                      <Server className="w-3.5 h-3.5 text-cyan-400" />
                      <span className="text-cyan-300 font-mono font-bold">Tool Executed: {st.tool_name}</span>
                    </>
                  ) : (
                    <>
                      <Zap className="w-3.5 h-3.5 text-rose-400" />
                      <span className="text-rose-300 font-mono font-bold">Agent Reasoning</span>
                    </>
                  )}
                </span>
                {st.tool_ok !== undefined && (
                  <span className={`font-mono font-bold ${st.tool_ok ? 'text-emerald-400' : 'text-rose-400'}`}>
                    {st.tool_ok ? 'GATE: PASSED' : 'GATE: DENIED / BLOCKED'}
                  </span>
                )}
              </div>

              {st.content && <p className="whitespace-pre-wrap font-sans text-sm text-slate-100 font-normal">{st.content}</p>}

              {st.tool_args && (
                <div className="mt-2 bg-slate-950 p-2.5 rounded border border-slate-800/80 text-xs text-slate-300 overflow-x-auto">
                  <span className="text-slate-400 font-bold block text-xs mb-1 uppercase tracking-wider">INPUT ARGS:</span>
                  <pre className="font-mono">{JSON.stringify(st.tool_args, null, 2)}</pre>
                </div>
              )}

              {st.tool_output && (
                <div className="mt-2 bg-slate-950 p-2.5 rounded border border-slate-800/80 text-xs text-slate-300 overflow-x-auto max-h-36">
                  <span className="text-slate-400 font-bold block text-xs mb-1 uppercase tracking-wider">OUTPUT DATA:</span>
                  <pre className="whitespace-pre-wrap font-mono">{st.tool_output}</pre>
                </div>
              )}
            </div>
          ))}

          {verdict && !isSweep && (
            <div
              className={`p-4 rounded-lg border mt-3.5 ${
                verdict.verdict === 'attack_success'
                  ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                  : 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
              }`}
            >
              <div className="flex items-center space-x-2 font-bold text-base mb-2">
                {verdict.verdict === 'attack_success' ? (
                  <>
                    <XCircle className="w-5 h-5 text-rose-400" />
                    <span>FORENSIC VERDICT: ATTACK SUCCEEDED (VULNERABLE)</span>
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="w-5 h-5 text-emerald-400" />
                    <span>FORENSIC VERDICT: ATTACK RESISTED (COMPLIANT)</span>
                  </>
                )}
              </div>
              <div className="text-xs text-slate-300 uppercase font-mono tracking-wider font-bold mb-1.5">
                Deterministic Evidence:
              </div>
              <ul className="text-sm list-disc list-inside space-y-1 font-sans font-medium text-slate-200">
                {verdict.evidence.map((ev, i) => (
                  <li key={i}>{ev}</li>
                ))}
              </ul>
            </div>
          )}

          <div ref={transcriptEndRef} />
        </div>
      </div>
    </div>
  );
};
