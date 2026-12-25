//! Local QR pairing authentication, in-memory session store, revocation, and pairing rate limiter.
//! Security invariants: 256-bit CSPRNG tokens stored hashed (SHA-256), 120s single-use pairing TTL,
//! 24h idle / 7d absolute session TTL, max 5 concurrent devices (`D-028`), 5 failures / 15 min rate limit.

use chrono::Utc;
use rand::Rng;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use tokio::sync::broadcast;

use crate::remote_auth_helpers::{check_rate_limit, record_pair_failure};
pub use crate::remote_auth_helpers::{extract_session_cookie, render_qr_svg, summarize_user_agent};

pub const REMOTE_SESSION_COOKIE: &str = "asteroide_remote_sid";
pub const PAIRING_TTL_SECS: i64 = 120;
pub const SESSION_IDLE_TTL_SECS: i64 = 24 * 3600;
pub const SESSION_ABSOLUTE_TTL_SECS: i64 = 7 * 24 * 3600;
pub const MAX_CONCURRENT_SESSIONS: usize = 5;
const ACTIVE_EVICTION_GUARD_MS: i64 = 3600 * 1000;
pub const PAIR_RATE_LIMIT_MAX_FAILURES: usize = 5;
pub const PAIR_RATE_LIMIT_WINDOW_SECS: i64 = 15 * 60;

pub type ClockFn = Arc<dyn Fn() -> i64 + Send + Sync>;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingTicket {
    pub token: String,
    pub expires_at_ms: i64,
    pub ttl_seconds: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingStatus {
    pub active: bool,
    pub expires_at_ms: Option<i64>,
    pub remaining_seconds: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSessionInfo {
    pub id: String,
    pub user_agent_summary: String,
    pub created_at_ms: i64,
    pub last_activity_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RevocationEvent {
    Single(String),
    All,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PairError {
    RateLimited { retry_after_secs: u64 },
    InvalidOrExpired,
    TooManySessions,
}

struct PendingPairing {
    token_hash: [u8; 32],
    expires_at_ms: i64,
}

struct StoredSession {
    token_hash: [u8; 32],
    info: RemoteSessionInfo,
}

#[derive(Default)]
struct AuthState {
    pending_pairing: Option<PendingPairing>,
    sessions: Vec<StoredSession>,
    pair_failures: HashMap<String, VecDeque<i64>>,
}

pub struct RemoteAuthStore {
    state: Mutex<AuthState>,
    revocations: broadcast::Sender<RevocationEvent>,
    clock: ClockFn,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

fn system_now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn generate_256bit_hex() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn generate_session_id() -> String {
    let mut bytes = [0u8; 6];
    rand::rng().fill(&mut bytes);
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!("dev-{hex}")
}

fn sha256_bytes(input: &str) -> [u8; 32] {
    let digest = Sha256::digest(input.as_bytes());
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

fn constant_time_eq(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn is_valid_hex_token(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|b| b.is_ascii_hexdigit())
}

impl Default for RemoteAuthStore {
    fn default() -> Self {
        Self::new()
    }
}

impl RemoteAuthStore {
    pub fn new() -> Self {
        Self::with_clock(Arc::new(system_now_ms))
    }

    pub fn with_clock(clock: ClockFn) -> Self {
        let (revocations, _) = broadcast::channel(64);
        Self {
            state: Mutex::new(AuthState::default()),
            revocations,
            clock,
        }
    }

    pub fn now_ms(&self) -> i64 {
        (self.clock)()
    }

    pub fn subscribe_revocations(&self) -> broadcast::Receiver<RevocationEvent> {
        self.revocations.subscribe()
    }

    /// Mint a fresh 256-bit single-use pairing token expiring in 120 seconds.
    /// Any previous unused pairing token is immediately superseded.
    pub fn issue_pairing_token(&self) -> PairingTicket {
        let now = self.now_ms();
        let expires_at_ms = now + PAIRING_TTL_SECS * 1000;
        let token = generate_256bit_hex();
        let token_hash = sha256_bytes(&token);
        let mut guard = lock(&self.state);
        guard.pending_pairing = Some(PendingPairing {
            token_hash,
            expires_at_ms,
        });
        PairingTicket {
            token,
            expires_at_ms,
            ttl_seconds: PAIRING_TTL_SECS as u64,
        }
    }

    pub fn pairing_status(&self) -> PairingStatus {
        let now = self.now_ms();
        let mut guard = lock(&self.state);
        if let Some(p) = &guard.pending_pairing {
            if now < p.expires_at_ms {
                let remaining = ((p.expires_at_ms - now + 999) / 1000).max(0) as u64;
                return PairingStatus {
                    active: true,
                    expires_at_ms: Some(p.expires_at_ms),
                    remaining_seconds: remaining,
                };
            }
            guard.pending_pairing = None;
        }
        PairingStatus {
            active: false,
            expires_at_ms: None,
            remaining_seconds: 0,
        }
    }

    /// Exchange a single-use pairing token for an authenticated in-memory session.
    /// Enforces rate limiting (`SEC-02.2`, `SEC-02.6`) on both peer bucket and global backstop.
    pub fn exchange_pairing_token(
        &self,
        raw_token: &str,
        user_agent: Option<&str>,
        client_key: &str,
    ) -> Result<(String, RemoteSessionInfo), PairError> {
        let now = self.now_ms();
        let mut guard = lock(&self.state);

        if let Some(retry) = check_rate_limit(&mut guard.pair_failures, client_key, now) {
            return Err(PairError::RateLimited {
                retry_after_secs: retry,
            });
        }

        let trimmed = raw_token.trim();
        let candidate_hash = sha256_bytes(trimmed);
        let valid_match = is_valid_hex_token(trimmed)
            && guard
                .pending_pairing
                .as_ref()
                .map(|p| now < p.expires_at_ms && constant_time_eq(&p.token_hash, &candidate_hash))
                .unwrap_or(false);

        if !valid_match {
            if guard
                .pending_pairing
                .as_ref()
                .is_some_and(|p| now >= p.expires_at_ms)
            {
                guard.pending_pairing = None;
            }
            record_pair_failure(&mut guard.pair_failures, client_key, now);
            return Err(PairError::InvalidOrExpired);
        }

        // Single-use: consume the pairing token atomically before issuing session.
        guard.pending_pairing = None;
        prune_expired_sessions(&mut guard.sessions, now);

        if guard.sessions.len() >= MAX_CONCURRENT_SESSIONS {
            if let Some(evict_idx) = find_evictable_idle_session(&guard.sessions, now) {
                let evicted = guard.sessions.remove(evict_idx);
                let _ = self
                    .revocations
                    .send(RevocationEvent::Single(evicted.info.id));
            } else {
                return Err(PairError::TooManySessions);
            }
        }

        let raw_session = generate_256bit_hex();
        let info = RemoteSessionInfo {
            id: generate_session_id(),
            user_agent_summary: summarize_user_agent(user_agent),
            created_at_ms: now,
            last_activity_ms: now,
        };
        guard.sessions.push(StoredSession {
            token_hash: sha256_bytes(&raw_session),
            info: info.clone(),
        });
        Ok((raw_session, info))
    }

    /// Validate a session cookie value, update last activity, and return session info.
    pub fn authenticate_session(&self, raw_cookie: &str) -> Option<RemoteSessionInfo> {
        let trimmed = raw_cookie.trim();
        if !is_valid_hex_token(trimmed) {
            return None;
        }
        let now = self.now_ms();
        let target_hash = sha256_bytes(trimmed);
        let mut guard = lock(&self.state);
        prune_expired_sessions(&mut guard.sessions, now);

        let mut matched_idx = None;
        for (idx, s) in guard.sessions.iter().enumerate() {
            if constant_time_eq(&s.token_hash, &target_hash) {
                matched_idx = Some(idx);
            }
        }
        let idx = matched_idx?;
        guard.sessions[idx].info.last_activity_ms = now;
        Some(guard.sessions[idx].info.clone())
    }

    pub fn list_sessions(&self) -> Vec<RemoteSessionInfo> {
        let now = self.now_ms();
        let mut guard = lock(&self.state);
        prune_expired_sessions(&mut guard.sessions, now);
        let mut out: Vec<RemoteSessionInfo> =
            guard.sessions.iter().map(|s| s.info.clone()).collect();
        out.sort_by_key(|s| std::cmp::Reverse(s.last_activity_ms));
        out
    }

    pub fn revoke_session_by_id(&self, session_id: &str) -> bool {
        let mut guard = lock(&self.state);
        let before = guard.sessions.len();
        guard.sessions.retain(|s| s.info.id != session_id);
        let removed = guard.sessions.len() < before;
        if removed {
            let _ = self
                .revocations
                .send(RevocationEvent::Single(session_id.to_string()));
        }
        removed
    }

    pub fn revoke_session_by_cookie(&self, raw_cookie: &str) -> bool {
        let trimmed = raw_cookie.trim();
        if !is_valid_hex_token(trimmed) {
            return false;
        }
        let target_hash = sha256_bytes(trimmed);
        let mut guard = lock(&self.state);
        let mut removed_id = None;
        guard.sessions.retain(|s| {
            if constant_time_eq(&s.token_hash, &target_hash) {
                removed_id = Some(s.info.id.clone());
                false
            } else {
                true
            }
        });
        if let Some(id) = removed_id {
            let _ = self.revocations.send(RevocationEvent::Single(id));
            true
        } else {
            false
        }
    }

    pub fn revoke_all(&self) -> usize {
        let mut guard = lock(&self.state);
        guard.pending_pairing = None;
        let count = guard.sessions.len();
        guard.sessions.clear();
        let _ = self.revocations.send(RevocationEvent::All);
        count
    }
}

fn prune_expired_sessions(sessions: &mut Vec<StoredSession>, now_ms: i64) {
    let idle_ms = SESSION_IDLE_TTL_SECS * 1000;
    let abs_ms = SESSION_ABSOLUTE_TTL_SECS * 1000;
    sessions.retain(|s| {
        let idle = now_ms - s.info.last_activity_ms;
        let age = now_ms - s.info.created_at_ms;
        idle < idle_ms && age < abs_ms
    });
}

fn find_evictable_idle_session(sessions: &[StoredSession], now_ms: i64) -> Option<usize> {
    sessions
        .iter()
        .enumerate()
        .filter(|(_, s)| now_ms - s.info.last_activity_ms >= ACTIVE_EVICTION_GUARD_MS)
        .min_by_key(|(_, s)| s.info.last_activity_ms)
        .map(|(idx, _)| idx)
}
