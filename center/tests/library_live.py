"""Isolated TestSite wrapper for the live browser library test.

Runs the real ``islet`` center binary with a disposable admin account and three
local loopback device roots (alpha=工作电脑, beta=家庭 NAS writable, ro=只读归档).
No real account config, external network service, or non-loopback listener is used.

Can be invoked directly (prints one JSON readiness line and serves until SIGTERM/SIGINT):

    python3 center/tests/library_live.py --nas /path/to/islet --root /path/to/scratch

Or imported by another Python harness for context-managed startup/cleanup.
"""
import argparse
import contextlib
import json
import os
from pathlib import Path
import shutil
import signal
import sys
import tempfile
import time

sys.dont_write_bytecode = True

# Device IDs and labels mirror smoke.py so operators recognize the layout.
DEVICES = (
    ("alpha", "工作电脑", "alpha", True),
    ("beta", "家庭 NAS", "beta", True),
    ("ro", "只读归档", "locked", False),
)


class LiveSite:
    """Own a TestSite-shaped disposable center rooted at an explicit directory."""

    def __init__(self, exe, root):
        from smoke import TestSite

        root = Path(root).resolve(strict=True)
        self.site = TestSite(str(Path(exe).resolve(strict=True)), root)
        # Keep temporary files inside our scratch root and never inherit user config.
        self.site.env["TMPDIR"] = str(root)
        self.site.env["XDG_CONFIG_HOME"] = str(root / "xdg-config")
        self.site.env["XDG_CACHE_HOME"] = str(root / "xdg-cache")
        self._cm = None
        self._launched = False
        self._roots = {}

    def init(self, populate=True):
        s = self.site
        s.init()
        self._roots = {"alpha": s.a, "beta": s.b, "ro": s.ro}
        # Reject repeated-initialization mutating accounts.db; smoke.init already checks it.
        # Add nested directories and realistic synthetic payloads for search/star/copy/zip tests.
        if populate:
            alpha_docs = s.a / "资料"
            nested = alpha_docs / "子目录"
            nested.mkdir()
            (nested / "内层笔记.txt").write_bytes("内层资料：书匣四端".encode("utf8"))
            (nested / "空文件.txt").write_bytes(b"")
            # 2 MiB + 7 bytes crosses the 1 MiB chunk boundary and is non-trivial to compare.
            payload = bytearray((i * 37 + 11) % 256 for i in range((2 * 1024 * 1024) + 7))
            (alpha_docs / "说明书.bin").write_bytes(bytes(payload))
            (s.b / "收件").mkdir()
            # Pre-existing name in destination root tests no-overwrite behavior separately if needed.
            self.fixtures = {
                "reportRel": "资料/报告.txt",
                "reportName": "报告.txt",
                "reportContent": "书匣实时资料库报告：跨设备字节校验".encode("utf8"),
                "binRel": "资料/说明书.bin",
                "binName": "说明书.bin",
                "binContent": bytes(payload),
                "folderRel": "资料",
                "destDevice": "beta",
                "destPath": "收件",
                "destLabel": "家庭 NAS",
                "sourceLabel": "工作电脑",
                "roDevice": "ro",
                "roLabel": "只读归档",
            }
            # Rename smoke.py's seed text file to a dedicated report file.
            seed = s.a / "资料" / "说明.txt"
            report = s.a / "资料" / "报告.txt"
            if seed.exists():
                seed.rename(report)
            report.write_bytes(self.fixtures["reportContent"])
        else:
            self.fixtures = {}

        # Make index caches live outside the device roots (smoke.init already set data/index).
        manifest_path = s.data / "devices.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf8"))
        manifest["IntervalSeconds"] = 300
        manifest_path.write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf8")
        return self

    def roots(self):
        return dict(self._roots)

    def req(self, path, payload=None, **kw):
        return self.site.req(path, payload, **kw)

    def start(self):
        if self._launched:
            return self
        self._cm = self.site.launch()
        self._cm.__enter__()
        self._launched = True
        return self

    def stop(self):
        if self._cm is not None:
            self._cm.__exit__(None, None, None)
            self._cm = None
        self._launched = False

    @contextlib.contextmanager
    def running(self):
        self.start()
        try:
            yield self
        finally:
            self.stop()

    def prepare_index(self, timeout=20.0):
        """Ensure all three local device roots are indexed and online before browser assertions."""
        self.req("login", self.site.login)
        for key in ("alpha", "beta", "ro"):
            self.req(f"devices/{key}/scan", {})
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            page = self.req("library", {"op": "search", "q": "报告", "type": "all", "offset": 0})
            online = {d["device"]: d for d in page.get("devices", []) if d.get("online")}
            hit = any(it.get("path") == self.fixtures.get("reportRel") and it.get("online")
                      for it in page.get("items", []))
            if hit and {"alpha", "beta", "ro"}.issubset(online):
                return page
            self.req("library", {"op": "index", "device": "alpha"})
            time.sleep(0.1)
        raise TimeoutError("library index did not become ready for synthetic fixtures")


def scratch_root(parent=None):
    """Create a non-hidden short temporary directory named ITbrowserXXXXXX."""
    if parent is not None:
        parent = Path(parent).resolve(strict=True)
        return Path(tempfile.mkdtemp(prefix="ITbrowser", dir=str(parent))).resolve()
    # Keep the temporary share inside the checkout when possible.
    repo_root = Path(__file__).resolve().parents[2]
    candidate_parent = repo_root if os.access(repo_root, os.W_OK | os.X_OK) else Path.cwd()
    candidate_parent = candidate_parent.resolve(strict=True)
    path = Path(tempfile.mkdtemp(prefix="ITbrowser", dir=str(candidate_parent))).resolve()
    return path


@contextlib.contextmanager
def live_center(nas, parent=None):
    root = scratch_root(parent)
    site = None
    try:
        site = LiveSite(nas, root).init(populate=True)
        site.start()
        site.prepare_index()
        yield site, root
    finally:
        if site is not None:
            site.stop()
        shutil.rmtree(root, ignore_errors=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--nas", type=Path, required=True, help="islet center binary")
    parser.add_argument("--root", type=Path, default=None, help="existing scratch directory to use")
    parser.add_argument("--parent", type=Path, default=None, help="parent dir for a new ITbrowserXXXXXX dir")
    args = parser.parse_args()
    if args.root is not None:
        root = args.root.resolve(strict=True)
        site = LiveSite(args.nas, root).init(populate=True)
        cleanup = False
    else:
        root = scratch_root(args.parent)
        site = LiveSite(args.nas, root).init(populate=True)
        cleanup = True

    stopped = {"done": False}

    def handle_signal(signum, frame):
        stopped["done"] = True

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)
    try:
        site.start()
        site.prepare_index()
        serializable_fixtures = {k: v for k, v in site.fixtures.items() if isinstance(v, str)}
        meta = {
            "url": "http://" + site.site.url,
            "tmp": str(root),
            "login": site.site.login,
            "fixtures": serializable_fixtures,
            "devices": [
                {"id": k, "label": n, "writable": w} for k, n, _, w in DEVICES
            ],
        }
        print(json.dumps(meta, ensure_ascii=False), flush=True)
        while not stopped["done"]:
            if site.site.req("health", params=None)["ready"] is not True:
                raise RuntimeError("center health not ready")
            time.sleep(0.25)
    finally:
        site.stop()
        if cleanup:
            shutil.rmtree(root, ignore_errors=True)


if __name__ == "__main__":
    main()
