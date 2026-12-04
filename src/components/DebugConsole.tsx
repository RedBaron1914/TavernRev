import { useState, useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { logger, LogEntry, LogCategory } from "../services/Logger";
import { Copy, Trash2, X, Terminal, Brain, ShieldAlert, Database, RefreshCw, Check, FileJson, Layers, MessageSquare } from "lucide-react";
import { useTranslation } from 'react-i18next';

export interface PromptDebugInfo {
  prepared_prompt: string;
  actual_prompt: string;
  true_json: string;
}

export const DebugConsole = ({
  onClose,
  standalone = false,
}: {
  onClose?: () => void;
  standalone?: boolean;
}) => {
  const { t } = useTranslation();
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [filter, setFilter] = useState<LogCategory>('all');
  const [promptInfo, setPromptInfo] = useState<PromptDebugInfo | null>(null);
  const [promptMode, setPromptMode] = useState<'actual' | 'prepared' | 'json' | 'logs'>('actual');
  const [copied, setCopied] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);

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

  const getActivePromptContent = () => {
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
  };

  const currentPromptContent = getActivePromptContent();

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
    <div className="fixed inset-0 bg-black/95 z-[9999] flex flex-col font-mono text-xs text-white p-4 animate-in fade-in duration-200 select-none">
      <div className="flex justify-between items-center border-b border-gray-700 pb-2 mb-4 bg-black/50 p-2 rounded shrink-0">
        <h3 className="font-bold text-base text-green-400 flex items-center gap-2">
          <span className="w-3 h-3 rounded-full bg-green-500 animate-pulse" />
          {t('systemConsole', 'System Console')}
        </h3>
        <div className="flex gap-2">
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
      {filter === 'ai' && promptMode !== 'logs' ? (
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain custom-scrollbar border border-white/5 rounded-xl bg-black/40 font-mono select-none">
          {currentPromptContent ? (
            <pre
              className="p-4 min-h-full whitespace-pre-wrap break-words text-xs text-gray-200 leading-relaxed font-mono select-text selection:bg-indigo-600/50 cursor-text"
              style={{ userSelect: 'text', WebkitUserSelect: 'text' }}
            >
              {currentPromptContent}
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
                {log.message}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
