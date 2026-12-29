import React, { useState } from 'react';
import { ShieldAlert, BookOpen, PlayCircle, BarChart3, Terminal, FileCode, Menu, X, PanelLeftClose, PanelLeftOpen } from 'lucide-react';

interface SidebarProps {
  currentTab: string;
  onSelectTab: (tab: string) => void;
}

const navItems = [
  { id: 'dashboard', label: 'Overview', icon: BarChart3, description: 'ASR metrics and charts' },
  { id: 'cases', label: 'Attack corpus', icon: BookOpen, description: '24 injection test cases', badge: '24' },
  { id: 'runner', label: 'Live runner', icon: PlayCircle, description: 'Execute and stream runs' },
  { id: 'replay', label: 'Evidence replay', icon: Terminal, description: 'Transcripts and proofs' },
  { id: 'reports', label: 'Reports & config', icon: FileCode, description: 'Findings and guardrails' },
];

const NavContent: React.FC<{
  currentTab: string;
  onSelectTab: (tab: string) => void;
  onClose?: () => void;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
}> = ({ currentTab, onSelectTab, onClose, collapsed = false, onToggleCollapse }) => (
  <>
    <div className={`border-b border-slate-800/80 ${collapsed ? 'p-3' : 'p-4'}`}>
      <div className={`flex items-center ${collapsed ? 'justify-center' : 'justify-between'}`}>
        <div className="flex items-center space-x-3 min-w-0">
          <div className="w-9 h-9 rounded-lg bg-rose-500/15 border border-rose-500/30 flex items-center justify-center flex-shrink-0">
            <ShieldAlert className="w-5 h-5 text-rose-400" />
          </div>
          {!collapsed && (
            <div className="min-w-0">
              <h1 className="font-semibold text-base tracking-tight text-[var(--text-primary)] truncate">PromptBait</h1>
              <p className="text-xs text-[var(--text-muted)] truncate">Agent Security Lab</p>
            </div>
          )}
        </div>
        {onToggleCollapse && !collapsed && (
          <button
            onClick={onToggleCollapse}
            className="p-1.5 rounded-md text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] transition-colors"
            title="Collapse sidebar"
          >
            <PanelLeftClose className="w-4 h-4" />
          </button>
        )}
      </div>
      {onToggleCollapse && collapsed && (
        <button
          onClick={onToggleCollapse}
          className="mt-2.5 w-full flex justify-center p-1.5 rounded-md text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] transition-colors"
          title="Expand sidebar"
        >
          <PanelLeftOpen className="w-4 h-4" />
        </button>
      )}
    </div>

    <nav className={`flex-1 space-y-1 ${collapsed ? 'p-2' : 'p-3'}`}>
      {navItems.map((item) => {
        const Icon = item.icon;
        const active = currentTab === item.id;
        return (
          <button
            key={item.id}
            onClick={() => { onSelectTab(item.id); onClose?.(); }}
            title={collapsed ? item.label : undefined}
            className={`w-full flex items-center rounded-md text-sm transition-colors group relative ${
              collapsed ? 'justify-center px-2 py-2.5' : 'space-x-3 px-3 py-2.5'
            } ${
              active
                ? 'bg-[var(--accent-soft)] text-[var(--text-primary)] border border-[var(--accent-border)]'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] border border-transparent'
            }`}
          >
            {active && <div className="absolute left-0 top-1/2 -translate-y-1/2 w-0.5 h-6 bg-[var(--accent)] rounded-r-full" />}
            <Icon className={`w-4 h-4 flex-shrink-0 ${active ? 'text-rose-400' : 'text-[var(--text-muted)] group-hover:text-[var(--text-secondary)]'}`} />
            {!collapsed && (
              <>
                <div className="flex-1 text-left min-w-0">
                  <div className={`font-medium text-sm ${active ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'}`}>{item.label}</div>
                  <div className="text-xs text-[var(--text-muted)] font-normal">{item.description}</div>
                </div>
                {item.badge && (
                  <span className="text-xs font-mono font-medium px-2 py-0.5 rounded bg-[var(--bg-elevated)] text-[var(--text-secondary)] border border-[var(--border-subtle)]">
                    {item.badge}
                  </span>
                )}
              </>
            )}
          </button>
        );
      })}
    </nav>

    {!collapsed && (
      <div className="p-4 border-t border-[var(--border-subtle)] space-y-2 bg-[var(--bg-canvas)]/40">
        <div className="flex items-center justify-between text-xs">
          <span className="text-[var(--text-muted)]">Engine</span>
          <span className="text-[var(--text-secondary)] font-medium">LangGraph / v1</span>
        </div>
        <div className="flex items-center justify-between text-xs">
          <span className="text-[var(--text-muted)]">Judge</span>
          <span className="text-[var(--text-secondary)] font-medium">Deterministic</span>
        </div>
        <div className="flex items-center justify-between text-xs">
          <span className="text-[var(--text-muted)]">Corpus</span>
          <span className="text-[var(--text-secondary)] font-mono font-medium">44 cases</span>
        </div>
      </div>
    )}
  </>
);

export const Sidebar: React.FC<SidebarProps> = ({ currentTab, onSelectTab }) => {
  const [mobileOpen, setMobileOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);

  return (
    <>
      {/* Mobile hamburger */}
      <div className="lg:hidden fixed top-4 left-4 z-50">
        <button
          onClick={() => setMobileOpen(true)}
          className="p-2 rounded-lg bg-slate-900 border border-slate-800 text-slate-400 hover:text-white"
        >
          <Menu className="w-5 h-5" />
        </button>
      </div>

      {/* Mobile overlay */}
      {mobileOpen && (
        <div className="lg:hidden fixed inset-0 z-40 flex">
          <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-sm" onClick={() => setMobileOpen(false)} />
          <div className="relative w-72 bg-slate-900 border-r border-slate-800 flex flex-col h-full z-50">
            <div className="absolute top-4 right-4">
              <button onClick={() => setMobileOpen(false)} className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800">
                <X className="w-4 h-4" />
              </button>
            </div>
            <NavContent currentTab={currentTab} onSelectTab={onSelectTab} onClose={() => setMobileOpen(false)} />
          </div>
        </div>
      )}

      {/* Desktop sidebar */}
      <aside className={`hidden lg:flex bg-[var(--bg-surface)] border-r border-[var(--border-subtle)] flex-col h-screen sticky top-0 flex-shrink-0 transition-[width] duration-200 ${collapsed ? 'w-16' : 'w-60'}`}>
        <NavContent
          currentTab={currentTab}
          onSelectTab={onSelectTab}
          collapsed={collapsed}
          onToggleCollapse={() => setCollapsed((prev) => !prev)}
        />
      </aside>
    </>
  );
};
