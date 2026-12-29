// Native performance harness for the synthetic perf fixture. Reads the same
// manifest and export entries as scripts/perf/core-bench.mjs so numbers are
// comparable to the JS fallback paths.

use copas_tool_lib::project_store::{
    atomic_write_bytes, build_backup_all_projects_zip, build_zip_bytes, salvage_json_object,
    scan_projects_meta_in_dir, BackupAllProjectSpec, ZipEntryInput,
};
use copas_tool_lib::proofread::{
    replace_lines, search_lines, ProofreadLineInput, ProofreadReplaceQuery, ProofreadSearchQuery,
};
use copas_tool_lib::qa::{run_qa_sync, QaGlossaryEntry, QaLineInput, QaOptions, QaRunResult};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

#[derive(Deserialize)]
struct Manifest {
    #[serde(rename = "storageDir")]
    storage_dir: Option<String>,
    config: PerfConfig,
    projects: Vec<ProjectSpec>,
}

#[derive(Deserialize)]
struct ProjectSpec {
    id: String,
    name: String,
}

#[derive(Deserialize)]
struct PerfConfig {
    glossary: Vec<QaGlossaryEntry>,
    #[serde(rename = "qaOptions")]
    qa_options: QaOptions,
    #[serde(rename = "proofreadSearches")]
    proofread_searches: Vec<SearchSpec>,
    #[serde(rename = "proofreadReplace")]
    proofread_replace: ProofreadReplaceQuery,
}

#[derive(Deserialize)]
struct SearchSpec {
    name: String,
    query: ProofreadSearchQuery,
}

#[derive(Deserialize)]
struct RawProject {
    lines: Vec<RawLine>,
}

#[derive(Deserialize)]
struct RawLine {
    line_num: u64,
    #[serde(default)]
    file: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    message: String,
    #[serde(default)]
    trans_name: Option<String>,
    #[serde(default)]
    trans_message: Option<String>,
    #[serde(default)]
    is_translated: bool,
    #[serde(default)]
    _hidden: bool,
    #[serde(default)]
    human_locked: bool,
    #[serde(default)]
    epub_img_src: Option<String>,
}

impl RawLine {
    fn to_qa(&self) -> QaLineInput {
        QaLineInput {
            line_num: self.line_num,
            file: self.file.clone(),
            name: self.name.clone(),
            message: self.message.clone(),
            trans_name: self.trans_name.clone(),
            trans_message: self.trans_message.clone(),
            is_translated: self.is_translated,
            epub_img_src: self.epub_img_src.clone(),
        }
    }

    fn to_proofread(&self) -> ProofreadLineInput {
        ProofreadLineInput {
            line_num: self.line_num,
            name: self.name.clone(),
            message: self.message.clone(),
            trans_name: self.trans_name.clone(),
            trans_message: self.trans_message.clone(),
            is_translated: self.is_translated,
            hidden: self._hidden,
            human_locked: self.human_locked,
            epub_img_src: self.epub_img_src.clone(),
        }
    }
}

fn ms(d: std::time::Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

fn median(mut values: Vec<f64>) -> f64 {
    values.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    if values.is_empty() {
        return 0.0;
    }
    values[values.len() / 2]
}

fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}

fn time_closure<F: FnMut()>(warmup: usize, iterations: usize, mut f: F) -> (f64, Vec<f64>) {
    for _ in 0..warmup {
        f();
    }
    let mut samples = Vec::with_capacity(iterations);
    for _ in 0..iterations {
        let t = Instant::now();
        f();
        samples.push(round3(ms(t.elapsed())));
    }
    (round3(median(samples.clone())), samples)
}

fn fnv1a(seed: &mut u64, bytes: &[u8]) {
    for b in bytes {
        *seed ^= *b as u64;
        *seed = seed.wrapping_mul(0x100000001b3);
    }
}

fn qa_digest(result: &QaRunResult) -> String {
    let mut h = 0xcbf29ce484222325u64;
    for m in &result.matches {
        fnv1a(&mut h, &m.num.to_le_bytes());
        fnv1a(&mut h, m.file.as_bytes());
        for e in &m.errors {
            fnv1a(&mut h, e.as_bytes());
        }
    }
    fnv1a(&mut h, &(result.matches.len() as u64).to_le_bytes());
    format!("{:016x}", h)
}

fn main() {
    let fixture_dir = PathBuf::from(
        std::env::args()
            .nth(1)
            .expect("usage: perf_runner <fixture-dir>"),
    );
    let manifest: Manifest = serde_json::from_slice(
        &fs::read(fixture_dir.join("manifest.json")).expect("read manifest.json"),
    )
    .expect("parse manifest.json");
    let storage_dir = manifest
        .storage_dir
        .map(PathBuf::from)
        .unwrap_or_else(|| fixture_dir.join("storage"));
    let big_path = storage_dir.join("perf_big.copas");
    let big_raw_text = fs::read_to_string(&big_path).expect("read perf_big.copas");
    let big_raw: RawProject = serde_json::from_str(&big_raw_text).expect("parse perf_big.copas");

    let mut out = serde_json::Map::new();
    out.insert(
        "bigLines".into(),
        json!(big_raw.lines.len()),
    );

    // File read + serde parse components (open-project reference points).
    let read_res = time_closure(1, 5, || {
        let _ = fs::read_to_string(&big_path).expect("read big");
    });
    out.insert(
        "readBigProject".into(),
        json!({ "medianMs": read_res.0, "samplesMs": read_res.1 }),
    );
    let parse_res = time_closure(1, 5, || {
        let _: RawProject = serde_json::from_str(&big_raw_text).expect("parse big");
    });
    out.insert(
        "serdeParseBigProject".into(),
        json!({ "medianMs": parse_res.0, "samplesMs": parse_res.1 }),
    );

    // 1. Dashboard metadata scan.
    let scan_skip: HashSet<String> = HashSet::new();
    let mut scan_info = Value::Null;
    let scan_res = time_closure(1, 5, || {
        let res = scan_projects_meta_in_dir(&storage_dir, &scan_skip).expect("scan meta");
        scan_info = json!({
            "diskIds": res.disk_ids.len(),
            "entries": res.entries.len(),
            "corrupt": res.entries.iter().filter(|e| e.corrupt == Some(true)).count(),
            "totalLines": res.entries.iter().map(|e| e.total_lines).sum::<usize>(),
            "translatedLines": res.entries.iter().map(|e| e.translated_lines).sum::<usize>(),
        });
    });
    out.insert(
        "scanProjectsMeta".into(),
        json!({ "medianMs": scan_res.0, "samplesMs": scan_res.1, "info": scan_info }),
    );

    // 2. JSON salvage of the truncated project.
    let damaged = fs::read_to_string(storage_dir.join("perf_damaged.copas")).expect("read damaged");
    let mut salvage_info = Value::Null;
    let salvage_res = time_closure(1, 5, || {
        let map = salvage_json_object(&damaged).expect("salvage");
        let lines = map
            .get("lines")
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0);
        salvage_info = json!({
            "keys": map.len(),
            "lines": lines,
            "projectName": map.get("projectName").and_then(|v| v.as_str()),
        });
    });
    out.insert(
        "salvageDamagedProject".into(),
        json!({ "medianMs": salvage_res.0, "samplesMs": salvage_res.1, "info": salvage_info }),
    );

    // 3. Full QA run (all 9 checks).
    let qa_lines: Vec<QaLineInput> = big_raw.lines.iter().map(RawLine::to_qa).collect();
    let mut qa_result: Option<QaRunResult> = None;
    let qa_res = time_closure(1, 5, || {
        qa_result = Some(run_qa_sync(
            &qa_lines,
            &manifest.config.glossary,
            &manifest.config.qa_options,
        ));
    });
    let qa_last = qa_result.as_ref().expect("qa result");
    out.insert(
        "runQaFull".into(),
        json!({
            "medianMs": qa_res.0,
            "samplesMs": qa_res.1,
            "matches": qa_last.matches.len(),
            "counts": qa_last.counts,
            "digest": qa_digest(qa_last),
        }),
    );

    // 4. Proofread search per keystroke over synced lines.
    let proof_lines: Vec<ProofreadLineInput> =
        big_raw.lines.iter().map(RawLine::to_proofread).collect();
    let sync_res = time_closure(1, 5, || {
        let _ = proof_lines.clone();
    });
    let mut search_out = serde_json::Map::new();
    for spec in &manifest.config.proofread_searches {
        let mut found = Vec::new();
        let timed = time_closure(1, 5, || {
            found = search_lines(&proof_lines, false, &spec.query).expect("search");
        });
        search_out.insert(
            spec.name.clone(),
            json!({
                "medianMs": timed.0,
                "samplesMs": timed.1,
                "matched": found.len(),
                "first": found.first().copied(),
                "last": found.last().copied(),
            }),
        );
    }
    out.insert(
        "proofreadSearch".into(),
        json!({
            "storeCloneMs": sync_res.0,
            "search": Value::Object(search_out),
        }),
    );

    // 5. Replace-all (preserve case + human_locked skip).
    let mut replace_warmup = proof_lines.clone();
    let _ = replace_lines(&mut replace_warmup, false, &manifest.config.proofread_replace)
        .expect("replace warmup");
    let mut replace_samples = Vec::new();
    let mut replace_summary = Value::Null;
    for _ in 0..5 {
        let mut work = proof_lines.clone();
        let t = Instant::now();
        let res = replace_lines(&mut work, false, &manifest.config.proofread_replace).expect("replace");
        replace_samples.push(round3(ms(t.elapsed())));
        let mut h = 0xcbf29ce484222325u64;
        for line in &work {
            fnv1a(&mut h, &line.line_num.to_le_bytes());
            fnv1a(&mut h, line.trans_message.as_deref().unwrap_or("").as_bytes());
            fnv1a(&mut h, line.trans_name.as_deref().unwrap_or("").as_bytes());
        }
        replace_summary = json!({
            "patches": res.patches.len(),
            "lockedSkipped": res.locked_skipped,
            "digest": format!("{:016x}", h),
        });
    }
    out.insert(
        "proofreadReplaceAll".into(),
        json!({
            "medianMs": round3(median(replace_samples.clone())),
            "samplesMs": replace_samples,
            "summary": replace_summary,
        }),
    );

    // 6. Export ZIP packing from entries prepared by the JS benchmark.
    let entries_path = fixture_dir.join("export_entries.json");
    if entries_path.exists() {
        let entries_raw = fs::read(&entries_path).expect("read export entries");
        let entries: Vec<ZipEntryInput> =
            serde_json::from_slice(&entries_raw).expect("parse export entries");
        let mut zip_len = 0usize;
        let zip_res = time_closure(1, 3, || {
            zip_len = build_zip_bytes(&entries, Some(6)).expect("pack zip").len();
        });
        out.insert(
            "packExportZip".into(),
            json!({
                "medianMs": zip_res.0,
                "samplesMs": zip_res.1,
                "entries": entries.len(),
                "inputBytes": fs::metadata(&entries_path).map(|m| m.len()).unwrap_or(0),
                "zipBytes": zip_len,
            }),
        );
    }

    // 7. Backup all projects ZIP directly from storage.
    let backup_specs: Vec<BackupAllProjectSpec> = manifest
        .projects
        .iter()
        .map(|p| BackupAllProjectSpec {
            id: p.id.clone(),
            name: p.name.clone(),
        })
        .collect();
    let mut backup_len = 0usize;
    let backup_res = time_closure(1, 3, || {
        backup_len = build_backup_all_projects_zip(&storage_dir, &backup_specs)
            .expect("backup all")
            .len();
    });
    out.insert(
        "backupAllProjectsZip".into(),
        json!({
            "medianMs": backup_res.0,
            "samplesMs": backup_res.1,
            "projects": backup_specs.len(),
            "zipBytes": backup_len,
        }),
    );

    // 8. Atomic project save (temp write + sync_data + rename).
    let save_target: PathBuf = storage_dir.join("perf_save_target.copas");
    let save_bytes = big_raw_text.as_bytes();
    let save_res = time_closure(1, 5, || {
        atomic_write_bytes(&save_target, save_bytes).expect("atomic save");
    });
    let _ = fs::remove_file(&save_target);
    out.insert(
        "atomicSaveProject".into(),
        json!({
            "medianMs": save_res.0,
            "samplesMs": save_res.1,
            "bytes": save_bytes.len(),
        }),
    );

    let _ = Path::new(&storage_dir);
    println!("{}", serde_json::to_string_pretty(&Value::Object(out)).unwrap());
}
