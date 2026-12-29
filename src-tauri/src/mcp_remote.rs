//! Stateless Streamable HTTP for the open desktop project. A user-managed
//! HTTPS tunnel can forward to this ephemeral loopback listener.
use super::{call_frontend, handle_rpc_message, tools_snapshot, HEADLESS_MODE};
use axum::{
    body::to_bytes,
    extract::{Request, State},
    http::{header, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::any,
    Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::Duration;
use subtle::ConstantTimeEq;
use tauri::{AppHandle, WebviewWindow};
use tokio::{net::TcpListener, sync::Semaphore, task::JoinHandle, time::timeout};

const VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26"];
type Dispatch = dyn Fn(&str, Value) -> Result<Value, String> + Send + Sync;

struct Endpoint {
    host: String,
    authorization: String,
    enabled: AtomicBool,
    tools: Vec<Value>,
    dispatch: Box<Dispatch>,
    call: Semaphore,
}

struct Sharing {
    id: String,
    endpoint: Arc<Endpoint>,
    listener: JoinHandle<()>,
}

static ACTIVE: Mutex<Option<Sharing>> = Mutex::new(None);

impl Drop for Sharing {
    fn drop(&mut self) {
        // Also revoke requests on existing keep-alive connections.
        self.endpoint.enabled.store(false, Ordering::SeqCst);
        self.listener.abort();
    }
}

pub(crate) fn stop(id: Option<&str>) {
    let mut active = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
    if id.is_none() || active.as_ref().map(|s| s.id.as_str()) == id {
        *active = None;
    }
}

#[tauri::command]
pub fn remote_mcp_stop(window: WebviewWindow, id: String) -> Result<(), String> {
    crate::ensure_main_window(&window)?;
    stop(Some(&id));
    Ok(())
}

fn random_key() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

#[tauri::command]
pub async fn remote_mcp_start(
    window: WebviewWindow,
    app: AppHandle,
    writes: bool,
) -> Result<Value, String> {
    crate::ensure_main_window(&window)?;
    if HEADLESS_MODE.load(Ordering::SeqCst) {
        return Err("Remote MCP requires the desktop window.".into());
    }
    let id = random_key()?;
    let token = random_key()?;
    let session = id.clone();
    let sharing = listen(
        id.clone(),
        &token,
        writes,
        tools_snapshot(),
        Box::new(move |name, args| call_frontend(&app, name, args, Some(&session))),
    )
    .await?;
    let host = sharing.endpoint.host.clone();
    let mut active = ACTIVE.lock().map_err(|e| e.to_string())?;
    if active.is_some() {
        return Err("A project is already shared.".into());
    }
    *active = Some(sharing);
    let local_helper = cfg!(windows)
        && std::env::var_os("LOCALAPPDATA")
            .map(std::path::PathBuf::from)
            .is_some_and(|p| p.join("CopasTool/bin/cloudflared.exe").is_file());
    Ok(json!({ "id": id, "token": token, "host": host, "localHelper": local_helper }))
}

fn allowed(name: &str, writes: bool) -> bool {
    match name {
        "get_project_info" | "get_lines" | "get_context" | "search_lines" | "get_glossary"
        | "get_harness_status" | "run_validation" => true,
        "apply_translations" | "clear_translations" | "update_glossary" => writes,
        _ => false,
    }
}

async fn listen(
    id: String,
    token: &str,
    writes: bool,
    mut tools: Vec<Value>,
    dispatch: Box<Dispatch>,
) -> Result<Sharing, String> {
    tools.retain(|t| t["name"].as_str().is_some_and(|name| allowed(name, writes)));
    if tools.is_empty() {
        return Err("MCP tools are not ready.".into());
    }
    let socket = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|e| e.to_string())?;
    let host = socket.local_addr().map_err(|e| e.to_string())?.to_string();
    let endpoint = Arc::new(Endpoint {
        host,
        authorization: format!("Bearer {token}"),
        enabled: AtomicBool::new(true),
        tools,
        dispatch,
        call: Semaphore::new(1),
    });
    let router = Router::new()
        .route("/mcp", any(request))
        .with_state(endpoint.clone());
    let listener = tokio::spawn(async move {
        let _ = axum::serve(socket, router).await;
    });
    Ok(Sharing {
        id,
        endpoint,
        listener,
    })
}

async fn request(State(ep): State<Arc<Endpoint>>, req: Request) -> Response {
    let headers = req.headers();
    if headers.contains_key(header::ORIGIN)
        || headers.get(header::HOST).map(HeaderValue::as_bytes) != Some(ep.host.as_bytes())
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let auth = headers
        .get(header::AUTHORIZATION)
        .map(HeaderValue::as_bytes)
        .unwrap_or_default();
    if !ep.enabled.load(Ordering::SeqCst) || !bool::from(auth.ct_eq(ep.authorization.as_bytes())) {
        return (
            StatusCode::UNAUTHORIZED,
            [(header::WWW_AUTHENTICATE, "Bearer")],
        )
            .into_response();
    }
    if req.method() != Method::POST {
        return (StatusCode::METHOD_NOT_ALLOWED, [(header::ALLOW, "POST")]).into_response();
    }
    if headers
        .get("mcp-protocol-version")
        .is_some_and(|v| !VERSIONS.iter().any(|s| v == *s))
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let mime = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default();
    if !mime.trim().eq_ignore_ascii_case("application/json") {
        return StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response();
    }
    let body = match timeout(
        Duration::from_secs(10),
        to_bytes(req.into_body(), 1024 * 1024),
    )
    .await
    {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(_)) => return StatusCode::PAYLOAD_TOO_LARGE.into_response(),
        Err(_) => return StatusCode::REQUEST_TIMEOUT.into_response(),
    };
    let Ok(mut msg) = serde_json::from_slice::<Value>(&body) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    if msg["jsonrpc"] != "2.0"
        || !msg["method"].is_string()
        || msg
            .get("id")
            .is_some_and(|id| !id.is_number() && !id.is_string())
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    if msg.get("id").is_none() {
        return StatusCode::ACCEPTED.into_response();
    }
    if msg["method"] == "initialize" {
        if !msg["params"].is_object() {
            return StatusCode::BAD_REQUEST.into_response();
        }
        if !VERSIONS
            .iter()
            .any(|v| msg["params"]["protocolVersion"] == *v)
        {
            msg["params"]["protocolVersion"] = json!(VERSIONS[0]);
        }
    }
    let worker = ep.clone();
    let result = tokio::task::spawn_blocking(move || {
        handle_rpc_message(&msg, &worker.tools, &mut |name, args| {
            if !worker.tools.iter().any(|t| t["name"] == name) {
                return Err("Tool unavailable for this share.".into());
            }
            let _permit = worker
                .call
                .try_acquire()
                .map_err(|_| "Another tool is running.")?;
            if !worker.enabled.load(Ordering::SeqCst) {
                return Err("Sharing stopped.".into());
            }
            (worker.dispatch)(name, args)
        })
    })
    .await;
    if !ep.enabled.load(Ordering::SeqCst) {
        return StatusCode::GONE.into_response();
    }
    match result {
        Ok(Some(value)) => (
            [
                (header::CONTENT_TYPE, "application/json"),
                (header::CACHE_CONTROL, "no-store"),
            ],
            value.to_string(),
        )
            .into_response(),
        _ => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    async fn post(host: &str, headers: &str, msg: Value) -> (u16, Value) {
        let mut stream = TcpStream::connect(host).await.unwrap();
        let body = msg.to_string();
        let request = format!(
            "POST /mcp HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\nContent-Type: application/json\r\n{headers}Content-Length: {}\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).await.unwrap();
        let (head, data) = response.split_once("\r\n\r\n").unwrap();
        (
            head[9..12].parse().unwrap(),
            serde_json::from_str(data).unwrap_or(Value::Null),
        )
    }

    #[tokio::test]
    async fn loopback_project_share() {
        let tools = [
            "get_lines",
            "apply_translations",
            "open_project",
            "list_projects",
            "new_tool",
        ]
        .map(|name| json!({"name": name}))
        .to_vec();
        let token = random_key().unwrap();
        let auth = format!("Authorization: Bearer {token}\r\n");
        let share = listen(
            "test".into(),
            &token,
            false,
            tools.clone(),
            Box::new(|name, args| {
                assert_eq!(name, "get_lines");
                assert_eq!(args["start"], 1);
                Ok(json!({"lines": ["sample"]}))
            }),
        )
        .await
        .unwrap();
        let host = share.endpoint.host.clone();
        assert!(host.starts_with("127.0.0.1:"));
        let list = json!({"jsonrpc":"2.0","id":1,"method":"tools/list"});
        for (headers, expected) in [
            (String::new(), 401),
            (
                format!("Authorization: Bearer {}\r\n", random_key().unwrap()),
                401,
            ),
            (format!("{auth}Origin: https://example.org\r\n"), 403),
            (format!("{auth}MCP-Protocol-Version: unknown\r\n"), 400),
        ] {
            assert_eq!(post(&host, &headers, list.clone()).await.0, expected);
        }
        let init = json!({"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18"}});
        assert_eq!(
            post(&host, &auth, init).await.1["result"]["protocolVersion"],
            "2025-06-18"
        );
        let notification = json!({"jsonrpc":"2.0","method":"notifications/initialized"});
        assert_eq!(post(&host, &auth, notification).await.0, 202);
        assert_eq!(
            post(&host, &auth, list.clone()).await.1["result"]["tools"],
            json!([{"name":"get_lines"}])
        );
        let call = |name: &str| json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name": name,"arguments":{"start":1}}});
        let read = post(&host, &auth, call("get_lines")).await.1;
        assert_eq!(
            read["result"]["content"][0]["text"],
            r#"{"lines":["sample"]}"#
        );
        for name in ["open_project", "apply_translations", "new_tool"] {
            assert_eq!(
                post(&host, &auth, call(name)).await.1["result"]["isError"],
                true
            );
        }
        let endpoint = share.endpoint.clone();
        let listener = share.listener.abort_handle();
        *ACTIVE.lock().unwrap() = Some(share);
        stop(Some("stale"));
        assert!(endpoint.enabled.load(Ordering::SeqCst));
        stop(Some("test"));
        assert!(!endpoint.enabled.load(Ordering::SeqCst));
        tokio::task::yield_now().await;
        assert!(listener.is_finished());
        assert!(TcpStream::connect(&host).await.is_err());
        let new_token = random_key().unwrap();
        let edit = listen(
            "edit".into(),
            &new_token,
            true,
            tools,
            Box::new(|_, _| Ok(json!(1))),
        )
        .await
        .unwrap();
        assert_eq!(post(&edit.endpoint.host, &auth, list).await.0, 401);
        assert_eq!(edit.endpoint.tools.len(), 2);
        assert_eq!(edit.endpoint.tools[1]["name"], "apply_translations");
    }
}
