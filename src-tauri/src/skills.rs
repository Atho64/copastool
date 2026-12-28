//! Native runner for custom skill code tools.
//!
//! Security model: the skill script is code the user installed themselves. The
//! harness only restricts how it is launched (project working directory, timeout,
//! output size cap) and asks the user to approve the first call of each tool. It
//! is NOT a sandbox: the subprocess runs with the same OS user privileges.

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Serialize;

#[derive(Serialize)]
pub struct SkillToolResult {
    exit_code: Option<i32>,
    stdout: String,
    stderr: String,
    truncated: bool,
    timed_out: bool,
}

fn clean_id(value: &str, label: &str) -> Result<String, String> {
    let s = value.trim();
    if s.is_empty() || s.len() > 80 {
        return Err(format!("{} tidak valid.", label));
    }
    if !s
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(format!("{} hanya boleh berisi huruf, angka, _, dan -.", label));
    }
    Ok(s.to_string())
}

fn resolve_arg(arg: &str, skill_dir: &Path, skill_dir_canon: &Path) -> String {
    let looks_like_path = arg.contains('/') || arg.contains('\\') || arg.ends_with(".py")
        || arg.ends_with(".js") || arg.ends_with(".mjs") || arg.ends_with(".sh")
        || arg.ends_with(".ps1") || arg.ends_with(".rb") || arg.ends_with(".pl");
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

    #[cfg(mobile)]
    {
        let _ = (app, project_id, skill_id, program, args, stdin, timeout_ms, max_output_bytes);
        return Err("Tool kode skill nonaktif di Android. Instruksi teks skill tetap dipakai.".to_string());
    }

    #[cfg(not(mobile))]
    {
        let skill_id = clean_id(&skill_id, "Skill ID")?;
        let project_id = clean_id(&project_id, "Project ID")?;
        let program = program.trim().to_string();
        if program.is_empty() {
            return Err("Program tool skill kosong.".to_string());
        }
        let timeout = Duration::from_millis(timeout_ms.unwrap_or(15_000).clamp(100, 120_000));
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
        fs::create_dir_all(&project_dir).map_err(|e| format!("Gagal membuat folder kerja proyek: {}", e))?;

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

        let mut cmd = Command::new(&program_path);
        cmd.args(&resolved_args)
            .current_dir(&project_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("COPAS_SKILL_DIR", &skill_dir)
            .env("COPAS_PROJECT_DIR", &project_dir)
            .env("COPAS_SKILL_ID", &skill_id)
            .env("COPAS_PROJECT_ID", &project_id);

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

        Ok(SkillToolResult {
            exit_code: status.and_then(|s| s.code()),
            stdout: String::from_utf8_lossy(&stdout).to_string(),
            stderr: String::from_utf8_lossy(&stderr).to_string(),
            truncated,
            timed_out,
        })
    }
}
