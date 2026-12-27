"""Exercise a macOS pipe worker against a disposable loopback Folio center.

python3 tests/center_downloads.py --nas /path/to/test-islet \
    --worker /path/to/test-storage --smoke-dir ../center/tests
"""
from contextlib import contextmanager
from pathlib import Path
import argparse
import hashlib
import json
import os
import select
import shutil
import subprocess
import sys
import tempfile
import time


TERMINAL = {"done", "error", "canceled"}
REMOTE = "工作电脑/资料"


@contextmanager
def client(worker, root):
    # The worker also looks for a legacy pairing next to its executable.
    # Copy just the binary so both lookup locations are empty.
    home = root / "mac"
    home.mkdir(mode=0o700)
    exe = home / "cloudreve-storage"
    shutil.copyfile(worker, exe)
    exe.chmod(0o700)
    env = dict(HOME=str(home), TMPDIR=str(home), PATH="/usr/bin:/bin:/usr/sbin:/sbin",
               LANG="en_US.UTF-8")
    with subprocess.Popen([str(exe), "--desktop-pipe"], cwd=home, env=env,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as process:
        def rpc(op, **params):
            process.stdin.write((json.dumps(dict(Op=op, **params)) + "\n").encode())
            process.stdin.flush()
            if not select.select([process.stdout], [], [], 15)[0]:
                raise TimeoutError(op)
            line = process.stdout.readline()
            assert line, "worker exited during " + op
            response = json.loads(line)
            assert "data" in response and not response.get("error"), op + " failed"
            return response["data"]

        try:
            yield rpc
        finally:
            process.stdin.close()
            try:
                process.wait(timeout=12)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
                raise
        assert process.returncode == 0, "worker exit code %d" % process.returncode


def until(read, ready, name):
    deadline = time.monotonic() + 35
    while time.monotonic() < deadline:
        value = read()
        if ready(value):
            return value
        time.sleep(0.06)
    raise TimeoutError(name)


def read_job(rpc, op, expected="done", **params):
    job = rpc(op, **params)
    view = until(lambda: rpc("filePoll", Job=job, Offset=0),
                 lambda v: v["State"] in TERMINAL, op)
    assert view["ID"] == job and view["State"] == expected, (op, view["State"])
    assert rpc("downloadStatus") is None, "read job occupied download slot"
    assert rpc("fileDone", Job=job)
    return view


def remote_file(row):
    return dict(Path=REMOTE + "/" + row["Name"], Size=row["Size"], Modified=row["Modified"])


def save(rpc, row, target, expected):
    job = rpc("fileSave", Destination=str(target), **remote_file(row))
    if expected == 'canceled':
        assert rpc('fileCancel', Job=job), 'cancel not accepted'
    previous = 0

    def progress():
        nonlocal previous
        status = rpc("downloadStatus")
        assert status and status["ID"] == job and status["Name"] == target.name
        assert status["State"] in TERMINAL | {"connecting", "working", "saving", "canceling"}
        assert status["Total"] == row["Size"] and previous <= status["Bytes"] <= status["Total"]
        assert status["BytesPerSecond"] >= 0 and status["RemainingSeconds"] >= -1
        assert isinstance(status["Stalled"], bool)
        previous = status["Bytes"]
        return status

    last = until(progress, lambda v: v["State"] in TERMINAL, "downloadStatus")
    assert last["State"] == expected, (target.name, last["State"])
    if expected == "done":
        assert last["Bytes"] == last["Total"] and last["RemainingSeconds"] == 0
    assert rpc("fileDone", Job=job)
    assert rpc("downloadStatus") is None, "download slot not released"
    assert not list(target.parent.glob(".*-download-*")), "temporary download left behind"


def run(site, worker):
    site.env.update(TMPDIR=str(site.tmp), PATH="/usr/bin:/bin:/usr/sbin:/sbin")
    site.init()
    folder = site.a / "资料"
    src = folder / "下载验证 #+.bin"
    src.write_bytes(os.urandom(9 * 1024 * 1024 + 1))
    empty = folder / "空文件.txt"
    empty.write_bytes(b"")
    out = site.tmp / "downloads"
    out.mkdir()
    with site.launch(), client(worker, site.tmp) as rpc:
        site.req("login", site.login)
        site.req("devices/alpha/scan", {})
        invite = site.req("connect/pair", dict(name="Mac 隔离测试", address=site.link))
        initial = rpc("state")
        assert initial["platform"] == "darwin" and not initial["paired"] and not initial["shares"]
        assert rpc("downloadStatus") is None
        rpc("pairOnly", Code=invite["code"])
        state = until(lambda: rpc("state"), lambda s: s["paired"] or s["status"] == "failed", "pair")
        assert state["paired"] and not state["shares"]
        read_job(rpc, "fileList", expected="error", Path="")
        site.req("explorer", dict(id=invite["id"], enabled=True))
        devices = read_job(rpc, "fileList", Path="")["Rows"]
        assert any(d["Name"] == "工作电脑" and d["Dir"] for d in devices)
        rows = read_job(rpc, "fileList", Path=REMOTE)["Rows"]
        entries = {r["Name"]: r for r in rows}
        text = read_job(rpc, "filePreview", **remote_file(entries["说明.txt"]))
        assert text["Mime"] == "text/plain" and text["Body"] == "Hello, 书匣"
        print("PASS pair without shares, denied before grant, device list and text preview")

        selected = entries[src.name]
        target = out / "保存副本.bin"
        save(rpc, selected, target, "done")
        assert hashlib.sha256(src.read_bytes()).digest() == hashlib.sha256(target.read_bytes()).digest()
        target.write_bytes(b"keep original")
        save(rpc, selected, target, "error")
        assert target.read_bytes() == b"keep original"
        canceled = out / "cancel.bin"
        save(rpc, selected, canceled, "canceled")
        assert not canceled.exists()
        save(rpc, entries[empty.name], out / "empty.txt", "done")
        assert (out / "empty.txt").read_bytes() == b""
        src.write_bytes(b"changed")
        save(rpc, selected, out / "stale.bin", "error")
        assert not (out / "stale.bin").exists()
        site.req("explorer", dict(id=invite["id"], enabled=False))
        read_job(rpc, "fileList", expected="error", Path="")
        read_job(rpc, "filePreview", expected="error", **remote_file(entries["说明.txt"]))
        print("PASS download status, SHA-256, collision, cancellation, empty file, stale source, cleanup and revoke")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Enable Python assertions for this test")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--nas", type=Path, required=True)
    parser.add_argument("--worker", type=Path, required=True)
    parser.add_argument("--smoke-dir", type=Path, required=True)
    args = parser.parse_args()
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(args.smoke_dir.resolve(strict=True)))
    from smoke import TestSite

    project = Path(__file__).resolve().parents[1]
    with tempfile.TemporaryDirectory(prefix="test-downloads-", dir=project) as scratch:
        run(TestSite(args.nas.resolve(strict=True), Path(scratch).resolve()),
            args.worker.resolve(strict=True))
