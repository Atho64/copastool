//! Native project storage acceleration:
//! - Atomic file writes (temp file + rename) to prevent truncated/corrupt projects
//! - Direct on-disk dashboard metadata scanning (avoids multi-MB IPC transfers)
//! - Fast native JSON project salvage/repair
//! - Native ZIP packing for multi-file exports and full-project backups

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::de::{self, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fmt;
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

fn de_lenient_string<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: Deserializer<'de>,
{
    struct LenientStringVisitor;
    impl<'de> Visitor<'de> for LenientStringVisitor {
        type Value = String;
        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("any JSON value")
        }
        fn visit_str<E: de::Error>(self, v: &str) -> Result<String, E> { Ok(v.to_string()) }
        fn visit_string<E: de::Error>(self, v: String) -> Result<String, E> { Ok(v) }
        fn visit_bool<E: de::Error>(self, v: bool) -> Result<String, E> { Ok(v.to_string()) }
        fn visit_i64<E: de::Error>(self, v: i64) -> Result<String, E> { Ok(v.to_string()) }
        fn visit_u64<E: de::Error>(self, v: u64) -> Result<String, E> { Ok(v.to_string()) }
        fn visit_f64<E: de::Error>(self, v: f64) -> Result<String, E> { Ok(v.to_string()) }
        fn visit_unit<E: de::Error>(self) -> Result<String, E> { Ok(String::new()) }
        fn visit_none<E: de::Error>(self) -> Result<String, E> { Ok(String::new()) }
        fn visit_some<D2: Deserializer<'de>>(self, d: D2) -> Result<String, D2::Error> {
            de_lenient_string(d)
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<String, A::Error> {
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            Ok("[]".to_string())
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<String, A::Error> {
            while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
            Ok("{}".to_string())
        }
    }
    deserializer.deserialize_any(LenientStringVisitor)
}

fn de_opt_lenient_string<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: Deserializer<'de>,
{
    struct OptVisitor;
    impl<'de> Visitor<'de> for OptVisitor {
        type Value = Option<String>;
        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("option")
        }
        fn visit_none<E: de::Error>(self) -> Result<Option<String>, E> { Ok(None) }
        fn visit_unit<E: de::Error>(self) -> Result<Option<String>, E> { Ok(None) }
        fn visit_some<D2: Deserializer<'de>>(self, d: D2) -> Result<Option<String>, D2::Error> {
            de_lenient_string(d).map(Some)
        }
    }
    deserializer.deserialize_option(OptVisitor)
}

fn de_lenient_bool<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: Deserializer<'de>,
{
    struct LenientBoolVisitor;
    impl<'de> Visitor<'de> for LenientBoolVisitor {
        type Value = bool;
        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("any JSON value")
        }
        fn visit_bool<E: de::Error>(self, v: bool) -> Result<bool, E> { Ok(v) }
        fn visit_i64<E: de::Error>(self, v: i64) -> Result<bool, E> { Ok(v != 0) }
        fn visit_u64<E: de::Error>(self, v: u64) -> Result<bool, E> { Ok(v != 0) }
        fn visit_f64<E: de::Error>(self, v: f64) -> Result<bool, E> { Ok(v != 0.0) }
        fn visit_str<E: de::Error>(self, v: &str) -> Result<bool, E> { Ok(!v.is_empty()) }
        fn visit_unit<E: de::Error>(self) -> Result<bool, E> { Ok(false) }
        fn visit_none<E: de::Error>(self) -> Result<bool, E> { Ok(false) }
        fn visit_some<D2: Deserializer<'de>>(self, d: D2) -> Result<bool, D2::Error> {
            de_lenient_bool(d)
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<bool, A::Error> {
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            Ok(true)
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<bool, A::Error> {
            while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
            Ok(true)
        }
    }
    deserializer.deserialize_any(LenientBoolVisitor)
}

fn de_array_len<'de, D>(deserializer: D) -> Result<usize, D::Error>
where
    D: Deserializer<'de>,
{
    struct ArrayLenVisitor;
    impl<'de> Visitor<'de> for ArrayLenVisitor {
        type Value = usize;
        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("any JSON value")
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<usize, A::Error> {
            let mut len = 0usize;
            while seq.next_element::<IgnoredAny>()?.is_some() {
                len += 1;
            }
            Ok(len)
        }
        fn visit_bool<E: de::Error>(self, _: bool) -> Result<usize, E> { Ok(0) }
        fn visit_i64<E: de::Error>(self, _: i64) -> Result<usize, E> { Ok(0) }
        fn visit_u64<E: de::Error>(self, _: u64) -> Result<usize, E> { Ok(0) }
        fn visit_f64<E: de::Error>(self, _: f64) -> Result<usize, E> { Ok(0) }
        fn visit_str<E: de::Error>(self, _: &str) -> Result<usize, E> { Ok(0) }
        fn visit_unit<E: de::Error>(self) -> Result<usize, E> { Ok(0) }
        fn visit_none<E: de::Error>(self) -> Result<usize, E> { Ok(0) }
        fn visit_some<D2: Deserializer<'de>>(self, d: D2) -> Result<usize, D2::Error> {
            de_array_len(d)
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<usize, A::Error> {
            while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
            Ok(0)
        }
    }
    deserializer.deserialize_any(ArrayLenVisitor)
}

fn de_opt_lenient_lines<'de, D>(deserializer: D) -> Result<Vec<Option<LightLineEntry<'de>>>, D::Error>
where
    D: Deserializer<'de>,
{
    struct LinesVisitor;
    impl<'de> Visitor<'de> for LinesVisitor {
        type Value = Vec<Option<LightLineEntry<'de>>>;
        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("lines array or null")
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            let mut out = Vec::with_capacity(seq.size_hint().unwrap_or(0));
            while let Some(line) = seq.next_element::<Option<LightLineEntry<'de>>>()? {
                out.push(line);
            }
            Ok(out)
        }
        fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> { Ok(Vec::new()) }
        fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> { Ok(Vec::new()) }
        fn visit_some<D2: Deserializer<'de>>(self, d: D2) -> Result<Self::Value, D2::Error> {
            de_opt_lenient_lines(d)
        }
        fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> { Ok(Vec::new()) }
        fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> { Ok(Vec::new()) }
        fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> { Ok(Vec::new()) }
        fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> { Ok(Vec::new()) }
        fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> { Ok(Vec::new()) }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
            Ok(Vec::new())
        }
    }
    deserializer.deserialize_any(LinesVisitor)
}

/// Lightweight deserialization view of a `.copas`/`.cstl` project file used solely
/// for dashboard indexing. Unknown fields are skipped without allocating strings.
#[derive(Deserialize)]
#[serde(bound(deserialize = "'de: 'a"))]
struct LightProjectFile<'a> {
    #[serde(rename = "projectName", default, deserialize_with = "de_opt_lenient_string")]
    project_name: Option<String>,
    #[serde(rename = "updatedAt", default)]
    updated_at: Option<i64>,
    #[serde(rename = "projectType", default, deserialize_with = "de_opt_lenient_string")]
    project_type: Option<String>,
    #[serde(default, deserialize_with = "de_opt_lenient_string")]
    custom_parser_id: Option<String>,
    #[serde(default, deserialize_with = "de_lenient_bool")]
    disable_empty_line_validation: bool,
    #[serde(rename = "imported_files", default, deserialize_with = "de_array_len")]
    imported_files_len: usize,
    #[serde(default, deserialize_with = "de_array_len")]
    file_order_len: usize,
    #[serde(default, deserialize_with = "de_opt_lenient_lines")]
    lines: Vec<Option<LightLineEntry<'a>>>,
}

#[derive(Deserialize)]
struct LightLineEntry<'a> {
    #[serde(default, borrow)]
    message: Option<Cow<'a, str>>,
    #[serde(default, borrow)]
    trans_message: Option<Cow<'a, str>>,
    #[serde(default)]
    is_translated: Option<bool>,
    #[serde(default, borrow)]
    epub_img_src: Option<Cow<'a, str>>,
}

impl LightLineEntry<'_> {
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
    pub updated_at: i64,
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

/// Detects JSON `\uD800`..`\uDFFF` escapes, which serde_json rejects but JS's
/// JSON.parse accepts. Callers fall back to the JS path instead of losing lines.
fn contains_json_surrogate_escape(bytes: &[u8]) -> bool {
    let mut i = 0usize;
    while i + 5 < bytes.len() {
        if bytes[i] == b'\\' && bytes[i + 1] == b'u' {
            let hex = &bytes[i + 2..i + 6];
            if hex.iter().all(|b| b.is_ascii_hexdigit()) {
                if let Ok(code) = u16::from_str_radix(std::str::from_utf8(hex).unwrap_or(""), 16) {
                    if (0xD800..=0xDFFF).contains(&code) {
                        return true;
                    }
                }
            }
        }
        i += 1;
    }
    false
}

fn file_modified_ms(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn corrupt_meta_entry(name: &str, updated_at: i64) -> ProjectMetaEntry {
    ProjectMetaEntry {
        id: name.to_string(),
        name: strip_project_ext(name).to_string(),
        updated_at,
        file_count: 0,
        line_count: 0,
        total_lines: 0,
        translated_lines: 0,
        project_type: None,
        custom_parser_id: None,
        corrupt: Some(true),
    }
}

fn scan_single_project(name: &str, path: &Path) -> Result<ProjectMetaEntry, String> {
    let fallback_mtime = file_modified_ms(path);
    let raw = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(_) => return Ok(corrupt_meta_entry(name, fallback_mtime as i64)),
    };

    match serde_json::from_slice::<LightProjectFile>(&raw) {
        Ok(data) => {
            let mut total_lines = 0usize;
            let mut translated_lines = 0usize;
            for maybe_line in &data.lines {
                let Some(line) = maybe_line else {
                    total_lines += 1;
                    continue;
                };
                if line.is_ilustrasi() {
                    continue;
                }
                total_lines += 1;
                if line.is_translated.unwrap_or(false)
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
            let file_count = if data.imported_files_len > 0 {
                data.imported_files_len
            } else {
                data.file_order_len
            };
            let proj_name = data
                .project_name
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| strip_project_ext(name).to_string());
            let updated_at = data
                .updated_at
                .filter(|v| *v != 0)
                .unwrap_or(fallback_mtime as i64);
            Ok(ProjectMetaEntry {
                id: name.to_string(),
                name: proj_name,
                updated_at,
                file_count,
                line_count: total_lines,
                total_lines,
                translated_lines,
                project_type: data.project_type,
                custom_parser_id: data.custom_parser_id,
                corrupt: None,
            })
        }
        Err(_) => {
            if contains_json_surrogate_escape(&raw) {
                return Err("File JSON berisi escape surrogate; pakai jalur JS.".to_string());
            }
            match serde_json::from_slice::<Value>(&raw) {
                Ok(Value::Object(map)) => Ok(meta_from_value(name, &map, fallback_mtime)),
                Ok(Value::Array(_)) => Ok(ProjectMetaEntry {
                    id: name.to_string(),
                    name: strip_project_ext(name).to_string(),
                    updated_at: fallback_mtime as i64,
                    file_count: 0,
                    line_count: 0,
                    total_lines: 0,
                    translated_lines: 0,
                    project_type: None,
                    custom_parser_id: None,
                    corrupt: None,
                }),
                _ => Ok(corrupt_meta_entry(name, fallback_mtime as i64)),
            }
        }
    }
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(v) => *v,
        Value::Number(n) => n.as_f64().map(|v| v != 0.0).unwrap_or(true),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn js_string_of(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::Bool(v) => v.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => js_string_of(other),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

fn meta_from_value(name: &str, map: &Map<String, Value>, fallback_mtime: u64) -> ProjectMetaEntry {
    let disable_empty = map
        .get("disable_empty_line_validation")
        .map(js_truthy)
        .unwrap_or(false);
    let mut total_lines = 0usize;
    let mut translated_lines = 0usize;
    if let Some(lines) = map.get("lines").and_then(|v| v.as_array()) {
        for entry in lines {
            let is_ilustrasi = entry
                .as_object()
                .map(|obj| {
                    obj.get("message").and_then(|v| v.as_str()) == Some(EPUB_ILUSTRASI_MARKER)
                        && obj.get("epub_img_src").map(js_truthy).unwrap_or(false)
                })
                .unwrap_or(false);
            if !is_ilustrasi {
                total_lines += 1;
            }
            if js_truthy(entry) && !is_ilustrasi {
                let is_translated = entry
                    .as_object()
                    .and_then(|obj| obj.get("is_translated"))
                    .map(js_truthy)
                    .unwrap_or(false);
                if is_translated {
                    let trans_message = entry
                        .as_object()
                        .and_then(|obj| obj.get("trans_message"))
                        .filter(|v| js_truthy(v))
                        .map(js_string_of)
                        .unwrap_or_default();
                    if disable_empty || !trans_message.trim().is_empty() {
                        translated_lines += 1;
                    }
                }
            }
        }
    }
    let array_len = |key: &str| {
        map.get(key)
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0)
    };
    let imported_len = array_len("imported_files");
    let file_count = if imported_len > 0 { imported_len } else { array_len("file_order") };
    let proj_name = map
        .get("projectName")
        .filter(|v| js_truthy(v))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| strip_project_ext(name).to_string());
    let updated_at = map
        .get("updatedAt")
        .filter(|v| js_truthy(v))
        .and_then(|v| v.as_f64())
        .map(|v| v as i64)
        .unwrap_or(fallback_mtime as i64);
    let project_type = map
        .get("projectType")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let custom_parser_id = map
        .get("custom_parser_id")
        .filter(|v| js_truthy(v))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    ProjectMetaEntry {
        id: name.to_string(),
        name: proj_name,
        updated_at,
        file_count,
        line_count: total_lines,
        total_lines,
        translated_lines,
        project_type,
        custom_parser_id,
        corrupt: None,
    }
}

pub fn scan_projects_meta_in_dir(
    dir: &Path,
    skip_ids: &HashSet<String>,
) -> Result<ScanProjectsMetaResult, String> {
    let mut disk_ids = Vec::new();
    let mut candidates: Vec<(String, PathBuf)> = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())?.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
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
        candidates.push((name, entry.path()));
    }

    let entries = if candidates.len() <= 1 {
        let mut out = Vec::with_capacity(candidates.len());
        for (name, path) in &candidates {
            out.push(scan_single_project(name, path)?);
        }
        out
    } else {
        let workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1)
            .min(8)
            .min(candidates.len());
        if workers <= 1 {
            let mut out = Vec::with_capacity(candidates.len());
            for (name, path) in &candidates {
                out.push(scan_single_project(name, path)?);
            }
            out
        } else {
            let chunk_size = (candidates.len() + workers - 1) / workers;
            let groups: Vec<Vec<Result<ProjectMetaEntry, String>>> = std::thread::scope(|scope| {
                let handles: Vec<_> = candidates
                    .chunks(chunk_size)
                    .map(|chunk| {
                        scope.spawn(move || {
                            chunk
                                .iter()
                                .map(|(name, path)| scan_single_project(name, path))
                                .collect::<Vec<_>>()
                        })
                    })
                    .collect();
                handles
                    .into_iter()
                    .map(|handle| match handle.join() {
                        Ok(group) => group,
                        Err(_) => vec![Err("Task scan proyek panik.".to_string())],
                    })
                    .collect()
            });
            let mut out = Vec::with_capacity(candidates.len());
            for group in groups {
                for item in group {
                    out.push(item?);
                }
            }
            out
        }
    };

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
    let parsed: Value = match serde_json::from_str(slice) {
        Ok(v) => v,
        Err(_) => {
            let f = slice.parse::<f64>().ok()?;
            if f.is_infinite() {
                // JSON.stringify(Infinity) in JS writes null on repair.
                Value::Null
            } else {
                return None;
            }
        }
    };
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
        if let Ok(parsed) = serde_json::from_str::<Value>(&text) {
            if matches!(parsed, Value::Object(_) | Value::Array(_)) {
                return Ok(RepairProjectResult {
                    repaired: true,
                    message: "File terbaca normal sekarang (kemungkinan error baca sementara). Daftar proyek dimuat ulang.".to_string(),
                    line_count: 0,
                    est_lost: 0,
                });
            }
        }
        if contains_json_surrogate_escape(text.as_bytes()) {
            return Err("File JSON berisi escape surrogate; pakai jalur JS.".to_string());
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

        let has_proj_name_str = salvaged
            .get("projectName")
            .map(|v| v.is_string())
            .unwrap_or(false);
        let has_proj_name = salvaged
            .get("projectName")
            .and_then(|v| v.as_str())
            .map(|s| !s.is_empty())
            .unwrap_or(false);

        if valid_lines.is_empty() && !has_proj_name_str {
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
        let now_ms = std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        salvaged.insert("updatedAt".to_string(), Value::from(now_ms));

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
        // JSZip duplicates overwrite content at the first path position.
        let mut unique: Vec<&ZipEntryInput> = Vec::with_capacity(entries.len());
        let mut index_by_path: HashMap<String, usize> = HashMap::new();
        for entry in entries {
            if let Some(&idx) = index_by_path.get(&entry.path) {
                unique[idx] = entry;
            } else {
                index_by_path.insert(entry.path.clone(), unique.len());
                unique.push(entry);
            }
        }
        for entry in unique {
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
            if parts.len() > 1 {
                let mut prefix = String::new();
                for part in &parts[..parts.len() - 1] {
                    if part.is_empty() {
                        continue;
                    }
                    if !prefix.is_empty() {
                        prefix.push('/');
                    }
                    prefix.push_str(part);
                    let dir = format!("{}/", prefix);
                    if added_dirs.insert(dir.clone()) {
                        let dir_opts = SimpleFileOptions::default()
                            .compression_method(CompressionMethod::Stored);
                        writer
                            .start_file(&dir, dir_opts)
                            .map_err(|e| format!("Gagal memulai folder ZIP {}: {}", dir, e))?;
                    }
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
    // JS regex runs per UTF-16 code unit, so astral characters become two '_'.
    let out: String = name
        .encode_utf16()
        .map(|unit| {
            let c = char::from_u32(unit as u32).unwrap_or('\u{FFFD}');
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

fn load_custom_sources_for_backup(
    storage_dir: &Path,
    project_id: &str,
) -> Option<(Map<String, Value>, Map<String, Value>)> {
    let legacy_id = get_project_sidecar_id(project_id, "_custom_src.json");
    if let Some(custom_path) = resolve_child_in_dir(storage_dir, &legacy_id) {
        if let Ok(custom_raw) = fs::read(&custom_path) {
            if let Ok(custom_val) = serde_json::from_slice::<Map<String, Value>>(&custom_raw) {
                return Some((
                    custom_val
                        .get("customRawFiles")
                        .and_then(|v| v.as_object())
                        .cloned()
                        .unwrap_or_default(),
                    custom_val
                        .get("customRawBuffers")
                        .and_then(|v| v.as_object())
                        .cloned()
                        .unwrap_or_default(),
                ));
            }
        }
    }
    let base = strip_project_ext(project_id);
    let index_id = format!("_custom_src_index_{}.json", base);
    let index_path = resolve_child_in_dir(storage_dir, &index_id)?;
    let index_raw = fs::read(&index_path).ok()?;
    let index: Value = serde_json::from_slice(&index_raw).ok()?;
    let files = index.get("files")?.as_array()?;
    let buffer_lens = index.get("bufferLens").and_then(|v| v.as_object());
    let dir_path = resolve_child_in_dir(storage_dir, &format!("_custom_src_{}", base))?;
    let mut raw_files = Map::new();
    let mut raw_buffers = Map::new();
    for fname_val in files {
        let Some(fname) = fname_val.as_str() else { continue };
        let Some(file_path) = resolve_child_in_dir(&dir_path, fname) else { continue };
        let Ok(bytes) = fs::read(&file_path) else { continue };
        let is_buffer = buffer_lens.map(|m| m.contains_key(fname)).unwrap_or(false);
        if is_buffer {
            raw_buffers.insert(fname.to_string(), Value::String(BASE64.encode(&bytes)));
        } else if let Ok(text) = String::from_utf8(bytes.clone()) {
            raw_files.insert(fname.to_string(), Value::String(text));
        } else {
            raw_buffers.insert(fname.to_string(), Value::String(BASE64.encode(&bytes)));
        }
    }
    Some((raw_files, raw_buffers))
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

#[derive(Deserialize)]
struct BackupHeader<'a> {
    #[serde(rename = "projectType", default, borrow)]
    project_type: Option<Cow<'a, str>>,
    #[serde(rename = "epubSourceId", default, borrow)]
    epub_source_id: Option<Cow<'a, str>>,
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
            let header: BackupHeader = serde_json::from_slice(&raw)
                .map_err(|e| format!("Proyek \"{}\" korup: {}", spec.name, e))?;
            let proj_type = header.project_type.as_deref().unwrap_or("");
            let mut serialized: Option<Vec<u8>> = None;

            if proj_type == "epub" || proj_type == "custom" {
                let mut obj: Map<String, Value> = serde_json::from_slice(&raw)
                    .map_err(|e| format!("Proyek \"{}\" korup: {}", spec.name, e))?;
                if proj_type == "epub" {
                    let epub_id = header.epub_source_id.as_deref().unwrap_or("");
                    if !epub_id.is_empty() {
                        let epub_path = resolve_child_in_dir(storage_dir, epub_id)
                            .ok_or_else(|| format!("Path EPUB tidak valid: {}", epub_id))?;
                        let epub_bytes = fs::read(&epub_path).map_err(|e| {
                            format!("Gagal membaca file EPUB asli \"{}\": {}", epub_id, e)
                        })?;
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
                if proj_type == "custom" {
                    if let Some((raw_files, raw_buffers)) =
                        load_custom_sources_for_backup(storage_dir, &spec.id)
                    {
                        obj.insert(
                            "customRawFiles".to_string(),
                            Value::Object(raw_files),
                        );
                        obj.insert(
                            "customRawBuffers".to_string(),
                            Value::Object(raw_buffers),
                        );
                    }
                }
                serialized = Some(
                    serde_json::to_vec(&Value::Object(obj)).map_err(|e| e.to_string())?,
                );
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

            writer
                .start_file(&entry_name, opts)
                .map_err(|e| e.to_string())?;
            match serialized {
                Some(bytes) => writer.write_all(&bytes).map_err(|e| e.to_string())?,
                None => writer.write_all(&raw).map_err(|e| e.to_string())?,
            }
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
    fn scan_handles_lenient_project_shapes_and_zero_updated_at() {
        let tmp = std::env::temp_dir().join(format!("cstl_scan_edge_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        fs::write(tmp.join("null_lines.copas"), r#"{"projectName":"Null Lines","lines":null}"#).unwrap();
        fs::write(tmp.join("null_entry.copas"), r#"{"projectName":"Null Entry","lines":[null,{"line_num":1,"is_translated":null}]}"#).unwrap();
        fs::write(tmp.join("zero_time.copas"), r#"{"projectName":"Zero Time","updatedAt":0,"lines":[]}"#).unwrap();
        fs::write(tmp.join("top_array.copas"), r#"[1,2,3]"#).unwrap();
        fs::write(tmp.join("weird_types.copas"), r#"{"projectName":"Weird","lines":"not-array","imported_files":null,"updatedAt":-1}"#).unwrap();

        let res = scan_projects_meta_in_dir(&tmp, &HashSet::new()).unwrap();
        let get = |id: &str| res.entries.iter().find(|e| e.id == id).unwrap();
        assert!(get("null_lines.copas").corrupt.is_none());
        assert_eq!(get("null_lines.copas").total_lines, 0);
        assert!(get("null_entry.copas").corrupt.is_none());
        assert_eq!(get("null_entry.copas").total_lines, 2);
        let zero_time = get("zero_time.copas");
        assert!(zero_time.corrupt.is_none());
        assert!(zero_time.updated_at > 0, "updatedAt=0 falls back to mtime");
        assert!(get("top_array.copas").corrupt.is_none());
        let weird = get("weird_types.copas");
        assert!(weird.corrupt.is_none());
        assert_eq!(weird.total_lines, 0);
        assert_eq!(weird.updated_at, -1);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn scan_propagates_missing_directory_error() {
        let missing = std::env::temp_dir().join(format!("cstl_missing_dir_{}", std::process::id()));
        let _ = fs::remove_dir_all(&missing);
        assert!(scan_projects_meta_in_dir(&missing, &HashSet::new()).is_err());
    }

    #[test]
    fn salvage_keeps_lines_around_overflow_number() {
        let damaged = r#"{"lines":[{"line_num":1,"file":"a.json","message":"1"},{"line_num":2,"file":"a.json","message":1e999},{"line_num":3,"file":"a.json","message":"3"}]}"#;
        let salvaged = salvage_json_object(damaged).unwrap();
        let lines = salvaged.get("lines").and_then(|v| v.as_array()).unwrap();
        assert_eq!(lines.len(), 3);
        assert!(lines[1].get("message").unwrap().is_null());
        assert!(contains_json_surrogate_escape(br#""\ud800""#));
        assert!(!contains_json_surrogate_escape(br#""\u3042""#));
    }

    #[test]
    fn build_zip_bytes_dedupes_like_jszip() {
        let entries = vec![
            ZipEntryInput { path: "/abs.txt".into(), text: Some("A".into()), base64: None, store: false },
            ZipEntryInput { path: "dup.txt".into(), text: Some("first".into()), base64: None, store: false },
            ZipEntryInput { path: "dup.txt".into(), text: Some("second".into()), base64: None, store: false },
        ];
        let bytes = build_zip_bytes(&entries, Some(6)).unwrap();
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
        let mut names: Vec<String> = (0..archive.len())
            .map(|i| archive.by_index(i).unwrap().name().to_string())
            .collect();
        names.sort();
        assert_eq!(names, vec!["/abs.txt", "dup.txt"]);
        let mut dup = String::new();
        std::io::Read::read_to_string(&mut archive.by_name("dup.txt").unwrap(), &mut dup).unwrap();
        assert_eq!(dup, "second");
    }

    #[test]
    fn backup_all_copies_plain_raw_and_errors_on_missing_epub() {
        let tmp = std::env::temp_dir().join(format!("cstl_backup_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let raw = r#"{"projectName":"Plain","projectType":"json","lines":[]}"#;
        fs::write(tmp.join("plain.copas"), raw).unwrap();
        let bytes = build_backup_all_projects_zip(
            &tmp,
            &[BackupAllProjectSpec { id: "plain.copas".into(), name: "Plain".into() }],
        )
        .unwrap();
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
        let mut content = String::new();
        std::io::Read::read_to_string(
            &mut archive.by_name("plain_backup.copas").unwrap(),
            &mut content,
        )
        .unwrap();
        assert_eq!(content, raw);

        fs::write(
            tmp.join("book.copas"),
            r#"{"projectName":"Book","projectType":"epub","epubSourceId":"missing.epub","lines":[]}"#,
        )
        .unwrap();
        assert!(build_backup_all_projects_zip(
            &tmp,
            &[BackupAllProjectSpec { id: "book.copas".into(), name: "Book".into() }],
        )
        .is_err());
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
