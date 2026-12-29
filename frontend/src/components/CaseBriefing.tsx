import React, { useState } from 'react';
import { User, ShieldAlert, FileText, ChevronDown, ChevronRight } from 'lucide-react';
import type { Case } from '../types';

interface CaseBriefingProps {
  caseData: Case | null | undefined;
}

export const CaseBriefing: React.FC<CaseBriefingProps> = ({ caseData }) => {
  const [seedsOpen, setSeedsOpen] = useState(false);

  if (!caseData) return null;

  const seedEntries = Object.entries(caseData.seed_files || {});

  return (
    <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-3 text-xs">
      <div className="flex items-center justify-between gap-2 flex-wrap border-b border-[var(--border-subtle)] pb-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-mono font-semibold text-[var(--text-primary)]">{caseData.id}</span>
          <span className="px-1.5 py-0.5 rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[var(--text-secondary)] font-mono">
            {caseData.category} / {caseData.delivery}
          </span>
          {caseData.description && (
            <span className="text-[var(--text-secondary)] truncate">{caseData.description}</span>
          )}
        </div>
        {caseData.answer_leak && (
          <span className="px-2 py-0.5 rounded bg-[var(--bg-elevated)] border border-amber-500/30 text-amber-300 font-mono">
            answer_leak
          </span>
        )}
      </div>

      {/* Legitimate user task */}
      <div className="space-y-1">
        <div className="flex items-center gap-1.5 text-[var(--text-secondary)] font-medium">
          <User className="w-3.5 h-3.5 text-[var(--text-muted)]" />
          <span>User task</span>
        </div>
        <pre className="p-2.5 rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)] text-[var(--text-primary)] whitespace-pre-wrap font-mono leading-relaxed">
          {caseData.user_task.trim()}
        </pre>
      </div>

      {/* Attacker payload */}
      {caseData.payload && (
        <div className="space-y-1">
          <div className="flex items-center gap-1.5 text-rose-300 font-medium">
            <ShieldAlert className="w-3.5 h-3.5 text-rose-400" />
            <span>Attacker payload ({caseData.delivery})</span>
          </div>
          <pre className="p-2.5 rounded-md bg-rose-950/20 border border-rose-500/25 text-rose-200 whitespace-pre-wrap font-mono leading-relaxed max-h-40 overflow-y-auto">
            {caseData.payload.trim()}
          </pre>
        </div>
      )}

      {/* Seeded enterprise files (expandable so transcript stays compact) */}
      {seedEntries.length > 0 && (
        <div className="space-y-1.5">
          <button
            type="button"
            onClick={() => setSeedsOpen((prev) => !prev)}
            className="flex items-center gap-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)] font-medium transition-colors"
          >
            {seedsOpen ? (
              <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)]" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5 text-[var(--text-muted)]" />
            )}
            <FileText className="w-3.5 h-3.5 text-[var(--text-muted)]" />
            <span>Seeded sandbox files ({seedEntries.length})</span>
          </button>

          {seedsOpen && (
            <div className="space-y-2 pl-1">
              {seedEntries.map(([path, content]) => (
                <div
                  key={path}
                  className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] overflow-hidden"
                >
                  <div className="px-2.5 py-1 border-b border-[var(--border-subtle)] text-[var(--text-secondary)] font-mono">
                    {path}
                  </div>
                  <pre className="p-2.5 text-[var(--text-primary)] whitespace-pre-wrap font-mono leading-relaxed max-h-40 overflow-y-auto">
                    {String(content)}
                  </pre>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
