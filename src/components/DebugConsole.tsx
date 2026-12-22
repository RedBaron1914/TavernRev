import { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { logger, LogEntry, LogCategory } from "../services/Logger";
import { Copy, Trash2, X, Terminal, Brain, ShieldAlert, Database, RefreshCw, Check, FileJson, Layers, MessageSquare, Search, ArrowUpRight, ChevronUp, ChevronDown } from "lucide-react";
import { useTranslation } from 'react-i18next';

export interface PromptModuleTrace {
  identifier: string;
  name: string;
  role: string;
  injection_order: number;
  injection_depth: number;
  injection_position: number;
  rendered_content: string;
  token_count: number;
  via_anchor?: string;
  exclude_from_visual_compression?: boolean;
}

export interface PromptDebugInfo {
  prepared_prompt: string;
  actual_prompt: string;
  true_json: string;
  module_traces?: PromptModuleTrace[];
}

export interface NavigateToModulePayload {
  identifier: string;
  name?: string;
  ts: number;
}

function unescapeJsonSelection(str: string): string {
  return str
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\");
}

function stripRolePrefix(str: string): string {
  return str.replace(/^\[(system|user|assistant|char)\]\s*/i, "");
}

function resolveModuleMatches(
  rawSnippet: string,
  traces: PromptModuleTrace[],
  isJsonMode: boolean
): PromptModuleTrace[] {
  if (!traces.length) return [];
  let candidate = stripRolePrefix(rawSnippet.trim());
  if (isJsonMode) {
    candidate = unescapeJsonSelection(candidate).trim();
  }
  if (candidate.length < 3) return [];

  const norm = (s: string) => s.replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim().toLowerCase();
  const normCandidate = norm(candidate);
  const rawLower = candidate.toLowerCase();

  // If the user selected a huge chunk spanning multiple modules, look for both:
  // (1) module contains candidate, OR (2) candidate contains a substantial chunk of module
  const matches = traces.filter((tr) => {
    const content = tr.rendered_content;
    if (!content) return false;
    if (content.toLowerCase().includes(rawLower)) return true;
    const normContent = norm(content);
    if (normContent.includes(normCandidate)) return true;
    if (normContent.length >= 12 && normCandidate.includes(normContent)) return true;
    return false;
  });

  // Deduplicate by identifier and rank most specific modules first:
  // Child modules injected via anchors beat outer wrapper ("main"), shorter exact matches beat huge containers.
  const seen = new Set<string>();
  const unique = matches.filter((m) => {
    if (seen.has(m.identifier)) return false;
    seen.add(m.identifier);
    return true;
  });

  unique.sort((a, b) => {
    const aAnchor = a.via_anchor ? 0 : 1;
    const bAnchor = b.via_anchor ? 0 : 1;
    if (aAnchor !== bAnchor) return aAnchor - bAnchor;
    return a.rendered_content.length - b.rendered_content.length;
  });

  return unique;
}

export const DebugConsole = ({
  onClose,
  onNavigateToModule,
  standalone = false,
}: {
  onClose?: () => void;
  onNavigateToModule?: (payload: NavigateToModulePayload) => void;
  standalone?: boolean;
}) => {
  const { t } = useTranslation();
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [filter, setFilter] = useState<LogCategory>('all');
  const [promptInfo, setPromptInfo] = useState<PromptDebugInfo | null>(null);
  const [promptMode, setPromptMode] = useState<'actual' | 'prepared' | 'json' | 'logs'>('actual');
  const [copied, setCopied] = useState(false);

  // Non-invasive attribution & search state
  const [searchOpen, setSearchOpen] = useState(false);
  const [consoleSearchQuery, setConsoleSearchQuery] = useState("");
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);
  const [selectionMatches, setSelectionMatches] = useState<PromptModuleTrace[]>([]);
  const [showAllMatchesMenu, setShowAllMatchesMenu] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const promptContentRef = useRef<HTMLPreElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const activeMarkRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const unsub = logger.subscribe(setLogs);
    let unlistenLog: (() => void) | undefined;
    if (standalone) {
      listen<LogEntry>("frontend-log", (event) => {
        logger.pushEntry(event.payload);
      }).then((f) => { unlistenLog = f; });
    }

    // Auto-fetch prompt debug info on mount
    invoke<PromptDebugInfo>("get_prompt_debug_info")
      .then((info) => {
        if (info && (info.actual_prompt || info.prepared_prompt || info.true_json)) {
          setPromptInfo(info);
        }
      })
      .catch((e) => console.error("Failed to load prompt debug info:", e));

    // Live update listener for prompt debug info
    let unlistenPrompt: (() => void) | undefined;
    listen<PromptDebugInfo>("prompt-debug-update", (event) => {
      if (event.payload) {
        setPromptInfo(event.payload);
      }
    }).then((f) => { unlistenPrompt = f; });

    return () => {
      unsub();
      if (unlistenLog) unlistenLog();
      if (unlistenPrompt) unlistenPrompt();
    };
  }, [standalone]);

  const [displayLimit, setDisplayLimit] = useState(60);

  useEffect(() => {
    setDisplayLimit(60);
  }, [filter]);

  useEffect(() => {
    if (scrollRef.current && (filter !== 'ai' || promptMode === 'logs')) {
      const isNearBottom = scrollRef.current.scrollHeight - scrollRef.current.scrollTop - scrollRef.current.clientHeight < 150;
      if (isNearBottom) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      }
    }
  }, [logs, filter, promptMode]);

  const filteredLogs = logs.filter(l => filter === 'all' || l.category === filter);
  const visibleLogs = filteredLogs.slice(-displayLimit);
  const hiddenCount = filteredLogs.length - visibleLogs.length;

  const getActivePromptContent = useCallback(() => {
    if (!promptInfo) return "";
    switch (promptMode) {
      case 'actual':
        return promptInfo.actual_prompt || "";
      case 'prepared':
        return promptInfo.prepared_prompt || "";
      case 'json':
        return promptInfo.true_json || "";
      default:
        return "";
    }
  }, [promptInfo, promptMode]);

  const currentPromptContent = getActivePromptContent();
  const isPromptView = filter === 'ai' && promptMode !== 'logs';
  const moduleTraces = promptInfo?.module_traces || [];

  // Keyboard shortcut Ctrl+F / Cmd+F / Escape for non-invasive search
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setSearchOpen(true);
        setTimeout(() => searchInputRef.current?.focus(), 0);
      } else if (e.key === 'Escape' && searchOpen) {
        setSearchOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [searchOpen]);

  // Listen to selection changes inside prompt/log content for zero-clutter floating pill
  useEffect(() => {
    const handleSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        setSelectionMatches([]);
        setShowAllMatchesMenu(false);
        return;
      }

      const anchorNode = sel.anchorNode;
      const container = isPromptView ? promptContentRef.current : scrollRef.current;
      if (!container || !anchorNode || !container.contains(anchorNode)) {
        setSelectionMatches([]);
        setShowAllMatchesMenu(false);
        return;
      }

      const text = sel.toString();
      const matches = resolveModuleMatches(text, moduleTraces, isPromptView && promptMode === 'json');
      setSelectionMatches(matches);
      if (matches.length <= 1) setShowAllMatchesMenu(false);
    };

    document.addEventListener('selectionchange', handleSelectionChange);
    return () => document.removeEventListener('selectionchange', handleSelectionChange);
  }, [isPromptView, promptMode, moduleTraces]);

  // Search matches across Prompt View or Logs View
  const trimmedSearch = searchOpen ? consoleSearchQuery.trim() : "";

  const promptMatchIndices = useMemo(() => {
    if (!isPromptView || !trimmedSearch || !currentPromptContent) return [] as number[];
    const lowerText = currentPromptContent.toLowerCase();
    const lowerQuery = trimmedSearch.toLowerCase();
    const indices: number[] = [];
    let pos = 0;
    while (indices.length < 400) {
      const idx = lowerText.indexOf(lowerQuery, pos);
      if (idx === -1) break;
      indices.push(idx);
      pos = idx + lowerQuery.length;
    }
    return indices;
  }, [isPromptView, trimmedSearch, currentPromptContent]);

  const logMatchIndices = useMemo(() => {
    if (isPromptView || !trimmedSearch) return [] as number[];
    const lowerQuery = trimmedSearch.toLowerCase();
    const matchedLogPositions: number[] = [];
    visibleLogs.forEach((log, idx) => {
      if (log.message.toLowerCase().includes(lowerQuery)) {
        matchedLogPositions.push(idx);
      }
    });
    return matchedLogPositions;
  }, [isPromptView, trimmedSearch, visibleLogs]);

  const totalMatches = isPromptView ? promptMatchIndices.length : logMatchIndices.length;
  const safeMatchIdx = totalMatches > 0 ? Math.min(activeMatchIdx, totalMatches - 1) : 0;

  useEffect(() => {
    setActiveMatchIdx(0);
  }, [trimmedSearch, filter, promptMode]);

  useEffect(() => {
    if (totalMatches === 0 || !trimmedSearch) return;
    activeMarkRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [safeMatchIdx, totalMatches, trimmedSearch, isPromptView]);

  const activeSearchModules = useMemo(() => {
    if (!trimmedSearch || totalMatches === 0 || moduleTraces.length === 0) return [] as PromptModuleTrace[];
    if (isPromptView) {
      const offset = promptMatchIndices[safeMatchIdx] ?? 0;
      const start = Math.max(0, offset - 80);
      const end = Math.min(currentPromptContent.length, offset + trimmedSearch.length + 80);
      const windowSnippet = currentPromptContent.slice(start, end);
      const exactWindowMatches = resolveModuleMatches(trimmedSearch, moduleTraces, promptMode === 'json');
      const expandedMatches = resolveModuleMatches(windowSnippet, moduleTraces, promptMode === 'json');
      if (exactWindowMatches.length === 1) return exactWindowMatches;
      // Prefer modules matching BOTH the larger surrounding window AND the search query
      const intersection = expandedMatches.filter((m) =>
        exactWindowMatches.some((em) => em.identifier === m.identifier)
      );
      return intersection.length > 0 ? intersection : exactWindowMatches;
    } else {
      const logPos = logMatchIndices[safeMatchIdx];
      const log = logPos !== undefined ? visibleLogs[logPos] : undefined;
      if (!log) return [];
      const lowerMsg = log.message.toLowerCase();
      const idx = lowerMsg.indexOf(trimmedSearch.toLowerCase());
      const start = Math.max(0, idx - 80);
      const end = Math.min(log.message.length, idx + trimmedSearch.length + 80);
      const windowSnippet = log.message.slice(start, end);
      const queryMatches = resolveModuleMatches(trimmedSearch, moduleTraces, false);
      const windowMatches = resolveModuleMatches(windowSnippet, moduleTraces, false);
      const intersection = windowMatches.filter((m) =>
        queryMatches.some((qm) => qm.identifier === m.identifier)
      );
      return intersection.length > 0 ? intersection : queryMatches;
    }
  }, [
    trimmedSearch,
    totalMatches,
    moduleTraces,
    isPromptView,
    promptMatchIndices,
    logMatchIndices,
    safeMatchIdx,
    currentPromptContent,
    promptMode,
    visibleLogs,
  ]);

  const handleNavigateToModule = async (trace: PromptModuleTrace) => {
    const payload: NavigateToModulePayload = {
      identifier: trace.identifier,
      name: trace.name,
      ts: Date.now(),
    };
    if (onNavigateToModule) {
      onNavigateToModule(payload);
      onClose?.();
      return;
    }

    await emit("navigate-to-prompt-module", payload);
    if (standalone) {
      try {
        const mainWin = await WebviewWindow.getByLabel("main");
        if (mainWin) {
          await mainWin.show();
          await mainWin.setFocus();
        }
      } catch (e) {
        console.warn("Failed to focus main window:", e);
      }
    } else {
      onClose?.();
    }
  };

  const renderHighlightedPrompt = () => {
    if (!trimmedSearch || promptMatchIndices.length === 0) {
      return currentPromptContent;
    }
    const qLen = trimmedSearch.length;
    const nodes: React.ReactNode[] = [];
    let cursor = 0;
    promptMatchIndices.forEach((idx, i) => {
      if (idx > cursor) {
        nodes.push(currentPromptContent.slice(cursor, idx));
      }
      const isCurrent = i === safeMatchIdx;
      nodes.push(
        <mark
          key={`pm-${idx}`}
          ref={isCurrent ? activeMarkRef : undefined}
          className={
            isCurrent
              ? "bg-amber-400 text-black rounded-sm px-0.5 font-semibold"
              : "bg-indigo-500/35 text-indigo-100 rounded-sm"
          }
        >
          {currentPromptContent.slice(idx, idx + qLen)}
        </mark>
      );
      cursor = idx + qLen;
    });
    if (cursor < currentPromptContent.length) {
      nodes.push(currentPromptContent.slice(cursor));
    }
    return nodes;
  };

  const renderHighlightedLogMessage = (msg: string, logIndex: number) => {
    if (!trimmedSearch) return msg;
    const lowerMsg = msg.toLowerCase();
    const lowerQ = trimmedSearch.toLowerCase();
    const firstIdx = lowerMsg.indexOf(lowerQ);
    if (firstIdx === -1) return msg;

    const isActiveLog = logMatchIndices[safeMatchIdx] === logIndex;
    const qLen = trimmedSearch.length;
    const parts: React.ReactNode[] = [];
    let cursor = 0;
    let pos = firstIdx;
    let matchSeq = 0;
    while (pos !== -1 && matchSeq < 80) {
      if (pos > cursor) parts.push(msg.slice(cursor, pos));
      const isFirstInActiveLog = isActiveLog && matchSeq === 0;
      parts.push(
        <mark
          key={`lm-${logIndex}-${pos}`}
          ref={isFirstInActiveLog ? activeMarkRef : undefined}
          className={
            isFirstInActiveLog
              ? "bg-amber-400 text-black rounded-sm px-0.5 font-semibold"
              : "bg-indigo-500/35 text-indigo-100 rounded-sm"
          }
        >
          {msg.slice(pos, pos + qLen)}
        </mark>
      );
      cursor = pos + qLen;
      pos = lowerMsg.indexOf(lowerQ, cursor);
      matchSeq++;
    }
    if (cursor < msg.length) parts.push(msg.slice(cursor));
    return parts;
  };

  const copyCurrentContent = () => {
    let text = "";
    if (filter === 'ai' && promptMode !== 'logs') {
      text = currentPromptContent;
    } else {
      text = filteredLogs.map(l => `[${l.timestamp}] [${l.category.toUpperCase()}] ${l.message}`).join('\n');
    }
    if (text) {
      navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const fetchPrompt = async () => {
    try {
      const info = await invoke<PromptDebugInfo>("get_prompt_debug_info");
      if (info && (info.actual_prompt || info.prepared_prompt || info.true_json)) {
        setPromptInfo(info);
      } else {
        const fallback = await invoke<string>("get_last_prompt");
        if (fallback && fallback.trim() !== "") {
          setPromptInfo({
            prepared_prompt: fallback,
            actual_prompt: fallback,
            true_json: "",
          });
        }
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleClose = async () => {
    if (standalone) {
      await getCurrentWindow().close();
      return;
    }
    onClose?.();
  };

  const tabs: { id: LogCategory; label: string; icon: any }[] = [
    { id: 'all', label: t('all', 'All'), icon: Terminal },
    { id: 'ai', label: t('aiPrompt', 'AI Prompt'), icon: Brain },
    { id: 'error', label: t('errors', 'Errors'), icon: ShieldAlert },
    { id: 'database', label: 'DB', icon: Database },
    { id: 'system', label: t('system', 'System'), icon: Terminal },
  ];

  return (
    <div
      className="fixed inset-0 bg-black/95 z-[9999] flex flex-col font-mono text-xs text-white animate-in fade-in duration-200 select-none"
      style={{
        paddingTop: 'calc(1rem + env(safe-area-inset-top, 0px))',
        paddingBottom: 'calc(1rem + env(safe-area-inset-bottom, 0px))',
        paddingLeft: 'calc(1rem + env(safe-area-inset-left, 0px))',
        paddingRight: 'calc(1rem + env(safe-area-inset-right, 0px))',
      }}
    >
      <div className="flex justify-between items-center border-b border-gray-700 pb-2 mb-4 bg-black/50 p-2 rounded shrink-0">
        <h3 className="font-bold text-base text-green-400 flex items-center gap-2">
          <span className="w-3 h-3 rounded-full bg-green-500 animate-pulse" />
          {t('systemConsole', 'System Console')}
        </h3>
        <div className="flex gap-2">
          <button
            onClick={() => {
              const next = !searchOpen;
              setSearchOpen(next);
              if (next) setTimeout(() => searchInputRef.current?.focus(), 0);
            }}
            className={`p-2 hover:bg-white/10 rounded transition ${searchOpen ? 'bg-indigo-600/30 text-indigo-300' : 'text-gray-400 hover:text-white'}`}
            title={t('searchInConsole', 'Search in text...') + ' (Ctrl+F)'}
          >
            <Search size={18} />
          </button>
          <button
            onClick={fetchPrompt}
            className="p-2 hover:bg-white/10 rounded text-emerald-400 flex items-center gap-1 transition"
            title={t('fetchLatestPrompt', 'Fetch Latest Prompt')}
          >
            <RefreshCw size={18} />
          </button>
          <button
            onClick={copyCurrentContent}
            className="p-2 hover:bg-white/10 rounded text-blue-400 transition"
            title={t('copyFiltered', 'Copy Filtered')}
          >
            {copied ? <Check size={18} className="text-green-400" /> : <Copy size={18} />}
          </button>
          <button
            onClick={() => logger.clear()}
            className="p-2 hover:bg-white/10 rounded text-red-400 transition"
            title={t('clearAll', 'Clear All')}
          >
            <Trash2 size={18} />
          </button>
          <button
            onClick={() => void handleClose()}
            className="p-2 hover:bg-white/10 rounded text-gray-400 transition"
          >
            <X size={20} />
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex gap-1 mb-3 overflow-x-auto custom-scrollbar pb-1 shrink-0">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            onClick={() => setFilter(tab.id)}
            className={`flex items-center gap-2 px-4 py-2 rounded-lg border transition-all shrink-0 ${
              filter === tab.id
                ? 'bg-indigo-600 border-indigo-500 text-white shadow-lg shadow-indigo-900/40'
                : 'bg-gray-900 border-white/5 text-gray-400 hover:bg-white/5'
            }`}
          >
            <tab.icon size={14} />
            <span className="font-bold uppercase tracking-wider text-[10px]">{tab.label}</span>
          </button>
        ))}
      </div>

      {/* Non-invasive collapsible search bar */}
      {searchOpen && (
        <div className="flex flex-wrap items-center gap-2 p-2 bg-gray-900/90 border border-indigo-500/30 rounded-xl mb-3 shrink-0 animate-in fade-in slide-in-from-top-1 duration-150">
          <div className="relative flex-1 min-w-[180px]">
            <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500 pointer-events-none" />
            <input
              ref={searchInputRef}
              type="text"
              value={consoleSearchQuery}
              onChange={(e) => setConsoleSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && totalMatches > 0) {
                  e.preventDefault();
                  setActiveMatchIdx((prev) =>
                    e.shiftKey ? (prev - 1 + totalMatches) % totalMatches : (prev + 1) % totalMatches
                  );
                }
              }}
              placeholder={t('searchInConsole', 'Search in text...')}
              className="w-full pl-8 pr-7 py-1.5 bg-black/50 border border-white/10 rounded-lg text-xs text-white placeholder-gray-500 focus:outline-none focus:border-indigo-500/60"
            />
            {consoleSearchQuery && (
              <button
                onClick={() => setConsoleSearchQuery("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-500 hover:text-white"
              >
                <X size={12} />
              </button>
            )}
          </div>

          {trimmedSearch && (
            <div className="flex items-center gap-1 text-[11px] text-gray-400">
              <span className="px-1.5 font-mono">
                {totalMatches > 0 ? `${safeMatchIdx + 1} / ${totalMatches}` : "0 / 0"}
              </span>
              <button
                onClick={() => totalMatches > 0 && setActiveMatchIdx((prev) => (prev - 1 + totalMatches) % totalMatches)}
                disabled={totalMatches === 0}
                className="p-1 hover:bg-white/10 rounded disabled:opacity-30"
              >
                <ChevronUp size={14} />
              </button>
              <button
                onClick={() => totalMatches > 0 && setActiveMatchIdx((prev) => (prev + 1) % totalMatches)}
                disabled={totalMatches === 0}
                className="p-1 hover:bg-white/10 rounded disabled:opacity-30"
              >
                <ChevronDown size={14} />
              </button>
            </div>
          )}

          {activeSearchModules.length > 0 && (
            <button
              onClick={() => void handleNavigateToModule(activeSearchModules[0])}
              className="px-2.5 py-1 bg-indigo-600/90 hover:bg-indigo-500 text-white rounded-lg text-[11px] font-semibold flex items-center gap-1 transition shadow-sm max-w-[240px]"
              title={`${t('goToModule', 'Go to module')}: ${activeSearchModules[0].name || activeSearchModules[0].identifier}`}
            >
              <ArrowUpRight size={13} className="shrink-0" />
              <span className="truncate">
                {activeSearchModules[0].name || activeSearchModules[0].identifier}
              </span>
            </button>
          )}

          <button
            onClick={() => setSearchOpen(false)}
            className="p-1 text-gray-400 hover:text-white hover:bg-white/10 rounded"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* AI Prompt Specialized Sub-Header */}
      {filter === 'ai' && (
        <div className="flex flex-wrap items-center justify-between gap-2 p-2 bg-gray-900/80 border border-white/10 rounded-xl mb-3 shrink-0">
          <div className="flex items-center gap-1 bg-black/50 p-1 rounded-lg border border-white/5 overflow-x-auto">
            <button
              onClick={() => setPromptMode('actual')}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded text-[11px] font-semibold transition shrink-0 ${
                promptMode === 'actual'
                  ? 'bg-indigo-600 text-white shadow'
                  : 'text-gray-400 hover:text-white hover:bg-white/5'
              }`}
            >
              <MessageSquare size={13} />
              <span>{t('promptModeActual', 'Actual Sent')}</span>
            </button>
            <button
              onClick={() => setPromptMode('prepared')}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded text-[11px] font-semibold transition shrink-0 ${
                promptMode === 'prepared'
                  ? 'bg-indigo-600 text-white shadow'
                  : 'text-gray-400 hover:text-white hover:bg-white/5'
              }`}
            >
              <Layers size={13} />
              <span>{t('promptModePrepared', 'Prepared (Text)')}</span>
            </button>
            <button
              onClick={() => setPromptMode('json')}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded text-[11px] font-semibold transition shrink-0 ${
                promptMode === 'json'
                  ? 'bg-indigo-600 text-white shadow'
                  : 'text-gray-400 hover:text-white hover:bg-white/5'
              }`}
            >
              <FileJson size={13} />
              <span>{t('promptModeJson', 'True JSON')}</span>
            </button>
            <button
              onClick={() => setPromptMode('logs')}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded text-[11px] font-semibold transition shrink-0 ${
                promptMode === 'logs'
                  ? 'bg-indigo-600 text-white shadow'
                  : 'text-gray-400 hover:text-white hover:bg-white/5'
              }`}
            >
              <Terminal size={13} />
              <span>{t('promptModeLogs', 'Stream Logs')}</span>
            </button>
          </div>

          <div className="flex items-center gap-2">
            {promptMode !== 'logs' && currentPromptContent && (
              <span className="font-mono text-[11px] text-gray-400 bg-black/40 px-2 py-1 rounded border border-white/5">
                {currentPromptContent.length.toLocaleString()} chars
              </span>
            )}
            <button
              onClick={copyCurrentContent}
              className="px-3 py-1.5 bg-gray-800 hover:bg-gray-700 text-gray-200 rounded-lg flex items-center gap-1.5 border border-white/10 transition text-[11px]"
              title={t('copy', 'Copy')}
            >
              {copied ? <Check size={13} className="text-green-400" /> : <Copy size={13} />}
              <span>{copied ? t('copied', 'Copied!') : t('copy', 'Copy')}</span>
            </button>
          </div>
        </div>
      )}

      {/* Main Content Area */}
      {isPromptView ? (
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain custom-scrollbar border border-white/5 rounded-xl bg-black/40 font-mono select-none">
          {currentPromptContent ? (
            <pre
              ref={promptContentRef}
              className="p-4 min-h-full whitespace-pre-wrap break-words text-xs text-gray-200 leading-relaxed font-mono select-text selection:bg-indigo-600/50 cursor-text"
              style={{ userSelect: 'text', WebkitUserSelect: 'text' }}
            >
              {renderHighlightedPrompt()}
            </pre>
          ) : (
            <div className="text-gray-500 italic text-center py-16 px-4 flex flex-col items-center gap-3 select-none">
              <Brain size={36} className="opacity-30" />
              <span className="max-w-md">
                {t('noPromptAvailable', 'No prompt recorded in memory yet. Generate a message first or click refresh.')}
              </span>
              <button
                onClick={fetchPrompt}
                className="mt-2 px-4 py-2 bg-indigo-600/80 hover:bg-indigo-600 text-white rounded-lg text-xs font-semibold flex items-center gap-2 transition shadow-lg"
              >
                <RefreshCw size={14} />
                <span>{t('fetchLatestPrompt', 'Fetch Latest Prompt')}</span>
              </button>
            </div>
          )}
        </div>
      ) : (
        <div
          ref={scrollRef}
          className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-2 custom-scrollbar border border-white/5 rounded-xl bg-black/30 select-none"
        >
          {hiddenCount > 0 && (
            <div className="text-center py-1 select-none">
              <button
                onClick={() => setDisplayLimit((prev) => prev + 60)}
                className="text-[11px] text-cyan-400 hover:text-cyan-300 bg-cyan-950/40 border border-cyan-800/40 rounded-lg px-3 py-1 transition"
              >
                {t('showOlderLogs', 'Show older logs ({{count}} more)', { count: hiddenCount })}
              </button>
            </div>
          )}
          {visibleLogs.length === 0 && (
            <div className="text-gray-600 italic text-center mt-10 select-none">
              {t('noLogsFoundForThisFilter', 'No logs found for this filter...')}
            </div>
          )}
          <div
            className="space-y-1 select-text"
            style={{ userSelect: 'text', WebkitUserSelect: 'text' }}
          >
            {visibleLogs.map((log, i) => (
              <div
                key={i}
                className={`break-words whitespace-pre-wrap border-b border-white/5 pb-1 mb-1 ` + (
                  log.level === 'error'
                    ? 'text-red-400 bg-red-900/10 p-1 rounded'
                    : log.level === 'warn'
                    ? 'text-yellow-400'
                    : 'text-gray-300'
                )}
              >
                <span className="text-gray-500 opacity-50 select-none text-[9px]">
                  {t('timestamp', '[{{timestamp}}]', { timestamp: log.timestamp })}
                </span>{' '}
                <span
                  className={`font-bold text-[9px] uppercase px-1 rounded mr-1 select-none ` + (
                    log.category === 'ai'
                      ? 'bg-emerald-900/30 text-emerald-400'
                      : log.category === 'database'
                      ? 'bg-amber-900/30 text-amber-400'
                      : log.category === 'error'
                      ? 'bg-red-900/30 text-red-400'
                      : 'bg-blue-900/30 text-blue-400'
                  )}
                >
                  {log.category}
                </span>{' '}
                {renderHighlightedLogMessage(log.message, i)}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Non-invasive floating pill triggered ONLY when selected text matches a PromptModule */}
      {selectionMatches.length > 0 && (
        <div
          onPointerDown={(e) => e.preventDefault()}
          className="fixed z-30 flex flex-col items-end gap-1.5 animate-in fade-in slide-in-from-bottom-2 duration-150 select-none"
          style={{
            bottom: 'calc(1.25rem + env(safe-area-inset-bottom, 0px))',
            right: 'calc(1.25rem + env(safe-area-inset-right, 0px))',
          }}
        >
          {showAllMatchesMenu && selectionMatches.length > 1 && (
            <div className="bg-gray-900/95 backdrop-blur-md border border-white/15 rounded-xl p-1.5 shadow-2xl flex flex-col gap-1 min-w-[200px] max-w-[280px]">
              {selectionMatches.map((m) => (
                <button
                  key={m.identifier}
                  onClick={() => void handleNavigateToModule(m)}
                  className="px-2.5 py-1.5 rounded-lg hover:bg-indigo-600/30 text-left text-xs text-gray-200 flex items-center justify-between gap-2 transition"
                >
                  <span className="truncate font-medium">{m.name || m.identifier}</span>
                  <span className="text-[10px] text-gray-400 font-mono shrink-0">#{m.injection_order}</span>
                </button>
              ))}
            </div>
          )}
          <div className="flex items-center gap-1 bg-indigo-600/95 backdrop-blur-md text-white rounded-full shadow-xl shadow-indigo-950/60 border border-indigo-400/40 p-1 pl-3">
            <button
              onClick={() => void handleNavigateToModule(selectionMatches[0])}
              className="flex items-center gap-1.5 text-xs font-semibold hover:opacity-90 transition max-w-[240px]"
              title={`${t('goToModule', 'Go to module')}: ${selectionMatches[0].name || selectionMatches[0].identifier}`}
            >
              <ArrowUpRight size={14} className="shrink-0" />
              <span className="truncate">
                {t('goToModule', 'Go to module')}: {selectionMatches[0].name || selectionMatches[0].identifier}
              </span>
            </button>
            {selectionMatches.length > 1 && (
              <button
                onClick={() => setShowAllMatchesMenu((v) => !v)}
                className="px-2 py-0.5 rounded-full bg-black/30 hover:bg-black/50 text-[10px] font-mono transition"
              >
                +{selectionMatches.length - 1}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
