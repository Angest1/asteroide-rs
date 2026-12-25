//! Desktop lifecycle manager for opt-in read-only Remote Access (`D-027`..`D-031`).
//! Always starts OFF on desktop launch; shares `RadarService` and `FeedService` without duplicating watchers.

use asteroide_radar::feed::FeedService;
use asteroide_radar::RadarService;
use asteroide_server::remote_auth::{
    render_qr_svg, PairingStatus, RemoteAuthStore, RemoteSessionInfo,
};
use asteroide_server::remote_server::{start_remote_server, RemoteServerState};
use asteroide_server::tailscale_bridge::{
    detect_tailscale, extract_origin, normalize_https_base_url, suggested_serve_command,
    TailscaleStatus,
};
use asteroide_store::{PrefsStore, RemotePrefs};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, RwLock};
use std::time::Duration;
use tokio::runtime::Handle;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStatusPayload {
    pub enabled: bool,
    pub port: u16,
    pub bind_address: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub custom_base_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detected_tailscale_url: Option<String>,
    pub suggested_command: String,
    pub pairing: PairingStatus,
    pub sessions: Vec<RemoteSessionInfo>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingQrPayload {
    pub qr_svg: String,
    pub pairing_url: String,
    pub base_url: String,
    pub is_https: bool,
    pub expires_at_ms: i64,
    pub ttl_seconds: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteConfigPatch {
    pub port: u16,
    pub custom_base_url: Option<String>,
}

struct RunningRemote {
    port: u16,
    cancel: CancellationToken,
    handle: JoinHandle<()>,
    auth: Arc<RemoteAuthStore>,
    allowed_origins: Arc<RwLock<Vec<String>>>,
}

struct RemoteInner {
    port: u16,
    custom_base_url: Option<String>,
    detected_tailscale_url: Option<String>,
    running: Option<RunningRemote>,
}

pub struct RemoteManager {
    prefs_store: PrefsStore,
    radar: Arc<RadarService>,
    feed: Arc<FeedService>,
    rt: Handle,
    inner: Mutex<RemoteInner>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

fn compute_allowed_origins(
    port: u16,
    detected_tailscale_url: Option<&str>,
    custom_base_url: Option<&str>,
) -> Vec<String> {
    let mut origins = vec![
        format!("http://127.0.0.1:{port}"),
        format!("http://localhost:{port}"),
    ];
    for candidate in [detected_tailscale_url, custom_base_url]
        .into_iter()
        .flatten()
    {
        if let Some(origin) = extract_origin(candidate) {
            if !origins.contains(&origin) {
                origins.push(origin);
            }
        }
    }
    origins
}

impl RemoteManager {
    pub fn new(
        prefs_store: PrefsStore,
        radar: Arc<RadarService>,
        feed: Arc<FeedService>,
        rt: Handle,
    ) -> Arc<Self> {
        let prefs = prefs_store.load_or_default();
        let remote = prefs.remote.sanitized();
        Arc::new(Self {
            prefs_store,
            radar,
            feed,
            rt,
            inner: Mutex::new(RemoteInner {
                port: remote.port,
                custom_base_url: remote.custom_base_url,
                detected_tailscale_url: None,
                running: None, // Always OFF on startup (`D-027`)
            }),
        })
    }

    fn build_status(guard: &RemoteInner) -> RemoteStatusPayload {
        let (enabled, port, pairing, sessions) = match &guard.running {
            Some(r) => (
                true,
                r.port,
                r.auth.pairing_status(),
                r.auth.list_sessions(),
            ),
            None => (
                false,
                guard.port,
                PairingStatus {
                    active: false,
                    expires_at_ms: None,
                    remaining_seconds: 0,
                },
                Vec::new(),
            ),
        };
        RemoteStatusPayload {
            enabled,
            port,
            bind_address: format!("127.0.0.1:{port}"),
            custom_base_url: guard.custom_base_url.clone(),
            detected_tailscale_url: guard.detected_tailscale_url.clone(),
            suggested_command: suggested_serve_command(port),
            pairing,
            sessions,
        }
    }

    pub fn status(&self) -> RemoteStatusPayload {
        let guard = lock(&self.inner);
        Self::build_status(&guard)
    }

    fn save_remote_prefs(&self, port: u16, custom_base_url: Option<String>) -> Result<(), String> {
        let mut prefs = self.prefs_store.load_or_default();
        prefs.remote = RemotePrefs {
            port,
            custom_base_url,
        }
        .sanitized();
        self.prefs_store
            .save(&prefs)
            .map_err(|e| format!("No se pudo guardar la configuración remota: {e}"))
    }

    fn stop_running_handle(running: RunningRemote, rt: &Handle) {
        running.auth.revoke_all();
        running.cancel.cancel();
        let handle = running.handle;
        rt.block_on(async move {
            let _ = tokio::time::timeout(Duration::from_secs(2), handle).await;
        });
    }

    pub fn set_enabled(
        &self,
        enabled: bool,
        port_override: Option<u16>,
    ) -> Result<RemoteStatusPayload, String> {
        if let Some(p) = port_override {
            if p < 1024 {
                return Err("El puerto debe estar entre 1024 y 65535.".to_string());
            }
        }

        let old_running = {
            let mut guard = lock(&self.inner);
            if let Some(p) = port_override {
                guard.port = p;
                let _ = self.save_remote_prefs(guard.port, guard.custom_base_url.clone());
            }
            if !enabled {
                guard.running.take()
            } else if guard.running.as_ref().is_some_and(|r| r.port == guard.port) {
                return Ok(Self::build_status(&guard));
            } else {
                guard.running.take()
            }
        };

        if let Some(old) = old_running {
            Self::stop_running_handle(old, &self.rt);
        }

        if !enabled {
            return Ok(self.status());
        }

        let (port, origins) = {
            let guard = lock(&self.inner);
            let origins = compute_allowed_origins(
                guard.port,
                guard.detected_tailscale_url.as_deref(),
                guard.custom_base_url.as_deref(),
            );
            (guard.port, origins)
        };

        let auth = Arc::new(RemoteAuthStore::new());
        let allowed_origins = Arc::new(RwLock::new(origins));
        let cancel = CancellationToken::new();
        let state = RemoteServerState::new(
            auth.clone(),
            self.radar.clone(),
            self.feed.clone(),
            allowed_origins.clone(),
            cancel.clone(),
        );

        let (bound_addr, handle) = self
            .rt
            .block_on(start_remote_server(state, port))
            .map_err(|e| format!("No se pudo iniciar en 127.0.0.1:{port}: {e}"))?;

        let mut guard = lock(&self.inner);
        guard.running = Some(RunningRemote {
            port: bound_addr.port(),
            cancel,
            handle,
            auth,
            allowed_origins,
        });
        Ok(Self::build_status(&guard))
    }

    pub fn update_config(&self, patch: RemoteConfigPatch) -> Result<RemoteStatusPayload, String> {
        if patch.port < 1024 {
            return Err("El puerto debe estar entre 1024 y 65535.".to_string());
        }
        let normalized_url = match patch.custom_base_url.as_deref().map(str::trim) {
            Some("") | None => None,
            Some(raw) => Some(normalize_https_base_url(raw)?),
        };
        self.save_remote_prefs(patch.port, normalized_url.clone())?;

        let needs_restart = {
            let mut guard = lock(&self.inner);
            let port_changed = guard.port != patch.port;
            guard.port = patch.port;
            guard.custom_base_url = normalized_url;
            if let Some(r) = &guard.running {
                let next_origins = compute_allowed_origins(
                    r.port,
                    guard.detected_tailscale_url.as_deref(),
                    guard.custom_base_url.as_deref(),
                );
                *r.allowed_origins.write().unwrap_or_else(|e| e.into_inner()) = next_origins;
                port_changed
            } else {
                false
            }
        };

        if needs_restart {
            self.set_enabled(true, Some(patch.port))
        } else {
            Ok(self.status())
        }
    }

    pub async fn detect_tailscale_status(&self) -> TailscaleStatus {
        let port = { lock(&self.inner).port };
        let status = detect_tailscale(port).await;
        let mut guard = lock(&self.inner);
        guard.detected_tailscale_url = status.detected_https_url.clone();
        if let Some(r) = &guard.running {
            let next_origins = compute_allowed_origins(
                r.port,
                guard.detected_tailscale_url.as_deref(),
                guard.custom_base_url.as_deref(),
            );
            *r.allowed_origins.write().unwrap_or_else(|e| e.into_inner()) = next_origins;
        }
        status
    }

    pub fn generate_pairing_qr(
        &self,
        allow_loopback_fallback: bool,
    ) -> Result<PairingQrPayload, String> {
        let guard = lock(&self.inner);
        let Some(running) = &guard.running else {
            return Err("Activa primero el servidor de Acceso Remoto en 127.0.0.1.".to_string());
        };

        let (base_url, is_https) = if let Some(ts) = &guard.detected_tailscale_url {
            (ts.clone(), true)
        } else if let Some(custom) = &guard.custom_base_url {
            (custom.clone(), true)
        } else if allow_loopback_fallback {
            (format!("http://127.0.0.1:{}", running.port), false)
        } else {
            return Err(
                "No se detectó una URL HTTPS de Tailscale Serve ni una URL HTTPS personalizada. Ejecuta el comando de tailscale serve o ingresa tu URL HTTPS."
                    .to_string(),
            );
        };

        if let Some(origin) = extract_origin(&base_url) {
            let mut origins = running
                .allowed_origins
                .write()
                .unwrap_or_else(|e| e.into_inner());
            if !origins.contains(&origin) {
                origins.push(origin);
            }
        }

        let ticket = running.auth.issue_pairing_token();
        let pairing_url = format!(
            "{}/remote/pair?t={}",
            base_url.trim_end_matches('/'),
            ticket.token
        );
        let qr_svg = render_qr_svg(&pairing_url)?;

        Ok(PairingQrPayload {
            qr_svg,
            pairing_url,
            base_url,
            is_https,
            expires_at_ms: ticket.expires_at_ms,
            ttl_seconds: ticket.ttl_seconds,
        })
    }

    pub fn revoke_session(&self, session_id: &str) -> Result<RemoteStatusPayload, String> {
        let id = session_id.trim();
        if id.is_empty() || id.len() > 64 {
            return Err("Identificador de sesión inválido.".to_string());
        }
        let guard = lock(&self.inner);
        if let Some(running) = &guard.running {
            running.auth.revoke_session_by_id(id);
        }
        Ok(Self::build_status(&guard))
    }

    pub fn revoke_all_sessions(&self) -> RemoteStatusPayload {
        let guard = lock(&self.inner);
        if let Some(running) = &guard.running {
            running.auth.revoke_all();
        }
        Self::build_status(&guard)
    }

    pub fn shutdown(&self) {
        let old = { lock(&self.inner).running.take() };
        if let Some(running) = old {
            Self::stop_running_handle(running, &self.rt);
        }
    }
}
