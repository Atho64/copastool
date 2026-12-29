//! Native project storage acceleration:
//! - Atomic file writes (temp file + rename) to prevent truncated/corrupt projects
//! - Direct on-disk dashboard metadata scanning (avoids multi-MB IPC transfers)
//! - Fast native JSON project salvage/repair
//! - Native ZIP packing for multi-file exports and full-project backups

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::fs;
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::UNIX_EPOCH;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

use crate::{ensure_main_window, get_storage_dir, resolve_storage_path};

const PROJECT_EXT: &str = ".copas";
const LEGACY_PROJECT_EXT: &str = ".cstl";
const EPUB_ILUSTRASI_MARKER: &str = "[Ilustrasi]";

static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn is_project_file(name: &str) -> bool {
    name.ends_with(PROJECT_EXT) || name.ends_with(LEGACY_PROJECT_EXT)
}

pub fn strip_project_ext(id_or_name: &str) -> &str {
    if let Some(s) = id_or_name.strip_suffix(PROJECT_EXT) {
        return s;
    }
    if let Some(s) = id_or_name.strip_suffix(LEGACY_PROJECT_EXT) {
        return s;
    }
    id_or_name
}

pub fn get_project_sidecar_id(id: &str, suffix: &str) -> String {
    format!("{}{}", strip_project_ext(id), suffix)
}

/// Writes `bytes` to a sibling temp file and atomically replaces `target_path`.
/// Prevents partial/truncated `.copas` saves if the app exits mid-write.
pub fn atomic_write_bytes(target_path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = target_path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let parent = target_path
        .parent()
        .ok_or_else(|| "Path tujuan tidak memiliki direktori induk.".to_string())?;
    let file_name = target_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(".{}.tmp-{}-{}", file_name, std::process::id(), seq);
    let tmp_path = parent.join(tmp_name);

    let write_res = (|| -> Result<(), String> {
        let mut f = fs::File::create(&tmp_path).map_err(|e| e.to_string())?;
        f.write_all(bytes).map_err(|e| e.to_string())?;
        // Flush OS buffers before rename so power loss doesn't leave a 0-byte target.
        let _ = f.sync_data();
        Ok(())
    })();

    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }

    match fs::rename(&tmp_path, target_path) {
        Ok(()) => Ok(()),
        Err(rename_err) => {
            // On Windows, `fs::rename` over an existing file can occasionally fail if an
            // AV scanner briefly holds a handle. Retry once after removing the target,
            // and fall back to direct write if still blocked.
            #[cfg(target_os = "windows")]
            {
                if target_path.exists() {
                    let _ = fs::remove_file(target_path);
                    if fs::rename(&tmp_path, target_path).is_ok() {
                        return Ok(());
                    }
                }
            }
            let _ = fs::remove_file(&tmp_path);
            fs::write(target_path, bytes)
                .map_err(|w_err| format!("{} (fallback: {})", rename_err, w_err))
        }
    }
}

/// Lightweight deserialization view of a `.copas`/`.cstl` project file used solely
/// for dashboard indexing. Unknown fields are skipped without allocating strings.
#[derive(Deserialize)]
struct LightProjectFile {
    #[serde(rename = "projectName")]
    project_name: Option<String>,
    #[serde(rename = "updatedAt")]
    updated_at: Option<u64>,
    #[serde(rename = "projectType")]
    project_type: Option<String>,
    custom_parser_id: Option<String>,
    #[serde(default)]
    disable_empty_line_validation: bool,
    #[serde(default)]
    imported_files: Vec<serde::de::IgnoredAny>,
    #[serde(default)]
    file_order: Vec<serde::de::IgnoredAny>,
    #[serde(default)]
    lines: Vec<LightLineEntry>,
}

#[derive(Deserialize)]
struct LightLineEntry {
    message: Option<String>,
    trans_message: Option<String>,
    #[serde(default)]
    is_translated: bool,
    epub_img_src: Option<String>,
}

impl LightLineEntry {
    fn is_ilustrasi(&self) -> bool {
        self.message.as_deref() == Some(EPUB_ILUSTRASI_MARKER)
            && self
                .epub_img_src
                .as_deref()
                .map(|s| !s.is_empty())
                .unwrap_or(false)
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ProjectMetaEntry {
    pub id: String,
    pub name: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: u64,
    #[serde(rename = "fileCount")]
    pub file_count: usize,
    #[serde(rename = "lineCount")]
    pub line_count: usize,
    #[serde(rename = "totalLines")]
    pub total_lines: usize,
    #[serde(rename = "translatedLines")]
    pub translated_lines: usize,
    #[serde(rename = "projectType")]
    pub project_type: Option<String>,
    #[serde(rename = "customParserId")]
    pub custom_parser_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub corrupt: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct ScanProjectsMetaResult {
    pub disk_ids: Vec<String>,
    pub entries: Vec<ProjectMetaEntry>,
}

fn file_modified_ms(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn scan_projects_meta_in_dir(
    dir: &Path,
    skip_ids: &HashSet<String>,
) -> Result<ScanProjectsMetaResult, String> {
    let mut disk_ids = Vec::new();
    let mut entries = Vec::new();

    let read_dir = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(_) => {
            return Ok(ScanProjectsMetaResult { disk_ids, entries });
        }
    };

    for entry in read_dir.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_file() {
            continue;
        }
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if !is_project_file(&name) {
            continue;
        }
        disk_ids.push(name.clone());
        if skip_ids.contains(&name) {
            continue;
        }

        let path = entry.path();
        let fallback_mtime = file_modified_ms(&path);
        let raw = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(_) => {
                entries.push(ProjectMetaEntry {
                    id: name.clone(),
                    name: strip_project_ext(&name).to_string(),
                    updated_at: fallback_mtime,
                    file_count: 0,
                    line_count: 0,
                    total_lines: 0,
                    translated_lines: 0,
                    project_type: None,
                    custom_parser_id: None,
                    corrupt: Some(true),
                });
                continue;
            }
        };

        match serde_json::from_slice::<LightProjectFile>(&raw) {
            Ok(data) => {
                let mut total_lines = 0usize;
                let mut translated_lines = 0usize;
                for line in &data.lines {
                    if line.is_ilustrasi() {
                        continue;
                    }
                    total_lines += 1;
                    if line.is_translated
                        && (data.disable_empty_line_validation
                            || line
                                .trans_message
                                .as_deref()
                                .map(|s| !s.trim().is_empty())
                                .unwrap_or(false))
                    {
                        translated_lines += 1;
                    }
                }
                let file_count = if !data.imported_files.is_empty() {
                    data.imported_files.len()
                } else {
                    data.file_order.len()
                };
                let proj_name = data
                    .project_name
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| strip_project_ext(&name).to_string());
                entries.push(ProjectMetaEntry {
                    id: name,
                    name: proj_name,
                    updated_at: data.updated_at.unwrap_or(fallback_mtime),
                    file_count,
                    line_count: total_lines,
                    total_lines,
                    translated_lines,
                    project_type: data.project_type,
                    custom_parser_id: data.custom_parser_id,
                    corrupt: None,
                });
            }
            Err(_) => {
                entries.push(ProjectMetaEntry {
                    id: name.clone(),
                    name: strip_project_ext(&name).to_string(),
                    updated_at: fallback_mtime,
                    file_count: 0,
                    line_count: 0,
                    total_lines: 0,
                    translated_lines: 0,
                    project_type: None,
                    custom_parser_id: None,
                    corrupt: Some(true),
                });
            }
        }
    }

    Ok(ScanProjectsMetaResult { disk_ids, entries })
}

#[tauri::command]
pub async fn native_scan_projects_meta(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    skip_ids: Option<Vec<String>>,
) -> Result<ScanProjectsMetaResult, String> {
    ensure_main_window(&window)?;
    let dir = get_storage_dir(&app)?;
    let skip: HashSet<String> = skip_ids.unwrap_or_default().into_iter().collect();
    tokio::task::spawn_blocking(move || scan_projects_meta_in_dir(&dir, &skip))
        .await
        .map_err(|e| format!("Task scan proyek gagal: {}", e))?
}

// ---------------------------------------------------------------------------
// Native JSON project salvage (exact parity with src/json-repair.ts)
// ---------------------------------------------------------------------------

struct ReadResult {
    value: Value,
    end: usize,
    incomplete: bool,
}

#[inline]
fn is_ws(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r')
}

#[inline]
fn skip_ws(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && is_ws(bytes[i]) {
        i += 1;
    }
    i
}

fn read_string(s: &str, bytes: &[u8], start: usize) -> Option<ReadResult> {
    let mut i = start + 1;
    let len = bytes.len();
    while i < len {
        match bytes[i] {
            b'\\' => {
                i += 2;
                continue;
            }
            b'"' => {
                let slice = s.get(start..=i)?;
                let parsed: Value = serde_json::from_str(slice).ok()?;
                return Some(ReadResult {
                    value: parsed,
                    end: i + 1,
                    incomplete: false,
                });
            }
            _ => i += 1,
        }
    }
    None
}

fn read_primitive(s: &str, bytes: &[u8], start: usize) -> Option<ReadResult> {
    let mut i = start;
    let len = bytes.len();
    while i < len {
        let b = bytes[i];
        if b == b',' || b == b'}' || b == b']' || is_ws(b) {
            break;
        }
        i += 1;
    }
    if i == start {
        return None;
    }
    let slice = s.get(start..i)?;
    let parsed: Value = serde_json::from_str(slice).ok()?;
    Some(ReadResult {
        value: parsed,
        end: i,
        incomplete: false,
    })
}

fn read_array(s: &str, bytes: &[u8], start: usize) -> Option<ReadResult> {
    let mut i = start + 1;
    let mut out = Vec::new();
    loop {
        i = skip_ws(bytes, i);
        if i >= bytes.len() {
            return Some(ReadResult {
                value: Value::Array(out),
                end: i,
                incomplete: true,
            });
        }
        if bytes[i] == b']' {
            return Some(ReadResult {
                value: Value::Array(out),
                end: i + 1,
                incomplete: false,
            });
        }
        let r = match read_value(s, bytes, i) {
            Some(r) if !r.incomplete => r,
            _ => {
                return Some(ReadResult {
                    value: Value::Array(out),
                    end: i,
                    incomplete: true,
                });
            }
        };
        out.push(r.value);
        i = skip_ws(bytes, r.end);
        if i >= bytes.len() {
            return Some(ReadResult {
                value: Value::Array(out),
                end: i,
                incomplete: true,
            });
        }
        if bytes[i] == b',' {
            i += 1;
            continue;
        }
        if bytes[i] == b']' {
            return Some(ReadResult {
                value: Value::Array(out),
                end: i + 1,
                incomplete: false,
            });
        }
        return Some(ReadResult {
            value: Value::Array(out),
            end: i,
            incomplete: true,
        });
    }
}

fn read_object(s: &str, bytes: &[u8], start: usize) -> Option<ReadResult> {
    let mut i = start + 1;
    let mut out = Map::new();
    loop {
        i = skip_ws(bytes, i);
        if i >= bytes.len() {
            return Some(ReadResult {
                value: Value::Object(out),
                end: i,
                incomplete: true,
            });
        }
        if bytes[i] == b'}' {
            return Some(ReadResult {
                value: Value::Object(out),
                end: i + 1,
                incomplete: false,
            });
        }
        if bytes[i] != b'"' {
            return Some(ReadResult {
                value: Value::Object(out),
                end: i,
                incomplete: true,
            });
        }
        let key_res = match read_string(s, bytes, i) {
            Some(k) => k,
            None => {
                return Some(ReadResult {
                    value: Value::Object(out),
                    end: i,
                    incomplete: true,
                });
            }
        };
        let Value::String(key_str) = key_res.value else {
            return Some(ReadResult {
                value: Value::Object(out),
                end: i,
                incomplete: true,
            });
        };
        i = skip_ws(bytes, key_res.end);
        if i >= bytes.len() || bytes[i] != b':' {
            return Some(ReadResult {
                value: Value::Object(out),
                end: i,
                incomplete: true,
            });
        }
        i = skip_ws(bytes, i + 1);
        if i >= bytes.len() {
            return Some(ReadResult {
                value: Value::Object(out),
                end: i,
                incomplete: true,
            });
        }
        let val_res = match read_value(s, bytes, i) {
            Some(v) => v,
            None => {
                return Some(ReadResult {
                    value: Value::Object(out),
                    end: i,
                    incomplete: true,
                });
            }
        };
        out.insert(key_str, val_res.value);
        i = skip_ws(bytes, val_res.end);
        if i >= bytes.len() {
            return Some(ReadResult {
                value: Value::Object(out),
                end: i,
                incomplete: true,
            });
        }
        if bytes[i] == b',' {
            i += 1;
            continue;
        }
        if bytes[i] == b'}' {
            return Some(ReadResult {
                value: Value::Object(out),
                end: i + 1,
                incomplete: false,
            });
        }
        return Some(ReadResult {
            value: Value::Object(out),
            end: i,
            incomplete: true,
        });
    }
}

fn read_value(s: &str, bytes: &[u8], start: usize) -> Option<ReadResult> {
    let b = *bytes.get(start)?;
    match b {
        b'"' => read_string(s, bytes, start),
        b'{' => read_object(s, bytes, start),
        b'[' => read_array(s, bytes, start),
        _ => read_primitive(s, bytes, start),
    }
}

/// Best-effort JSON object salvage: keeps every complete top-level field and
/// truncates arrays at their last complete entry.
pub fn salvage_json_object(text: &str) -> Option<Map<String, Value>> {
    let bytes = text.as_bytes();
    let start = skip_ws(bytes, 0);
    let r = read_value(text, bytes, start)?;
    match r.value {
        Value::Object(map) if !map.is_empty() => Some(map),
        _ => None,
    }
}

#[derive(Debug, Serialize)]
pub struct RepairProjectResult {
    pub repaired: bool,
    pub message: String,
    pub line_count: usize,
    pub est_lost: usize,
}

#[tauri::command]
pub async fn native_repair_project(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    id: String,
) -> Result<RepairProjectResult, String> {
    ensure_main_window(&window)?;
    let target_path = resolve_storage_path(&app, &id)?;
    let bak_path = resolve_storage_path(&app, &format!("{}.corrupt-bak", id))?;

    tokio::task::spawn_blocking(move || {
        let text = fs::read_to_string(&target_path).map_err(|e| e.to_string())?;
        if let Ok(Value::Object(_)) = serde_json::from_str::<Value>(&text) {
            return Ok(RepairProjectResult {
                repaired: true,
                message: "File terbaca normal sekarang (kemungkinan error baca sementara). Daftar proyek dimuat ulang.".to_string(),
                line_count: 0,
                est_lost: 0,
            });
        }

        let Some(mut salvaged) = salvage_json_object(&text) else {
            return Ok(RepairProjectResult {
                repaired: false,
                message: "Tidak ada data yang bisa diselamatkan dari file ini.\n\nPulihkan dari backup, atau hapus filenya.".to_string(),
                line_count: 0,
                est_lost: 0,
            });
        };

        let valid_lines: Vec<Value> = salvaged
            .get("lines")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter(|l| {
                        l.as_object()
                            .map(|o| {
                                o.get("line_num").and_then(|n| n.as_f64()).is_some()
                                    && o.get("file").and_then(|f| f.as_str()).is_some()
                            })
                            .unwrap_or(false)
                    })
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();

        let has_proj_name = salvaged
            .get("projectName")
            .and_then(|v| v.as_str())
            .map(|s| !s.is_empty())
            .unwrap_or(false);

        if valid_lines.is_empty() && !has_proj_name {
            return Ok(RepairProjectResult {
                repaired: false,
                message: "File hanya berisi pengaturan tanpa nama proyek dan baris, tidak layak diselamatkan.\n\nPulihkan dari backup, atau hapus filenya.".to_string(),
                line_count: 0,
                est_lost: 0,
            });
        }

        let last_line_num = valid_lines
            .iter()
            .filter_map(|l| l.get("line_num").and_then(|n| n.as_u64()))
            .max()
            .unwrap_or(0) as usize;
        let line_count = valid_lines.len();
        let est_lost = last_line_num.saturating_sub(line_count);

        salvaged.insert("lines".to_string(), Value::Array(valid_lines));
        if !has_proj_name {
            salvaged.insert(
                "projectName".to_string(),
                Value::String(strip_project_ext(&id).to_string()),
            );
        }

        atomic_write_bytes(&bak_path, text.as_bytes())?;
        let repaired_json = serde_json::to_vec(&Value::Object(salvaged)).map_err(|e| e.to_string())?;
        atomic_write_bytes(&target_path, &repaired_json)?;

        let mut msg = format!("Perbaikan selesai.\n\nData diselamatkan: {} baris", line_count);
        if est_lost > 0 {
            msg.push_str(&format!(
                " (perkiraan hingga ~{} baris hilang di titik kerusakan)",
                est_lost
            ));
        }
        msg.push_str(&format!(
            ".\n\nSalinan file rusak asli disimpan sebagai {}.corrupt-bak.\nCek hasilnya: kalau ada yang kurang, pulihkan dari backup.",
            id
        ));

        Ok(RepairProjectResult {
            repaired: true,
            message: msg,
            line_count,
            est_lost,
        })
    })
    .await
    .map_err(|e| format!("Task perbaikan proyek gagal: {}", e))?
}

// ---------------------------------------------------------------------------
// Native ZIP packing (replaces slow main-thread JSZip deflate)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct ZipEntryInput {
    pub path: String,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub base64: Option<String>,
    #[serde(default)]
    pub store: bool,
}

pub fn build_zip_bytes(entries: &[ZipEntryInput], compression_level: Option<i64>) -> Result<Vec<u8>, String> {
    let mut cursor = Cursor::new(Vec::with_capacity(64 * 1024));
    {
        let mut writer = ZipWriter::new(&mut cursor);
        let mut added_dirs: HashSet<String> = HashSet::new();
        for entry in entries {
            let mut opts = SimpleFileOptions::default().compression_method(if entry.store {
                CompressionMethod::Stored
            } else {
                CompressionMethod::Deflated
            });
            if !entry.store {
                if let Some(level) = compression_level {
                    opts = opts.compression_level(Some(level.clamp(0, 9)));
                }
            }
            // JSZip materializes folder entries for nested paths; mirror them.
            let normalized = entry.path.replace('\\', "/");
            let parts: Vec<&str> = normalized.split('/').collect();
            for end in 1..parts.len() {
                let dir = format!("{}/", parts[..end].join("/"));
                if added_dirs.insert(dir.clone()) {
                    let dir_opts = SimpleFileOptions::default()
                        .compression_method(CompressionMethod::Stored);
                    writer
                        .start_file(&dir, dir_opts)
                        .map_err(|e| format!("Gagal memulai folder ZIP {}: {}", dir, e))?;
                }
            }
            writer
                .start_file(&entry.path, opts)
                .map_err(|e| format!("Gagal memulai entri ZIP {}: {}", entry.path, e))?;
            if let Some(ref b64) = entry.base64 {
                let bytes = BASE64
                    .decode(b64.as_bytes())
                    .map_err(|e| format!("Base64 tidak valid pada {}: {}", entry.path, e))?;
                writer.write_all(&bytes).map_err(|e| e.to_string())?;
            } else if let Some(ref txt) = entry.text {
                writer.write_all(txt.as_bytes()).map_err(|e| e.to_string())?;
            }
        }
        writer.finish().map_err(|e| e.to_string())?;
    }
    Ok(cursor.into_inner())
}

#[tauri::command]
pub async fn native_pack_zip(
    window: tauri::WebviewWindow,
    entries: Vec<ZipEntryInput>,
    compression_level: Option<i64>,
) -> Result<tauri::ipc::Response, String> {
    ensure_main_window(&window)?;
    let bytes = tokio::task::spawn_blocking(move || build_zip_bytes(&entries, compression_level))
        .await
        .map_err(|e| format!("Task pack ZIP gagal: {}", e))??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[derive(Deserialize)]
pub struct BackupAllProjectSpec {
    pub id: String,
    pub name: String,
}

fn sanitize_backup_stem(name: &str) -> String {
    let out: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .collect();
    if out.is_empty() {
        "project".to_string()
    } else {
        out
    }
}

fn resolve_child_in_dir(storage_dir: &Path, name: &str) -> Option<PathBuf> {
    let mut rel = PathBuf::new();
    for part in name.replace('\\', "/").split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." || part.contains(':') {
            return None;
        }
        rel.push(part);
    }
    if rel.as_os_str().is_empty() {
        return None;
    }
    let target = storage_dir.join(rel);
    if target.starts_with(storage_dir) {
        Some(target)
    } else {
        None
    }
}

/// Reads all requested projects + their sidecars directly from `storage/` on disk,
/// merges epub/custom sidecars, and streams them into one DEFLATE archive.
pub fn build_backup_all_projects_zip(
    storage_dir: &Path,
    projects: &[BackupAllProjectSpec],
) -> Result<Vec<u8>, String> {
    let mut cursor = Cursor::new(Vec::with_capacity(256 * 1024));
    {
        let mut writer = ZipWriter::new(&mut cursor);
        let opts = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .compression_level(Some(6));
        let mut used_names: HashSet<String> = HashSet::new();

        for spec in projects {
            let Some(proj_path) = resolve_child_in_dir(storage_dir, &spec.id) else {
                continue;
            };
            let raw = fs::read(&proj_path)
                .map_err(|e| format!("Gagal membaca proyek \"{}\": {}", spec.name, e))?;
            let mut obj: Map<String, Value> = serde_json::from_slice(&raw)
                .map_err(|e| format!("Proyek \"{}\" korup: {}", spec.name, e))?;

            let proj_type = obj
                .get("projectType")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();

            if proj_type == "epub" {
                if let Some(epub_id) = obj.get("epubSourceId").and_then(|v| v.as_str()) {
                    if !epub_id.is_empty() {
                        if let Some(epub_path) = resolve_child_in_dir(storage_dir, epub_id) {
                            if let Ok(epub_bytes) = fs::read(&epub_path) {
                                obj.insert(
                                    "epub_source".to_string(),
                                    serde_json::json!({
                                        "name": epub_id,
                                        "type": "application/epub+zip",
                                        "data": BASE64.encode(&epub_bytes),
                                    }),
                                );
                            }
                        }
                    }
                }
            }

            if proj_type == "custom" {
                let custom_id = get_project_sidecar_id(&spec.id, "_custom_src.json");
                if let Some(custom_path) = resolve_child_in_dir(storage_dir, &custom_id) {
                    if let Ok(custom_raw) = fs::read(&custom_path) {
                        if let Ok(custom_val) =
                            serde_json::from_slice::<Map<String, Value>>(&custom_raw)
                        {
                            obj.insert(
                                "customRawFiles".to_string(),
                                custom_val
                                    .get("customRawFiles")
                                    .cloned()
                                    .unwrap_or_else(|| Value::Object(Map::new())),
                            );
                            obj.insert(
                                "customRawBuffers".to_string(),
                                custom_val
                                    .get("customRawBuffers")
                                    .cloned()
                                    .unwrap_or_else(|| Value::Object(Map::new())),
                            );
                        }
                    }
                }
            }

            let safe_stem = sanitize_backup_stem(if spec.name.is_empty() {
                &spec.id
            } else {
                &spec.name
            });
            let mut entry_name = format!("{}_backup{}", safe_stem, PROJECT_EXT);
            let mut suffix = 2usize;
            while used_names.contains(&entry_name) {
                entry_name = format!("{}_{}_backup{}", safe_stem, suffix, PROJECT_EXT);
                suffix += 1;
            }
            used_names.insert(entry_name.clone());

            let serialized =
                serde_json::to_vec(&Value::Object(obj)).map_err(|e| e.to_string())?;
            writer
                .start_file(&entry_name, opts)
                .map_err(|e| e.to_string())?;
            writer.write_all(&serialized).map_err(|e| e.to_string())?;
        }

        writer.finish().map_err(|e| e.to_string())?;
    }
    Ok(cursor.into_inner())
}

#[tauri::command]
pub async fn native_backup_all_projects_zip(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    projects: Vec<BackupAllProjectSpec>,
) -> Result<tauri::ipc::Response, String> {
    ensure_main_window(&window)?;
    let storage_dir = get_storage_dir(&app)?;

    let bytes = tokio::task::spawn_blocking(move || {
        build_backup_all_projects_zip(&storage_dir, &projects)
    })
    .await
    .map_err(|e| format!("Task backup semua proyek gagal: {}", e))??;

    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn salvage_recovers_truncated_lines_array() {
        let damaged = r#"{"projectName":"Demo","lines":[{"line_num":1,"file":"a.json","message":"hi"},{"line_num":2,"file":"a.json","message":"ok"},{"line_num":3,"file":"a.j"#;
        let salvaged = salvage_json_object(damaged).expect("should salvage");
        assert_eq!(salvaged.get("projectName").and_then(|v| v.as_str()), Some("Demo"));
        let lines = salvaged.get("lines").and_then(|v| v.as_array()).unwrap();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[1].get("line_num").and_then(|v| v.as_u64()), Some(2));
    }

    #[test]
    fn salvage_handles_escaped_quotes_and_unicode() {
        let damaged = r#"{"projectName":"テスト \"1\"","lines":[{"line_num":1,"file":"s.json","message":"\"Halo\"\nDunia"}]}"#;
        let salvaged = salvage_json_object(damaged).expect("should parse complete json");
        assert_eq!(salvaged.get("projectName").and_then(|v| v.as_str()), Some("テスト \"1\""));
        assert_eq!(salvaged.get("lines").unwrap().as_array().unwrap().len(), 1);
    }

    #[test]
    fn scan_projects_meta_counts_lines_and_flags_corrupt() {
        let tmp = std::env::temp_dir().join(format!("cstl_scan_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let valid = r#"{
            "projectName": "Summer Pockets",
            "updatedAt": 1700000000000,
            "projectType": "json",
            "imported_files": ["a.txt", "b.txt"],
            "lines": [
                {"line_num": 1, "message": "こんにちは", "trans_message": "Halo", "is_translated": true},
                {"line_num": 2, "message": "おはよう", "trans_message": "", "is_translated": true},
                {"line_num": 3, "message": "[Ilustrasi]", "epub_img_src": "img/1.jpg", "is_translated": true}
            ]
        }"#;
        fs::write(tmp.join("p1.copas"), valid).unwrap();
        fs::write(tmp.join("p2.cstl"), "{corrupt").unwrap();
        fs::write(tmp.join("ignore.json"), "{}").unwrap();

        let res = scan_projects_meta_in_dir(&tmp, &HashSet::new()).unwrap();
        assert_eq!(res.disk_ids.len(), 2);
        assert_eq!(res.entries.len(), 2);

        let p1 = res.entries.iter().find(|e| e.id == "p1.copas").unwrap();
        assert_eq!(p1.name, "Summer Pockets");
        assert_eq!(p1.total_lines, 2);
        assert_eq!(p1.translated_lines, 1);
        assert_eq!(p1.file_count, 2);
        assert!(p1.corrupt.is_none());

        let p2 = res.entries.iter().find(|e| e.id == "p2.cstl").unwrap();
        assert_eq!(p2.corrupt, Some(true));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn build_zip_bytes_creates_valid_archive() {
        let entries = vec![
            ZipEntryInput {
                path: "hello.txt".to_string(),
                text: Some("Halo Rust!".to_string()),
                base64: None,
                store: false,
            },
            ZipEntryInput {
                path: "bin.dat".to_string(),
                text: None,
                base64: Some(BASE64.encode(b"\x01\x02\x03\x04")),
                store: true,
            },
        ];
        let bytes = build_zip_bytes(&entries, Some(6)).unwrap();
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
        assert_eq!(archive.len(), 2);
        let mut s = String::new();
        std::io::Read::read_to_string(&mut archive.by_name("hello.txt").unwrap(), &mut s).unwrap();
        assert_eq!(s, "Halo Rust!");
    }
}
