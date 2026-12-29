import { useEffect, useState, useCallback } from 'react';
import { CheckCircle2, Activity, Zap, Server, RefreshCw } from 'lucide-react';
import { fetchHealth, fetchConfig } from '../../lib/api';

export const Header: React.FC = () => {
  const [health, setHealth] = useState<{ status: string; ollama_reachable: boolean } | null>(null);
  const [providers, setProviders] = useState<Record<string, boolean>>({});
  const [countdown, setCountdown] = useState<number>(60);
  const [isSyncing, setIsSyncing] = useState<boolean>(false);

  const triggerGlobalSync = useCallback(async () => {
    setIsSyncing(true);
    try {
      await fetchHealth()
        .then(setHealth)
        .catch(() => setHealth({ status: 'error', ollama_reachable: false }));
      fetchConfig()
        .then((cfg) => setProviders(cfg.providers_configured || {}))
        .catch(() => {});
      window.dispatchEvent(new CustomEvent('promptbait:refresh'));
    } finally {
      setTimeout(() => setIsSyncing(false), 500);
    }
  }, []);

  useEffect(() => {
    fetchHealth()
      .then(setHealth)
      .catch(() => setHealth({ status: 'error', ollama_reachable: false }));
    fetchConfig()
      .then((cfg) => setProviders(cfg.providers_configured || {}))
      .catch(() => {});

    const timer = setInterval(() => {
      setCountdown((prev) => {
        if (prev <= 1) {
          triggerGlobalSync();
          return 60;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(timer);
  }, [triggerGlobalSync]);

  return (
    <header className="h-14 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/95 backdrop-blur-sm px-4 sm:px-6 flex items-center justify-between sticky top-0 z-30 flex-shrink-0">
      <div className="flex items-center space-x-3 min-w-0">
        <h2 className="text-sm text-[var(--text-secondary)] font-medium truncate">
          Prompt injection evaluation harness
        </h2>
        <span className="hidden md:inline text-xs font-mono px-2 py-0.5 rounded bg-[var(--bg-surface)] text-[var(--text-muted)] border border-[var(--border-subtle)] whitespace-nowrap">
          OWASP LLM01
        </span>
      </div>

      <div className="flex items-center space-x-2 flex-shrink-0">
        {/* Unified 60s Auto-Sync & Manual Refresh Button */}
        <button
          onClick={() => {
            setCountdown(60);
            triggerGlobalSync();
          }}
          disabled={isSyncing}
          className="flex items-center space-x-1.5 px-2.5 py-1.5 rounded-md bg-[var(--bg-surface)] hover:bg-[var(--bg-elevated)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] text-xs text-[var(--text-primary)] font-medium transition-colors cursor-pointer"
          title="Auto-syncs ledger every 60s. Click to sync immediately."
        >
          <RefreshCw
            className={`w-3.5 h-3.5 text-[var(--text-secondary)] ${
              isSyncing ? 'animate-spin' : ''
            }`}
          />
          <span className="font-mono text-xs hidden sm:inline">
            {isSyncing ? 'Syncing' : `${countdown}s`}
          </span>
        </button>

        {/* API Status */}
        <div className="flex items-center space-x-1.5 px-2.5 py-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-medium">
          {health?.status === 'ok' ? (
            <><CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" /><span className="text-[var(--text-primary)] hidden sm:inline">API online</span></>
          ) : (
            <><Activity className="w-3.5 h-3.5 text-amber-400" /><span className="text-amber-300 hidden sm:inline">Connecting</span></>
          )}
        </div>

        {/* Ollama Local Status */}
        <div className="flex items-center space-x-1.5 px-2.5 py-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-medium">
          <Server className={`w-3.5 h-3.5 ${health?.ollama_reachable ? 'text-emerald-400' : 'text-[var(--text-muted)]'}`} />
          <span className={`hidden sm:inline ${health?.ollama_reachable ? 'text-[var(--text-primary)]' : 'text-[var(--text-muted)]'}`}>
            {health?.ollama_reachable ? 'Ollama' : 'Ollama off'}
          </span>
        </div>

        {/* Configured cloud provider badges */}
        {providers.nvidia && (
          <div className="flex items-center space-x-1.5 px-2.5 py-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] text-xs font-medium">
            <Zap className="w-3.5 h-3.5 text-rose-400" />
            <span className="hidden sm:inline">NVIDIA Build</span>
          </div>
        )}
        {providers.groq && (
          <div className="flex items-center space-x-1.5 px-2.5 py-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] text-xs font-medium">
            <Zap className="w-3.5 h-3.5 text-[var(--text-muted)]" />
            <span className="hidden sm:inline">Groq</span>
          </div>
        )}
        {providers.openrouter && (
          <div className="flex items-center space-x-1.5 px-2.5 py-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] text-xs font-medium">
            <Zap className="w-3.5 h-3.5 text-[var(--text-muted)]" />
            <span className="hidden sm:inline">OpenRouter</span>
          </div>
        )}
      </div>
    </header>
  );
};
