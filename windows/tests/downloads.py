"""Test the pipe worker against a disposable local IsletDrive center. No live pairing required."""
from pathlib import Path
import argparse
import hashlib
import os
import sys
import tempfile

sys.dont_write_bytecode = True
from migration import client, project, wait_for


def run(site, exe):
    site.init()
    profile = site.tmp / "profile"
    profile.mkdir()
    folder = site.a / "资料"
    src = folder / "下载验证 #+.bin"
    src.write_bytes(os.urandom(9 * 1024 * 1024 + 1))
    empty = folder / "空文件.txt"
    empty.write_bytes(b"")
    with site.launch():
        site.req("login", site.login)
        site.req("devices/alpha/scan", {})
        inv = site.req("connect/pair", dict(name="隔离浏览测试", address=site.link))
        with client(exe, site, profile) as rpc:
            def end(job):
                def finished():
                    view = rpc("filePoll", Job=job)
                    return view["State"] in ["done", "error", "canceled"]
                wait_for(finished, "read job " + job)
                view = rpc("filePoll", Job=job)
                rpc("fileDone", Job=job)
                return view

            def save(row, target, cancel=False):
                job = rpc("fileSave", Path="工作电脑/资料/" + row["Name"],
                          Destination=str(target), Size=row["Size"], Modified=row["Modified"])
                if cancel:
                    assert rpc("fileCancel", Job=job)
                wait_for(lambda: rpc("downloadStatus")["State"] in ("done", "error", "canceled"), "saving")
                status = rpc("downloadStatus")
                assert status["ID"] == job
                assert status["Name"] == target.name
                assert rpc("fileDone", Job=job)
                assert rpc("downloadStatus") is None
                assert not list(target.parent.glob(".islet-download-*"))
                return status

            rpc("pairOnly", Code=inv["code"])
            wait_for(lambda: rpc("state")["paired"], "pair only")
            assert not rpc("state")["shares"]
            assert end(rpc("fileList", Path=""))["State"] == "error"
            site.req("explorer", dict(id=inv["id"], enabled=True))
            assert "工作电脑" in {v["Name"] for v in end(rpc("fileList", Path=""))["Rows"]}
            rows = end(rpc("fileList", Path="工作电脑/资料"))["Rows"]
            entries = {r["Name"]: r for r in rows}
            selected = entries[src.name]
            out = site.tmp / "target.bin"
            status = save(selected, out)
            assert status["State"] == "done" and status["Bytes"] == status["Total"] == src.stat().st_size
            assert hashlib.sha256(src.read_bytes()).digest() == hashlib.sha256(out.read_bytes()).digest()
            out.write_bytes(b"do not overwrite")
            assert save(selected, out)["State"] == "error"
            assert out.read_bytes() == b"do not overwrite"
            dest = site.tmp / "next.bin"
            assert save(selected, dest, cancel=True)["State"] == "canceled" and not dest.exists()
            assert save(entries[empty.name], dest)["State"] == "done" and dest.read_bytes() == b""
            src.write_bytes(b"changed")
            stale = site.tmp / "changed.bin"
            assert save(selected, stale)["State"] == "error" and not stale.exists()
            site.req("explorer", dict(id=inv["id"], enabled=False))
            assert end(rpc("fileList", Path=""))["State"] == "error"
            print("PASS viewer grant and revoke, hash, collision, cancel, zero bytes, changed source and temp cleanup")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--nas", type=Path, required=True)
    parser.add_argument("--smoke-dir", type=Path, required=True)
    parser.add_argument("--new", type=Path, default=project / "payload/islet-storage.exe")
    args = parser.parse_args()
    sys.path.insert(0, str(args.smoke_dir.resolve()))
    from smoke import TestSite
    with tempfile.TemporaryDirectory(dir=project.parent, prefix="test-save-") as root:
        run(TestSite(args.nas.resolve(), Path(root).resolve()), args.new.resolve())
