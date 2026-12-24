mod adapters;
mod api;
mod config;
mod db;
mod router;
mod state;
mod tester;
mod tunnels;

use axum::http::{header, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post};
use axum::Router;
use rust_embed::RustEmbed;
use std::net::SocketAddr;
use std::path::PathBuf;
use tower_http::cors::{Any, CorsLayer};
use tower_http::trace::TraceLayer;
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;

#[derive(RustEmbed)]
#[folder = "ui/dist"]
struct EmbeddedUi;

#[tokio::main]
async fn main() {
    let _ = dotenvy::dotenv();

    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("fastrouter=info,tower_http=warn")),
        )
        .init();

    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(8080);

    let providers_dir = PathBuf::from(
        std::env::var("PROVIDERS_DIR").unwrap_or_else(|_| "./providers".to_string()),
    );
    let database_url = std::env::var("DATABASE_URL")
        .unwrap_or_else(|_| "sqlite://data/fastrouter.db?mode=rwc".to_string());
    let env_admin_password = std::env::var("ADMIN_PASSWORD")
        .ok()
        .filter(|s| !s.trim().is_empty());

    let db = db::Database::connect_and_migrate(&database_url)
        .await
        .expect("Failed to initialize database");
    let log_tx = db.clone().spawn_log_writer();

    let app_state = state::AppState::new(port, providers_dir, db, log_tx, env_admin_password);

    for h in app_state.db.load_model_health().await {
        app_state.health.insert(h.model_key.clone(), h);
    }

    config::load_all_providers(&app_state);
    let _watcher = config::start_provider_watcher(app_state.clone());

    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any);

    let app = Router::new()
        .route("/health", get(api::v1::health))
        .route("/v1/models", get(api::v1::list_models))
        .route("/v1/chat/completions", post(api::v1::chat_completions))
        .route("/v1/embeddings", post(api::v1::embeddings))
        .route("/v1/images/generations", post(api::v1::images_generations))
        .route("/v1/videos/generations", post(api::v1::videos_generations))
        .route("/v1/videos/{job_id}", get(api::v1::videos_status))
        .route("/v1/audio/speech", post(api::v1::audio_speech))
        .route("/v1/audio/transcriptions", post(api::v1::audio_transcriptions))
        .route("/admin/auth/status", get(api::admin::auth_status))
        .route("/admin/auth/login", post(api::admin::auth_login))
        .route("/admin/auth/logout", post(api::admin::auth_logout))
        .route("/admin/auth/setup", post(api::admin::auth_setup))
        .route("/admin/auth/disable", post(api::admin::auth_disable))
        .route("/admin/endpoint", get(api::admin::get_endpoint))
        .route("/admin/endpoint/tunnel/enable", post(api::admin::tunnel_enable))
        .route("/admin/endpoint/tunnel/disable", post(api::admin::tunnel_disable))
        .route("/admin/endpoint/tailscale/enable", post(api::admin::tailscale_enable))
        .route("/admin/endpoint/tailscale/disable", post(api::admin::tailscale_disable))
        .route("/admin/endpoint/manual-url", post(api::admin::set_manual_url))
        .route("/admin/metrics", get(api::admin::get_metrics))
        .route("/admin/providers", get(api::admin::list_providers).post(api::admin::save_provider))
        .route("/admin/providers/{id}", delete(api::admin::delete_provider))
        .route("/admin/providers/{id}/discover", post(api::admin::discover_provider_models))
        .route("/admin/keys", get(api::admin::list_provider_keys).post(api::admin::add_provider_key))
        .route("/admin/keys/{id}", delete(api::admin::delete_provider_key))
        .route("/admin/keys/{id}/reset", post(api::admin::reset_provider_key))
        .route("/admin/models", get(api::admin::list_models_admin))
        .route("/admin/models/reset-circuit", post(api::admin::reset_model_circuit))
        .route("/admin/combos", get(api::admin::list_combos).post(api::admin::save_combo))
        .route("/admin/combos/{id}", delete(api::admin::delete_combo))
        .route("/admin/combos/{id}/test", post(api::admin::test_combo))
        .route("/admin/tests/run", post(api::admin::run_tests))
        .route("/admin/tests/{job_id}/stream", get(api::admin::stream_test))
        .route("/admin/tests/{job_id}/cancel", post(api::admin::cancel_test))
        .route("/admin/logs", get(api::admin::list_logs).delete(api::admin::clear_logs))
        .route("/admin/logs/stream", get(api::admin::stream_logs))
        .route(
            "/admin/virtual-keys",
            get(api::admin::list_virtual_keys).post(api::admin::create_virtual_key),
        )
        .route(
            "/admin/virtual-keys/{id}",
            patch(api::admin::patch_virtual_key).delete(api::admin::delete_virtual_key),
        )
        .route("/admin/virtual-keys/{id}/regenerate", post(api::admin::regenerate_virtual_key))
        .route(
            "/admin/settings/virtual-key-enforcement",
            post(api::admin::set_virtual_key_enforcement),
        )
        .fallback(serve_embedded_ui)
        .layer(cors)
        .layer(TraceLayer::new_for_http())
        .with_state(app_state.clone());

    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    info!("FastRouter listening on http://{addr}");

    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("Failed to bind TCP listener");

    let shutdown_state = app_state.clone();
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            let _ = tokio::signal::ctrl_c().await;
            warn!("Shutting down FastRouter...");
            shutdown_state.tunnels.shutdown().await;
        })
        .await
        .expect("Server exited with error");
}

async fn serve_embedded_ui(uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    if path.starts_with("api/") || path.starts_with("admin/") || path.starts_with("v1/") {
        return (
            StatusCode::NOT_FOUND,
            axum::Json(serde_json::json!({
                "error": {
                    "message": "Endpoint not found",
                    "type": "not_found_error",
                    "code": "not_found"
                }
            })),
        )
            .into_response();
    }

    let candidate = if path.is_empty() { "index.html" } else { path };
    if let Some(content) = EmbeddedUi::get(candidate) {
        let mime = mime_guess::from_path(candidate).first_or_octet_stream();
        return Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, mime.as_ref())
            .body(axum::body::Body::from(content.data.into_owned()))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
    }

    if let Some(index) = EmbeddedUi::get("index.html") {
        return Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
            .body(axum::body::Body::from(index.data.into_owned()))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
    }

    (
        StatusCode::NOT_FOUND,
        "Embedded UI not found. Build ui/ with `cd ui && npm run build` first.",
    )
        .into_response()
}
