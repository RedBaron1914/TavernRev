use tauri::{AppHandle, Emitter};
use std::sync::{Arc, atomic::{AtomicBool, Ordering}};
use tauri::Manager;
use std::fs;
use crate::database::{self, DbState};
use crate::api_client;
use crate::vector_memory;
use crate::{GenerationState, commands::get_connections_dir, commands::get_presets_dir};

pub mod pipeline;



async fn perform_generation(
    app_handle: AppHandle,
    chat_id: i64,
    character_id: i64,
    profile_name: String,
    preset_name: String,
    user_name: String,
    history_limit_id: Option<i64>,
    include_limit_msg: bool,
    nudge: Option<String>,
    db_state: tauri::State<'_, DbState>,
    abort_token: Arc<AtomicBool>,
    target_msg_id: Option<i64>,
    gen_id: u64,
    forced_speaker_id: Option<i64>,
    rag_config: Option<vector_memory::RagConfig>,
    janitor_session_token: Option<String>,
    janitor_user_id: Option<String>,
) -> Result<(String, Vec<String>, i64, String), String> {
    // 1. Data Collection
    let mut ctx = pipeline::load_context(
        &app_handle, chat_id, character_id, &profile_name, &preset_name, &user_name,
        history_limit_id, include_limit_msg, forced_speaker_id, nudge, rag_config, &db_state
    )?;
    
    // 2. Prompt Assembly
    let (final_messages, evaluator, prepared_prompt, actual_prompt, module_traces) = pipeline::prepare_prompt(
        &mut ctx, &app_handle, &db_state, janitor_session_token, janitor_user_id
    ).await?;
    
    // 3. API Execution Loop
    let (raw_ai_text, generated_images) = pipeline::execute_api_loop(
        final_messages, &ctx, &app_handle, abort_token, gen_id, target_msg_id, prepared_prompt, actual_prompt, module_traces
    ).await?;
    
    // 4. Post Processing
    let final_text = pipeline::finalize_response(raw_ai_text, &ctx, evaluator, &app_handle, &db_state).await?;

    Ok((final_text, generated_images, ctx.real_char_id, ctx.real_char_name))
}

fn register_abort_token(gen_state: &tauri::State<GenerationState>) -> Arc<AtomicBool> {
    let abort_token = Arc::new(AtomicBool::new(false));
    if let Ok(mut state) = gen_state.0.lock() {
        if let Some(old_token) = state.take() {
            old_token.store(true, Ordering::Relaxed);
        }
        *state = Some(abort_token.clone());
    }
    abort_token
}

fn clear_abort_token(gen_state: &tauri::State<GenerationState>, token: &Arc<AtomicBool>) {
    if let Ok(mut state) = gen_state.0.lock() {
        if let Some(current) = &*state {
            if Arc::ptr_eq(current, token) {
                *state = None;
            }
        }
    }
}

#[tauri::command]
pub fn stop_generation(app_handle: tauri::AppHandle, gen_state: tauri::State<GenerationState>) {
    if let Ok(mut state) = gen_state.0.lock() {
        if let Some(token) = state.take() {
            token.store(true, Ordering::Relaxed);
            let _ = app_handle.emit("generation-stopped", ());
        }
    }
}

#[tauri::command]
pub async fn generate_reply(
    app_handle: AppHandle,
    chat_id: i64,
    character_id: i64,
    profile_name: String,
    preset_name: String,
    user_name: String,
    gen_id: u64,
    forced_speaker_id: Option<i64>,
    rag_config: Option<vector_memory::RagConfig>,
    db_state: tauri::State<'_, DbState>,
    gen_state: tauri::State<'_, GenerationState>,
    janitor_session_token: Option<String>,
    janitor_user_id: Option<String>,
) -> Result<(), String> {
    let abort_token = register_abort_token(&gen_state);

    let reply_result = perform_generation(
        app_handle.clone(), chat_id, character_id, profile_name, preset_name, user_name,
        None, false, None, db_state.clone(), abort_token.clone(), None, gen_id, forced_speaker_id,
        rag_config, janitor_session_token, janitor_user_id
    ).await;

    clear_abort_token(&gen_state, &abort_token);

    let (reply, generated_images, sender_id, sender_name) = match reply_result {
        Ok(res) => res,
        Err(e) => {
            let _ = app_handle.emit("image-gen-reset", ());
            let _ = app_handle.emit("generation_finished", ());
            return Err(e);
        }
    };

    {
        let conn = db_state.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let images_opt = if generated_images.is_empty() { None } else { Some(generated_images) };
        database::save_message_ext(&conn, chat_id, "char", &reply, images_opt, Some(sender_id), Some(&sender_name)).map_err(|e| e.to_string())?;
    }

    let _ = app_handle.emit("generation_finished", ());
    Ok(())
}

#[tauri::command]
pub async fn regenerate_reply(
    app_handle: AppHandle,
    chat_id: i64,
    message_id: i64,
    character_id: i64,
    profile_name: String,
    preset_name: String,
    user_name: String,
    gen_id: u64,
    custom_nudge: Option<String>,
    rag_config: Option<vector_memory::RagConfig>,
    db_state: tauri::State<'_, DbState>,
    gen_state: tauri::State<'_, GenerationState>,
    janitor_session_token: Option<String>,
    janitor_user_id: Option<String>,
) -> Result<(), String> {
    let abort_token = register_abort_token(&gen_state);

    let original_sender_id = {
        let conn = db_state.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        conn.query_row("SELECT sender_id FROM messages WHERE id = ?1", rusqlite::params![message_id], |row| row.get::<_, Option<i64>>(0)).unwrap_or(None)
    };

    let reply_result = perform_generation(
        app_handle.clone(), chat_id, character_id, profile_name, preset_name, user_name,
        Some(message_id), false, custom_nudge, db_state.clone(), abort_token.clone(), Some(message_id),
        gen_id, original_sender_id, rag_config, janitor_session_token, janitor_user_id
    ).await;

    clear_abort_token(&gen_state, &abort_token);

    let (reply, generated_images, sender_id, sender_name) = match reply_result {
        Ok(res) => res,
        Err(e) => {
            let _ = app_handle.emit("image-gen-reset", ());
            let _ = app_handle.emit("generation_finished", ());
            return Err(e);
        }
    };

    {
        let conn = db_state.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut stmt = conn.prepare("SELECT swipes, swipe_id, extra, images FROM messages WHERE id = ?1").map_err(|e| e.to_string())?;
        let (swipes_str, current_swipe_id, extra_str, images_str): (String, usize, String, Option<String>) = stmt.query_row(rusqlite::params![message_id], |row| Ok((
            row.get(0)?,
            row.get(1)?,
            row.get(2).unwrap_or_else(|_| "{}".to_string()),
            row.get(3)?
        ))).map_err(|e| e.to_string())?;

        let mut swipes: Vec<String> = serde_json::from_str(&swipes_str).unwrap_or_default();
        let current_images: Vec<String> = images_str.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        let mut swipes_info = database::get_swipes_info_from_extra(&extra_str, swipes.len(), &current_images);

        // Ensure current active swipe has its images preserved
        if current_swipe_id < swipes_info.len() {
            swipes_info[current_swipe_id].images = Some(current_images);
        }

        // Add the new swipe and its own generated images
        swipes.push(reply.clone());
        let new_index = swipes.len() - 1;

        swipes_info.push(database::SwipeInfo {
            images: if generated_images.is_empty() { None } else { Some(generated_images.clone()) },
            send_date: Some(chrono::Utc::now().timestamp_millis()),
            ..Default::default()
        });

        let new_swipes_json = serde_json::to_string(&swipes).map_err(|e| e.to_string())?;
        let new_extra_json = database::put_swipes_info_to_extra(&extra_str, &swipes_info);
        let final_images_json = if !generated_images.is_empty() {
            serde_json::to_string(&generated_images).unwrap_or_else(|_| "[]".to_string())
        } else {
            "[]".to_string()
        };

        conn.execute(
            "UPDATE messages SET content = ?1, swipes = ?2, swipe_id = ?3, sender_id = ?4, sender_name = ?5, images = ?6, extra = ?7 WHERE id = ?8",
            rusqlite::params![reply, new_swipes_json, new_index, sender_id, sender_name, final_images_json, new_extra_json, message_id]
        ).map_err(|e| e.to_string())?;
    }

    let _ = app_handle.emit("generation_finished", ());
    Ok(())
}

#[tauri::command]
pub fn swipe_message(message_id: i64, swipe_index: usize, db_state: tauri::State<DbState>) -> Result<(), String> {
    let conn = db_state.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut stmt = conn.prepare("SELECT swipes, swipe_id, extra, images FROM messages WHERE id = ?1").map_err(|e| e.to_string())?;
    let (swipes_str, current_swipe_id, extra_str, images_str): (String, usize, String, Option<String>) = stmt.query_row(rusqlite::params![message_id], |row| Ok((
        row.get(0)?,
        row.get(1)?,
        row.get(2).unwrap_or_else(|_| "{}".to_string()),
        row.get(3)?
    ))).map_err(|e| e.to_string())?;

    let swipes: Vec<String> = serde_json::from_str(&swipes_str).unwrap_or_default();
    let current_images: Vec<String> = images_str.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();

    if swipe_index < swipes.len() {
        let mut swipes_info = database::get_swipes_info_from_extra(&extra_str, swipes.len(), &current_images);

        // Preserve current images on current swipe
        if current_swipe_id < swipes_info.len() {
            swipes_info[current_swipe_id].images = Some(current_images);
        }

        let new_content = &swipes[swipe_index];
        let new_images = swipes_info.get(swipe_index).and_then(|si| si.images.clone()).unwrap_or_default();
        let new_images_json = serde_json::to_string(&new_images).unwrap_or_else(|_| "[]".to_string());
        let new_extra_json = database::put_swipes_info_to_extra(&extra_str, &swipes_info);

        conn.execute(
            "UPDATE messages SET content = ?1, swipe_id = ?2, images = ?3, extra = ?4 WHERE id = ?5",
            rusqlite::params![new_content, swipe_index, new_images_json, new_extra_json, message_id]
        ).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn sync_message_swipes(id: i64, swipes: Vec<String>, db_state: tauri::State<DbState>) -> Result<(), String> {
    let conn = db_state.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    database::update_message_swipes(&conn, id, &swipes).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn continue_reply(
    app_handle: AppHandle,
    chat_id: i64,
    message_id: i64,
    character_id: i64,
    profile_name: String,
    preset_name: String,
    user_name: String,
    gen_id: u64,
    rag_config: Option<vector_memory::RagConfig>,
    db_state: tauri::State<'_, DbState>,
    gen_state: tauri::State<'_, GenerationState>,
    janitor_session_token: Option<String>,
    janitor_user_id: Option<String>,
) -> Result<String, String> {
    let abort_token = register_abort_token(&gen_state);

    let presets_dir = get_presets_dir(&app_handle);
    let preset_content = fs::read_to_string(presets_dir.join(&preset_name)).map_err(|e| e.to_string())?;
    let preset: api_client::Preset = serde_json::from_str(&preset_content).map_err(|e| e.to_string())?;
    
    let original_sender_id = {
        let conn = db_state.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        conn.query_row(
            "SELECT sender_id FROM messages WHERE id = ?1", 
            rusqlite::params![message_id], 
            |row| Ok(row.get::<_, Option<i64>>(0).unwrap_or(None))
        ).unwrap_or(None)
    };

    let nudge = if preset.continue_nudge_prompt.trim().is_empty() { 
        Some("(continue the roleplay exactly where you left off without any meta-commentary)".to_string())
    } else { 
        Some(preset.continue_nudge_prompt.clone()) 
    };

    let reply_result = perform_generation(
        app_handle.clone(), chat_id, character_id, profile_name, preset_name, user_name,
        Some(message_id), true, nudge, db_state.clone(), abort_token.clone(), Some(message_id),
        gen_id, original_sender_id, rag_config, janitor_session_token, janitor_user_id
    ).await;

    clear_abort_token(&gen_state, &abort_token);

    let (reply, generated_images, sender_id, sender_name) = match reply_result {
        Ok(res) => res,
        Err(e) => {
            let _ = app_handle.emit("image-gen-reset", ());
            let _ = app_handle.emit("generation_finished", ());
            return Err(e);
        }
    };

    {
        let conn = db_state.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut stmt = conn.prepare("SELECT content, swipes, swipe_id, images FROM messages WHERE id = ?1").map_err(|e| e.to_string())?;
        let (mut content, swipes_str, swipe_id, images_str): (String, String, usize, Option<String>) = stmt.query_row(rusqlite::params![message_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))).map_err(|e| e.to_string())?;

        let update_log = format!("[DB] Continuing message: current length = {}, appended reply length = {}, target swipe_id = {}", content.len(), reply.len(), swipe_id);
        println!("{}", update_log);
        let _ = app_handle.emit("backend-log", update_log);

        content.push_str(&reply);

        let mut swipes: Vec<String> = serde_json::from_str(&swipes_str).unwrap_or_default();
        if swipe_id < swipes.len() {
            swipes[swipe_id] = content.clone();
        } else {
            swipes.push(content.clone());
        }
        let new_swipes_json = serde_json::to_string(&swipes).map_err(|e| e.to_string())?;

        let final_images_json = if !generated_images.is_empty() {
            let mut all_images: Vec<String> = images_str.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
            for img in generated_images {
                if !all_images.contains(&img) {
                    all_images.push(img);
                }
            }
            serde_json::to_string(&all_images).unwrap_or_else(|_| "[]".to_string())
        } else {
            images_str.unwrap_or_else(|| "[]".to_string())
        };

        conn.execute(
            "UPDATE messages SET content = ?1, swipes = ?2, sender_id = ?3, sender_name = ?4, images = ?5 WHERE id = ?6",
            rusqlite::params![content, new_swipes_json, sender_id, sender_name, final_images_json, message_id]
        ).map_err(|e| {
            let err_log = format!("[DB Error] Failed to update message: {}", e);
            println!("{}", err_log);
            let _ = app_handle.emit("backend-log", err_log);
            e.to_string()
        })?;
    }

    let _ = app_handle.emit("generation_finished", ());
    Ok(reply)
}

#[tauri::command]
pub fn revert_message_tail(message_id: i64, text_to_strip: String, db_state: tauri::State<DbState>) -> Result<(), String> {
    let conn = db_state.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut stmt = conn.prepare("SELECT content, swipes, swipe_id FROM messages WHERE id = ?1").map_err(|e| e.to_string())?;
    let (mut content, swipes_str, swipe_id): (String, String, usize) = stmt.query_row(rusqlite::params![message_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).map_err(|e| e.to_string())?;

    if content.ends_with(&text_to_strip) {
        content = content.strip_suffix(&text_to_strip).unwrap_or(&content).to_string();

        let mut swipes: Vec<String> = serde_json::from_str(&swipes_str).unwrap_or_default();
        if swipe_id < swipes.len() {
            swipes[swipe_id] = content.clone();
        }
        let new_swipes_json = serde_json::to_string(&swipes).map_err(|e| e.to_string())?;

        conn.execute(
            "UPDATE messages SET content = ?1, swipes = ?2 WHERE id = ?3",
            rusqlite::params![content, new_swipes_json, message_id]
        ).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn impersonate_user(
    app_handle: AppHandle,
    chat_id: i64,
    character_id: i64,
    profile_name: String,
    preset_name: String,
    user_name: String,
    gen_id: u64,
    user_input: Option<String>,
    rag_config: Option<vector_memory::RagConfig>,
    db_state: tauri::State<'_, DbState>,
    gen_state: tauri::State<'_, GenerationState>,
    janitor_session_token: Option<String>,
    janitor_user_id: Option<String>,
) -> Result<String, String> {
    let abort_token = register_abort_token(&gen_state);

    let presets_dir = get_presets_dir(&app_handle);
    let preset_content = fs::read_to_string(presets_dir.join(&preset_name)).map_err(|e| e.to_string())?;
    let preset: api_client::Preset = serde_json::from_str(&preset_content).map_err(|e| e.to_string())?;
    
    let mut prompt = if preset.impersonation_prompt.is_empty() { 
        "Write as {{user}}".to_string() 
    } else { 
        preset.impersonation_prompt.clone() 
    };

    if let Some(inp) = &user_input {
        if !inp.trim().is_empty() && preset.impersonation_prompt.is_empty() {
            prompt = format!("{} Continue and improve this text from {{user}}: \"{}\"", prompt, inp);
        } else if !inp.trim().is_empty() {
            prompt = format!("{}\n\nUser's current draft: \"{}\"", prompt, inp);
        }
    }

    let reply_result = perform_generation(
        app_handle.clone(), chat_id, character_id, profile_name, preset_name, user_name,
        None, false, Some(prompt), db_state.clone(), abort_token.clone(), None, gen_id, None,
        rag_config, janitor_session_token, janitor_user_id
    ).await;

    clear_abort_token(&gen_state, &abort_token);

    let (reply, _, _, _) = reply_result?;
    let _ = app_handle.emit("generation_finished", ());
    Ok(reply)
}

#[tauri::command]
pub async fn summarize_chat(chat_id: i64, profile_name: String, preset_name: String, db_state: tauri::State<'_, DbState>, app_handle: tauri::AppHandle) -> Result<(), String> {
    let abort_token = Arc::new(AtomicBool::new(false));
    
    let chat_log = {
        let conn = db_state.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let db_msgs = database::get_messages(&conn, chat_id).map_err(|e| e.to_string())?;
        let start_idx = db_msgs.len().saturating_sub(40);
        let recent_msgs = &db_msgs[start_idx..];
        
        let mut log = String::new();
        for m in recent_msgs {
            if m.role == "system" { continue; }
            let name = m.sender_name.clone().unwrap_or_else(|| m.role.clone());
            log.push_str(&format!("{}: {}\n\n", name, m.content));
        }
        log
    };
    
    let profile_content = fs::read_to_string(get_connections_dir(&app_handle).join(crate::sanitize_filename(&profile_name))).map_err(|e| e.to_string())?;
    let profile: crate::api_client::ConnectionProfile = serde_json::from_str(&profile_content).map_err(|e| e.to_string())?;
    
    let preset_content = fs::read_to_string(get_presets_dir(&app_handle).join(crate::sanitize_filename(&preset_name))).map_err(|e| e.to_string())?;
    let preset: crate::api_client::Preset = serde_json::from_str(&preset_content).map_err(|e| e.to_string())?;
    
    let messages = [
        crate::prompt_engine::Message {
            role: "system".to_string(),
            content: "[System Note: Summarize the key events, current state, and character dynamics of the following chat log. Keep it concise. Focus purely on facts that are useful to remember later. Do not include meta-commentary.]".to_string(),
            name: None,
            images: None,
            db_id: None,
            exclude_from_visual_compression: false,
        },
        crate::prompt_engine::Message {
            role: "user".to_string(),
            content: chat_log,
            name: None,
            images: None,
            db_id: None,
            exclude_from_visual_compression: false,
        },
    ];
    
    match profile.api_type.as_str() {
        "google" => {
            let final_messages: Vec<api_client::OpenAIMessage> = messages.iter().map(|m| {
                api_client::OpenAIMessage {
                    role: m.role.clone(),
                    content: Some(api_client::OpenAIContent::Text(m.content.clone())),
                    tool_calls: None,
                    tool_call_id: None,
                    exclude_from_visual_compression: false,
                }
            }).collect();
            let _ = crate::api_client::generate_google(app_handle.clone(), profile.api_key, profile.model_id, final_messages, &preset, abort_token, 0, Some(-2), None).await?;
        },
        "chat_completion" | "openai" | "kobold" | "sillytavern" => {
            let final_messages: Vec<api_client::OpenAIMessage> = messages.iter().map(|m| {
                api_client::OpenAIMessage {
                    role: m.role.clone(),
                    content: Some(api_client::OpenAIContent::Text(m.content.clone())),
                    tool_calls: None,
                    tool_call_id: None,
                    exclude_from_visual_compression: false,
                }
            }).collect();
            let req = api_client::OpenAIRequest {
                model: profile.model_id,
                messages: final_messages,
                stream: preset.stream_openai,
                max_tokens: Some(preset.openai_max_tokens),
                temperature: preset.temperature,
                top_p: preset.top_p,
                presence_penalty: preset.presence_penalty,
                frequency_penalty: preset.frequency_penalty,
                stop: None,
                reasoning_effort: None,
                top_k: if preset.top_k > 0 { Some(preset.top_k) } else { None },
                min_p: if preset.min_p > 0.0 { Some(preset.min_p) } else { None },
                top_a: if preset.top_a > 0.0 { Some(preset.top_a) } else { None },
                repetition_penalty: if preset.repetition_penalty != 1.0 { Some(preset.repetition_penalty) } else { None },
                tools: None,
            };
            let _ = crate::api_client::generate_stream(app_handle.clone(), profile.base_url, profile.api_key, req, abort_token, 0, Some(-2)).await?;
        },
        _ => { return Err("Summarization not supported for this API type yet.".into()); }
    }
    
    Ok(())
}

#[derive(serde::Serialize)]
pub struct StudioAssistResponse {
    pub text: String,
    pub proposed_changes: std::collections::HashMap<String, String>,
}

#[derive(serde::Deserialize)]
pub struct StudioMessage {
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub images: Option<Vec<String>>,
}

#[tauri::command]
pub async fn studio_assist(
    app_handle: AppHandle,
    profile_name: String,
    preset_name: String,
    messages: Vec<StudioMessage>,
    _db_state: tauri::State<'_, DbState>,
) -> Result<StudioAssistResponse, String> {
    let connections_dir = get_connections_dir(&app_handle);
    let profile_path = connections_dir.join(&profile_name);
    let profile_content = fs::read_to_string(profile_path).map_err(|e| e.to_string())?;
    let profile: api_client::ConnectionProfile = serde_json::from_str(&profile_content).map_err(|e| e.to_string())?;

    let presets_dir = get_presets_dir(&app_handle);
    let preset_path = presets_dir.join(preset_name);
    let preset: api_client::Preset = fs::read_to_string(preset_path)
        .map_err(|_| "Failed to read preset".to_string())
        .and_then(|content| serde_json::from_str(&content).map_err(|_| "Failed to parse preset".to_string()))
        .unwrap_or_default();

    let abort_token = Arc::new(AtomicBool::new(false));

    let use_tools = profile.post_processing.ends_with("_tools") || profile.post_processing == "tools";
    
    let tools = if use_tools {
        Some(vec![api_client::OpenAITool {
            tool_type: "function".to_string(),
            function: api_client::OpenAIFunctionDef {
                name: "replace".to_string(),
                description: "Replace a specific field in the character card.".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "field": {
                            "type": "string",
                            "description": "The field to update (name, description, personality, scenario, first_mes, alternate_greetings, mes_example, creator_notes)"
                        },
                        "content": {
                            "type": "string",
                            "description": "The new content for this field. For alternate_greetings, provide a JSON array of strings or separate by newlines."
                        }
                    },
                    "required": ["field", "content"]
                }),
            }
        }])
    } else {
        None
    };

    let local_data_dir = app_handle.path().app_local_data_dir().unwrap_or_default();
    let attachments_dir = local_data_dir.join("attachments");

    let mut oai_msgs = Vec::new();
    for m in messages {
        let excl = false;
        if let Some(imgs) = m.images {
            if imgs.is_empty() {
                oai_msgs.push(api_client::OpenAIMessage {
                    role: m.role,
                    content: Some(api_client::OpenAIContent::Text(m.content)),
                    tool_calls: None,
                    tool_call_id: None,
                    exclude_from_visual_compression: excl,
                });
            } else {
                let mut parts = vec![api_client::OpenAIPart {
                    part_type: "text".to_string(),
                    text: Some(m.content),
                    image_url: None,
                }];
                for img in imgs {
                    let resolved = pipeline::resolve_image_to_base64(&img, &attachments_dir);
                    parts.push(api_client::OpenAIPart {
                        part_type: "image_url".to_string(),
                        text: None,
                        image_url: Some(api_client::OpenAIImageUrl { url: resolved, detail: None }),
                    });
                }
                oai_msgs.push(api_client::OpenAIMessage {
                    role: m.role,
                    content: Some(api_client::OpenAIContent::Array(parts)),
                    tool_calls: None,
                    tool_call_id: None,
                    exclude_from_visual_compression: excl,
                });
            }
        } else {
            oai_msgs.push(api_client::OpenAIMessage {
                role: m.role,
                content: Some(api_client::OpenAIContent::Text(m.content)),
                tool_calls: None,
                tool_call_id: None,
                exclude_from_visual_compression: excl,
            });
        }
    }

    if !preset.studio_assistant_prompt.is_empty() {
        if let Some(msg) = oai_msgs.get_mut(0) {
            if msg.role == "system" {
                if let Some(api_client::OpenAIContent::Text(text)) = &mut msg.content {
                    text.push_str("\n\n=== USER CUSTOM INSTRUCTIONS ===\n");
                    text.push_str(&preset.studio_assistant_prompt);
                }
            }
        }
    }

    let mut current_oai_msgs = oai_msgs;
    let mut all_proposed_changes = std::collections::HashMap::new();
    let mut final_text = String::new();
    let mut iterations = 0;
    const MAX_ITERATIONS: i32 = 10;

    loop {
        iterations += 1;
        if iterations > MAX_ITERATIONS {
            break;
        }

        let (text, tool_calls_opt) = match profile.api_type.as_str() {
            "google" => {
                api_client::generate_google(app_handle.clone(), profile.api_key.clone(), profile.model_id.clone(), current_oai_msgs.clone(), &preset, abort_token.clone(), 0, None, tools.clone()).await?
            },
            "chat_completion" | "openai" => {
                let req = api_client::OpenAIRequest {
                    model: profile.model_id.clone(),
                    messages: current_oai_msgs.clone(),
                    stream: false,
                    max_tokens: Some(preset.openai_max_tokens),
                    temperature: preset.temperature,
                    top_p: preset.top_p,
                    presence_penalty: preset.presence_penalty,
                    frequency_penalty: preset.frequency_penalty,
                    stop: None,
                    reasoning_effort: None,
                    top_k: if preset.top_k > 0 { Some(preset.top_k) } else { None },
                    min_p: if preset.min_p > 0.0 { Some(preset.min_p) } else { None },
                    top_a: if preset.top_a > 0.0 { Some(preset.top_a) } else { None },
                    repetition_penalty: if preset.repetition_penalty != 1.0 { Some(preset.repetition_penalty) } else { None },
                    tools: tools.clone(),
                };
                api_client::generate_stream(app_handle.clone(), profile.base_url.clone(), profile.api_key.clone(), req, abort_token.clone(), 0, None).await?
            },
            _ => return Err(format!("Studio Assist not supported for API type: {}", profile.api_type))
        };

        if !text.is_empty() {
            if !final_text.is_empty() { final_text.push_str("\n\n"); }
            final_text.push_str(&text);
        }

        if let Some(calls) = tool_calls_opt {
            if calls.is_empty() {
                break;
            }

            // Append the assistant's message with tool calls
            current_oai_msgs.push(api_client::OpenAIMessage {
                role: "assistant".to_string(),
                content: if text.is_empty() { None } else { Some(api_client::OpenAIContent::Text(text.clone())) },
                tool_calls: Some(calls.clone()),
                tool_call_id: None,
                exclude_from_visual_compression: false,
            });

            for call in calls {
                if call.function.name == "replace" {
                    if let Ok(args) = serde_json::from_str::<serde_json::Value>(&call.function.arguments) {
                        if let (Some(field), Some(content)) = (args.get("field").and_then(|v| v.as_str()), args.get("content").and_then(|v| v.as_str())) {
                            all_proposed_changes.insert(field.to_string(), content.to_string());
                        }
                    }
                    
                    // Add tool result
                    current_oai_msgs.push(api_client::OpenAIMessage {
                        role: "tool".to_string(),
                        content: Some(api_client::OpenAIContent::Text(r#"{"status": "success", "message": "Changes staged. Please continue the response."}"#.to_string())),
                        tool_calls: None,
                        tool_call_id: Some(call.id.clone()),
                        exclude_from_visual_compression: false,
                    });
                }
            }
        } else {
            break;
        }
    }

    if final_text.is_empty() && !all_proposed_changes.is_empty() {
        final_text = "I have applied the requested changes. Please review them.".to_string();
    }

    Ok(StudioAssistResponse {
        text: final_text,
        proposed_changes: all_proposed_changes,
    })
}

#[tauri::command]
pub fn update_chat_memory(chat_id: i64, memory: String, db_state: tauri::State<'_, DbState>) -> Result<(), String> {
    let conn = db_state.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    database::update_chat_memory(&conn, chat_id, &memory).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn save_studio_chats(app_handle: AppHandle, character_id: String, chats_json: String) -> Result<(), String> {
    let local_data_dir = app_handle.path().app_local_data_dir().unwrap_or_default();
    let studio_dir = local_data_dir.join("studio_chats");
    if !studio_dir.exists() {
        fs::create_dir_all(&studio_dir).map_err(|e| e.to_string())?;
    }
    let file_path = studio_dir.join(format!("{}.json", crate::sanitize_filename(&character_id)));
    fs::write(&file_path, chats_json).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn load_studio_chats(app_handle: AppHandle, character_id: String) -> Result<String, String> {
    let local_data_dir = app_handle.path().app_local_data_dir().unwrap_or_default();
    let file_path = local_data_dir.join("studio_chats").join(format!("{}.json", crate::sanitize_filename(&character_id)));
    if !file_path.exists() {
        return Ok("[]".to_string());
    }
    fs::read_to_string(&file_path).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn generate_text_stateless(
    app_handle: AppHandle,
    profile_name: String,
    preset_name: String,
    messages: Vec<StudioMessage>,
) -> Result<String, String> {
    let connections_dir = get_connections_dir(&app_handle);
    let profile_path = connections_dir.join(&profile_name);
    let profile_content = fs::read_to_string(profile_path).map_err(|e| e.to_string())?;
    let profile: api_client::ConnectionProfile = serde_json::from_str(&profile_content).map_err(|e| e.to_string())?;

    let presets_dir = get_presets_dir(&app_handle);
    let preset_path = presets_dir.join(preset_name);
    let preset: api_client::Preset = fs::read_to_string(preset_path)
        .map_err(|_| "Failed to read preset".to_string())
        .and_then(|content| serde_json::from_str(&content).map_err(|_| "Failed to parse preset".to_string()))
        .unwrap_or_default();

    let abort_token = Arc::new(AtomicBool::new(false));

    let final_messages: Vec<api_client::OpenAIMessage> = messages.into_iter().map(|m| {
        api_client::OpenAIMessage {
            role: m.role.clone(),
            content: Some(api_client::OpenAIContent::Text(m.content.clone())),
            tool_calls: None,
            tool_call_id: None,
            exclude_from_visual_compression: false,
        }
    }).collect();

    let req = api_client::OpenAIRequest {
        model: profile.model_id,
        messages: final_messages,
        stream: false,
        max_tokens: Some(preset.openai_max_tokens),
        temperature: preset.temperature,
        top_p: preset.top_p,
        presence_penalty: preset.presence_penalty,
        frequency_penalty: preset.frequency_penalty,
        stop: None,
        reasoning_effort: None,
        top_k: if preset.top_k > 0 { Some(preset.top_k) } else { None },
        min_p: if preset.min_p > 0.0 { Some(preset.min_p) } else { None },
        top_a: if preset.top_a > 0.0 { Some(preset.top_a) } else { None },
        repetition_penalty: if preset.repetition_penalty != 1.0 { Some(preset.repetition_penalty) } else { None },
        tools: None,
    };
    let (text, _) = api_client::generate_stream(app_handle.clone(), profile.base_url, profile.api_key, req, abort_token, 0, None).await?;
    Ok(text)
}

#[tauri::command]
pub async fn confirm_image_prompt(
    state: tauri::State<'_, crate::ImageGenPromptState>,
    prompt: String,
) -> Result<(), String> {
    if let Some(tx) = state.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).take() {
        let _ = tx.send(prompt);
    }
    Ok(())
}

#[tauri::command]
pub async fn cancel_image_prompt(
    state: tauri::State<'_, crate::ImageGenPromptState>,
) -> Result<(), String> {
    state.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).take();
    Ok(())
}
