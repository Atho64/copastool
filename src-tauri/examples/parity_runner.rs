// Rust side of scripts/test-native-parity.mjs. Reads a cases JSON file and
// returns JSON results from the same native functions used by Tauri commands.

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use copas_tool_lib::project_store::{
    build_backup_all_projects_zip, build_zip_bytes, salvage_json_object, BackupAllProjectSpec,
    ZipEntryInput,
};
use copas_tool_lib::proofread::{
    replace_lines, search_lines, ProofreadLineInput, ProofreadReplaceQuery, ProofreadSearchQuery,
};
use copas_tool_lib::qa::{run_qa_sync, QaGlossaryEntry, QaLineInput, QaOptions};
use serde::Deserialize;
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;

#[derive(Deserialize)]
struct Cases {
    #[serde(default)]
    salvage: Vec<String>,
    #[serde(default)]
    qa: Vec<QaCase>,
    #[serde(default, rename = "proofreadSearch")]
    proofread_search: Vec<SearchCase>,
    #[serde(default, rename = "fallbackSearch")]
    fallback_search: Vec<SearchCase>,
    #[serde(default, rename = "proofreadReplace")]
    proofread_replace: Vec<ReplaceCase>,
    #[serde(default)]
    zip: Vec<ZipCase>,
    #[serde(default, rename = "backupAll")]
    backup_all: Vec<BackupCase>,
}

#[derive(Deserialize)]
struct CaseLine {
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
    #[serde(default, rename = "_hidden")]
    hidden: bool,
    #[serde(default)]
    human_locked: bool,
    #[serde(default)]
    epub_img_src: Option<String>,
}

impl CaseLine {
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
            hidden: self.hidden,
            human_locked: self.human_locked,
            epub_img_src: self.epub_img_src.clone(),
        }
    }
}

#[derive(Deserialize)]
struct QaCase {
    name: String,
    lines: Vec<CaseLine>,
    #[serde(default)]
    glossary: Vec<QaGlossaryEntry>,
    options: QaOptions,
}

#[derive(Deserialize)]
struct SearchCase {
    name: String,
    lines: Vec<CaseLine>,
    #[serde(default, rename = "disableEmpty")]
    disable_empty: bool,
    query: ProofreadSearchQuery,
}

#[derive(Deserialize)]
struct ReplaceCase {
    name: String,
    lines: Vec<CaseLine>,
    #[serde(default, rename = "disableEmpty")]
    disable_empty: bool,
    query: ProofreadReplaceQuery,
}

#[derive(Deserialize)]
struct ZipCase {
    name: String,
    entries: Vec<ZipEntryInput>,
    #[serde(default, rename = "compressionLevel")]
    compression_level: Option<i64>,
}

#[derive(Deserialize)]
struct BackupProject {
    id: String,
    name: String,
}

#[derive(Deserialize)]
struct BackupCase {
    name: String,
    #[serde(rename = "storageDir")]
    storage_dir: String,
    projects: Vec<BackupProject>,
}

fn main() {
    let input_path = PathBuf::from(
        std::env::args()
            .nth(1)
            .expect("usage: parity_runner <cases.json>"),
    );
    let raw = fs::read(&input_path).expect("read cases.json");
    let cases: Cases = serde_json::from_slice(&raw).expect("parse cases.json");

    let mut out = serde_json::Map::new();

    let salvage: Vec<Value> = cases
        .salvage
        .iter()
        .map(|text| serde_json::to_value(salvage_json_object(text)).unwrap())
        .collect();
    out.insert("salvage".into(), Value::Array(salvage));

    let qa: Vec<Value> = cases
        .qa
        .iter()
        .map(|case| {
            let lines: Vec<QaLineInput> = case.lines.iter().map(CaseLine::to_qa).collect();
            let res = run_qa_sync(&lines, &case.glossary, &case.options);
            json!({ "name": case.name, "result": res })
        })
        .collect();
    out.insert("qa".into(), Value::Array(qa));

    let search: Vec<Value> = cases
        .proofread_search
        .iter()
        .map(|case| {
            let lines: Vec<ProofreadLineInput> = case.lines.iter().map(CaseLine::to_proofread).collect();
            let res = search_lines(&lines, case.disable_empty, &case.query);
            match res {
                Ok(nums) => json!({ "name": case.name, "ok": true, "value": nums }),
                Err(e) => json!({ "name": case.name, "ok": false, "error": e }),
            }
        })
        .collect();
    out.insert("proofreadSearch".into(), Value::Array(search));

    let fallback_search: Vec<Value> = cases
        .fallback_search
        .iter()
        .map(|case| {
            let lines: Vec<ProofreadLineInput> = case.lines.iter().map(CaseLine::to_proofread).collect();
            let res = search_lines(&lines, case.disable_empty, &case.query);
            match res {
                Ok(nums) => json!({ "name": case.name, "ok": true, "value": nums }),
                Err(e) => json!({ "name": case.name, "ok": false, "error": e }),
            }
        })
        .collect();
    out.insert("fallbackSearch".into(), Value::Array(fallback_search));

    let replace: Vec<Value> = cases
        .proofread_replace
        .iter()
        .map(|case| {
            let mut lines: Vec<ProofreadLineInput> =
                case.lines.iter().map(CaseLine::to_proofread).collect();
            match replace_lines(&mut lines, case.disable_empty, &case.query) {
                Ok(res) => json!({
                    "name": case.name,
                    "ok": true,
                    "value": {
                        "patches": res.patches,
                        "lockedSkipped": res.locked_skipped,
                        "lines": lines,
                    }
                }),
                Err(e) => json!({ "name": case.name, "ok": false, "error": e }),
            }
        })
        .collect();
    out.insert("proofreadReplace".into(), Value::Array(replace));

    let zip: Vec<Value> = cases
        .zip
        .iter()
        .map(|case| match build_zip_bytes(&case.entries, case.compression_level) {
            Ok(bytes) => json!({
                "name": case.name,
                "ok": true,
                "base64": BASE64.encode(&bytes),
            }),
            Err(e) => json!({ "name": case.name, "ok": false, "error": e }),
        })
        .collect();
    out.insert("zip".into(), Value::Array(zip));

    let backup: Vec<Value> = cases
        .backup_all
        .iter()
        .map(|case| {
            let specs: Vec<BackupAllProjectSpec> = case
                .projects
                .iter()
                .map(|p| BackupAllProjectSpec {
                    id: p.id.clone(),
                    name: p.name.clone(),
                })
                .collect();
            match build_backup_all_projects_zip(&PathBuf::from(&case.storage_dir), &specs) {
                Ok(bytes) => json!({
                    "name": case.name,
                    "ok": true,
                    "base64": BASE64.encode(&bytes),
                }),
                Err(e) => json!({ "name": case.name, "ok": false, "error": e }),
            }
        })
        .collect();
    out.insert("backupAll".into(), Value::Array(backup));

    println!("{}", serde_json::to_string(&Value::Object(out)).unwrap());
}
