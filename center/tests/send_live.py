"""Isolated TestSite wrapper for the live center send/delivery browser test.

Reuses library_live.LiveSite (which wraps smoke.TestSite) to run the real center
binary with a disposable admin account and three loopback device roots:
  alpha = 工作电脑 (writable), beta = 家庭 NAS (writable), ro = 只读归档 (read-only).

All device roots live under an explicit non-hidden scratch directory (paths
containing a dot-prefixed component are rejected by AllowedShareRoot). No real
account config, external network service, or non-loopback listener is used.
"""
import argparse
import json
from pathlib import Path
import secrets
import shutil
import signal
import sys
import time

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))

from library_live import DEVICES, LiveSite  # noqa: E402


def make_payload(size, seed):
    out = bytearray(size)
    state = seed & 0xFFFFFFFF
    for i in range(size):
        state = (state * 1664525 + 1013904223) & 0xFFFFFFFF
        out[i] = (state >> 24) & 0xFF
    return bytes(out)


class SendLiveSite(LiveSite):
    def init(self, populate=True):
        super().init(populate=populate)
        s = self.site
        beta_nas = s.b / "nas资料"
        beta_nas.mkdir(parents=True, exist_ok=True)
        nas_bin = make_payload(300 * 1024 + 123, 0x51A7)
        (beta_nas / "nas样本.bin").write_bytes(nas_bin)
        nas_text = "NAS 共享目录投递原文：书匣文件投递".encode("utf8") * 17
        (beta_nas / "nas说明.txt").write_bytes(nas_text)
        # Pre-existing same-name file in beta/收件 for NAS no-overwrite verification.
        (s.b / "收件" / "nas同名保留.txt").write_bytes("NAS 原有文件，绝不可被覆盖".encode("utf8"))
        (beta_nas / "nas同名保留.txt").write_bytes("NAS 来源同名新内容".encode("utf8"))
        self.send_fixtures = {
            "nasDirRel": "nas资料",
            "nasBinRel": "nas资料/nas样本.bin",
            "nasBinName": "nas样本.bin",
            "nasTextRel": "nas资料/nas说明.txt",
            "nasTextName": "nas说明.txt",
            "nasCollisionRel": "nas资料/nas同名保留.txt",
            "nasCollisionName": "nas同名保留.txt",
            "nasCollisionDestDir": "收件",
        }
        return self


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--nas", type=Path, required=True, help="islet-web center binary")
    parser.add_argument("--root", type=Path, required=True, help="existing non-hidden scratch dir")
    args = parser.parse_args()
    root = args.root.resolve(strict=True)
    site = SendLiveSite(args.nas, root).init(populate=True)

    stopped = {"done": False}

    def handle_signal(signum, frame):
        stopped["done"] = True

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)
    try:
        site.start()
        site.prepare_index()
        # Verify delivery target browsing is live before reporting ready.
        site.req("library", {"op": "sendList", "device": "", "path": "", "offset": 0})
        for key in ("beta", "ro"):
            site.req(f"devices/{key}/scan", {})
        serializable = {k: v for k, v in site.fixtures.items() if isinstance(v, str)}
        serializable.update(site.send_fixtures)
        meta = {
            "url": "http://" + site.site.url,
            "tmp": str(root),
            "login": site.site.login,
            "fixtures": serializable,
            "devices": [{"id": k, "label": n, "writable": w} for k, n, _, w in DEVICES],
        }
        print(json.dumps(meta, ensure_ascii=False), flush=True)
        while not stopped["done"]:
            if site.site.req("health", params=None)["ready"] is not True:
                raise RuntimeError("center health not ready")
            time.sleep(0.25)
    finally:
        site.stop()


if __name__ == "__main__":
    main()
