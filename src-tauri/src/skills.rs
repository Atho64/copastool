//! Native runner for custom skill code tools.
//!
//! Security model: the skill script is code the user installed themselves. The
//! harness only restricts how it is launched (project working directory, timeout,
//! output size cap) and asks the user to approve the first call of each tool. It
//! is NOT a sandbox: the subprocess runs with the same OS user privileges.

use std::collections::BTreeMap;
use std::fs;
#[cfg(not(mobile))]
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
#[cfg(not(mobile))]
use std::process::{Command, Stdio};
#[cfg(not(mobile))]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(not(mobile))]
use std::sync::Arc;
use std::time::Duration;
#[cfg(not(mobile))]
use std::time::Instant;

use serde::Serialize;

#[derive(Serialize, serde::Deserialize)]
pub struct SkillMarkdownFile {
    path: String,
    content: String,
}

#[derive(Serialize, serde::Deserialize)]
pub struct SkillToolResult {
    exit_code: Option<i32>,
    stdout: String,
    stderr: String,
    truncated: bool,
    timed_out: bool,
    #[serde(default)]
    markdown_files: Vec<SkillMarkdownFile>,
}

#[cfg(target_os = "android")]
struct EmbeddedPython(tauri::plugin::PluginHandle<tauri::Wry>);

#[cfg(target_os = "android")]
pub fn python_plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    use tauri::Manager;
    tauri::plugin::Builder::new("skill-python")
        .setup(|app, api| {
            let plugin = api.register_android_plugin("com.copastool.app", "SkillPythonPlugin")?;
            app.manage(EmbeddedPython(plugin));
            Ok(())
        })
        .build()
}

type MarkdownStamps = BTreeMap<PathBuf, (u64, Option<Duration>)>;

fn markdown_stamps(root: &Path) -> MarkdownStamps {
    fn visit(dir: &Path, root: &Path, out: &mut MarkdownStamps) {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if file_type.is_dir() {
                visit(&path, root, out);
                continue;
            }
            if !file_type.is_file()
                || !path
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
            {
                continue;
            }
            let Ok(metadata) = entry.metadata() else {
                continue;
            };
            let modified = metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok());
            let relative = path.strip_prefix(root).unwrap_or(&path).to_path_buf();
            out.insert(relative, (metadata.len(), modified));
        }
    }

    let mut out = BTreeMap::new();
    visit(root, root, &mut out);
    out
}

fn changed_markdown_files(root: &Path, before: &MarkdownStamps) -> Vec<SkillMarkdownFile> {
    markdown_stamps(root)
        .into_iter()
        .filter(|(path, stamp)| before.get(path) != Some(stamp))
        .filter_map(|(path, _)| {
            let bytes = fs::read(root.join(&path)).ok()?;
            Some(SkillMarkdownFile {
                path: path.to_string_lossy().replace('\\', "/"),
                content: String::from_utf8_lossy(&bytes).into_owned(),
            })
        })
        .collect()
}

fn clean_id(value: &str, label: &str, allow_dot: bool) -> Result<String, String> {
    let s = value.trim();
    let max_len = if allow_dot { 140 } else { 80 };
    if s.is_empty() || s.len() > max_len {
        return Err(format!("{} tidak valid.", label));
    }
    let ok = s
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || (allow_dot && c == '.'));
    if !ok || (allow_dot && (s == "." || s == "..")) {
        return Err(format!(
            "{} hanya boleh berisi huruf, angka, _, -, dan titik.",
            label
        ));
    }
    Ok(s.to_string())
}

// Project backups need nested work files. Do not follow links outside the workdir.
fn list_work_files(root: &Path) -> Result<Vec<String>, String> {
    let mut files = Vec::new();
    let mut dirs = vec![root.to_path_buf()];
    while let Some(dir) = dirs.pop() {
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(e) if dir == root && e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.to_string()),
        };
        for entry in entries {
            let entry = entry.map_err(|e| e.to_string())?;
            let kind = entry.file_type().map_err(|e| e.to_string())?;
            let path = entry.path();
            if kind.is_dir() {
                if entry.file_name() != "__pycache__" {
                    dirs.push(path);
                }
            } else if kind.is_file() {
                let rel = path.strip_prefix(root).map_err(|e| e.to_string())?;
                files.push(rel.to_string_lossy().replace('\\', "/"));
            }
        }
    }
    files.sort();
    Ok(files)
}

#[tauri::command]
pub async fn native_list_skill_work_files(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    project_id: String,
) -> Result<Vec<String>, String> {
    crate::ensure_main_window(&window)?;
    let id = clean_id(&project_id, "Project ID", true)?;
    let root = crate::get_storage_dir(&app)?.join("_skill_work").join(id);
    tokio::task::spawn_blocking(move || list_work_files(&root))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(any(not(mobile), test))]
fn resolve_arg(arg: &str, skill_dir: &Path, skill_dir_canon: &Path) -> String {
    let looks_like_path = arg.contains('/')
        || arg.contains('\\')
        || arg.ends_with(".py")
        || arg.ends_with(".js")
        || arg.ends_with(".mjs")
        || arg.ends_with(".sh")
        || arg.ends_with(".ps1")
        || arg.ends_with(".rb")
        || arg.ends_with(".pl");
    if !looks_like_path {
        return arg.to_string();
    }
    let rel = arg.replace('\\', "/");
    if rel.contains("..") || rel.starts_with('/') || rel.contains(':') {
        return arg.to_string();
    }
    let candidate = skill_dir.join(&rel);
    if !candidate.exists() {
        return arg.to_string();
    }
    match fs::canonicalize(&candidate) {
        Ok(canon) if canon.starts_with(skill_dir_canon) => canon.to_string_lossy().to_string(),
        _ => arg.to_string(),
    }
}

#[cfg(not(mobile))]
fn read_limited<R: Read>(mut reader: R, limit: usize, flag: Arc<AtomicBool>) -> (Vec<u8>, bool) {
    let mut out: Vec<u8> = Vec::new();
    let mut buf = [0u8; 8192];
    let mut truncated = false;
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                let remaining = limit.saturating_sub(out.len());
                if n > remaining {
                    if remaining > 0 {
                        out.extend_from_slice(&buf[..remaining]);
                    }
                    truncated = true;
                    flag.store(true, Ordering::SeqCst);
                    break;
                }
                out.extend_from_slice(&buf[..n]);
            }
            Err(_) => break,
        }
    }
    (out, truncated)
}

#[tauri::command]
pub async fn native_run_skill_tool(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    project_id: String,
    skill_id: String,
    program: String,
    args: Vec<String>,
    stdin: String,
    timeout_ms: Option<u64>,
    max_output_bytes: Option<usize>,
) -> Result<SkillToolResult, String> {
    crate::ensure_main_window(&window)?;

    #[cfg(target_os = "ios")]
    {
        let _ = (
            app,
            project_id,
            skill_id,
            program,
            args,
            stdin,
            timeout_ms,
            max_output_bytes,
        );
        return Err("Python skill tools are unavailable on iOS.".to_string());
    }

    #[cfg(not(target_os = "ios"))]
    {
        let skill_id = clean_id(&skill_id, "Skill ID", false)?;
        let project_id = clean_id(&project_id, "Project ID", true)?;
        let program = program.trim().to_string();
        if program.is_empty() {
            return Err("Program tool skill kosong.".to_string());
        }
        let timeout = Duration::from_millis(timeout_ms.unwrap_or(15_000).clamp(100, 300_000));
        let output_limit = max_output_bytes.unwrap_or(65_536).clamp(1024, 1_048_576);

        let storage = crate::get_storage_dir(&app)?;
        let skill_dir: PathBuf = storage.join("_skills").join(&skill_id);
        if !skill_dir.is_dir() {
            return Err(format!(
                "Folder skill '{}' tidak ditemukan di penyimpanan aplikasi.",
                skill_id
            ));
        }
        let skill_dir_canon = fs::canonicalize(&skill_dir).map_err(|e| e.to_string())?;
        let project_dir = storage.join("_skill_work").join(&project_id);
        fs::create_dir_all(&project_dir)
            .map_err(|e| format!("Gagal membuat folder kerja proyek: {}", e))?;
        #[cfg(target_os = "android")]
        {
            use tauri::Manager;
            if !matches!(program.as_str(), "python" | "python3" | "py") {
                return Err("Android supports Python skill commands only.".into());
            }
            let mut args = args;
            if program == "py" && args.first().is_some_and(|a| a == "-3") {
                args.remove(0);
            }
            let before = markdown_stamps(&project_dir);
            let mut result = app
                .state::<EmbeddedPython>()
                .0
                .run_mobile_plugin_async::<SkillToolResult>(
                    "execute",
                    serde_json::json!({
                        "skillDir": skill_dir_canon, "workDir": project_dir,
                        "skillId": skill_id, "projectId": project_id, "args": args,
                        "stdin": stdin, "timeoutMs": timeout.as_millis() as u64,
                        "maxOutputBytes": output_limit
                    }),
                )
                .await
                .map_err(|e| e.to_string())?;
            result.markdown_files = changed_markdown_files(&project_dir, &before);
            Ok(result)
        }

        #[cfg(not(mobile))]
        {
            let resolved_args: Vec<String> = args
                .iter()
                .map(|a| resolve_arg(a, &skill_dir, &skill_dir_canon))
                .collect();

            let program_path = {
                let rel = program.replace('\\', "/");
                if !rel.contains("..") && !rel.starts_with('/') && !rel.contains(':') {
                    let candidate = skill_dir.join(&rel);
                    if candidate.is_file() {
                        fs::canonicalize(&candidate)
                            .ok()
                            .filter(|c| c.starts_with(&skill_dir_canon))
                            .map(|c| c.to_string_lossy().to_string())
                            .unwrap_or_else(|| program.clone())
                    } else {
                        program.clone()
                    }
                } else {
                    program.clone()
                }
            };

            let markdown_before = markdown_stamps(&project_dir);

            let mut cmd = Command::new(&program_path);
            cmd.args(&resolved_args)
                .current_dir(&project_dir)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .env("COPAS_SKILL_DIR", &skill_dir)
                .env("COPAS_PROJECT_DIR", &project_dir)
                .env("COPAS_SKILL_ID", &skill_id)
                .env("COPAS_PROJECT_ID", &project_id)
                .env("PYTHONPATH", skill_dir.join("scripts"))
                .env("PYTHONIOENCODING", "utf-8")
                .env("PYTHONUTF8", "1");

            let mut child = cmd
                .spawn()
                .map_err(|e| format!("Gagal menjalankan '{}': {}", program_path, e))?;

            let mut child_stdin = child.stdin.take();
            let stdout = child.stdout.take();
            let stderr = child.stderr.take();

            let truncated_flag = Arc::new(AtomicBool::new(false));
            let stdin_thread = std::thread::spawn(move || {
                if let Some(mut pipe) = child_stdin.take() {
                    let _ = pipe.write_all(stdin.as_bytes());
                    let _ = pipe.flush();
                }
            });
            let out_flag = truncated_flag.clone();
            let stdout_thread = std::thread::spawn(move || {
                stdout
                    .map(|r| read_limited(r, output_limit, out_flag).0)
                    .unwrap_or_default()
            });
            let err_flag = truncated_flag.clone();
            let stderr_thread = std::thread::spawn(move || {
                stderr
                    .map(|r| read_limited(r, output_limit, err_flag).0)
                    .unwrap_or_default()
            });

            let started = Instant::now();
            let mut timed_out = false;
            let status = loop {
                match child.try_wait() {
                    Ok(Some(st)) => break Some(st),
                    Ok(None) => {
                        if truncated_flag.load(Ordering::SeqCst) {
                            let _ = child.kill();
                            break child.wait().ok();
                        }
                        if started.elapsed() >= timeout {
                            timed_out = true;
                            let _ = child.kill();
                            break child.wait().ok();
                        }
                        std::thread::sleep(Duration::from_millis(20));
                    }
                    Err(e) => {
                        let _ = child.kill();
                        let _ = child.wait();
                        return Err(format!("Gagal memantau proses tool skill: {}", e));
                    }
                }
            };
            let _ = stdin_thread.join();
            let stdout = stdout_thread.join().unwrap_or_default();
            let stderr = stderr_thread.join().unwrap_or_default();
            let truncated = truncated_flag.load(Ordering::SeqCst);
            let markdown_files = changed_markdown_files(&project_dir, &markdown_before);

            Ok(SkillToolResult {
                exit_code: status.and_then(|s| s.code()),
                stdout: String::from_utf8_lossy(&stdout).to_string(),
                stderr: String::from_utf8_lossy(&stderr).to_string(),
                truncated,
                timed_out,
                markdown_files,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_id_allows_dots_but_rejects_traversal() {
        assert_eq!(
            clean_id("proj_123.copas", "Project ID", true).unwrap(),
            "proj_123.copas"
        );
        assert!(clean_id("..", "Project ID", true).is_err());
        assert!(clean_id("../x", "Project ID", true).is_err());
        assert!(clean_id("proj_123.copas", "Skill ID", false).is_err());
    }

    #[test]
    fn markdown_collection_returns_new_and_changed_files_only() {
        let base = std::env::temp_dir().join(format!("copas-markdown-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(base.join("nested")).unwrap();
        let before = markdown_stamps(&base);
        fs::write(base.join("nested/VOICE_PREVIEW.md"), "# Voice\nSpica").unwrap();
        fs::write(base.join("notes.txt"), "ignored").unwrap();
        assert_eq!(
            list_work_files(&base).unwrap(),
            vec!["nested/VOICE_PREVIEW.md", "notes.txt"]
        );
        let created = changed_markdown_files(&base, &before);
        assert_eq!(created.len(), 1);
        assert_eq!(created[0].path, "nested/VOICE_PREVIEW.md");
        assert_eq!(created[0].content, "# Voice\nSpica");
        let after = markdown_stamps(&base);
        assert!(changed_markdown_files(&base, &after).is_empty());
        fs::write(
            base.join("nested/VOICE_PREVIEW.md"),
            "# Voice\nSpica diperbarui",
        )
        .unwrap();
        let changed = changed_markdown_files(&base, &after);
        assert_eq!(changed.len(), 1);
        assert_eq!(changed[0].content, "# Voice\nSpica diperbarui");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn resolve_arg_keeps_relative_work_paths_and_resolves_skill_files() {
        let base = std::env::temp_dir().join(format!("copas-skill-test-{}", std::process::id()));
        let scripts = base.join("scripts");
        fs::create_dir_all(&scripts).unwrap();
        let file = scripts.join("tool.py");
        fs::write(&file, "print('ok')").unwrap();
        let canon = fs::canonicalize(&base).unwrap();
        let resolved = resolve_arg("scripts/tool.py", &base, &canon);
        assert_eq!(PathBuf::from(resolved), fs::canonicalize(&file).unwrap());
        assert_eq!(resolve_arg("work/out.json", &base, &canon), "work/out.json");
        assert_eq!(resolve_arg("../outside.py", &base, &canon), "../outside.py");
        let _ = fs::remove_dir_all(&base);
    }
}
