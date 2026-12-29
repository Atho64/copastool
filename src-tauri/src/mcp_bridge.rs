//! Headless MCP server for CopasTool.
//!
//! The MCP client launches the app binary with `--mcp`; no window is shown and
//! stdout carries only JSON-RPC lines (logs go to stderr). The hidden Tauri
//! webview loads the normal frontend and registers the tool definitions; tool
//! calls are forwarded through a Tauri event to the same TypeScript core used
//! by the UI and harness.
//!
//! The Settings toggle is a permission flag stored by `mcp_set_permission`.
//! `main.rs` checks it before starting the headless app and refuses to run with
//! a clear stderr message when MCP is disabled.

use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Condvar, LazyLock, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, WebviewWindow};

#[cfg(desktop)]
#[path = "mcp_remote.rs"]
pub mod remote;

type PendingSender = mpsc::Sender<Result<Value, String>>;

static TOOLS: LazyLock<Mutex<Vec<Value>>> = LazyLock::new(|| Mutex::new(Vec::new()));
static TOOLS_READY: LazyLock<(Mutex<bool>, Condvar)> =
    LazyLock::new(|| (Mutex::new(false), Condvar::new()));
static PENDING: LazyLock<Mutex<HashMap<String, PendingSender>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static HEADLESS_MODE: AtomicBool = AtomicBool::new(false);

pub fn set_headless_mode(enabled: bool) {
    HEADLESS_MODE.store(enabled, Ordering::SeqCst);
}

fn permission_file_path() -> PathBuf {
    std::env::temp_dir().join("copastool-mcp-enabled")
}

/// Permission flag is set by the GUI Settings toggle and checked by `main.rs`
/// before the headless server is allowed to start.
pub fn permission_enabled() -> bool {
    fs::read_to_string(permission_file_path())
        .map(|s| s.trim() == "1")
        .unwrap_or(false)
}

fn set_permission_flag(enabled: bool) -> Result<(), String> {
    let path = permission_file_path();
    if enabled {
        fs::write(&path, b"1").map_err(|e| format!("Gagal menyimpan izin MCP: {}", e))
    } else {
        match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(format!("Gagal menghapus izin MCP: {}", err)),
        }
    }
}

fn tools_snapshot() -> Vec<Value> {
    TOOLS.lock().map(|t| t.clone()).unwrap_or_default()
}

fn tools_ready() -> bool {
    TOOLS_READY.0.lock().map(|v| *v).unwrap_or(false)
}

fn wait_tools_ready(timeout: Duration) -> bool {
    let (lock, cv) = &*TOOLS_READY;
    let guard = match lock.lock() {
        Ok(g) => g,
        Err(_) => return false,
    };
    if *guard {
        return true;
    }
    match cv.wait_timeout(guard, timeout) {
        Ok((guard, _)) => *guard,
        Err(_) => false,
    }
}

fn make_request_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("m{:x}", nanos)
}

#[tauri::command]
pub async fn mcp_set_permission(window: WebviewWindow, enabled: bool) -> Result<bool, String> {
    crate::ensure_main_window(&window)?;
    set_permission_flag(enabled)?;
    Ok(permission_enabled())
}

#[tauri::command]
pub async fn mcp_bridge_status(window: WebviewWindow) -> Result<Value, String> {
    crate::ensure_main_window(&window)?;
    Ok(json!({
        "permission": permission_enabled(),
        "tools_registered": tools_ready(),
        "headless": HEADLESS_MODE.load(Ordering::SeqCst),
    }))
}

#[tauri::command]
pub async fn mcp_bridge_register_tools(window: WebviewWindow, tools: Vec<Value>) -> Result<(), String> {
    crate::ensure_main_window(&window)?;
    // A reloaded webview has lost the in-memory project sharing session.
    #[cfg(desktop)]
    remote::stop(None);
    let mut list = TOOLS.lock().map_err(|e| e.to_string())?;
    *list = tools;
    {
        let mut ready = TOOLS_READY.0.lock().map_err(|e| e.to_string())?;
        *ready = true;
        TOOLS_READY.1.notify_all();
    }
    Ok(())
}

#[tauri::command]
pub async fn mcp_bridge_respond(
    window: WebviewWindow,
    id: String,
    ok: bool,
    result: Option<Value>,
    error: Option<String>,
) -> Result<(), String> {
    crate::ensure_main_window(&window)?;
    let sender = {
        let mut map = PENDING.lock().map_err(|e| e.to_string())?;
        map.remove(&id)
    };
    if let Some(tx) = sender {
        let payload = if ok {
            Ok(result.unwrap_or(Value::Null))
        } else {
            Err(error.unwrap_or_else(|| "Tool MCP gagal tanpa pesan error.".to_string()))
        };
        let _ = tx.send(payload);
    }
    Ok(())
}

fn call_frontend(
    app: &AppHandle,
    name: &str,
    arguments: Value,
    remote_id: Option<&str>,
) -> Result<Value, String> {
    let id = make_request_id();
    // An event queued while the webview is suspended must not grant a new
    // approval period after the HTTP request has already timed out.
    let deadline = remote_id.map(|_| {
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64 + 80_000
    });
    let (tx, rx) = mpsc::channel::<Result<Value, String>>();
    {
        let mut map = PENDING.lock().map_err(|e| e.to_string())?;
        map.insert(id.clone(), tx);
    }
    let emitted = app.emit(
        "mcp-tool-call",
        json!({
            "id": id, "name": name, "args": arguments,
            "remoteId": remote_id, "deadline": deadline
        }),
    );
    if let Err(err) = emitted {
        if let Ok(mut map) = PENDING.lock() {
            map.remove(&id);
        }
        return Err(format!("Gagal mengirim event ke UI CopasTool: {}", err));
    }
    let timeout = if remote_id.is_some() { 90 } else { 300 };
    match rx.recv_timeout(Duration::from_secs(timeout)) {
        Ok(result) => result,
        Err(_) => {
            if let Ok(mut map) = PENDING.lock() {
                map.remove(&id);
            }
            Err("Timeout menunggu jawaban UI CopasTool.".to_string())
        }
    }
}

fn error_response(id: Value, code: i64, message: String) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message }
    })
}

fn tool_text_result(value: Value, is_error: bool) -> Value {
    let text = match value {
        Value::String(s) => s,
        other => other.to_string(),
    };
    let mut result = json!({
        "content": [{ "type": "text", "text": text }]
    });
    if is_error {
        result["isError"] = Value::Bool(true);
    }
    result
}

/// Pure JSON-RPC handler shared by the stdio loop and unit tests.
fn handle_rpc_message<F>(
    msg: &Value,
    tools: &[Value],
    call_tool: &mut F,
) -> Option<Value>
where
    F: FnMut(&str, Value) -> Result<Value, String>,
{
    let id = match msg.get("id") {
        Some(v) if !v.is_null() => v.clone(),
        _ => return None, // notification
    };
    let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let response = match method {
        "initialize" => {
            let requested = msg
                .get("params")
                .and_then(|p| p.get("protocolVersion"))
                .and_then(|v| v.as_str())
                .unwrap_or("2024-11-05");
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": requested,
                    "capabilities": { "tools": {} },
                    "serverInfo": {
                        "name": "copastool",
                        "version": env!("CARGO_PKG_VERSION")
                    }
                }
            })
        }
        "ping" => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
        "tools/list" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "tools": tools }
        }),
        "tools/call" => {
            let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));
            let name = params
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let arguments = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            if name.is_empty() {
                error_response(id, -32602, "Parameter tool name kosong.".to_string())
            } else {
                match call_tool(&name, arguments) {
                    Ok(value) => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": tool_text_result(value, false)
                    }),
                    Err(err) => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": tool_text_result(Value::String(err), true)
                    }),
                }
            }
        }
        other => error_response(id, -32601, format!("Method MCP tidak dikenal: {}", other)),
    };
    Some(response)
}

fn write_response<W: Write>(writer: &mut W, response: &Value) {
    let line = response.to_string();
    let _ = writeln!(writer, "{}", line);
    let _ = writer.flush();
}

/// Start the headless stdio loop. Called from the Tauri setup hook only when
/// the process was launched with `--mcp` (permission already checked by main).
pub fn start_headless(app: AppHandle) {
    if !permission_enabled() {
        eprintln!(
            "[mcp] Izin MCP mati. Aktifkan \"MCP server lokal\" di Pengaturan CopasTool (Skill & MCP) sebelum menjalankan --mcp."
        );
        app.exit(2);
        return;
    }
    thread::spawn(move || {
        eprintln!("[mcp] CopasTool MCP server (headless) siap; stdout hanya JSON-RPC.");
        let stdin = std::io::stdin();
        let reader = BufReader::new(stdin.lock());
        let stdout = std::io::stdout();
        let mut writer = stdout.lock();
        for line in reader.lines() {
            let line = match line {
                Ok(l) => l,
                Err(err) => {
                    eprintln!("[mcp] Gagal membaca stdin: {}", err);
                    break;
                }
            };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let msg: Value = match serde_json::from_str(trimmed) {
                Ok(v) => v,
                Err(err) => {
                    let resp = error_response(Value::Null, -32700, format!("Parse error: {}", err));
                    write_response(&mut writer, &resp);
                    continue;
                }
            };
            let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
            if method == "tools/list" || method == "tools/call" {
                if !wait_tools_ready(Duration::from_secs(30)) {
                    let id = msg.get("id").cloned().unwrap_or(Value::Null);
                    let resp = error_response(
                        id,
                        -32000,
                        "Frontend CopasTool belum siap (tools belum terdaftar).".to_string(),
                    );
                    write_response(&mut writer, &resp);
                    continue;
                }
            }
            let tools = tools_snapshot();
            let mut call_tool = |name: &str, arguments: Value| -> Result<Value, String> {
                call_frontend(&app, name, arguments, None)
            };
            if let Some(resp) = handle_rpc_message(&msg, &tools, &mut call_tool) {
                write_response(&mut writer, &resp);
            }
        }
        eprintln!("[mcp] stdin ditutup; keluar.");
        app.exit(0);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tools_fixture() -> Vec<Value> {
        vec![json!({
            "name": "get_project_info",
            "description": "Info proyek terbuka",
            "inputSchema": { "type": "object", "properties": {} }
        })]
    }

    #[test]
    fn initialize_advertises_tools_and_echoes_protocol() {
        let mut call = |_name: &str, _args: Value| Ok(json!({}));
        let msg = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": { "protocolVersion": "2024-11-05" }
        });
        let resp = handle_rpc_message(&msg, &tools_fixture(), &mut call).expect("response");
        assert_eq!(resp["jsonrpc"], "2.0");
        assert_eq!(resp["id"], 1);
        assert_eq!(resp["result"]["protocolVersion"], "2024-11-05");
        assert!(resp["result"]["capabilities"]["tools"].is_object());
        assert_eq!(resp["result"]["serverInfo"]["name"], "copastool");
    }

    #[test]
    fn notification_has_no_response() {
        let mut call = |_name: &str, _args: Value| Ok(json!({}));
        let msg = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        assert!(handle_rpc_message(&msg, &tools_fixture(), &mut call).is_none());
    }

    #[test]
    fn tools_list_and_call_flow() {
        let mut call = |name: &str, args: Value| -> Result<Value, String> {
            assert_eq!(name, "get_project_info");
            assert_eq!(args["x"], 7);
            Ok(json!({ "ok": true, "info": { "name": "Test" } }))
        };
        let list = handle_rpc_message(
            &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
            &tools_fixture(),
            &mut call,
        )
        .expect("list response");
        assert_eq!(list["result"]["tools"][0]["name"], "get_project_info");

        let call_resp = handle_rpc_message(
            &json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": { "name": "get_project_info", "arguments": { "x": 7 } }
            }),
            &tools_fixture(),
            &mut call,
        )
        .expect("call response");
        assert_eq!(call_resp["id"], 3);
        assert!(call_resp["result"].get("isError").is_none());
        let text = call_resp["result"]["content"][0]["text"]
            .as_str()
            .expect("text content");
        let parsed: Value = serde_json::from_str(text).expect("json text");
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["info"]["name"], "Test");
    }

    #[test]
    fn tool_error_and_unknown_method() {
        let mut call = |_name: &str, _args: Value| -> Result<Value, String> {
            Err("Tool MCP tidak dikenal".to_string())
        };
        let err_resp = handle_rpc_message(
            &json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": { "name": "missing", "arguments": {} }
            }),
            &tools_fixture(),
            &mut call,
        )
        .expect("error response");
        assert_eq!(err_resp["result"]["isError"], true);
        assert!(err_resp["result"]["content"][0]["text"]
            .as_str()
            .unwrap_or("")
            .contains("tidak dikenal"));

        let unknown = handle_rpc_message(
            &json!({ "jsonrpc": "2.0", "id": 5, "method": "resources/list" }),
            &tools_fixture(),
            &mut call,
        )
        .expect("unknown method response");
        assert_eq!(unknown["error"]["code"], -32601);
    }
}
