use asteroide_domain::changes::{TaskChangesSummary, TaskChangesTurn};
use asteroide_domain::security::{contain_path, redact_secrets, validate_artifact_id};
use asteroide_domain::task::Task;
use asteroide_domain::terminals::TaskTerminals;
use asteroide_domain::DomainError;
use std::fs;
use std::path::{Path, PathBuf};
use uuid::Uuid;

use crate::audit::AuditStore;
use crate::error::{StoreError, StoreResult};
use crate::fs_atomic::{read_json_bounded, write_atomic, write_json_atomic};

/// Disk repository for `.orchestrator/tasks/<uuid>/` maintaining full schema parity with `swe-orchestrator`.
#[derive(Debug, Clone)]
pub struct OrchestratorStore {
    root: PathBuf,
}

impl OrchestratorStore {
    pub fn new(app_root: impl AsRef<Path>) -> Self {
        Self {
            root: app_root.as_ref().join(".orchestrator"),
        }
    }

    pub fn tasks_dir(&self) -> PathBuf {
        self.root.join("tasks")
    }

    pub fn task_dir(&self, task_id: &str) -> StoreResult<PathBuf> {
        Uuid::parse_str(task_id)
            .map_err(|_| DomainError::Validation(format!("invalid task UUID '{}'", task_id)))?;
        fs::create_dir_all(self.tasks_dir())?;
        Ok(contain_path(&self.tasks_dir(), Path::new(task_id))?)
    }

    pub fn audit(&self, task_id: &str) -> StoreResult<AuditStore> {
        Ok(AuditStore::new(&self.task_dir(task_id)?))
    }

    pub fn save_task(&self, task: &Task) -> StoreResult<()> {
        let dir = self.task_dir(&task.id)?;
        fs::create_dir_all(dir.join("proposals"))?;
        fs::create_dir_all(dir.join("reviews"))?;
        fs::create_dir_all(dir.join("stage-results"))?;
        fs::create_dir_all(dir.join("logs"))?;
        write_json_atomic(&dir.join("task.json"), task)?;
        write_json_atomic(&dir.join("state.json"), task)?;
        Ok(())
    }

    pub fn load_task(&self, task_id: &str) -> StoreResult<Task> {
        let dir = self.task_dir(task_id)?;
        let state_path = dir.join("state.json");
        let task_path = dir.join("task.json");
        let path = if state_path.exists() {
            state_path
        } else if task_path.exists() {
            task_path
        } else {
            return Err(StoreError::NotFound(format!("task '{}'", task_id)));
        };
        read_json_bounded(&path, 16 * 1024 * 1024)
    }

    pub fn list_tasks(&self) -> StoreResult<Vec<Task>> {
        let tasks_dir = self.tasks_dir();
        if !tasks_dir.exists() {
            return Ok(Vec::new());
        }
        let mut tasks = Vec::new();
        for entry in fs::read_dir(&tasks_dir)? {
            let entry = entry?;
            if !entry.file_type()?.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if Uuid::parse_str(&name).is_err() {
                continue;
            }
            if let Ok(task) = self.load_task(&name) {
                tasks.push(task);
            }
        }
        tasks.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        Ok(tasks)
    }

    pub fn write_artifact(
        &self,
        task_id: &str,
        artifact_id: &str,
        content: &str,
    ) -> StoreResult<()> {
        validate_artifact_id(artifact_id)?;
        let dir = self.task_dir(task_id)?;
        let target = contain_path(&dir, Path::new(artifact_id))?;
        let cleaned = redact_secrets(content);
        write_atomic(&target, cleaned.as_bytes())
    }

    pub fn read_artifact(&self, task_id: &str, artifact_id: &str) -> StoreResult<String> {
        validate_artifact_id(artifact_id)?;
        let dir = self.task_dir(task_id)?;
        let target = contain_path(&dir, Path::new(artifact_id))?;
        if !target.exists() {
            return Err(StoreError::NotFound(format!(
                "artifact '{}' in task '{}'",
                artifact_id, task_id
            )));
        }
        let meta = fs::metadata(&target)?;
        if meta.len() > 8 * 1024 * 1024 {
            return Err(StoreError::Corrupt("artifact exceeds size limit".into()));
        }
        Ok(fs::read_to_string(&target)?)
    }

    pub fn save_changes(&self, task_id: &str, summary: &TaskChangesSummary) -> StoreResult<()> {
        let dir = self.task_dir(task_id)?;
        write_json_atomic(&dir.join("changes.json"), summary)
    }

    pub fn load_changes(&self, task_id: &str) -> StoreResult<Option<TaskChangesSummary>> {
        let dir = self.task_dir(task_id)?;
        let path = dir.join("changes.json");
        if !path.exists() {
            return Ok(None);
        }
        Ok(Some(read_json_bounded(&path, 16 * 1024 * 1024)?))
    }

    pub fn save_changes_turn(
        &self,
        task_id: &str,
        turn: u32,
        summary: &TaskChangesSummary,
    ) -> StoreResult<()> {
        let dir = self.task_dir(task_id)?;
        write_json_atomic(&dir.join(format!("changes-turn-{}.json", turn)), summary)
    }

    pub fn load_changes_turns(&self, task_id: &str) -> StoreResult<Vec<TaskChangesTurn>> {
        let dir = self.task_dir(task_id)?;
        let mut turns = Vec::new();
        if !dir.exists() {
            return Ok(turns);
        }
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().to_string();
            if let Some(rest) = name
                .strip_prefix("changes-turn-")
                .and_then(|s| s.strip_suffix(".json"))
            {
                if let Ok(turn) = rest.parse::<u32>() {
                    if let Ok(summary) =
                        read_json_bounded::<TaskChangesSummary>(&entry.path(), 16 * 1024 * 1024)
                    {
                        turns.push(TaskChangesTurn { turn, summary });
                    }
                }
            }
        }
        turns.sort_by_key(|t| t.turn);
        Ok(turns)
    }

    pub fn save_terminals(&self, task_id: &str, terminals: &TaskTerminals) -> StoreResult<()> {
        let dir = self.task_dir(task_id)?;
        write_json_atomic(&dir.join("terminals.json"), terminals)
    }

    pub fn load_terminals(&self, task_id: &str) -> StoreResult<Option<TaskTerminals>> {
        let dir = self.task_dir(task_id)?;
        let path = dir.join("terminals.json");
        if !path.exists() {
            return Ok(None);
        }
        Ok(Some(read_json_bounded(&path, 16 * 1024 * 1024)?))
    }
}
