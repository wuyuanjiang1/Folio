fn main() {
    // Standalone Windows builds can bypass the four-platform sync tool.
    // Reject Node test runners before Tauri embeds the web assets.
    println!("cargo:rerun-if-changed=../ui");
    for item in std::fs::read_dir("../ui").expect("Windows frontend directory") {
        let path = item.expect("frontend entry").path();
        if path.extension().and_then(|s| s.to_str()) == Some("js") {
            let source = std::fs::read_to_string(&path).expect("frontend JavaScript");
            assert!(
                !source.contains("'node:") && !source.contains("\"node:"),
                "Node-only import in browser module: {}",
                path.display()
            );
        }
    }
    tauri_build::build();
}
