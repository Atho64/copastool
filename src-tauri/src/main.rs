// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if std::env::args().any(|a| a == "--mcp") {
        if !copas_tool_lib::mcp_bridge::permission_enabled() {
            eprintln!(
                "[mcp] Izin MCP mati. Aktifkan \"MCP server lokal\" di Pengaturan CopasTool (Skill & MCP) sebelum menjalankan --mcp."
            );
            std::process::exit(2);
        }
        copas_tool_lib::run_mcp();
        return;
    }
    copas_tool_lib::run();
}
