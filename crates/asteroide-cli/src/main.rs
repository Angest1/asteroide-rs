use asteroide_domain::radar::RadarConfig;
use asteroide_orchestrator::Orchestrator;
use asteroide_radar::feed::{FeedRoots, FeedService};
use asteroide_radar::{ProviderRoots, RadarService};
use asteroide_server::{generate_session_token, start_loopback_server, AppState};
use asteroide_store::{PrefsStore, RadarDb};
use clap::{Parser, Subcommand};
use std::path::PathBuf;
use tokio_util::sync::CancellationToken;

#[derive(Parser)]
#[command(
    name = "asteroide-cli",
    version,
    about = "AsteroIDE Rust CLI — Orchestrator control plane, MCP stdio server & Live Agent Radar"
)]
struct Cli {
    /// Application root containing config/ and .orchestrator/
    #[arg(long, global = true)]
    app_root: Option<PathBuf>,

    #[command(subcommand)]
    command: Option<Commands>,
}

#[derive(Subcommand)]
enum Commands {
    /// Start the local loopback web UI in Orchestrator mode (headless, no Tauri window)
    Ui {
        #[arg(long, default_value_t = 4310)]
        port: u16,
    },
    /// Start directly in passive Live Agent Radar mode (zero-orchestrator)
    Radar {
        #[arg(long, default_value_t = 4310)]
        port: u16,
    },
    /// Start the strict stdio JSON-RPC MCP server
    Mcp,
    /// Internal: stdio permission-prompt bridge for Claude Code
    PermissionBridge,
    /// Print detected native harnesses, pipeline config, and Radar sources as JSON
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

    let result = match cli.command.unwrap_or(Commands::Ui { port: 4310 }) {
        Commands::Ui { port } => run_server(&app_root, port, "orchestrator").await,
        Commands::Radar { port } => run_server(&app_root, port, "radar").await,
        Commands::Mcp => run_mcp(&app_root).await,
        Commands::PermissionBridge => asteroide_mcp::serve_permission_bridge_stdio()
            .await
            .map_err(|e| e.to_string()),
        Commands::Status | Commands::Detect => run_status(&app_root).await,
        Commands::RadarSnapshot { window } => run_radar_snapshot(&window),
    };

    if let Err(err) = result {
        eprintln!("asteroide-cli error: {err}");
        std::process::exit(1);
    }
}

async fn run_server(app_root: &PathBuf, port: u16, default_mode: &str) -> Result<(), String> {
    let orchestrator = Orchestrator::native_default(app_root).map_err(|e| e.to_string())?;
    let prefs = PrefsStore::new_default().load_or_default();
    let radar_cfg = RadarConfig {
        retention_days: prefs.radar_retention_days,
        ..Default::default()
    };
    let db = RadarDb::open_default().map_err(|e| e.to_string())?;
    let radar = RadarService::start(db, ProviderRoots::detect_user_home(), radar_cfg);

    let feed = FeedService::new(radar.clone(), FeedRoots::detect(app_root));
    // Other programs of this computer can reach the port, so the API needs the token (`D-019`).
    let token = generate_session_token();

    let cancel = CancellationToken::new();
    let state = AppState {
        orchestrator,
        radar: radar.clone(),
        feed: feed.clone(),
        session_token: Some(token.clone()),
        default_mode: default_mode.to_string(),
    };
    let (addr, handle) = start_loopback_server(state, port, cancel.clone())
        .await
        .map_err(|e| e.to_string())?;

    let path_suffix = if default_mode == "radar" {
        "/radar"
    } else {
        "/"
    };
    println!(
        "AsteroIDE ({}) listening on http://{}{}",
        default_mode, addr, path_suffix
    );
    // After `#`, so the browser never sends it to a server nor saves it in a log.
    println!("Open: http://{addr}{path_suffix}#token={token}");
    println!("Scripts must send the header `Authorization: Bearer <token>`.");
    println!("Press Ctrl+C to stop cleanly.");

    let _ = tokio::signal::ctrl_c().await;
    cancel.cancel();
    feed.shutdown();
    radar.shutdown();
    let _ = handle.await;
    Ok(())
}

async fn run_mcp(app_root: &PathBuf) -> Result<(), String> {
    let orchestrator = Orchestrator::native_default(app_root).map_err(|e| e.to_string())?;
    let db = RadarDb::open_default().map_err(|e| e.to_string())?;
    let radar = RadarService::start(
        db,
        ProviderRoots::detect_user_home(),
        RadarConfig::default(),
    );
    let served = asteroide_mcp::serve_mcp_stdio(orchestrator, radar.clone())
        .await
        .map_err(|e| e.to_string());
    radar.shutdown();
    served
}

async fn run_status(app_root: &PathBuf) -> Result<(), String> {
    let orchestrator = Orchestrator::native_default(app_root).map_err(|e| e.to_string())?;
    let status = orchestrator
        .get_system_status()
        .await
        .map_err(|e| e.to_string())?;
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
        "workspacePath": status.workspace_path,
        "agents": status.agents,
        "activeRuns": status.active_runs,
        "taskCount": status.tasks.len(),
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
