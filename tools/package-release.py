"""Assemble one Folio release from a clean Git checkout and tested builds."""
import argparse
import gzip
import hashlib
import io
import os
import plistlib
import re
import shutil
import subprocess
import tarfile
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VERSION = (ROOT / "VERSION").read_text(encoding="utf-8").strip()
BASE = f"Folio-{VERSION}"
SOURCE = f"https://github.com/wuyuanjiang1/Folio/blob/v{VERSION}/"
BINARIES = ("islet", "islet-import", "link-node", "link-volumes", "nas-local")


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def source_archive(path):
    # Only the files at this revision, with no working files, remotes or Git history.
    with path.open("wb") as raw, gzip.GzipFile(filename="", fileobj=raw, mode="wb", mtime=0) as out:
        out.write(git("archive", "--format=tar", f"--prefix={BASE}/", "HEAD"))


def linux_archive(path, build):
    center = ROOT / "center"
    folder = path.name.removesuffix(".tar.gz")
    with path.open("wb") as raw, gzip.GzipFile(filename="", fileobj=raw, mode="wb", mtime=0) as compressed:
        with tarfile.open(mode="w", fileobj=compressed) as tar:
            def add(name, data, mode=0o644):
                info = tarfile.TarInfo(f"{folder}/{name}")
                info.mode, info.size = mode, len(data)
                tar.addfile(info, io.BytesIO(data))

            for name in BINARIES:
                data = (build / name).read_bytes()
                if not data.startswith(b"\x7fELF\x02\x01") or data[18:20] != b"\x3e\x00":
                    raise ValueError(f"Expected Linux x86_64 ELF for {name}")
                add(name, data, 0o755)
            for name, reference in (("NOTICE.md", ROOT), ("LICENSE", center),
                                    ("THIRD_PARTY_NOTICES.txt", center)):
                data = (build / name).read_bytes()
                if data != (reference / name).read_bytes():
                    raise ValueError(f"Stale Linux notice: {name}")
                add(name, data)
            for name in ("README.md", "DEPLOY.md", "NODE-WEB.md", "PROVENANCE.md"):
                text = (center / name).read_text(encoding="utf-8")
                text = text.replace("](../", "](" + SOURCE)
                for link in ("cmd", "go.mod", "go.sum"):
                    text = text.replace(f"]({link})", f"]({SOURCE}center/{link})")
                add(name, text.encode())
            for filename in git("ls-files", "-z", "center/deploy/compat").decode().split("\0"):
                if filename:
                    add(filename.removeprefix("center/"), (ROOT / filename).read_bytes())


def preview_archive(path, html):
    data = html.read_bytes()
    if b"Folio" not in data or b"isletFixtureOptions" not in data:
        raise ValueError("Expected the four-platform preview from tools/preview.mjs")
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, payload in (
            ("Folio.html", data),
            ("LICENSE", (ROOT / "LICENSE").read_bytes()),
            ("NOTICE.md", (ROOT / "NOTICE.md").read_bytes()),
            ("Desktop-MIT.txt", (ROOT / "macos/desktop/LICENSE").read_bytes()),
            ("IsletDrive-MIT.txt", (ROOT / "macos/LICENSE-IsletDrive").read_bytes()),
            ("Third-party.txt", (ROOT / "macos/许可/前端依赖.txt").read_bytes()),
        ):
            entry = zipfile.ZipInfo(name)
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, payload, compress_type=zipfile.ZIP_DEFLATED)


def assemble(args, out):
    with zipfile.ZipFile(args.mac) as package:
        info = plistlib.loads(package.read("Folio.app/Contents/Info.plist"))
        if (info["CFBundleShortVersionString"] != VERSION or info.get("LSUIElement")
                or info.get("LSBackgroundOnly")):
            raise ValueError("Check the Mac build version and Dock policy")
        if package.testzip() or any(not p.startswith("Folio.app/") for p in package.namelist()):
            raise ValueError("Invalid Mac ZIP contents")
        for name in ("cloudreve-desktop", "cloudreve-storage"):
            entry = package.getinfo(f"Folio.app/Contents/MacOS/{name}")
            if not (entry.external_attr >> 16) & 0o111:
                raise ValueError(f"Missing executable permission for {name}")
        notices = ROOT / "macos" / "许可"
        for item in notices.iterdir():
            if item.is_file() and not item.name.startswith("."):
                if package.read(f"Folio.app/Contents/Resources/Notices/{item.name}") != item.read_bytes():
                    raise ValueError(f"Stale Mac notice: {item.name}")
    shutil.copyfile(args.mac, out / f"{BASE}-macOS-arm64.zip")
    checksums = (args.windows / "SHA256SUMS").read_text(encoding="utf-8").splitlines()
    for suffix in ("", "-NoWinFsp"):
        name = f"Folio-Setup-{VERSION}-x64{suffix}.exe"
        target = out / name
        shutil.copyfile(args.windows / name, target)
        if f"{digest(target)}  {name}" not in checksums:
            raise ValueError(f"Windows installer checksum mismatch: {name}")
    linux_archive(out / f"{BASE}-Linux-x86_64.tar.gz", args.linux)
    preview_archive(out / f"{BASE}-Preview.zip", args.preview)
    source_archive(out / f"{BASE}-Source.tar.gz")
    manifest = "".join(f"{digest(p)}  {p.name}\n" for p in sorted(out.iterdir()))
    (out / "SHA256SUMS").write_bytes(manifest.encode())
    print(manifest, end="")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mac", required=True, type=Path, help="ZIP from build-mac.sh")
    parser.add_argument("--windows", required=True, type=Path, help="verified installer directory")
    parser.add_argument("--linux", type=Path, default=ROOT / "center/dist/linux-amd64")
    parser.add_argument("--preview", type=Path, default=ROOT / "build/preview/四端交互预览.html")
    parser.add_argument("--out", type=Path, default=ROOT / "dist" / VERSION)
    args = parser.parse_args()
    if not re.fullmatch(r"\d+\.\d+\.\d+", VERSION) or git("status", "--porcelain"):
        parser.error("Use a clean Git checkout with a release VERSION")
    if args.out.exists():
        parser.error("Use a new output directory")
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.out.parent) as temp:
        ready = Path(temp) / "ready"
        ready.mkdir()
        assemble(args, ready)
        os.rename(ready, args.out)


if __name__ == "__main__":
    main()
