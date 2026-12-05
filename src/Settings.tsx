import React, { useState, useEffect, useCallback, useMemo } from "react";
import {
  ArrowLeft,
  Save,
  Download,
  Upload,
  Settings as SettingsIcon,
  SlidersHorizontal,
  Plus,
  Trash2,
  Edit,
  Wifi,
  User as UserIcon,
  FileText,
  LayoutTemplate,
  ChevronRight,
  Brain,
  Minimize2,
  Maximize2,
  Bug,
  Code,
  X,
  Search,
  Cloud,
  Globe,
  UserCircle,
  Zap,
  Puzzle,
  Link,
  Eye,
  EyeOff,
  Power,
  ChevronDown,
  HelpCircle,
  Info,
} from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import PersonaEditor from "./components/PersonaEditor";
import { ConnectionTab } from "./components/settings/ConnectionTab";
import { TextGenTab } from "./components/settings/TextGenTab";
import { FormattingTab } from "./components/settings/FormattingTab";
import { PersonaTab } from "./components/settings/PersonaTab";
import { RegexTab } from "./components/settings/RegexTab";
import { QuickRepliesTab } from "./components/settings/QuickRepliesTab";
import { UserSettingsTab } from "./components/settings/UserSettingsTab";
import { WorldInfoTab } from "./components/settings/WorldInfoTab";
import { SyncTab } from "./components/settings/SyncTab";
import { AdvancedTab } from "./components/settings/AdvancedTab";
import { ExtensionsTab } from "./components/settings/ExtensionsTab";
import { ImageGenerationTab } from "./components/settings/ImageGenerationTab";
import { AboutTab } from "./components/settings/AboutTab";
import { Image as ImageIcon } from "lucide-react";
import { DebugConsole, NavigateToModulePayload } from "./components/DebugConsole";
import {
  DEFAULT_PRESET_VALUES,
  coerceConnectionFieldValue,
  exportPresetFile,
  fetchAvailableModels,
  loadConnectionProfileFile,
  loadUiSettingsFromStorage,
  normalizePreset,
  saveConnectionProfileFile,
  savePresetFile,
  useActivePreset,
} from "./components/settings/runtime";
import { DEFAULT_CONNECTION_PROFILE, VisualCompressionSettings } from "./components/settings/shared";
import { UserPersona, RegexScript, QuickReply } from "./types";
import { ToastType } from "./components/Toast";

// --- TYPE DEFINITIONS ---

export type PromptModule = {
  identifier: string;
  name: string;
  content: string;
  role: string;
  enabled: boolean;
  injection_order: number;
  injection_depth: number;
  injection_position: number;
  system_prompt?: boolean;
  marker?: boolean;
  forbid_overrides?: boolean;
  exclude_from_visual_compression?: boolean;
  injection_trigger?: string[];
  originalIndex?: number;
};

// UserPersona is imported

export type Preset = {
  model_name: string;
  temperature: number;
  top_p: number;
  top_k: number;
  top_a: number;
  min_p: number;
  repetition_penalty: number;
  presence_penalty: number;
  frequency_penalty: number;
  openai_max_tokens: number;
  stream_openai: boolean;
  seed: number;
  prompts: PromptModule[];
  impersonation_prompt: string;
  continue_nudge_prompt: string;
  stop_strings: string;
  instruct_mode_enabled: boolean;
  input_sequence: string;
  output_sequence: string;
  system_sequence: string;

  // Extra SillyTavern Fields
  wi_format: string;
  scenario_format: string;
  personality_format: string;
  names_behavior: number;
  send_if_empty: string;
  new_chat_prompt: string;
  new_group_chat_prompt: string;
  new_example_chat_prompt: string;
  group_nudge_prompt: string;
  assistant_prefill: string;
  assistant_impersonation: string;
  reasoning_effort: string;
  show_thoughts: boolean;
  wi_scan_depth: number;
  wi_recursive: boolean;
  wi_case_sensitive: boolean;
  wi_match_whole_words: boolean;
  wi_max_recursion: number;
  wi_token_budget: number;
  wi_context_percent: number;
  wi_include_names: boolean;
  wi_insertion_strategy: string;
  squash_system_messages: boolean;
  request_images: boolean;
  send_generated_images?: boolean;
  send_char_avatar: boolean;
  send_user_avatar: boolean;
  char_avatar_prompt: string;
  user_avatar_prompt: string;
  visual_compression?: VisualCompressionSettings;
};

type ImportedRegexScript = {
  id?: number | string;
  script_name?: string;
  scriptName?: string;
  regex?: string;
  findRegex?: string;
  replacement?: string;
  replaceString?: string;
  placement?: string | number[];
  markdownOnly?: boolean;
  promptOnly?: boolean;
  disabled?: boolean;
  group_id?: string;
  previous_disabled_state?: boolean;
};

const normalizeImportedRegexPlacement = (placement: ImportedRegexScript["placement"]): string => {
  if (typeof placement === "string") {
    const normalized = placement.toLowerCase();
    if (normalized === "user" || normalized === "ai" || normalized === "both") {
      return normalized;
    }
  }

  if (Array.isArray(placement)) {
    const hasUser = placement.includes(1);
    const hasAi = placement.includes(2) || placement.includes(6);

    if (hasUser && hasAi) return "both";
    if (hasUser) return "user";
    if (hasAi) return "ai";
  }

  return "both";
};

const normalizeImportedRegexScript = (script: ImportedRegexScript, fallbackId: number): RegexScript | null => {
  const scriptName = script.script_name ?? script.scriptName;
  const regex = script.regex ?? script.findRegex;

  if (!scriptName || !regex) {
    return null;
  }

  return {
    id: typeof script.id === "number" ? script.id : fallbackId,
    script_name: scriptName,
    regex,
    replacement: script.replacement ?? script.replaceString ?? "",
    placement: normalizeImportedRegexPlacement(script.placement),
    run_on_markdown: script.markdownOnly ?? true,
    prompt_only: script.promptOnly ?? false,
    disabled: script.disabled ?? false,
    group_id: script.group_id,
    previous_disabled_state: script.previous_disabled_state ?? false,
  };
};

const parseImportedRegexScripts = (content: string, startId: number): RegexScript[] => {
  const parsed = JSON.parse(content);
  let rawScripts: any[] = [];
  
  if (Array.isArray(parsed)) {
    rawScripts = parsed;
  } else if (parsed.regex_scripts && Array.isArray(parsed.regex_scripts)) {
    rawScripts = parsed.regex_scripts;
  } else if (parsed.data?.extensions?.regex_scripts && Array.isArray(parsed.data.extensions.regex_scripts)) {
    rawScripts = parsed.data.extensions.regex_scripts;
  } else if (parsed.extensions?.regex_scripts && Array.isArray(parsed.extensions.regex_scripts)) {
    rawScripts = parsed.extensions.regex_scripts;
  } else {
    rawScripts = [parsed];
  }

  return rawScripts
    .map((script, index) => normalizeImportedRegexScript(script, startId + index))
    .filter((script): script is RegexScript => script !== null);
};

export type ApiType =
  | "chat_completion"
  | "text_completion"
  | "novelai"
  | "horde"
  | "kobold";
export type ChatSource = "openai" | "claude" | "grok" | "deepseek" | "custom";
export type PostProcessing =
  | "none"
  | "tools"
  | "merge"
  | "merge_tools"
  | "semi_strict"
  | "semi_strict_tools"
  | "strict"
  | "strict_tools";

export type ConnectionProfile = {
  name: string;
  api_type: ApiType;
  chat_source: ChatSource;
  base_url: string;
  api_key: string;
  model_id: string;
  post_processing: PostProcessing;
  context_size: number;
  linked_preset?: string;
};

// --- HELPER COMPONENTS ---

export const Slider = ({
  label,
  field,
  value,
  min,
  max,
  step,
  onChange,
  helpText,
}: any) => {
  const [localVal, setLocalVal] = useState(value);

  useEffect(() => {
    setLocalVal(value);
  }, [value]);

  const handleCommit = () => {
      onChange(field, localVal);
  };

  return (
  <div className="space-y-3 bg-gray-900/40 p-3 rounded-xl border border-white/5 hover:border-white/10 transition-colors">
    <div className="flex justify-between items-center">
      <label className="text-sm text-gray-300 font-medium">{label}</label>
      <input
        type="number"
        value={localVal}
        onChange={(e) => {
            setLocalVal(e.target.value);
            onChange(field, e.target.value);
        }}
        className="w-16 bg-gray-950 border border-gray-700 rounded-lg px-2 py-1 text-white text-xs text-center focus:outline-none focus:border-indigo-500 font-mono"
        min={min}
        max={max}
        step={step}
      />
    </div>
    <input
      type="range"
      value={localVal}
      onChange={(e) => setLocalVal(e.target.value)}
      onMouseUp={handleCommit}
      onTouchEnd={handleCommit}
      className="w-full h-1.5 bg-gray-700 rounded-lg appearance-none cursor-pointer accent-indigo-500 hover:accent-indigo-400"
      min={min}
      max={max}
      step={step}
    />
    {helpText && <p className="text-[10px] text-gray-500">{helpText}</p>}
  </div>
  );
};

export const Toggle = ({ label, field, value, onChange, helpText }: any) => (
  <div className="flex justify-between items-center p-3 bg-gray-900/40 rounded-xl border border-white/5 hover:border-white/10 transition-colors">
    <div className="flex flex-col">
      <label className="text-sm text-gray-300 font-medium">{label}</label>
      {helpText && <p className="text-[10px] text-gray-500">{helpText}</p>}
    </div>
    <button
      onClick={() => onChange(field, !value)}
      className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2 focus:ring-offset-gray-900 ${value ? "bg-indigo-600" : "bg-gray-700"}`}
    >
      <span
        className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${value ? "translate-x-6" : "translate-x-1"}`}
      />
    </button>
  </div>
);

export const InputField = React.memo(({
  label,
  value,
  onChange,
  placeholder,
  type = "text",
}: any) => {
  const [localValue, setLocalValue] = useState(value);

  useEffect(() => {
    setLocalValue(value);
  }, [value]);

  const handleBlur = () => {
    if (localValue !== value) {
      onChange(localValue);
    }
  };

  return (
    <div className="space-y-1.5">
      <label className="text-sm text-gray-300 font-medium ml-1">{label}</label>
      <input
        type={type}
        value={localValue || ""}
        onChange={(e) => setLocalValue(e.target.value)}
        onBlur={handleBlur}
        className="w-full bg-gray-900/60 border border-gray-700 rounded-xl px-4 py-2.5 text-white text-sm focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition shadow-inner"
        placeholder={placeholder}
      />
    </div>
  );
});

export const TextAreaField = React.memo(({
  label,
  value,
  onChange,
  placeholder,
  rows = 3,
}: any) => {
  const [localValue, setLocalValue] = useState(value);

  useEffect(() => {
    setLocalValue(value);
  }, [value]);

  const handleBlur = () => {
    if (localValue !== value) {
      onChange(localValue);
    }
  };

  return (
    <div className="space-y-1.5">
      <label className="text-sm text-gray-300 font-medium ml-1">{label}</label>
      <textarea
        value={localValue || ""}
        onChange={(e) => setLocalValue(e.target.value)}
        onBlur={handleBlur}
        className="w-full bg-gray-900/60 border border-gray-700 rounded-xl px-4 py-2.5 text-white text-sm focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition resize-y font-mono shadow-inner custom-scrollbar"
        placeholder={placeholder}
        rows={rows}
      />
    </div>
  );
});

export const SelectField = ({ label, value, onChange, options }: any) => (
  <div className="space-y-1.5">
    <label className="text-sm text-gray-300 font-medium ml-1">{label}</label>
    <div className="relative">
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-full bg-gray-900/60 border border-gray-700 rounded-xl px-4 py-2.5 text-white text-sm outline-none focus:border-indigo-500 appearance-none"
      >
        {options.map((opt: any) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>
      <div className="absolute right-4 top-3 pointer-events-none text-gray-500">
        <ChevronRight size={14} className="rotate-90" />
      </div>
    </div>
  </div>
);

// --- PROMPT MODULE ITEM COMPONENT ---
const PromptModuleItem = React.memo(({
  module,
  tokenCount,
  onEdit,
  onDelete,
  onToggle,
  isAllExpanded,
  highlightTs,
}: any) => {
  const { t } = useTranslation()
  const [isExpanded, setIsExpanded] = useState(false);
  const itemRef = React.useRef<HTMLDivElement>(null);

  // Sync with global "Expand All" state if it changes
  useEffect(() => {
    if (isAllExpanded !== null) setIsExpanded(isAllExpanded);
  }, [isAllExpanded]);

  // Auto-expand and scroll into view when navigated to from System Console
  useEffect(() => {
    if (highlightTs) {
      setIsExpanded(true);
      const timer = setTimeout(() => {
        itemRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
      }, 60);
      return () => clearTimeout(timer);
    }
  }, [highlightTs]);

  return (
    <div
      ref={itemRef}
      data-prompt-module-id={module.identifier}
      className={`border rounded-xl overflow-hidden transition-all duration-300 group ${
        highlightTs
          ? "bg-indigo-950/35 border-indigo-400 ring-2 ring-indigo-500/80 shadow-lg shadow-indigo-500/20"
          : "bg-gray-900/40 border-white/5 hover:border-white/10"
      }`}
    >
      <div
        className="flex items-center gap-2 p-1.5 md:p-2.5 cursor-pointer select-none bg-gray-800/20 hover:bg-gray-800/40 transition"
        onClick={() => setIsExpanded(!isExpanded)}
      >
        <div
          className={`transition-transform duration-200 text-gray-500 ${isExpanded ? "rotate-90" : ""}`}
        >
          <ChevronRight size={14} />
        </div>
        <div className="w-6 h-6 rounded-lg bg-gray-800 flex items-center justify-center shrink-0 border border-white/5 font-mono text-[9px] text-indigo-400 font-bold">
          {module.injection_order}
        </div>
        <div className="flex-1 min-w-0 flex flex-col sm:flex-row sm:items-center gap-0.5 sm:gap-2">
          <span className="font-bold text-gray-200 text-xs sm:text-sm truncate">
            {module.name || "Unnamed"}
          </span>
          <div className="flex items-center gap-1">
            {tokenCount !== undefined && (
              <span
                className="text-[8px] bg-gray-800 px-1 py-0.5 rounded text-gray-400 border border-white/5 font-mono shrink-0"
                title={t('estimatedTokens', 'Estimated Tokens')}
              >{t('tokencountt', '{{tokenCount}}t', { tokenCount })}</span>
            )}
            <span className="text-[9px] uppercase tracking-wider bg-gray-800 px-1 py-0.5 rounded text-gray-500 border border-white/5 truncate max-w-[60px] sm:max-w-[80px] shrink-0">
              {module.role}
            </span>
            {module.exclude_from_visual_compression && (
              <span
                className="text-[9px] uppercase tracking-wider bg-amber-500/10 text-amber-400 border border-amber-500/20 px-1 py-0.5 rounded font-mono shrink-0 font-bold"
                title={t('rawTextBadgeTooltip', 'Excluded from visual context compression')}
              >
                {t('rawTextBadge', 'RAW')}
              </span>
            )}
          </div>
        </div>
        <div
          className="flex items-center gap-0.5 opacity-100 md:opacity-60 md:group-hover:opacity-100 transition shrink-0"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            onClick={() => onEdit(module)}
            className="p-1 hover:bg-white/10 rounded-lg text-gray-400 hover:text-white"
            title={t('edit', 'Edit')}
          >
            <Edit size={12} />
          </button>
          <button
            onClick={() => onDelete(module.identifier)}
            className="p-1 hover:bg-red-500/20 rounded-lg text-gray-600 hover:text-red-400"
            title={t('delete', 'Delete')}
          >
            <Trash2 size={12} />
          </button>
          <div className="w-px h-3 bg-white/10 mx-0.5" />
          <Toggle
            field="enabled"
            value={module.enabled}
            onChange={() => onToggle(module.identifier)}
          />
        </div>
      </div>

      {isExpanded && (
        <div className="p-3 border-t border-white/5 bg-black/20 text-xs font-mono text-gray-400 whitespace-pre-wrap leading-relaxed animate-in slide-in-from-top-1 duration-200 select-text">
          {module.content}
        </div>
      )}
    </div>
  );
});

const ModuleEditor = ({ module, onSave, onCancel }: any) => {
  const { t } = useTranslation()
  const [formData, setFormData] = useState({
    ...module,
    enabled: module.enabled ?? true,
    exclude_from_visual_compression: module.exclude_from_visual_compression ?? false,
  });
  const handleChange = (field: string, value: any) =>
    setFormData((prev: any) => ({ ...prev, [field]: value }));

  const roleOptions = [
    { value: "system", label: t('system', 'System') },
    { value: "user", label: t('user', 'User') },
    { value: "assistant", label: t('assistant', 'Assistant') },
  ];

  const positionOptions = [
    { value: 0, label: t('relativeNative', 'Relative (Native)') },
    { value: 1, label: t('inchatDepth', 'In-Chat (Depth)') },
    { value: 2, label: t('ragCustomLocation', 'RAG / Custom Location') },
  ];

  return (
    <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4 animate-in fade-in zoom-in-95 duration-200">
      <div className="bg-gray-900 rounded-2xl shadow-2xl w-full max-w-2xl flex flex-col max-h-[90dvh] border border-white/10 overflow-hidden ring-1 ring-white/10">
        <h2 className="text-lg font-bold p-5 border-b border-white/10 flex items-center gap-3 bg-gray-800/50">
          <LayoutTemplate size={20} className="text-indigo-400" />
          {module.identifier ? t('editModule', 'Edit Module') : t('createNewModule', 'Create New Module')}
        </h2>
        <main className="p-6 space-y-5 overflow-y-auto custom-scrollbar bg-gray-950/50">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Toggle label={t('moduleEnabled', 'Module Enabled')} field="enabled" value={formData.enabled} onChange={(_: any, v: any) => handleChange("enabled", v)} />
            <Toggle
              label={t('excludeFromVisualCompression', 'Exclude from Visual Compression')}
              field="exclude_from_visual_compression"
              value={formData.exclude_from_visual_compression ?? false}
              onChange={(_: any, v: any) => handleChange("exclude_from_visual_compression", v)}
              helpText={t('excludeFromVisualCompressionHelp', 'Always keep as raw text prompt. Bypasses image rendering.')}
            />
          </div>
          <InputField
            label={t('moduleName', 'Module Name')}
            value={formData.name}
            onChange={(v: string) => handleChange("name", v)}
          />

          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            <SelectField
              label="Role"
              value={formData.role}
              onChange={(v: string) => handleChange("role", v)}
              options={roleOptions}
            />
            <SelectField
               label={t('injectionPosition', 'Injection Position')}
               value={formData.injection_position ?? 0}
               onChange={(v: any) => handleChange("injection_position", Number(v))}
               options={positionOptions}
            />
          </div>

          <div className="grid grid-cols-2 gap-5">
            <InputField
              label={t('injectionOrder', 'Injection Order')}
              value={formData.injection_order}
              onChange={(v: string) =>
                handleChange("injection_order", Number(v))
              }
              type="number"
              helpText="Relative priority. Lower = Higher in prompt."
            />
            {(formData.injection_position === 1 || formData.injection_position === 2) && (
               <InputField
                 label={t('injectionDepth', 'Injection Depth')}
                 value={formData.injection_depth ?? 0}
                 onChange={(v: string) =>
                   handleChange("injection_depth", Number(v))
                 }
                 type="number"
                 helpText="Messages from bottom (In-Chat only)."
               />
            )}
          </div>

          <TextAreaField
            label="Content"
            value={formData.content}
            onChange={(v: string) => handleChange("content", v)}
            rows={10}
            helpText="Supports macros like {{char}}, {{user}}, {{memory}}."
          />
        </main>        <footer className="p-5 flex justify-end gap-3 border-t border-white/10 bg-gray-900">
          <button
            onClick={onCancel}
            className="px-5 py-2.5 rounded-xl hover:bg-white/10 text-sm font-medium text-gray-300"
          >
            {t('cancel', 'Cancel')}
          </button>
          <button
            onClick={() => onSave(formData)}
            className="px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-bold shadow-lg"
          >
            {t('saveModule', 'Save Module')}
          </button>
        </footer>
      </div>
    </div>
      );
  };
  
export const MacroTester = ({ characterId }: { characterId: number | null }) => {
      const { t } = useTranslation()
      const [input, setInput] = useState(`Math: 10 + 5 = {{add::10::5}}
Logic: 10 > 5 is {{gt::10::5}}
Var: {{setvar::hp::100}}HP: {{getvar::hp}}
Damage: {{setvar::hp::{{sub::{{hp}}::15}}}}New HP: {{hp}}
Condition: {{if {{getvar::hp}} >= 50}}Alive!{{else}}Critical!{{/if}}`);
      const [output, setOutput] = useState("");
      
      const handleTest = async () => {
          try {
              const res = await invoke<string>('process_macros_debug', { 
                  text: input,
                  characterId: characterId || 0
              });
              setOutput(res);
          } catch(e) { setOutput("Error: " + e); }
      };
  
      return (
          <div className="bg-gray-900/30 p-4 rounded-2xl border border-white/5 space-y-3 mt-6">
              <h3 className="font-bold text-gray-300 flex items-center gap-2"><Bug size={18}/> {t('macroPlayground', 'Macro Playground')}</h3>
              <div className="grid grid-cols-1 gap-4">
                  <textarea value={input} onChange={e => setInput(e.target.value)} className="w-full bg-gray-950 border border-gray-700 rounded-xl p-3 text-sm font-mono focus:outline-none focus:border-indigo-500" rows={3} placeholder={t('enterMacros', 'Enter macros...')} />
                  <div className="bg-black/40 p-3 rounded-xl text-xs font-mono text-gray-400 whitespace-pre-wrap border border-white/5 min-h-[60px]">
                      {output || "// Result will appear here..."}
                  </div>
              </div>
              <div className="flex gap-3">
                  <button onClick={handleTest} className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white font-bold rounded-xl text-xs transition shadow-lg shadow-indigo-500/20">{t('testMacros', 'Test Macros')}</button>
                  <button onClick={async () => {
                      try {
                          const res = await invoke("debug_lore_generation");
                          setOutput(JSON.stringify(res, null, 2));
                      } catch(e) { setOutput("Error: " + e); }
                  }} className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white font-bold rounded-xl text-xs transition shadow-lg shadow-emerald-500/20">{t('testLoreLogic', 'Test Lore Logic')}</button>
              </div>
          </div>
      );
  };
  
  // --- MAIN SETTINGS COMPONENT ---
import { RagSettingsTab } from "./components/RagSettingsTab";
import { useTranslation } from 'react-i18next';


type SettingsProps = {
  onBack: () => void;
  chatId: number | null;
  characterId: number | null;
  addToast: (msg: string, type?: ToastType) => void;
  bgMode: "default" | "custom" | "character";
  setBgMode: (m: "default" | "custom" | "character") => void;
  setCustomBg: (url: string) => void;
  retryEnabled: boolean;
  setRetryEnabled: (v: boolean) => void;
  retryTriggers: string;
  setRetryTriggers: (v: string) => void;
  retryDelay: number;
  setRetryDelay: (v: number) => void;
  markDataChanged: () => void;
  targetPromptModule?: NavigateToModulePayload | null;
  onClearTargetPromptModule?: () => void;
};

const isMobile = /Android|iPhone|iPad/i.test(navigator.userAgent);

const TABS = [
  { id: "connection", labelKey: "apiConnection", label: "API Connection", icon: Wifi },
  {
    id: "textgen",
    labelKey: "aiResponseConfiguration", label: "AI Response Configuration",
    icon: SlidersHorizontal,
  },
  { id: "formatting", labelKey: "aiResponseFormatting", label: "AI Response Formatting", icon: FileText },
  { id: "user_settings", labelKey: "userSettings", label: "User Settings", icon: UserIcon },
  { id: "persona", labelKey: "personaManagement", label: "Persona Management", icon: UserCircle },
  { id: "world", labelKey: "worldInfo", label: "World Info", icon: Globe },
  { id: "rag", labelKey: "longtermMemory", label: "Long-Term Memory", icon: Brain },
  { id: "regex", labelKey: "regexScripts", label: "Regex Scripts", icon: Code },
  { id: "qr", labelKey: "quickReplies", label: "Quick Replies", icon: Zap },
  { id: "sync", labelKey: "cloudSync", label: "Cloud Sync", icon: Cloud },
  { id: "advanced", labelKey: "advanced", label: "Advanced", icon: SettingsIcon },
  { id: "imagegen", labelKey: "imageGeneration", label: "Image Generation", icon: ImageIcon },
  { id: "extensions", labelKey: "pluginsExtensions", label: "Plugins & Extensions", icon: Puzzle },
  { id: "janitor", labelKey: "janitorProxy", label: "Janitor.ai Proxy", icon: Link },
  { id: "about", labelKey: "aboutApp", label: "About & Community", icon: Info },
].filter(tab => !isMobile || tab.id !== "janitor");

export const API_TYPES = [
  { value: "chat_completion", labelKey: "chatCompletion", label: "Chat Completion" },
  { value: "google", labelKey: "googleGemini", label: "Google Gemini" },
  { value: "text_completion", labelKey: "textCompletion", label: "Text Completion" },
  { value: "novelai", labelKey: "novelai", label: "NovelAI" },
  { value: "kobold", labelKey: "koboldaiClassic", label: "KoboldAI Classic" },
  { value: "horde", labelKey: "aiHorde", label: "AI Horde" },
];

export const CHAT_SOURCES = [
  { value: "custom", labelKey: "customOpenaiCompatible", label: "Custom (OpenAI Compatible)" },
  { value: "openai", labelKey: "openai", label: "OpenAI" },
  { value: "claude", labelKey: "claudeAnthropic", label: "Claude (Anthropic)" },
  { value: "deepseek", labelKey: "deepseek", label: "DeepSeek" },
  { value: "grok", labelKey: "grokXai", label: "Grok (xAI)" },
];

export const POST_PROCESSING_OPTIONS = [
  { value: "none", labelKey: "none", label: "None" },
  { value: "tools", labelKey: "toolsOnly", label: "Tools Only" },
  { value: "merge", labelKey: "merge", label: "Merge" },
  { value: "merge_tools", labelKey: "mergeTools", label: "Merge + Tools" },
  { value: "semi_strict", labelKey: "semistrict", label: "Semi-Strict" },
  { value: "semi_strict_tools", labelKey: "semistrictTools", label: "Semi-Strict + Tools" },
  { value: "strict", labelKey: "strict", label: "Strict" },
  { value: "strict_tools", labelKey: "strictTools", label: "Strict + Tools" },
];

export const REASONING_OPTIONS = [
  { value: "none", labelKey: "noneDefault", label: "None (Default)" },
  { value: "low", labelKey: "low", label: "Low" },
  { value: "medium", labelKey: "medium", label: "Medium" },
  { value: "high", labelKey: "high", label: "High" },
];

export default function Settings({
  onBack,
  chatId,
  characterId,
  addToast,
  bgMode,
  setBgMode,
  setCustomBg,
  retryEnabled,
  setRetryEnabled,
  retryTriggers,
  setRetryTriggers,
  retryDelay,
  setRetryDelay,
  markDataChanged,
  targetPromptModule,
  onClearTargetPromptModule,
}: SettingsProps) {
  const { t } = useTranslation()
  const [activeTab, setActiveTab] = useState("connection");

  // Data State
  const {
    presetsList,
    activePresetFile,
    setActivePresetFile,
    formData,
    setFormData,
    refreshPresets,
    loadPresetData,
    handleFieldChange,
  } = useActivePreset();
  const [userPersonas, setUserPersonas] = useState<UserPersona[]>([]);
  const [regexScripts, setRegexScripts] = useState<RegexScript[]>([]);

  // Connection Profile State
  const [connectionProfiles, setConnectionProfiles] = useState<string[]>([]);
  const [activeProfileName, setActiveProfileName] = useState<string | null>(
    null,
  );
  const [connectionData, setConnectionData] = useState<ConnectionProfile>(
    DEFAULT_CONNECTION_PROFILE,
  );
  const [uiSettings, setUiSettings] = useState({ msgLimit: 50, contentScale: 1.0 });
  const [chatStyle, setChatStyle] = useState<"bubbles" | "document">((localStorage.getItem("ui_chat_style") as "bubbles" | "document") || "bubbles");

  const [janitorSessionToken, setJanitorSessionToken] = useState(() => localStorage.getItem("janitor_session_token") || "");
  const [janitorUserId, setJanitorUserId] = useState(() => localStorage.getItem("janitor_user_id") || "");
  const [isJanitorWindowRunning, setIsJanitorWindowRunning] = useState(false);
  const [isJanitorWindowVisible, setIsJanitorWindowVisible] = useState(false);
  const [showJanitorAdvanced, setShowJanitorAdvanced] = useState(false);

  const refreshJanitorStatus = useCallback(async () => {
    try {
      const res = await invoke<{ is_window_running: boolean; is_window_visible: boolean; user_id?: string }>("get_janitor_session_status");
      setIsJanitorWindowRunning(res.is_window_running);
      setIsJanitorWindowVisible(res.is_window_visible);
      if (res.user_id && res.user_id.length > 10) {
        setJanitorUserId((prev) => {
          if (!prev) {
            localStorage.setItem("janitor_user_id", res.user_id!);
            return res.user_id!;
          }
          return prev;
        });
      }
    } catch {
      setIsJanitorWindowRunning(false);
      setIsJanitorWindowVisible(false);
    }
  }, []);

  useEffect(() => {
    refreshJanitorStatus();
    const timer = setInterval(refreshJanitorStatus, 2500);
    return () => clearInterval(timer);
  }, [refreshJanitorStatus]);

  useEffect(() => {
    localStorage.setItem("janitor_session_token", janitorSessionToken);
  }, [janitorSessionToken]);

  useEffect(() => {
    localStorage.setItem("janitor_user_id", janitorUserId);
  }, [janitorUserId]);

  // UI State
  const [editingModule, setEditingModule] = useState<any | null>(null);
  const [showConsole, setShowConsole] = useState(false);
  const [isDropboxConnected, setIsDropboxConnected] = useState(false);
  const [isPushing, setIsPushing] = useState(false);
  const [isPulling, setIsPulling] = useState(false);
  const [syncStatus, setSyncStatus] = useState<string | null>(null);
  const [isGDriveConnected, setIsGDriveConnected] = useState(false);
  const [autoSyncEnabled, setAutoSyncEnabled] = useState(
    localStorage.getItem("cloud_auto_sync") !== "false"
  );
  const [syncProvider, setSyncProvider] = useState<"dropbox" | "gdrive">(
    (localStorage.getItem("sync_provider") as any) || "dropbox"
  );

  useEffect(() => {
      invoke<boolean>("get_dropbox_status").then((status) => {
          setIsDropboxConnected(status);
          localStorage.setItem("dropbox_connected", status.toString());
      });
      invoke<boolean>("get_gdrive_status").then((status) => {
          setIsGDriveConnected(status);
          localStorage.setItem("gdrive_connected", status.toString());
      });

      const unlistenProgress = listen<string>("sync-progress", (event) => {
          setSyncStatus(event.payload);
      });

      const unlistenJanitorAuth = listen<{ session_token: string; user_id: string }>("janitor-auth-captured", (event) => {
          if (event.payload.session_token) {
              setJanitorSessionToken(event.payload.session_token);
              localStorage.setItem("janitor_session_token", event.payload.session_token);
          }
          if (event.payload.user_id) {
              setJanitorUserId(event.payload.user_id);
              localStorage.setItem("janitor_user_id", event.payload.user_id);
          }
          addToast("Janitor.ai session ready! Background proxy is active.", "success");
          refreshJanitorStatus();
      });

      return () => {
          unlistenProgress.then((f) => f());
          unlistenJanitorAuth.then((f) => f());
      };
  }, [refreshJanitorStatus]);

  const handlePush = async () => {
      setIsPushing(true);
      setSyncStatus("Starting...");
      try {
          await invoke("sync_push_all", { provider: syncProvider });
          addToast("Successfully pushed to cloud!", "success");
      } catch (e) {
          addToast("Push failed: " + e, "error");
      } finally {
          setIsPushing(false);
          setSyncStatus(null);
      }
  };

  const handlePull = async () => {
      if (!confirm("Pull from Cloud will overwrite local messages for synced chats. Continue?")) return;
      setIsPulling(true);
      setSyncStatus("Starting...");
      try {
          await invoke("sync_pull_all", { provider: syncProvider });
          addToast("Successfully pulled from cloud!", "success");
          markDataChanged();
          await refreshData();
      } catch (e) {          addToast("Pull failed: " + e, "error");
      } finally {
          setIsPulling(false);
          setSyncStatus(null);
      }
  };
  const [editingScript, setEditingScript] = useState<RegexScript | null>(null);
  const [editingQR, setEditingQR] = useState<QuickReply | null>(null);
  const [quickReplies, setQuickReplies] = useState<QuickReply[]>([]);
  const [editingPersona, setEditingPersona] = useState<UserPersona | null>(null);
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [tokenCounts, setTokenCounts] = useState<Record<string, number>>({});

  const updateTokenCounts = async (modules: PromptModule[]) => {
    try {
      const counts = await invoke<Record<string, number>>(
        "get_modules_token_counts",
        {
          modules,
          chatId: chatId || 0,
          characterId: characterId || 0,
        },
      );
      setTokenCounts(counts);
    } catch (e) {
      console.error(e);
    }
  };

  useEffect(() => {
    if (activeTab === "textgen" && formData?.prompts) {
      updateTokenCounts(formData.prompts);
    }
  }, [formData, chatId, characterId, activeTab]);

  // Collapse/Expand state for prompts
  const [allExpanded, setAllExpanded] = useState<boolean | null>(null);
  const [promptSearchQuery, setPromptSearchQuery] = useState("");
  const [promptStatusFilter, setPromptStatusFilter] = useState<"all" | "enabled" | "disabled">("all");
  const [highlightedModule, setHighlightedModule] = useState<{ identifier: string; ts: number } | null>(null);

  const handleNavigateToModule = useCallback(
    (req: NavigateToModulePayload) => {
      setShowConsole(false);
      setActiveTab("textgen");
      setPromptSearchQuery("");
      setPromptStatusFilter("all");

      if (!formData?.prompts) return;
      const found = formData.prompts.find((p) => p.identifier === req.identifier);
      if (found) {
        setHighlightedModule({ identifier: req.identifier, ts: req.ts });
      } else {
        addToast(
          t('moduleNotFoundInPreset', 'Module "{{name}}" was not found in the active preset.', {
            name: req.name || req.identifier,
          }),
          "info",
        );
      }
    },
    [formData?.prompts, addToast, t],
  );

  useEffect(() => {
    if (!targetPromptModule || !formData?.prompts) return;
    handleNavigateToModule(targetPromptModule);
    onClearTargetPromptModule?.();
  }, [targetPromptModule, formData?.prompts, handleNavigateToModule, onClearTargetPromptModule]);

  useEffect(() => {
    if (!highlightedModule) return;
    const timer = setTimeout(() => setHighlightedModule(null), 3500);
    return () => clearTimeout(timer);
  }, [highlightedModule]);

  const promptCounts = useMemo(() => {
    const list = formData?.prompts || [];
    let enabled = 0;
    let disabled = 0;
    for (const m of list) {
      if (m.enabled) enabled++;
      else disabled++;
    }
    return { total: list.length, enabled, disabled };
  }, [formData?.prompts]);

  const filteredPrompts = useMemo(() => {
    const list = formData?.prompts || [];
    const query = promptSearchQuery.trim().toLowerCase();

    return list.filter((m) => {
      if (promptStatusFilter === "enabled" && !m.enabled) return false;
      if (promptStatusFilter === "disabled" && m.enabled) return false;

      if (!query) return true;
      const name = (m.name || "").toLowerCase();
      const identifier = (m.identifier || "").toLowerCase();
      return name.includes(query) || identifier.includes(query);
    });
  }, [formData?.prompts, promptSearchQuery, promptStatusFilter]);

  const fetchRegexScripts = useCallback(async () => {
      try {
          const scripts = await invoke<RegexScript[]>("get_regex_scripts");
          setRegexScripts(scripts);
      } catch (e) { console.error(e); }
  }, []);

  const fetchQuickReplies = useCallback(async () => {
      try {
          const qrs = await invoke<QuickReply[]>("get_quick_replies");
          setQuickReplies(qrs);
      } catch (e) { console.error(e); }
  }, []);

  const refreshData = useCallback(async () => {
    try {
      await refreshPresets();

      try {
        const uList = await invoke<UserPersona[]>("get_user_personas");
        setUserPersonas(uList || []);
      } catch (err) {
        setUserPersonas([]);
      }

      const cList = await invoke<string[]>("list_connection_profiles").catch(
        () => [],
      );
      setConnectionProfiles(cList);
    } catch (e) {
      console.error(e);
    }
  }, []);



  const loadConnectionProfile = useCallback(async (fileName: string) => {
    try {
      const profile = await loadConnectionProfileFile(fileName);
      setConnectionData(profile);
      setActiveProfileName(fileName);
      localStorage.setItem("active_profile", fileName);
      if (profile.linked_preset && profile.linked_preset.trim()) {
        await loadPresetData(profile.linked_preset.trim());
      }
    } catch (e) {
      console.error(e);
    }
  }, [loadPresetData]);

  // Init Effect (Moved here to access load functions)
  useEffect(() => {
    const initSelection = async () => {
      // Load UI Settings
      setUiSettings(loadUiSettingsFromStorage());

      // Load Profiles
      try {
          const cList = await invoke<string[]>("list_connection_profiles");
          const storedProfile = localStorage.getItem("active_profile");
          if (storedProfile && cList.includes(storedProfile)) {
            await loadConnectionProfile(storedProfile);
          } else if (cList.length > 0) {
            await loadConnectionProfile(cList[0]);
          } else {
            setConnectionData(DEFAULT_CONNECTION_PROFILE);
          }
      } catch(e) { console.error(e); }

    };
    initSelection();
  }, [loadConnectionProfile]);

  const handleExportRegex = async () => {
      try {
          const content = JSON.stringify(regexScripts, null, 2);
          const blob = new Blob([content], { type: "application/json" });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = "regex_scripts.json";
          a.click();
      } catch(e) { addToast("Error: " + e, "error"); }
  };

  const handleImportRegex = async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files || []);
      if (files.length === 0) return;

      try {
          const contents = await Promise.all(
              files.map(
                  (file) =>
                      new Promise<{name: string, content: string}>((resolve, reject) => {
                          const reader = new FileReader();
                          reader.onload = (ev) => resolve({name: file.name, content: ev.target?.result as string});
                          reader.onerror = () => reject(reader.error || new Error(`Failed to read ${file.name}`));
                          reader.readAsText(file);
                      }),
              ),
          );

          const scripts: RegexScript[] = [];
          contents.forEach((fileData, index) => {
              const fileScripts = parseImportedRegexScripts(fileData.content, index * 1000 + 1);
              if (fileScripts.length > 5) {
                  const groupId = `${fileData.name}::${crypto.randomUUID()}`;
                  fileScripts.forEach(s => {
                      s.group_id = groupId;
                  });
              }
              scripts.push(...fileScripts);
          });

          if (scripts.length === 0) {
              addToast("No valid regex scripts found in selected files.", "error");
              return;
          }

          await invoke("import_regex_scripts", { scripts });
          await fetchRegexScripts();
          addToast("Imported " + scripts.length + t('scripts', ' scripts.'), "success");
      } catch(err) {
          addToast("Invalid JSON: " + err, "error");
      } finally {
          e.target.value = "";
      }
  };

  const handleCreateScript = async () => {
    try {
      await invoke("create_regex_script", { name: t('newScript', 'New Script'), regex: "", replacement: "", placement: "both", run_on_markdown: true, prompt_only: false });
      await fetchRegexScripts();
    } catch(e) { addToast("Error: " + e, "error"); }
  };
  
  const handleUpdateScript = async (script: RegexScript) => {
      try {
          await invoke("update_regex_script", { script });
          await fetchRegexScripts();
      } catch(e) { addToast("Error: " + e, "error"); }
  };
  
  const handleDeleteScript = async (id: number) => {
      if (confirm("Delete regex script?")) {
          try {
              await invoke("delete_regex_script", { id });
              await fetchRegexScripts();
          } catch(e) { addToast("Error: " + e, "error"); }
      }
  };

  const handleToggleScriptStatus = async (script: RegexScript) => {
      try {
          await invoke("update_regex_script", { script: { ...script, disabled: !script.disabled } });
          await fetchRegexScripts();
      } catch(e) { addToast("Error: " + e, "error"); }
  };

  const handleToggleGroupStatus = async (groupId: string, isDisabled: boolean) => {
      try {
          await invoke("toggle_regex_group", { groupId, isDisabled });
          await fetchRegexScripts();
          addToast(isDisabled ? "Group disabled" : "Group enabled", "success");
      } catch(e) { addToast("Error: " + e, "error"); }
  };

  const handleDeleteGroup = async (groupId: string) => {
      if (confirm("Are you sure you want to delete all scripts in this group?")) {
          try {
              await invoke("delete_regex_group", { groupId });
              await fetchRegexScripts();
              addToast("Group deleted", "success");
          } catch(e) { addToast("Error: " + e, "error"); }
      }
  };

  const handleCreateQR = async () => {
      try {
          await invoke("create_quick_reply", { label: t('newQr', 'New QR'), content: "/echo Hello", icon: "⚡", isGlobal: true });
          await fetchQuickReplies();
      } catch(e) { addToast("Error: " + e, "error"); }
  };
  
  const handleDeleteQR = async (id: number) => {
      if (confirm("Delete QR?")) {
          try {
              await invoke("delete_quick_reply", { id });
              await fetchQuickReplies();
          } catch(e) { addToast("Error: " + e, "error"); }
      }
  };

  const handleUpdateQR = async (qr: QuickReply) => {
      try {
          await invoke("update_quick_reply", { id: qr.id, label: qr.label, content: qr.content, icon: qr.icon, isGlobal: qr.is_global });
          await fetchQuickReplies();
      } catch(e) { addToast("Error: " + e, "error"); }
  };

  useEffect(() => {
    refreshData();
    fetchRegexScripts();
    fetchQuickReplies();
  }, [refreshData, fetchRegexScripts, fetchQuickReplies]);
  useEffect(() => {
    if (activeProfileName) loadConnectionProfile(activeProfileName);
  }, [activeProfileName, loadConnectionProfile]);

  // --- AUTO SAVE ---
  useEffect(() => {
    const timer = setTimeout(() => {
      if (activeProfileName && connectionData) {
        saveConnectionProfileFile(activeProfileName, {
          ...connectionData,
          name: activeProfileName,
        }).catch(console.error);
      }
    }, 500);
    return () => clearTimeout(timer);
  }, [connectionData, activeProfileName]);

  // --- HANDLERS ---

  const handleConnectionChange = useCallback((
    field: keyof ConnectionProfile,
    value: any,
  ) => {
    setConnectionData((prev) => ({
      ...prev,
      [field]: coerceConnectionFieldValue(field, value),
    }));
  }, []);


  const handleDeleteModule = useCallback((id: string) => {
    if (confirm("Delete module?")) {
      setFormData((prev) =>
        prev
          ? {
              ...prev,
              prompts: prev.prompts.filter((p) => p.identifier !== id),
            }
          : null,
      );
    }
  }, []);

  const handleToggleModule = useCallback((id: string) => {
    setFormData((prev) => {
      if (!prev) return null;
      
      const newEnabledState = !prev.prompts.find(p => p.identifier === id)?.enabled;

      const next: any = {
        ...prev,
        prompts: prev.prompts.map((p) =>
          p.identifier === id ? { ...p, enabled: newEnabledState } : p,
        ),
      };
      if ("prompt_order" in prev) {
          next.prompt_order = Array.isArray((prev as any).prompt_order) ? (prev as any).prompt_order.map((po: any) => {
              if (typeof po === "string") return po;
              if (po.order && Array.isArray(po.order)) {
                  return {
                      ...po,
                      order: po.order.map((item: any) => {
                          if (typeof item === "string") return item;
                          if (item.identifier === id) return { ...item, enabled: newEnabledState };
                          return item;
                      })
                  };
              }
              if (po.identifier === id) return { ...po, enabled: newEnabledState };
              return po;
          }) : (prev as any).prompt_order;
      }
      return next;
    });
  }, []);

  const handleSavePresetAs = async () => {
    if (!formData) return;
    const fileName = prompt(
      "Save Preset As (filename.json):",
      activePresetFile || "NewPreset.json",
    );
    if (fileName) {
      await savePresetFile(fileName, formData);
      await refreshPresets();
      setActivePresetFile(fileName);
    }
  };

  const handleExportPreset = async () => {
    if (!formData) return;
    try {
      await exportPresetFile(formData, activePresetFile, isMobile, addToast);
    } catch (e) {
      addToast("Export failed: " + e, "error");
    }
  };

  const handleImportPreset = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    if (!file.name.toLowerCase().endsWith(".json")) {
      alert("Only .json files are supported.");
      return;
    }

    const reader = new FileReader();
    reader.onload = async (e) => {
      try {
        const content = e.target?.result as string;
        const parsed = JSON.parse(content);

        const normalized = normalizePreset(parsed);

        const fileName = file.name;
        await savePresetFile(fileName, normalized);

        await refreshPresets();
        setActivePresetFile(fileName);
        localStorage.setItem("active_preset", fileName);
        setFormData(normalized);
        addToast(`Imported ${fileName} successfully!`, "success");

        if (parsed.extensions?.regex_scripts && Array.isArray(parsed.extensions.regex_scripts) && parsed.extensions.regex_scripts.length > 0) {
            if (confirm(`This preset contains ${parsed.extensions.regex_scripts.length} embedded RegEx scripts. Do you want to import them into your global Regex list?`)) {
                const scriptsToImport = parsed.extensions.regex_scripts.map((rs: any) => {
                    let placement = "both";
                    const p = Array.isArray(rs.placement) ? rs.placement : [];
                    const hasUser = p.includes(0);
                    const hasAi = p.includes(1) || p.includes(2);
                    if (hasUser && !hasAi) placement = "user";
                    else if (hasAi && !hasUser) placement = "ai";

                    return {
                        id: 0,
                        script_name: rs.scriptName || "Imported Regex",
                        regex: rs.findRegex || "",
                        replacement: rs.replaceString || "",
                        placement: placement,
                        run_on_markdown: !!rs.markdownOnly,
                        prompt_only: !!rs.promptOnly,
                        disabled: !!rs.disabled,
                    };
                });
                try {
                    await invoke("import_regex_scripts", { scripts: scriptsToImport });
                    addToast(`Imported ${scriptsToImport.length} RegEx scripts!`, "success");
                } catch (regexErr: any) {
                    addToast(`Failed to import RegEx scripts: ${regexErr}`, "error");
                }
            }
        }
      } catch (err: any) {
        console.error("Failed to import preset:", err);
        addToast(`Error importing preset: ${err?.message || JSON.stringify(err)}`, "error");
      }
    };
    reader.readAsText(file);
    event.target.value = "";
  };

  const handleSaveConnection = async () => {
    let name = prompt(
      "Save Connection Profile As (e.g. 'OpenAI.json'):",
      activeProfileName || "MyProfile.json",
    );
    if (name) {
      if (!name.toLowerCase().endsWith(".json")) name += ".json";
      const profileToSave = { ...connectionData, name: name };
      await saveConnectionProfileFile(name, profileToSave);
      await refreshData();
      setActiveProfileName(name);
      localStorage.setItem("active_profile", name);
      addToast("Profile Saved!", "success");
    }
  };

  const handleDeletePreset = async () => {
    if (!activePresetFile || activePresetFile === "Default.json") {
      addToast("Cannot delete the default preset.", "error");
      return;
    }
    if (!confirm(`Delete preset ${activePresetFile}?`)) return;
    try {
      await invoke("delete_preset", { fileName: activePresetFile });
      await refreshPresets();
      setActivePresetFile("Default.json");
    } catch (e) {
      addToast("Error: " + e, "error");
    }
  };

  const handleCreatePreset = async () => {
    let name = prompt(
      "New Preset Name (e.g. 'MyPreset.json'):",
      "NewPreset.json",
    );
    if (name) {
      if (!name.toLowerCase().endsWith(".json")) name += ".json";
      await savePresetFile(name, DEFAULT_PRESET_VALUES);
      await refreshPresets();
      setActivePresetFile(name);
    }
  };

  const handleDeleteConnection = async () => {
    if (!activeProfileName || !confirm(`Delete profile ${activeProfileName}?`))
      return;
    try {
      await invoke("delete_connection_profile", { fileName: activeProfileName });
      await refreshData();
      setActiveProfileName(null);
      addToast("Profile deleted.", "info");
    } catch (e) {
      addToast("Failed to delete: " + e, "error");
    }
  };

  const handleSetDefaultPersona = async (id: number) => {
      try {
          await invoke("set_default_persona", { id });
          await refreshData();
      } catch(e) { addToast("Error: " + e, "error"); }
  };

  const handleCreatePersona = async () => {
    try {
      const id = await invoke<number>("create_user_persona", {
        name: t('newPersona', 'New Persona'),
        avatar: "user_default.png",
        description: "",
      });
      await refreshData();
      // Fetch updated list to get the full object
      const list = await invoke<UserPersona[]>("get_user_personas");
      const newPersona = list.find((p) => p.id === id);
      if (newPersona) setEditingPersona(newPersona);
    } catch (e) {
      console.error(e);
    }
  };

  const handleDeletePersona = async (id: number, name: string) => {
    if (confirm(`Delete persona "${name}"?`)) {
      try {
        await invoke("delete_user_persona", { id });
        await refreshData();
      } catch (e) {
        alert("Failed to delete: " + e);
      }
    }
  };

  const handleConnectDropbox = async () => {
      try {
          addToast("Opening browser for Dropbox login...", "info");
          const res = await invoke<string>("connect_dropbox");
          if (res === "success") {
              setIsDropboxConnected(true);
              localStorage.setItem("dropbox_connected", "true");
              addToast("Dropbox connected!", "success");
          }
      } catch (e) {
          addToast("Dropbox connection failed: " + e, "error");
      }
  };

  const handleLogoutDropbox = async () => {
      await invoke("logout_dropbox");
      setIsDropboxConnected(false);
      localStorage.setItem("dropbox_connected", "false");
      addToast("Logged out from Dropbox", "info");
  };

  const handleConnectGDrive = async () => {
      try {
          addToast("Opening browser for Google Drive login...", "info");
          const res = await invoke<string>("connect_gdrive");
          if (res === "success") {
              setIsGDriveConnected(true);
              localStorage.setItem("gdrive_connected", "true");
              addToast("Google Drive connected!", "success");
          }
      } catch (e) {
          addToast("Google Drive connection failed: " + e, "error");
      }
  };

  const handleLogoutGDrive = async () => {
      await invoke("logout_gdrive");
      setIsGDriveConnected(false);
      localStorage.setItem("gdrive_connected", "false");
      addToast("Logged out from Google Drive", "info");
  };

  const handleSyncProviderChange = (provider: "dropbox" | "gdrive") => {
      setSyncProvider(provider);
      localStorage.setItem("sync_provider", provider);
  };

  const handleFetchModels = async () => {
    setFetchedModels([]);
    try {
      const result = await fetchAvailableModels(connectionData);
      setFetchedModels(result.models);
      addToast(result.message, result.type);
    } catch (e: any) {
      console.error(e);
      addToast("Error fetching models: " + e.message, "error");
    }
  };

  const handleUiChange = (field: string, val: number) => {
    setUiSettings((prev) => ({ ...prev, [field]: val }));
    if (field === "msgLimit") localStorage.setItem("ui_msg_limit", val.toString());
    if (field === "contentScale") localStorage.setItem("ui_content_scale", val.toString());
  };

  const renderPromptManager = () => {
    const isFiltered = promptSearchQuery.trim() !== "" || promptStatusFilter !== "all";

    return (
      <div className="space-y-4 pt-10 mt-10 border-t border-white/10">
        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 bg-gray-900/30 p-4 rounded-2xl border border-white/5">
          <div className="flex flex-col">
            <h3 className="text-lg font-bold text-white flex items-center gap-2">
              {t('prompts', 'Prompts')}
              <span className="text-xs px-2 py-0.5 rounded-full bg-white/5 text-gray-400 font-mono font-normal">
                {promptCounts.total}
              </span>
            </h3>
            <span className="text-[10px] text-gray-500 uppercase font-bold tracking-widest">
              {t('promptManager', 'Prompt Manager')}
            </span>
          </div>
          <div className="flex items-center gap-3 w-full sm:w-auto justify-end">
            <button
              onClick={() => setEditingModule({} as PromptModule)}
              className="flex items-center gap-2 px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white font-bold rounded-xl text-sm transition shadow-lg shadow-indigo-900/20"
            >
              <Plus size={16} /> {t('newModule', 'New Module')}
            </button>
            <div className="w-px h-8 bg-white/10 mx-1" />
            <button
              onClick={() => setAllExpanded(true)}
              className="p-2 hover:bg-white/10 rounded-lg text-gray-400"
              title={t('expandAll', 'Expand All')}
            >
              <Maximize2 size={18} />
            </button>
            <button
              onClick={() => setAllExpanded(false)}
              className="p-2 hover:bg-white/10 rounded-lg text-gray-400"
              title={t('collapseAll', 'Collapse All')}
            >
              <Minimize2 size={18} />
            </button>
          </div>
        </div>

        {/* Search & Filter Controls */}
        <div className="flex flex-col sm:flex-row gap-2.5 items-stretch sm:items-center justify-between">
          <div className="relative flex-1">
            <Search size={15} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-500 pointer-events-none" />
            <input
              type="text"
              value={promptSearchQuery}
              onChange={(e) => setPromptSearchQuery(e.target.value)}
              placeholder={t('searchPromptModules', 'Search prompt modules...')}
              className="w-full pl-9 pr-8 py-2 bg-gray-900/60 border border-white/10 rounded-xl text-sm text-white placeholder-gray-500 focus:outline-none focus:border-indigo-500/60 transition"
            />
            {promptSearchQuery && (
              <button
                onClick={() => setPromptSearchQuery("")}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-500 hover:text-white transition p-0.5"
                title={t('clearSearch', 'Clear search')}
              >
                <X size={14} />
              </button>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0 bg-gray-900/40 p-1 rounded-xl border border-white/5">
            <button
              onClick={() => setPromptStatusFilter("all")}
              className={`px-2.5 py-1 rounded-lg text-xs font-semibold transition flex items-center gap-1.5 ${
                promptStatusFilter === "all"
                  ? "bg-indigo-600 text-white shadow-sm"
                  : "text-gray-400 hover:text-white hover:bg-white/5"
              }`}
            >
              <span>{t('filterAll', 'All')}</span>
              <span className="text-[10px] opacity-70 font-mono">({promptCounts.total})</span>
            </button>
            <button
              onClick={() => setPromptStatusFilter("enabled")}
              className={`px-2.5 py-1 rounded-lg text-xs font-semibold transition flex items-center gap-1.5 ${
                promptStatusFilter === "enabled"
                  ? "bg-emerald-600 text-white shadow-sm"
                  : "text-gray-400 hover:text-white hover:bg-white/5"
              }`}
            >
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
              <span>{t('filterEnabled', 'Enabled')}</span>
              <span className="text-[10px] opacity-70 font-mono">({promptCounts.enabled})</span>
            </button>
            <button
              onClick={() => setPromptStatusFilter("disabled")}
              className={`px-2.5 py-1 rounded-lg text-xs font-semibold transition flex items-center gap-1.5 ${
                promptStatusFilter === "disabled"
                  ? "bg-gray-700 text-white shadow-sm"
                  : "text-gray-400 hover:text-white hover:bg-white/5"
              }`}
            >
              <span className="w-1.5 h-1.5 rounded-full bg-gray-400" />
              <span>{t('filterDisabled', 'Disabled')}</span>
              <span className="text-[10px] opacity-70 font-mono">({promptCounts.disabled})</span>
            </button>
          </div>
        </div>

        {/* Counter summary when filtered */}
        {isFiltered && (
          <div className="flex items-center justify-between text-xs text-gray-400 px-1">
            <span>
              {t('showingModulesCount', 'Showing {{shown}} of {{total}}', {
                shown: filteredPrompts.length,
                total: promptCounts.total,
              })}
            </span>
            <button
              onClick={() => {
                setPromptSearchQuery("");
                setPromptStatusFilter("all");
              }}
              className="text-xs text-indigo-400 hover:text-indigo-300 transition"
            >
              {t('clearSearch', 'Clear search')}
            </button>
          </div>
        )}

        {/* Modules List */}
        <div className="space-y-2">
          {filteredPrompts.map((m) => (
            <PromptModuleItem
              key={m.identifier}
              module={m}
              tokenCount={tokenCounts[m.identifier]}
              onEdit={setEditingModule}
              onDelete={handleDeleteModule}
              onToggle={handleToggleModule}
              isAllExpanded={allExpanded}
              highlightTs={highlightedModule?.identifier === m.identifier ? highlightedModule.ts : undefined}
            />
          ))}

          {(formData?.prompts?.length || 0) === 0 && (
            <div className="text-center py-12 text-gray-600 border-2 border-dashed border-gray-800 rounded-2xl">
              {t('noPromptModulesDefined', 'No prompt modules defined.')}
            </div>
          )}

          {(formData?.prompts?.length || 0) > 0 && filteredPrompts.length === 0 && (
            <div className="text-center py-12 text-gray-500 border border-dashed border-gray-800 rounded-2xl flex flex-col items-center gap-2">
              <Search size={24} className="text-gray-600 mb-1" />
              <p className="text-sm">
                {promptSearchQuery
                  ? t('noMatchingModules', 'No modules match "{{query}}"', { query: promptSearchQuery })
                  : t('noPromptModulesDefined', 'No prompt modules defined.')}
              </p>
              <button
                onClick={() => {
                  setPromptSearchQuery("");
                  setPromptStatusFilter("all");
                }}
                className="text-xs text-indigo-400 hover:text-indigo-300 transition underline mt-1"
              >
                {t('clearSearch', 'Clear search')}
              </button>
            </div>
          )}
        </div>
      </div>
    );
  };

  if (!formData)
    return (
      <div className="flex items-center justify-center h-screen h-[100dvh] bg-gray-950 text-white animate-pulse">
        {t('loadingConfiguration', 'Loading Configuration...')}
      </div>
    );

  return (
    <div className="flex flex-col md:flex-row h-dvh bg-transparent text-gray-100 font-sans overflow-hidden">
      {editingModule && (
        <ModuleEditor
          module={editingModule}
          onCancel={() => setEditingModule(null)}
          onSave={(m: any) => {
            const isNew = !editingModule.identifier;
            const newIdentifier = isNew ? Date.now().toString() : m.identifier;
            const finalModule = { ...m, identifier: newIdentifier };

            const prompts = isNew
              ? [...formData.prompts, finalModule]
              : formData.prompts.map((p) =>
                  p.identifier === newIdentifier ? finalModule : p,
                );

            let nextData = { ...formData, prompts };

            // If a new module is added, we must append it to prompt_order so it doesn't get discarded by ST or our normalizePreset.
            if (isNew && "prompt_order" in nextData) {
              const poArray = (nextData as any).prompt_order;
              if (Array.isArray(poArray)) {
                if (poArray.length > 0 && poArray[0].order && Array.isArray(poArray[0].order)) {
                  // Format: [{ character_id: X, order: [...] }]
                  (nextData as any).prompt_order = poArray.map((po: any) => ({
                    ...po,
                    order: [...po.order, { identifier: newIdentifier, enabled: finalModule.enabled }]
                  }));
                } else {
                  // Format: [{ identifier: ... }] or ["main", ...]
                  (nextData as any).prompt_order = [...poArray, { identifier: newIdentifier, enabled: finalModule.enabled }];
                }
              }
            }

            setFormData(nextData);
            setEditingModule(null);
          }}
        />
      )}

      {editingScript && (
          <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
              <div className="bg-gray-900 border border-white/10 rounded-2xl w-full max-w-lg shadow-2xl flex flex-col max-h-[90vh] overflow-hidden">
                  <div className="p-6 border-b border-white/5 flex justify-between items-center shrink-0">
                      <h3 className="text-lg font-bold text-white">{t('editRegexScript', 'Edit Regex Script')}</h3>
                      <button onClick={() => setEditingScript(null)}><X size={20} className="text-gray-500 hover:text-white"/></button>
                  </div>
                  <div className="p-6 space-y-4 overflow-y-auto custom-scrollbar flex-1">
                      <div className="space-y-1">
                          <label className="text-xs font-bold text-gray-500 uppercase">Name</label>
                          <input 
                              className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white focus:border-indigo-500 outline-none"
                              value={editingScript.script_name}
                              onChange={(e) => setEditingScript({...editingScript, script_name: e.target.value})}
                          />
                      </div>
                      <div className="space-y-1">
                          <label className="text-xs font-bold text-gray-500 uppercase">{t('regexPattern', 'Regex Pattern')}</label>
                          <input 
                              className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white focus:border-indigo-500 outline-none font-mono"
                              value={editingScript.regex}
                              onChange={(e) => setEditingScript({...editingScript, regex: e.target.value})}
                          />
                      </div>
                      <div className="space-y-1">
                          <label className="text-xs font-bold text-gray-500 uppercase">{t('replacement', 'Replacement')}</label>
                          <textarea 
                              className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white focus:border-indigo-500 outline-none min-h-[80px]"
                              value={editingScript.replacement}
                              onChange={(e) => setEditingScript({...editingScript, replacement: e.target.value})}
                          />
                          <p className="text-xs text-gray-600">{t('supportsMacros', 'Supports macros:')} <code>{"{{setvar::x::1}}"}</code>. {t('useCaptureGroups', 'Use')} <code>$1</code> {t('forCaptureGroups', 'for capture groups.')}</p>
                      </div>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                          <div className="space-y-1">
                              <label className="text-xs font-bold text-gray-500 uppercase">{t('placement', 'Placement')}</label>
                              <select 
                                  className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white focus:border-indigo-500 outline-none appearance-none"
                                  value={editingScript.placement}
                                  onChange={(e) => setEditingScript({...editingScript, placement: e.target.value})}
                              >
                                  <option value="both">{t('both', 'Both')}</option>
                                  <option value="user">{t('userInput', 'User Input')}</option>
                                  <option value="ai">{t('aiOutput', 'AI Output')}</option>
                              </select>
                          </div>
                      </div>
                      
                      <div className="space-y-3 pt-2">
                          <label className="text-xs font-bold text-gray-500 uppercase">{t('executionScope', 'Execution Scope')}</label>
                          <div className="flex items-center space-x-2">
                              <input 
                                  type="checkbox" 
                                  className="form-checkbox bg-gray-800 border-gray-700 text-indigo-500 rounded"
                                  checked={editingScript.prompt_only}
                                  onChange={(e) => setEditingScript({...editingScript, prompt_only: e.target.checked})}
                              />
                              <span className="text-sm text-gray-300">{t('promptOnlyDesc', 'Prompt Only (Does not affect UI or Database)')}</span>
                          </div>
                          <div className="flex items-center space-x-2">
                              <input 
                                  type="checkbox" 
                                  className="form-checkbox bg-gray-800 border-gray-700 text-indigo-500 rounded"
                                  checked={editingScript.run_on_markdown}
                                  onChange={(e) => setEditingScript({...editingScript, run_on_markdown: e.target.checked})}
                              />
                              <span className="text-sm text-gray-300">{t('markdownOnlyDesc', 'UI / Markdown Only (Does not affect Prompt or Database)')}</span>
                          </div>
                          <p className="text-xs text-gray-500 leading-tight">
                              {t('executionScopeNote', 'If both are unchecked, the script will permanently modify the message in the database when it is sent/received.')}
                          </p>
                      </div>
                          <div className="space-y-1">
                              <label className="text-xs font-bold text-gray-500 uppercase">{t('status', 'Status')}</label>
                              <div className="flex items-center gap-2 mt-2">
                                  <input 
                                      type="checkbox" 
                                      id="scriptDisabled"
                                      className="w-4 h-4 rounded border-gray-600 text-indigo-600 focus:ring-indigo-500 bg-gray-800"
                                      checked={!editingScript.disabled}
                                      onChange={(e) => setEditingScript({...editingScript, disabled: !e.target.checked})}
                                  />
                                  <label htmlFor="scriptDisabled" className="text-sm text-gray-300 select-none cursor-pointer">
                                      {t('scriptEnabled', 'Enabled')}
                                  </label>
                              </div>
                          </div>
                      </div>
                  <div className="p-6 border-t border-white/5 flex justify-end gap-3 shrink-0">
                      <button onClick={() => setEditingScript(null)} className="px-4 py-2 text-sm text-gray-400 hover:text-white transition">{t('cancel', 'Cancel')}</button>
                      <button onClick={() => { handleUpdateScript(editingScript); setEditingScript(null); }} className="bg-indigo-600 hover:bg-indigo-500 text-white px-6 py-2 rounded-lg text-sm font-bold transition">{t('saveScript', 'Save Script')}</button>
                  </div>
              </div>
          </div>
      )}

      {editingQR && (
          <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
              <div className="bg-gray-900 border border-white/10 rounded-2xl w-full max-w-sm shadow-2xl flex flex-col max-h-[90vh] overflow-hidden">
                  <div className="p-6 border-b border-white/5 flex justify-between items-center shrink-0">
                      <h3 className="text-lg font-bold text-white">{t('editQuickReply', 'Edit Quick Reply')}</h3>
                      <button onClick={() => setEditingQR(null)}><X size={20} className="text-gray-500 hover:text-white"/></button>
                  </div>
                  <div className="p-6 space-y-4 overflow-y-auto custom-scrollbar flex-1">
                      <div className="flex gap-4">
                          <div className="w-1/3">
                              <label className="text-xs font-bold text-gray-500 uppercase block mb-1">{t('icon', 'Icon')}</label>
                              <input 
                                  className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white focus:border-indigo-500 outline-none text-center"
                                  value={editingQR.icon}
                                  onChange={(e) => setEditingQR({...editingQR, icon: e.target.value})}
                                  maxLength={4}
                              />
                          </div>
                          <div className="flex-1">
                              <label className="text-xs font-bold text-gray-500 uppercase block mb-1">{t('label', 'Label')}</label>
                              <input 
                                  className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white focus:border-indigo-500 outline-none"
                                  value={editingQR.label}
                                  onChange={(e) => setEditingQR({...editingQR, label: e.target.value})}
                              />
                          </div>
                      </div>
                      <div>
                          <label className="text-xs font-bold text-gray-500 uppercase block mb-1">{t('contentCommand', 'Content / Command')}</label>
                          <textarea 
                              className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white focus:border-indigo-500 outline-none min-h-[80px]"
                              value={editingQR.content}
                              onChange={(e) => setEditingQR({...editingQR, content: e.target.value})}
                              placeholder="/echo Hello or Just text"
                          />
                      </div>
                  </div>
                  <div className="p-6 border-t border-white/5 flex justify-end gap-3 shrink-0">
                      <button onClick={() => setEditingQR(null)} className="px-4 py-2 text-sm text-gray-400 hover:text-white transition">{t('cancel', 'Cancel')}</button>
                      <button onClick={() => { handleUpdateQR(editingQR); setEditingQR(null); }} className="bg-indigo-600 hover:bg-indigo-500 text-white px-6 py-2 rounded-lg text-sm font-bold transition">{t('save', 'Save')}</button>
                  </div>
              </div>
          </div>
      )}

      {/* SIDEBAR */}
      <aside className="w-full md:w-64 bg-gray-900 border-b md:border-r border-white/5 flex flex-col shrink-0 pt-[env(safe-area-inset-top)]">
        <div className="p-4 md:p-6 border-b border-white/5 flex items-center gap-4">
          <button
            onClick={onBack}
            className="p-2 -ml-2 hover:bg-white/5 rounded-full transition text-gray-400 hover:text-white"
          >
            <ArrowLeft size={20} />
          </button>
          <h1 className="font-bold text-lg tracking-wide">{t('settings', 'Settings')}</h1>
        </div>

        <div className="p-4 md:p-5 border-b border-white/5 bg-gray-900/50 hidden md:block">
          {/* Desktop-only Preset Selector (too big for mobile header) */}
          <div className="flex justify-between items-center mb-3">
            <label className="text-[11px] font-bold text-gray-500 uppercase tracking-widest">
              {t('activePreset', 'Active Preset')}
            </label>
            <div className="flex gap-1">
              <button
                onClick={handleCreatePreset}
                className="text-emerald-400 hover:text-emerald-300 transition p-1"
                title={t('newPreset', 'New Preset')}
              >
                <Plus size={16} />
              </button>
              <button
                onClick={handleDeletePreset}
                className="text-red-400 hover:text-red-300 transition p-1"
                title={t('deletePreset', 'Delete Preset')}
              >
                <Trash2 size={16} />
              </button>
              <label
                className="text-gray-500 hover:text-white transition p-1 cursor-pointer"
                title={t('debugJsonStructure', 'Debug JSON Structure')}
              >
                <Bug size={16} />
                <input
                  type="file"
                  accept=".json"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    const reader = new FileReader();
                    reader.onload = (ev) => {
                      try {
                        const data = JSON.parse(ev.target?.result as string);
                        let debugInfo = "";

                        const po = data.prompt_order;
                        if (Array.isArray(po)) {
                          debugInfo += `prompt_order array found. Entries: ${po.length}\n\n`;

                          po.forEach((entry: any, idx: number) => {
                            const list = entry.order || [];
                            const hasCover = list.some(
                              (x: any) =>
                                x.identifier ===
                                "99042b44-f91c-4406-9549-2ac7fdfc6dcb",
                            );
                            const hasCore = list.some(
                              (x: any) =>
                                x.identifier ===
                                "4bf72a15-4d72-4306-a216-0ca9801483b3",
                            );

                            debugInfo += `[${idx}] CharID: ${entry.character_id}\n`;
                            debugInfo += `    Count: ${list.length}\n`;
                            debugInfo += `    Has Cover? ${hasCover ? "YES" : "NO"}\n`;
                            debugInfo += `    Has Core? ${hasCore ? "YES" : "NO"}\n\n`;
                          });
                        } else {
                          debugInfo += "prompt_order is NOT an array.\n";
                        }

                        alert(debugInfo);
                      } catch (err) {
                        alert("Error: " + err);
                      }
                    };
                    reader.readAsText(file);
                    e.target.value = "";
                  }}
                  className="hidden"
                />
              </label>
              <label
                className="text-gray-400 hover:text-white transition p-1 cursor-pointer"
                title={t('importPreset', 'Import Preset')}
              >
                <Download size={16} />
                <input
                  type="file"
                  accept=".json"
                  onChange={handleImportPreset}
                  className="hidden"
                />
              </label>
              <button
                onClick={handleSavePresetAs}
                className="text-gray-400 hover:text-white transition p-1"
                title={t('savePresetAs', 'Save Preset As')}
              >
                <Save size={16} />
              </button>
              <button
                onClick={handleExportPreset}
                className="text-indigo-400 hover:text-indigo-300 transition p-1"
                title={t('exportPreset', 'Export Preset (.json)')}
              >
                <Upload size={16} />
              </button>
            </div>
          </div>
          <div className="relative">
            <select
              value={activePresetFile || ""}
              onChange={(e) => setActivePresetFile(e.target.value)}
              className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-xs text-white outline-none focus:border-indigo-500 appearance-none"
            >
              {presetsList.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
            <div className="absolute right-3 top-2.5 pointer-events-none text-gray-500">
              <ChevronRight size={12} className="rotate-90" />
            </div>
          </div>
        </div>

        <nav className="flex-1 flex flex-row md:flex-col overflow-x-auto md:overflow-y-auto p-2 gap-3 md:gap-1 no-scrollbar shrink-0 w-full md:w-auto">
          {TABS.map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={`flex-shrink-0 flex items-center gap-2 md:gap-3 px-4 py-2.5 md:px-4 md:py-3 rounded-xl text-sm font-medium transition-all duration-200 group whitespace-nowrap border border-transparent ${activeTab === tab.id ? "bg-indigo-600 text-white shadow-lg shadow-indigo-900/20 border-indigo-500/50" : "text-gray-400 hover:bg-white/5 hover:text-gray-200 hover:border-white/10"}`}
            >
              <tab.icon
                size={18}
                className={`transition-colors shrink-0 ${activeTab === tab.id ? "text-white" : "text-gray-400 md:text-gray-500 md:group-hover:text-gray-300"}`}
              />
              {tab.labelKey ? t(tab.labelKey, tab.label) : tab.label}
            </button>
          ))}
        </nav>
        <div className="p-3 text-center border-t border-white/5 hidden md:block">
          <button
            onClick={() => setActiveTab("about")}
            className="w-full py-2 px-3 rounded-xl bg-white/[0.02] hover:bg-white/5 border border-white/5 hover:border-white/10 text-[11px] text-gray-400 hover:text-white transition flex items-center justify-center gap-1.5 cursor-pointer group"
          >
            <Info size={13} className="text-indigo-400 group-hover:scale-110 transition-transform" />
            <span className="font-medium">TavernRev v1.6.6</span>
          </button>
        </div>
      </aside>      {/*MAIN CONTENT AREA */}
      <main className="flex-1 overflow-y-auto overflow-x-hidden bg-gray-950 p-4 md:p-8 custom-scrollbar relative md:pt-[calc(2rem+env(safe-area-inset-top))] pb-[env(safe-area-inset-bottom)]">
        <div className="max-w-4xl mx-auto pb-20">
          <header className="mb-8 pb-4 border-b border-white/5">
            <h2 className="text-3xl font-bold text-white mb-2">
              {(() => {
                const tab = TABS.find((tb) => tb.id === activeTab);
                return tab ? (tab.labelKey ? t(tab.labelKey, tab.label) : tab.label) : "";
              })()}
            </h2>
            <p className="text-gray-400">
              {t('configureYourParametersAndPreferences', 'Configure your parameters and preferences.')}
            </p>
          </header>

          {/* --- CONNECTION TAB --- */}
          {activeTab === "connection" && (
            <ConnectionTab
                connectionData={connectionData}
                setConnectionData={setConnectionData}
                activeProfileName={activeProfileName}
                setActiveProfileName={setActiveProfileName}
                connectionProfiles={connectionProfiles}
                handleConnectionChange={handleConnectionChange}
                handleDeleteConnection={handleDeleteConnection}
                handleSaveConnection={handleSaveConnection}
                fetchedModels={fetchedModels}
                handleFetchModels={handleFetchModels}
                retryEnabled={retryEnabled}
                setRetryEnabled={setRetryEnabled}
                retryTriggers={retryTriggers}
                setRetryTriggers={setRetryTriggers}
                retryDelay={retryDelay}
                setRetryDelay={setRetryDelay}
                presetsList={presetsList}
            />
          )}

                    {/* --- REMOVED UI TAB --- */}

                    {/* --- TEXT GEN TAB --- */}
                    {activeTab === "textgen" && (
                        <TextGenTab
                            activePresetFile={activePresetFile}
                            presetsList={presetsList}
                            loadPresetData={loadPresetData}
                            handleCreatePreset={handleCreatePreset}
                            handleDeletePreset={handleDeletePreset}
                            handleImportPreset={handleImportPreset}
                            handleSavePresetAs={handleSavePresetAs}
                            handleExportPreset={handleExportPreset}
                            formData={formData}
                            handleFieldChange={handleFieldChange}
                            renderPromptManager={renderPromptManager}
                        />
                    )}

          {/* --- FORMATTING TAB --- */}
          {activeTab === "formatting" && (
            <FormattingTab connectionData={connectionData} formData={formData} handleFieldChange={handleFieldChange} />
          )}

          {activeTab === "persona" && (
            <PersonaTab
              userPersonas={userPersonas}
              handleCreatePersona={handleCreatePersona}
              handleSetDefaultPersona={handleSetDefaultPersona}
              setEditingPersona={setEditingPersona}
              handleDeletePersona={handleDeletePersona}
            />
          )}

          {activeTab === "regex" && (
            <RegexTab
              regexScripts={regexScripts}
              handleImportRegex={handleImportRegex}
              handleExportRegex={handleExportRegex}
              handleCreateScript={handleCreateScript}
              setEditingScript={setEditingScript}
              handleDeleteScript={handleDeleteScript}
              handleToggleScriptStatus={handleToggleScriptStatus}
              handleToggleGroupStatus={handleToggleGroupStatus}
              handleDeleteGroup={handleDeleteGroup}
            />
          )}

          {activeTab === "qr" && (
            <QuickRepliesTab
              quickReplies={quickReplies}
              handleCreateQR={handleCreateQR}
              setEditingQR={setEditingQR}
              handleDeleteQR={handleDeleteQR}
            />
          )}

          {editingPersona && (
            <PersonaEditor
              persona={editingPersona}
              onSave={async (p) => {
               try {
                 await invoke("update_user_persona", { persona: p });
                 markDataChanged();
                 await refreshData();
                 setEditingPersona(null);
               } catch (e) {
                 alert("Error: " + e);
               }
              }}              onCancel={() => setEditingPersona(null)}
            />
          )}

          {activeTab === "user_settings" && (
            <UserSettingsTab
              uiSettings={uiSettings}
              handleUiChange={handleUiChange}
              chatStyle={chatStyle}
              setChatStyle={setChatStyle}
              characterId={characterId}
              bgMode={bgMode}
              setBgMode={setBgMode}
              setCustomBg={setCustomBg}
            />
          )}

          {/* --- EXTENSIONS TAB --- */}
          {activeTab === "extensions" && (
            <ExtensionsTab
              addToast={addToast}
            />
          )}

          {/* --- IMAGE GENERATION TAB --- */}
          {activeTab === "imagegen" && (
            <ImageGenerationTab
              formData={formData}
              handleFieldChange={handleFieldChange}
              addToast={addToast}
            />
          )}

          {activeTab === "world" && (
            <WorldInfoTab
              formData={formData}
              handleFieldChange={handleFieldChange}
              chatId={chatId}
              characterId={characterId}
              addToast={addToast}
              activePresetFile={activePresetFile || undefined}
            />
          )}

          {activeTab === "sync" && (
            <SyncTab
              syncProvider={syncProvider}
              handleSyncProviderChange={handleSyncProviderChange}
              isDropboxConnected={isDropboxConnected}
              isGDriveConnected={isGDriveConnected}
              handleConnectDropbox={handleConnectDropbox}
              handleConnectGDrive={handleConnectGDrive}
              handleLogoutDropbox={handleLogoutDropbox}
              handleLogoutGDrive={handleLogoutGDrive}
              handlePush={handlePush}
              handlePull={handlePull}
              isPushing={isPushing}
              isPulling={isPulling}
              syncStatus={syncStatus}
              autoSyncEnabled={autoSyncEnabled}
              setAutoSyncEnabled={setAutoSyncEnabled}
            />
          )}

          {activeTab === "rag" && (
            <RagSettingsTab chatId={chatId} addToast={addToast} />
          )}

          {activeTab === "advanced" && (
            <AdvancedTab addToast={addToast} setShowConsole={setShowConsole} />
          )}

          {activeTab === "janitor" && (
            <div className="space-y-6 max-w-2xl animate-in fade-in slide-in-from-bottom-2 duration-300">
              <div className="p-6 bg-gray-900/50 rounded-3xl border border-white/5 space-y-6">
                <div>
                  <h2 className="text-xl font-bold text-white mb-2 flex items-center gap-2">
                    <Link className="text-indigo-400" />
                    <span>{t('janitorShadowProxyTitle', 'Janitor.ai Shadow Proxy')}</span>
                  </h2>
                  <p className="text-xs text-gray-400">
                    {t('janitorProxyDesc', 'Automatically compiles prompts and extracts hidden lorebooks and World Info via a secure background WebView session, bypassing Cloudflare.')}
                  </p>
                </div>

                {/* Session Status & Lifecycle Controls Card */}
                <div className="p-5 bg-gradient-to-br from-gray-900/80 to-indigo-950/20 border border-white/10 rounded-2xl space-y-4">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div>
                      <div className="text-xs text-gray-400 uppercase font-bold tracking-wider mb-1">
                        {t('janitorStatusLabel', 'Shadow Proxy Status')}
                      </div>
                      <div className="flex items-center gap-2">
                        {isJanitorWindowRunning && janitorUserId ? (
                          <span className="px-3 py-1 text-xs font-bold bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 rounded-full flex items-center gap-1.5">
                            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span>
                            {t('janitorStatusActive', '🟢 Session Active (Background)')}
                          </span>
                        ) : isJanitorWindowRunning ? (
                          <span className="px-3 py-1 text-xs font-bold bg-amber-500/20 text-amber-400 border border-amber-500/30 rounded-full flex items-center gap-1.5 animate-pulse">
                            <span className="w-2 h-2 rounded-full bg-amber-400"></span>
                            {t('janitorStatusWaiting', '🟡 Waiting for Login')}
                          </span>
                        ) : janitorUserId ? (
                          <span className="px-3 py-1 text-xs font-bold bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 rounded-full flex items-center gap-1.5">
                            {t('janitorStatusStopped', '⚪ Stopped (Saved Data)')}
                          </span>
                        ) : (
                          <span className="px-3 py-1 text-xs font-bold bg-gray-700/40 text-gray-400 border border-white/10 rounded-full flex items-center gap-1.5">
                            {t('janitorStatusNotRunning', '⚪ Not Running')}
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Action Controls */}
                    <div className="flex items-center gap-2 flex-wrap">
                      {!isJanitorWindowRunning ? (
                        <button
                          onClick={async () => {
                            try {
                              addToast(t('janitorStartingWindowToast', 'Starting Janitor.ai window...'), "info");
                              await invoke("open_janitor_login_window");
                              refreshJanitorStatus();
                            } catch (e: any) {
                              addToast(t('janitorWindowErrorToast', 'Window error: ') + e, "error");
                            }
                          }}
                          className="px-4 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold rounded-xl transition shadow-lg shadow-indigo-900/30 cursor-pointer flex items-center gap-2"
                        >
                          <Zap size={14} />
                          <span>{t('janitorStartSession', 'Start Session')}</span>
                        </button>
                      ) : (
                        <>
                          <button
                            onClick={async () => {
                              try {
                                await invoke("open_janitor_login_window");
                                refreshJanitorStatus();
                              } catch (e: any) {
                                addToast(t('janitorWindowErrorToast', 'Window error: ') + e, "error");
                              }
                            }}
                            className="px-3.5 py-2 bg-white/10 hover:bg-white/20 text-white text-xs font-bold rounded-xl transition cursor-pointer flex items-center gap-1.5"
                            title={t('janitorShowWindowTooltip', 'Open Janitor browser window for checking or login')}
                          >
                            <Eye size={14} />
                            <span>{t('janitorShowWindow', 'Show Window')}</span>
                          </button>

                          {isJanitorWindowVisible && (
                            <button
                              onClick={async () => {
                                try {
                                  await invoke("hide_janitor_login_window");
                                  refreshJanitorStatus();
                                } catch (e: any) {
                                  addToast("Error: " + e, "error");
                                }
                              }}
                              className="px-3 py-2 bg-white/5 hover:bg-white/10 text-gray-300 text-xs font-bold rounded-xl transition cursor-pointer flex items-center gap-1.5"
                              title={t('janitorHideWindowTooltip', 'Minimize Janitor window back to background')}
                            >
                              <EyeOff size={14} />
                              <span>{t('janitorHideWindow', 'Hide')}</span>
                            </button>
                          )}

                          <button
                            onClick={async () => {
                              try {
                                await invoke("close_janitor_login_window");
                                addToast(t('janitorSessionStoppedToast', 'Session window stopped'), "info");
                                refreshJanitorStatus();
                              } catch (e: any) {
                                addToast("Error: " + e, "error");
                              }
                            }}
                            className="px-3 py-2 bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 border border-rose-500/20 text-xs font-bold rounded-xl transition cursor-pointer flex items-center gap-1.5"
                            title={t('janitorStopSessionTooltip', 'Close background session window')}
                          >
                            <Power size={14} />
                            <span>{t('janitorStopSession', 'Stop')}</span>
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  <p className="text-xs text-gray-400 leading-relaxed">
                    {isJanitorWindowRunning && janitorUserId
                      ? t('janitorSessionRunningDesc', 'Session is active and running in the background. All character cards with Shadow Proxy enabled will automatically receive compiled context and lorebooks.')
                      : isJanitorWindowRunning
                      ? t('janitorSessionWindowOpenDesc', 'Browser window is open. Please log into your account on the opened Janitor.ai page — the window will automatically minimize after login.')
                      : t('janitorSessionStartPrompt', 'To use Shadow Proxy, start the session and log into Janitor.ai once. The session will remain active in the background.')}
                  </p>
                </div>

                {/* User ID Configuration Card */}
                <div className="space-y-4 pt-2">
                  <div className="space-y-2">
                    <label className="text-xs font-bold text-indigo-400 uppercase tracking-wider ml-1 flex items-center justify-between">
                      <span>{t('janitorUserIdLabel', 'Janitor User ID (UUID) *')}</span>
                      <span className="text-[10px] text-gray-400 normal-case font-normal">{t('janitorUserIdRequired', 'Required for prompt compilation')}</span>
                    </label>
                    <input
                      value={janitorUserId}
                      onChange={(e) => setJanitorUserId(e.target.value.trim())}
                      className="w-full bg-gray-900 border border-white/10 rounded-2xl px-5 py-3.5 text-sm text-white focus:outline-none focus:border-indigo-500 transition-all font-mono"
                      placeholder="e.g. e48b1cb5-3bc7-43fb-897b-0c45d117b36b"
                    />
                    <p className="text-[11px] text-gray-400 ml-1">
                      {t('janitorUserIdHelp', 'Your unique User ID on Janitor.ai. You can copy it from your profile link or browser network requests.')}
                    </p>
                  </div>
                </div>

                {/* How it works info */}
                <div className="p-4 bg-white/[0.02] border border-white/5 rounded-2xl space-y-2">
                  <div className="text-xs font-bold text-indigo-300 flex items-center gap-1.5">
                    <HelpCircle size={14} />
                    <span>{t('janitorHowItWorks', 'How does it work?')}</span>
                  </div>
                  <ul className="text-xs text-gray-400 space-y-1.5 list-disc list-inside">
                    <li>{t('janitorHowItWorks1', 'The session runs inside an isolated browser window (WebView), completely bypassing Cloudflare WAF.')}</li>
                    <li>{t('janitorHowItWorks2', 'In character settings (Janitor tab), enable «Janitor Shadow Proxy» and specify Character ID and Chat ID.')}</li>
                    <li>{t('janitorHowItWorks3', 'Before each message, TavernRev seamlessly compiles the system prompt via Janitor and extracts only the triggered lorebook entries.')}</li>
                  </ul>
                </div>

                {/* Collapsible Session Cookies Section */}
                <div className="pt-2 border-t border-white/5">
                  <button
                    onClick={() => setShowJanitorAdvanced((prev) => !prev)}
                    className="w-full flex items-center justify-between py-2 text-xs font-bold text-gray-400 hover:text-gray-200 transition cursor-pointer"
                  >
                    <span className="uppercase tracking-wider">{t('janitorCookiesSection', 'Session Cookies / Advanced')}</span>
                    <ChevronDown
                      size={16}
                      className={`transform transition-transform ${showJanitorAdvanced ? "rotate-180" : ""}`}
                    />
                  </button>

                  {showJanitorAdvanced && (
                    <div className="space-y-4 pt-3 animate-in fade-in duration-200">
                      <div className="space-y-2">
                        <label className="text-xs font-bold text-indigo-400 uppercase tracking-wider ml-1">
                          {t('janitorCookiesLabel', 'Session Cookies (Optional for WebView)')}
                        </label>
                        <input
                          type="password"
                          value={janitorSessionToken}
                          onChange={(e) => setJanitorSessionToken(e.target.value.trim())}
                          className="w-full bg-gray-900 border border-white/10 rounded-2xl px-5 py-3 text-sm text-white focus:outline-none focus:border-indigo-500 transition-all font-mono"
                          placeholder="sb-auth-token.0=...;"
                        />
                        <p className="text-[11px] text-gray-500 ml-1">
                          {t('janitorCookiesHelp', 'Cookies are captured automatically when the browser window is open.')}
                        </p>
                      </div>

                      <div className="pt-2 flex justify-end">
                        <button
                          onClick={async () => {
                            setJanitorSessionToken("");
                            setJanitorUserId("");
                            localStorage.removeItem("janitor_session_token");
                            localStorage.removeItem("janitor_user_id");
                            await invoke("close_janitor_login_window").catch(() => {});
                            addToast(t('janitorDataResetToast', 'Janitor session data reset'), "info");
                            refreshJanitorStatus();
                          }}
                          className="px-3.5 py-2 bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 border border-rose-500/20 text-xs font-bold rounded-xl transition cursor-pointer flex items-center gap-1.5"
                        >
                          <Trash2 size={13} />
                          <span>{t('janitorResetData', 'Reset Janitor Data')}</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
          {activeTab === "about" && (
            <AboutTab addToast={addToast} />
          )}

        </div>
      </main>
      
      {showConsole && (
        <DebugConsole
          onClose={() => setShowConsole(false)}
          onNavigateToModule={handleNavigateToModule}
        />
      )}
    </div>
  );
}
