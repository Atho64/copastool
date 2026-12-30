//! CopasTool native (Tauri) backend.
//!
//! Security model
//! --------------
//! Every command below is reachable only through the IPC bridge. That bridge is
//! restricted to the trusted main window (`src-tauri/capabilities/default.json`
//! -> `"windows": ["main"]`), and on top of that each command re-checks the
//! calling window label here. A remote page loaded into any child webview
//! therefore can never reach the filesystem, no matter how the capabilities
//! files are configured.
//!
//! Extra guards:
//!   * Native storage paths are sanitized against `..` and absolute paths.

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use std::fs;
use std::path::PathBuf;
use tauri::Manager;

pub mod project_store;
pub mod proofread;
pub mod qa;
pub mod skills;
pub mod mcp_bridge;

/// Label of the trusted application window (created in `tauri.conf.json`).
const MAIN_WINDOW_LABEL: &str = "main";

/// Rejects any call that did not originate from the trusted main window.
pub(crate) fn ensure_main_window(window: &tauri::WebviewWindow) -> Result<(), String> {
    if window.label() == MAIN_WINDOW_LABEL {
        Ok(())
    } else {
        Err(format!(
            "Perintah ini hanya boleh dipanggil dari jendela utama CopasTool (dipanggil dari \"{}\").",
            window.label()
        ))
    }
}


/// Normalizes a frontend-supplied relative path and blocks traversal/absolute paths.
fn sanitize_relative_path(name: &str) -> Result<PathBuf, String> {
    let mut relative = PathBuf::new();
    for part in name.replace('\\', "/").split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return Err("Path traversal (..) tidak diizinkan.".to_string());
        }
        if part.contains(':') {
            return Err("Path absolut tidak diizinkan.".to_string());
        }
        relative.push(part);
    }
    if relative.as_os_str().is_empty() {
        return Err("Nama file tidak valid.".to_string());
    }
    Ok(relative)
}

pub(crate) fn get_storage_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("storage");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// Resolves a frontend-supplied relative path inside the app storage directory.
pub(crate) fn resolve_storage_path(app: &tauri::AppHandle, name: &str) -> Result<PathBuf, String> {
    let dir = get_storage_dir(app)?;
    let target = dir.join(sanitize_relative_path(name)?);
    // Defense in depth: the resolved path must stay inside the storage directory.
    if !target.starts_with(&dir) {
        return Err("Path di luar folder penyimpanan tidak diizinkan.".to_string());
    }
    Ok(target)
}

#[tauri::command]
async fn native_save_file(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    name: String,
    content: String,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    let target_path = resolve_storage_path(&app, &name)?;
    tokio::task::spawn_blocking(move || {
        let bytes = BASE64
            .decode(content.as_bytes())
            .map_err(|e| format!("Payload biner tidak valid (base64): {}", e))?;
        project_store::atomic_write_bytes(&target_path, &bytes)
    })
    .await
    .map_err(|e| format!("Task simpan file gagal: {}", e))?
}

#[tauri::command]
async fn native_save_file_text(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    name: String,
    content: String,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    let target_path = resolve_storage_path(&app, &name)?;
    tokio::task::spawn_blocking(move || {
        project_store::atomic_write_bytes(&target_path, content.as_bytes())
    })
    .await
    .map_err(|e| format!("Task simpan file teks gagal: {}", e))?
}

#[tauri::command]
async fn native_read_file(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    name: String,
) -> Result<tauri::ipc::Response, String> {
    ensure_main_window(&window)?;
    let target_path = resolve_storage_path(&app, &name)?;
    let bytes = tokio::task::spawn_blocking(move || {
        if !target_path.exists() {
            return Err("File not found".to_string());
        }
        fs::read(&target_path).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task baca file gagal: {}", e))??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
async fn native_read_file_text(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    name: String,
) -> Result<String, String> {
    ensure_main_window(&window)?;
    let target_path = resolve_storage_path(&app, &name)?;
    tokio::task::spawn_blocking(move || {
        if !target_path.exists() {
            return Err("File not found".to_string());
        }
        fs::read_to_string(&target_path).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task baca file teks gagal: {}", e))?
}

#[tauri::command]
async fn native_delete_file(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    name: String,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    let target_path = resolve_storage_path(&app, &name)?;
    if target_path.exists() {
        if target_path.is_dir() {
            fs::remove_dir_all(&target_path).map_err(|e| e.to_string())?;
        } else {
            fs::remove_file(&target_path).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
async fn native_list_files(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    subpath: Option<String>,
) -> Result<Vec<String>, String> {
    ensure_main_window(&window)?;
    let dir = match subpath.as_deref() {
        Some(s) if !s.trim().is_empty() => resolve_storage_path(&app, s)?,
        _ => get_storage_dir(&app)?,
    };
    let mut files = Vec::new();
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            if let Ok(file_name) = entry.file_name().into_string() {
                files.push(file_name);
            }
        }
    }
    Ok(files)
}

/// Resolves a frontend-supplied filename inside a user-picked absolute folder.
/// The folder always originates from a native directory dialog that only the
/// main window can open (tauri-plugin-dialog + `dialog:allow-open`), so the
/// filename itself is what gets sanitized here.
fn resolve_picked_path(folder: &str, name: &str) -> Result<PathBuf, String> {
    let dir = PathBuf::from(folder);
    if !dir.is_absolute() {
        return Err("Folder tujuan tidak valid.".to_string());
    }
    let target = dir.join(sanitize_relative_path(name)?);
    // Defense in depth: the resolved path must stay inside the picked folder.
    if !target.starts_with(&dir) {
        return Err("Path di luar folder tujuan tidak diizinkan.".to_string());
    }
    Ok(target)
}

#[derive(serde::Serialize)]
struct PickedDirEntry {
    name: String,
    modified: u64,
}

#[tauri::command]
async fn native_write_file_to(
    window: tauri::WebviewWindow,
    folder: String,
    name: String,
    content: String,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    let target_path = resolve_picked_path(&folder, &name)?;
    tokio::task::spawn_blocking(move || {
        let bytes = BASE64
            .decode(content.as_bytes())
            .map_err(|e| format!("Payload biner tidak valid (base64): {}", e))?;
        project_store::atomic_write_bytes(&target_path, &bytes)
    })
    .await
    .map_err(|e| format!("Task tulis file gagal: {}", e))?
}

#[tauri::command]
async fn native_read_file_from(
    window: tauri::WebviewWindow,
    folder: String,
    name: String,
) -> Result<tauri::ipc::Response, String> {
    ensure_main_window(&window)?;
    let target_path = resolve_picked_path(&folder, &name)?;
    let bytes = tokio::task::spawn_blocking(move || {
        if !target_path.exists() {
            return Err("File not found".to_string());
        }
        fs::read(&target_path).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task baca file eksternal gagal: {}", e))??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
async fn native_list_dir(
    window: tauri::WebviewWindow,
    folder: String,
) -> Result<Vec<PickedDirEntry>, String> {
    ensure_main_window(&window)?;
    let dir = PathBuf::from(folder);
    if !dir.is_absolute() {
        return Err("Folder tujuan tidak valid.".to_string());
    }
    let mut files = Vec::new();
    for entry in fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten() {
        if !entry.file_type().map_err(|e| e.to_string())?.is_file() {
            continue;
        }
        let modified = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        files.push(PickedDirEntry {
            name: entry.file_name().to_string_lossy().to_string(),
            modified,
        });
    }
    Ok(files)
}

/// Removes service workers and cache-storage buckets left behind by an older
/// build. Executed from the native side so it also works while the *previous*
/// app shell (with an outdated bootstrap) is the one being served — the
/// frontend check in src/app.ts cannot repair that case on its own.
const CLEANUP_SCRIPT: &str = r#"(async function () {
  try {
    if (window.__cstlCleanupRan) return;
    window.__cstlCleanupRan = true;
    var changed = false;
    if (navigator.serviceWorker && navigator.serviceWorker.getRegistrations) {
      var regs = await navigator.serviceWorker.getRegistrations();
      for (var i = 0; i < regs.length; i++) {
        try { if (await regs[i].unregister()) changed = true; } catch (e) {}
      }
    }
    if (window.caches && window.caches.keys) {
      // Keep the Kuromoji dictionary bucket instead of app-shell assets.
      var keep = { 'copastool-kuromoji-dict': 1 };
      var keys = await window.caches.keys();
      for (var k = 0; k < keys.length; k++) {
        if (keep[keys[k]]) continue;
        try { if (await window.caches.delete(keys[k])) changed = true; } catch (e) {}
      }
    }
    if (changed) window.location.reload();
  } catch (e) {}
})();"#;

/// Build identity of the native side. The frontend compares it with its own
/// bundled `__APP_VERSION__`: a mismatch means the webview served a stale
/// cached app shell, so the boot code clears the cache and reloads once.
#[tauri::command]
fn get_build_stamp(window: tauri::WebviewWindow) -> Result<String, String> {
    ensure_main_window(&window)?;
    Ok(format!("v{}", env!("CARGO_PKG_VERSION")))
}

/// Drops the main webview's browsing data (HTTP cache included) so a freshly
/// installed build can never keep serving the previous release's assets.
#[tauri::command]
async fn clear_webview_browsing_data(window: tauri::WebviewWindow) -> Result<(), String> {
    ensure_main_window(&window)?;
    window.clear_all_browsing_data().map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    run_app(false);
}

/// Entry point for the headless MCP server (`CopasTool --mcp`). The main
/// window stays hidden; the frontend registers tools and the stdio loop talks
/// JSON-RPC only on stdout.
pub fn run_mcp() {
    run_app(true);
}

fn run_app(headless_mcp: bool) {
    mcp_bridge::set_headless_mode(headless_mcp);
    let builder = tauri::Builder::default();
    #[cfg(target_os = "android")]
    let builder = builder.plugin(skills::python_plugin());
    builder
        .manage(proofread::ProofreadState::default())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init())
        .invoke_handler(tauri::generate_handler![
            native_save_file,
            native_save_file_text,
            native_read_file,
            native_read_file_text,
            native_delete_file,
            native_list_files,
            native_write_file_to,
            native_read_file_from,
            native_list_dir,
            get_build_stamp,
            clear_webview_browsing_data,
            project_store::native_scan_projects_meta,
            project_store::native_repair_project,
            project_store::native_pack_zip,
            project_store::native_backup_all_projects_zip,
            qa::native_run_qa,
            proofread::native_proofread_sync,
            proofread::native_proofread_search,
            proofread::native_proofread_replace_all,
            skills::native_list_skill_work_files,
            skills::native_run_skill_tool,
            mcp_bridge::mcp_set_permission,
            mcp_bridge::mcp_bridge_status,
            mcp_bridge::mcp_bridge_register_tools,
            mcp_bridge::mcp_bridge_respond,
            #[cfg(desktop)]
            mcp_bridge::remote::remote_mcp_start,
            #[cfg(desktop)]
            mcp_bridge::remote::remote_mcp_stop
        ])
        .setup(move |app| {
            if headless_mcp {
                if let Some(main_win) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                    let _ = main_win.hide();
                }
                mcp_bridge::start_headless(app.handle().clone());
                return Ok(());
            }
            if let Some(main_win) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                let _ = main_win.show();
                let _ = main_win.set_focus();
            } else {
                println!(">>> WARNING: main window NOT found!");
            }

            // A stale service worker from an older install keeps serving the old
            // app shell even after an update. Sweep it a few times during boot
            // (the script is a no-op once nothing is left behind).
            let cleanup_handle = app.handle().clone();
            std::thread::spawn(move || {
                for delay in [400u64, 1500, 3500] {
                    std::thread::sleep(std::time::Duration::from_millis(delay));
                    if let Some(main_win) = cleanup_handle.get_webview_window(MAIN_WINDOW_LABEL) {
                        let _ = main_win.eval(CLEANUP_SCRIPT);
                    }
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|_, _event| {
            #[cfg(desktop)]
            if matches!(_event, tauri::RunEvent::Exit) {
                mcp_bridge::remote::stop(None);
            }
        });
}
