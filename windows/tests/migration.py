"""End-to-end migration with an isolated NAS, synthetic shares and a free WinFsp letter.
Run on Windows from an unpacked source tree. See README for companion test fixtures.
"""
from contextlib import contextmanager
import argparse
import ctypes
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

project = Path(__file__).resolve().parents[1]


def wait_for(check, message, seconds=32):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if check():
            return
        time.sleep(0.15)
    raise TimeoutError(message)


@contextmanager
def client(exe, site, profile):
    env = dict(site.env, APPDATA=str(profile), LOCALAPPDATA=str(profile))
    p = subprocess.Popen([str(exe), "--desktop-pipe"], cwd=site.tmp, env=env,
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                         stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)

    def request(op, **values):
        p.stdin.write((json.dumps(dict(Op=op, **values)) + "\n").encode())
        p.stdin.flush()
        response = p.stdout.readline()
        assert response, "worker stopped during " + op
        parsed = json.loads(response)
        assert not parsed.get("error"), op + " failed"
        return parsed.get("data")

    try:
        yield request
    finally:
        p.stdin.close()
        try:
            p.wait(12)
        except subprocess.TimeoutExpired:
            p.terminate()
            p.wait(3)
            raise


def run(site, old, new):
    site.init()
    letter = next(ch for ch in "ZYXUTSR" if not ctypes.windll.kernel32.GetLogicalDrives() & (1 << (ord(ch) - 65)))
    drive = Path(letter + ":/")
    assert not drive.exists()
    profile = site.tmp / "profile"
    profile.mkdir()
    folder = site.tmp / "test-share"
    folder.mkdir()
    (folder / "scratch.txt").write_bytes(os.urandom(77))
    (folder / "desktop.ini").write_bytes(b"protected")
    old_dir = profile / "Cloudreve Link"
    new_dir = profile / "IsletDrive"
    migration = [(".cloudreve-disks.json", "shares.json"), (".cloudreve-explorer.json", "explorer.json")]
    with site.launch():
        site.req("login", site.login)
        site.req("devices/alpha/scan", {})
        invite = site.req("connect/pair", dict(name="迁移测试", address=site.link))
        base = "devices/" + invite["id"] + "/"
        with client(old, site, profile) as rpc:
            rpc("pairOnly", Code=invite["code"])
            wait_for(lambda: rpc("state")["paired"], "pair")
            site.req("explorer", dict(id=invite["id"], enabled=True))
            entry = rpc("offer", Path=str(folder))
            selection = {k: entry[k] for k in ("Label", "Identity", "Path")}
            rpc("apply", Shares=[dict(selection, Write=True)], ConfirmSystemWrite=True)
            wait_for(lambda: rpc("state")["status"] == "online", "old connected")
            rpc("explorerSet", Enabled=True, Letter=letter)
            wait_for(drive.is_dir, "old mount")
        wait_for(lambda: not drive.exists(), "old unmount")
        assert not new_dir.exists()
        snapshot = [(old_dir / name).read_bytes() for name, _ in migration]
        with client(new, site, profile) as rpc:
            wait_for(lambda: rpc("state")["status"] == "online", "new connected")
            assert rpc("state")["paired"]
            assert [(x["Path"], x["Write"]) for x in rpc("state")["shares"]] == [(str(folder), True)]
            assert snapshot == [(new_dir / name).read_bytes() for _, name in migration]
            wait_for(drive.is_dir, "new mount")
            wait_for(lambda: rpc("explorerState")["Mounted"] == letter, "letter")
            assert (drive / "工作电脑/资料/说明.txt").read_bytes() == (site.a / "资料/说明.txt").read_bytes()
            site.req(base + "scan", {})
            files = site.req(base + "list", params=dict(path=folder.name))
            assert [Path(x["path"]).name for x in files["entries"]] == ["scratch.txt"]
            blob = os.urandom(83374)
            site.req(base + "upload", binary=blob, params={"path": folder.name, "name": "after.txt", "bytes": len(blob)})
            assert (folder / "after.txt").read_bytes() == blob
            print("PASS 0.3.3 -> IsletDrive, identical pairing, shares, ACL flags, drive, protected listing and writes")
            rpc("pause")
            rpc("explorerSet", Enabled=False, Letter=letter)
        wait_for(lambda: not drive.exists(), "final unmount")
        with client(new, site, profile) as rpc:
            state = rpc("state")
            assert state["paired"] and state["status"] == "paused"
            assert not rpc("explorerState")["Enabled"]
            assert snapshot == [(old_dir / name).read_bytes() for name, _ in migration]
            print("PASS original profile unchanged, subsequent launch honors pause and drive setting")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--nas", type=Path, required=True)
    parser.add_argument("--smoke-dir", type=Path, required=True)
    parser.add_argument("--old", type=Path, required=True)
    parser.add_argument("--new", type=Path, default=project / "payload/islet-storage.exe")
    args = parser.parse_args()
    sys.path.insert(0, str(args.smoke_dir.resolve()))
    sys.dont_write_bytecode = True
    from smoke import TestSite
    assert all(p.is_file() for p in (args.nas, args.old, args.new))
    with tempfile.TemporaryDirectory(dir=project.parent, prefix="migration-") as tempdir:
        run(TestSite(args.nas.resolve(), Path(tempdir).resolve()), args.old.resolve(), args.new.resolve())
