use serde::{Serialize, Deserialize};
use std::collections::HashMap;
use regex::Regex;
use rand::Rng;
use rand::seq::SliceRandom;
use chrono::Local;
use handlebars::{Handlebars, Helper, Context, RenderContext, Output, HelperResult};
use tiktoken_rs::cl100k_base;
use crate::api_client::PromptModuleTrace;
use crate::script_engine::{Evaluator};

// --- DATA STRUCTURES ---

#[derive(Serialize, Deserialize, Debug, Clone, Default)]
pub struct CharacterData {
    pub name: String,
    pub description: String,
    pub personality: String,
    pub scenario: String,
    pub first_mes: String,
    pub mes_example: String,
    pub creator_notes: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PromptModule {
    pub identifier: String,
    pub name: String,
    pub content: String,
    #[serde(default = "default_role")]
    pub role: String,
    pub enabled: bool,
    #[serde(default)]
    pub injection_order: i64,
    #[serde(default)]
    pub injection_depth: i64,
    #[serde(default)]
    pub injection_position: i64, // 0 = Relative, 1 = In-Chat
    #[serde(default)]
    pub system_prompt: bool,
    pub marker: Option<bool>,
    #[serde(default)]
    pub forbid_overrides: bool,
    #[serde(default)]
    pub injection_trigger: Vec<String>,
    #[serde(default)]
    pub exclude_from_visual_compression: bool,
}

fn default_role() -> String { "system".to_string() }

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct Message {
    pub role: String,
    pub content: String,
    pub name: Option<String>,
    #[serde(default)]
    pub images: Option<Vec<String>>,
    #[serde(default)]
    pub db_id: Option<i64>,
    #[serde(default)]
    pub exclude_from_visual_compression: bool,
}

#[derive(Clone, Debug)]
pub struct ScanEntry {
    pub id: Option<i64>,
    pub keys: Vec<String>,
    pub content: String,
    pub enabled: bool,
    pub constant: bool,
    pub priority: i64,
    pub probability: i64,
    pub position: String,
    pub depth: i64,
    pub source: String,
}

#[derive(Clone, Debug)]
pub struct WISettings {
    pub depth: i32,
    pub recursive: bool,
    pub case_sensitive: bool,
    pub match_whole_words: bool,
    pub max_recursion: i32,
    pub token_budget: i32,
    pub include_names: bool,
    pub insertion_strategy: String,
}

async fn apply_budget(entries: Vec<ScanEntry>, budget: i32) -> Vec<ScanEntry> {
    if budget <= 0 { return entries; }
    
    let bpe = match cl100k_base() {
        Ok(b) => b,
        Err(_) => return entries,
    };

    let mut current_tokens = 0;
    let mut final_entries = Vec::new();
    
    for entry in entries {
        let count = bpe.encode_with_special_tokens(&entry.content).len() as i32;
        if current_tokens + count <= budget {
            current_tokens += count;
            final_entries.push(entry);
        }
    }
    
    final_entries
}

// --- SCANNER ---

async fn scan_lore(text: &str, entries: &[ScanEntry], settings: &WISettings, evaluator: &mut Evaluator, ctx_map: &HashMap<String, String>) -> Vec<ScanEntry> {
    let mut triggered_indices = std::collections::HashSet::new();
    let mut active_entries = Vec::new();
    
    // Maintain both raw and lower versions for different matching modes
    let mut scan_text_raw = text.to_string(); 
    let mut scan_text_lower = text.to_lowercase();
    
    let max_depth = if settings.recursive { settings.max_recursion } else { 1 };
    let mut depth = 0;
    
    loop {
        if depth >= max_depth { break; }
        let mut new_triggers = false;
        let mut next_scan_text_raw = String::new();
        
        for (idx, entry) in entries.iter().enumerate() {
            if !entry.enabled || triggered_indices.contains(&idx) { continue; }
            
            if entry.probability < 100 {
                let roll: i64 = rand::thread_rng().gen_range(0..100);
                if roll >= entry.probability { continue; }
            }
            
            let mut matched = false;
            if entry.constant {
                matched = true;
            } else {
                for key in &entry.keys {
                    let key_trim = key.trim();
                    if key_trim.is_empty() { continue; }
                    
                    if settings.match_whole_words {
                        let escaped = regex::escape(key_trim);
                        let pattern = if settings.case_sensitive {
                            format!(r"\b{}\b", escaped)
                        } else {
                            format!(r"(?i)\b{}\b", escaped)
                        };
                        
                        if let Ok(re) = Regex::new(&pattern) {
                            if re.is_match(&scan_text_raw) {
                                matched = true;
                                break;
                            }
                        }
                    } else {
                        let target = if settings.case_sensitive { &scan_text_raw } else { &scan_text_lower };
                        let key_target = if settings.case_sensitive { key_trim.to_string() } else { key_trim.to_lowercase() };
                        
                        if target.contains(&key_target) {
                            matched = true;
                            break;
                        }
                    }
                }
            }
            
            if matched {
                triggered_indices.insert(idx);
                active_entries.push(entry.clone());
                
                // NEW: Process macros so they can trigger other lore entries in next depth
                let processed = process_text(evaluator, &entry.content, ctx_map).await;
                next_scan_text_raw.push_str(&processed);
                next_scan_text_raw.push('\n');
                new_triggers = true;
            }
        }
        
        if !new_triggers { break; }
        
        scan_text_raw = next_scan_text_raw.clone();
        scan_text_lower = scan_text_raw.to_lowercase();
        
        depth += 1;
    }
    
    active_entries.sort_by(|a, b| {
        match settings.insertion_strategy.as_str() {
            "global_first" => {
                let order = |s: &str| match s { "global" => 3, "chat" => 2, _ => 1 };
                let order_a = order(&a.source);
                let order_b = order(&b.source);
                if order_a != order_b { order_b.cmp(&order_a) } else { b.priority.cmp(&a.priority) }
            },
            "priority" => b.priority.cmp(&a.priority),
            _ => { // Default: char_first
                let order = |s: &str| match s { "character" => 3, "chat" => 2, _ => 1 };
                let order_a = order(&a.source);
                let order_b = order(&b.source);
                if order_a != order_b { order_b.cmp(&order_a) } else { b.priority.cmp(&a.priority) }
            }
        }
    });

    active_entries
}

// --- HELPERS ---

fn eq_helper(h: &Helper, _: &Handlebars, _: &Context, _: &mut RenderContext, out: &mut dyn Output) -> HelperResult {
    let p1 = h.param(0).and_then(|v| v.value().as_str()).unwrap_or("");
    let p2 = h.param(1).and_then(|v| v.value().as_str()).unwrap_or("");
    if p1 == p2 { out.write("true")?; }
    Ok(())
}

fn random_helper(h: &Helper, _: &Handlebars, _: &Context, _: &mut RenderContext, out: &mut dyn Output) -> HelperResult {
    let param = h.param(0).and_then(|v| v.value().as_str()).unwrap_or("");
    let opts: Vec<&str> = if param.contains("::") {
        param.split("::").collect()
    } else {
        param.split(',').collect()
    };
    
    let mut rng = rand::thread_rng();
    if let Some(choice) = opts.choose(&mut rng) {
        out.write(choice.trim())?;
    }
    Ok(())
}

static RE_ROLL_HELPER: OnceLock<Regex> = OnceLock::new();

fn roll_helper(h: &Helper, _: &Handlebars, _: &Context, _: &mut RenderContext, out: &mut dyn Output) -> HelperResult {
    let formula = h.param(0).and_then(|v| v.value().as_str()).unwrap_or("1d20");
    let re = RE_ROLL_HELPER.get_or_init(|| Regex::new(r"(\d+)?d(\d+)(?:\+(\d+))?").unwrap());
    
    let mut rng = rand::thread_rng();
    let result = if let Some(caps) = re.captures(formula) {
        let count: u32 = caps.get(1).map_or(1, |m| m.as_str().parse().unwrap_or(1));
        let sides: u32 = caps[2].parse().unwrap_or(20);
        let bonus: u32 = caps.get(3).map_or(0, |m| m.as_str().parse().unwrap_or(0));
        
        if sides == 0 { 0 } else {
            let mut total = 0;
            for _ in 0..count {
                total += rng.gen_range(1..=sides);
            }
            total + bonus
        }
    } else {
        0
    };
    out.write(&result.to_string())?;
    Ok(())
}

static RE_THINK: OnceLock<Regex> = OnceLock::new();

pub fn clean_thinking(text: &str) -> String {
    let re = RE_THINK.get_or_init(|| Regex::new(r"(?si)<think>.*?</think>|<thinking>.*?</thinking>|<reasoning>.*?</reasoning>").unwrap());
    re.replace_all(text, "").to_string()
}

use std::sync::OnceLock;

static RE_GETVAR: OnceLock<Regex> = OnceLock::new();
static RE_RANDOM: OnceLock<Regex> = OnceLock::new();
static RE_ROLL: OnceLock<Regex> = OnceLock::new();
static RE_SIMPLE_MACRO: OnceLock<Regex> = OnceLock::new();
static RE_TRIM: OnceLock<Regex> = OnceLock::new();
static RE_DATETIMEFORMAT: OnceLock<Regex> = OnceLock::new();
static RE_MOMENT_TOKENS: OnceLock<Regex> = OnceLock::new();
static HBS_REG: OnceLock<Handlebars<'static>> = OnceLock::new();

fn get_hbs() -> &'static Handlebars<'static> {
    HBS_REG.get_or_init(|| {
        let mut reg = Handlebars::new();
        reg.register_escape_fn(handlebars::no_escape);
        reg.register_helper("random", Box::new(random_helper));
        reg.register_helper("roll", Box::new(roll_helper));
        reg.register_helper("eq", Box::new(eq_helper));
        reg
    })
}

fn convert_to_handlebars(text: &str) -> String {
    let mut processed = text.to_string();
    let re_get = RE_GETVAR.get_or_init(|| Regex::new(r"\{\{getvar::(.*?)\}\}").unwrap());
    processed = re_get.replace_all(&processed, "{{$1}}").to_string();
    let re_rand = RE_RANDOM.get_or_init(|| Regex::new(r"\{\{random:\s*(.*?)\}\}").unwrap());
    processed = re_rand.replace_all(&processed, "{{random \"$1\"}}").to_string();
    let re_roll = RE_ROLL.get_or_init(|| Regex::new(r"\{\{roll:\s*(.*?)\}\}").unwrap());
    processed = re_roll.replace_all(&processed, "{{roll \"$1\"}}").to_string();
    processed
}

fn fallback_substitute_vars(text: &str, ctx: &HashMap<String, String>) -> String {
    let re = RE_SIMPLE_MACRO.get_or_init(|| Regex::new(r"\{\{\s*([a-zA-Z0-9_]+)\s*\}\}").unwrap());
    re.replace_all(text, |caps: &regex::Captures| {
        let key = &caps[1];
        if let Some(val) = ctx.get(key) {
            val.clone()
        } else {
            caps[0].to_string()
        }
    }).to_string()
}

/// Strips SillyTavern comment macros:
/// - `{{// ...}}` (supports nested `{{...}}` inside the comment)
/// - `{{//}}...{{///}}` (scoped multiline comment)
fn strip_st_comments(text: &str) -> String {
    if !text.contains("{{//") {
        return text.to_string();
    }
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        if i + 4 <= len && &bytes[i..i + 4] == b"{{//" {
            // Check scoped multiline form: {{//}}...{{///}}
            if i + 6 <= len && &bytes[i..i + 6] == b"{{//}}" {
                if let Some(rel_end) = text[i + 6..].find("{{///}}") {
                    i = i + 6 + rel_end + 7;
                    continue;
                }
            }
            // Inline comment form: {{// ...}} with brace depth tracking
            let mut j = i + 4;
            let mut depth: usize = 1;
            let mut closed = false;
            while j + 1 < len {
                if bytes[j] == b'{' && bytes[j + 1] == b'{' {
                    depth += 1;
                    j += 2;
                } else if bytes[j] == b'}' && bytes[j + 1] == b'}' {
                    depth -= 1;
                    j += 2;
                    if depth == 0 {
                        closed = true;
                        break;
                    }
                } else {
                    j += 1;
                }
            }
            if closed {
                i = j;
                continue;
            }
        }
        let ch = text[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn moment_to_chrono_format(fmt: &str) -> String {
    let re = RE_MOMENT_TOKENS.get_or_init(|| {
        Regex::new(r"YYYY|YY|MMMM|MMM|MM|M|DD|D|dddd|ddd|HH|H|hh|h|mm|ss|A|a").unwrap()
    });
    re.replace_all(fmt, |caps: &regex::Captures| match &caps[0] {
        "YYYY" => "%Y".to_string(),
        "YY" => "%y".to_string(),
        "MMMM" => "%B".to_string(),
        "MMM" => "%b".to_string(),
        "MM" => "%m".to_string(),
        "M" => "%-m".to_string(),
        "DD" => "%d".to_string(),
        "D" => "%-d".to_string(),
        "dddd" => "%A".to_string(),
        "ddd" => "%a".to_string(),
        "HH" => "%H".to_string(),
        "H" => "%-H".to_string(),
        "hh" => "%I".to_string(),
        "h" => "%-I".to_string(),
        "mm" => "%M".to_string(),
        "ss" => "%S".to_string(),
        "A" => "%p".to_string(),
        "a" => "%P".to_string(),
        other => other.to_string(),
    })
    .to_string()
}

fn replace_datetimeformat(text: &str) -> String {
    if !text.to_ascii_lowercase().contains("{{datetimeformat") {
        return text.to_string();
    }
    let re = RE_DATETIMEFORMAT.get_or_init(|| {
        Regex::new(r"(?i)\{\{datetimeformat(?:::\s*([^}]*)|\s+([^}]*))?\}\}").unwrap()
    });
    let now = Local::now();
    re.replace_all(text, |caps: &regex::Captures| {
        let raw_fmt = caps
            .get(1)
            .or_else(|| caps.get(2))
            .map(|m| m.as_str().trim())
            .unwrap_or("");
        if raw_fmt.is_empty() {
            now.format("%Y-%m-%dT%H:%M:%S%z").to_string()
        } else {
            let chrono_fmt = moment_to_chrono_format(raw_fmt);
            now.format(&chrono_fmt).to_string()
        }
    })
    .to_string()
}

fn apply_st_trim(text: &str) -> String {
    if !text.to_ascii_lowercase().contains("{{trim}}") {
        return text.to_string();
    }
    let re = RE_TRIM.get_or_init(|| Regex::new(r"(?i)(?:\r?\n)*\{\{trim\}\}(?:\r?\n)*").unwrap());
    re.replace_all(text, "").to_string()
}

async fn process_text(
    evaluator: &mut Evaluator, 
    content: &str, 
    ctx_map: &HashMap<String, String>
) -> String {
    let comment_free = strip_st_comments(content);
    let st_processed = evaluator.evaluate(&comment_free).await;
    let st_processed = replace_datetimeformat(&st_processed);
    let st_processed = apply_st_trim(&st_processed);
    let hbs_input = convert_to_handlebars(&st_processed);
    
    let reg = get_hbs();
    
    let current_vars = evaluator.get_vars();
    let mut local_ctx = ctx_map.clone();
    for (k, v) in current_vars {
        local_ctx.insert(k, v);
    }

    match reg.render_template(&hbs_input, &local_ctx) {
        Ok(t) => t,
        Err(e) => {
            eprintln!("[PromptEngine] Handlebars render error (falling back to direct macro substitution): {}", e);
            fallback_substitute_vars(&hbs_input, &local_ctx)
        }
    }
}

// --- PROMPT ASSEMBLY ---

pub async fn assemble_prompt(
    modules: Vec<PromptModule>,
    history: Vec<Message>,
    char_data: CharacterData,
    user_name: &str,
    user_description: &str,
    lore_entries: Vec<ScanEntry>,
    wi_settings: WISettings,
    evaluator: &mut Evaluator,
    token_budget: usize,
    new_example_chat_prompt: String
) -> (Vec<Message>, HashMap<String, String>, Vec<i64>) {
    let (final_prompt, vars, trimmed, _) = assemble_prompt_with_traces(
        modules, history, char_data, user_name, user_description, lore_entries, wi_settings, evaluator, token_budget, new_example_chat_prompt
    ).await;
    (final_prompt, vars, trimmed)
}

pub async fn assemble_prompt_with_traces(
    modules: Vec<PromptModule>, 
    history: Vec<Message>,
    char_data: CharacterData,
    user_name: &str,
    user_description: &str,
    lore_entries: Vec<ScanEntry>,
    wi_settings: WISettings,
    evaluator: &mut Evaluator,
    token_budget: usize,
    new_example_chat_prompt: String
) -> (Vec<Message>, HashMap<String, String>, Vec<i64>, Vec<PromptModuleTrace>) {
    let bpe = cl100k_base().unwrap();
    let count_tokens = |text: &str| bpe.encode_with_special_tokens(text).len();
    let mut module_traces: Vec<PromptModuleTrace> = Vec::new();

    // 0. Clean history of thinking tags
    let history: Vec<Message> = history.into_iter().map(|mut m| {
        if m.role == "assistant" || m.role == "char" {
            m.content = clean_thinking(&m.content);
        }
        m
    }).collect();
    
    // --- 1. INITIALIZATION & VAR CAPTURE ---
    if let Ok(xml_re) = Regex::new(r"(?s)<([a-zA-Z0-9_\-]+)>([^<]*?)</([a-zA-Z0-9_\-]+)>") {
        let mut capture_vars = |text: &str| {
            for cap in xml_re.captures_iter(text) {
                let open_tag = cap[1].to_string();
                let content = cap[2].trim().to_string();
                let close_tag = cap[3].to_string();
                if open_tag == close_tag && !evaluator.get_vars().contains_key(&open_tag) {
                    evaluator.set_var(&open_tag, &content); 
                }
            }
        };
        capture_vars(&char_data.description);
        capture_vars(&char_data.scenario);
        for module in &modules { if module.enabled { capture_vars(&module.content); } }
    }

    let mut ctx_map = HashMap::new();
    ctx_map.insert("char".to_string(), char_data.name.clone());
    ctx_map.insert("user".to_string(), user_name.to_string());
    ctx_map.insert("group".to_string(), String::new());
    ctx_map.insert("persona".to_string(), user_description.to_string());
    ctx_map.insert("description".to_string(), char_data.description.clone());
    ctx_map.insert("personality".to_string(), char_data.personality.clone());
    ctx_map.insert("scenario".to_string(), char_data.scenario.clone());
    ctx_map.insert("first_mes".to_string(), char_data.first_mes.clone());
    ctx_map.insert("mes_example".to_string(), char_data.mes_example.clone());
    ctx_map.insert("creator_notes".to_string(), char_data.creator_notes.clone());
    ctx_map.insert("char_personality".to_string(), char_data.personality.clone());
    ctx_map.insert("original_message".to_string(), char_data.first_mes.clone());
    ctx_map.insert("time".to_string(), Local::now().format("%H:%M").to_string());
    ctx_map.insert("date".to_string(), Local::now().format("%Y-%m-%d").to_string());

    if let Some(last) = history.last() { 
        ctx_map.insert("lastMessage".to_string(), last.content.clone()); 
        ctx_map.insert("lastChatMessage".to_string(), last.content.clone()); 
    }
    if let Some(last_user) = history.iter().rfind(|m| m.role == "user") { ctx_map.insert("lastUserMessage".to_string(), last_user.content.clone()); }
    if let Some(last_char) = history.iter().rfind(|m| m.role != "user" && m.role != "system") { ctx_map.insert("lastCharMessage".to_string(), last_char.content.clone()); }

    let char_desc_disabled = modules.iter().any(|m| m.identifier == "charDescription" && !m.enabled);
    let persona_disabled = modules.iter().any(|m| m.identifier == "personaDescription" && !m.enabled);

    let (mut in_chat_modules, mut relative_modules): (Vec<_>, Vec<_>) = modules.into_iter().filter(|m| m.enabled).partition(|m| m.injection_position == 1);
    relative_modules.sort_by_key(|a| a.injection_order);

    let has_anchor_before = relative_modules.iter().any(|m| m.identifier == "main" && m.content.contains("{{anchorBefore}}"));
    let has_anchor_after = relative_modules.iter().any(|m| m.identifier == "main" && m.content.contains("{{anchorAfter}}"));
    let main_order = relative_modules.iter().find(|m| m.identifier == "main").map(|m| m.injection_order).unwrap_or(0);

    let mut anchor_before_text = String::new();
    let mut anchor_after_text = String::new();

    let mut final_relative_modules = Vec::new();
    for module in relative_modules {
        let is_extension = !["main", "charDescription", "charPersonality", "scenario", "mesExamples", "dialogueExamples", "chatHistory", "personaDescription", "worldInfo", "worldInfoBefore", "worldInfoAfter"].contains(&module.identifier.as_str());

        if is_extension && has_anchor_before && module.injection_order <= main_order {
            let processed = process_text(evaluator, &module.content, &ctx_map).await;
            if !processed.is_empty() {
                if !processed.trim().is_empty() {
                    module_traces.push(PromptModuleTrace {
                        identifier: module.identifier.clone(),
                        name: module.name.clone(),
                        role: module.role.clone(),
                        injection_order: module.injection_order,
                        injection_depth: module.injection_depth,
                        injection_position: module.injection_position,
                        token_count: count_tokens(&processed),
                        rendered_content: processed.trim().to_string(),
                        via_anchor: Some("anchorBefore".to_string()),
                        exclude_from_visual_compression: module.exclude_from_visual_compression,
                    });
                }
                anchor_before_text.push_str(&processed);
                anchor_before_text.push('\n');
            }
        } else if is_extension && has_anchor_after && module.injection_order > main_order {
            let processed = process_text(evaluator, &module.content, &ctx_map).await;
            if !processed.is_empty() {
                if !processed.trim().is_empty() {
                    module_traces.push(PromptModuleTrace {
                        identifier: module.identifier.clone(),
                        name: module.name.clone(),
                        role: module.role.clone(),
                        injection_order: module.injection_order,
                        injection_depth: module.injection_depth,
                        injection_position: module.injection_position,
                        token_count: count_tokens(&processed),
                        rendered_content: processed.trim().to_string(),
                        via_anchor: Some("anchorAfter".to_string()),
                        exclude_from_visual_compression: module.exclude_from_visual_compression,
                    });
                }
                anchor_after_text.push_str(&processed);
                anchor_after_text.push('\n');
            }
        } else {
            final_relative_modules.push(module);
        }
    }

    ctx_map.insert("anchorBefore".to_string(), anchor_before_text.trim_end().to_string());
    ctx_map.insert("anchorAfter".to_string(), anchor_after_text.trim_end().to_string());

    let relative_modules = final_relative_modules;

    // --- 2. LORE SCANNING ---
    let mut scan_text = String::new();
    if wi_settings.include_names { scan_text.push_str(user_name); scan_text.push('\n'); scan_text.push_str(&char_data.name); scan_text.push('\n'); }
    scan_text.push_str(&char_data.description);
    scan_text.push_str(&char_data.scenario);
    for msg in history.iter().rev().take(wi_settings.depth as usize) { scan_text.push_str(&msg.content); scan_text.push('\n'); }
    let active_lore = scan_lore(&scan_text, &lore_entries, &wi_settings, evaluator, &ctx_map).await;
    let active_lore = apply_budget(active_lore, wi_settings.token_budget).await;
    
    let lore_before: Vec<String> = active_lore.iter().filter(|e| e.position == "before_char").map(|e| e.content.clone()).collect();
    let lore_after: Vec<String> = active_lore.iter().filter(|e| e.position == "after_char").map(|e| e.content.clone()).collect();
    let lore_before_em: Vec<String> = active_lore.iter().filter(|e| e.position == "before_em").map(|e| e.content.clone()).collect();
    let lore_after_em: Vec<String> = active_lore.iter().filter(|e| e.position == "after_em").map(|e| e.content.clone()).collect();
    let lore_before_an: Vec<String> = active_lore.iter().filter(|e| e.position == "before_an").map(|e| e.content.clone()).collect();
    let lore_after_an: Vec<String> = active_lore.iter().filter(|e| e.position == "after_an").map(|e| e.content.clone()).collect();
        
    let lore_text_before = lore_before.join("\n");
    let lore_text_after = lore_after.join("\n");
    let lore_text_before_em = lore_before_em.join("\n");
    let lore_text_after_em = lore_after_em.join("\n");
    let lore_text_before_an = lore_before_an.join("\n");
    let lore_text_after_an = lore_after_an.join("\n");
    let lore_text_generic = active_lore.iter().filter(|e| !e.position.starts_with("at_depth") && e.position != "outlet" && e.position != "before_char" && e.position != "after_char" && e.position != "before_em" && e.position != "after_em" && e.position != "before_an" && e.position != "after_an").map(|e| e.content.clone()).collect::<Vec<_>>().join("\n");

    let outlets: Vec<&ScanEntry> = active_lore.iter().filter(|e| e.position == "outlet").collect();
    for entry in outlets { let _ = process_text(evaluator, &entry.content, &ctx_map).await; }

    // Provide ST macros
    ctx_map.insert("wiBefore".to_string(), lore_text_before.clone());
    ctx_map.insert("loreBefore".to_string(), lore_text_before.clone());
    ctx_map.insert("wiAfter".to_string(), lore_text_after.clone());
    ctx_map.insert("loreAfter".to_string(), lore_text_after.clone());
    
    let example_separator = if new_example_chat_prompt.trim().is_empty() {
        "\n[Start a new Example Chat]\n".to_string()
    } else {
        format!("\n{}\n", new_example_chat_prompt)
    };
    let mes_examples_raw = char_data.mes_example.clone();
    let mut mes_examples_formatted = mes_examples_raw.replace("<START>", &example_separator);
    if !lore_text_before_em.is_empty() { mes_examples_formatted = format!("{}\n{}", lore_text_before_em, mes_examples_formatted); }
    if !lore_text_after_em.is_empty() { mes_examples_formatted = format!("{}\n{}", mes_examples_formatted, lore_text_after_em); }
    
    ctx_map.insert("mesExamplesRaw".to_string(), mes_examples_raw);
    ctx_map.insert("mesExamples".to_string(), mes_examples_formatted);

    // --- 4. PREPARE HISTORY ---
    let mut history_with_injections: Vec<Message> = Vec::new();
    for m in history {
        history_with_injections.push(Message {
            role: m.role.clone(),
            content: process_text(evaluator, &m.content, &ctx_map).await,
            name: m.name.clone(),
            images: m.images.clone(),
            db_id: m.db_id,
            exclude_from_visual_compression: m.exclude_from_visual_compression,
        });
    }

    in_chat_modules.sort_by(|a, b| {
        let depth_cmp = b.injection_depth.cmp(&a.injection_depth);
        if depth_cmp == std::cmp::Ordering::Equal {
            a.injection_order.cmp(&b.injection_order)
        } else {
            depth_cmp
        }
    });
    for module in in_chat_modules {
        let depth = module.injection_depth as usize;
        let processed = process_text(evaluator, &module.content, &ctx_map).await;
        if processed.trim().is_empty() { continue; }
        module_traces.push(PromptModuleTrace {
            identifier: module.identifier.clone(),
            name: module.name.clone(),
            role: module.role.clone(),
            injection_order: module.injection_order,
            injection_depth: module.injection_depth,
            injection_position: module.injection_position,
            token_count: count_tokens(&processed),
            rendered_content: processed.trim().to_string(),
            via_anchor: None,
            exclude_from_visual_compression: module.exclude_from_visual_compression,
        });
        let msg = Message {
            role: module.role.clone(),
            content: processed,
            name: None,
            images: None,
            db_id: None,
            exclude_from_visual_compression: module.exclude_from_visual_compression,
        };
        if depth <= history_with_injections.len() { 
            history_with_injections.insert(history_with_injections.len() - depth, msg); 
        } else { 
            history_with_injections.insert(0, msg); 
        }
    }

    let mut depth_entries: Vec<&ScanEntry> = active_lore.iter().filter(|e| e.position.starts_with("at_depth")).collect();
    depth_entries.sort_by(|a, b| {
        let depth_cmp = b.depth.cmp(&a.depth);
        if depth_cmp == std::cmp::Ordering::Equal {
            a.priority.cmp(&b.priority)
        } else {
            depth_cmp
        }
    });
    for entry in depth_entries {
        let depth = entry.depth as usize;
        let processed = process_text(evaluator, &entry.content, &ctx_map).await;
        if processed.trim().is_empty() { continue; }
        let role = match entry.position.as_str() { 
            "at_depth_user" => "user", 
            "at_depth_assistant" => "assistant", 
            _ => "system" 
        };
        let msg = Message {
            role: role.to_string(),
            content: processed,
            name: None,
            images: None,
            db_id: None,
            exclude_from_visual_compression: false,
        };
        if depth <= history_with_injections.len() { 
            history_with_injections.insert(history_with_injections.len() - depth, msg); 
        } else { 
            history_with_injections.insert(0, msg); 
        }
    }

    // --- 5. ASSEMBLE PARTS ---
    let mut parts: Vec<(i64, Vec<Message>)> = Vec::new();
    let mut history_order = None;
    let mut char_inserted = false;
    let mut persona_inserted = false;
    let mut lore_inserted = false;

    for module in relative_modules.iter() {
        if module.identifier == "chatHistory" {
            history_order = Some(module.injection_order);
            continue;
        }
        
        let mut msgs = Vec::new();
        let excl = module.exclude_from_visual_compression;
        match module.identifier.as_str() {
            "personaDescription" => {
                persona_inserted = true;
                let content = if module.content.trim().is_empty() { user_description } else { &module.content };
                let processed = process_text(evaluator, content, &ctx_map).await;
                if !processed.trim().is_empty() { msgs.push(Message { role: module.role.clone(), content: processed, name: None, images: None, db_id: None, exclude_from_visual_compression: excl }); }
            },
            "worldInfo" | "worldInfoBefore" | "worldInfoAfter" => {
                lore_inserted = true;
                let content = match module.identifier.as_str() {
                    "worldInfoBefore" => if !lore_text_before.is_empty() { &lore_text_before } else { &module.content },
                    "worldInfoAfter" => if !lore_text_after.is_empty() { &lore_text_after } else { &module.content },
                    _ => if !lore_text_generic.is_empty() { &lore_text_generic } else { &module.content }
                };
                let processed = process_text(evaluator, content, &ctx_map).await;
                if !processed.trim().is_empty() { msgs.push(Message { role: module.role.clone(), content: processed, name: None, images: None, db_id: None, exclude_from_visual_compression: excl }); }
            },
            "charDescription" | "charPersonality" | "scenario" | "firstMessage" => {
                char_inserted = true;
                let content_src = if module.content.trim().is_empty() {
                    match module.identifier.as_str() {
                        "charDescription" => &char_data.description,
                        "charPersonality" => &char_data.personality,
                        "scenario" => &char_data.scenario,
                        "firstMessage" => &char_data.first_mes,
                        _ => &module.content
                    }
                } else { &module.content };
                let processed = process_text(evaluator, content_src, &ctx_map).await;
                if !processed.trim().is_empty() { msgs.push(Message { role: module.role.clone(), content: processed, name: None, images: None, db_id: None, exclude_from_visual_compression: excl }); }
            },
            "mesExamples" | "dialogueExamples" => {
                char_inserted = true;
                let mut block = String::new();
                if !lore_text_before_em.is_empty() { block.push_str(&lore_text_before_em); block.push('\n'); }
                let content_src = if module.content.trim().is_empty() { &char_data.mes_example } else { &module.content };
                block.push_str(content_src);
                if !lore_text_after_em.is_empty() { block.push('\n'); block.push_str(&lore_text_after_em); }
                let processed = process_text(evaluator, &block, &ctx_map).await;
                
                if !processed.trim().is_empty() {
                    let example_separator = if new_example_chat_prompt.trim().is_empty() {
                        "\n[Start a new Example Chat]\n".to_string()
                    } else {
                        format!("\n{}\n", new_example_chat_prompt)
                    };
                    let formatted = processed.replace("<START>", &example_separator);
                    msgs.push(Message { role: module.role.clone(), content: formatted.trim().to_string(), name: None, images: None, db_id: None, exclude_from_visual_compression: excl });
                }
            },
            "authorNote" | "authorsNote" => {
                let mut block = String::new();
                if !lore_text_before_an.is_empty() { block.push_str(&lore_text_before_an); block.push('\n'); }
                block.push_str(&module.content);
                if !lore_text_after_an.is_empty() { block.push('\n'); block.push_str(&lore_text_after_an); }
                let processed = process_text(evaluator, &block, &ctx_map).await;
                if !processed.trim().is_empty() { msgs.push(Message { role: module.role.clone(), content: processed, name: None, images: None, db_id: None, exclude_from_visual_compression: excl }); }
            },
            _ => {
                let processed = process_text(evaluator, &module.content, &ctx_map).await;
                if !processed.trim().is_empty() { msgs.push(Message { role: module.role.clone(), content: processed, name: None, images: None, db_id: None, exclude_from_visual_compression: excl }); }
            }
        }
        if !msgs.is_empty() {
            for emitted in &msgs {
                module_traces.push(PromptModuleTrace {
                    identifier: module.identifier.clone(),
                    name: module.name.clone(),
                    role: module.role.clone(),
                    injection_order: module.injection_order,
                    injection_depth: module.injection_depth,
                    injection_position: module.injection_position,
                    token_count: count_tokens(&emitted.content),
                    rendered_content: emitted.content.trim().to_string(),
                    via_anchor: None,
                    exclude_from_visual_compression: module.exclude_from_visual_compression,
                });
            }
            parts.push((module.injection_order, msgs));
        }
    }

    // Fallbacks
    println!("DEBUG: Fallback Check - char_inserted={}, char_desc_disabled={}, persona_inserted={}, persona_disabled={}", 
             char_inserted, char_desc_disabled, persona_inserted, persona_disabled);

    if !char_inserted && !char_desc_disabled {
        let mut fallback = String::new();
        if !char_data.description.is_empty() { fallback.push_str(&char_data.description); fallback.push('\n'); }
        if !char_data.personality.is_empty() { fallback.push_str(&char_data.personality); fallback.push('\n'); }
        if !char_data.scenario.is_empty() { fallback.push_str(&char_data.scenario); }
        if !fallback.is_empty() {
            parts.push((0, vec![Message { role: "system".to_string(), content: fallback, name: None, images: None, db_id: None, exclude_from_visual_compression: false }]));
        }
    }
    
    if !persona_inserted && !persona_disabled && !user_description.is_empty() {
        let idx = if !char_inserted && !char_desc_disabled { 1 } else { 0 };
        parts.push((idx, vec![Message { role: "system".to_string(), content: user_description.to_string(), name: None, images: None, db_id: None, exclude_from_visual_compression: false }]));
    }

    if !lore_inserted && !lore_text_generic.is_empty() {
        parts.push((0, vec![Message { role: "system".to_string(), content: lore_text_generic, name: None, images: None, db_id: None, exclude_from_visual_compression: false }]));
    }

    // --- 6. TOKEN BUDGETING ---
    let static_tokens: usize = parts.iter().flat_map(|(_, msgs)| msgs).map(|m| count_tokens(&m.content)).sum();
    let budget_limit = if token_budget > 0 { token_budget } else { usize::MAX };
    let history_budget = if budget_limit > static_tokens { budget_limit - static_tokens } else if budget_limit > 0 { 0 } else { usize::MAX };
    
    let mut trimmed_history = Vec::new();
    let mut trimmed_db_ids = Vec::new();
    
    if budget_limit == usize::MAX {
        trimmed_history = history_with_injections;
    } else {
        let mut used = 0;
        for mut msg in history_with_injections.into_iter().rev() {
            let c = count_tokens(&msg.content);
            if used + c > history_budget { 
                if let Some(id) = msg.db_id {
                    trimmed_db_ids.push(id);
                }
                let remaining = history_budget.saturating_sub(used);
                if remaining > 20 {
                    let chars: Vec<char> = msg.content.chars().collect();
                    let keep_chars = remaining * 3;
                    if chars.len() > keep_chars {
                        msg.content = chars[chars.len() - keep_chars..].iter().collect();
                        trimmed_history.insert(0, msg);
                    } else if let Some(id) = msg.db_id {
                        trimmed_db_ids.push(id);
                    }
                }
                break;
            }
            used += c;
            trimmed_history.insert(0, msg);
        }
    }

    if let Some(order) = history_order {
        parts.push((order, trimmed_history));
    } else {
        parts.push((i64::MAX, trimmed_history));
    }
    
    parts.sort_by_key(|k| k.0);
    let final_prompt: Vec<Message> = parts.into_iter().flat_map(|(_, msgs)| msgs).collect();
    
    (final_prompt, evaluator.get_vars(), trimmed_db_ids, module_traces)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::script_engine::{Evaluator, ScriptContext};

    async fn setup_eval() -> Evaluator {
        Evaluator::new(ScriptContext {
            vars: HashMap::new(),
            globals: HashMap::new(),
            char_name: "Char".to_string(),
            user_name: "User".to_string(),
        })
    }

    #[tokio::test]
    async fn test_history_trimming() {
        let history = vec![
            Message { role: "user".to_string(), content: "Msg 1".to_string(), name: None, images: None, db_id: None, exclude_from_visual_compression: false },
            Message { role: "char".to_string(), content: "Msg 2".to_string(), name: None, images: None, db_id: None, exclude_from_visual_compression: false },
            Message { role: "user".to_string(), content: "Msg 3".to_string(), name: None, images: None, db_id: None, exclude_from_visual_compression: false },
        ];
        
        let modules = vec![
            PromptModule { identifier: "chatHistory".to_string(), name: "h".to_string(), content: "".to_string(), role: "system".to_string(), enabled: true, injection_order: 0, injection_depth: 0, injection_position: 0, system_prompt: false, marker: None, forbid_overrides: false, injection_trigger: vec![], exclude_from_visual_compression: false }
        ];
        
        let char_data = CharacterData::default();
        let mut eval = setup_eval().await;
        let wi = WISettings { depth: 0, recursive: false, case_sensitive: false, match_whole_words: false, max_recursion: 0, token_budget: 0, include_names: false, insertion_strategy: "".to_string() };

        // Budget for approx 1.5 messages (each msg is ~2 tokens + overhead)
        let (msgs, _, _) = assemble_prompt(modules, history, char_data, "User", "", vec![], wi, &mut eval, 5, String::new()).await;
        
        // Should only have 1 message (the last one)
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].content, "Msg 3");
    }

    #[tokio::test]
    async fn test_async_lore_chain() {
        let mut eval = setup_eval().await;
        eval.set_var("loc", "forest");
        
        let lore = vec![
            ScanEntry { id: Some(1), keys: vec!["Trigger".to_string()], content: "I am in {{getvar:loc}}".to_string(), enabled: true, constant: false, priority: 1, probability: 100, position: "before_char".to_string(), depth: 0, source: "test".to_string() },
            ScanEntry { id: Some(2), keys: vec!["forest".to_string()], content: "The trees are green.".to_string(), enabled: true, constant: false, priority: 1, probability: 100, position: "after_char".to_string(), depth: 0, source: "test".to_string() },
        ];
        
        let settings = WISettings { depth: 0, recursive: true, case_sensitive: false, match_whole_words: false, max_recursion: 5, token_budget: 0, include_names: false, insertion_strategy: "priority".to_string() };
        
        let ctx_map = HashMap::new();
        let triggered = scan_lore("Trigger", &lore, &settings, &mut eval, &ctx_map).await;
        
        // Should trigger BOTH because forest was revealed by macro in Entry 1
        assert_eq!(triggered.len(), 2);
    }

    #[tokio::test]
    async fn test_continue_nudge_injection() {
        let modules = vec![
            PromptModule {
                identifier: "chatHistory".to_string(),
                name: "History".to_string(),
                content: String::new(),
                role: "system".to_string(),
                enabled: true,
                injection_order: 10,
                injection_depth: 0,
                injection_position: 0,
                system_prompt: true,
                marker: None,
                forbid_overrides: false,
                injection_trigger: vec![],
                exclude_from_visual_compression: false,
            },
            PromptModule {
                identifier: "continue_nudge".to_string(),
                name: "Nudge".to_string(),
                content: "Please continue.".to_string(),
                role: "user".to_string(),
                enabled: true,
                injection_order: 999,
                injection_depth: 0,
                injection_position: 1, // In-chat
                system_prompt: false,
                marker: None,
                forbid_overrides: false,
                injection_trigger: vec![],
                exclude_from_visual_compression: false,
            }
        ];
        
        let history = vec![
            Message { role: "user".to_string(), content: "Hello".to_string(), name: None, images: None, db_id: None, exclude_from_visual_compression: false },
            Message { role: "assistant".to_string(), content: "I am half-finished".to_string(), name: None, images: None, db_id: None, exclude_from_visual_compression: false },
        ];
        
        let char_data = CharacterData::default();
        let mut eval = setup_eval().await;
        let wi = WISettings {
            depth: 0, recursive: false, case_sensitive: false, match_whole_words: false,
            max_recursion: 0, token_budget: 1000, include_names: false, insertion_strategy: "char_first".to_string(),
        };

        let (msgs, _, _) = assemble_prompt(modules, history, char_data, "User", "", vec![], wi, &mut eval, 1000, String::new()).await;
        
        for (i, m) in msgs.iter().enumerate() {
            println!("[{}] {}: {}", i, m.role, m.content);
        }
        
        // Output format:
        // [0] user: Hello
        // [1] assistant: I am half-finished
        // [2] user: Please continue.
        
        assert_eq!(msgs.len(), 3, "Should have 3 chat messages (no system fallback since empty)");
        assert_eq!(msgs[2].role, "user");
        assert_eq!(msgs[2].content, "Please continue.");
        assert_eq!(msgs[1].role, "assistant");
        assert_eq!(msgs[1].content, "I am half-finished");
    }

    #[tokio::test]
    async fn test_st_if_in_prompt_assembly() {
        let modules = vec![
            PromptModule {
                identifier: "conditional_module".to_string(),
                name: "Conditional".to_string(),
                content: "{{setvar::quest::done}}{{if {{getvar::quest}} === done}}Quest Complete!{{else}}Quest Incomplete{{/if}}".to_string(),
                role: "system".to_string(),
                enabled: true,
                injection_order: 10,
                injection_depth: 0,
                injection_position: 0,
                system_prompt: true,
                marker: None,
                forbid_overrides: false,
                injection_trigger: vec![],
                exclude_from_visual_compression: false,
            }
        ];
        let char_data = CharacterData::default();
        let mut eval = setup_eval().await;
        let wi = WISettings {
            depth: 0, recursive: false, case_sensitive: false, match_whole_words: false,
            max_recursion: 0, token_budget: 1000, include_names: false, insertion_strategy: "char_first".to_string(),
        };

        let (msgs, _, _) = assemble_prompt(modules, vec![], char_data, "User", "", vec![], wi, &mut eval, 1000, String::new()).await;
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].content, "Quest Complete!");
    }

    #[tokio::test]
    async fn test_assemble_prompt_module_traces() {
        let modules = vec![
            PromptModule {
                identifier: "main".to_string(),
                name: "Main System".to_string(),
                content: "Header\n{{anchorBefore}}\nFooter".to_string(),
                role: "system".to_string(),
                enabled: true,
                injection_order: 10,
                injection_depth: 0,
                injection_position: 0,
                system_prompt: true,
                marker: None,
                forbid_overrides: false,
                injection_trigger: vec![],
                exclude_from_visual_compression: false,
            },
            PromptModule {
                identifier: "ext_anchor".to_string(),
                name: "Anchored Helper".to_string(),
                content: "Anchored instruction for {{char}}".to_string(),
                role: "system".to_string(),
                enabled: true,
                injection_order: 5,
                injection_depth: 0,
                injection_position: 0,
                system_prompt: false,
                marker: None,
                forbid_overrides: false,
                injection_trigger: vec![],
                exclude_from_visual_compression: true,
            },
            PromptModule {
                identifier: "in_chat_nudge".to_string(),
                name: "In-Chat Reminder".to_string(),
                content: "Stay in character.".to_string(),
                role: "system".to_string(),
                enabled: true,
                injection_order: 1,
                injection_depth: 0,
                injection_position: 1,
                system_prompt: false,
                marker: None,
                forbid_overrides: false,
                injection_trigger: vec![],
                exclude_from_visual_compression: false,
            },
        ];

        let mut char_data = CharacterData::default();
        char_data.name = "Char".to_string();
        let mut eval = setup_eval().await;
        let wi = WISettings {
            depth: 0, recursive: false, case_sensitive: false, match_whole_words: false,
            max_recursion: 0, token_budget: 1000, include_names: false, insertion_strategy: "char_first".to_string(),
        };

        let (_msgs, _, _, traces) = assemble_prompt_with_traces(
            modules, vec![], char_data, "User", "", vec![], wi, &mut eval, 1000, String::new()
        ).await;

        assert_eq!(traces.len(), 3);
        let anchor_trace = traces.iter().find(|t| t.identifier == "ext_anchor").expect("ext_anchor trace");
        assert_eq!(anchor_trace.rendered_content, "Anchored instruction for Char");
        assert_eq!(anchor_trace.via_anchor.as_deref(), Some("anchorBefore"));
        assert!(anchor_trace.exclude_from_visual_compression);

        let in_chat_trace = traces.iter().find(|t| t.identifier == "in_chat_nudge").expect("in_chat trace");
        assert_eq!(in_chat_trace.injection_position, 1);
        assert_eq!(in_chat_trace.rendered_content, "Stay in character.");

        let main_trace = traces.iter().find(|t| t.identifier == "main").expect("main trace");
        assert!(main_trace.rendered_content.contains("Anchored instruction for Char"));
        assert!(main_trace.via_anchor.is_none());
    }

    #[tokio::test]
    async fn test_handlebars_error_falls_back_to_var_substitution() {
        let mut char_data = CharacterData::default();
        char_data.name = "Hildegard".to_string();
        char_data.description = "A stern paladin.".to_string();
        char_data.personality = "Stoic and dutiful.".to_string();
        char_data.scenario = "Guarding the citadel.".to_string();

        let modules = vec![PromptModule {
            identifier: "main".to_string(),
            name: "Card Block".to_string(),
            content: "<main_character_card>\n{{#unclosed_block}}\nName: {{char}}\nUser: {{user}}\nGroup: {{group}}\nDesc: {{description}}\nPers: {{personality}}\nScen: {{scenario}}\n</main_character_card>".to_string(),
            role: "system".to_string(),
            enabled: true,
            injection_order: 10,
            injection_depth: 0,
            injection_position: 0,
            system_prompt: true,
            marker: None,
            forbid_overrides: false,
            injection_trigger: vec![],
            exclude_from_visual_compression: false,
        }];

        let mut eval = setup_eval().await;
        let wi = WISettings {
            depth: 0, recursive: false, case_sensitive: false, match_whole_words: false,
            max_recursion: 0, token_budget: 1000, include_names: false, insertion_strategy: "char_first".to_string(),
        };

        let (msgs, _, _) = assemble_prompt(
            modules, vec![], char_data, "Traveler", "", vec![], wi, &mut eval, 1000, String::new()
        ).await;

        let out = &msgs
            .iter()
            .find(|m| m.content.contains("<main_character_card>"))
            .expect("Expected main_character_card message")
            .content;
        assert!(out.contains("Name: Char"), "Expected char name, got: {}", out);
        assert!(out.contains("User: User"), "Expected user name, got: {}", out);
        assert!(out.contains("Group: \n"), "Expected empty group, got: {}", out);
        assert!(out.contains("Desc: A stern paladin."), "Expected description, got: {}", out);
        assert!(out.contains("Pers: Stoic and dutiful."), "Expected personality, got: {}", out);
        assert!(out.contains("Scen: Guarding the citadel."), "Expected scenario, got: {}", out);
    }

    #[tokio::test]
    async fn test_st_comments_trim_datetime_and_dialogue_examples() {
        let mut char_data = CharacterData::default();
        char_data.name = "Hildegard".to_string();
        char_data.description = "A stern paladin.".to_string();
        char_data.mes_example = "<START>\n{{user}}: Hi\n{{char}}: Halt.".to_string();

        let modules = vec![
            PromptModule {
                identifier: "main".to_string(),
                name: "Main".to_string(),
                content: "{{// @category Databank }}\n{{// @tooltip info for {{char}} and {{user}} }}\n{{//}}multiline\ncomment{{///}}\nLineA\n{{trim}}\nLineB\nDesc: {{description}}\nNow: {{datetimeformat DD.MM.YYYY HH:mm}}\nFmt2: {{datetimeformat::YYYY-MM-DD}}".to_string(),
                role: "system".to_string(),
                enabled: true,
                injection_order: 10,
                injection_depth: 0,
                injection_position: 0,
                system_prompt: true,
                marker: None,
                forbid_overrides: false,
                injection_trigger: vec![],
                exclude_from_visual_compression: false,
            },
            PromptModule {
                identifier: "dialogueExamples".to_string(),
                name: "Chat Examples".to_string(),
                content: String::new(),
                role: "system".to_string(),
                enabled: true,
                injection_order: 20,
                injection_depth: 0,
                injection_position: 0,
                system_prompt: true,
                marker: Some(true),
                forbid_overrides: false,
                injection_trigger: vec![],
                exclude_from_visual_compression: false,
            },
        ];

        let mut eval = setup_eval().await;
        let wi = WISettings {
            depth: 0, recursive: false, case_sensitive: false, match_whole_words: false,
            max_recursion: 0, token_budget: 1000, include_names: false, insertion_strategy: "char_first".to_string(),
        };

        let (msgs, _, _) = assemble_prompt(
            modules, vec![], char_data, "User", "", vec![], wi, &mut eval, 1000, String::new()
        ).await;

        let main_out = &msgs[0].content;
        assert!(!main_out.contains("{{//"), "Comment leaked: {}", main_out);
        assert!(!main_out.contains("multiline"), "Multiline comment leaked: {}", main_out);
        assert!(!main_out.contains("{{trim}}"), "Trim tag leaked: {}", main_out);
        assert!(main_out.contains("LineALineB"), "Trim should strip adjacent newlines, got: {}", main_out);
        assert!(main_out.contains("Desc: A stern paladin."), "Expected description, got: {}", main_out);
        assert!(!main_out.contains("{{datetimeformat"), "datetimeformat leaked: {}", main_out);

        let ex_out = &msgs[1].content;
        assert!(ex_out.contains("Halt."), "Expected dialogueExamples marker to inject mes_example, got: {}", ex_out);
    }
}
