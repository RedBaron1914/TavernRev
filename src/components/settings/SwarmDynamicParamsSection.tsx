import React, { useState, useEffect, useMemo } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import {
  RefreshCw,
  ChevronDown,
  ChevronRight,
  AlertTriangle,
  Trash2,
  Sliders,
  CheckCircle2,
  WifiOff,
} from "lucide-react";

export interface SwarmParam {
  id: string;
  name: string;
  description?: string;
  type: string;
  subtype?: string;
  default?: any;
  min?: number;
  max?: number;
  step?: number;
  values?: string[];
  visible?: boolean;
  advanced?: boolean;
  toggleable?: boolean;
  group?: string;
  priority?: number;
  feature_flag?: string;
}

export interface SwarmParamGroup {
  id: string;
  name: string;
  description?: string;
  advanced?: boolean;
  open?: boolean;
  priority?: number;
  parent?: string;
}

export interface SwarmSchema {
  list: SwarmParam[];
  groups: SwarmParamGroup[];
  models: Record<string, string[]>;
  timestamp?: number;
}

interface SwarmDynamicParamsSectionProps {
  url: string;
  authToken: string;
  customParams: Record<string, any>;
  onChange: (newParams: Record<string, any>) => void;
  addToast?: (msg: string, type: "success" | "error" | "info") => void;
}

// Built-in parameters that TavernRev already has dedicated UI inputs for
const CORE_SWARM_PARAMS = new Set([
  "session_id",
  "images",
  "donotsave",
  "prompt",
  "negativeprompt",
  "width",
  "height",
  "steps",
  "cfgscale",
  "seed",
  "model",
  "sampler",
  "refinermodel",
  "refinerupscalemethod",
  "refinerupscalesize",
  "refinercontrolpercent",
  "refinersteps",
]);

export const SwarmDynamicParamsSection: React.FC<SwarmDynamicParamsSectionProps> = ({
  url,
  authToken,
  customParams = {},
  onChange,
  addToast,
}) => {
  const { t } = useTranslation();
  const [schema, setSchema] = useState<SwarmSchema | null>(null);
  const [loading, setLoading] = useState(false);
  const [isOnline, setIsOnline] = useState<boolean | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({
    sampling: true,
    extra: true,
  });

  // Load cached schema on mount or URL change
  useEffect(() => {
    if (!url) return;
    invoke<SwarmSchema | null>("get_cached_swarm_schema", { url })
      .then((cached) => {
        if (cached && cached.list) {
          setSchema(cached);
        }
      })
      .catch((e) => console.error("Failed to load cached swarm schema:", e));
  }, [url]);

  const handleFetchSchema = async () => {
    if (!url) {
      if (addToast) addToast(t("enterSwarmUrlFirst", "Please enter SwarmUI URL first"), "info");
      return;
    }
    setLoading(true);
    try {
      const res = await invoke<SwarmSchema>("get_swarm_schema", {
        url,
        auth: authToken || "",
      });
      setSchema(res);
      setIsOnline(true);
      if (addToast) {
        addToast(
          t("swarmSchemaLoaded", "SwarmUI parameters synced ({{count}} found)", {
            count: res.list?.length || 0,
          }),
          "success"
        );
      }
    } catch (e: any) {
      setIsOnline(false);
      console.error(e);
      if (addToast) {
        addToast(
          t("swarmSchemaFailed", "Could not reach SwarmUI: ") + (e?.message || e),
          "error"
        );
      }
    } finally {
      setLoading(false);
    }
  };

  const toggleGroup = (groupId: string) => {
    setOpenGroups((prev) => ({
      ...prev,
      [groupId]: !prev[groupId],
    }));
  };

  const handleParamChange = (id: string, value: any) => {
    const updated = { ...customParams };
    if (value === undefined || value === null || value === "") {
      delete updated[id];
    } else {
      updated[id] = value;
    }
    onChange(updated);
  };

  const handleRemoveParam = (id: string) => {
    const updated = { ...customParams };
    delete updated[id];
    onChange(updated);
  };

  const handleClearAllCustom = () => {
    onChange({});
  };

  // Filter params: exclude core params, filter advanced if not toggled
  const { groupedParams, orphanedKeys, groupsList } = useMemo(() => {
    const validParamIds = new Set<string>();
    const grouped: Record<string, SwarmParam[]> = {};

    if (schema?.list) {
      for (const p of schema.list) {
        validParamIds.add(p.id);
        if (CORE_SWARM_PARAMS.has(p.id)) continue;
        if (p.visible === false) continue;
        if (p.advanced && !showAdvanced) continue;

        const grp = p.group || "extra";
        if (!grouped[grp]) grouped[grp] = [];
        grouped[grp].push(p);
      }
    }

    // Identify orphaned/deprecated parameters saved in preset but not found on server schema
    const orphaned = Object.keys(customParams).filter(
      (k) => !CORE_SWARM_PARAMS.has(k) && schema?.list && !validParamIds.has(k)
    );

    // Build ordered groups list
    const groupsMap = new Map<string, SwarmParamGroup>();
    if (schema?.groups) {
      schema.groups.forEach((g) => groupsMap.set(g.id, g));
    }

    const availableGroupIds = Object.keys(grouped);
    const resolvedGroups = availableGroupIds.map((gid) => {
      const gObj = groupsMap.get(gid);
      return {
        id: gid,
        name: gObj?.name || (gid.charAt(0).toUpperCase() + gid.slice(1)),
        description: gObj?.description,
        priority: gObj?.priority ?? 0,
      };
    }).sort((a, b) => b.priority - a.priority);

    return { groupedParams: grouped, orphanedKeys: orphaned, groupsList: resolvedGroups };
  }, [schema, showAdvanced, customParams]);

  const activeCustomCount = Object.keys(customParams).filter(
    (k) => !CORE_SWARM_PARAMS.has(k)
  ).length;

  return (
    <div className="space-y-4 pt-2">
      {/* Header bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 p-3 bg-gray-900/60 rounded-xl border border-white/5">
        <div className="flex items-center gap-2">
          <Sliders size={16} className="text-cyan-400" />
          <span className="text-xs font-semibold text-gray-200">
            {t("swarmDynamicParameters", "SwarmUI Dynamic Parameters")}
          </span>
          {activeCustomCount > 0 && (
            <span className="text-[10px] bg-cyan-950 text-cyan-300 font-mono px-2 py-0.5 rounded-full border border-cyan-800/40">
              {activeCustomCount} {t("active", "active")}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {/* Status Badge */}
          {schema ? (
            <span
              className={`text-[10px] px-2 py-0.5 rounded flex items-center gap-1 font-mono ${
                isOnline === false
                  ? "bg-amber-950/60 text-amber-300 border border-amber-800/30"
                  : isOnline === true
                  ? "bg-emerald-950/60 text-emerald-300 border border-emerald-800/30"
                  : "bg-gray-800 text-gray-400 border border-white/5"
              }`}
              title={schema.timestamp ? `Synced: ${new Date(schema.timestamp * 1000).toLocaleString()}` : ""}
            >
              {isOnline === false ? (
                <>
                  <WifiOff size={10} />
                  {t("offlineCached", "Offline (Cached)")}
                </>
              ) : isOnline === true ? (
                <>
                  <CheckCircle2 size={10} />
                  {t("onlineSynced", "Synced")}
                </>
              ) : (
                <>
                  <CheckCircle2 size={10} />
                  {t("cachedSchema", "Cached Schema")}
                </>
              )}
            </span>
          ) : (
            <span className="text-[10px] px-2 py-0.5 rounded bg-gray-800 text-gray-400 font-mono">
              {t("notSynced", "Not synced")}
            </span>
          )}

          <button
            type="button"
            onClick={handleFetchSchema}
            disabled={loading || !url}
            className="flex items-center gap-1.5 px-3 py-1 bg-cyan-600/20 hover:bg-cyan-600/30 text-cyan-300 border border-cyan-500/30 rounded-lg text-xs font-medium transition disabled:opacity-50"
          >
            <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
            {loading ? t("syncing", "Syncing...") : t("syncSwarm", "Sync SwarmUI")}
          </button>
        </div>
      </div>

      {/* Orphaned / Deprecated Parameters Warning */}
      {orphanedKeys.length > 0 && (
        <div className="p-3 bg-amber-950/40 border border-amber-500/30 rounded-xl space-y-2">
          <div className="flex items-center justify-between text-xs text-amber-300 font-semibold">
            <span className="flex items-center gap-1.5">
              <AlertTriangle size={14} className="text-amber-400" />
              {t("unsupportedParamsTitle", "Preset contains parameters not present on server:")}
            </span>
            <button
              type="button"
              onClick={() => {
                const updated = { ...customParams };
                orphanedKeys.forEach((k) => delete updated[k]);
                onChange(updated);
              }}
              className="text-[11px] text-amber-300 hover:text-white underline font-normal"
            >
              {t("removeAllUnsupported", "Clean All")}
            </button>
          </div>
          <div className="space-y-1.5">
            {orphanedKeys.map((k) => (
              <div
                key={k}
                className="flex items-center justify-between bg-black/40 px-2.5 py-1 rounded text-xs border border-white/5"
              >
                <div className="font-mono text-gray-300 truncate mr-2">
                  <span className="text-amber-400">{k}</span>: {JSON.stringify(customParams[k])}
                </div>
                <button
                  type="button"
                  onClick={() => handleRemoveParam(k)}
                  className="text-gray-500 hover:text-red-400 transition p-1"
                  title={t("removeParam", "Remove parameter")}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Show Advanced Toggle */}
      {schema && (
        <div className="flex items-center justify-between px-1 text-xs">
          <label className="flex items-center gap-2 cursor-pointer text-gray-400 hover:text-gray-200">
            <input
              type="checkbox"
              checked={showAdvanced}
              onChange={(e) => setShowAdvanced(e.target.checked)}
              className="rounded bg-gray-950 border-gray-700 text-cyan-600 focus:ring-0"
            />
            <span>{t("showAdvancedOptions", "Display Advanced Options")}</span>
          </label>

          {activeCustomCount > 0 && (
            <button
              type="button"
              onClick={handleClearAllCustom}
              className="text-[11px] text-gray-500 hover:text-red-400 transition"
            >
              {t("clearCustomParams", "Reset Custom Parameters")}
            </button>
          )}
        </div>
      )}

      {/* Parameter Groups Accordions */}
      {!schema ? (
        <div className="p-6 text-center text-xs text-gray-500 bg-gray-950/40 border border-white/5 rounded-xl space-y-2">
          <p>{t("noSwarmSchemaMsg", "Connect to SwarmUI and click 'Sync SwarmUI' above to discover all model, sampler, VAE, scheduler, and extension parameters.")}</p>
        </div>
      ) : (
        <div className="space-y-2">
          {groupsList.map((grp) => {
            const params = groupedParams[grp.id] || [];
            if (params.length === 0) return null;
            const isOpen = !!openGroups[grp.id];

            const activeInGroup = params.filter(
              (p) => customParams[p.id] !== undefined
            ).length;

            return (
              <div
                key={grp.id}
                className="border border-white/5 rounded-xl overflow-hidden bg-gray-950/50"
              >
                <button
                  type="button"
                  onClick={() => toggleGroup(grp.id)}
                  className="w-full flex items-center justify-between p-3 text-left hover:bg-white/[0.02] transition"
                >
                  <div className="flex items-center gap-2">
                    {isOpen ? <ChevronDown size={14} className="text-gray-400" /> : <ChevronRight size={14} className="text-gray-400" />}
                    <span className="text-xs font-semibold text-gray-200">{grp.name}</span>
                    {grp.description && (
                      <span className="text-[10px] text-gray-500 hidden sm:inline truncate max-w-xs">
                        — {grp.description}
                      </span>
                    )}
                  </div>
                  {activeInGroup > 0 && (
                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-cyan-950 text-cyan-300 border border-cyan-800/40">
                      {activeInGroup}
                    </span>
                  )}
                </button>

                {isOpen && (
                  <div className="p-3 border-t border-white/5 space-y-3 bg-black/20">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      {params.map((param) => (
                        <SwarmParamInput
                          key={param.id}
                          param={param}
                          value={customParams[param.id]}
                          modelsMap={schema.models}
                          onChange={(val) => handleParamChange(param.id, val)}
                        />
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

interface SwarmParamInputProps {
  param: SwarmParam;
  value: any;
  modelsMap?: Record<string, string[]>;
  onChange: (val: any) => void;
}

const SwarmParamInput: React.FC<SwarmParamInputProps> = ({
  param,
  value,
  modelsMap = {},
  onChange,
}) => {
  const isSet = value !== undefined;
  const currentValue = isSet ? value : param.default ?? "";

  // 1. Boolean Toggle
  if (param.type === "boolean") {
    return (
      <div className="flex items-center justify-between p-2.5 bg-gray-900/40 border border-white/5 rounded-xl">
        <div className="min-w-0 pr-2">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-gray-200 truncate" title={param.name}>
              {param.name}
            </span>
            {isSet && (
              <button
                type="button"
                onClick={() => onChange(undefined)}
                className="text-[10px] text-gray-500 hover:text-gray-300 underline"
              >
                Reset
              </button>
            )}
          </div>
          {param.description && (
            <div className="text-[10px] text-gray-500 truncate" title={param.description}>
              {param.description}
            </div>
          )}
        </div>
        <input
          type="checkbox"
          checked={Boolean(currentValue)}
          onChange={(e) => onChange(e.target.checked)}
          className="rounded bg-gray-950 border-gray-700 text-cyan-600 focus:ring-0 cursor-pointer"
        />
      </div>
    );
  }

  // 2. Select with preset values or model subtype
  const options: string[] = param.values
    ? param.values
    : param.type === "model" && param.subtype && modelsMap[param.subtype]
    ? modelsMap[param.subtype]
    : [];

  if (options.length > 0) {
    return (
      <div className="space-y-1 p-2.5 bg-gray-900/40 border border-white/5 rounded-xl">
        <div className="flex items-center justify-between">
          <label className="text-xs font-medium text-gray-300 truncate" title={param.name}>
            {param.name}
          </label>
          {isSet && (
            <button
              type="button"
              onClick={() => onChange(undefined)}
              className="text-[10px] text-gray-500 hover:text-gray-300 underline"
            >
              Reset
            </button>
          )}
        </div>
        <select
          value={String(currentValue)}
          onChange={(e) => {
            const v = e.target.value;
            onChange(v === "" ? undefined : v);
          }}
          className="w-full bg-gray-950 border border-gray-700 rounded-lg px-2.5 py-1.5 text-xs text-white outline-none focus:border-cyan-500 transition"
        >
          <option value="">(Default: {param.default ?? "None"})</option>
          {options.map((opt) => (
            <option key={opt} value={opt}>
              {opt}
            </option>
          ))}
        </select>
        {param.description && (
          <p className="text-[10px] text-gray-500 truncate" title={param.description}>
            {param.description}
          </p>
        )}
      </div>
    );
  }

  // 3. Integer / Decimal Slider + Number Input
  if (param.type === "integer" || param.type === "decimal") {
    const min = param.min ?? 0;
    const max = param.max ?? (param.type === "integer" ? 100 : 10);
    const step = param.step ?? (param.type === "integer" ? 1 : 0.05);

    return (
      <div className="space-y-1.5 p-2.5 bg-gray-900/40 border border-white/5 rounded-xl">
        <div className="flex items-center justify-between">
          <label className="text-xs font-medium text-gray-300 truncate" title={param.name}>
            {param.name}
          </label>
          <div className="flex items-center gap-1.5">
            <span className="text-[11px] font-mono text-cyan-300">
              {currentValue}
            </span>
            {isSet && (
              <button
                type="button"
                onClick={() => onChange(undefined)}
                className="text-[10px] text-gray-500 hover:text-gray-300 underline"
              >
                Reset
              </button>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <input
            type="range"
            min={min}
            max={max}
            step={step}
            value={Number(currentValue) || min}
            onChange={(e) => {
              const num = param.type === "integer" ? parseInt(e.target.value) : parseFloat(e.target.value);
              onChange(isNaN(num) ? undefined : num);
            }}
            className="flex-1 accent-cyan-500 cursor-pointer h-1.5 bg-gray-800 rounded-lg"
          />
          <input
            type="number"
            min={min}
            max={max}
            step={step}
            value={currentValue === undefined ? "" : currentValue}
            onChange={(e) => {
              if (e.target.value === "") {
                onChange(undefined);
              } else {
                const num = param.type === "integer" ? parseInt(e.target.value) : parseFloat(e.target.value);
                onChange(isNaN(num) ? undefined : num);
              }
            }}
            className="w-16 bg-gray-950 border border-gray-700 rounded-lg px-2 py-1 text-xs text-white text-right font-mono outline-none focus:border-cyan-500 transition"
          />
        </div>

        {param.description && (
          <p className="text-[10px] text-gray-500 truncate" title={param.description}>
            {param.description}
          </p>
        )}
      </div>
    );
  }

  // 4. Default: Text input
  return (
    <div className="space-y-1 p-2.5 bg-gray-900/40 border border-white/5 rounded-xl">
      <div className="flex items-center justify-between">
        <label className="text-xs font-medium text-gray-300 truncate" title={param.name}>
          {param.name}
        </label>
        {isSet && (
          <button
            type="button"
            onClick={() => onChange(undefined)}
            className="text-[10px] text-gray-500 hover:text-gray-300 underline"
          >
            Reset
          </button>
        )}
      </div>
      <input
        type="text"
        value={String(currentValue)}
        placeholder={param.default ? `Default: ${param.default}` : ""}
        onChange={(e) => onChange(e.target.value === "" ? undefined : e.target.value)}
        className="w-full bg-gray-950 border border-gray-700 rounded-lg px-2.5 py-1.5 text-xs text-white outline-none focus:border-cyan-500 transition"
      />
      {param.description && (
        <p className="text-[10px] text-gray-500 truncate" title={param.description}>
          {param.description}
        </p>
      )}
    </div>
  );
};
