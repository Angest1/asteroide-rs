//! Ultra-lightweight non-blocking stdin-to-loopback hook bridge (`asteroide-cli hook-bridge`).
//!
//! Reads JSON from stdin (capped at 512 KB), sends HTTP/1.1 POST strictly to `127.0.0.1:<port>`,
//! enforces a strict 500 ms total deadline, and ALWAYS exits silently with code 0 if AsteroIDE
//! is closed or unreachable so no provider harness ever hangs or fails.

use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
use std::time::{Duration, Instant};

const MAX_STDIN_BYTES: usize = 512 * 1024;
const TOTAL_TIMEOUT: Duration = Duration::from_millis(500);

/// Run the bridge from stdin. Always returns `Ok(())` so CLI exits with code 0 silently.
pub fn run_hook_bridge(provider: &str, port: u16, fallback_port: Option<u16>, token: Option<&str>) {
    let mut payload = Vec::new();
    let _ = std::io::stdin()
        .take(MAX_STDIN_BYTES as u64)
        .read_to_end(&mut payload);
    let _ = post_hook_loopback(
        provider,
        port,
        fallback_port,
        token,
        &payload,
        TOTAL_TIMEOUT,
    );
}

/// Pure function (testable without stdin) sending a hook payload to `127.0.0.1` within `timeout`.
pub fn post_hook_loopback(
    provider: &str,
    port: u16,
    fallback_port: Option<u16>,
    token: Option<&str>,
    payload: &[u8],
    timeout: Duration,
) -> bool {
    if payload.is_empty() || payload.len() > MAX_STDIN_BYTES {
        return false;
    }
    let clean_provider: String = provider
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(48)
        .collect();
    if clean_provider.is_empty() {
        return false;
    }

    let deadline = Instant::now() + timeout;
    if try_post_port(&clean_provider, port, token, payload, deadline) {
        return true;
    }
    if let Some(fb) = fallback_port.filter(|p| *p != port) {
        if Instant::now() < deadline {
            return try_post_port(&clean_provider, fb, token, payload, deadline);
        }
    }
    false
}

fn try_post_port(
    provider: &str,
    port: u16,
    token: Option<&str>,
    payload: &[u8],
    deadline: Instant,
) -> bool {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return false;
    }
    let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
    let connect_budget = remaining.min(Duration::from_millis(250));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, connect_budget) else {
        return false;
    };
    let io_timeout = deadline
        .saturating_duration_since(Instant::now())
        .max(Duration::from_millis(20));
    let _ = stream.set_write_timeout(Some(io_timeout));
    let _ = stream.set_read_timeout(Some(io_timeout));

    let mut req = format!(
        "POST /hooks/{provider} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
        payload.len()
    );
    if let Some(tok) = token.filter(|t| !t.is_empty() && !t.contains(['\r', '\n'])) {
        req.push_str(&format!("X-Asteroide-Hook-Token: {tok}\r\n"));
    }
    req.push_str("\r\n");

    let mut buf = Vec::with_capacity(req.len() + payload.len());
    buf.extend_from_slice(req.as_bytes());
    buf.extend_from_slice(payload);
    if stream.write_all(&buf).is_err() {
        return false;
    }
    let _ = stream.flush();

    let mut resp_head = [0u8; 64];
    let n = stream.read(&mut resp_head).unwrap_or(0);
    let head = std::str::from_utf8(&resp_head[..n]).unwrap_or("");
    head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn silent_and_fast_when_server_is_offline() {
        // Bind and immediately drop to obtain an unused ephemeral loopback port.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let closed_port = listener.local_addr().unwrap().port();
        drop(listener);

        let started = Instant::now();
        let ok = post_hook_loopback(
            "codex",
            closed_port,
            None,
            None,
            br#"{"hook_event_name":"PreToolUse"}"#,
            TOTAL_TIMEOUT,
        );
        assert!(!ok);
        assert!(started.elapsed() <= Duration::from_millis(700));
    }

    #[test]
    fn delivers_payload_to_live_loopback_listener() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            let _ = sock.set_read_timeout(Some(Duration::from_millis(250)));
            let mut buf = Vec::new();
            let mut chunk = [0u8; 512];
            while let Ok(n) = sock.read(&mut chunk) {
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
                if String::from_utf8_lossy(&buf).contains("SessionStart") {
                    break;
                }
            }
            let _ = sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}");
            String::from_utf8_lossy(&buf).into_owned()
        });

        let ok = post_hook_loopback(
            "gemini_cli",
            port,
            None,
            Some("tok123"),
            br#"{"hook_event_name":"SessionStart"}"#,
            TOTAL_TIMEOUT,
        );
        let req = handle.join().unwrap();
        assert!(ok);
        assert!(req.contains("POST /hooks/gemini_cli HTTP/1.1"));
        assert!(req.contains("X-Asteroide-Hook-Token: tok123"));
        assert!(req.contains("SessionStart"));
    }
}
