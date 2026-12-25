use asteroide_domain::config::AgentId;

use crate::traits::AvailableEffort;

pub struct EffortCapability {
    pub supports: bool,
    pub efforts: Vec<AvailableEffort>,
    pub free_form: bool,
}

fn ef(id: &str, name: &str) -> AvailableEffort {
    AvailableEffort {
        id: id.into(),
        name: name.into(),
        description: None,
    }
}

pub fn effort_capability(agent: AgentId) -> EffortCapability {
    match agent {
        AgentId::Claude => EffortCapability {
            supports: true,
            efforts: vec![
                ef("low", "Low"),
                ef("medium", "Medium"),
                ef("high", "High"),
                ef("xhigh", "Extra high"),
                ef("max", "Max"),
            ],
            free_form: false,
        },
        AgentId::Codex => EffortCapability {
            supports: true,
            efforts: vec![],
            free_form: false,
        },
        AgentId::Opencode => EffortCapability {
            supports: true,
            efforts: vec![],
            free_form: true,
        },
        AgentId::Gemini | AgentId::Cursor => EffortCapability {
            supports: false,
            efforts: vec![],
            free_form: false,
        },
        AgentId::Copilot => EffortCapability {
            supports: true,
            efforts: vec![
                ef("none", "None"),
                ef("minimal", "Minimal"),
                ef("low", "Low"),
                ef("medium", "Medium"),
                ef("high", "High"),
                ef("xhigh", "Extra high"),
                ef("max", "Max"),
            ],
            free_form: false,
        },
    }
}

pub fn normalize_effort(agent: AgentId, value: Option<&str>) -> Option<String> {
    let raw = value?.trim();
    if raw.is_empty() || raw.len() > 32 {
        return None;
    }
    if !raw
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        return None;
    }
    let cap = effort_capability(agent);
    if !cap.supports {
        return None;
    }
    if cap.free_form {
        return Some(raw.to_string());
    }
    let lower = raw.to_ascii_lowercase();
    if !cap.efforts.is_empty() && !cap.efforts.iter().any(|e| e.id == lower) {
        return None;
    }
    Some(lower)
}
