#!/usr/bin/env python3
"""Cross-build both Windows x64 installers with LLVM-MinGW on a Unix host."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import tarfile
import tempfile


SOURCE = Path(__file__).resolve().parents[1]
TARGET = "x86_64-pc-windows-gnu"
HOST = "islet-desktop.exe"
WORKER = "islet-storage.exe"
LOADER = "WebView2Loader.dll"
INPUTS = (
    "LICENSE", "NOTICE.md", "THIRD_PARTY_NOTICES.txt", "installer.nsi", "build-windows.ps1",
    "host/Cargo.toml", "host/Cargo.lock", "host/build.rs", "host/tauri.conf.json",
    "host/icons", "host/src", "storage/go.mod", "storage/go.sum", "storage/cmd",
    "storage/internal", "ui",
)
SYSTEM_DLLS = set("""
    advapi32 bcryptprimitives combase comctl32 dwmapi gdi32 imm32 kernel32 ntdll
    ole32 oleaut32 propsys shell32 shlwapi user32 userenv ws2_32
""".split())


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def snapshot(dest=None):
    """Only copy build inputs. Never reuse a previous tree or copy release payloads."""
    files = {}
    for name in INPUTS:
        source = SOURCE / name
        require(source.exists() and not source.is_symlink(), f"Invalid input {name}")
        for path in sorted(source.rglob("*")) if source.is_dir() else (source,):
            rel = path.relative_to(SOURCE)
            if any(p.startswith(".") or p == "node_modules" for p in rel.parts):
                continue
            require(not path.is_symlink(), f"Symlink in input tree {rel}")
            if not path.is_file():
                continue
            data = path.read_bytes()
            files[str(rel)] = hashlib.sha256(data).hexdigest()
            if dest is not None:
                (dest / rel).parent.mkdir(parents=True, exist_ok=True)
                (dest / rel).write_bytes(data)
    return files


def run(args, cwd=None, quiet=False):
    result = subprocess.run(args, cwd=cwd, check=True, text=True,
                            stdout=subprocess.PIPE if quiet else None)
    return result.stdout.strip() if quiet else None


def configure(args):
    root = args.work_dir.resolve()
    require(SOURCE != root and SOURCE not in root.parents, "Use a scratch directory outside windows/")
    for path in ("home", "tmp", "cargo", "gopath", "gocache", "target", "tools/bin", "tools/runtime"):
        (root / path).mkdir(parents=True, exist_ok=True)
    for name in ("go", "rustc", "cargo", "x86_64-w64-mingw32-gcc", "x86_64-w64-mingw32-dlltool",
                 "x86_64-w64-mingw32-windres", "llvm-objdump", "makensis", "7zz", "brotli"):
        require(shutil.which(name), f"Missing tool {name}")
    # rustup proxies may need to find the installed host toolchain after HOME is isolated.
    os.environ.setdefault("RUSTUP_HOME", str(Path.home() / ".rustup"))
    os.environ.update(
        HOME=str(root / "home"), TMPDIR=str(root / "tmp"),
        XDG_CACHE_HOME=str(root / "home/.cache"), XDG_CONFIG_HOME=str(root / "home/.config"),
        GOENV="off", GOWORK="off", GOTOOLCHAIN="local", GOTELEMETRY="off",
        GOOS="windows", GOARCH="amd64", GOAMD64="v1", CGO_ENABLED="0", GOFLAGS="-mod=readonly",
        GOSUMDB="sum.golang.org", GOPATH=str(root / "gopath"), GOCACHE=str(root / "gocache"),
        GOMODCACHE=str(root / "gopath/pkg/mod"), CARGO_HOME=str(root / "cargo"),
        CARGO_TARGET_DIR=str(root / "target"), CARGO_NET_OFFLINE=str(args.offline).lower(),
        GOPROXY="off" if args.offline else os.environ.get("GOPROXY", "https://proxy.golang.org"),
        CC_x86_64_pc_windows_gnu="x86_64-w64-mingw32-gcc",
        CXX_x86_64_pc_windows_gnu="x86_64-w64-mingw32-g++",
        AR_x86_64_pc_windows_gnu="x86_64-w64-mingw32-ar",
    )
    rustroot = run(["rustc", "--print", "sysroot"], quiet=True)
    sysroot = args.sysroot.resolve() if args.sysroot else Path(rustroot)
    require((sysroot / "lib/rustlib" / TARGET / "lib").is_dir(), f"Missing Rust target {TARGET}")
    os.environ["CARGO_ENCODED_RUSTFLAGS"] = "\x1f".join([
        f"--sysroot={sysroot}", f"--remap-path-prefix={root}=/build/islet-pc",
        f"--remap-path-prefix={rustroot}=/build/rust", "-Clink-arg=-Wl,--no-insert-timestamp",
    ])
    # rustc's Windows GNU target requests GCC runtime names. LLVM-MinGW supplies
    # the equivalent compiler-rt builtins and static libunwind archives.
    for name, flag in (("libgcc.a", "-print-libgcc-file-name"),
                       ("libgcc_eh.a", "-print-file-name=libunwind.a")):
        archive = Path(run(["x86_64-w64-mingw32-gcc", flag], quiet=True))
        require(archive.is_absolute() and archive.is_file(), f"Missing runtime {archive}")
        alias = root / "tools/runtime" / name
        if alias.is_symlink():
            alias.unlink()
        alias.symlink_to(archive)
    wrappers = {
        "islet-linker": 'x86_64-w64-mingw32-gcc "-L$(dirname "$0")/../runtime"',
        # LLVM windres otherwise reads Tauri's UTF-8 strings as Windows-1252.
        "islet-windres": "x86_64-w64-mingw32-windres --codepage=65001",
    }
    for name, command in wrappers.items():
        script = root / "tools/bin" / name
        script.write_text(f'#!/bin/sh\nexec {command} "$@"\n')
        script.chmod(0o755)
    os.environ.update(
        CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=str(root / "tools/bin/islet-linker"),
        RC_x86_64_pc_windows_gnu=str(root / "tools/bin/islet-windres"),
    )
    return root


def verify_pe(path, version=None):
    data = path.read_bytes()
    require(data[:2] == b"MZ", f"Missing DOS header in {path}")
    offset = struct.unpack_from("<I", data, 60)[0]
    signature, machine = struct.unpack_from("<4sH", data, offset)
    require(signature == b"PE\0\0", f"Invalid PE signature in {path}")
    is_stub = path.name.startswith(("IsletDrive-Setup-", "Folio-Setup-")) or path.name == "Uninstall.exe"
    expected = 0x14c if is_stub else 0x8664
    magic = struct.unpack_from("<H", data, offset + 24)[0]
    require(machine == expected and magic == (0x10b if is_stub else 0x20b), f"Wrong architecture in {path}")
    subsystem, flags = struct.unpack_from("<HH", data, offset + 24 + 68)
    if path.name != LOADER:
        require(subsystem == 2, f"Expected a Windows GUI executable in {path}")
    if not is_stub:
        require((flags & 0x160) == 0x160, f"ASLR/DEP attributes missing in {path}")
    if version:
        values = ["Folio 书匣", version]
        if is_stub:
            values.append("IsletDrive contributors")
        for value in values:
            require(value.encode("utf-16le") in data, f"Missing or misencoded {value} in {path}")
    if is_stub:
        return []
    for value in ("/Users/", str(Path(os.environ["CARGO_TARGET_DIR"]).parent)):
        for encoding in ("utf-8", "utf-16le"):
            require(value.encode(encoding) not in data, f"Local build path leaked into {path}")
    info = run(["llvm-objdump", "-p", path], quiet=True)
    imports = sorted(set(re.findall(r"^\s*DLL Name: (\S+)", info, re.M)))
    require(imports, f"Empty PE import table in {path}")
    for dll in imports:
        system = dll.lower().removesuffix(".dll")
        require(system in SYSTEM_DLLS or system.startswith("api-ms-win-") or
                (path.name == HOST and dll.lower() == LOADER.lower()), f"Unbundled dependency {dll}")
    if path.name == HOST:
        require(LOADER.lower() in [dll.lower() for dll in imports], "Missing WebView2 loader import")
    if path.name in (HOST, LOADER):
        for symbol in ("CreateCoreWebView2EnvironmentWithOptions", "GetAvailableCoreWebView2BrowserVersionString"):
            require(symbol in info, f"Missing WebView2 symbol {symbol} in {path}")
    return imports


def verify_frontend(root, tree, exe):
    """Check Cargo's actual asset dependencies, including the bytes in the host."""
    release = root / "target" / TARGET / "release"
    deps = (release / "islet-desktop.d").read_text()
    packed = set(re.findall(
        r"islet-desktop-[0-9a-f]+/out/tauri-codegen-assets/[0-9a-f]+(?:\.[a-zA-Z0-9_-]+)?", deps))
    require(packed, "No Tauri assets in release dependencies")
    ui = tree / "ui"
    binary = exe.read_bytes()
    decoded = set()
    html = []
    for name in sorted(packed):
        asset = release / "build" / name
        compressed = asset.read_bytes()
        require(compressed in binary, f"Asset missing from executable {asset.name}")
        raw = subprocess.run(["brotli", "-d", "--stdout"], input=compressed,
                             stdout=subprocess.PIPE, check=True).stdout
        decoded.add(hashlib.sha256(raw).hexdigest())
        if asset.suffix == ".html":
            html.append(raw)
    paths = [p for p in ui.rglob("*") if p.is_file()]
    for path in paths:
        key = "/" + path.relative_to(ui).as_posix()
        require(key.encode() in binary, f"Missing frontend path {key}")
        if path.suffix == ".html":
            # Tauri parses and serializes HTML, including CSP changes.
            refs = re.findall(rb'(?:src|href)=["\x27]([^"\x27]+)', path.read_bytes())
            require(any(all(ref in page for ref in refs) for page in html), f"HTML mismatch {key}")
        else:
            require(sha(path) in decoded, f"Stale or missing frontend asset {key}")
    return len(paths)


def copy_loader(root, host, payload):
    """Only ship a loader from a crate that matches Cargo.lock byte for byte."""
    entries = (host / "Cargo.lock").read_text().split("[[package]]")
    packages = [s for s in entries if 'name = "webview2-com-sys"' in s]
    require(len(packages) == 1, "Missing or ambiguous webview2-com-sys package")
    fields = dict(re.findall(r'^(version|checksum) = "([^"]+)"', packages[0], re.M))
    package = "webview2-com-sys-" + fields["version"]
    cache = root / "cargo/registry/cache"
    archive = next((p for p in cache.glob("*/" + package + ".crate")
                    if sha(p) == fields["checksum"]), None)
    require(archive is not None, f"Missing verified archive for {package}")
    with tarfile.open(archive, "r:gz") as crate:
        member = crate.getmember(f"{package}/x64/{LOADER}")
        require(member.isfile(), "Unexpected WebView2 loader archive entry")
        (payload / LOADER).write_bytes(crate.extractfile(member).read())
    return fields["version"]


def build_variant(root, tree, version, no_drive):
    suffix = "-NoWinFsp" if no_drive else ""
    label = suffix.lstrip("-") or "Default"
    print(f"Building {label} for {TARGET}", flush=True)
    payload = tree / ("build/without-winfsp/payload" if no_drive else "payload")
    (payload / "licenses").mkdir(parents=True)
    shutil.copyfile(tree / "LICENSE", payload / "licenses/LICENSE.txt")
    shutil.copyfile(tree / "NOTICE.md", payload / "licenses/NOTICE.md")
    shutil.copyfile(tree / "THIRD_PARTY_NOTICES.txt", payload / "licenses/THIRD_PARTY_NOTICES.txt")
    tags = ["-tags=without_winfsp"] if no_drive else []
    tests = tree / "tests" / label
    tests.mkdir(parents=True)
    storage = tree / "storage"
    run(["go", "vet", *tags, "./..."], storage)
    run(["go", "test", "-c", "-o", str(tests) + "/", *tags, "./..."], storage)
    run(["go", "build", *tags, "-buildvcs=false", "-trimpath", "-ldflags", "-s -w -H=windowsgui",
         "-o", payload / WORKER, "./cmd/islet-storage"], storage)
    modules = run(["go", "version", "-m", payload / WORKER], storage, quiet=True)
    require(("without_winfsp" in modules) == no_drive and ("github.com/winfsp/" in modules) != no_drive,
            f"Unexpected Go dependencies for {label}")

    host = tree / "host"
    options = ["--release", "--locked", "--target", TARGET]
    if no_drive:
        options.extend(["--features", "without-winfsp"])
    run(["cargo", "test", "--no-run", *options], host)
    run(["cargo", "build", *options], host)
    shutil.copyfile(root / "target" / TARGET / "release" / HOST, payload / HOST)
    loader_version = copy_loader(root, host, payload)

    frontend_count = verify_frontend(root, tree, payload / HOST)
    installer = tree / f"Folio-Setup-{version}-x64{suffix}.exe"
    run(["makensis", "-V2", "-WX", "-DISLET_WEBVIEW2_DLL",
         *(["-DWITHOUT_WINFSP"] if no_drive else []), "installer.nsi"], tree)
    verify_pe(installer, version)
    extracted = tree / "extracted" / label
    run(["7zz", "t", installer], tree, quiet=True)
    run(["7zz", "x", "-y", f"-o{extracted}", installer], tree, quiet=True)
    files = {str(path.relative_to(payload)): path for path in payload.rglob("*") if path.is_file()}
    files["icon.ico"] = tree / "host/icons/icon.ico"
    expected = set(files) | {"Uninstall.exe", "$PLUGINSDIR/System.dll", "$PLUGINSDIR/nsDialogs.dll",
                             "$PLUGINSDIR/modern-wizard.bmp"}
    actual = {str(path.relative_to(extracted)) for path in extracted.rglob("*") if path.is_file()}
    require(actual == expected, f"Unexpected NSIS contents {actual ^ expected}")
    verify_pe(extracted / "Uninstall.exe")
    for name, original in files.items():
        require(sha(extracted / name) == sha(original), f"Incorrect packaged file {name}")
    return installer, {
        "sha256": sha(installer), "bytes": installer.stat().st_size,
        "payload": {name: sha(path) for name, path in sorted(files.items())},
        "imports": {name: verify_pe(extracted / name, version if name == HOST else None)
                    for name in (HOST, WORKER, LOADER)},
        "embedded_ui_files": frontend_count,
        "webview2-com-sys": loader_version,
        "go_tests_compiled": sorted(p.name for p in tests.glob("*.test.exe")),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--work-dir", type=Path, required=True, help="Dedicated cache/output directory")
    parser.add_argument("--sysroot", type=Path, help="Rust sysroot containing the Windows GNU target")
    parser.add_argument("--offline", action="store_true", help="Disable Cargo and Go dependency downloads")
    args = parser.parse_args()
    root = configure(args)
    with tempfile.TemporaryDirectory(prefix="islet-", dir=root / "tmp") as temp:
        tree = Path(temp)
        inputs = snapshot(tree)
        version = json.loads((tree / "host/tauri.conf.json").read_text())["version"]
        require(re.fullmatch(r"\d+\.\d+\.\d+", version), "Invalid release version")
        for name in ("host/Cargo.toml", "host/Cargo.lock"):
            require(f'name = "islet-desktop"\nversion = "{version}"' in (tree / name).read_text(),
                    f"Version mismatch in {name}")
        nsi = (tree / "installer.nsi").read_text(encoding="utf-8-sig")
        require(f'!define PRODUCT_VERSION "{version}"' in nsi,
                "NSIS version mismatch")
        require('OutFile "Folio-Setup-${PRODUCT_VERSION}-x64.exe"' in nsi and
                'OutFile "Folio-Setup-${PRODUCT_VERSION}-x64-NoWinFsp.exe"' in nsi,
                "NSIS installer output name mismatch")
        require(json.loads((tree / "host/tauri.conf.json").read_text())["productName"] == "Folio 书匣",
                "Tauri productName mismatch")
        require(f"Folio-Setup-{version}-x64" in (tree / "build-windows.ps1").read_text() or
                'Folio-Setup-$version-x64' in (tree / "build-windows.ps1").read_text(),
                "PowerShell version mismatch")
        results = [build_variant(root, tree, version, flag) for flag in (False, True)]
        for name in (HOST, WORKER):
            require(results[0][1]["payload"][name] != results[1][1]["payload"][name],
                    f"Identical build variants for {name}")
        require(snapshot() == inputs, "Source changed during the build. Rerun before publishing.")
        report = {
            "version": version, "target": TARGET, "sources": inputs,
            "installers": {path.name: item for path, item in results},
            "tests": "Windows tests compiled only. No Windows binaries executed.",
            "toolchain": [run(cmd, quiet=True).splitlines()[0] for cmd in
                          (["rustc", "--version"], ["go", "version"], ["makensis", "-VERSION"],
                           ["x86_64-w64-mingw32-gcc", "--version"])],
        }
        (tree / "verification.json").write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n")
        hashes = "".join(f'{item["sha256"]}  {path.name}\n' for path, item in results)
        (tree / "SHA256SUMS").write_text(hashes)
        out = root / "dist"
        out.mkdir(exist_ok=True)
        for path in [p for p, _ in results] + [tree / "verification.json", tree / "SHA256SUMS"]:
            path.replace(out / path.name)
        print(f"Verified installers in {out}\n{hashes}", end="")


if __name__ == "__main__":
    main()
