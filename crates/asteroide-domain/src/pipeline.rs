use std::collections::{BTreeMap, HashMap, HashSet};

use crate::config::{ProfileConfig, RiskGatesConfig, Role, StageCondition, StageConfig};
use crate::error::{DomainError, DomainResult};

pub const PIPELINE_PRESET_IDS: [&str; 4] = ["direct", "standard", "planned", "full"];

/// Validate stage IDs, profile references, dependency existence, and DAG acyclicity.
pub fn validate_pipeline(
    pipeline: &[StageConfig],
    profiles: &BTreeMap<String, ProfileConfig>,
) -> DomainResult<()> {
    let mut ids = HashSet::new();
    for stage in pipeline {
        if stage.id.is_empty()
            || stage.id.len() > 48
            || !stage
                .id
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
            || stage.id.starts_with('-')
        {
            return Err(DomainError::Pipeline(format!(
                "invalid stage id '{}'",
                stage.id
            )));
        }
        if !ids.insert(stage.id.as_str()) {
            return Err(DomainError::Pipeline(format!(
                "duplicate stage id '{}'",
                stage.id
            )));
        }
        if !profiles.contains_key(&stage.profile) {
            return Err(DomainError::Pipeline(format!(
                "stage '{}' references unknown profile '{}'",
                stage.id, stage.profile
            )));
        }
    }

    for stage in pipeline {
        for dep in &stage.depends_on {
            if dep == &stage.id {
                return Err(DomainError::Pipeline(format!(
                    "stage '{}' cannot depend on itself",
                    stage.id
                )));
            }
            if !ids.contains(dep.as_str()) {
                return Err(DomainError::Pipeline(format!(
                    "stage '{}' depends on unknown stage '{}'",
                    stage.id, dep
                )));
            }
        }
    }

    // Kahn's algorithm for cycle detection.
    let mut in_degree: HashMap<&str, usize> = pipeline.iter().map(|s| (s.id.as_str(), 0)).collect();
    let mut dependents: HashMap<&str, Vec<&str>> = HashMap::new();
    for stage in pipeline {
        for dep in &stage.depends_on {
            *in_degree.entry(stage.id.as_str()).or_insert(0) += 1;
            dependents
                .entry(dep.as_str())
                .or_default()
                .push(stage.id.as_str());
        }
    }

    let mut queue: Vec<&str> = in_degree
        .iter()
        .filter_map(|(&id, &deg)| if deg == 0 { Some(id) } else { None })
        .collect();
    let mut visited = 0usize;
    while let Some(node) = queue.pop() {
        visited += 1;
        if let Some(children) = dependents.get(node) {
            for &child in children {
                if let Some(d) = in_degree.get_mut(child) {
                    *d -= 1;
                    if *d == 0 {
                        queue.push(child);
                    }
                }
            }
        }
    }

    if visited != pipeline.len() {
        return Err(DomainError::Pipeline(
            "pipeline contains a dependency cycle".into(),
        ));
    }

    Ok(())
}

/// Compute ready execution waves (batches of stages that can run together safely).
pub fn execution_waves(pipeline: &[StageConfig]) -> Vec<Vec<String>> {
    let mut completed: HashSet<&str> = HashSet::new();
    let mut remaining: Vec<&StageConfig> = pipeline.iter().collect();
    let mut waves = Vec::new();

    while !remaining.is_empty() {
        let ready: Vec<&StageConfig> = remaining
            .iter()
            .copied()
            .filter(|s| s.depends_on.iter().all(|d| completed.contains(d.as_str())))
            .collect();

        if ready.is_empty() {
            // Fallback for invalid graph: drain one by one so caller never infinite-loops.
            let next = remaining.remove(0);
            completed.insert(next.id.as_str());
            waves.push(vec![next.id.clone()]);
            continue;
        }

        let parallel_group: Vec<&StageConfig> = ready
            .iter()
            .copied()
            .filter(|s| s.parallel_safe && s.enabled)
            .collect();

        if parallel_group.len() > 1 {
            let ids: Vec<String> = parallel_group.iter().map(|s| s.id.clone()).collect();
            for s in &parallel_group {
                completed.insert(s.id.as_str());
            }
            remaining.retain(|s| !completed.contains(s.id.as_str()));
            waves.push(ids);
        } else {
            let next = ready[0];
            completed.insert(next.id.as_str());
            remaining.retain(|s| s.id != next.id);
            waves.push(vec![next.id.clone()]);
        }
    }

    waves
}

/// Evaluate whether a stage condition is satisfied given workspace changes and checks status.
pub fn should_run_condition(
    when: Option<StageCondition>,
    changed_files: &[String],
    checks_failed: bool,
    risk_gates: &RiskGatesConfig,
) -> bool {
    match when.unwrap_or(StageCondition::Always) {
        StageCondition::Always => true,
        StageCondition::OnRedChecks => checks_failed,
        StageCondition::OnRisk => {
            if changed_files.len() >= risk_gates.max_files {
                return true;
            }
            changed_files.iter().any(|path| {
                let lower = path.to_ascii_lowercase();
                risk_gates
                    .sensitive_patterns
                    .iter()
                    .any(|pat| lower.contains(&pat.to_ascii_lowercase()))
            })
        }
    }
}

/// Apply a named pipeline preset (`direct`, `standard`, `planned`, `full`).
pub fn apply_preset(pipeline: &mut [StageConfig], preset: &str) -> DomainResult<()> {
    let enabled_roles: &[Role] = match preset {
        "direct" => &[Role::Implementer],
        "standard" => &[Role::Implementer, Role::Reviewer, Role::Security],
        "planned" => &[
            Role::Planner,
            Role::Implementer,
            Role::Reviewer,
            Role::Security,
        ],
        "full" => &Role::ALL,
        _ => {
            return Err(DomainError::Validation(format!(
                "unknown pipeline preset '{}'",
                preset
            )));
        }
    };
    for stage in pipeline.iter_mut() {
        stage.enabled = enabled_roles.contains(&stage.role);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{AgentId, GateConfig, GateMode};

    fn sample_profiles() -> BTreeMap<String, ProfileConfig> {
        let mut map = BTreeMap::new();
        map.insert(
            "p1".into(),
            ProfileConfig {
                agent: AgentId::Claude,
                provider: None,
                model: None,
                effort: None,
                enabled: true,
                label: "P1".into(),
                prompt: None,
            },
        );
        map
    }

    fn stage(id: &str, role: Role, deps: &[&str], parallel: bool) -> StageConfig {
        StageConfig {
            id: id.into(),
            profile: "p1".into(),
            role,
            enabled: true,
            depends_on: deps.iter().map(|s| (*s).into()).collect(),
            gate: GateConfig {
                human: GateMode::Optional,
                consensus: GateMode::Bypass,
                review: None,
            },
            parallel_safe: parallel,
            when: None,
        }
    }

    #[test]
    fn rejects_dependency_cycle() {
        let profiles = sample_profiles();
        let pipeline = vec![
            stage("a", Role::Planner, &["b"], false),
            stage("b", Role::Implementer, &["a"], false),
        ];
        let err = validate_pipeline(&pipeline, &profiles).unwrap_err();
        assert!(err.to_string().contains("cycle"));
    }

    #[test]
    fn groups_parallel_safe_waves() {
        let pipeline = vec![
            stage("impl", Role::Implementer, &[], false),
            stage("rev", Role::Reviewer, &["impl"], true),
            stage("sec", Role::Security, &["impl"], true),
        ];
        let waves = execution_waves(&pipeline);
        assert_eq!(waves.len(), 2);
        assert_eq!(waves[0], vec!["impl"]);
        assert_eq!(waves[1], vec!["rev", "sec"]);
    }

    #[test]
    fn evaluates_on_risk_and_red_checks() {
        let gates = RiskGatesConfig::default();
        assert!(!should_run_condition(
            Some(StageCondition::OnRisk),
            &["src/main.rs".into()],
            false,
            &gates
        ));
        assert!(should_run_condition(
            Some(StageCondition::OnRisk),
            &["src/auth/login.rs".into()],
            false,
            &gates
        ));
        assert!(should_run_condition(
            Some(StageCondition::OnRedChecks),
            &[],
            true,
            &gates
        ));
        assert!(!should_run_condition(
            Some(StageCondition::OnRedChecks),
            &[],
            false,
            &gates
        ));
    }
}
