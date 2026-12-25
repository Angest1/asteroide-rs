use asteroide_domain::config::{
    AgentConfig, AgentId, ConsensusConfig, GateConfig, GateMode, IntegrationKind, LimitsConfig,
    OrchestratorConfig, ProfileConfig, Role, SandboxConfig, StageCondition, StageConfig,
};
use asteroide_domain::pipeline::{apply_preset, validate_pipeline};
use asteroide_domain::DomainError;
use asteroide_store::fs_atomic::{read_json_bounded, write_json_atomic};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

use crate::error::OrchestratorResult;

pub struct ConfigManager {
    config_path: PathBuf,
    config: RwLock<OrchestratorConfig>,
}

impl ConfigManager {
    pub fn load_or_default(app_root: &Path) -> OrchestratorResult<Self> {
        let config_path = app_root.join("config").join("orchestrator.json");
        let cfg = if config_path.exists() {
            let loaded: OrchestratorConfig = read_json_bounded(&config_path, 4 * 1024 * 1024)?;
            loaded.validate()?;
            loaded
        } else {
            let default_cfg = Self::default_config(app_root);
            let _ = write_json_atomic(&config_path, &default_cfg);
            default_cfg
        };
        Ok(Self {
            config_path,
            config: RwLock::new(cfg),
        })
    }

    pub fn from_config(
        config_path: PathBuf,
        config: OrchestratorConfig,
    ) -> OrchestratorResult<Self> {
        config.validate()?;
        Ok(Self {
            config_path,
            config: RwLock::new(config),
        })
    }

    pub fn default_config(workspace_root: &Path) -> OrchestratorConfig {
        let mut agents = BTreeMap::new();
        for id in AgentId::ALL {
            agents.insert(
                id,
                AgentConfig {
                    enabled: true,
                    executable: id,
                    integration: if id == AgentId::Codex {
                        IntegrationKind::AppServer
                    } else {
                        IntegrationKind::Cli
                    },
                    command: None,
                    auto_approve: Some(false),
                },
            );
        }
        let mut profiles = BTreeMap::new();
        profiles.insert(
            "claude-planner".into(),
            ProfileConfig {
                agent: AgentId::Claude,
                provider: None,
                model: None,
                effort: Some("high".into()),
                enabled: true,
                label: "Claude planner".into(),
                prompt: None,
            },
        );
        profiles.insert(
            "codex-reviewer".into(),
            ProfileConfig {
                agent: AgentId::Codex,
                provider: None,
                model: None,
                effort: Some("high".into()),
                enabled: true,
                label: "Codex reviewer".into(),
                prompt: None,
            },
        );
        profiles.insert(
            "gemini-implementer".into(),
            ProfileConfig {
                agent: AgentId::Gemini,
                provider: None,
                model: None,
                effort: None,
                enabled: true,
                label: "Gemini implementer".into(),
                prompt: None,
            },
        );

        let mut role_profiles = BTreeMap::new();
        role_profiles.insert(Role::Planner, "claude-planner".into());
        role_profiles.insert(Role::Critic, "codex-reviewer".into());
        role_profiles.insert(Role::Reconciler, "claude-planner".into());
        role_profiles.insert(Role::Implementer, "gemini-implementer".into());
        role_profiles.insert(Role::Reviewer, "codex-reviewer".into());
        role_profiles.insert(Role::Security, "codex-reviewer".into());
        role_profiles.insert(Role::Auditor, "claude-planner".into());
        role_profiles.insert(Role::UnitTests, "gemini-implementer".into());
        role_profiles.insert(Role::Debugger, "claude-planner".into());

        let pipeline = vec![
            StageConfig {
                id: "planning".into(),
                profile: "claude-planner".into(),
                role: Role::Planner,
                enabled: true,
                depends_on: vec![],
                gate: GateConfig {
                    human: GateMode::Optional,
                    consensus: GateMode::Bypass,
                    review: None,
                },
                parallel_safe: false,
                when: None,
            },
            StageConfig {
                id: "implementation".into(),
                profile: "gemini-implementer".into(),
                role: Role::Implementer,
                enabled: true,
                depends_on: vec!["planning".into()],
                gate: GateConfig {
                    human: GateMode::Optional,
                    consensus: GateMode::Bypass,
                    review: None,
                },
                parallel_safe: false,
                when: None,
            },
            StageConfig {
                id: "final-review".into(),
                profile: "codex-reviewer".into(),
                role: Role::Reviewer,
                enabled: true,
                depends_on: vec!["implementation".into()],
                gate: GateConfig {
                    human: GateMode::Optional,
                    consensus: GateMode::Bypass,
                    review: None,
                },
                parallel_safe: true,
                when: None,
            },
            StageConfig {
                id: "security-review".into(),
                profile: "codex-reviewer".into(),
                role: Role::Security,
                enabled: true,
                depends_on: vec!["implementation".into()],
                gate: GateConfig {
                    human: GateMode::Optional,
                    consensus: GateMode::Bypass,
                    review: None,
                },
                parallel_safe: true,
                when: Some(StageCondition::OnRisk),
            },
        ];

        OrchestratorConfig {
            version: 1,
            workspace_root: workspace_root.to_string_lossy().into_owned(),
            consensus: ConsensusConfig { max_rounds: 2 },
            limits: LimitsConfig {
                agent_timeout_ms: 0,
                max_output_bytes: 4_000_000,
                idle_timeout_ms: Some(0),
            },
            sandbox: SandboxConfig {
                network_access: false,
            },
            auto_resume: Some(true),
            agents,
            profiles,
            role_profiles,
            role_models: None,
            role_efforts: None,
            role_configs: None,
            pipeline,
            new_chat_defaults: None,
            correction_loop: None,
            checks: None,
            routing: None,
            plan_handoff: None,
            risk_gates: None,
            memory: None,
        }
    }

    pub fn get(&self) -> OrchestratorConfig {
        self.config.read().expect("config lock").clone()
    }

    pub fn mutate<F>(&self, f: F) -> OrchestratorResult<OrchestratorConfig>
    where
        F: FnOnce(&mut OrchestratorConfig) -> OrchestratorResult<()>,
    {
        let mut guard = self.config.write().expect("config lock");
        let mut next = guard.clone();
        f(&mut next)?;
        next.validate()?;
        write_json_atomic(&self.config_path, &next)?;
        *guard = next.clone();
        Ok(next)
    }

    pub fn set_agent_enabled(
        &self,
        agent: AgentId,
        enabled: bool,
    ) -> OrchestratorResult<OrchestratorConfig> {
        self.mutate(|cfg| {
            let entry = cfg
                .agents
                .get_mut(&agent)
                .ok_or_else(|| DomainError::NotFound(format!("agent '{}'", agent.as_str())))?;
            entry.enabled = enabled;
            Ok(())
        })
    }

    pub fn set_agent_auto_approve(
        &self,
        agent: AgentId,
        enabled: bool,
    ) -> OrchestratorResult<OrchestratorConfig> {
        self.mutate(|cfg| {
            let entry = cfg
                .agents
                .get_mut(&agent)
                .ok_or_else(|| DomainError::NotFound(format!("agent '{}'", agent.as_str())))?;
            entry.auto_approve = Some(enabled);
            Ok(())
        })
    }

    pub fn set_stage_enabled(
        &self,
        stage_id: &str,
        enabled: bool,
    ) -> OrchestratorResult<OrchestratorConfig> {
        self.mutate(|cfg| {
            let stage = cfg
                .pipeline
                .iter_mut()
                .find(|s| s.id == stage_id)
                .ok_or_else(|| DomainError::NotFound(format!("stage '{}'", stage_id)))?;
            stage.enabled = enabled;
            Ok(())
        })
    }

    pub fn set_pipeline_preset(&self, preset: &str) -> OrchestratorResult<OrchestratorConfig> {
        self.mutate(|cfg| {
            apply_preset(&mut cfg.pipeline, preset)?;
            Ok(())
        })
    }

    pub fn set_role_profile(
        &self,
        role: Role,
        profile_id: &str,
    ) -> OrchestratorResult<OrchestratorConfig> {
        self.mutate(|cfg| {
            if !cfg.profiles.contains_key(profile_id) {
                return Err(DomainError::NotFound(format!("profile '{}'", profile_id)).into());
            }
            cfg.role_profiles.insert(role, profile_id.to_string());
            for stage in &mut cfg.pipeline {
                if stage.role == role {
                    stage.profile = profile_id.to_string();
                }
            }
            Ok(())
        })
    }

    pub fn update_gate(
        &self,
        stage_id: &str,
        gate: GateConfig,
    ) -> OrchestratorResult<OrchestratorConfig> {
        self.mutate(|cfg| {
            let stage = cfg
                .pipeline
                .iter_mut()
                .find(|s| s.id == stage_id)
                .ok_or_else(|| DomainError::NotFound(format!("stage '{}'", stage_id)))?;
            stage.gate = gate;
            Ok(())
        })
    }

    pub fn move_stage(
        &self,
        stage_id: &str,
        before_stage_id: Option<&str>,
    ) -> OrchestratorResult<OrchestratorConfig> {
        self.mutate(|cfg| {
            let pos = cfg
                .pipeline
                .iter()
                .position(|s| s.id == stage_id)
                .ok_or_else(|| DomainError::NotFound(format!("stage '{}'", stage_id)))?;
            let item = cfg.pipeline.remove(pos);
            if let Some(before) = before_stage_id {
                let target_pos = cfg
                    .pipeline
                    .iter()
                    .position(|s| s.id == before)
                    .ok_or_else(|| DomainError::NotFound(format!("stage '{}'", before)))?;
                cfg.pipeline.insert(target_pos, item);
            } else {
                cfg.pipeline.push(item);
            }
            validate_pipeline(&cfg.pipeline, &cfg.profiles)?;
            Ok(())
        })
    }
}
