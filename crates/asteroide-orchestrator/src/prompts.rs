use asteroide_domain::config::{Role, StageConfig};
use asteroide_domain::consensus::{ConsensusDocument, Verdict};
use once_cell::sync::Lazy;
use regex::Regex;

static VERDICT_BLOCK_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?s)```verdict\s*(\{.*?\})\s*```").expect("regex"));
static CONSENSUS_BLOCK_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?s)```consensus\s*(\{.*?\})\s*```").expect("regex"));

pub fn compose_stage_prompt(
    stage: &StageConfig,
    user_prompt: &str,
    prior_context: &str,
    auto_approve: bool,
    custom_prompt: Option<&str>,
) -> String {
    let role_instruction = custom_prompt.unwrap_or(match stage.role {
        Role::Planner => "Produce a concise, actionable implementation plan with affected files, acceptance criteria, risks, tests, and rollback strategy.",
        Role::Critic => "Critique the current plan concisely. Emit a ```verdict JSON block with verdict ('pass'|'needs_fixes') and concrete findings.",
        Role::Reconciler => "Reconcile proposals and critiques into one consensus plan. Emit a ```consensus JSON block.",
        Role::Implementer => "Implement the approved plan cleanly with minimal diffs and verify with real tests.",
        Role::Reviewer => "Review the changes for correctness, edge cases, and regressions. Emit a ```verdict JSON block.",
        Role::Security => "Audit trust boundaries, input validation, path containment, secrets, and authz. Emit a ```verdict JSON block.",
        Role::Auditor => "Audit architecture boundaries and invariants. Emit a ```verdict JSON block.",
        Role::UnitTests => "Write honest fail-to-pass unit and integration tests and verify them. Emit a ```verdict JSON block.",
        Role::Debugger => "Diagnose failing checks via root-cause analysis and apply the minimal fix.",
    });

    let perm_note = if auto_approve {
        "Permissions: Full tool permissions are explicitly enabled by the user for this harness."
    } else {
        "Permissions: Native harness approval controls remain active; never bypass approvals."
    };

    let mut out = format!(
        "[ROLE: {} | STAGE: {}]\n{}\n{}\nStyle: FWFT concise — return the deliverable plus required machine-readable blocks, no narration.\n\n## User Request\n{}\n",
        stage.role.as_str(),
        stage.id,
        role_instruction,
        perm_note,
        user_prompt
    );
    if !prior_context.trim().is_empty() {
        out.push_str("\n## Prior Stage Context\n");
        out.push_str(prior_context);
        out.push('\n');
    }
    out
}

pub fn extract_verdict(text: &str) -> Option<Verdict> {
    let caps = VERDICT_BLOCK_RE.captures(text)?;
    serde_json::from_str::<Verdict>(&caps[1]).ok()
}

pub fn extract_consensus(text: &str) -> Option<ConsensusDocument> {
    let caps = CONSENSUS_BLOCK_RE.captures(text)?;
    serde_json::from_str::<ConsensusDocument>(&caps[1]).ok()
}
