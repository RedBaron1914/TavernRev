pub mod profiles;
pub mod render;

use serde::{Deserialize, Serialize};
use crate::api_client::{OpenAIMessage, OpenAIContent, OpenAIPart, OpenAIImageUrl};
use profiles::{ProfileKind, RenderProfile};

fn default_profile() -> String {
    "auto".to_string()
}
fn default_true() -> bool {
    true
}
fn default_keep_tail() -> usize {
    4
}
fn default_min_chars() -> usize {
    1000
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct VisualCompressionSettings {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_profile")]
    pub profile: String,
    #[serde(default = "default_true")]
    pub compress_system: bool,
    #[serde(default = "default_true")]
    pub compress_lorebook: bool,
    #[serde(default = "default_true")]
    pub compress_memory: bool,
    #[serde(default = "default_true")]
    pub compress_history: bool,
    #[serde(default = "default_keep_tail")]
    pub history_keep_tail: usize,
    #[serde(default = "default_min_chars")]
    pub min_chars_threshold: usize,
}

impl Default for VisualCompressionSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            profile: default_profile(),
            compress_system: true,
            compress_lorebook: true,
            compress_memory: true,
            compress_history: true,
            history_keep_tail: default_keep_tail(),
            min_chars_threshold: default_min_chars(),
        }
    }
}

/// Applies visual context compression to final messages.
/// Returns: (transformed_messages, compressed_chars_count, generated_images_count)
pub fn apply_visual_compression(
    messages: Vec<OpenAIMessage>,
    settings: &VisualCompressionSettings,
    model_id: &str,
) -> (Vec<OpenAIMessage>, usize, usize) {
    if !settings.enabled || messages.is_empty() {
        return (messages, 0, 0);
    }

    let profile = RenderProfile::for_model(
        ProfileKind::from(settings.profile.as_str()),
        model_id,
    );

    let mut transformed = Vec::new();
    let mut total_compressed_chars = 0;
    let mut total_images = 0;

    // Split messages into system messages and conversation turns
    let mut system_msgs = Vec::new();
    let mut conv_msgs = Vec::new();

    for msg in messages {
        if msg.role == "system" {
            system_msgs.push(msg);
        } else {
            conv_msgs.push(msg);
        }
    }

    // 1. Process System / Lore / Persona / Memory Prompts
    // In accordance with Pxpipe standards, all compressable system modules are unified into a single
    // comprehensive document, preserving section clarity, so they are rasterized together into image(s)
    // without leaking uncompressed fragments or duplicating raw text in the final API payload.
    let mut excluded_system_msgs = Vec::new();
    let mut compressable_system_msgs = Vec::new();
    let mut unified_system_text = String::new();
    let mut total_system_chars = 0;

    for sys in system_msgs {
        if sys.exclude_from_visual_compression {
            excluded_system_msgs.push(sys);
        } else {
            let text_content = match &sys.content {
                Some(OpenAIContent::Text(t)) => t.trim().to_string(),
                Some(OpenAIContent::Array(parts)) => {
                    parts.iter().filter_map(|p| p.text.clone()).collect::<Vec<_>>().join("\n").trim().to_string()
                }
                _ => String::new(),
            };
            if !text_content.is_empty() {
                if !unified_system_text.is_empty() {
                    unified_system_text.push_str("\n\n");
                }
                unified_system_text.push_str(&text_content);
                total_system_chars += text_content.chars().count();
            }
            compressable_system_msgs.push(sys);
        }
    }

    // Place any excluded system messages at the top (as raw system instructions)
    for excl in excluded_system_msgs {
        transformed.push(excl);
    }

    if settings.compress_system && total_system_chars >= settings.min_chars_threshold && !unified_system_text.is_empty() {
        match render::render_text_to_images(&unified_system_text, &profile) {
            Ok(images) if !images.is_empty() => {
                total_compressed_chars += total_system_chars;
                total_images += images.len();

                let mut parts = vec![OpenAIPart {
                    part_type: "text".to_string(),
                    text: Some(profile.banner_intro.clone()),
                    image_url: None,
                }];

                for img_url in images {
                    parts.push(OpenAIPart {
                        part_type: "image_url".to_string(),
                        text: None,
                        image_url: Some(OpenAIImageUrl { url: img_url, detail: Some("high".to_string()) }),
                    });
                }

                parts.push(OpenAIPart {
                    part_type: "text".to_string(),
                    text: Some(profile.banner_outro.clone()),
                    image_url: None,
                });

                // Synthesize as user message because Anthropic, Gemini, and some gateways require images in user role
                transformed.push(OpenAIMessage {
                    role: "user".to_string(),
                    content: Some(OpenAIContent::Array(parts)),
                    tool_calls: None,
                    tool_call_id: None,
                    exclude_from_visual_compression: false,
                });

                // Determine the role of the next message that will follow this system block:
                // If history will be compressed, the next message is the history image which has role "user".
                // If history will NOT be compressed, the next message is conv_msgs.first().
                let will_compress_history = settings.compress_history && {
                    let keep = settings.history_keep_tail.min(conv_msgs.len());
                    conv_msgs.len().saturating_sub(keep) > 0
                };

                let next_is_assistant = if will_compress_history {
                    false // next will be user (history archive image)
                } else {
                    conv_msgs.first().map(|m| m.role == "assistant").unwrap_or(false)
                };

                if !next_is_assistant {
                    transformed.push(OpenAIMessage {
                        role: "assistant".to_string(),
                        content: Some(OpenAIContent::Text("[System documentation and character context loaded into memory.]".to_string())),
                        tool_calls: None,
                        tool_call_id: None,
                        exclude_from_visual_compression: false,
                    });
                }
            }
            _ => {
                // Rendering failed: fallback to raw text for all compressable messages
                for sys in compressable_system_msgs {
                    transformed.push(sys);
                }
            }
        }
    } else {
        // Threshold not reached or compress_system disabled: keep as raw text
        for sys in compressable_system_msgs {
            transformed.push(sys);
        }
    }

    // 2. Process Conversation History
    let conv_len = conv_msgs.len();
    let keep_tail = settings.history_keep_tail.min(conv_len);
    let split_point = conv_len.saturating_sub(keep_tail);

    if settings.compress_history && split_point > 0 {
        let old_turns = &conv_msgs[0..split_point];
        let recent_turns = &conv_msgs[split_point..];

        // Format old turns into an archived transcript block
        let mut transcript = String::new();
        let mut old_chars = 0;

        for (idx, turn) in old_turns.iter().enumerate() {
            let turn_text = match &turn.content {
                Some(OpenAIContent::Text(t)) => t.clone(),
                Some(OpenAIContent::Array(parts)) => {
                    parts.iter().filter_map(|p| p.text.clone()).collect::<Vec<_>>().join("\n")
                }
                _ => String::new(),
            };
            if !turn_text.trim().is_empty() {
                transcript.push_str(&format!("<turn index=\"{}\" role=\"{}\">\n{}\n</turn>\n\n", idx + 1, turn.role, turn_text.trim()));
                old_chars += turn_text.chars().count();
            }
        }

        if old_chars >= settings.min_chars_threshold {
            match render::render_text_to_images(&transcript, &profile) {
                Ok(images) if !images.is_empty() => {
                    total_compressed_chars += old_chars;
                    total_images += images.len();

                    let mut parts = vec![OpenAIPart {
                        part_type: "text".to_string(),
                        text: Some(format!(
                            "[Earlier dialogue history ({} turns) transcribed into the image(s) below. Attribute messages by their turn index and role:]",
                            split_point
                        )),
                        image_url: None,
                    }];

                    for img_url in images {
                        parts.push(OpenAIPart {
                            part_type: "image_url".to_string(),
                            text: None,
                            image_url: Some(OpenAIImageUrl { url: img_url, detail: Some("high".to_string()) }),
                        });
                    }

                    parts.push(OpenAIPart {
                        part_type: "text".to_string(),
                        text: Some("[End of earlier dialogue archive. The conversation continues in live text below:]".to_string()),
                        image_url: None,
                    });

                    transformed.push(OpenAIMessage {
                        role: "user".to_string(),
                        content: Some(OpenAIContent::Array(parts)),
                        tool_calls: None,
                        tool_call_id: None,
                        exclude_from_visual_compression: false,
                    });

                    // Check what the first recent turn role is
                    let next_is_assistant = match recent_turns.first() {
                        Some(m) => m.role == "assistant",
                        None => false,
                    };

                    if !next_is_assistant {
                        transformed.push(OpenAIMessage {
                            role: "assistant".to_string(),
                            content: Some(OpenAIContent::Text("[Earlier conversation context received.]".to_string())),
                            tool_calls: None,
                            tool_call_id: None,
                            exclude_from_visual_compression: false,
                        });
                    }

                    // Append the uncompressed live recent turns
                    for msg in recent_turns {
                        transformed.push(msg.clone());
                    }
                }
                _ => {
                    // Fallback: keep all conversation turns as text
                    for msg in conv_msgs {
                        transformed.push(msg);
                    }
                }
            }
        } else {
            for msg in conv_msgs {
                transformed.push(msg);
            }
        }
    } else {
        for msg in conv_msgs {
            transformed.push(msg);
        }
    }

    let sanitized = sanitize_transformed_roles(transformed);
    (sanitized, total_compressed_chars, total_images)
}

/// Sanitizes transformed messages to guarantee strictly alternating roles and compliant role placement.
/// - Any 'system' message appearing after a 'user' or 'assistant' turn is converted to a 'user' turn
///   wrapped in standard Google/Anthropic style `<SYSTEM_MESSAGE>` tags so strict LLM APIs do not reject it.
/// - Any consecutive identical roles ('user' followed by 'user' or 'assistant' followed by 'assistant')
///   have synthetic bridge turns inserted (assistant acknowledgment or user nudge '.') to maintain valid dialogue alternation.
pub fn sanitize_transformed_roles(mut messages: Vec<OpenAIMessage>) -> Vec<OpenAIMessage> {
    if messages.is_empty() {
        return messages;
    }

    // 1. Convert mid-dialogue system messages into user messages with <SYSTEM_MESSAGE> wrapper
    let mut seen_dialogue = false;
    for msg in messages.iter_mut() {
        if msg.role == "user" || msg.role == "assistant" {
            seen_dialogue = true;
        } else if msg.role == "system" && seen_dialogue {
            msg.role = "user".to_string();
            let new_content = match &msg.content {
                Some(OpenAIContent::Text(t)) => {
                    format!("<SYSTEM_MESSAGE>\n[Notice] This message was not sent by the user. It is provided by the system as important information to pay attention to:\n{}\n</SYSTEM_MESSAGE>", t.trim())
                }
                Some(OpenAIContent::Array(parts)) => {
                    let combined = parts.iter().filter_map(|p| p.text.as_ref()).cloned().collect::<Vec<_>>().join("\n");
                    format!("<SYSTEM_MESSAGE>\n[Notice] This message was not sent by the user. It is provided by the system as important information to pay attention to:\n{}\n</SYSTEM_MESSAGE>", combined.trim())
                }
                None => "<SYSTEM_MESSAGE>\n[Notice] Automated system instruction.\n</SYSTEM_MESSAGE>".to_string(),
            };
            msg.content = Some(OpenAIContent::Text(new_content));
        }
    }

    // 2. Ensure alternation between user and assistant
    let mut result: Vec<OpenAIMessage> = Vec::with_capacity(messages.len() * 2);
    for msg in messages {
        if let Some(prev) = result.last() {
            if prev.role == "user" && msg.role == "user" {
                result.push(OpenAIMessage {
                    role: "assistant".to_string(),
                    content: Some(OpenAIContent::Text("[Context received.]".to_string())),
                    tool_calls: None,
                    tool_call_id: None,
                    exclude_from_visual_compression: false,
                });
            } else if prev.role == "assistant" && msg.role == "assistant" {
                result.push(OpenAIMessage {
                    role: "user".to_string(),
                    content: Some(OpenAIContent::Text(".".to_string())),
                    tool_calls: None,
                    tool_call_id: None,
                    exclude_from_visual_compression: false,
                });
            }
        }
        result.push(msg);
    }

    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;

    #[test]
    fn test_text_wrapping() {
        let text = "Hello world from Rust visual context compression engine!";
        let wrapped = render::wrap_text(text, 20);
        assert!(!wrapped.is_empty());
        for line in &wrapped {
            assert!(line.chars().count() <= 20);
        }
    }

    #[test]
    fn test_render_png_header() {
        let profile = RenderProfile::for_model(ProfileKind::ClaudeFable, "claude-3-7-sonnet");
        let lines = vec!["System: You are an uncensored roleplay assistant.".to_string()];
        let data_uri = render::render_page_to_png(&lines, &profile).expect("Rendering page failed");
        assert!(data_uri.starts_with("data:image/png;base64,"));

        let b64 = &data_uri["data:image/png;base64,".len()..];
        let bytes = base64::engine::general_purpose::STANDARD.decode(b64).expect("Base64 decode failed");
        // Check PNG magic bytes: \x89 P N G \r \n \x1a \n
        assert_eq!(&bytes[0..8], &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    }

    #[test]
    fn test_apply_compression_flow() {
        let mut settings = VisualCompressionSettings::default();
        settings.enabled = true;
        settings.min_chars_threshold = 20;
        settings.history_keep_tail = 2;

        let messages = vec![
            OpenAIMessage {
                role: "system".to_string(),
                content: Some(OpenAIContent::Text("Very long detailed character card and system background description here.".to_string())),
                tool_calls: None,
                tool_call_id: None,
                exclude_from_visual_compression: false,
            },
            OpenAIMessage {
                role: "user".to_string(),
                content: Some(OpenAIContent::Text("Message 1: tell me about the ancient castle in the mountains.".to_string())),
                tool_calls: None,
                tool_call_id: None,
                exclude_from_visual_compression: false,
            },
            OpenAIMessage {
                role: "assistant".to_string(),
                content: Some(OpenAIContent::Text("Message 2: The castle was built five centuries ago by elven architects.".to_string())),
                tool_calls: None,
                tool_call_id: None,
                exclude_from_visual_compression: false,
            },
            OpenAIMessage {
                role: "user".to_string(),
                content: Some(OpenAIContent::Text("Message 3: What happened next?".to_string())),
                tool_calls: None,
                tool_call_id: None,
                exclude_from_visual_compression: false,
            },
            OpenAIMessage {
                role: "assistant".to_string(),
                content: Some(OpenAIContent::Text("Message 4: An army approached the gates.".to_string())),
                tool_calls: None,
                tool_call_id: None,
                exclude_from_visual_compression: false,
            },
        ];

        let (transformed, chars, imgs) = apply_visual_compression(messages, &settings, "claude-fable-5");
        assert!(chars > 0);
        assert!(imgs > 0);
        // The last 2 messages (Message 3 & 4) must remain in raw text format
        let last_msg = transformed.last().unwrap();
        assert_eq!(last_msg.role, "assistant");
        if let Some(OpenAIContent::Text(t)) = &last_msg.content {
            assert!(t.contains("An army approached"));
        } else {
            panic!("Expected text in live tail message!");
        }

        // Verify that there are never two consecutive assistant or two consecutive user messages
        for window in transformed.windows(2) {
            assert_ne!(
                window[0].role, window[1].role,
                "Role alternation violation: {} followed by {}",
                window[0].role, window[1].role
            );
        }
    }

    #[test]
    fn test_role_alternation_when_recent_turns_start_with_assistant() {
        let mut settings = VisualCompressionSettings::default();
        settings.enabled = true;
        settings.min_chars_threshold = 10;
        settings.history_keep_tail = 1; // Tail is just 1 message (assistant)

        let messages = vec![
            OpenAIMessage {
                role: "system".to_string(),
                content: Some(OpenAIContent::Text("System character prompt goes here in detail.".to_string())),
                tool_calls: None,
                tool_call_id: None,
                exclude_from_visual_compression: false,
            },
            OpenAIMessage {
                role: "user".to_string(),
                content: Some(OpenAIContent::Text("First user message in history.".to_string())),
                tool_calls: None,
                tool_call_id: None,
                exclude_from_visual_compression: false,
            },
            OpenAIMessage {
                role: "assistant".to_string(),
                content: Some(OpenAIContent::Text("First assistant message in history.".to_string())),
                tool_calls: None,
                tool_call_id: None,
                exclude_from_visual_compression: false,
            },
            OpenAIMessage {
                role: "user".to_string(),
                content: Some(OpenAIContent::Text("Second user message in history.".to_string())),
                tool_calls: None,
                tool_call_id: None,
                exclude_from_visual_compression: false,
            },
            OpenAIMessage {
                role: "assistant".to_string(),
                content: Some(OpenAIContent::Text("Live tail message from assistant.".to_string())),
                tool_calls: None,
                tool_call_id: None,
                exclude_from_visual_compression: false,
            },
        ];

        let (transformed, _chars, _imgs) = apply_visual_compression(messages, &settings, "gemini-2.5-flash");
        for window in transformed.windows(2) {
            assert_ne!(
                window[0].role, window[1].role,
                "Role alternation violation: {} followed by {}",
                window[0].role, window[1].role
            );
        }
    }

    #[test]
    fn test_indentation_preserved() {
        let text = "    - item_one: 123\n        nested: true";
        let wrapped = render::wrap_text(text, 50);
        assert!(wrapped[0].starts_with("    - item_one: 123"));
        assert!(wrapped[1].starts_with("        nested: true"));
    }

    #[test]
    fn test_mid_dialogue_system_converted_to_user() {
        let msgs = vec![
            OpenAIMessage {
                role: "user".to_string(),
                content: Some(OpenAIContent::Text("User query".to_string())),
                tool_calls: None,
                tool_call_id: None,
                exclude_from_visual_compression: false,
            },
            OpenAIMessage {
                role: "assistant".to_string(),
                content: Some(OpenAIContent::Text("Assistant response".to_string())),
                tool_calls: None,
                tool_call_id: None,
                exclude_from_visual_compression: false,
            },
            OpenAIMessage {
                role: "system".to_string(),
                content: Some(OpenAIContent::Text("Dynamic system instruction".to_string())),
                tool_calls: None,
                tool_call_id: None,
                exclude_from_visual_compression: false,
            },
        ];

        let sanitized = sanitize_transformed_roles(msgs);
        assert_eq!(sanitized[0].role, "user");
        assert_eq!(sanitized[1].role, "assistant");
        assert_eq!(sanitized[2].role, "user");
        if let Some(OpenAIContent::Text(t)) = &sanitized[2].content {
            assert!(t.contains("<SYSTEM_MESSAGE>"));
            assert!(t.contains("Dynamic system instruction"));
        } else {
            panic!("Expected <SYSTEM_MESSAGE> wrapped text!");
        }
    }

    #[test]
    fn test_prompt_module_excluded_from_visual_compression() {
        let mut settings = VisualCompressionSettings::default();
        settings.enabled = true;
        settings.min_chars_threshold = 10;
        settings.compress_system = true;

        let messages = vec![
            OpenAIMessage {
                role: "system".to_string(),
                content: Some(OpenAIContent::Text("This is compressable long system prompt that will be rendered into image.".to_string())),
                tool_calls: None,
                tool_call_id: None,
                exclude_from_visual_compression: false,
            },
            OpenAIMessage {
                role: "system".to_string(),
                content: Some(OpenAIContent::Text("CRITICAL FORMAT RULE: Raw text output required.".to_string())),
                tool_calls: None,
                tool_call_id: None,
                exclude_from_visual_compression: true,
            },
            OpenAIMessage {
                role: "user".to_string(),
                content: Some(OpenAIContent::Text("Hello world".to_string())),
                tool_calls: None,
                tool_call_id: None,
                exclude_from_visual_compression: false,
            },
        ];

        let (transformed, chars, imgs) = apply_visual_compression(messages, &settings, "claude-3-7-sonnet");
        assert!(imgs > 0, "Expected at least 1 image generated for compressable system");
        assert!(chars > 0);

        // Find the excluded rule in transformed messages: it MUST still exist in raw text!
        let has_raw_rule = transformed.iter().any(|m| {
            if let Some(OpenAIContent::Text(t)) = &m.content {
                t.contains("CRITICAL FORMAT RULE")
            } else {
                false
            }
        });
        assert!(has_raw_rule, "Excluded prompt module must remain as raw text and not be replaced by image!");
    }

    #[test]
    fn test_unification_of_multiple_small_system_modules() {
        let mut settings = VisualCompressionSettings::default();
        settings.enabled = true;
        settings.min_chars_threshold = 100;
        settings.compress_system = true;

        // 3 separate small system messages (40+ chars each), individually < 100 threshold, but together > 120 chars >= 100
        let messages = vec![
            OpenAIMessage {
                role: "system".to_string(),
                content: Some(OpenAIContent::Text("[System Instruction: You are a helpful companion in this journey.]".to_string())),
                tool_calls: None,
                tool_call_id: None,
                exclude_from_visual_compression: false,
            },
            OpenAIMessage {
                role: "system".to_string(),
                content: Some(OpenAIContent::Text("[Character: Alice is an adventurous alchemist exploring ruins.]".to_string())),
                tool_calls: None,
                tool_call_id: None,
                exclude_from_visual_compression: false,
            },
            OpenAIMessage {
                role: "system".to_string(),
                content: Some(OpenAIContent::Text("[Scenario: Exploring the deep forgotten crystal cavern system.]".to_string())),
                tool_calls: None,
                tool_call_id: None,
                exclude_from_visual_compression: false,
            },
            OpenAIMessage {
                role: "user".to_string(),
                content: Some(OpenAIContent::Text("Hello Alice!".to_string())),
                tool_calls: None,
                tool_call_id: None,
                exclude_from_visual_compression: false,
            },
        ];

        let (transformed, chars, imgs) = apply_visual_compression(messages, &settings, "claude-fable-5");
        assert!(imgs > 0, "Expected all modules to be unified and compressed together into image(s)");
        assert!(chars >= 120);

        // Ensure NONE of the 3 compressable system messages leak into transformed messages as raw text!
        for msg in &transformed {
            if let Some(OpenAIContent::Text(t)) = &msg.content {
                assert!(!t.contains("helpful companion"), "System instruction leaked as raw text!");
                assert!(!t.contains("adventurous alchemist"), "Character description leaked as raw text!");
                assert!(!t.contains("crystal cavern"), "Scenario leaked as raw text!");
            }
        }

        // Live user turn must still exist
        let has_live_user = transformed.iter().any(|m| {
            if let Some(OpenAIContent::Text(t)) = &m.content {
                t == "Hello Alice!"
            } else {
                false
            }
        });
        assert!(has_live_user, "Live user turn must remain intact");
    }
}
