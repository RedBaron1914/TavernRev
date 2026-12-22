import React, { useState, useRef, useEffect, useCallback } from "react";
import {
  Settings as SettingsIcon,
  Pencil,
  RefreshCw,
  ChevronLeft,
  ChevronRight,
  UserCircle,
  Check,
  X,
  FilePlus,
  Plus,
  Image,
} from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import showdown from "showdown";
import DOMPurify from "dompurify";
import katex from "katex";
import "katex/dist/katex.min.css";
import Settings from "./Settings";
import Avatar from "./components/Avatar";
import PersonaEditor from "./components/PersonaEditor";
import { AutoResizeTextarea } from "./components/AutoResizeTextarea";
import { ToastContainer, ToastMessage, ToastType } from "./components/Toast";
import { useDeviceMode } from "./hooks/useDeviceMode";
import { Character, UserPersona, Chat, Message, ChatStats, Group, QuickReply } from "./types";
import { GroupSelect } from "./components/GroupSelect";
import { GroupEditor } from "./components/GroupEditor";
import { StatsModal } from "./components/chat/StatsModal";
import { CharacterEditor } from "./components/character/CharacterEditor";
import { CharacterSelect } from "./components/character/CharacterSelect";
import { MessageInput } from "./components/chat/MessageInput";
import { MessageActions } from "./components/chat/MessageActions";
import { ChatHeader } from "./components/chat/ChatHeader";
import { ChatSkeleton } from "./components/chat/ChatSkeleton";
import { Sidebar } from "./components/layout/Sidebar";
import { ChatMemoryModal } from "./components/ChatMemoryModal";
import { TavernAPI } from "./services/PluginAPI";
import { logger } from "./services/Logger";
import { loadConnectionProfileFile } from "./components/settings/runtime";
import "./App.css";

const getRagConfig = () => ({
  enabled: localStorage.getItem("rag_enabled") === "true",
  top_k: parseInt(localStorage.getItem("rag_top_k") || "3"),
  threshold: parseFloat(localStorage.getItem("rag_threshold") || "0.5"),
  injection_depth: parseInt(localStorage.getItem("rag_injection_depth") || "0"),
  template: localStorage.getItem("rag_template") || '[System Note: Relevant context from past memory:\n{{text}}\n]',
  api_type: localStorage.getItem("rag_api_type") || "local",
  api_url: localStorage.getItem("rag_api_url") || "",
  api_key: localStorage.getItem("rag_api_key") || "",
  api_model: localStorage.getItem("rag_api_model") || ""
});

const converter = new showdown.Converter({
  simpleLineBreaks: true,
  strikethrough: true,
  tables: true,
  emoji: true,
  parseImgDimensions: true,
  openLinksInNewWindow: true,
  extensions: [
      {
          type: 'lang',
          filter: (text: string) => {
              // 1. HR Styling
              text = text.replace(/^---$/gm, '<hr class="my-6 border-white/10" />');
              
              // 2. Custom bold and italic replace
              text = text.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
              text = text.replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '<i>$1</i>');

              // 3. Dialogue Highlighting (dialogue-text / text-teal-300) - safe vs markdown links and HTML tags/attributes
              text = text.replace(/\]\("[^"]+"\)|<[^>]+>|("([^"]+)")/g, (match, fullDialogue, dialogueInner) => {
                  if (fullDialogue) {
                      return `<span class="dialogue-text">"${dialogueInner}"</span>`;
                  }
                  return match;
              });

              // Special quotation marks:
              // «...» (Guillemets / Ёлочки)
              text = text.replace(/«([^»]+)»/g, '<span class="dialogue-text">«$1»</span>');
              // “...” or ”...” (Curly quotes)
              text = text.replace(/[“\”]([^“”]+)[”\“]/g, '<span class="dialogue-text">“$1”</span>');
              // „...“ or „...” (German/Russian low-9 and high quotes / Лапки)
              text = text.replace(/„([^“”]+)([“”])/g, '<span class="dialogue-text">„$1$2</span>');
              // ‹...› (Single guillemets)
              text = text.replace(/‹([^›]+)›/g, '<span class="dialogue-text">‹$1›</span>');
              // 「...」 and 『...』 (CJK corner brackets)
              text = text.replace(/「([^」]+)」/g, '<span class="dialogue-text">「$1」</span>');
              text = text.replace(/『([^』]+)』/g, '<span class="dialogue-text">『$1』</span>');
              return text;
          }
      },
      {
          type: 'output',
          filter: (text: string) => {
              // Auto-render image links (e.g. Catbox)
              return text.replace(/<a href="(https?:\/\/[^"]+\.(?:png|jpg|jpeg|gif|webp|bmp))"[^>]*>.*?<\/a>/gi, (_match, url) => {
                  return i18next.t('imgSrcurlClassmaxwfullMaxh500pxRoundedlgMy2BorderBorderwhite10ShadowlgObjectcontainAltremoteImage', '<img src="{{url}}" class="max-w-full max-h-[500px] rounded-lg my-2 border border-white/10 shadow-lg object-contain" alt="Remote Image" />', { url });
              });
          }
      }
  ],
});

interface StreamPayload {
  content: string;
  gen_id: number;
  target_id: number | null;
}

const isMobile = /Android|iPhone|iPad/i.test(navigator.userAgent);

const reasoningTags = new Set(["think", "thinking", "reasoning"]);
const pairedTagRegex = /<([a-z][\w:-]*)>([\s\S]*?)(?:<\/\1>|$)/gi;

export function renderMessageHtml(content: string) {
    const mathMap = new Map<string, string>();
    let html = converter.makeHtml(
        content.replace(/\$\$([\s\S]+?)\$\$/g, (match, formula) => {
            try {
                const rendered = katex.renderToString(formula, { displayMode: true, throwOnError: false });
                const token = `KATEXBLOCK${Math.random().toString(36).slice(2, 11)}`;
                mathMap.set(token, rendered);
                return token;
            } catch {
                return match;
            }
        }).replace(/\$([^\$\n]+?)\$/g, (match, formula) => {
            try {
                const rendered = katex.renderToString(formula, { displayMode: false, throwOnError: false });
                const token = `KATEXINLINE${Math.random().toString(36).slice(2, 11)}`;
                mathMap.set(token, rendered);
                return token;
            } catch {
                return match;
            }
        })
    );

    mathMap.forEach((val, key) => {
        html = html.replace(key, val);
    });

    return DOMPurify.sanitize(html, {
        ADD_TAGS: ['img', 'a', 'style', 'memo', 'small', 'q', 'center', 'big', 'font', 'blockquote', 'hr', 'math', 'mrow', 'mi', 'mo', 'mn', 'msup', 'msub', 'mfrac', 'msqrt', 'annotation', 'semantics', 'svg', 'path', 'line', 'rect', 'circle', 'polygon', 'polyline', 'ellipse', 'button', 'details', 'summary', 'input', 'label', 'select', 'option', 'meter', 'progress', 'dialog'],
        ADD_ATTR: ['src', 'href', 'target', 'alt', 'title', 'style', 'class', 'id', 'color', 'size', 'face', 'width', 'height', 'xmlns', 'display', 'viewBox', 'd', 'fill', 'stroke', 'preserveAspectRatio', 'aria-hidden', 'data-command', 'type', 'checked', 'selected', 'value', 'name', 'for', 'min', 'max', 'step', 'open', 'role', 'aria-label', 'aria-expanded'],
    });
}

// --- COMPONENTS ---

import { convertFileSrc } from "@tauri-apps/api/core";
import { appLocalDataDir, join } from "@tauri-apps/api/path";
import { useTranslation } from 'react-i18next'
import i18next from 'i18next'

const RenderedAttachment = ({ filename }: { filename: string }) => {
    const { t } = useTranslation()
    const [src, setSrc] = useState<string | null>(null);
    const [showZoom, setShowZoom] = useState(false);

    useEffect(() => {
        let active = true;
        if (filename.startsWith("data:image/") || filename.startsWith("http")) {
            setSrc(filename);
        } else {
            appLocalDataDir().then(appDataPath => {
                if (!active) throw new Error("aborted");
                return join(appDataPath, "attachments", filename);
            }).then(fullPath => {
                if (active && fullPath) setSrc(convertFileSrc(fullPath));
            }).catch(e => {
                if (e.message !== "aborted") console.error(e);
            });
        }
        return () => { active = false; };
    }, [filename]);

    if (!src) return <div className="max-w-sm h-48 bg-gray-900 rounded-lg animate-pulse border border-white/10" />;
    return (
        <>
            <img 
                src={src} 
                onClick={() => setShowZoom(true)}
                className="max-w-full max-h-96 rounded-lg border border-white/10 object-contain cursor-pointer hover:opacity-95 hover:border-indigo-500/50 transition-all shadow-md active:scale-[0.99]" 
                alt={t('userUpload', 'User upload')} 
            />
            {showZoom && (
                <div
                    className="fixed inset-0 z-[200] bg-black/90 backdrop-blur-md flex items-center justify-center p-4 animate-in fade-in duration-200"
                    onClick={() => setShowZoom(false)}
                >
                    <div className="relative max-w-full max-h-full flex items-center justify-center">
                        <img
                            src={src}
                            alt={t('userUpload', 'User upload')}
                            className="max-w-full max-h-[90vh] rounded-xl shadow-2xl object-contain border border-white/10"
                            onClick={(e) => e.stopPropagation()}
                        />
                        <button
                            onClick={() => setShowZoom(false)}
                            className="absolute -top-12 right-0 p-2 text-white hover:text-gray-300 transition active:scale-95"
                        >
                            <X size={28} />
                        </button>
                    </div>
                </div>
            )}
        </>
    );
};

const formatPreviewSrc = (preview?: string) => {
    if (!preview) return null;
    if (preview.startsWith("data:") || preview.startsWith("http:") || preview.startsWith("https:") || preview.startsWith("asset:")) {
        return preview;
    }
    return `data:image/jpeg;base64,${preview}`;
};

const MessageContent = React.memo(({ content, isUser, scale, userName, charName, images, liveImageStatus }: { 
    content: string, 
    isUser: boolean, 
    scale?: number, 
    userName?: string, 
    charName?: string, 
    images?: string[],
    liveImageStatus?: {
        queue_position?: number;
        wait_time?: number;
        processing?: boolean;
        progress?: number;
        message?: string;
        preview?: string;
    } | null;
}) => {
    const { t } = useTranslation();
    // Replace visual macros
    let finalContent = content;
    if (userName) finalContent = finalContent.replace(/{{user}}/gi, userName);
    if (charName) finalContent = finalContent.replace(/{{char}}/gi, charName);
    
    // Fix Showdown HR/Header bug (Ensure --- is treated as HR, not Header, to avoid quote parsing issues)
    // Replace markdown HR with HTML HR to avoid parser confusion with quotes
    finalContent = finalContent.replace(/^---$/gm, "\n<hr class='my-4 border-white/10' />\n");

    const reasoningParts: string[] = [];
    let cleanContent = finalContent;

    if (!isUser) {
        cleanContent = finalContent.replace(pairedTagRegex, (match, tagName, innerContent) => {
            const trimmed = String(innerContent).trim();
            if (!trimmed) return match;

            const normalizedTag = String(tagName).toLowerCase();
            if (reasoningTags.has(normalizedTag)) {
                reasoningParts.push(trimmed);
                return "";
            }

            return match;
        }).trim();
    }

    const hasReasoning = reasoningParts.length > 0;
    const reasoning = reasoningParts.join("\n\n---\n\n");

    const style = scale ? { fontSize: `${scale}em` } : {};
    const html = renderMessageHtml(cleanContent);

    return (
        <div className="flex flex-col gap-2 min-w-0" style={style}>
            {images && images.length > 0 && (
                <div className="flex flex-wrap gap-2 mb-2">
                    {images.map((img, i) => (
                        <RenderedAttachment key={i} filename={img} />
                    ))}
                </div>
            )}
            {liveImageStatus && (
                <div className="relative mb-3 rounded-xl overflow-hidden border border-indigo-500/40 bg-gray-950/80 shadow-2xl group max-w-md min-h-[140px] transition-all duration-200">
                    {liveImageStatus.preview ? (
                        <div className="relative min-h-[160px] flex items-center justify-center bg-black/40">
                            <img 
                                src={formatPreviewSrc(liveImageStatus.preview)!} 
                                className="w-full max-h-96 object-contain rounded-xl transition-all duration-300 bg-black/40"
                                alt={t('generatingImageStatus', 'Generating Image...')}
                            />
                            <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-gray-950/90 via-gray-950/50 to-transparent p-3 pt-6 flex flex-col gap-1.5">
                                <div className="flex items-center justify-between text-xs text-white font-semibold drop-shadow">
                                    <span className="flex items-center gap-1.5">
                                        <RefreshCw size={13} className="animate-spin text-indigo-400" />
                                        {liveImageStatus.message || t('generatingImageStatus', 'Generating Image...')}
                                    </span>
                                    {liveImageStatus.progress !== undefined && (
                                        <span className="font-mono text-indigo-300 font-bold text-xs bg-indigo-950/60 px-2 py-0.5 rounded border border-indigo-500/30">
                                            {Math.round(liveImageStatus.progress * 100)}%
                                        </span>
                                    )}
                                </div>
                                {liveImageStatus.progress !== undefined && (
                                    <div className="w-full bg-gray-800/80 rounded-full h-1.5 overflow-hidden">
                                        <div 
                                            className="bg-indigo-500 h-1.5 rounded-full transition-all duration-200 shadow-[0_0_8px_rgba(99,102,241,0.8)]" 
                                            style={{ width: `${Math.min(100, Math.max(0, Math.round(liveImageStatus.progress * 100)))}%` }}
                                        />
                                    </div>
                                )}
                            </div>
                        </div>
                    ) : (
                        <div className="p-4 flex flex-col gap-2 min-h-[130px] justify-center items-center bg-gray-900/40">
                            <div className="flex items-center gap-2 text-xs font-semibold text-indigo-300">
                                <RefreshCw size={16} className="animate-spin text-indigo-400" />
                                <span>{liveImageStatus.message || (
                                  liveImageStatus.processing || !liveImageStatus.queue_position
                                    ? t('generatingImageStatus', 'Generating Image...')
                                    : t('queuedForGeneration', 'Queued for Generation')
                                )}</span>
                                {liveImageStatus.progress !== undefined && (
                                    <span className="font-mono font-bold text-indigo-400 ml-1">
                                        {Math.round(liveImageStatus.progress * 100)}%
                                    </span>
                                )}
                            </div>
                            {liveImageStatus.progress !== undefined ? (
                                <div className="w-full max-w-[240px] bg-gray-800 rounded-full h-1.5 overflow-hidden mt-1">
                                    <div 
                                        className="bg-indigo-500 h-1.5 rounded-full transition-all duration-200 shadow-[0_0_8px_rgba(99,102,241,0.8)]" 
                                        style={{ width: `${Math.min(100, Math.max(0, Math.round(liveImageStatus.progress * 100)))}%` }}
                                    />
                                </div>
                            ) : (
                                <div className="w-full max-w-[240px] bg-gray-800/80 rounded-full h-1.5 overflow-hidden mt-1 animate-pulse" />
                            )}
                            <div className="text-[11px] text-gray-400 font-mono mt-1">
                                {liveImageStatus.queue_position !== undefined && liveImageStatus.queue_position > 0 ? (
                                    <span>{t('queuePosition', 'Queue Position:')} {liveImageStatus.queue_position}</span>
                                ) : liveImageStatus.wait_time !== undefined && liveImageStatus.wait_time > 0 ? (
                                    <span>{t('estimatedWait', 'Estimated Wait:')} {liveImageStatus.wait_time}s</span>
                                ) : (
                                    <span>{t('pleaseWaitGenerating', 'Please wait while image is being generated...')}</span>
                                )}
                            </div>
                        </div>
                    )}
                </div>
            )}
            {hasReasoning && (
                <details className="bg-gray-950/30 rounded-lg border border-white/5 overflow-hidden group/think open:bg-gray-950/50 mb-1">
                    <summary className="px-3 py-1.5 text-[10px] uppercase font-bold tracking-widest text-gray-500 cursor-pointer hover:bg-white/5 hover:text-gray-300 transition select-none flex items-center gap-2 outline-none list-none">
                        <div className="w-1.5 h-1.5 rounded-full bg-indigo-500/50 group-open/think:bg-indigo-400 group-open/think:shadow-[0_0_8px_rgba(129,140,248,0.6)] transition-all"/>
                        {t('reasoningProcess', 'Reasoning Process')}
                    </summary>
                    <div className="p-3 text-xs text-gray-400 font-mono whitespace-pre-wrap border-t border-white/5 bg-black/20 selection:bg-indigo-500/20 leading-relaxed">
                        {reasoning}
                    </div>
                </details>
            )}
            <div 
                className={`prose prose-sm max-w-none break-words overflow-hidden [&_p]:mb-4 last:[&_p]:mb-0 ${isUser ? 'prose-invert text-white' : 'prose-invert text-gray-100'}`}
                dangerouslySetInnerHTML={{ __html: html }}
            />
        </div>
    );
});

function App() {
  const { t } = useTranslation()
  const { isTouchInput, isCompactViewport } = useDeviceMode();
  const [currentView, setCurrentView] = useState<
    "character_select" | "chat" | "settings" | "character_editor"
  >("character_select");
  const [selectMode, setSelectMode] = useState<"characters" | "groups">("characters");
  const [characters, setCharacters] = useState<Character[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [activeCharacterId, setActiveCharacterId] = useState<number | null>(
    null,
  );
  const [activeGroupId, setActiveGroupId] = useState<number | null>(null);
  const [userPersonas, setUserPersonas] = useState<UserPersona[]>([]);
  const [chats, setChats] = useState<Chat[]>([]);
  const [activeChatId, setActiveChatId] = useState<number | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [inputValue, setInputValue] = useState("");
  const [contentScale, setContentScale] = useState(() => parseFloat(localStorage.getItem("ui_content_scale") || "1.0"));
  const [chatStyle, setChatStyle] = useState<"bubbles" | "document">(() => (localStorage.getItem("ui_chat_style") as "bubbles" | "document") || "bubbles");
  const [activeMessageId, setActiveMessageId] = useState<number | null>(null);
  const [targetPromptModule, setTargetPromptModule] = useState<{
    identifier: string;
    name?: string;
    ts: number;
  } | null>(null);
  
  const [attachedImages, setAttachedImages] = useState<string[]>([]);
  const [quickReplies, setQuickReplies] = useState<QuickReply[]>([]);
  const [showQR, setShowQR] = useState(false);
  const [imageGenPrompt, setImageGenPrompt] = useState<string | null>(null);
  const [isGeneratingImage, setIsGeneratingImage] = useState(false);
  const [imageGenStatus, setImageGenStatus] = useState<{ queue_position?: number; wait_time?: number; processing?: boolean; progress?: number; message?: string; preview?: string } | null>(null);
  
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    const setupListener = async () => {
      unlisten = await listen<any>("image-gen-progress", (event) => {
        const payload = event.payload;
        if (!payload) return;
        setIsGeneratingImage(true);
        setImageGenStatus(prev => ({
          queue_position: typeof payload.queue_position === 'number' ? payload.queue_position : prev?.queue_position,
          wait_time: typeof payload.wait_time === 'number' ? payload.wait_time : prev?.wait_time,
          processing: payload.processing ?? (typeof payload.processing === 'number' && payload.processing > 0) ?? (payload.wait_time === 0 || payload.finished > 0) ?? prev?.processing ?? true,
          progress: typeof payload.progress === 'number' ? payload.progress : (typeof payload.overall_percent === 'number' ? payload.overall_percent : prev?.progress),
          message: payload.message || prev?.message,
          preview: payload.preview ? payload.preview : prev?.preview,
        }));
      });
    };
    setupListener();
    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  // Auto-Retry Settings
  const [retryEnabled, setRetryEnabled] = useState(localStorage.getItem("retry_enabled") === "true");
  const [retryTriggers, setRetryTriggers] = useState(localStorage.getItem("retry_triggers") || "429, 503, 500, overloaded, capacity");
  const [retryDelay, setRetryDelay] = useState(parseInt(localStorage.getItem("retry_delay") || "3"));
  const retryTimeoutRef = useRef<number | null>(null);
  const [isRetrying, setIsRetrying] = useState(false);
  const [showInputMenu, setShowInputMenu] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const generationIdRef = useRef(0);

  useEffect(() => {
      localStorage.setItem("retry_enabled", retryEnabled.toString());
      localStorage.setItem("retry_triggers", retryTriggers);
      localStorage.setItem("retry_delay", retryDelay.toString());
  }, [retryTriggers, retryDelay, retryEnabled]);

  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [popupContent, setPopupContent] = useState<string | null>(null);
  const [autoSyncStatus, setAutoSyncStatus] = useState<"idle" | "syncing" | "success" | "error">("idle");

  const dataChangedRef = useRef(false);
  const markDataChanged = useCallback(() => {
      dataChangedRef.current = true;
  }, []);

  const syncChatDebounceRef = useRef<number | null>(null);
  const triggerAutoSync = (chatId: number) => {
      const autoSyncEnabled = localStorage.getItem("cloud_auto_sync") !== "false";
      const isSyncActive = localStorage.getItem("gdrive_connected") === "true" || localStorage.getItem("dropbox_connected") === "true";
      if (!isSyncActive || !autoSyncEnabled) return;

      if (syncChatDebounceRef.current !== null) {
          window.clearTimeout(syncChatDebounceRef.current);
      }
      
      setAutoSyncStatus("idle"); // reset if typing again

      syncChatDebounceRef.current = window.setTimeout(() => {
          setAutoSyncStatus("syncing");
          invoke("sync_push_chat", { chatId }).then(() => {
              setAutoSyncStatus("success");
              setTimeout(() => setAutoSyncStatus("idle"), 3000);
          }).catch(e => {
              console.error("Auto-sync error:", e);
              setAutoSyncStatus("error");
              setTimeout(() => setAutoSyncStatus("idle"), 5000);
          });
      }, 5000);
  };

  const addToast = (message: string, type: ToastType = "info") => {
    const id = Date.now().toString() + Math.random();
    setToasts((prev) => [...prev, { id, message, type }]);
  };

  const removeToast = (id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  };

  const fetchQuickReplies = async () => {
      try {
          const qrs = await invoke<QuickReply[]>("get_quick_replies");
          setQuickReplies(qrs);
      } catch(e) { console.error(e); }
  };

  useEffect(() => {
      fetchQuickReplies();
  }, []);

  const uploadFileAsAttachment = async (file: File): Promise<string> => {
      return new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = async (ev) => {
              if (ev.target?.result) {
                  const bytes = Array.from(new Uint8Array(ev.target.result as ArrayBuffer));
                  try {
                      const newFilename = await invoke<string>("upload_attachment", { data: bytes });
                      resolve(newFilename);
                  } catch (err) {
                      reject(err);
                  }
              }
          };
          reader.onerror = error => reject(error);
          reader.readAsArrayBuffer(file);
      });
  };

  const handleImageSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
      if (e.target.files) {
          try {
              const files = Array.from(e.target.files);
              const names = await Promise.all(files.map(uploadFileAsAttachment));
              setAttachedImages(prev => [...prev, ...names]);
          } catch (err) {
              console.error("Failed to upload image files:", err);
              addToast(t('failedToUploadImage', 'Failed to upload image.'), "error");
          }
      }
      e.target.value = '';
  };

  const handlePaste = async (e: React.ClipboardEvent) => {
      const items = e.clipboardData.items;
      for (let i = 0; i < items.length; i++) {
          if (items[i].type.indexOf("image") !== -1) {
              const blob = items[i].getAsFile();
              if (blob) {
                  try {
                      const name = await uploadFileAsAttachment(blob);
                      setAttachedImages(prev => [...prev, name]);
                  } catch (err) {
                      console.error("Failed to paste image:", err);
                      addToast(t('failedToPasteImage', 'Failed to paste image.'), "error");
                  }
              }
          }
      }
  };
  // UI State
  const [isToolImageGen, setIsToolImageGen] = useState(false);
  const [showStatsModal, setShowStatsModal] = useState(false);
  const [showMemoryModal, setShowMemoryModal] = useState(false);
  const [chatMemory, setChatMemory] = useState("");
  const [showPersonaModal, setShowPersonaModal] = useState(false);
  const [regenGreetingModal, setRegenGreetingModal] = useState<number | null>(null);
  const [customRegenNudge, setCustomRegenNudge] = useState("");
  const [isEditingGroup, setIsEditingGroup] = useState(false);
  const [pendingManualGeneration, setPendingManualGeneration] = useState<((charId: number) => void) | null>(null);
  const [manualGenerationMembers, setManualGenerationMembers] = useState<Character[]>([]);
  const [editingPersona, setEditingPersona] = useState<UserPersona | null>(
    null,
  );
  const [sidebarVisible, setSidebarVisible] = useState(
    () => localStorage.getItem("ui_sidebar_visible") !== "false",
  );
  const [modelName, setModelName] = useState("Select Model");
  const [chatStats, setChatStats] = useState<ChatStats | null>(null);
  const [activeProfileName, setActiveProfileName] = useState<string | null>(localStorage.getItem("active_profile"));
  const [activePresetFile, setActivePresetFile] = useState<string | null>(localStorage.getItem("active_preset"));
  const [bgImage, setBgImage] = useState<string | null>(null);
  const [bgMode, setBgMode] = useState<"default" | "custom" | "character">(() => (localStorage.getItem("ui_bg_mode") as any) || "default");
  const [customBg, setCustomBg] = useState<string | null>(localStorage.getItem("ui_custom_bg"));

  useEffect(() => {
      localStorage.setItem("ui_bg_mode", bgMode);
      if (customBg) localStorage.setItem("ui_custom_bg", customBg);
  }, [bgMode, customBg]);

  useEffect(() => {
    localStorage.setItem("ui_sidebar_visible", sidebarVisible.toString());
  }, [sidebarVisible]);

  // Generation State
  const [isGenerating, setIsGenerating] = useState(false);
  const [isLoadingChat, setIsLoadingChat] = useState(false);

  const [editingMessageId, setEditingMessageId] = useState<number | null>(null);
  const [editContent, setEditContent] = useState("");
  const [deletingMessageId, setDeletingMessageId] = useState<number | null>(
    null,
  );

  const [offset, setOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);

  const messagesEndRef = useRef<HTMLDivElement>(null);

  const chatContainerRef = useRef<HTMLDivElement>(null);

  // Derived State

  const activeChat = chats.find((c) => c.id === activeChatId);

  const activePersona =
    userPersonas.find((p) => p.id === activeChat?.user_persona_id) ||
    userPersonas[0] || { name: t('you', 'You'), avatar: "user_default.png", id: 0, description: "" };

  const activeCharacter = characters.find((c) => c.id === activeCharacterId);
  const activeGroup = groups.find((g) => g.id === activeGroupId);

  // Background Logic
  useEffect(() => {
      if (bgMode === "default") {
          setBgImage(null);
      } else if (bgMode === "custom") {
          setBgImage(customBg);
      } else if (bgMode === "character" && activeCharacter) {
          if (activeCharacter.avatar && activeCharacter.avatar !== "default.png") {
              invoke<string>("read_image_base64", { fileName: activeCharacter.avatar })
                .then(setBgImage)
                .catch(() => setBgImage(null));
          } else {
              setBgImage(null);
          }
      }
  }, [bgMode, customBg, activeCharacter]);

  // --- DATA FETCHING ---

  const fetchModelName = async () => {
    try {
      const profiles = await invoke<string[]>("list_connection_profiles");

      console.log("Profiles:", profiles);

      let targetProfile = localStorage.getItem("active_profile");

      if (!targetProfile || !profiles.includes(targetProfile)) {
        if (profiles.length > 0) targetProfile = profiles[0];
        else {
          setModelName("No Profile");

          return;
        }
      }

      if (targetProfile) {
        const content = await invoke<string>("load_connection_profile", {
          fileName: targetProfile,
        });

        const data = JSON.parse(content);

        console.log("Profile Data:", data);

        if (data.model_id) setModelName(data.model_id);
        else setModelName("Unknown Model");
        
        setActiveProfileName(targetProfile);
      }
    } catch (e) {
      console.error("Failed to load model name:", e);
    }
  };
const refreshCharacters = async () => {
  try {
    console.log("APP: Requesting characters from backend...");
    const chars = await invoke<Character[]>("get_characters");
    console.log(`APP: Received ${chars.length} characters`);
    setCharacters(chars);
    if (chars.length > 0 && !activeCharacterId) {
        setActiveCharacterId(chars[0].id);
    }
    return chars;
  } catch (e) {
    console.error("APP ERROR: Failed to load characters:", e);
    return [];
  }
};

  const refreshGroups = async () => {
    try {
      const grps = await invoke<Group[]>("get_groups");
      console.log(`APP: Received ${grps.length} groups`);
      setGroups(grps);
      return grps;
    } catch (e) {
      console.error("Failed to load groups:", e);
      return [];
    }
  };

  const handleCreateGroup = async (name: string, members: number[]) => {
    try {
      const groupId = await invoke<number>("create_group", {
        name,
        avatar: "",
        scenario: "",
      });
      
      for (const charId of members) {
        await invoke("add_group_member", { groupId: groupId, characterId: charId });
      }
      
      await refreshGroups();
      
      // Automatically enter the new group chat
      setActiveGroupId(groupId);
      setActiveCharacterId(0);
      setActiveChatId(null);
      setMessages([]);
      setCurrentView("chat");
      
      // Open settings for the new group
      setIsEditingGroup(true);
      
      addToast(t('groupCreated', 'Group "{{name}}" created!', { name }), "success");
    } catch (e) {
      addToast(t('failedToCreateGroup', 'Failed to create group: ') + e, "error");
    }
  };

  const handleDeleteGroup = async (id: number, name: string) => {
    if (confirm(`Delete group "${name}"? This will not delete the characters.`)) {
      try {
        await invoke("delete_group", { id });
        if (activeGroupId === id) {
            setActiveGroupId(null);
            setMessages([]);
        }
        await refreshGroups();
        addToast(t('groupDeleted', 'Group {{name}} deleted.', { name }), "success");
      } catch (e) {
        addToast(t('failedToDeleteGroup', 'Failed to delete group: ') + e, "error");
      }
    }
  };

  const refreshPersonas = async () => {
    try {
      setUserPersonas(await invoke<UserPersona[]>("get_user_personas"));
    } catch (e) {
      console.error(e);
    }
  };

  const refreshChats = useCallback(async (charId: number, groupId: number | null = null) => {
    try {
      const fetched = await invoke<Chat[]>('get_chats', { characterId: charId, groupId });
      setChats(fetched);
      
      const isValid = activeChatId && fetched.some(c => c.id === activeChatId);
      
      if (!isValid) {
          if (fetched.length > 0) {
              setActiveChatId(fetched[0].id);
          } else {
              setActiveChatId(null);
              setMessages([]);
          }
      }
    } catch (e) { console.error(e); }
  }, [activeChatId]);

  const getMsgLimit = () =>
    parseInt(localStorage.getItem("ui_msg_limit") || "50");

  const fetchMessages = useCallback(async (chatId: number) => {
    if (isGenerating || isRetrying) return;
    try {
      const limit = getMsgLimit();

      const newMsgs = await invoke<Message[]>("get_messages_paged", {
        chatId,
        limit,
        offset: 0,
      });

      setMessages(newMsgs);

      setOffset(limit);

      setHasMore(newMsgs.length === limit);
    } catch (e) {
      console.error(e);
    }
  }, [activeProfileName]);

  const handleLoadMore = async () => {
    if (!activeChatId) return;

    const container = chatContainerRef.current;

    const oldHeight = container?.scrollHeight || 0;

    const oldTop = container?.scrollTop || 0;

    const limit = getMsgLimit();

    try {
      const newMsgs = await invoke<Message[]>("get_messages_paged", {
        chatId: activeChatId,
        limit,
        offset,
      });

      if (newMsgs.length > 0) {
        setMessages((prev) => [...newMsgs, ...prev]);

        setOffset((prev) => prev + limit);

        setHasMore(newMsgs.length === limit);

        requestAnimationFrame(() => {
          if (container) {
            container.scrollTop = container.scrollHeight - oldHeight + oldTop;
          }
        });
      } else {
        setHasMore(false);
      }
    } catch (e) {
      console.error(e);
    }
  };

  const fetchStats = async () => {
    console.log("Fetching stats...", { activeChatId });

    if (activeChatId === null) {
      alert("Select a chat to view stats.");

      return;
    }

    try {
      const stats = await invoke<ChatStats>("get_chat_stats", {
        chatId: activeChatId,
      });

      console.log("Stats received:", stats);

      setChatStats(stats);

      setShowStatsModal(true);
    } catch (e) {
      console.error("Failed to fetch stats:", e);
    }
  };

  // --- ACTIONS ---

  const handleSwitchPersona = async (personaId: number) => {
    if (activeChatId === null) return;

    try {
      await invoke("update_chat_persona", { chatId: activeChatId, personaId });

      await refreshChats(activeCharacterId!);

      setShowPersonaModal(false);
    } catch (e) {
      console.error(e);
    }
  };

  const checkContentForErrors = (text: string): boolean => {
      if (!retryEnabled) return false;
      const triggers = retryTriggers.split(',').map(s => s.trim().toLowerCase()).filter(s => s);
      const contentLower = text.toLowerCase();
      return triggers.some(t => contentLower.includes(t));
  };

  const attemptAutoRetry = (errorMsg: string, retryAction: () => void) => {
      if (!retryEnabled) return false;
      const triggers = retryTriggers.split(',').map(s => s.trim().toLowerCase()).filter(s => s);
      const err = errorMsg.toLowerCase();
      
      if (triggers.some(t => err.includes(t))) {
          const currentChatAtError = activeChatId; 
          setIsGenerating(true);
          setIsRetrying(true);
          addToast(t('errorDetectedRetrying', 'Error detected. Retrying in {{retryDelay}}s...', { retryDelay }), "info");
          
          if (retryTimeoutRef.current) clearTimeout(retryTimeoutRef.current);
          
          const delay = isNaN(retryDelay) ? 3 : retryDelay;
          retryTimeoutRef.current = window.setTimeout(() => {
              retryTimeoutRef.current = null;
              if (activeChatIdRef.current === currentChatAtError) {
                  retryAction();
              } else {
                  setIsRetrying(false);
                  setIsGenerating(false);
              }
          }, delay * 1000);
          return true;
      }
      return false;
  };

  const handleGenerateImage = async (mode: string) => {
    if (activeChatId === null || isGeneratingImage) return;
    
    const activeImgPreset = localStorage.getItem("active_image_preset") || "Default.json";
    let isSwarm = false;
    try {
        const imgPresetData = await invoke<any>("load_image_preset", { fileName: activeImgPreset });
        if (imgPresetData) {
            const parsed = typeof imgPresetData === "string" ? JSON.parse(imgPresetData) : imgPresetData;
            if (parsed.sd_provider === "swarm") {
                isSwarm = true;
            }
        }
    } catch (_) {}

    let promptTemplate = "";
    if (mode === "character") {
        promptTemplate = "Provide an exhaustive comma-separated list of tags describing the appearance of the character in great detail. Start with 'full body portrait'.";
    } else if (mode === "scenario") {
        if (isSwarm) {
            promptTemplate = "Provide a detailed description of the current scenario in the form of a comma-delimited list of keywords and phrases. If the scene contains multiple characters or distinct subjects, use SwarmUI regional syntax like `<region:0.05,0.15,0.4,0.8,0.9> character 1 tags` and `<region:0.55,0.15,0.4,0.8,0.9> character 2 tags` and `<region:background> background tags` to prevent color/concept bleeding.";
        } else {
            promptTemplate = "Provide a detailed description of the current scenario in the form of a comma-delimited list of keywords and phrases.";
        }
    } else if (mode === "background") {
        promptTemplate = "Provide a detailed description of the character's surroundings in the form of a comma-delimited list of keywords and phrases. The list must include all of the following items in this order: location, time of day, weather, lighting, and any other relevant details. Do not include descriptions of characters and non-visual qualities such as names, personality, movements, scents, mental traits, or anything which could not be seen in a still photograph.";
    }
    
    try {
        setIsGeneratingImage(true);
        const recentMessages = messages.slice(-5).map(m => ({
            role: m.role,
            content: m.content,
        }));
        
        recentMessages.push({
            role: "system",
            content: `Ignore previous instructions. ${promptTemplate} Do not reply as the character, and do not attempt to continue the story. Provide ONLY the comma-separated tags.`
        });

        const generatedTags = await invoke<string>("generate_text_stateless", {
            profileName: activeProfileName || "Default",
            presetName: activePresetFile || "Default",
            messages: recentMessages,
        });

        const tags = generatedTags.trim();
        const presetObj = await invoke<any>("get_preset", { presetName: activePresetFile || "Default" });
        if (presetObj && presetObj.sd_edit_prompts) {
            setImageGenPrompt(tags);
        } else {
            await handleConfirmImageGen(tags);
        }
    } catch (e: any) {
        addToast("Failed to generate image prompt: " + e.toString(), "error");
    } finally {
        setIsGeneratingImage(false);
    }
  };

  const handleConfirmImageGen = async (finalTags: string) => {
      setImageGenPrompt(null);
      if (isToolImageGen) {
          setIsToolImageGen(false);
          await invoke("confirm_image_prompt", { prompt: finalTags });
          return;
      }
      try {
          setIsGeneratingImage(true);
          const activeImgPreset = localStorage.getItem("active_image_preset") || "Default.json";
          const isLandscape = finalTags.includes("<region:") || finalTags.includes("landscape") || finalTags.includes("wide scenery");
          const imgPath = await invoke<string>("generate_image_stateless", {
              presetName: activeImgPreset,
              prompt: finalTags,
              aspectRatio: isLandscape ? "landscape" : null,
          });
          addToast(t('imageGeneratedSuccessfully', 'Image generated successfully!'), "success");
          if (activeChatId) {
              const savedMsgId = await invoke<number>("save_message", {
                  chatId: activeChatId,
                  role: "system",
                  content: "🖼️ " + t('imageGenerated', 'Image Generated'),
                  images: [imgPath],
              });
              setMessages((prev) => [
                  ...prev,
                  {
                      id: savedMsgId,
                      chat_id: activeChatId,
                      role: "system",
                      content: "🖼️ " + t('imageGenerated', 'Image Generated'),
                      images: [imgPath],
                      timestamp: new Date().toISOString(),
                      swipes: [],
                      swipe_id: 0,
                  },
              ]);
          } else {
              setAttachedImages(prev => [...prev, imgPath]);
          }
      } catch(e: any) {
          addToast("Generation failed: " + e.toString(), "error");
      } finally {
          setIsGeneratingImage(false);
          setImageGenStatus(null);
      }
  };

  const handleCancelImageGen = async () => {
      setImageGenPrompt(null);
      if (isToolImageGen) {
          setIsToolImageGen(false);
          await invoke("cancel_image_prompt");
      }
  };

  const handleSendMessage = async (manualContent?: string) => {
    if (isGenerating && !isRetrying) return;
    let textToSend = manualContent !== undefined ? manualContent : inputValue;
    
    if (activeChatId === null) return;

    try {
        textToSend = await TavernAPI.emitAsync("before_send_message", textToSend);
    } catch (err) {
        console.error("[PluginAPI] Error in before_send_message:", err);
    }

    const hasContent = textToSend.trim().length > 0 || attachedImages.length > 0;

    // Command Check
    if (hasContent && textToSend.trim().startsWith("/")) {
        const cmd = textToSend;
        if (manualContent === undefined) setInputValue("");
            setIsGenerating(true);
            setIsRetrying(false);
            const genId = Date.now();
            generationIdRef.current = genId;
        
              try {
            const res = await invoke<string>("process_input", { chatId: activeChatId, input: cmd });
            if (res === "handled") {
                await fetchMessages(activeChatId!);
                setIsGenerating(false);
                setAttachedImages([]);
                return;
            }
            if (res.startsWith("generate:")) {
                const nextContent = res.substring(9);
                setIsGenerating(false);
                handleSendMessage(nextContent);
                return;
            }
        } catch(e) {
            addToast(t('commandError', 'Command Error: ') + e, "error");
            setIsGenerating(false);
            return;
        }
    }

    let content = textToSend;

    if (manualContent === undefined) setInputValue("");

    const safeChar = activeCharacter || {
      id: 0,
      name: t('tavern', 'Tavern'),
      avatar: "",
      description: "",
      personality: "",

      scenario: "",
      first_mes: "",
      mes_example: "",
      creator_notes: "",
      tags: "",
      alternate_greetings: "",
      card_data: "",
      created_at: "",
    };

    if (hasContent) {
        try {
          content = await invoke<string>("process_macros_command", {
            text: content,
            character: safeChar,
            userName: activePersona?.name || "You",
          });
        } catch (e) {
          console.error("Macro processing failed:", e);
        }

        const imagesToAttach = attachedImages.length > 0 ? attachedImages : null;
        setAttachedImages([]);

        const tempUserMsgId = Date.now();
        const optimisticUserMsg: Message = {
          id: tempUserMsgId,
          chat_id: activeChatId,
          role: "user",
          content,
          images: imagesToAttach || undefined,
          timestamp: new Date().toISOString(),
          swipes: [content],
          swipe_id: 0,
        };

        const botPlaceholder: Message = {
          id: -1,
          chat_id: activeChatId,
          role: "char",
          content: "",
          timestamp: new Date().toISOString(),
          swipes: [],
          swipe_id: 0,
        };

        setMessages((prev) => [...prev, optimisticUserMsg, botPlaceholder]);

        try {
          const savedId = await invoke<number>("save_message", {
            chatId: activeChatId,
            role: "user",
            content,
            images: imagesToAttach,
          });

          setMessages((prev) =>
            prev.map((m) => (m.id === tempUserMsgId ? { ...m, id: savedId } : m))
          );
        } catch (e) {
          console.error("Failed to save message:", e);
        }

        triggerAutoSync(activeChatId);
    } else {
        // Empty send - just show spinner (optimistic bot msg)
        setMessages((prev) => [
          ...prev,
          {
            id: -1,
            chat_id: activeChatId,
            role: "char",
            content: "",
            timestamp: "",
            swipes: [],
            swipe_id: 0,
          },
        ]);
    }

    // Trigger Generation
    setIsGenerating(true);
    const genId = Date.now();
    generationIdRef.current = genId;

    const performGeneration = async (forcedSpeakerId?: number) => {
        setIsGenerating(true);
        let retryScheduled = false;
        let localErrStr = "";
          const janitorSessionToken = localStorage.getItem("janitor_session_token") || null;
          const janitorUserId = localStorage.getItem("janitor_user_id") || null;

          try {
            await invoke("generate_reply", {
              chatId: activeChatId,
            characterId: activeCharacterId,
            profileName: activeProfileName || "Default",
            presetName: activePresetFile || "Default",
            userName: activePersona?.name || "You",
            genId,
            forcedSpeakerId,
            ragConfig: getRagConfig(),
            janitorSessionToken,
            janitorUserId
          });
          await fetchMessages(activeChatId!);
          triggerAutoSync(activeChatId);

          const latestMsgs = await invoke<Message[]>("get_messages_paged", { chatId: activeChatId, limit: 1, offset: 0 });
          const last = latestMsgs[0];
          if (last && last.role === "char" && checkContentForErrors(last.content)) {
               retryScheduled = attemptAutoRetry(last.content, () => handleRegenerate(last.id));
               return;
          }
        } catch (e: any) {
            setIsGeneratingImage(false);
            setImageGenStatus(null);
            localErrStr = e.toString();
            
            // Clean up ghost message on error
            setMessages(prev => prev.filter(m => m.id !== -1));

            if (localErrStr.includes("MANUAL_ROUTING_REQUIRED")) {
                if (activeGroupId) {
                    invoke<Character[]>("get_group_members", { groupId: activeGroupId })
                        .then(mems => setManualGenerationMembers(mems))
                        .catch(err => console.error("Failed to fetch group members:", err));
                } else {
                    setManualGenerationMembers(characters.filter(c => c.id !== 0));
                }
                
                setPendingManualGeneration(() => (charId: number) => {
                    setPendingManualGeneration(null);
                    // Re-add the placeholder before starting
                    setMessages((prev) => [
                        ...prev,
                        {
                            id: -1,
                            chat_id: activeChatId as number,
                            role: "char",
                            content: "",
                            timestamp: new Date().toISOString(),
                            is_system: false,
                            extra: {},
                        },
                    ]);
                    performGeneration(charId);
                });
                return;
            }

            if (localErrStr.includes("Aborted")) {
                addToast(t('generationStopped', 'Generation stopped.'), "info");
                // Refresh to see if partial content was saved by backend
                await fetchMessages(activeChatId!);
            } else {
                retryScheduled = attemptAutoRetry(localErrStr, () => performGeneration(forcedSpeakerId));
                if (!retryScheduled) {
                    addToast(t('generationFailed', 'Generation failed: ') + localErrStr, "error");
                }
            }
        } finally {
            if (generationIdRef.current === genId && !retryScheduled && !localErrStr.includes("MANUAL_ROUTING_REQUIRED")) {
                setIsGenerating(false);
                setIsRetrying(false);
                setIsGeneratingImage(false);
                setImageGenStatus(null);
            }
        }
    };

    await performGeneration();
  };

  const handleNewChat = async () => {
    if (activeCharacterId === null) return;

    let name = prompt("Chat Name:", `New Adventure`);
    if (name === null) return; // Cancelled
    if (name.trim() === "") name = "New Adventure";

    if (name) {
      const id = await invoke<number>("create_chat", {
        characterId: activeCharacterId,
        groupId: activeGroupId,
        name,
      });

      await refreshChats(activeCharacterId, activeGroupId);

      setActiveChatId(id);
    }
  };

  const handleRenameChat = async (id: number, newName: string) => {
    try {
      await invoke("rename_chat", { id, name: newName });
      if (activeCharacterId !== null) refreshChats(activeCharacterId, activeGroupId);
    } catch (e) {
      console.error(e);
    }
  };

  const handleDeleteChat = async (id: number, name: string) => {
    if (confirm(`Delete chat "${name}"?`)) {
      try {
        await invoke("delete_chat", { id });
        if (activeChatId === id) {
            setActiveChatId(null);
            setMessages([]);
        }
        if (activeCharacterId !== null) refreshChats(activeCharacterId, activeGroupId);
        addToast(t('chatDeleted', 'Chat deleted'), "info");
      } catch (e) {
        addToast(t('failedToDeleteChat', 'Failed to delete chat: ') + e, "error");
      }
    }
  };

  const handleExportChat = async () => {
    if (!activeChatId) return;

    try {
      const data = await invoke<string>("export_chat_jsonl", {
        chatId: activeChatId,
      });

      const filename = `${activeChat?.name || "chat"}.jsonl`.replace(
        /[/\\?%*:|"<>]/g,
        "_",
      );

      // Mobile Strategy: Share -> Clipboard

      if (isMobile) {
        if (
          navigator.share &&
          navigator.canShare &&
          navigator.canShare({
            files: [new File([data], filename, { type: "text/plain" })],
          })
        ) {
          try {
            const file = new File([data], filename, { type: "text/plain" });

            await navigator.share({
              files: [file],

              title: t('downloadChat', 'Download chat'),

              text: t('tavernrevChatExportFilename', 'TavernRev Chat Export: {{filename}}', { filename }),
            });

            return;
          } catch (e) {
            console.warn("Share failed", e);
          }
        }

        // Fallback to Clipboard

                try {

                  await navigator.clipboard.writeText(data);

                  addToast(t('shareFailed', 'Share failed or not supported. Chat data copied to clipboard!'), "info");

                } catch (e) {
          alert("Export failed: " + e);
        }

        return;
      }

      // Desktop Strategy: Rust Save -> Blob

      try {
        const savedPath = await invoke<string>("save_export_file", {
          filename,
          content: data,
        });

        addToast(t('fileSavedToDownloads', 'File saved to Downloads folder!\nPath: {{savedPath}}', { savedPath }), "success");

        return;
      } catch (err) {
        console.warn("Rust save failed, falling back to Blob", err);
      }

      const blob = new Blob([data], { type: "text/plain" });

      const url = URL.createObjectURL(blob);

      const a = document.createElement("a");

      a.href = url;

      a.download = filename;

      document.body.appendChild(a);

      a.click();

      document.body.removeChild(a);

      URL.revokeObjectURL(url);
    } catch (e) {
      alert("Export failed: " + e);
    }
  };

  const handleImportChat = async (file: File) => {
    if (!activeCharacterId) {
      addToast(t('selectACharacterFirst', 'Select a character first!'), "error");
      return;
    }

    const reader = new FileReader();

          reader.onload = async (e) => {

            const content = e.target?.result as string;

            try {
              const id = await invoke<number>("import_chat_jsonl", {
                characterId: activeCharacterId,
                data: content,
              });

    

              await refreshChats(activeCharacterId);

    

              setActiveChatId(id);

    

              addToast(t('chatImportedSuccessfully', 'Chat imported successfully!'), "success");

            } catch (err) {

              addToast(t('importFailed', 'Import failed: ') + err, "error");

            }

          };

    

          reader.readAsText(file);
  };

  const handleCreateCharacter = async () => {
    try {
      const id = await invoke<number>("create_character", {
        name: t('newCharacter', 'New Character'),
        avatar: "default.png",
        description: "",
      });

      const updatedChars = await refreshCharacters();
      setActiveCharacterId(id);
      
      // Verification check to ensure character exists in state
      if (updatedChars.some(c => c.id === id)) {
          setCurrentView("character_editor");
      } else {
          // Fallback: If not in state yet, just set ID and hope for re-render
          setCurrentView("character_editor");
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleImportCharacter = async (file: File) => {
    const reader = new FileReader();

      reader.onload = async (e) => {
        if (e.target?.result) {
          const bytes = Array.from(new Uint8Array(e.target.result as ArrayBuffer));
          try {
            await invoke("import_character_card", {
              data: bytes,
              fileName: file.name,
            });
            await refreshCharacters();
            addToast(t('characterImportedSuccessfully', 'Character imported successfully!'), "success");
          } catch (e) {
            console.error(e);
            addToast(t('importFailed', 'Import failed: ') + e, "error");
          }
        }
      };
      reader.readAsArrayBuffer(file);
  };

  const handleUpdateCharacter = async (updatedChar: Character) => {
    try {
      await invoke("update_character", { card: updatedChar });

      await refreshCharacters();

      setCurrentView("chat");
    } catch (e) {
      console.error(e);
      addToast(t('failedToUpdateCharacter', 'Failed to update character: ') + e, "error");
    }
  };

  const handleCreatePersona = async () => {
    try {
      const id = await invoke<number>("create_user_persona", {
        name: t('newPersona', 'New Persona'),
        avatar: "user_default.png",
        description: "",
      });

      await refreshPersonas();

      const newPersona = (
        await invoke<UserPersona[]>("get_user_personas")
      ).find((p) => p.id === id);

      if (newPersona) setEditingPersona(newPersona);
    } catch (e) {
      console.error(e);
    }
  };

  const handleUpdatePersona = async (updatedPersona: UserPersona) => {
    try {
      await invoke("update_user_persona", { persona: updatedPersona });

      await refreshPersonas();

      setEditingPersona(null);
    } catch (e) {
      console.error(e);
      addToast(t('failedToUpdatePersona', 'Failed to update persona: ') + e, "error");
    }
  };

  const handleSwipe = async (
    msgId: number,
    direction: "left" | "right",
    currentId: number,
    total: number,
  ) => {
    let nextId = direction === "left" ? currentId - 1 : currentId + 1;

    if (nextId < 0) nextId = total - 1;
    if (nextId >= total) nextId = 0;

    // 1. Instant optimistic update in React state (0ms latency without full chat refetch)
    setMessages((prev) =>
      prev.map((m) => {
        if (m.id === msgId) {
          const nextContent = m.swipes && m.swipes[nextId] !== undefined ? m.swipes[nextId] : m.content;
          const extraObj = (typeof m.extra === "string" ? JSON.parse(m.extra || "{}") : m.extra) || {};
          const swipesInfo = extraObj.swipes_info || [];
          const nextImages = swipesInfo[nextId]?.images ?? (nextId === 0 ? m.images : []);
          return {
            ...m,
            swipe_id: nextId,
            content: nextContent,
            display_content: nextContent,
            images: nextImages,
          };
        }
        return m;
      })
    );

    // 2. Persist to database in background
    try {
      await invoke("swipe_message", { messageId: msgId, swipeIndex: nextId });
      if (activeChatId) {
        triggerAutoSync(activeChatId);
      }
    } catch (e) {
      console.error("Failed to persist swipe:", e);
    }
  };

  const handleRegenerate = async (msgId: number, skipModal = false, customNudge: string | null = null) => {
    if (isGenerating && !isRetrying) return;

    if (!skipModal) {
        const charMsgs = messages.filter(m => m.role === 'char');
        if (charMsgs.length > 0 && charMsgs[0].id === msgId && messages.length <= 2) {
            setRegenGreetingModal(msgId);
            setCustomRegenNudge("");
            return;
        }
    }

    // Optimistic: Clear content and swipes of current message
    setMessages((prev) =>
      prev.map((m) => (m.id === msgId ? { ...m, content: "", swipes: [], swipe_id: 0 } : m)),
    );

    setIsGenerating(true);
    setIsRetrying(false);
    const genId = Date.now();
    generationIdRef.current = genId;

    const performRegeneration = async () => {
      setIsGenerating(true);
      let retryScheduled = false;
      try {
        const janitorSessionToken = localStorage.getItem("janitor_session_token") || null;
        const janitorUserId = localStorage.getItem("janitor_user_id") || null;

        await invoke("regenerate_reply", {
          chatId: activeChatId,
          messageId: msgId,
          characterId: activeCharacterId,
          profileName: activeProfileName || "Default",
          presetName: activePresetFile || "Default",
          userName: activePersona?.name || "You",
          genId,
          customNudge,
          ragConfig: getRagConfig(),
          janitorSessionToken,
          janitorUserId
        });        await fetchMessages(activeChatId!);

        const latestMsgs = await invoke<Message[]>("get_messages_paged", { chatId: activeChatId, limit: 5, offset: 0 });
        const last = latestMsgs.find(m => m.id === msgId) || latestMsgs[0];
        if (last && checkContentForErrors(last.content)) {
             retryScheduled = attemptAutoRetry(last.content, performRegeneration);
             return;
        }
      } catch (e: any) {
        setIsGeneratingImage(false);
        setImageGenStatus(null);
        const errStr = e.toString();
        if (errStr.includes("Aborted")) {
            addToast(t('regenerationStopped', 'Regeneration stopped.'), "info");
            await fetchMessages(activeChatId!); // Restore previous state
        } else {
            retryScheduled = attemptAutoRetry(errStr, performRegeneration);
            if (!retryScheduled) {
                addToast(t('regenerationFailed', 'Regeneration failed: ') + errStr, "error");
                await fetchMessages(activeChatId!); // Restore previous state on error
            }
        }
      } finally {
        if (generationIdRef.current === genId && !retryScheduled) {
            setIsGenerating(false);
            setIsRetrying(false);
            setIsGeneratingImage(false);
            setImageGenStatus(null);
        }
      }
    };

    await performRegeneration();
  };

  const handleContinue = async (msgId: number) => {
    if (isGenerating) return;

    setIsGenerating(true);
    const genId = Date.now();
    generationIdRef.current = genId;

    const performContinue = async () => {
      setIsGenerating(true);
      let retryScheduled = false;
      try {
        const janitorSessionToken = localStorage.getItem("janitor_session_token") || null;
        const janitorUserId = localStorage.getItem("janitor_user_id") || null;

        const newText = await invoke<string>("continue_reply", {
          chatId: activeChatId,
          messageId: msgId,
          characterId: activeCharacterId,
          profileName: activeProfileName || "Default",
          presetName: activePresetFile || "Default",
          userName: activePersona?.name || "You",
          genId,
          ragConfig: getRagConfig(),
          janitorSessionToken,
          janitorUserId
        });
        await fetchMessages(activeChatId as number);
        
        if (checkContentForErrors(newText)) {
             await invoke("revert_message_tail", { messageId: msgId, textToStrip: newText });
             await fetchMessages(activeChatId as number);
             retryScheduled = attemptAutoRetry(newText, performContinue);
             return;
        }
      } catch (e: any) {
        setIsGeneratingImage(false);
        setImageGenStatus(null);
        const errStr = e.toString();
        if (errStr.includes("Aborted")) {
            addToast(t('continueStopped', 'Continue stopped.'), "info");
            await fetchMessages(activeChatId!);
        } else {
            retryScheduled = attemptAutoRetry(errStr, performContinue);
            if (!retryScheduled) {
                addToast(t('continueFailed', 'Continue failed: ') + errStr, "error");
                await fetchMessages(activeChatId!);
            }
        }
      } finally {
        if (generationIdRef.current === genId && !retryScheduled) {
            setIsGenerating(false);
            setIsRetrying(false);
            setIsGeneratingImage(false);
            setImageGenStatus(null);
        }
      }
    };

    await performContinue();
  };

  const handleImpersonate = async () => {
    if (isGenerating) return;

    setIsGenerating(true);
    const genId = Date.now();
    generationIdRef.current = genId;

    const performImpersonate = async () => {
      setIsGenerating(true);
      let retryScheduled = false;
      try {
        const janitorSessionToken = localStorage.getItem("janitor_session_token") || null;
        const janitorUserId = localStorage.getItem("janitor_user_id") || null;

        const generatedText = await invoke<string>("impersonate_user", { 
          chatId: activeChatId,
          characterId: activeCharacterId,
          profileName: activeProfileName || "Default",
          presetName: activePresetFile || "Default",
          userName: activePersona?.name || "You",
          genId,
          userInput: inputValue,
          ragConfig: getRagConfig(),
          janitorSessionToken,
          janitorUserId
        });        
        setInputValue(generatedText);
      } catch (e: any) {
        const errStr = e.toString();
        if (errStr.includes("Aborted")) {
            addToast(t('impersonationStopped', 'Impersonation stopped.'), "info");
        } else {
            retryScheduled = attemptAutoRetry(errStr, performImpersonate);
            if (!retryScheduled) addToast(t('impersonationFailed', 'Impersonation failed: ') + errStr, "error");
        }
      } finally {
        if (generationIdRef.current === genId && !retryScheduled) {
            setIsGenerating(false);
            setIsRetrying(false);
        }
      }
    };

    await performImpersonate();
  };

  const handleStartEdit = (msg: Message) => {
    setEditingMessageId(msg.id);
    setEditContent(msg.content);
  };

  const handleSaveEdit = async () => {
    if (editingMessageId) {
      try {
        await invoke("edit_message", {
          id: editingMessageId,
          content: editContent,
        });
        await fetchMessages(activeChatId!);
        triggerAutoSync(activeChatId!);
        setEditingMessageId(null);
      } catch (e) {
        console.error(e);
      }
    }
  };

  const handleToggleExclude = async (msgId: number, excluded: boolean) => {
    try {
      await invoke("set_message_prompt_excluded", {
        id: msgId,
        excluded: !excluded,
      });
      await fetchMessages(activeChatId!);
      triggerAutoSync(activeChatId!);
    } catch (e) {
      console.error(e);
    }
  };

  const handleContextOverflow = async () => {
    if (!activeChatId) return;
    try {
      const count = await invoke<number>("auto_exclude_context_overflow", {
        chatId: activeChatId,
        excludePercent: 50,
      });
      await fetchMessages(activeChatId);
      triggerAutoSync(activeChatId);
      if (count > 0) {
        addToast(t('trimmedContextOverflow', 'Moved {{count}} oldest messages to hidden (context overflow)', { count }), "info");
      } else {
        addToast(t('noActiveMessagesToHide', 'No active messages to hide'), "info");
      }
    } catch (e) {
      addToast(t('contextOverflowFailed', 'Context overflow failed: ') + e, "error");
    }
  };

  const handleDelete = async (mode: "swipe" | "message" | "branch") => {
    if (deletingMessageId && activeChatId) {
      if (deletingMessageId < 0) {
          addToast(t('cannotDeleteGeneratingMessage', 'Cannot delete a message that is still generating.'), "error");
          setDeletingMessageId(null);
          return;
      }
      
      // Prevent deleting the very first message
      if (messages.length > 0 && messages[0].id === deletingMessageId) {
          addToast(t('cannotDeleteGreetingMessage', 'Cannot delete the greeting message.'), "info");
          setDeletingMessageId(null);
          return;
      }

      try {
        await invoke("delete_message", {
          id: deletingMessageId,
          mode,
          chatId: activeChatId,
        });
        await fetchMessages(activeChatId!);
        triggerAutoSync(activeChatId);
        setDeletingMessageId(null);
      } catch (e) {
        console.error(e);
      }
    }
  };

  const handleBranch = async (msgId: number) => {
    if (!activeChatId) return;
    let newName = prompt("Branch Name:", `${activeChat?.name} (Branch)`);
    if (newName === null) return;
    if (newName.trim() === "") newName = t('valBranch', '{{val}} (Branch)', { val: activeChat?.name });

    if (newName) {
      try {
        const newChatId = await invoke<number>("branch_chat", {
          chatId: activeChatId,
          fromMsgId: msgId,
          newName: newName,
        });
        setActiveChatId(newChatId);
      } catch (e) {
        addToast(t('failedToBranch', 'Failed to branch: ') + e, "error");
      }
    }
  };

  const handleStop = async () => {
    if (retryTimeoutRef.current) {
        clearTimeout(retryTimeoutRef.current);
        retryTimeoutRef.current = null;
    }
    generationIdRef.current = 0;
    setIsRetrying(false);
    setIsGenerating(false);
    await invoke("stop_generation");
  };

  // --- EFFECTS ---

  const activeChatIdRef = useRef(activeChatId);
  useEffect(() => {
    activeChatIdRef.current = activeChatId;
  }, [activeChatId]);

  useEffect(() => {
    invoke<string | null>("get_startup_error").then((err) => {
      if (err) {
        addToast(err, "error");
        console.error("STARTUP ERROR:", err);
      }
    });

    // --- PLUGIN SYSTEM LOADER ---
    const loadPlugins = async () => {
        try {
            const scripts = await invoke<string[]>("get_extension_scripts");
            if (scripts.length > 0) {
                console.log(`[Plugin Loader] Found ${scripts.length} extensions. Loading...`);
                let loaded = 0;
                for (const script of scripts) {
                    try {
                        // Secure evaluation inside the app context
                        const fn = new Function(script);
                        fn();
                        loaded++;
                    } catch (err) {
                        console.error("[Plugin Loader] Failed to execute script:", err);
                    }
                }
                console.log(`[Plugin Loader] Successfully loaded ${loaded} plugins.`);
                TavernAPI.emit("on_app_ready", { totalPlugins: loaded });
            }
        } catch (e) {
            console.error("[Plugin Loader] Error fetching scripts from backend:", e);
        }
    };
    loadPlugins();
    // ----------------------------

    refreshCharacters();
    refreshGroups();
    refreshPersonas();
    fetchModelName();
  }, []); // Initial load

  useEffect(() => {
    const unlistenBackendLog = listen<string>("backend-log", (event) => {
        logger.addLog('info', [event.payload]);
    });

    const unlistenSpeaker = listen<{sender_id: number, sender_name: string}>("speaker_determined", (event) => {
        setMessages((prev) => {
            const last = prev[prev.length - 1];
            if (last && last.id === -1 && last.role === "char") {
                return [
                    ...prev.slice(0, -1),
                    { ...last, sender_id: event.payload.sender_id, sender_name: event.payload.sender_name }
                ];
            }
            return prev;
        });
    });

    const unlistenToken = listen<StreamPayload>("stream-token", (event) => {
      if (event.payload.gen_id && event.payload.gen_id !== generationIdRef.current) return;
      
      setMessages((prev) => {
        const { content, target_id } = event.payload;
        
        if (target_id) {
            return prev.map(m => {
                if (m.id === target_id) {
                    const newContent = m.content + content;
                    let newSwipes = m.swipes ? [...m.swipes] : [];
                    if (newSwipes.length > 0) {
                        const sIdx = m.swipe_id || 0;
                        if (sIdx < newSwipes.length) newSwipes[sIdx] = newContent;
                    }
                    return { ...m, content: newContent, swipes: newSwipes, display_content: undefined };
                }
                return m;
            });
        }

        const last = prev[prev.length - 1];
        if (last && last.role === "char") {
          return [
            ...prev.slice(0, -1),
            { ...last, content: last.content + content, display_content: undefined },
          ];
        }
        return prev;
      });
    });

    const unlistenStopped = listen("generation-stopped", () => {
      setIsGenerating(false);
      setIsGeneratingImage(false);
      setImageGenStatus(null);
      setMessages(prev => prev.filter(m => m.id !== -1));
      if (activeChatIdRef.current) fetchMessages(activeChatIdRef.current);
    });

    const unlistenFinish = listen("generation_finished", async () => {
      setIsGeneratingImage(false);
      setImageGenStatus(null);
      if (activeChatIdRef.current) fetchMessages(activeChatIdRef.current);

      if (localStorage.getItem("rag_enabled") === "true" && activeChatIdRef.current) {
          const ragChunkSize = parseInt(localStorage.getItem("rag_chunk_size") || "4");
          const ragOverlap = parseInt(localStorage.getItem("rag_overlap") || "1");
          invoke("build_chat_index", { chatId: activeChatIdRef.current, chunkSize: ragChunkSize, overlap: ragOverlap, config: getRagConfig() })
             .then(count => console.log(`RAG Indexed ${count} chunks in background.`))
             .catch(e => console.error("RAG background indexing failed", e));
      }
    });

    const unlistenRag = listen<{count: number}>("rag_status", (e) => {
        addToast(t('ragMemoriesRecalled', 'Recalled {{count}} past memories!', { count: e.payload.count }), "info");
    });
    const unlistenToast = listen<{message: string, type: string}>("toast-message", (e) => {
        addToast(e.payload.message, e.payload.type as any);
    });

    const unlistenBg = listen<string>("set-background", (e) => {
        setBgImage(e.payload);
        addToast(t('backgroundUpdated', 'Background updated'), "success");
    });

    const unlistenStyle = listen<"bubbles" | "document">("set-style", (e) => {
        setChatStyle(e.payload);
        addToast(t('chatStyleUpdated', 'Chat style updated'), "success");
    });

    const unlistenPopup = listen<string>("show-popup", (e) => {
        setPopupContent(e.payload);
    });

    const unlistenPromptImage = listen<string>("prompt-image-generation", (e) => {
        setImageGenPrompt(e.payload);
        setIsToolImageGen(true);
    });

    const unlistenImgCompleted = listen<{ filename: string }>("image-gen-completed", (e) => {
        const filename = e.payload?.filename;
        if (!filename) return;
        setIsGeneratingImage(false);
        setImageGenStatus(null);
        setMessages(prev => {
            const last = prev[prev.length - 1];
            if (last && (last.role === "char" || last.id === -1)) {
                const existing = last.images || [];
                if (!existing.includes(filename)) {
                    return [
                        ...prev.slice(0, -1),
                        { ...last, images: [...existing, filename] }
                    ];
                }
            }
            return prev;
        });
    });

    const unlistenImgReset = listen("image-gen-reset", () => {
        setIsGeneratingImage(false);
        setImageGenStatus(null);
    });

    const unlistenImgFailed = listen<{ error?: string }>("image-gen-failed", (e) => {
        setIsGeneratingImage(false);
        setImageGenStatus(null);
        if (e.payload?.error) {
            addToast(t('imageGenerationFailed', 'Image generation failed: ') + e.payload.error, "error");
        }
    });

    const unlistenNavigateModule = listen<{ identifier: string; name?: string; ts?: number }>(
      "navigate-to-prompt-module",
      (event) => {
        if (!event.payload?.identifier) return;
        setTargetPromptModule({
          identifier: event.payload.identifier,
          name: event.payload.name,
          ts: event.payload.ts || Date.now(),
        });
        setCurrentView("settings");
      }
    );

    return () => {
      unlistenBackendLog.then((f) => f());
      unlistenSpeaker.then((f) => f());
      unlistenToken.then((f) => f());
      unlistenStopped.then((f) => f());
      unlistenFinish.then((f) => f());
      unlistenRag.then((f) => f());
      unlistenToast.then((f) => f());
      unlistenBg.then((f) => f());
      unlistenStyle.then((f) => f());
      unlistenPopup.then((f) => f());
      unlistenPromptImage.then((f) => f());
      unlistenImgCompleted.then((f) => f());
      unlistenImgReset.then((f) => f());
      unlistenImgFailed.then((f) => f());
      unlistenNavigateModule.then((f) => f());
    };
  }, [fetchMessages]);

    useEffect(() => {
      if (activeCharacterId !== null) refreshChats(activeCharacterId, activeGroupId);
    }, [activeCharacterId, activeGroupId, refreshChats]);

    useEffect(() => {      
      let isCurrent = true;
      if (activeChatId) {
          const chat = chats.find(c => c.id === activeChatId);
          setChatMemory(chat?.memory || "");
          setIsLoadingChat(true);
          setMessages([]); 
          
          // Fetch manually here to handle race conditions during rapid chat switching
          const limit = parseInt(localStorage.getItem("ui_msg_limit") || "50");
          invoke<Message[]>("get_messages_paged", {
            chatId: activeChatId,
            limit,
            offset: 0,
          }).then((newMsgs) => {
            if (isCurrent) {
              setMessages(newMsgs);
              setOffset(limit);
              setHasMore(newMsgs.length === limit);
              setIsLoadingChat(false);
            }
          }).catch((err) => {
            console.error(err);
            if (isCurrent) setIsLoadingChat(false);
          });
      } else {
          setChatMemory("");
          setMessages([]);
          setIsLoadingChat(false);
      }
      return () => { isCurrent = false; };
    }, [activeChatId, chats]);

  // Aggressive Scroll on Load (to handle async image loading)

  useEffect(() => {
    if (currentView === "chat" && activeChatId && messages.length > 0) {
      const interval = setInterval(() => {
        if (chatContainerRef.current) {
          chatContainerRef.current.scrollTop =
            chatContainerRef.current.scrollHeight;
        }
      }, 100);

      const timeout = setTimeout(() => clearInterval(interval), 1000);

      return () => {
        clearInterval(interval);
        clearTimeout(timeout);
      };
    }
  }, [activeChatId, messages.length, currentView]); // Trigger on load, new messages, and view switch

  // Scroll on Streaming (Sticky Bottom)
  useEffect(() => {
    if (isGenerating && chatContainerRef.current) {
      const { scrollTop, scrollHeight, clientHeight } = chatContainerRef.current;
      const isNearBottom = scrollHeight - scrollTop - clientHeight < 100; // 100px threshold
      
      if (isNearBottom) {
        chatContainerRef.current.scrollTop = scrollHeight;
      }
    }
  }, [messages, isGenerating]);

  // --- RENDER ---

  const bgLayer = (
      <div className="fixed inset-0 z-0 pointer-events-none select-none">
          {bgImage && <div className="absolute inset-0 bg-cover bg-center transition-all duration-700 ease-in-out" style={{backgroundImage: `url('${bgImage}')`}} />}
          <div className={`absolute inset-0 ${bgImage ? "bg-gray-950/85 backdrop-blur-[3px]" : "bg-gray-950"}`} />
      </div>
  );

    if (currentView === "settings")
      return (
        <>
          {bgLayer}
          <div className="relative z-10 h-full">
              <Settings
                onBack={() => {
                    if (dataChangedRef.current) {
                        console.log("APP: Cloud changes detected. Deep refresh...");
                        refreshCharacters();
                        refreshGroups();
                        refreshPersonas();
                        fetchQuickReplies();
                        if (activeCharacterId !== null) refreshChats(activeCharacterId, activeGroupId);
                        dataChangedRef.current = false;
                    } else {
                        console.log("APP: UI settings only. Fast close.");
                        // We still refresh personas because they are fast and can be edited in settings
                        refreshPersonas();
                        fetchModelName();
                    }
                    
                    setActivePresetFile(localStorage.getItem("active_preset"));
                    setContentScale(parseFloat(localStorage.getItem("ui_content_scale") || "1.0"));
                    setChatStyle((localStorage.getItem("ui_chat_style") as any) || "bubbles");
                    setCurrentView("chat");
                }}
                markDataChanged={markDataChanged}
          chatId={activeChatId}
          characterId={activeCharacterId}
          addToast={addToast}
          bgMode={bgMode}
          setBgMode={setBgMode}
          setCustomBg={setCustomBg}
          retryEnabled={retryEnabled}
          setRetryEnabled={setRetryEnabled}
          retryTriggers={retryTriggers}
          setRetryTriggers={setRetryTriggers}
          retryDelay={retryDelay}
          setRetryDelay={setRetryDelay}
          targetPromptModule={targetPromptModule}
          onClearTargetPromptModule={() => setTargetPromptModule(null)}
        />
        </div>
        <ToastContainer toasts={toasts} onClose={removeToast} />
      </>
    );

  if (currentView === "character_editor")
    return (
      <>
        {bgLayer}
        <div className="relative z-10 h-full overflow-hidden">
            {activeCharacter && (
                <CharacterEditor
                    character={activeCharacter}
                    onSave={handleUpdateCharacter}
                    onCancel={() => setCurrentView("chat")}
                    addToast={addToast}
                />
            )}
        </div>
        <ToastContainer toasts={toasts} onClose={removeToast} />
      </>
    );

  if (currentView === "character_select")
    return (
      <>
        {bgLayer}
        <div className="relative z-10 h-full flex flex-col bg-gray-950">
            <div className="flex items-center justify-between m-4 gap-3">
              <div className="flex bg-black/50 p-1 rounded-xl w-fit">
                <button 
                  onClick={() => setSelectMode("characters")}
                  className={`px-4 py-2 rounded-lg text-sm font-bold transition ${selectMode === "characters" ? "bg-indigo-600 text-white" : "text-gray-400 hover:text-white"}`}
                >
                  {t('characters', 'Characters')}
                </button>
                <button 
                  onClick={() => setSelectMode("groups")}
                  className={`px-4 py-2 rounded-lg text-sm font-bold transition ${selectMode === "groups" ? "bg-emerald-600 text-white" : "text-gray-400 hover:text-white"}`}
                >
                  {t('groups', 'Groups')}
                </button>
              </div>
              <button
                onClick={() => setCurrentView("settings")}
                title="Settings"
                className="p-3 bg-black/50 hover:bg-white/10 rounded-xl text-gray-400 hover:text-white transition shrink-0"
              >
                <SettingsIcon size={20} />
              </button>
            </div>
            
            <div className="flex-1 min-h-0">
            {selectMode === "characters" ? (
              <CharacterSelect
                characters={characters}
                onSelect={(id) => {
                  setActiveCharacterId(id);
                  setActiveGroupId(null);
                  setActiveChatId(null);
                  setMessages([]);
                  setCurrentView("chat");
                }}
                onCreate={handleCreateCharacter}
                onImport={handleImportCharacter}
                refreshCharacters={refreshCharacters}
                addToast={addToast}
              />
            ) : (
              <GroupSelect
                groups={groups}
                characters={characters}
                onSelect={(id) => {
                  setActiveGroupId(id);
                  setActiveCharacterId(0); // System character handles groups
                  setActiveChatId(null);
                  setMessages([]);
                  setCurrentView("chat");
                }}
                onCreate={handleCreateGroup}
                onDelete={handleDeleteGroup}
              />
            )}
            </div>
        </div>
        <ToastContainer toasts={toasts} onClose={removeToast} />
      </>
    );

  return (
    <div className="flex h-dvh bg-transparent text-gray-100 font-sans overflow-hidden relative">
      {bgLayer}
      
      <div className="absolute inset-0 z-10 flex min-w-0">
      {/* MOBILE OVERLAY */}
      {isCompactViewport && sidebarVisible && (
        <div
          className="fixed inset-0 z-40 bg-black/60 backdrop-blur-sm animate-in fade-in"
          onClick={() => setSidebarVisible(false)}
        />
      )}

      <Sidebar isMobile={isMobile} isCompact={isCompactViewport} isTouch={isTouchInput} sidebarVisible={sidebarVisible} setSidebarVisible={setSidebarVisible} setCurrentView={setCurrentView} handleNewChat={handleNewChat} handleImportChat={handleImportChat} chats={chats} activeChatId={activeChatId} characterId={activeCharacterId} setActiveChatId={setActiveChatId} handleRenameChat={handleRenameChat} handleDeleteChat={handleDeleteChat} addToast={addToast} onPresetChange={(presetName) => setActivePresetFile(presetName)} />

      {/* MAIN VIEW */}
      <main className="flex-1 flex flex-col min-w-0 relative">
        {/* HEADER */}
        <ChatHeader
          modelName={modelName}
          activeProfileName={activeProfileName}
          activeCharacter={activeCharacter ?? null}
          activeGroupId={activeGroupId}
          activeGroup={activeGroup ?? null}
          autoSyncStatus={autoSyncStatus}
          onToggleSidebar={() => setSidebarVisible(!sidebarVisible)}
          onEditCharacter={() => setCurrentView("character_editor")}
          onEditGroup={() => setIsEditingGroup(true)}
          onExportChat={handleExportChat}
          onStats={fetchStats}
          onPersona={() => setShowPersonaModal(true)}
          onSettings={() => setCurrentView("settings")}
          addToast={addToast}
          onModelChanged={(newModel) => setModelName(newModel)}
          onProfileChanged={async (newProfile) => {
            setActiveProfileName(newProfile);
            localStorage.setItem("active_profile", newProfile);
            await fetchModelName();
            try {
              const prof = await loadConnectionProfileFile(newProfile);
              if (prof.linked_preset && prof.linked_preset.trim()) {
                setActivePresetFile(prof.linked_preset.trim());
                localStorage.setItem("active_preset", prof.linked_preset.trim());
              }
            } catch (e) {
              console.error(e);
            }
          }}
        />

        {/* MESSAGES */}
        <div
          ref={chatContainerRef}
          className="flex-1 overflow-y-auto p-4 space-y-6 custom-scrollbar"
        >
          {isLoadingChat ? (
            <ChatSkeleton chatStyle={chatStyle} />
          ) : (
            <>
              {hasMore && (
                <div className="flex justify-center py-2">
                  <button
                    onClick={handleLoadMore}
                    className="text-xs text-gray-500 hover:text-white bg-gray-800/50 px-3 py-1 rounded-full transition hover:bg-gray-700"
                  >
                    {t('loadPreviousMessages', 'Load previous messages...')}
                  </button>
                </div>
              )}
          {messages.map((msg, index) => {
            const isUser = msg.role === "user";
            let avatarSrc = "default.png";
            let name = "Unknown";
            const char = characters.find((c) => c.id === activeCharacterId);
            
            if (isUser) {
                avatarSrc = activePersona?.avatar || "user_default.png";
                name = activePersona?.name || "You";
            } else if (activeGroupId && msg.sender_id) {
                const sender = characters.find(c => c.id === msg.sender_id);
                avatarSrc = sender?.avatar || "default.png";
                name = sender?.name || msg.sender_name || "Bot";
            } else {
                avatarSrc = char?.avatar || "default.png";
                name = char?.name || "Bot";
            }

            // Inject Alt Greetings for the very first message
            let displaySwipes = msg.swipes ? [...msg.swipes] : [];
            if (index === 0 && !isUser && char?.alternate_greetings) {
                try {
                    const alts = JSON.parse(char.alternate_greetings);
                    if (Array.isArray(alts)) {
                        alts.forEach(alt => {
                            if (alt && alt.trim() && !displaySwipes.includes(alt) && alt !== msg.content) {
                                displaySwipes.push(alt);
                            }
                        });
                    }
                } catch(e) {}
            }

            // --- DOCUMENT MODE ---
            if (chatStyle === "document") {
                return (
                    <div 
                        key={msg.id} 
                        className={`group w-full py-4 border-b border-white/5 last:border-0 hover:bg-white/[0.02] transition-colors px-4 md:px-0 ${msg.extra?.exclude_from_prompt ? "opacity-40" : ""}`}
                        onClick={() => isTouchInput && setActiveMessageId(activeMessageId === msg.id ? null : msg.id)}
                    >
                        <div className="max-w-4xl mx-auto">
                             <div className="flex items-center justify-between mb-2">
                                 <div className="flex items-center gap-3">
                                     <div className="shrink-0">
                                        <Avatar src={avatarSrc} name={name} size="xs" type={isUser ? "user" : "char"} zoomable={true} />
                                     </div>
                                     <span className={`font-bold text-sm ${isUser ? 'text-indigo-400' : 'text-emerald-400'}`}>{name}</span>
                                     <span className="text-[10px] text-gray-600 font-mono hidden sm:inline-block">{new Date(msg.timestamp).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'})}</span>
                                 </div>
                                 
                                 <div className="flex items-center gap-2">
                                     {displaySwipes.length > 1 && (
                                         <div className="flex items-center gap-1 text-[10px] text-gray-500 bg-gray-800/50 rounded px-1.5 py-0.5 border border-white/5">
                                             <button onClick={(e) => { e.stopPropagation(); handleSwipe(msg.id, "left", msg.swipe_id||0, displaySwipes.length); }} className="hover:text-white"><ChevronLeft size={10}/></button>
                                             <span className="font-mono">{(msg.swipe_id || 0) + 1}/{displaySwipes.length}</span>
                                             <button onClick={(e) => { e.stopPropagation(); handleSwipe(msg.id, "right", msg.swipe_id||0, displaySwipes.length); }} className="hover:text-white"><ChevronRight size={10}/></button>
                                         </div>
                                      )}
                                      <MessageActions
                                        message={msg}
                                        isUser={isUser}
                                        isFirst={!hasMore && index === 0}
                                        variant="document"
                                        isMobile={isTouchInput}
                                        activeMessageId={activeMessageId}
                                        onContinue={handleContinue}
                                        onRegenerate={handleRegenerate}
                                        onBranch={handleBranch}
                                        onEdit={handleStartEdit}
                                        onToggleExclude={handleToggleExclude}
                                        onDelete={setDeletingMessageId}
                                        showGenerationActions
                                        isGenerating={isGenerating}
                                      />
                                  </div>
                              </div>

                             <div className="min-w-0 pl-0 md:pl-0">
                                 {editingMessageId === msg.id ? (
                                    <div className="w-full">
                                        <AutoResizeTextarea 
                                            value={editContent} 
                                            onChange={e => setEditContent(e.target.value)} 
                                            className="w-full bg-transparent text-gray-100 p-0 border-0 focus:ring-0 focus:outline-none text-base leading-relaxed font-sans" 
                                            placeholder={t('editMessage', 'Edit message...')}
                                            autoFocus
                                        />
                                        <div className="flex gap-2 mt-2 justify-end">
                                            <button onClick={() => setEditingMessageId(null)} className="text-xs text-gray-500 hover:text-white px-3 py-1">{t('cancel', 'Cancel')}</button>
                                            <button onClick={handleSaveEdit} className="text-xs bg-indigo-600 hover:bg-indigo-500 text-white px-3 py-1 rounded-lg font-bold">{t('save', 'Save')}</button>
                                        </div>
                                    </div>
                                 ) : (
                                     <MessageContent 
                                         content={msg.display_content || displaySwipes[msg.swipe_id || 0] || msg.content} 
                                         isUser={isUser} 
                                         scale={contentScale} 
                                         userName={activePersona?.name} 
                                         charName={activeCharacter?.name} 
                                         images={msg.images}
                                         liveImageStatus={isGeneratingImage && !isUser && (index === messages.length - 1 || msg.id === -1) ? imageGenStatus : null}
                                     />
                                 )}
                             </div>
                        </div>
                    </div>
                );
            }

            // --- BUBBLES MODE ---
            return (
              <div
                key={msg.id}
                className={`flex gap-3 max-w-[90%] group ${isUser ? "ml-auto flex-row-reverse" : ""} ${msg.extra?.exclude_from_prompt ? "opacity-40" : ""}`}
              >
                <Avatar
                  src={avatarSrc}
                  name={name}
                  size="sm"
                  type={isUser ? "user" : "char"}
                  zoomable={true}
                />
                <div
                  className={`flex flex-col ${isUser ? "items-end" : "items-start"} min-w-0 flex-1`}
                >
                  <div className="flex items-center gap-2 mb-1 px-1">
                    <span className="text-[11px] font-bold text-gray-500 uppercase tracking-widest">
                      {name}
                    </span>
                    {displaySwipes.length > 1 && (
                        <div className="flex items-center gap-1 text-[9px] text-gray-600 bg-gray-900/50 rounded px-1.5 py-0.5 border border-white/5">
                            <button onClick={() => handleSwipe(msg.id, "left", msg.swipe_id||0, displaySwipes.length)} className="hover:text-white"><ChevronLeft size={8}/></button>
                            <span>{(msg.swipe_id || 0) + 1}/{displaySwipes.length}</span>
                            <button onClick={() => handleSwipe(msg.id, "right", msg.swipe_id||0, displaySwipes.length)} className="hover:text-white"><ChevronRight size={8}/></button>
                        </div>
                    )}
                  </div>

                  {editingMessageId === msg.id ? (
                    <div className="w-full">
                      <AutoResizeTextarea
                        value={editContent}
                        onChange={(e) => setEditContent(e.target.value)}
                        className="w-full bg-gray-800 text-gray-100 rounded-xl p-3 border border-indigo-500 focus:outline-none text-sm leading-relaxed"
                        autoFocus
                      />
                      <div className="flex justify-end gap-2 mt-2">
                        <button
                          onClick={() => setEditingMessageId(null)}
                          className="p-1.5 bg-gray-700 text-gray-300 rounded-lg hover:bg-gray-600"
                        >
                          <X size={14} />
                        </button>
                        <button
                          onClick={handleSaveEdit}
                          className="p-1.5 bg-indigo-600 text-white rounded-lg hover:bg-indigo-500"
                        >
                          <Check size={14} />
                        </button>
                      </div>
                    </div>
                                       ) : (
                                           <>
                                                                   <div
                                                                     className={`relative px-4 py-3 rounded-2xl shadow-sm ${isUser ? "bg-indigo-600 text-white rounded-tr-none" : "bg-gray-950 border border-gray-800 text-gray-100 rounded-tl-none"}`}>
                                                                     <MessageContent
                                                                       content={msg.display_content || displaySwipes[msg.swipe_id || 0] || msg.content}
                                                                       isUser={isUser}
                                                                       scale={contentScale}
                                                                       userName={activePersona?.name}
                                                                       charName={char?.name}
                                                                       images={msg.images}
                                                                       liveImageStatus={isGeneratingImage && !isUser && (index === messages.length - 1 || msg.id === -1) ? imageGenStatus : null}
                                                                     />                                                   
                                                    <MessageActions
                                                      message={msg}
                                                      isUser={isUser}
                                                      isFirst={!hasMore && index === 0}
                                                      variant="bubbles"
                                                      isMobile={isTouchInput}
                                                      activeMessageId={activeMessageId}
                                                      onContinue={handleContinue}
                                                      onRegenerate={handleRegenerate}
                                                      onBranch={handleBranch}
                                                      onEdit={handleStartEdit}
                                                      onToggleExclude={handleToggleExclude}
                                                      onDelete={setDeletingMessageId}
                                                    />{" "}
                       </div>

                      {!isUser && (
                        <div className="flex gap-2 mt-1 text-gray-500 items-center select-none px-1">
                          {msg.swipes && msg.swipes.length > 1 && (
                            <div className="flex items-center bg-gray-800/50 rounded-lg border border-white/5 overflow-hidden">
                              <button
                                onClick={() =>
                                  handleSwipe(
                                    msg.id,
                                    "left",
                                    msg.swipe_id || 0,
                                    msg.swipes!.length,
                                  )
                                }
                                className="p-1 hover:bg-white/10 transition"
                              >
                                <ChevronLeft size={12} />
                              </button>
                              <span className="text-[9px] px-1.5 font-mono text-gray-400">
                                {(msg.swipe_id || 0) + 1}/{msg.swipes.length}
                              </span>
                              <button
                                onClick={() =>
                                  handleSwipe(
                                    msg.id,
                                    "right",
                                    msg.swipe_id || 0,
                                    msg.swipes!.length,
                                  )
                                }
                                className="p-1 hover:bg-white/10 transition"
                              >
                                <ChevronRight size={12} />
                              </button>
                            </div>
                          )}
                          {index === messages.length - 1 && (
                            <div className="flex gap-1 items-center">
                              <button
                                onClick={() => handleContinue(msg.id)}
                                className="p-1.5 hover:text-white hover:bg-white/5 rounded-lg transition"
                                title={t('continue', 'Continue')}
                              >
                                <FilePlus size={12} />
                              </button>
                              <button
                                onClick={() => handleRegenerate(msg.id)}
                                className="p-1.5 hover:text-white hover:bg-white/5 rounded-lg transition"
                                title="Regenerate"
                              >
                                <RefreshCw
                                  size={12}
                                  className={isGenerating ? "animate-spin" : ""}
                                />
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              </div>
            );
          })}
            </>
          )}
          <div ref={messagesEndRef} />
        </div>

        <MessageInput quickReplies={quickReplies} showQR={showQR} setShowQR={setShowQR} attachedImages={attachedImages} setAttachedImages={setAttachedImages} showInputMenu={showInputMenu} setShowInputMenu={setShowInputMenu} setShowMemoryModal={setShowMemoryModal} chatMemory={chatMemory} handleImpersonate={handleImpersonate} handleExportChat={handleExportChat} handleGenerateImage={handleGenerateImage} fileInputRef={fileInputRef} handleImageSelect={handleImageSelect} inputValue={inputValue} setInputValue={setInputValue} handlePaste={handlePaste} handleSendMessage={handleSendMessage} handleStop={handleStop} isGenerating={isGenerating} isRetrying={isRetrying} activeChatId={activeChatId} activePersonaName={activePersona?.name || "You"} isMobile={isMobile} />

        {/* MODALS */}
        {isEditingGroup && activeGroup && (
          <GroupEditor
            group={activeGroup}
            allCharacters={characters}
            onClose={() => setIsEditingGroup(false)}
            onSave={() => {
              setIsEditingGroup(false);
              refreshGroups();
            }}
          />
        )}

        {pendingManualGeneration && activeGroup && (
          <div className="fixed inset-0 z-[100] bg-black/90 backdrop-blur-md flex items-center justify-center p-4 animate-in fade-in" style={{ paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)' }}>
            <div className="bg-gray-900 border border-white/10 rounded-2xl w-full max-w-sm flex flex-col shadow-2xl">
              <div className="p-4 border-b border-white/10 shrink-0">
                <h2 className="text-lg font-bold text-white">{t('selectNextSpeaker', 'Select Next Speaker')}</h2>
                <p className="text-xs text-gray-400 mt-1">{t('manualRoutingStrategyIsActive', 'Manual Routing Strategy is active.')}</p>
              </div>
              <div className="p-2 max-h-60 overflow-y-auto custom-scrollbar space-y-1">
                {manualGenerationMembers.map(char => {
                  return (
                    <button
                      key={char.id}
                      onClick={() => pendingManualGeneration(char.id)}
                      className="w-full flex items-center gap-3 p-3 rounded-xl hover:bg-white/5 transition text-left"
                    >
                      <Avatar src={char.avatar} name={char.name} size="sm" />
                      <span className="font-medium text-sm text-gray-200">{char.name}</span>
                    </button>
                  );
                })}
              </div>
              <div className="p-3 border-t border-white/10 flex justify-end">
                <button
                  onClick={() => setPendingManualGeneration(null)}
                  className="px-4 py-2 text-sm text-gray-400 hover:text-white"
                >
                  {t('cancel', 'Cancel')}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Image Generation Prompt Editor Modal */}
        {imageGenPrompt !== null && (
          <div className="fixed inset-0 z-[100] bg-black/90 backdrop-blur-md flex items-center justify-center p-4 animate-in fade-in" style={{ paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)' }}>
            <div className="bg-gray-900 border border-white/10 rounded-2xl w-full max-w-lg flex flex-col shadow-2xl">
              <div className="p-4 border-b border-white/10 shrink-0">
                <h2 className="text-lg font-bold text-white">{t('editPromptsBeforeGeneration', 'Edit Prompts Before Generation')}</h2>
                <p className="text-xs text-gray-400 mt-1">{t('reviewTheSdTags', 'Review the tags generated by the LLM. You can edit them before sending to the SD API.')}</p>
              </div>
              <div className="p-4">
                <textarea
                  value={imageGenPrompt}
                  onChange={(e) => setImageGenPrompt(e.target.value)}
                  className="w-full bg-black/30 border border-white/10 rounded-xl p-3 text-sm text-white focus:border-indigo-500 outline-none resize-none min-h-[120px]"
                />
              </div>
              <div className="p-4 border-t border-white/10 flex justify-end gap-2">
                <button
                  onClick={handleCancelImageGen}
                  className="px-4 py-2 text-sm text-gray-400 hover:text-white"
                >
                  {t('cancel', 'Cancel')}
                </button>
                <button
                  onClick={() => handleConfirmImageGen(imageGenPrompt)}
                  className="px-4 py-2 text-sm bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg transition flex items-center gap-2"
                >
                  {isGeneratingImage ? <RefreshCw size={14} className="animate-spin" /> : <Image size={14} />}
                  {t('generate', 'Generate')}
                </button>
              </div>
            </div>
          </div>
        )}

        {showStatsModal && chatStats && activeChatId !== null && (
          <StatsModal
            stats={chatStats}
            chatId={activeChatId}
            profileName={activeProfileName}
            onTrim={handleContextOverflow}
            onClose={() => setShowStatsModal(false)}
          />
        )}

        {showMemoryModal && activeChatId && (
          <ChatMemoryModal
            chatId={activeChatId}
            initialMemory={chatMemory}
            activeProfileName={activeProfileName}
            activePresetFile={activePresetFile}
            onClose={() => setShowMemoryModal(false)}
            onSave={(newMem) => setChatMemory(newMem)}
          />
        )}

        {regenGreetingModal !== null && (
          <div className="absolute inset-0 z-[60] bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in" style={{ paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)' }}>
            <div className="bg-gray-800 rounded-2xl w-full max-w-lg border border-white/10 shadow-2xl flex flex-col">
              <div className="p-4 border-b border-white/10 flex justify-between items-center">
                <h3 className="font-bold flex items-center gap-2">
                  <RefreshCw size={18} className="text-emerald-400" /> {t('regenerateGreeting', 'Regenerate Greeting')}
                </h3>
                <button
                  onClick={() => setRegenGreetingModal(null)}
                  className="text-gray-500 hover:text-white"
                >
                  <X size={20} />
                </button>
              </div>
              <div className="p-4 space-y-4">
                <p className="text-sm text-gray-400">
                  {t('youCanRandomizeTheFirstMessageUsingTheDefaultPresetRandomizerOrWriteACustomScenarioNudgeToSteerTheRoleplay', 'You can randomize the first message using the default preset randomizer, or write a custom scenario nudge to steer the roleplay.')}
                </p>
                <textarea
                  className="w-full bg-gray-900 border border-white/10 rounded-xl p-3 text-sm text-gray-200 outline-none focus:border-emerald-500/50 resize-none h-32 custom-scrollbar"
                  placeholder={t('optionalTellTheBotHowToStartTheRoleplayEgYouAreSittingAtTheBarWhenIWalkIn', 'Optional: Tell the bot how to start the roleplay (e.g. \'You are sitting at the bar when I walk in...\')')}
                  value={customRegenNudge}
                  onChange={(e) => setCustomRegenNudge(e.target.value)}
                />
              </div>
              <div className="p-4 border-t border-white/10 flex justify-end gap-3 bg-gray-900/30 rounded-b-2xl">
                <button
                  onClick={() => {
                      const id = regenGreetingModal;
                      setRegenGreetingModal(null);
                      handleRegenerate(id, true, null);
                  }}
                  className="px-4 py-2 text-sm font-bold text-gray-400 hover:text-white transition"
                >
                  {t('randomizeDefault', 'Randomize (Default)')}
                </button>
                <button
                  onClick={() => {
                      const id = regenGreetingModal;
                      setRegenGreetingModal(null);
                      handleRegenerate(id, true, customRegenNudge.trim().length > 0 ? customRegenNudge : null);
                  }}
                  className="px-6 py-2 bg-emerald-600 hover:bg-emerald-500 text-white font-bold rounded-xl transition shadow-lg shadow-emerald-900/20 active:scale-95"
                >
                  {t('generate', 'Generate')}
                </button>
              </div>
            </div>
          </div>
        )}

        {showPersonaModal && (
          <div className="absolute inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in">
            <div className="bg-gray-800 rounded-2xl w-full max-w-md border border-white/10 shadow-2xl flex flex-col max-h-[80vh]">
              <div className="p-4 border-b border-white/10 flex justify-between items-center">
                <h3 className="font-bold flex items-center gap-2">
                  <UserCircle size={18} className="text-indigo-400" /> {t('switchPersona', 'Switch\r\n                  Persona')}
                </h3>
                <button
                  onClick={() => setShowPersonaModal(false)}
                  className="text-gray-500 hover:text-white"
                >
                  <X size={20} />
                </button>
              </div>
              <div className="flex-1 overflow-y-auto p-2 space-y-1 custom-scrollbar">
                {userPersonas.map((persona) => (
                  <div
                    key={persona.id}
                    className={`group flex items-center gap-2 p-2 rounded-xl transition-all ${activeChat?.user_persona_id === persona.id ? "bg-indigo-600/20 border border-indigo-500/30" : "hover:bg-white/5 border border-transparent"}`}
                  >
                    <button
                      onClick={() => handleSwitchPersona(persona.id)}
                      className="flex-1 flex items-center gap-3 text-left min-w-0"
                    >
                      <Avatar
                        src={persona.avatar}
                        name={persona.name}
                        size="sm"
                        type="user"
                      />
                      <div className="flex-1 min-w-0">
                        <div
                          className={`font-bold text-sm truncate ${activeChat?.user_persona_id === persona.id ? "text-indigo-300" : "text-gray-200"}`}
                        >
                          {persona.name}
                        </div>
                        <div className="text-[10px] text-gray-500 truncate">
                          {persona.description || t('noDescription', 'No description')}
                        </div>
                      </div>
                    </button>
                    <button
                      onClick={() => setEditingPersona(persona)}
                      className="p-2 text-gray-500 hover:text-white hover:bg-white/10 rounded-lg transition md:opacity-0 group-hover:opacity-100"
                    >
                      <Pencil size={14} />
                    </button>                  </div>
                ))}
              </div>
              <div className="p-3 border-t border-white/10 bg-gray-900/50">
                <button
                  onClick={handleCreatePersona}
                  className="w-full py-2.5 flex items-center justify-center gap-2 bg-gray-800 hover:bg-gray-700 text-gray-300 hover:text-white rounded-xl text-xs font-bold transition border border-white/5"
                >
                  <Plus size={14} /> {t('createNewPersona', 'Create New Persona')}
                </button>
              </div>
            </div>
          </div>
        )}

        {deletingMessageId && (
          <div className="absolute inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in zoom-in-95">
            <div className="bg-gray-800 rounded-2xl w-full max-w-sm border border-white/10 shadow-2xl p-5 space-y-4">
              <h3 className="font-bold text-lg text-white">{t('deleteMessage', 'Delete Message?')}</h3>
              <div className="flex flex-col gap-2">
                {messages.find((m) => m.id === deletingMessageId)?.swipes &&
                  messages.find((m) => m.id === deletingMessageId)!.swipes!
                    .length > 1 && (
                    <button
                      onClick={() => handleDelete("swipe")}
                      className="p-3 bg-gray-700 hover:bg-gray-600 rounded-xl text-sm font-medium text-left transition text-gray-200 hover:text-white"
                    >
                      {t('onlyThisSwipeVariant', 'Only this Swipe (Variant)')}
                    </button>
                  )}
                <button
                  onClick={() => handleDelete("message")}
                  className="p-3 bg-gray-700 hover:bg-gray-600 rounded-xl text-sm font-medium text-left transition text-gray-200 hover:text-white"
                >
                  {t('entireMessageAllSwipes', 'Entire Message (All Swipes)')}
                </button>
                <button
                  onClick={() => handleDelete("branch")}
                  className="p-3 bg-red-900/20 hover:bg-red-900/40 text-red-300 border border-red-500/20 rounded-xl text-sm font-medium text-left transition"
                >
                  {t('deleteMessageAllFollowing', 'Delete Message & All Following')}
                </button>
              </div>
              <button
                onClick={() => setDeletingMessageId(null)}
                className="w-full py-2 text-gray-500 hover:text-white text-sm transition"
              >
                {t('cancel', 'Cancel')}
              </button>
            </div>
          </div>
        )}

        {editingPersona && (
          <PersonaEditor
            persona={editingPersona}
            onSave={handleUpdatePersona}
            onCancel={() => setEditingPersona(null)}
          />
        )}
        
        {popupContent && (
            <div className="fixed inset-0 z-[200] bg-black/80 flex items-center justify-center p-4 animate-in fade-in backdrop-blur-sm">
              <div className="bg-gray-900 border border-white/10 rounded-2xl max-w-lg w-full p-6 shadow-2xl animate-in zoom-in-95 duration-300 flex flex-col max-h-[80vh]">
                <div className="prose prose-invert prose-sm max-w-none mb-6 flex-1 overflow-y-auto custom-scrollbar">
                   <div dangerouslySetInnerHTML={{ __html: converter.makeHtml(popupContent) }} />
                </div>
                <button 
                    onClick={() => setPopupContent(null)}
                    className="w-full bg-indigo-600 hover:bg-indigo-500 text-white font-bold py-3 rounded-xl transition shrink-0 shadow-lg shadow-indigo-500/20"
                >
                    OK
                </button>
              </div>
            </div>
        )}

        <ToastContainer toasts={toasts} onClose={removeToast} />
      </main>
      </div>
    </div>
  );
}

export default App;
