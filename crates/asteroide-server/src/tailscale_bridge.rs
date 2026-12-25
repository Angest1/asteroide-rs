//! Read-only, on-demand Tailscale CLI detector (`DSK-01.9`).
//! Never mutates network configuration, never runs `tailscale serve`, and never elevates privileges.

use serde::Serialize;
use serde_json::Value;
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

const CLI_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TailscaleStatus {
    pub installed: bool,
    pub running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub magic_dns_host: Option<String>,
    pub serve_active_for_port: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detected_https_url: Option<String>,
    pub suggested_command: String,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedTailscaleNode {
    pub running: bool,
    pub magic_dns_host: Option<String>,
}

/// Build the exact copy-ready `tailscale serve` command for a loopback port.
pub fn suggested_serve_command(port: u16) -> String {
    format!("tailscale serve --bg http://127.0.0.1:{port}")
}

/// Normalize and strictly validate a custom HTTPS base URL (`DSN-01.13`: accepts bare `host.ts.net` or `https://...`).
pub fn normalize_https_base_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("La URL base HTTPS no puede estar vacía.".to_string());
    }
    if trimmed.len() > 256 || trimmed.contains('\0') {
        return Err(
            "La URL base HTTPS es demasiado larga o contiene caracteres inválidos.".to_string(),
        );
    }
    let with_scheme = if trimmed.starts_with("https://") {
        trimmed.to_string()
    } else if !trimmed.contains("://") {
        format!("https://{trimmed}")
    } else {
        return Err("Solo se permiten URLs HTTPS (https://...).".to_string());
    };

    let rest = with_scheme
        .strip_prefix("https://")
        .ok_or_else(|| "Solo se permiten URLs HTTPS.".to_string())?;
    if rest.is_empty()
        || rest.contains('@')
        || rest.contains('?')
        || rest.contains('#')
        || rest.contains('\\')
        || rest.contains("..")
        || rest.chars().any(char::is_whitespace)
    {
        return Err(
            "La URL HTTPS no puede incluir credenciales, espacios ni parámetros.".to_string(),
        );
    }
    let host_port = rest.split('/').next().unwrap_or("");
    if host_port.is_empty() || host_port.starts_with('.') || host_port.starts_with(':') {
        return Err("El host de la URL HTTPS no es válido.".to_string());
    }
    Ok(with_scheme)
}

/// Extract exact `scheme://host[:port]` origin from a base URL for WebSocket CSWSH comparison (`D-030`).
pub fn extract_origin(base_url: &str) -> Option<String> {
    let trimmed = base_url.trim();
    let (scheme, rest) = trimmed
        .strip_prefix("https://")
        .map(|r| ("https://", r))
        .or_else(|| trimmed.strip_prefix("http://").map(|r| ("http://", r)))?;
    let authority = rest.split('/').next()?.trim();
    if authority.is_empty() {
        return None;
    }
    Some(format!("{scheme}{}", authority.to_ascii_lowercase()))
}

/// Parse `tailscale status --json` output without touching the OS.
pub fn parse_tailscale_status_json(raw: &str) -> Result<ParsedTailscaleNode, String> {
    let val: Value =
        serde_json::from_str(raw).map_err(|e| format!("JSON de tailscale status inválido: {e}"))?;
    let backend = val
        .get("BackendState")
        .and_then(Value::as_str)
        .unwrap_or("");
    let running = backend.eq_ignore_ascii_case("Running");
    let magic_dns_host = val
        .get("Self")
        .and_then(|s| s.get("DNSName"))
        .and_then(Value::as_str)
        .map(|d| d.trim().trim_end_matches('.').to_string())
        .filter(|d| !d.is_empty());
    Ok(ParsedTailscaleNode {
        running,
        magic_dns_host,
    })
}

/// Parse `tailscale serve status --json` output to detect an active HTTPS route pointing to `127.0.0.1:<port>`.
pub fn parse_tailscale_serve_json(raw: &str, port: u16) -> Option<String> {
    let val: Value = serde_json::from_str(raw).ok()?;
    let web = val.get("Web")?.as_object()?;
    let target_ip = format!("127.0.0.1:{port}");
    let target_localhost = format!("localhost:{port}");

    for (host_port, entry) in web {
        let Some(handlers) = entry.get("Handlers").and_then(Value::as_object) else {
            continue;
        };
        for (mount_path, handler) in handlers {
            let Some(proxy) = handler.get("Proxy").and_then(Value::as_str) else {
                continue;
            };
            let normalized_proxy = proxy.trim().trim_end_matches('/').to_ascii_lowercase();
            let matches_port = normalized_proxy == format!("http://{target_ip}")
                || normalized_proxy == format!("http://{target_localhost}")
                || normalized_proxy.ends_with(&format!(":{port}"));
            if matches_port {
                let clean_authority = host_port
                    .trim()
                    .trim_end_matches(":443")
                    .trim_end_matches('.');
                let clean_mount = mount_path.trim().trim_end_matches('/');
                let base = if clean_mount.is_empty() || clean_mount == "/" {
                    format!("https://{clean_authority}")
                } else {
                    format!("https://{clean_authority}{clean_mount}")
                };
                if let Ok(valid) = normalize_https_base_url(&base) {
                    return Some(valid);
                }
            }
        }
    }
    None
}

async fn run_tailscale_readonly(args: &[&str]) -> Result<String, CliFailure> {
    let mut cmd = Command::new("tailscale");
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        // Prevent a console window flash when probing from the GUI desktop process.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let child = cmd.spawn().map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            CliFailure::NotInstalled
        } else {
            CliFailure::Other
        }
    })?;

    let output = tokio::time::timeout(CLI_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| CliFailure::Timeout)?
        .map_err(|_| CliFailure::Other)?;

    if !output.status.success() {
        return Err(CliFailure::NonZero);
    }
    String::from_utf8(output.stdout).map_err(|_| CliFailure::Other)
}

enum CliFailure {
    NotInstalled,
    Timeout,
    NonZero,
    Other,
}

/// On-demand, read-only Tailscale detection bounded to 2 seconds per CLI call.
pub async fn detect_tailscale(port: u16) -> TailscaleStatus {
    let suggested = suggested_serve_command(port);
    let status_out = match run_tailscale_readonly(&["status", "--json"]).await {
        Ok(out) => out,
        Err(CliFailure::NotInstalled) => {
            return TailscaleStatus {
                installed: false,
                running: false,
                magic_dns_host: None,
                serve_active_for_port: false,
                detected_https_url: None,
                suggested_command: suggested,
                detail: "CLI de Tailscale no detectada en este equipo. Puedes usar una URL HTTPS propia o instalar Tailscale.".to_string(),
            };
        }
        Err(CliFailure::Timeout) => {
            return TailscaleStatus {
                installed: true,
                running: false,
                magic_dns_host: None,
                serve_active_for_port: false,
                detected_https_url: None,
                suggested_command: suggested,
                detail: "Tailscale no respondió dentro de 2 segundos.".to_string(),
            };
        }
        Err(CliFailure::NonZero | CliFailure::Other) => {
            return TailscaleStatus {
                installed: true,
                running: false,
                magic_dns_host: None,
                serve_active_for_port: false,
                detected_https_url: None,
                suggested_command: suggested,
                detail: "Tailscale está instalado pero inactivo o sin sesión iniciada.".to_string(),
            };
        }
    };

    let parsed = match parse_tailscale_status_json(&status_out) {
        Ok(p) => p,
        Err(_) => {
            return TailscaleStatus {
                installed: true,
                running: false,
                magic_dns_host: None,
                serve_active_for_port: false,
                detected_https_url: None,
                suggested_command: suggested,
                detail: "No se pudo interpretar el estado de Tailscale.".to_string(),
            };
        }
    };

    if !parsed.running {
        return TailscaleStatus {
            installed: true,
            running: false,
            magic_dns_host: parsed.magic_dns_host,
            serve_active_for_port: false,
            detected_https_url: None,
            suggested_command: suggested,
            detail: "Tailscale está detenido. Conéctalo para publicar el acceso privado."
                .to_string(),
        };
    }

    let serve_url = match run_tailscale_readonly(&["serve", "status", "--json"]).await {
        Ok(serve_json) => parse_tailscale_serve_json(&serve_json, port),
        Err(_) => None,
    };

    let serve_active_for_port = serve_url.is_some();
    let detail = if let Some(url) = &serve_url {
        format!("Tailscale Serve activo hacia 127.0.0.1:{port} ({url}).")
    } else if let Some(dns) = &parsed.magic_dns_host {
        format!(
            "MagicDNS activo ({dns}), sin regla de tailscale serve hacia el puerto {port}. Ejecuta el comando sugerido en tu consola."
        )
    } else {
        "Tailscale conectado sin MagicDNS activo. Activa MagicDNS o ingresa una URL HTTPS personalizada.".to_string()
    };

    TailscaleStatus {
        installed: true,
        running: true,
        magic_dns_host: parsed.magic_dns_host,
        serve_active_for_port,
        detected_https_url: serve_url,
        suggested_command: suggested,
        detail,
    }
}
