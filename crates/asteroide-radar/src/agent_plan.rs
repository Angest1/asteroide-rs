//! Steps of the plan that an agent already wrote in its own trace. AsteroIDE never asks for one:
//! an agent without a plan simply has no steps. Kept in memory only.

use asteroide_domain::security::{is_denied_credential_path, redact_secrets};
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::fs::File;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use crate::parsers::{now_ms, parse_ts_ms};
use crate::scanner::{file_meta_len_mtime, file_stem, find_recent_files, ProviderRoots};

const LOOKBACK_MS: i64 = 6 * 3_600_000;
const MAX_FILES: usize = 60;
/// A plan older than this part of a trace is not looked for.
const TAIL_BYTES: u64 = 24 * 1024 * 1024;
const MAX_STEPS: usize = 60;
const MAX_TEXT: usize = 120;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StepState {
    Pending,
    InProgress,
    Completed,
}

impl StepState {
    fn parse(raw: Option<&str>) -> Self {
        match raw {
            Some("completed" | "done") => Self::Completed,
            Some("in_progress") => Self::InProgress,
            _ => Self::Pending,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanStep {
    pub text: String,
    pub state: StepState,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPlan {
    pub session_id: String,
    pub steps: Vec<PlanStep>,
    pub done: usize,
    pub updated_at_ms: i64,
    /// Average pace of the finished steps applied to the rest: a rough guide, never a promise.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub eta_ms: Option<i64>,
}

#[derive(Debug, Default, Clone)]
struct Plan {
    steps: Vec<PlanStep>,
    /// Number that `TaskCreate` gives to each step.
    ids: Vec<u64>,
    started_ms: i64,
    /// When each step seen finishing did so.
    finished_ms: Vec<i64>,
    updated_ms: i64,
}

fn step(text: Option<&Value>, state: Option<&Value>) -> Option<PlanStep> {
    let text = text?.as_str()?.split_whitespace().collect::<Vec<_>>();
    let text = redact_secrets(&text.join(" "));
    if text.is_empty() {
        return None;
    }
    let short: String = text.chars().take(MAX_TEXT).collect();
    Some(PlanStep {
        text: if short.len() < text.len() {
            format!("{}…", short.trim_end())
        } else {
            short
        },
        state: StepState::parse(state.and_then(Value::as_str)),
    })
}

impl Plan {
    fn done(&self) -> usize {
        self.steps
            .iter()
            .filter(|s| s.state == StepState::Completed)
            .count()
    }

    fn replace(&mut self, steps: Vec<PlanStep>, ts: i64) {
        // The same work with its states changed keeps its clock; a new list starts a new one.
        let same = self
            .steps
            .iter()
            .filter(|old| steps.iter().any(|new| new.text == old.text))
            .count();
        if same * 2 < self.steps.len().max(1) {
            *self = Self {
                started_ms: ts,
                ..Self::default()
            };
            self.steps = steps;
        } else {
            let before = self.done();
            self.steps = steps;
            self.finished(before, ts);
        }
    }

    fn finished(&mut self, before: usize, ts: i64) {
        for _ in before..self.done() {
            self.finished_ms.push(ts);
        }
    }

    /// Changes of a plan by position, as `update_plan` sends them.
    fn advance(&mut self, input: &Value, ts: i64) {
        let before = self.done();
        let mut set = |index: Option<u64>, state: StepState| {
            let index = index.and_then(|n| usize::try_from(n).ok()?.checked_sub(1));
            if let Some(step) = index.and_then(|i| self.steps.get_mut(i)) {
                step.state = state;
            }
        };
        for n in input
            .get("done")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            set(n.as_u64(), StepState::Completed);
        }
        set(
            input.get("start").and_then(Value::as_u64),
            StepState::InProgress,
        );
        if input.get("advance").and_then(Value::as_bool) == Some(true) {
            for s in &mut self.steps {
                if s.state == StepState::InProgress {
                    s.state = StepState::Completed;
                }
            }
            if let Some(next) = self
                .steps
                .iter_mut()
                .find(|s| s.state == StepState::Pending)
            {
                next.state = StepState::InProgress;
            }
        }
        self.finished(before, ts);
    }

    /// Apply one call of a planning tool. Returns `false` for any other tool.
    fn apply(&mut self, tool: &str, input: &Value, ts: i64) -> bool {
        let list = |key: &str, text: &str| {
            input.get(key).and_then(Value::as_array).map(|items| {
                items
                    .iter()
                    .take(MAX_STEPS)
                    .filter_map(|i| step(i.get(text), i.get("status")))
                    .collect::<Vec<_>>()
            })
        };
        // Tools of a connector are called `mcp__<server>__<tool>`.
        match tool.rsplit("__").next().unwrap_or(tool) {
            "TodoWrite" => match list("todos", "content") {
                Some(steps) => self.replace(steps, ts),
                None => return false,
            },
            "update_plan" => match list("items", "content").or_else(|| list("plan", "step")) {
                Some(steps) => self.replace(steps, ts),
                None => self.advance(input, ts),
            },
            "TaskCreate" => {
                let Some(new) = step(input.get("subject"), None) else {
                    return false;
                };
                // Everything was finished: this is other work.
                if !self.steps.is_empty() && self.done() == self.steps.len() {
                    let next = self.ids.last().copied().unwrap_or(0);
                    *self = Self::default();
                    self.ids.push(next + 1);
                } else {
                    self.ids.push(self.ids.last().map_or(1, |id| id + 1));
                }
                if self.steps.is_empty() {
                    self.started_ms = ts;
                }
                self.steps.push(new);
            }
            "TaskUpdate" => {
                let id = input
                    .get("taskId")
                    .and_then(|v| v.as_u64().or_else(|| v.as_str()?.parse().ok()));
                let Some(at) = self.ids.iter().position(|known| Some(*known) == id) else {
                    return false;
                };
                let state = input.get("status").and_then(Value::as_str);
                if state == Some("deleted") {
                    self.ids.remove(at);
                    self.steps.remove(at);
                } else if state.is_some() {
                    let before = self.done();
                    self.steps[at].state = StepState::parse(state);
                    self.finished(before, ts);
                }
            }
            _ => return false,
        }
        self.updated_ms = ts;
        true
    }

    fn eta_ms(&self, now: i64) -> Option<i64> {
        let left = self.steps.len() - self.done();
        let last = *self.finished_ms.last()?;
        if self.finished_ms.len() < 2 || left == 0 || last <= self.started_ms {
            return None;
        }
        let pace = (last - self.started_ms) / self.finished_ms.len() as i64;
        // A step that already takes longer than the average says nothing about the end.
        Some(pace * left as i64 - (now - last)).filter(|eta| *eta > 0)
    }
}

/// `(session, tool, input, time)` of every planning call in one line of a trace.
fn calls(line: &str, file_session: &str, is_codex: bool) -> Vec<(String, String, Value, i64)> {
    const NAMES: [&str; 4] = [
        "update_plan\"",
        "TodoWrite\"",
        "TaskCreate\"",
        "TaskUpdate\"",
    ];
    if !NAMES.iter().any(|name| line.contains(name)) {
        return Vec::new();
    }
    let Ok(val) = serde_json::from_str::<Value>(line) else {
        return Vec::new();
    };
    let ts = parse_ts_ms(val.get("timestamp"), 0);
    let text = |v: &Value, key: &str| v.get(key).and_then(Value::as_str).map(str::to_string);
    if is_codex {
        let call = val.get("payload").and_then(|p| {
            (p.get("type")?.as_str()? == "function_call").then_some(())?;
            let input = serde_json::from_str(p.get("arguments")?.as_str()?).ok()?;
            Some((format!("codex:{file_session}"), text(p, "name")?, input, ts))
        });
        return call.into_iter().collect();
    }
    if val.get("type").and_then(Value::as_str) != Some("assistant") {
        return Vec::new();
    }
    let root = text(&val, "sessionId").unwrap_or_else(|| file_session.to_string());
    let session = match text(&val, "agentId")
        .filter(|_| val.get("isSidechain").and_then(Value::as_bool) == Some(true))
    {
        Some(agent) => format!("claude:{root}:{agent}"),
        None => format!("claude:{root}"),
    };
    val.pointer("/message/content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|part| part.get("type").and_then(Value::as_str) == Some("tool_use"))
        .filter_map(|part| {
            Some((
                session.clone(),
                text(part, "name")?,
                part.get("input")?.clone(),
                ts,
            ))
        })
        .collect()
}

pub struct PlanReader {
    claude: PathBuf,
    codex: PathBuf,
    offsets: HashMap<PathBuf, u64>,
    plans: BTreeMap<String, Plan>,
}

impl PlanReader {
    pub fn new(roots: &ProviderRoots) -> Self {
        Self {
            claude: roots.claude_projects.clone(),
            codex: roots.codex_sessions.clone(),
            offsets: HashMap::new(),
            plans: BTreeMap::new(),
        }
    }

    /// Read what was added since the last time and return the plans of recent agents.
    pub fn refresh(&mut self) -> Vec<AgentPlan> {
        let now = now_ms();
        let cutoff = now - LOOKBACK_MS;
        for (root, depth, is_codex) in [
            (self.claude.clone(), 6, false),
            (self.codex.clone(), 4, true),
        ] {
            for path in find_recent_files(&root, ".jsonl", depth, cutoff, MAX_FILES) {
                let _ = self.read(&path, is_codex);
            }
        }
        self.plans.retain(|_, plan| plan.updated_ms >= cutoff);
        self.plans
            .iter()
            .filter(|(_, plan)| !plan.steps.is_empty())
            .map(|(id, plan)| AgentPlan {
                session_id: id.clone(),
                steps: plan.steps.clone(),
                done: plan.done(),
                updated_at_ms: plan.updated_ms,
                eta_ms: plan.eta_ms(now),
            })
            .collect()
    }

    fn read(&mut self, path: &Path, is_codex: bool) -> std::io::Result<()> {
        let Some((len, _)) = file_meta_len_mtime(path).filter(|_| !is_denied_credential_path(path))
        else {
            return Ok(());
        };
        let known = self.offsets.get(path).copied().filter(|o| *o <= len);
        if known == Some(len) {
            return Ok(());
        }
        let mut offset = known.unwrap_or_else(|| len.saturating_sub(TAIL_BYTES));
        let mut file = File::open(path)?;
        file.seek(SeekFrom::Start(offset))?;
        let mut reader = BufReader::with_capacity(256 * 1024, file);
        let session = file_stem(path, "session");
        let mut buf = Vec::new();
        loop {
            buf.clear();
            let read = reader.read_until(b'\n', &mut buf)?;
            if read == 0 || buf.last() != Some(&b'\n') {
                break;
            }
            offset += read as u64;
            for (id, tool, input, ts) in calls(&String::from_utf8_lossy(&buf), &session, is_codex) {
                self.plans.entry(id).or_default().apply(&tool, &input, ts);
            }
        }
        self.offsets.insert(path.to_path_buf(), offset);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;
    use tempfile::tempdir;

    const MIN: i64 = 60_000;

    fn states(plan: &Plan) -> String {
        plan.steps
            .iter()
            .map(|s| match s.state {
                StepState::Pending => '.',
                StepState::InProgress => '>',
                StepState::Completed => 'x',
            })
            .collect()
    }

    fn items(raw: &[(&str, &str)]) -> Value {
        json!({ "items": raw.iter().map(|(c, s)| json!({ "content": c, "status": s })).collect::<Vec<_>>() })
    }

    #[test]
    fn follows_a_plan_that_moves_by_position() {
        let mut plan = Plan::default();
        let tool = "mcp__ccd_turn__update_plan";
        let list = [
            ("a", "in_progress"),
            ("b", "pending"),
            ("c", "pending"),
            ("d", "pending"),
        ];
        assert!(plan.apply(tool, &items(&list), 0));
        plan.apply(tool, &json!({ "advance": true }), 10 * MIN);
        assert_eq!(states(&plan), "x>..");
        assert_eq!(plan.eta_ms(12 * MIN), None);
        plan.apply(tool, &json!({ "done": [2, 99], "start": 4 }), 20 * MIN);
        assert_eq!(states(&plan), "xx.>");
        // Ten minutes for each step, two left, five minutes already gone.
        assert_eq!(plan.eta_ms(25 * MIN), Some(15 * MIN));
        assert_eq!(plan.eta_ms(50 * MIN), None);
    }

    #[test]
    fn there_is_no_time_left_before_two_finished_steps() {
        let mut plan = Plan::default();
        plan.apply(
            "TodoWrite",
            &json!({ "todos": [
            { "content": "a", "status": "completed" }, { "content": "b", "status": "pending" }
        ] }),
            0,
        );
        // Finished before the plan was seen: its duration is unknown.
        assert_eq!((plan.done(), plan.eta_ms(MIN)), (1, None));
    }

    #[test]
    fn a_new_list_starts_again_and_the_same_list_keeps_its_clock() {
        let mut plan = Plan::default();
        plan.apply(
            "update_plan",
            &json!({ "plan": [
            { "step": "a", "status": "in_progress" }, { "step": "b", "status": "pending" }] }),
            MIN,
        );
        plan.apply(
            "update_plan",
            &json!({ "plan": [
            { "step": "a", "status": "completed" }, { "step": "b", "status": "in_progress" }] }),
            3 * MIN,
        );
        assert_eq!(
            (plan.started_ms, plan.finished_ms.as_slice()),
            (MIN, [3 * MIN].as_slice())
        );
        plan.apply("update_plan", &items(&[("z", "pending")]), 9 * MIN);
        assert_eq!((plan.started_ms, plan.finished_ms.len()), (9 * MIN, 0));
    }

    #[test]
    fn tasks_are_followed_by_their_number() {
        let mut plan = Plan::default();
        for name in ["a", "b", "c"] {
            plan.apply("TaskCreate", &json!({ "subject": name }), 0);
        }
        plan.apply(
            "TaskUpdate",
            &json!({ "taskId": "2", "status": "completed" }),
            MIN,
        );
        plan.apply(
            "TaskUpdate",
            &json!({ "taskId": "1", "status": "deleted" }),
            MIN,
        );
        plan.apply(
            "TaskUpdate",
            &json!({ "taskId": "3", "status": "in_progress" }),
            MIN,
        );
        assert_eq!(states(&plan), "x>");
        assert!(!plan.apply(
            "TaskUpdate",
            &json!({ "taskId": "9", "status": "completed" }),
            MIN
        ));
        assert!(!plan.apply("Bash", &json!({ "command": "x" }), MIN));
    }

    #[test]
    fn step_text_is_one_short_line_without_secrets() {
        let secret = format!("use sk-ant-api03-{}\n now", "a".repeat(60));
        let clean = step(Some(&json!(secret)), None).unwrap();
        assert!(!clean.text.contains("aaaaaaaaaa") && !clean.text.contains('\n'));
        let long = step(Some(&json!("é".repeat(400))), None).unwrap();
        assert_eq!(long.text.chars().count(), MAX_TEXT + 1);
    }

    #[test]
    fn reads_both_providers_and_only_what_was_added() {
        let dir = tempdir().unwrap();
        let roots = ProviderRoots {
            claude_projects: dir.path().join("claude"),
            codex_sessions: dir.path().join("codex"),
            ..Default::default()
        };
        std::fs::create_dir_all(roots.claude_projects.join("p")).unwrap();
        std::fs::create_dir_all(&roots.codex_sessions).unwrap();
        let now = now_ms();
        let claude = |input: Value, agent: Option<&str>| {
            let mut line = json!({
                "type": "assistant", "sessionId": "s1", "timestamp": now,
                "message": { "content": [
                    { "type": "text", "text": "x" },
                    { "type": "tool_use", "name": "TodoWrite", "input": input }] }
            });
            if let Some(agent) = agent {
                line["agentId"] = json!(agent);
                line["isSidechain"] = json!(true);
            }
            format!("{line}\n")
        };
        let todo = |state: &str| json!({ "todos": [{ "content": "a", "status": state }] });
        let trace = roots.claude_projects.join("p").join("s1.jsonl");
        std::fs::write(
            &trace,
            claude(todo("pending"), None) + &claude(todo("pending"), Some("k")),
        )
        .unwrap();
        let args = json!({ "plan": [{ "step": "c", "status": "completed" }] }).to_string();
        let codex = json!({ "timestamp": now, "type": "response_item", "payload": {
            "type": "function_call", "name": "update_plan", "arguments": args } });
        std::fs::write(roots.codex_sessions.join("r1.jsonl"), format!("{codex}\n")).unwrap();

        let mut reader = PlanReader::new(&roots);
        let seen = |plans: Vec<AgentPlan>| {
            plans
                .into_iter()
                .map(|p| (p.session_id, p.done))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            seen(reader.refresh()),
            [
                ("claude:s1".to_string(), 0),
                ("claude:s1:k".into(), 0),
                ("codex:r1".into(), 1)
            ]
        );
        std::fs::OpenOptions::new()
            .append(true)
            .open(&trace)
            .unwrap()
            .write_all(claude(todo("completed"), None).as_bytes())
            .unwrap();
        assert_eq!(seen(reader.refresh())[0], ("claude:s1".to_string(), 1));
    }
}
