use super::ast::Node;

pub struct Parser {
    input: Vec<char>,
    pos: usize,
}

impl Parser {
    pub fn new(input: &str) -> Self {
        Self {
            input: input.chars().collect(),
            pos: 0,
        }
    }

    pub fn parse(&mut self) -> Vec<Node> {
        let mut nodes = Vec::new();
        while self.pos < self.input.len() {
            if let Some(node) = self.parse_node() {
                nodes.push(node);
            }
        }
        nodes
    }

    #[allow(dead_code)]
    fn peek(&self, n: usize) -> Option<char> {
        if self.pos + n < self.input.len() {
            Some(self.input[self.pos + n])
        } else {
            None
        }
    }

    fn match_str(&self, s: &str) -> bool {
        let chars: Vec<char> = s.chars().collect();
        if self.pos + chars.len() > self.input.len() {
            return false;
        }
        for (i, c) in chars.iter().enumerate() {
            if self.input[self.pos + i] != *c {
                return false;
            }
        }
        true
    }

    fn parse_node(&mut self) -> Option<Node> {
        if self.match_str("{{") {
            if let Some((content, tag_len)) = self.peek_macro_tag() {
                let trimmed = content.trim();
                if is_scoped_if(trimmed) {
                    return self.parse_scoped_if(trimmed, tag_len);
                }
            }
            return self.parse_macro();
        }
        
        let mut text = String::new();
        while self.pos < self.input.len() {
            // Check for escaped macro start \{{
            // In Rust string literal, backslash is \\.
            // In input chars, it is just '\'.
            if self.match_str("\\{{") { 
                self.pos += 1; // Skip \
                text.push('{');
                text.push('{');
                self.pos += 2; // Skip {{
                continue;
            }
            
            if self.match_str("{{") {
                break;
            }
            
            text.push(self.input[self.pos]);
            self.pos += 1;
        }
        
        if text.is_empty() { None } else { Some(Node::Text(text)) }
    }

    fn peek_macro_tag(&self) -> Option<(String, usize)> {
        if !self.match_str("{{") {
            return None;
        }
        let mut idx = self.pos + 2;
        let start = idx;
        let mut depth = 1;
        while idx < self.input.len() {
            if idx + 1 < self.input.len() && self.input[idx] == '{' && self.input[idx + 1] == '{' {
                depth += 1;
                idx += 2;
            } else if idx + 1 < self.input.len() && self.input[idx] == '}' && self.input[idx + 1] == '}' {
                depth -= 1;
                if depth == 0 {
                    let content: String = self.input[start..idx].iter().collect();
                    let total_len = idx + 2 - self.pos;
                    return Some((content, total_len));
                }
                idx += 2;
            } else {
                idx += 1;
            }
        }
        None
    }

    fn parse_scoped_if(&mut self, tag: &str, tag_len: usize) -> Option<Node> {
        let (preserve_whitespace, condition) = if tag.starts_with("#if") {
            (true, tag[3..].trim().trim_start_matches(':').trim())
        } else {
            (false, tag[2..].trim().trim_start_matches(':').trim())
        };

        self.pos += tag_len; // Skip opening {{if ...}} tag

        let mut depth = 0;
        let mut seen_else = false;
        let mut then_raw = String::new();
        let mut else_raw = String::new();

        while self.pos < self.input.len() {
            if self.match_str("{{") {
                if let Some((inner, inner_len)) = self.peek_macro_tag() {
                    let inner_trimmed = inner.trim();
                    if is_scoped_if(inner_trimmed) {
                        depth += 1;
                        let target = if seen_else { &mut else_raw } else { &mut then_raw };
                        for _ in 0..inner_len {
                            target.push(self.input[self.pos]);
                            self.pos += 1;
                        }
                        continue;
                    } else if is_closing_if(inner_trimmed) {
                        if depth == 0 {
                            self.pos += inner_len; // Consume matching closing tag
                            break;
                        } else {
                            depth -= 1;
                            let target = if seen_else { &mut else_raw } else { &mut then_raw };
                            for _ in 0..inner_len {
                                target.push(self.input[self.pos]);
                                self.pos += 1;
                            }
                            continue;
                        }
                    } else if is_else_tag(inner_trimmed) && depth == 0 {
                        seen_else = true;
                        self.pos += inner_len; // Consume top-level {{else}}
                        continue;
                    }
                }
            }

            let target = if seen_else { &mut else_raw } else { &mut then_raw };
            target.push(self.input[self.pos]);
            self.pos += 1;
        }

        let then_body = Parser::new(&then_raw).parse();
        let else_body = if seen_else {
            Some(Parser::new(&else_raw).parse())
        } else {
            None
        };

        Some(Node::IfBlock {
            condition: condition.to_string(),
            then_body,
            else_body,
            preserve_whitespace,
        })
    }

    fn parse_macro(&mut self) -> Option<Node> {
        self.pos += 2; // Skip {{
        let start = self.pos;
        let mut depth = 1;
        
        while self.pos < self.input.len() {
            if self.match_str("{{") {
                depth += 1;
                self.pos += 2;
            } else if self.match_str("}}") {
                depth -= 1;
                if depth == 0 {
                    // Found end
                    let content: String = self.input[start..self.pos].iter().collect();
                    self.pos += 2; // Skip }}
                    
                    // Parse content: name::arg1::arg2 or name:arg1
                    let (name, args_str) = if let Some(idx) = content.find("::") {
                        let (n, a) = content.split_at(idx);
                        (n, &a[2..]) // Skip ::
                    } else if let Some(idx) = content.find(':') {
                        let (n, a) = content.split_at(idx);
                        (n, &a[1..]) // Skip :
                    } else {
                        (content.as_str(), "")
                    };

                    // Split args? Not yet. Keep raw because args might contain nested macros.
                    // Actually, if we want nested execution, we should parse args recursively later during evaluation.
                    // But for AST, we store them.
                    
                    // ST splits args by :: or , depending on macro.
                    // Let's store raw args.
                    
                    return Some(Node::Macro {
                        name: name.trim().to_string(),
                        args: vec![args_str.to_string()], // Placeholder logic
                        original: format!("{{{{{}}}}}", content),
                    });
                }
                self.pos += 2;
            } else {
                self.pos += 1;
            }
        }
        
        // Unclosed macro, treat as text
        self.pos = start; // Backtrack? No, consume rest as text
        // Actually, better to fail or return text.
        None
    }
}

fn is_scoped_if(tag: &str) -> bool {
    let t = tag.trim();
    if t == "if" || t == "#if"
       || t.starts_with("if ") || t.starts_with("if\t") || t.starts_with("if\n") || t.starts_with("if{") || t.starts_with("if(")
       || t.starts_with("#if ") || t.starts_with("#if\t") || t.starts_with("#if\n") || t.starts_with("#if{") || t.starts_with("#if(") {
        return true;
    }
    if t.starts_with("if:") || t.starts_with("if::") || t.starts_with("#if:") || t.starts_with("#if::") {
        let after_prefix = if let Some(rest) = t.strip_prefix("#if") { rest } else { t.strip_prefix("if").unwrap() };
        let after_colon = after_prefix.trim_start_matches(':');
        return !after_colon.contains(':');
    }
    false
}

fn is_closing_if(tag: &str) -> bool {
    let t = tag.trim();
    t == "/if" || t == "/ if" || t == "endif" || t == "/#if" || t == "/ #if"
}

fn is_else_tag(tag: &str) -> bool {
    let t = tag.trim();
    t == "else" || t.starts_with("else ") || t.starts_with("else\t") || t.starts_with("else\n")
}
