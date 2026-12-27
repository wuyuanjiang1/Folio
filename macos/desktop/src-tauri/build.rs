use std::{env, path::PathBuf, process::Command};

fn main() {
    tauri_build::build();
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    let source = "../macos/Host/AggregationBridge.swift";
    let notify_source = "../macos/Host/Notify.swift";
    println!("cargo:rerun-if-changed={source}");
    println!("cargo:rerun-if-changed={notify_source}");
    let arch = match env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
        "aarch64" => "arm64",
        "x86_64" => "x86_64",
        other => panic!("Unsupported macOS architecture: {other}"),
    };
    let swift_target = format!("{arch}-apple-macosx13.0");
    let output = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let status = Command::new("xcrun")
        .args([
            "swiftc",
            "-swift-version",
            "5",
            "-parse-as-library",
            "-emit-library",
            "-static",
            "-module-name",
            "CloudreveHost",
            "-target",
            &swift_target,
            source,
            notify_source,
            "-o",
        ])
        .arg(output.join("libcloudreve_host.a"))
        .status()
        .expect("The macOS SDK and Swift compiler are required");
    assert!(
        status.success(),
        "Failed to compile the native aggregation bridge"
    );
    let info = Command::new("xcrun")
        .args(["swiftc", "-target", &swift_target, "-print-target-info"])
        .output()
        .unwrap();
    assert!(
        info.status.success(),
        "Cannot locate Swift runtime libraries"
    );
    let info: serde_json::Value = serde_json::from_slice(&info.stdout).unwrap();
    for path in info["paths"]["runtimeLibraryPaths"].as_array().unwrap() {
        println!("cargo:rustc-link-search=native={}", path.as_str().unwrap());
    }
    println!("cargo:rustc-link-search=native={}", output.display());
    println!("cargo:rustc-link-lib=static=cloudreve_host");
    for framework in ["Foundation","AppKit","ServiceManagement","UserNotifications"] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
    println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
}
