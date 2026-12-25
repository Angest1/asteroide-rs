use asteroide_domain::config::{AgentId, GateConfig, GateMode, OrchestratorConfig, Role};
use once_cell::sync::Lazy;
use regex::Regex;

use crate::config_manager::ConfigManager;
use crate::error::OrchestratorResult;

#[derive(Debug, Clone)]
pub struct ChatCommandOutcome {
    pub message: String,
    pub config: OrchestratorConfig,
}

static PRESET_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)^(?:usa|pon|activa)\s+(?:el\s+)?(?:pipeline|flujo)\s+(directo|direct|estandar|estándar|standard|planificado|planned|completo|full)\.?$")
        .expect("regex")
});
static DISABLE_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(
        r"(?i)^(?:desactiva|deshabilita)\s+(claude|codex|gemini|opencode|cursor|copilot)\.?$",
    )
    .expect("regex")
});
static ENABLE_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)^(?:activa|habilita)\s+(claude|codex|gemini|opencode|cursor|copilot)\.?$")
        .expect("regex")
});
static ASSIGN_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)^pon\s+(claude|codex|gemini|opencode|cursor|copilot)\s+como\s+(planner|critic|reconciler|implementer|reviewer|security)\.?$")
        .expect("regex")
});
static BYPASS_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)^bypassea\s+(?:human\s+approval|aprobaci[oó]n\s+humana)\s+(?:para|de)\s+([a-z0-9-]+)\.?$")
        .expect("regex")
});

/// Try to parse and apply a natural-language chat configuration command (Spanish/English).
pub fn try_apply_chat_command(
    input: &str,
    config_mgr: &ConfigManager,
) -> OrchestratorResult<Option<ChatCommandOutcome>> {
    let trimmed = input.trim();

    if let Some(caps) = PRESET_RE.captures(trimmed) {
        let raw = caps[1].to_ascii_lowercase();
        let preset = match raw.as_str() {
            "directo" | "direct" => "direct",
            "estandar" | "estándar" | "standard" => "standard",
            "planificado" | "planned" => "planned",
            _ => "full",
        };
        let cfg = config_mgr.set_pipeline_preset(preset)?;
        let active: Vec<&str> = cfg
            .pipeline
            .iter()
            .filter(|s| s.enabled)
            .map(|s| s.id.as_str())
            .collect();
        return Ok(Some(ChatCommandOutcome {
            message: format!(
                "Pipeline '{}' activo desde la próxima tarea: {}.",
                preset,
                active.join(" → ")
            ),
            config: cfg,
        }));
    }

    if let Some(caps) = DISABLE_RE.captures(trimmed) {
        if let Some(agent) = AgentId::parse_loose(&caps[1]) {
            let cfg = config_mgr.set_agent_enabled(agent, false)?;
            return Ok(Some(ChatCommandOutcome {
                message: format!("{} quedó desactivado en la configuración.", agent.as_str()),
                config: cfg,
            }));
        }
    }

    if let Some(caps) = ENABLE_RE.captures(trimmed) {
        if let Some(agent) = AgentId::parse_loose(&caps[1]) {
            let cfg = config_mgr.set_agent_enabled(agent, true)?;
            return Ok(Some(ChatCommandOutcome {
                message: format!("{} quedó activado en la configuración.", agent.as_str()),
                config: cfg,
            }));
        }
    }

    if let Some(caps) = ASSIGN_RE.captures(trimmed) {
        if let Some(agent) = AgentId::parse_loose(&caps[1]) {
            let role = match caps[2].to_ascii_lowercase().as_str() {
                "planner" => Role::Planner,
                "critic" => Role::Critic,
                "reconciler" => Role::Reconciler,
                "implementer" => Role::Implementer,
                "reviewer" => Role::Reviewer,
                _ => Role::Security,
            };
            let current = config_mgr.get();
            let profile_id = current
                .profiles
                .iter()
                .find(|(_, p)| p.agent == agent)
                .map(|(id, _)| id.clone());
            if let Some(pid) = profile_id {
                let cfg = config_mgr.set_role_profile(role, &pid)?;
                return Ok(Some(ChatCommandOutcome {
                    message: format!("{} quedó asignado al rol {:?}.", agent.as_str(), role),
                    config: cfg,
                }));
            }
        }
    }

    if let Some(caps) = BYPASS_RE.captures(trimmed) {
        let stage_id = caps[1].to_ascii_lowercase();
        let current = config_mgr.get();
        if let Some(stage) = current.pipeline.iter().find(|s| s.id == stage_id) {
            let mut next_gate: GateConfig = stage.gate.clone();
            next_gate.human = GateMode::Bypass;
            let cfg = config_mgr.update_gate(&stage_id, next_gate)?;
            return Ok(Some(ChatCommandOutcome {
                message: format!(
                    "Human approval para '{}' configurado en bypass. Los permisos del harness nativo siguen independientes.",
                    stage_id
                ),
                config: cfg,
            }));
        }
    }

    Ok(None)
}
