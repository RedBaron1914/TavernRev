use std::collections::HashMap;
use super::ast::Node;
use super::parser::Parser;
use rand::seq::SliceRandom;
use rand::Rng;
use chrono::Local;
use async_recursion::async_recursion;
use tokio::time::{sleep, Duration};

pub struct ScriptContext {
    pub vars: HashMap<String, String>,
    pub globals: HashMap<String, String>,
    pub char_name: String,
    pub user_name: String,
}

pub struct Evaluator {
    context: ScriptContext,
}

impl Evaluator {
    pub fn new(context: ScriptContext) -> Self {
        Self { context }
    }

    #[async_recursion]
    pub async fn evaluate(&mut self, text: &str) -> String {
        let mut parser = Parser::new(text);
        let nodes = parser.parse();
        self.execute_nodes(nodes).await
    }

    pub fn get_vars(&self) -> HashMap<String, String> {
        self.context.vars.clone()
    }

    pub fn set_var(&mut self, key: &str, value: &str) {
        self.context.vars.insert(key.to_string(), value.to_string());
    }

    pub fn get_globals(&self) -> HashMap<String, String> { self.context.globals.clone() }
    pub fn set_global(&mut self, key: &str, value: &str) { self.context.globals.insert(key.to_string(), value.to_string()); }

    #[async_recursion]
    async fn execute_nodes(&mut self, nodes: Vec<Node>) -> String {
        let mut output = String::new();
        for node in nodes {
            match node {
                Node::Text(t) => output.push_str(&t),
                Node::Macro { name, args, original } => {
                    output.push_str(&self.execute_macro(&name, &args, &original).await);
                },
                Node::IfBlock { condition, then_body, else_body, preserve_whitespace } => {
                    let is_true = self.evaluate_condition(&condition).await;
                    let selected_nodes = if is_true {
                        Some(then_body)
                    } else {
                        else_body
                    };

                    if let Some(nodes_to_run) = selected_nodes {
                        let evaluated = self.execute_nodes(nodes_to_run).await;
                        let final_text = if preserve_whitespace {
                            evaluated
                        } else {
                            trim_scoped_content(&evaluated)
                        };
                        output.push_str(&final_text);
                    }
                },
                _ => {}
            }
        }
        output
    }

    #[async_recursion]
    pub async fn evaluate_condition(&mut self, raw_cond: &str) -> bool {
        let trimmed = raw_cond.trim();
        if trimmed.is_empty() {
            return false;
        }

        // Check compound || (logical OR)
        if trimmed.contains("||") {
            let parts: Vec<&str> = trimmed.split("||").collect();
            for part in parts {
                if self.evaluate_condition(part).await {
                    return true;
                }
            }
            return false;
        }

        // Check compound && (logical AND)
        if trimmed.contains("&&") {
            let parts: Vec<&str> = trimmed.split("&&").collect();
            for part in parts {
                if !self.evaluate_condition(part).await {
                    return false;
                }
            }
            return true;
        }

        // Check inversion !
        let (inverted, cond_body) = if let Some(rest) = trimmed.strip_prefix('!') {
            (true, rest.trim())
        } else {
            (false, trimmed)
        };

        // Evaluate inner macros first (e.g. {{getvar::x}} === 5 or {{gt:10:5}})
        let resolved = self.evaluate(cond_body).await;
        let res_trimmed = resolved.trim();

        let raw_result = self.eval_single_condition(res_trimmed);
        if inverted {
            !raw_result
        } else {
            raw_result
        }
    }

    fn resolve_term<'a>(&'a self, term: &'a str) -> std::borrow::Cow<'a, str> {
        let unq = unquote(term);
        if let Some(var_name) = unq.strip_prefix('.') {
            if let Some(val) = self.context.vars.get(var_name.trim()) {
                return std::borrow::Cow::Borrowed(val.as_str());
            }
            return std::borrow::Cow::Borrowed("");
        }
        if let Some(var_name) = unq.strip_prefix('$') {
            if let Some(val) = self.context.globals.get(var_name.trim()) {
                return std::borrow::Cow::Borrowed(val.as_str());
            }
            return std::borrow::Cow::Borrowed("");
        }
        std::borrow::Cow::Borrowed(unq)
    }

    fn eval_single_condition(&self, cond: &str) -> bool {
        let cond = cond.trim();
        if cond.is_empty() {
            return false;
        }

        // Check comparison operators in order of precedence:
        // ===, !==, ==, !=, >=, <=, >, <
        let operators = ["===", "!==", "==", "!=", ">=", "<=", ">", "<"];
        for op in operators {
            if let Some(idx) = cond.find(op) {
                let raw_lhs = cond[..idx].trim();
                let raw_rhs = cond[idx + op.len()..].trim();
                let lhs = self.resolve_term(raw_lhs);
                let rhs = self.resolve_term(raw_rhs);

                // Try numeric comparison first
                if let (Ok(n1), Ok(n2)) = (lhs.parse::<f64>(), rhs.parse::<f64>()) {
                    let eps = 1e-9;
                    return match op {
                        "===" | "==" => (n1 - n2).abs() < eps,
                        "!==" | "!=" => (n1 - n2).abs() >= eps,
                        ">" => n1 > n2,
                        ">=" => n1 >= n2 || (n1 - n2).abs() < eps,
                        "<" => n1 < n2,
                        "<=" => n1 <= n2 || (n1 - n2).abs() < eps,
                        _ => false,
                    };
                }

                // Fallback to string comparison
                return match op {
                    "===" | "==" => lhs == rhs,
                    "!==" | "!=" => lhs != rhs,
                    ">" => lhs > rhs,
                    ">=" => lhs >= rhs,
                    "<" => lhs < rhs,
                    "<=" => lhs <= rhs,
                    _ => false,
                };
            }
        }

        // Shorthand .varName (local var)
        if let Some(var_name) = cond.strip_prefix('.') {
            if let Some(val) = self.context.vars.get(var_name.trim()) {
                return !val.is_empty() && !is_false_boolean(val);
            }
            return false;
        }

        // Shorthand $varName (global var)
        if let Some(var_name) = cond.strip_prefix('$') {
            if let Some(val) = self.context.globals.get(var_name.trim()) {
                return !val.is_empty() && !is_false_boolean(val);
            }
            return false;
        }

        // Plain identifier or registered macro lookup without braces
        if let Some(val) = self.context.vars.get(cond) {
            return !val.is_empty() && !is_false_boolean(val);
        }
        if let Some(val) = self.context.globals.get(cond) {
            return !val.is_empty() && !is_false_boolean(val);
        }
        if cond.eq_ignore_ascii_case("char") {
            return !self.context.char_name.is_empty();
        }
        if cond.eq_ignore_ascii_case("user") {
            return !self.context.user_name.is_empty();
        }

        // Otherwise check truthy/falsy of literal string
        !cond.is_empty() && !is_false_boolean(cond)
    }

    #[async_recursion]
    async fn execute_macro(&mut self, name: &str, raw_args: &[String], original: &str) -> String {
        // Recursively evaluate the argument string first
        let arg_content = raw_args.first().map(|s| s.as_str()).unwrap_or("");
        let eval_args = self.evaluate(arg_content).await;
        
        let args: Vec<&str> = if eval_args.contains("::") {
            eval_args.split("::").collect()
        } else if eval_args.contains(',') {
            eval_args.split(',').collect()
        } else {
            eval_args.split(':').collect()
        };

        match name.to_lowercase().as_str() {
            "wait" | "delay" | "sleep" => {
                let duration_sec = args.first().and_then(|s| s.trim().parse::<f64>().ok()).unwrap_or(1.0);
                let ms = (duration_sec * 1000.0) as u64;
                sleep(Duration::from_millis(ms)).await;
                String::new()
            },
            "setvar" => {
                if args.len() >= 2 {
                    let key = args[0].trim().to_string();
                    let val = args[1..].join("::"); // Handle value with ::
                    self.context.vars.insert(key, val);
                }
                String::new()
            },
            "getvar" => {
                if let Some(key) = args.first() {
                    self.context.vars.get(key.trim()).cloned().unwrap_or_default()
                } else {
                    String::new()
                }
            },
            "setglobalvar" => {
                if args.len() >= 2 {
                    let key = args[0].trim().to_string();
                    let val = args[1..].join("::");
                    self.context.globals.insert(key, val);
                }
                String::new()
            },
            "getglobalvar" => {
                if let Some(key) = args.first() {
                    self.context.globals.get(key.trim()).cloned().unwrap_or_default()
                } else {
                    String::new()
                }
            },
            "random" | "pick" => {
                let mut rng = rand::thread_rng();
                args.choose(&mut rng).unwrap_or(&"").trim().to_string()
            },
            "roll" => {
                let formula = args.first().unwrap_or(&"1d20").trim();
                let re = regex::Regex::new(r"(\d+)?d(\d+)(?:\+(\d+))?").unwrap();
                let mut rng = rand::thread_rng();
                if let Some(caps) = re.captures(formula) {
                    let count: u32 = caps.get(1).map_or(1, |m| m.as_str().parse().unwrap_or(1));
                    let sides: u32 = caps[2].parse().unwrap_or(20);
                    let bonus: u32 = caps.get(3).map_or(0, |m| m.as_str().parse().unwrap_or(0));
                    
                    if sides == 0 { "0".to_string() } else {
                        let mut total = 0;
                        for _ in 0..count {
                            total += rng.gen_range(1..=sides);
                        }
                        (total + bonus).to_string()
                    }
                } else {
                    "0".to_string()
                }
            },
            "add" | "sum" => args.iter().filter_map(|s| s.trim().parse::<f64>().ok()).sum::<f64>().to_string(),
            "sub" => {
                if let Some(first) = args.first().and_then(|s| s.trim().parse::<f64>().ok()) {
                    let rest: f64 = args.iter().skip(1).filter_map(|s| s.trim().parse::<f64>().ok()).sum();
                    (first - rest).to_string()
                } else { "0".to_string() }
            },
            "mul" => args.iter().filter_map(|s| s.trim().parse::<f64>().ok()).product::<f64>().to_string(),
            "div" => {
                if let Some(first) = args.first().and_then(|s| s.trim().parse::<f64>().ok()) {
                    let second = args.get(1).and_then(|s| s.trim().parse::<f64>().ok()).unwrap_or(1.0);
                    if second != 0.0 { (first / second).to_string() } else { "0".to_string() }
                } else { "0".to_string() }
            },
            "gt" => {
                let a = args.first().and_then(|s| s.trim().parse::<f64>().ok()).unwrap_or(0.0);
                let b = args.get(1).and_then(|s| s.trim().parse::<f64>().ok()).unwrap_or(0.0);
                if a > b { "true".to_string() } else { "".to_string() }
            },
            "lt" => {
                let a = args.first().and_then(|s| s.trim().parse::<f64>().ok()).unwrap_or(0.0);
                let b = args.get(1).and_then(|s| s.trim().parse::<f64>().ok()).unwrap_or(0.0);
                if a < b { "true".to_string() } else { "".to_string() }
            },
            "gte" => {
                let a = args.first().and_then(|s| s.trim().parse::<f64>().ok()).unwrap_or(0.0);
                let b = args.get(1).and_then(|s| s.trim().parse::<f64>().ok()).unwrap_or(0.0);
                if a >= b { "true".to_string() } else { "".to_string() }
            },
            "lte" => {
                let a = args.first().and_then(|s| s.trim().parse::<f64>().ok()).unwrap_or(0.0);
                let b = args.get(1).and_then(|s| s.trim().parse::<f64>().ok()).unwrap_or(0.0);
                if a <= b { "true".to_string() } else { "".to_string() }
            },
            "not" => {
                let val = args.first().map(|s| s.trim()).unwrap_or("");
                if val.is_empty() || val == "false" || val == "0" { "true".to_string() } else { "".to_string() }
            },
            "or" => {
                let a = args.first().map(|s| s.trim()).unwrap_or("");
                let b = args.get(1).map(|s| s.trim()).unwrap_or("");
                if !a.is_empty() && a != "false" && a != "0" { a.to_string() }
                else if !b.is_empty() && b != "false" && b != "0" { b.to_string() }
                else { "".to_string() }
            },
            "and" => {
                let a = args.first().map(|s| s.trim()).unwrap_or("");
                let b = args.get(1).map(|s| s.trim()).unwrap_or("");
                let a_truthy = !a.is_empty() && a != "false" && a != "0";
                let b_truthy = !b.is_empty() && b != "false" && b != "0";
                if a_truthy && b_truthy { b.to_string() } else { "".to_string() }
            },
            "incvar" => {
                if let Some(key) = args.first() {
                    let key = key.trim();
                    let current = self.context.vars.get(key).and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0);
                    let new_val = current + 1.0;
                    self.context.vars.insert(key.to_string(), new_val.to_string());
                    new_val.to_string()
                } else { "".to_string() }
            },
            "decvar" => {
                if let Some(key) = args.first() {
                    let key = key.trim();
                    let current = self.context.vars.get(key).and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0);
                    let new_val = current - 1.0;
                    self.context.vars.insert(key.to_string(), new_val.to_string());
                    new_val.to_string()
                } else { "".to_string() }
            },
            "incglobalvar" => {
                if let Some(key) = args.first() {
                    let key = key.trim();
                    let current = self.context.globals.get(key).and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0);
                    let new_val = current + 1.0;
                    self.context.globals.insert(key.to_string(), new_val.to_string());
                    new_val.to_string()
                } else { "".to_string() }
            },
            "decglobalvar" => {
                if let Some(key) = args.first() {
                    let key = key.trim();
                    let current = self.context.globals.get(key).and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0);
                    let new_val = current - 1.0;
                    self.context.globals.insert(key.to_string(), new_val.to_string());
                    new_val.to_string()
                } else { "".to_string() }
            },
            "char" => self.context.char_name.clone(),
            "user" => self.context.user_name.clone(),
            "time" => Local::now().format("%H:%M").to_string(),
            "date" => Local::now().format("%Y-%m-%d").to_string(),
            "noop" => String::new(),
            "if" => {
                if args.len() >= 2 {
                    let cond = args[0];
                    let content = args[1..].join("::");
                    if self.evaluate_condition(cond).await {
                        self.evaluate(&content).await
                    } else {
                        String::new()
                    }
                } else {
                    String::new()
                }
            },
            "else" | "/if" | "endif" => String::new(),
            "eq" | "==" => {
                let a = args.first().map(|s| s.trim()).unwrap_or("");
                let b = args.get(1).map(|s| s.trim()).unwrap_or("");
                if a == b { "true".to_string() } else { "".to_string() }
            },
            "neq" | "!=" => {
                let a = args.first().map(|s| s.trim()).unwrap_or("");
                let b = args.get(1).map(|s| s.trim()).unwrap_or("");
                if a != b { "true".to_string() } else { "".to_string() }
            },
            _ => {
                // SillyTavern variable shorthand comparison expressions: {{.var == val}}, {{.var != val}}, etc.
                if (name.starts_with('.') || name.starts_with('$')) && (name.contains("==") || name.contains("!=") || name.contains('>') || name.contains('<')) {
                    if self.eval_single_condition(name) {
                        return "true".to_string();
                    } else {
                        return "false".to_string();
                    }
                }

                // Shorthand variable read: {{.var}} or {{$var}}
                if let Some(key) = name.strip_prefix('.') {
                    if let Some(val) = self.context.vars.get(key) {
                        return val.clone();
                    }
                }
                if let Some(key) = name.strip_prefix('$') {
                    if let Some(val) = self.context.globals.get(key) {
                        return val.clone();
                    }
                }

                // Implicit Variable Lookup: {{varName}} -> value
                if let Some(val) = self.context.vars.get(name) {
                    return val.clone();
                }
                original.to_string()
            }
        }
    }
}

pub fn is_false_boolean(arg: &str) -> bool {
    let lower = arg.trim().to_lowercase();
    matches!(lower.as_str(), "off" | "false" | "0" | "0.0" | "no" | "null" | "undefined")
}

pub fn trim_scoped_content(content: &str) -> String {
    if content.is_empty() {
        return String::new();
    }

    let lines: Vec<&str> = content.split('\n').collect();

    // Find the first non-empty line to calculate base indentation
    let mut base_indent = 0;
    for line in &lines {
        if !line.trim().is_empty() {
            base_indent = line.chars().take_while(|c| *c == ' ' || *c == '\t').count();
            break;
        }
    }

    // Dedent and collect
    let mut result_lines = Vec::new();
    for line in lines {
        if line.trim().is_empty() {
            result_lines.push("");
        } else {
            let indent = line.chars().take_while(|c| *c == ' ' || *c == '\t').count();
            let to_strip = base_indent.min(indent);
            let mut char_indices = line.char_indices();
            if let Some((idx, _)) = char_indices.nth(to_strip) {
                result_lines.push(&line[idx..]);
            } else {
                result_lines.push("");
            }
        }
    }

    let joined = result_lines.join("\n");
    joined.trim().to_string()
}

fn unquote(s: &str) -> &str {
    let s = s.trim();
    if (s.starts_with('"') && s.ends_with('"')) || (s.starts_with('\'') && s.ends_with('\'')) {
        if s.len() >= 2 {
            &s[1..s.len() - 1]
        } else {
            s
        }
    } else {
        s
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn setup() -> Evaluator {
        Evaluator::new(ScriptContext {
            vars: HashMap::new(),
            globals: HashMap::new(),
            char_name: "Char".to_string(),
            user_name: "User".to_string(),
        })
    }

    #[tokio::test]
    async fn test_basic_math() {
        let mut eval = setup().await;
        assert_eq!(eval.evaluate("{{add:10:5}}").await, "15");
        assert_eq!(eval.evaluate("{{sub:10:5}}").await, "5");
    }

    #[tokio::test]
    async fn test_nested_macros() {
        let mut eval = setup().await;
        assert_eq!(eval.evaluate("{{add:1:{{add:2:3}}}}").await, "6");
    }

    #[tokio::test]
    async fn test_vars() {
        let mut eval = setup().await;
        eval.evaluate("{{setvar:hp:100}}").await;
        assert_eq!(eval.evaluate("{{getvar:hp}}").await, "100");
        assert_eq!(eval.evaluate("{{hp}}").await, "100");
    }

    #[tokio::test]
    async fn test_wait_command() {
        let mut eval = setup().await;
        let start = std::time::Instant::now();
        eval.evaluate("{{wait:0.1}}").await;
        assert!(start.elapsed().as_millis() >= 100);
    }

    #[tokio::test]
    async fn test_st_if_basic_truthy_falsy() {
        let mut eval = setup().await;
        assert_eq!(eval.evaluate("{{if 1}}yes{{else}}no{{/if}}").await, "yes");
        assert_eq!(eval.evaluate("{{if 0}}yes{{else}}no{{/if}}").await, "no");
        assert_eq!(eval.evaluate("{{if true}}yes{{else}}no{{/if}}").await, "yes");
        assert_eq!(eval.evaluate("{{if false}}yes{{else}}no{{/if}}").await, "no");
        assert_eq!(eval.evaluate("{{if off}}yes{{else}}no{{/if}}").await, "no");
        assert_eq!(eval.evaluate("{{if}}yes{{else}}no{{/if}}").await, "no");
    }

    #[tokio::test]
    async fn test_st_if_comparisons() {
        let mut eval = setup().await;
        eval.evaluate("{{setvar:wtv:5}}").await;
        // The exact user issue case: {{if {{getvar::wtv}} === 5 }} blah {{else}} dah {{/if}}
        assert_eq!(eval.evaluate("{{if {{getvar::wtv}} === 5}}blah{{else}}dah{{/if}}").await, "blah");
        assert_eq!(eval.evaluate("{{if {{getvar::wtv}} == 5}}blah{{else}}dah{{/if}}").await, "blah");
        assert_eq!(eval.evaluate("{{if {{getvar::wtv}} === 6}}blah{{else}}dah{{/if}}").await, "dah");
        assert_eq!(eval.evaluate("{{if {{getvar::wtv}} !== 6}}blah{{else}}dah{{/if}}").await, "blah");
        assert_eq!(eval.evaluate("{{if {{getvar::wtv}} > 3}}greater{{else}}lesser{{/if}}").await, "greater");
        assert_eq!(eval.evaluate("{{if {{getvar::wtv}} <= 5}}match{{else}}no{{/if}}").await, "match");
    }

    #[tokio::test]
    async fn test_st_if_variable_shorthands_and_inversion() {
        let mut eval = setup().await;
        eval.evaluate("{{setvar:met:true}}").await;
        assert_eq!(eval.evaluate("{{if .met}}Welcome back!{{else}}Who are you?{{/if}}").await, "Welcome back!");
        assert_eq!(eval.evaluate("{{if !.met}}Who are you?{{else}}Welcome back!{{/if}}").await, "Welcome back!");
        assert_eq!(eval.evaluate("{{if !.not_found}}New visitor{{else}}Known{{/if}}").await, "New visitor");
        assert_eq!(eval.evaluate("{{.met == true}}").await, "true");
        assert_eq!(eval.evaluate("{{.met == false}}").await, "false");
    }

    #[tokio::test]
    async fn test_st_if_nested() {
        let mut eval = setup().await;
        eval.evaluate("{{setvar:a:10}}").await;
        eval.evaluate("{{setvar:b:20}}").await;
        let script = "{{if {{getvar::a}} === 10}}Outer-A {{if {{getvar::b}} === 20}}Inner-B{{else}}Inner-No{{/if}}{{else}}Outer-No{{/if}}";
        assert_eq!(eval.evaluate(script).await, "Outer-A Inner-B");
    }

    #[tokio::test]
    async fn test_st_if_dedent_and_whitespace_preservation() {
        let mut eval = setup().await;
        let formatted = "{{if 1}}\n    # Title\n    Line 2\n{{/if}}";
        assert_eq!(eval.evaluate(formatted).await, "# Title\nLine 2");

        // {{#if}} flag preserves whitespace
        let verbatim = "{{#if 1}}\n    # Title\n    Line 2\n{{/if}}";
        assert_eq!(eval.evaluate(verbatim).await, "\n    # Title\n    Line 2\n");
    }

    #[tokio::test]
    async fn test_st_if_lazy_evaluation() {
        let mut eval = setup().await;
        // False branch should NOT execute the inner setvar side-effect
        eval.evaluate("{{if 0}}{{setvar:side:bad}}{{else}}{{setvar:side:good}}{{/if}}").await;
        assert_eq!(eval.evaluate("{{getvar:side}}").await, "good");
    }
}
