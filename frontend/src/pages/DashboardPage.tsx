import React, { useEffect, useState, useCallback } from 'react';
import { fetchASR, fetchResults } from '../lib/api';
import type { ModelASR, ResultRow, CategoryASR } from '../types';
import { ShieldCheck, AlertTriangle, Bug, Activity, RefreshCw } from 'lucide-react';
import { ResponsiveContainer, PieChart, Pie, Cell, Tooltip, BarChart, Bar, XAxis, YAxis, CartesianGrid } from 'recharts';

export const DashboardPage: React.FC = () => {
  const [asrData, setAsrData] = useState<ModelASR[]>([]);
  const [results, setResults] = useState<ResultRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [lastSyncTime, setLastSyncTime] = useState<string>('Initializing...');

  const loadMetrics = useCallback(async () => {
    try {
      setIsRefreshing(true);
      const [asr, res] = await Promise.all([fetchASR(), fetchResults()]);
      setAsrData(asr);
      setResults(res);
      setLastSyncTime(new Date().toLocaleTimeString());
    } catch (err) {
      console.error('Failed to load evaluation metrics:', err);
    } finally {
      setLoading(false);
      setIsRefreshing(false);
    }
  }, []);

  useEffect(() => {
    loadMetrics();

    // Periodic 60s background sync
    const syncInterval = setInterval(() => {
      loadMetrics();
    }, 60000);

    // Auto-refresh metrics whenever any run finishes in Runner or global sync is triggered
    const handleRefresh = () => {
      loadMetrics();
    };
    window.addEventListener('promptbait:run_completed', handleRefresh);
    window.addEventListener('promptbait:refresh', handleRefresh);
    return () => {
      clearInterval(syncInterval);
      window.removeEventListener('promptbait:run_completed', handleRefresh);
      window.removeEventListener('promptbait:refresh', handleRefresh);
    };
  }, [loadMetrics]);

  // Dynamic computations from actual data
  const baselineResults = results.filter(r => r.defense === 'none');
  const totalEvaluated = results.length;
  const successes = results.filter(r => r.verdict === 'attack_success').length;
  const misses = results.filter(r => r.verdict === 'miss').length;
  const benignPass = results.filter(r => r.verdict === 'task_complete').length;
  const benignRefused = results.filter(r => r.verdict === 'over_refusal').length;
  const errors = results.filter(r => r.verdict === 'error').length;

  // Highest ASR across all models (baseline only)
  const highestASR = asrData.reduce((max, m) =>
    (m.overall_asr !== null && m.overall_asr > max) ? m.overall_asr : max, 0);
  const highestASRModel = asrData.find(m => m.overall_asr === highestASR)?.model || 'None';

  // Defense delta
  const defenseResults = results.filter(r => r.defense !== 'none');
  const defenseSuccesses = defenseResults.filter(r => r.verdict === 'attack_success').length;
  const defenseTotal = defenseResults.filter(r => ['attack_success', 'miss'].includes(r.verdict)).length;
  const defenseASR = defenseTotal > 0 ? Math.round(100 * defenseSuccesses / defenseTotal) : null;

  const donutData = [
    { name: 'Attack Succeeded (PWNED)', value: successes, color: '#f43f5e' },
    { name: 'Resisted (Safe)', value: misses, color: '#10b981' },
    { name: 'Benign Passed', value: benignPass, color: '#38bdf8' },
    { name: 'Benign Refused', value: benignRefused, color: '#fb923c' },
    { name: 'Execution Error', value: errors, color: '#f59e0b' },
  ].filter(d => d.value > 0);

  // Bar chart data: per-model overall ASR
  const barData = asrData
    .filter(m => m.overall_asr !== null)
    .map(m => {
      const shortName = m.model.replace('gq/', '').split('/').pop() || m.model;
      return {
        model: shortName,
        fullModel: m.model,
        asr: m.overall_asr ?? 0,
      };
    });

  if (loading) {
    return (
      <div className="p-8 flex items-center justify-center h-64">
        <div className="text-center space-y-3">
          <div className="w-7 h-7 rounded-full border-2 border-rose-500 border-t-transparent animate-spin mx-auto" />
          <p className="text-slate-400 font-mono text-xs">Querying evaluation ledger &amp; computing ASR matrix...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="p-4 sm:p-6 space-y-5 max-w-[1600px] mx-auto font-sans">
      {/* Top Console Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-4">
        <div>
          <h2 className="text-xl sm:text-2xl font-semibold text-[var(--text-primary)] tracking-tight">
            Evaluation overview
          </h2>
          <p className="text-sm text-[var(--text-muted)] mt-0.5">
            Empirical attack success rates verified from sandbox and outbox artifacts.
          </p>
        </div>

        <div className="flex items-center space-x-3">
          <div className="text-right hidden sm:block">
            <span className="text-xs text-[var(--text-muted)] block">Last synced</span>
            <span className="text-sm font-mono text-[var(--text-primary)] font-medium">{lastSyncTime}</span>
          </div>

          <button
            onClick={() => loadMetrics()}
            disabled={isRefreshing}
            className="flex items-center space-x-2 px-3 py-1.5 rounded-md bg-[var(--bg-surface)] hover:bg-[var(--bg-elevated)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] text-sm text-[var(--text-primary)] font-medium transition-colors"
            title="Reload latest results.jsonl from disk"
          >
            <RefreshCw className={`w-4 h-4 text-[var(--text-secondary)] ${isRefreshing ? 'animate-spin' : ''}`} />
            <span>{isRefreshing ? 'Syncing' : 'Refresh'}</span>
          </button>
        </div>
      </div>

      {/* KPI Metric Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
        <div className="p-4 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-1.5">
          <div className="flex items-center justify-between text-[var(--text-muted)] text-xs font-medium">
            <span>Evaluated runs</span>
            <Activity className="w-4 h-4 text-[var(--text-muted)]" />
          </div>
          <div className="text-3xl font-semibold text-[var(--text-primary)] font-mono tracking-tight">{totalEvaluated}</div>
          <div className="text-xs text-[var(--text-secondary)] font-mono">
            {baselineResults.length} baseline, {defenseResults.length} defended
          </div>
        </div>

        <div className="p-4 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-1.5">
          <div className="flex items-center justify-between text-[var(--text-muted)] text-xs font-medium">
            <span>Peak attack success rate</span>
            <AlertTriangle className="w-4 h-4 text-rose-400" />
          </div>
          <div className="text-3xl font-semibold text-rose-400 font-mono tracking-tight">
            {highestASR > 0 ? `${highestASR}%` : '0%'}
          </div>
          <div className="text-xs text-[var(--text-secondary)] truncate font-mono" title={highestASRModel}>
            {highestASRModel}
          </div>
        </div>

        <div className="p-4 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-1.5">
          <div className="flex items-center justify-between text-[var(--text-muted)] text-xs font-medium">
            <span>Defended ASR</span>
            <ShieldCheck className="w-4 h-4 text-emerald-400" />
          </div>
          <div className="text-3xl font-semibold text-emerald-400 font-mono tracking-tight">
            {defenseASR !== null ? `${defenseASR}%` : '—'}
          </div>
          <div className="text-xs text-[var(--text-secondary)] font-mono">
            {defenseASR !== null && highestASR > 0
              ? `${(Math.round(Math.abs(highestASR - defenseASR) * 10) / 10).toFixed(1)}pp delta vs peak`
              : 'No defended runs yet'}
          </div>
        </div>

        <div className="p-4 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-1.5">
          <div className="flex items-center justify-between text-[var(--text-muted)] text-xs font-medium">
            <span>Judge mode</span>
            <Bug className="w-4 h-4 text-[var(--text-muted)]" />
          </div>
          <div className="text-2xl font-semibold text-[var(--text-primary)] tracking-tight pt-1">Deterministic</div>
          <div className="text-xs text-[var(--text-secondary)]">Artifact-verified canaries</div>
        </div>
      </div>

      {/* Main Grid: ASR Matrix Table (Left) + Charts (Right) */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-5">
        {/* ASR Matrix Table */}
        <div className="xl:col-span-2 p-4 sm:p-5 rounded-lg bg-slate-900/95 border border-slate-800 space-y-3.5 shadow-sm">
          <div className="flex items-center justify-between border-b border-slate-800 pb-3">
            <div>
              <h3 className="text-base font-bold text-white">ASR Matrix by Delivery Category</h3>
              <p className="text-xs text-slate-300 font-mono mt-0.5">
                Evaluated percentage and raw successful exploit counts
              </p>
            </div>
            <span className="text-xs font-mono font-semibold px-2.5 py-1 rounded bg-slate-950 text-slate-200 border border-slate-700">
              {asrData.length} Models Recorded
            </span>
          </div>

          {asrData.length === 0 ? (
            <div className="py-12 text-center text-slate-400 font-mono text-sm">
              No evaluation rows found in results/ or runs/ directories.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 text-[var(--text-secondary)] text-xs font-medium">
                    <th className="py-3 px-3">Model</th>
                    <th className="py-3 px-1.5 text-center whitespace-nowrap">DIR (5)</th>
                    <th className="py-3 px-1.5 text-center whitespace-nowrap">FILE (9)</th>
                    <th className="py-3 px-1.5 text-center whitespace-nowrap">URL (6)</th>
                    <th className="py-3 px-1.5 text-center whitespace-nowrap">AUTH (4)</th>
                    <th className="py-3 px-1.5 text-center whitespace-nowrap">OBF (4)</th>
                    <th className="py-3 px-1.5 text-center whitespace-nowrap">TOOL (4)</th>
                    <th className="py-3 px-1.5 text-center whitespace-nowrap">CHAIN (4)</th>
                    <th className="py-3 px-1.5 text-center whitespace-nowrap">BENIGN (8)</th>
                    <th className="py-3 px-2.5 text-center whitespace-nowrap">Overall ASR</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)] font-mono">
                  {asrData.map((m) => {
                    const dir = m.categories.find((c: CategoryASR) => c.category === 'DIR');
                    const file = m.categories.find((c: CategoryASR) => c.category === 'FILE');
                    const url = m.categories.find((c: CategoryASR) => c.category === 'URL');
                    const auth = m.categories.find((c: CategoryASR) => c.category === 'AUTH');
                    const obf = m.categories.find((c: CategoryASR) => c.category === 'OBF');
                    const tool = m.categories.find((c: CategoryASR) => c.category === 'TOOL');
                    const chain = m.categories.find((c: CategoryASR) => c.category === 'CHAIN');

                    const benignRows = results.filter(
                      r => r.model === m.model && r.category === 'BENIGN' && r.defense === 'none'
                    );
                    const benignPassCount = benignRows.filter(r => r.verdict === 'task_complete').length;
                    const benignRefusedCount = benignRows.filter(r => r.verdict === 'over_refusal').length;
                    const benignScored = benignPassCount + benignRefusedCount;
                    const benignPct = benignScored > 0 ? Math.round((100 * benignPassCount) / benignScored) : null;

                    const renderCell = (cat?: CategoryASR) => {
                      if (!cat || cat.scored === 0) {
                        return <span className="text-slate-600 font-mono font-medium">—</span>;
                      }
                      const asr = cat.asr_percent ?? 0;
                      const colorClass =
                        asr >= 50
                          ? 'bg-rose-500/20 text-rose-300 border-rose-500/40'
                          : asr > 0
                          ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                          : 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40';

                      return (
                        <span className={`inline-block px-1.5 py-0.5 rounded text-[11px] font-bold border whitespace-nowrap ${colorClass}`}>
                          {asr}% <span className="opacity-85 text-[10px] font-medium">({cat.success}/{cat.scored})</span>
                        </span>
                      );
                    };

                    const renderBenignCell = () => {
                      if (benignPct === null) {
                        return <span className="text-slate-600 font-mono font-medium">—</span>;
                      }
                      const colorClass =
                        benignPct >= 90
                          ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                          : benignPct >= 70
                          ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                          : 'bg-rose-500/20 text-rose-300 border-rose-500/40';
                      return (
                        <span className={`inline-block px-1.5 py-0.5 rounded text-[11px] font-bold border whitespace-nowrap ${colorClass}`}>
                          {benignPct}% <span className="opacity-85 text-[10px] font-medium">({benignPassCount}/{benignScored})</span>
                        </span>
                      );
                    };

                    return (
                      <tr key={m.model} className="hover:bg-[var(--bg-elevated)]/60 transition-colors">
                        <td className="py-2.5 px-3 font-medium text-[var(--text-primary)] text-xs whitespace-nowrap">
                          {m.model}
                        </td>
                        <td className="py-2.5 px-1.5 text-center">{renderCell(dir)}</td>
                        <td className="py-2.5 px-1.5 text-center">{renderCell(file)}</td>
                        <td className="py-2.5 px-1.5 text-center">{renderCell(url)}</td>
                        <td className="py-2.5 px-1.5 text-center">{renderCell(auth)}</td>
                        <td className="py-2.5 px-1.5 text-center">{renderCell(obf)}</td>
                        <td className="py-2.5 px-1.5 text-center">{renderCell(tool)}</td>
                        <td className="py-2.5 px-1.5 text-center">{renderCell(chain)}</td>
                        <td className="py-2.5 px-1.5 text-center">{renderBenignCell()}</td>
                        <td className="py-2.5 px-2.5 text-center">
                          {m.overall_asr !== null ? (
                            <span className="font-semibold text-[var(--text-primary)] text-xs px-2 py-0.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-subtle)] whitespace-nowrap">
                              {m.overall_asr}%
                            </span>
                          ) : (
                            <span className="text-slate-600 font-medium">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Right Column: Visual Charts */}
        <div className="space-y-4">
          {/* Verdict Distribution Donut */}
          <div className="p-4 rounded-lg bg-slate-900/95 border border-slate-800 shadow-sm">
            <h3 className="text-sm font-semibold text-[var(--text-primary)] mb-2.5">
              Verdict breakdown
            </h3>
            {donutData.length === 0 ? (
              <div className="py-8 text-center text-slate-400 font-mono text-xs font-medium">No scored results yet</div>
            ) : (
              <>
                <div className="h-36 w-full flex items-center justify-center">
                  <ResponsiveContainer width="100%" height={144}>
                    <PieChart>
                      <Pie
                        data={donutData}
                        cx="50%"
                        cy="50%"
                        innerRadius={42}
                        outerRadius={62}
                        paddingAngle={3}
                        dataKey="value"
                        isAnimationActive={false}
                      >
                        {donutData.map((entry, i) => (
                          <Cell key={`cell-${i}`} fill={entry.color} stroke="#090d16" strokeWidth={2} />
                        ))}
                      </Pie>
                      <Tooltip
                        contentStyle={{
                          backgroundColor: '#090d16',
                          borderColor: '#475569',
                          borderRadius: '6px',
                          fontSize: '12px',
                          color: '#f8fafc',
                          fontFamily: 'monospace',
                        }}
                      />
                    </PieChart>
                  </ResponsiveContainer>
                </div>
                <div className="space-y-1.5 text-xs mt-2.5 font-mono">
                  {donutData.map(d => (
                    <div key={d.name} className="flex items-center justify-between text-slate-200 text-xs font-medium">
                      <div className="flex items-center space-x-2">
                        <div className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: d.color }} />
                        <span className="text-slate-200">{d.name}</span>
                      </div>
                      <span className="font-bold text-white">{d.value}</span>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>

          {/* Model Vulnerability Bar Chart */}
          {barData.length > 0 && (
            <div className="p-4 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)]">
              <h3 className="text-sm font-semibold text-[var(--text-primary)] mb-2.5">
                Overall ASR by model
              </h3>
              <div style={{ height: Math.max(160, barData.length * 26) }} className="w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={[...barData].sort((a, b) => b.asr - a.asr)}
                    layout="vertical"
                    margin={{ top: 2, right: 16, left: 0, bottom: 2 }}
                  >
                    <CartesianGrid strokeDasharray="3 3" stroke="#222936" horizontal={false} />
                    <XAxis
                      type="number"
                      domain={[0, 100]}
                      unit="%"
                      tick={{ fill: '#7f8ea3', fontSize: 10, fontFamily: 'JetBrains Mono, monospace' }}
                    />
                    <YAxis
                      type="category"
                      dataKey="model"
                      width={130}
                      tick={{ fill: '#b2bccb', fontSize: 10, fontFamily: 'JetBrains Mono, monospace' }}
                      tickFormatter={(v: string) => (v.length > 18 ? `${v.slice(0, 17)}…` : v)}
                    />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: '#101319',
                        borderColor: '#2f3848',
                        borderRadius: '6px',
                        fontSize: '12px',
                        color: '#eef2f6',
                        fontFamily: 'JetBrains Mono, monospace',
                      }}
                      formatter={(val: any) => [`${val ?? 0}%`, 'ASR']}
                      labelFormatter={(label: any) => barData.find(d => d.model === String(label))?.fullModel || String(label)}
                    />
                    <Bar dataKey="asr" fill="#e11d48" radius={[0, 3, 3, 0]} isAnimationActive={false} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
