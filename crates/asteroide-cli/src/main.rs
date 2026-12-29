mod hook_bridge;

use asteroide_domain::radar::RadarConfig;
use asteroide_radar::feed::{FeedRoots, FeedService};
use asteroide_radar::{ProviderRoots, RadarService};
use asteroide_server::limits_routes::configure_limits;
use asteroide_server::routes::configure_sources;
use asteroide_server::telemetry_server::start_telemetry_server;
use asteroide_server::{
    generate_session_token, start_loopback_server, AppState, LogBuffer, WorkspaceState,
};
use asteroide_store::{
    PrefsStore, RadarDb, DEFAULT_TELEMETRY_FALLBACK_PORT, DEFAULT_TELEMETRY_PORT,
};
use clap::{Parser, Subcommand};
use std::path::{Path, PathBuf};
use tokio_util::sync::CancellationToken;

#[derive(Parser)]
#[command(
    name = "asteroide-cli",
    version,
    about = "AsteroIDE CLI — Local Read-Only Agent Radar, Telemetry Hook Bridge & Read-Only MCP"
)]
struct Cli {
    /// Optional workspace folder to inspect initially
    #[arg(long, global = true)]
    app_root: Option<PathBuf>,

    #[command(subcommand)]
    command: Option<Commands>,
}

#[derive(Subcommand)]
enum Commands {
    /// Start the local loopback read-only Radar & Inspector web server (127.0.0.1)
    Radar {
        #[arg(long, default_value_t = 4310)]
        port: u16,
    },
    /// Start the strictly read-only stdio JSON-RPC MCP server (radar_live, radar_session, radar_usage)
    Mcp,
    /// Non-blocking stdin-to-loopback hook forwarder (always exits 0 silently if AsteroIDE is closed)
    HookBridge {
        /// Provider identifier (claude, codex, antigravity, gemini_cli, copilot, cursor, opencode)
        #[arg(long, default_value = "auto")]
        provider: String,
        /// Primary loopback Telemetry Hub port (127.0.0.1)
        #[arg(long, default_value_t = DEFAULT_TELEMETRY_PORT)]
        port: u16,
        /// Optional fallback loopback port if primary refuses connection
        #[arg(long, default_value_t = DEFAULT_TELEMETRY_FALLBACK_PORT)]
        fallback_port: u16,
        /// Optional local shared hook token (falls back to env ASTEROIDE_HOOK_TOKEN)
        #[arg(long)]
        token: Option<String>,
    },
    /// Print detected local Radar telemetry sources as JSON
    Status,
    /// Alias for status
    Detect,
    /// Print a one-shot JSON snapshot of the Live Agent Radar graph
    RadarSnapshot {
        #[arg(long, default_value = "24h")]
        window: String,
    },
}

#[tokio::main]
async fn main() {
    let cli = Cli::parse();
    let app_root = cli
        .app_root
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));

    let result = match cli.command.unwrap_or(Commands::Radar { port: 4310 }) {
        Commands::Radar { port } => run_radar_server(&app_root, port).await,
        Commands::Mcp => run_mcp().await,
        Commands::HookBridge {
            provider,
            port,
            fallback_port,
            token,
        } => {
            let tok = token.or_else(|| std::env::var("ASTEROIDE_HOOK_TOKEN").ok());
            hook_bridge::run_hook_bridge(&provider, port, Some(fallback_port), tok.as_deref());
            Ok(())
        }
        Commands::Status | Commands::Detect => run_status(&app_root),
        Commands::RadarSnapshot { window } => run_radar_snapshot(&window),
    };

    if let Err(err) = result {
        eprintln!("asteroide-cli error: {err}");
        std::process::exit(1);
    }
}

async fn run_radar_server(app_root: &Path, port: u16) -> Result<(), String> {
    let prefs_store = PrefsStore::new_default();
    let prefs = prefs_store.load_or_default();
    let initial_workspace = prefs
        .last_workspace_path
        .as_deref()
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .unwrap_or_else(|| app_root.to_path_buf());

    let radar_cfg = RadarConfig {
        retention_days: prefs.radar_retention_days,
        ..Default::default()
    };
    let db = RadarDb::open_default().map_err(|e| e.to_string())?;
    let radar = RadarService::start(db, ProviderRoots::detect_user_home(), radar_cfg);
    configure_limits(&radar, &prefs);
    configure_sources(&radar, &prefs);
    let feed = FeedService::new(radar.clone(), FeedRoots::detect(&initial_workspace));
    let token = generate_session_token();
    let logs = LogBuffer::new();
    logs.info(
        "server",
        format!(
            "Started local read-only Radar & Inspector for {}",
            initial_workspace.display()
        ),
    );

    let cancel = CancellationToken::new();
    let telemetry_handle = if prefs.telemetry.auto_start {
        let opt_token = prefs.telemetry.require_token.then(generate_session_token);
        match start_telemetry_server(
            radar.clone(),
            feed.clone(),
            &prefs.telemetry,
            &prefs.locale,
            opt_token,
            cancel.clone(),
        )
        .await
        {
            Ok(h) => {
                logs.info(
                    "telemetry",
                    format!("Telemetry Hub listening on http://{}", h.bound_addr),
                );
                println!(
                    "Local Telemetry Hub (read-only OTLP + Hooks) on http://{}",
                    h.bound_addr
                );
                Some(h)
            }
            Err(err) => {
                logs.warn("telemetry", format!("Telemetry Hub unavailable: {err}"));
                eprintln!("Telemetry Hub listener unavailable: {err}");
                None
            }
        }
    } else {
        None
    };

    let state = AppState {
        workspace: WorkspaceState::new(initial_workspace, Some(prefs_store)),
        radar: radar.clone(),
        feed: feed.clone(),
        logs,
        session_token: Some(token.clone()),
    };
    let (addr, handle) = start_loopback_server(state, port, cancel.clone())
        .await
        .map_err(|e| e.to_string())?;

    println!("AsteroIDE Local Agent Radar & Inspector listening on http://{addr}/");
    println!("Open: http://{addr}/#token={token}");
    println!("Scripts must send the header `Authorization: Bearer <token>`.");
    println!("Press Ctrl+C to stop cleanly.");

    let _ = tokio::signal::ctrl_c().await;
    cancel.cancel();
    if let Some(th) = telemetry_handle {
        th.shutdown();
    }
    feed.shutdown();
    radar.shutdown();
    let _ = handle.await;
    Ok(())
}

async fn run_mcp() -> Result<(), String> {
    let db = RadarDb::open_default().map_err(|e| e.to_string())?;
    let radar = RadarService::start(
        db,
        ProviderRoots::detect_user_home(),
        RadarConfig::default(),
    );
    let served = asteroide_mcp::serve_mcp_stdio(radar.clone()).await;
    radar.shutdown();
    served
}

fn run_status(app_root: &Path) -> Result<(), String> {
    let db = RadarDb::open_default().map_err(|e| e.to_string())?;
    let radar = RadarService::start(
        db,
        ProviderRoots::detect_user_home(),
        RadarConfig::default(),
    );
    let sources = radar.get_sources().map_err(|e| e.to_string())?;
    radar.shutdown();

    let combined = serde_json::json!({
        "engine": "asteroide-rs",
        "mode": "local-readonly",
        "workspacePath": app_root,
        "radarSources": sources
    });
    println!(
        "{}",
        serde_json::to_string_pretty(&combined).map_err(|e| e.to_string())?
    );
    Ok(())
}

fn run_radar_snapshot(window: &str) -> Result<(), String> {
    let db = RadarDb::open_default().map_err(|e| e.to_string())?;
    let radar = RadarService::start(
        db,
        ProviderRoots::detect_user_home(),
        RadarConfig::default(),
    );
    radar.refresh_now();
    let snap = radar
        .get_snapshot(window, window == "live", None, None)
        .map_err(|e| e.to_string())?;
    radar.shutdown();
    println!(
        "{}",
        serde_json::to_string_pretty(&snap).map_err(|e| e.to_string())?
    );
    Ok(())
}
