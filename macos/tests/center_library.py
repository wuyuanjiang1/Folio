"""P1 end-to-end regression for the macOS native pipe worker against a real center.

Covers desktop library Code ops (search/resolve/stars/star/visit/saved/recent/
clearRecent), browse-only copy denial, real cross-device copy authorized via
admin POST /api/explorer-transfer {id,enabled:true} (tasks, exact bytes and
no-overwrite of same-name targets), revoke + re-grant not restoring copy, and
native batch downloads (queue_downloads pipe equivalent + localTasks) into an
isolated directory including nested subdirectories.

Run with the center and desktop pipe worker binaries, using only fresh loopback
ports and per-run temporary directories:

    python3 tests/center_library.py \
        --nas ../center/islet \
        --worker desktop/storage/cloudreve-storage-aarch64-apple-darwin \
        --smoke-dir ../center/tests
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

COPY_TERMINAL = {"done", "failed", "canceled"}
LOCAL_TERMINAL = {"done", "failed", "canceled"}
REMOTE_LABEL = "工作电脑"   # local alpha's SFTP explorer label
DEST_LABEL = "家庭 NAS"     # local beta's SFTP explorer label


@contextmanager
def pipe_worker(worker, root):
    """Spawn --desktop-pipe with an isolated HOME, mirroring macOS host RPC."""
    home = root / "mac"
    home.mkdir(mode=0o700)
    exe = home / "cloudreve-storage"
    # Copy just the executable so neither lookup path finds legacy pairing files.
    shutil.copyfile(worker, exe)
    exe.chmod(0o700)
    env = dict(HOME=str(home), TMPDIR=str(home), PATH="/usr/bin:/bin:/usr/sbin:/sbin",
               LANG="en_US.UTF-8")
    errlog = (root / "worker-stderr.log").open("wb")
    with subprocess.Popen([str(exe), "--desktop-pipe"], cwd=home, env=env,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=errlog) as proc:
        def raw(op, **params):
            proc.stdin.write((json.dumps(dict(Op=op, **params), ensure_ascii=False) + "\n").encode("utf8"))
            proc.stdin.flush()
            if not select.select([proc.stdout], [], [], 20)[0]:
                raise TimeoutError("worker RPC timed out: " + op)
            line = proc.stdout.readline()
            assert line, "worker exited during " + op
            return json.loads(line)

        def rpc(op, **params):
            resp = raw(op, **params)
            assert "data" in resp and not resp.get("error"), (op, resp)
            return resp["data"]

        def denied(op, contains=None, **params):
            resp = raw(op, **params)
            err = resp.get("error")
            assert err and "data" not in resp, (op, resp)
            if contains:
                assert contains in err, (op, contains, err)
            return err

        try:
            yield rpc, denied
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=12)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
                raise
        errlog.close()
        stderr = (root / "worker-stderr.log").read_text(encoding="utf-8", errors="replace")
        assert proc.returncode == 0, ("worker exit code", proc.returncode, stderr[-500:])


def until(read, ready, name, timeout=45):
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        last = read()
        if ready(last):
            return last
        time.sleep(0.1)
    raise TimeoutError((name, last))


def sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def library(rpc, req):
    data = rpc("library", Code=json.dumps(req, ensure_ascii=False))
    assert isinstance(data, dict), (req.get("op"), data)
    return data


def library_denied(denied, req, contains=None):
    return denied("library", contains=contains, Code=json.dumps(req, ensure_ascii=False))


def local_tasks(rpc):
    data = rpc("localTasks", Code=json.dumps({"op": "tasks"}))
    assert isinstance(data.get("tasks"), list), data
    return data["tasks"]


def copy_tasks(rpc):
    data = library(rpc, {"op": "tasks"})
    assert isinstance(data.get("tasks"), list), data
    return data["tasks"]


def wait_copy(rpc, task_ids, expected, label):
    def ready(tasks):
        by_id = {t["id"]: t for t in tasks}
        return all(by_id.get(tid, {}).get("state") in COPY_TERMINAL for tid in task_ids)

    tasks = until(lambda: copy_tasks(rpc), ready, label + " terminal")
    by_id = {t["id"]: t for t in tasks}
    out = []
    for tid in task_ids:
        t = by_id[tid]
        assert t["state"] == expected, (label, t["id"], t["state"], t["message"])
        out.append(t)
    return out


def assert_no_staging(root):
    leftovers = [str(p) for p in Path(root).rglob("*") if p.name.startswith(".cloudreve-part-")]
    assert not leftovers, ("copy staging dirs left behind", leftovers)


def assert_no_parts(root):
    leftovers = [str(p) for p in Path(root).rglob("*") if p.name.startswith(".islet-part-")]
    assert not leftovers, ("partial download files left behind", leftovers)


def run(site, worker):
    site.env.update(TMPDIR=str(site.tmp), PATH="/usr/bin:/bin:/usr/sbin:/sbin")
    site.init()

    # Fixture data on alpha (source) and beta (writable destination).
    folder = site.a / "资料"
    src = folder / "library-复制源.bin"
    src_bytes = os.urandom(3 * 1024 * 1024 + 137)
    src.write_bytes(src_bytes)
    readme = folder / "说明.txt"  # written by TestSite.init as "Hello, 书匣"
    readme_text = readme.read_bytes()

    batch_dir = folder / "批量下载集"
    (batch_dir / "子目录" / "深层").mkdir(parents=True)
    (batch_dir / "根文件.txt").write_bytes("批量根文件内容".encode("utf8"))
    inner_bin = batch_dir / "子目录" / "内层 #1.bin"
    inner_bytes = os.urandom(256 * 1024 + 7)
    inner_bin.write_bytes(inner_bytes)
    deep_file = batch_dir / "子目录" / "深层" / "深层文件.txt"
    deep_file.write_bytes(b"deep-leaf\n" * 97)
    # Hidden entries must be skipped by both copy and batch download.
    (batch_dir / "子目录" / ".hidden-secret").write_bytes(b"do-not-download")

    same_name = folder / "同名保留.bin"
    same_name.write_bytes(b"source payload that must not overwrite target\n")

    dest_root = site.b / "收件箱"
    dest_root.mkdir()

    with site.launch(), pipe_worker(worker, site.tmp) as (rpc, denied):
        site.req("login", site.login)
        for dev_id in ("alpha", "beta"):
            site.req("devices/%s/scan" % dev_id, {})
        site.req("devices/alpha/list", params={"path": "资料"})

        # --- Unpaired worker cannot call library or localQueue ---
        denied("library", Code=json.dumps({"op": "search", "q": src.name}))
        denied("localQueue", "配对", Destination=str(site.tmp / "unpaired-out"),
               Items=[{"path": REMOTE_LABEL + "/资料/说明.txt", "dir": False, "size": 1, "modified": 0}])
        state0 = rpc("state")
        assert state0["platform"] == "darwin" and not state0["paired"], state0

        invite = site.req("connect/pair", dict(name="Mac 资料库测试", address=site.link))
        mac_id = invite["id"]
        assert mac_id not in ("alpha", "beta")
        rpc("pairOnly", Code=invite["code"])
        paired = until(lambda: rpc("state"), lambda s: s["paired"] or s["status"] == "failed", "pairOnly")
        assert paired["paired"] and not paired["shares"], paired
        # Pairing code embeds the hub's dynamic loopback address.
        assert invite["code"].split("|")[0] == site.link, invite["code"]

        # --- Paired but browse not granted: library denied ---
        library_denied(denied, {"op": "search", "q": src.name})
        library_denied(denied, {"op": "tasks"})

        # localTasks is reachable for task listing only, and rejects other ops/params.
        assert local_tasks(rpc) == []
        for bad in ({"op": "copy"}, {"op": "tasks", "id": "x"}, {"op": "tasks", "action": "pause"},
                    {"op": "control"}, {"op": "control", "id": "x", "action": "bogus"}):
            denied("localTasks", Code=json.dumps(bad))

        # --- Grant browse ONLY (explorer) ---
        site.req("explorer", dict(id=mac_id, enabled=True))
        state_paired = rpc("state")
        device_number = state_paired["deviceNumber"]
        assert mac_id.endswith(device_number), (mac_id, device_number)

        # resolve: SFTP label + relative path -> stable device ID
        resolved = library(rpc, {"op": "resolve", "label": REMOTE_LABEL, "path": "资料/" + src.name})
        alpha_item = resolved["item"]
        alpha_id = alpha_item["device"]
        assert alpha_id == "alpha", alpha_item
        assert alpha_item["path"] == "资料/" + src.name and not alpha_item["dir"], alpha_item
        assert alpha_item["size"] == len(src_bytes) and alpha_item["online"], alpha_item
        assert alpha_item["label"] == REMOTE_LABEL and isinstance(alpha_item["modified"], str), alpha_item
        assert alpha_item["starred"] is False
        assert resolved["canTransfer"] is False, resolved

        dest_res = library(rpc, {"op": "resolve", "label": DEST_LABEL, "path": "收件箱"})
        beta_id = dest_res["item"]["device"]
        assert beta_id == "beta" and dest_res["item"]["dir"], dest_res
        assert dest_res["canTransfer"] is False

        # describe with device+path
        described = library(rpc, {"op": "describe", "device": alpha_id, "path": "资料/" + src.name})
        assert described["item"]["device"] == alpha_id and described["item"]["path"] == alpha_item["path"]

        # search (substring, device filter, root list)
        found = library(rpc, {"op": "search", "q": src.name, "type": "all", "device": alpha_id})
        assert found["total"] >= 1 and any(i["path"] == "资料/" + src.name for i in found["items"]), found
        assert found["canTransfer"] is False
        roots = library(rpc, {"op": "search", "q": "", "type": "all"})
        assert roots["total"] >= 3 and len(roots["devices"]) >= 3, roots
        batch_search = library(rpc, {"op": "search", "q": "内层", "type": "all"})
        # Indexer may scan asynchronously; force refresh then poll if needed.
        if not any(i["path"] == "资料/批量下载集/子目录/" + inner_bin.name for i in batch_search["items"]):
            library(rpc, {"op": "index", "device": alpha_id})
            until(lambda: library(rpc, {"op": "search", "q": inner_bin.name, "type": "all"}),
                  lambda r: any(i["path"] == "资料/批量下载集/子目录/" + inner_bin.name for i in r["items"]),
                  "index contains nested bin")

        # stars / star / saved / visit / recent / clearRecent
        assert library(rpc, {"op": "stars", "device": alpha_id})["paths"] == []
        star_rel = "资料/" + src.name
        assert library(rpc, {"op": "star", "device": alpha_id, "path": star_rel, "enabled": True}) == {"ok": True}
        assert library(rpc, {"op": "stars", "device": alpha_id})["paths"] == [star_rel]
        saved = library(rpc, {"op": "saved", "offset": 0})
        assert [i["path"] for i in saved["items"]] == [star_rel], saved
        assert saved["items"][0]["starred"] is True and saved["items"][0]["label"] == REMOTE_LABEL

        visit_rel = "资料/批量下载集/子目录"
        assert library(rpc, {"op": "visit", "device": alpha_id, "path": visit_rel}) == {"ok": True}
        assert library(rpc, {"op": "visit", "device": alpha_id, "path": "资料/说明.txt"}) == {"ok": True}
        recent = library(rpc, {"op": "recent", "offset": 0})
        assert [i["path"] for i in recent["items"][:2]] == ["资料/说明.txt", visit_rel], recent
        assert recent["items"][0].get("visited")

        # Owner isolation: paired desktop's stars/visits are NOT the admin's.
        admin_saved = site.req("library", {"op": "saved", "offset": 0})
        admin_recent = site.req("library", {"op": "recent", "offset": 0})
        assert admin_saved["items"] == [] and admin_recent["items"] == [], (admin_saved, admin_recent)
        assert admin_saved["canTransfer"] is True  # admin principal can copy

        assert library(rpc, {"op": "clearRecent"}) == {"ok": True}
        assert library(rpc, {"op": "recent", "offset": 0})["items"] == []
        assert library(rpc, {"op": "stars", "device": alpha_id})["paths"] == [star_rel]
        assert library(rpc, {"op": "star", "device": alpha_id, "path": star_rel, "enabled": False}) == {"ok": True}
        assert library(rpc, {"op": "saved", "offset": 0})["items"] == []
        print("PASS library search/resolve/describe/stars/star/visit/saved/recent/clearRecent, owner isolation, browse-only canTransfer=false")

        # --- Default browse-only: copy is denied ---
        library_denied(denied, {
            "op": "copy", "items": [{"device": alpha_id, "path": star_rel}],
            "to": beta_id, "target": "收件箱",
        }, contains="授权")
        assert not (dest_root / src.name).exists()

        # --- Admin enables copy via POST /api/explorer-transfer {id,enabled:true} ---
        site.req("explorer-transfer", {"id": mac_id, "enabled": True})
        assert library(rpc, {"op": "search", "q": src.name})["canTransfer"] is True

        submitted = library(rpc, {
            "op": "copy",
            "items": [
                {"device": alpha_id, "path": star_rel},
                {"device": alpha_id, "path": "资料/批量下载集"},
            ],
            "to": beta_id, "target": "收件箱",
        })
        views = submitted["tasks"]
        assert len(views) == 2, submitted
        ids = [t["id"] for t in views]
        for t in views:
            for key in ("id", "name", "source", "target", "state", "bytes", "total", "speed", "message", "created"):
                assert key in t, (key, t)
        assert set(ids) <= {t["id"] for t in copy_tasks(rpc)}

        finished = wait_copy(rpc, ids, "done", "cross-device copy")
        expected_bytes = len(src_bytes) + sum(f.stat().st_size for f in batch_dir.rglob("*") if f.is_file() and not f.name.startswith("."))
        assert sum(t["bytes"] for t in finished) == expected_bytes, finished
        for t in finished:
            assert t["bytes"] == t["total"] and t["target"].endswith(t["name"])

        assert sha256(dest_root / src.name) == hashlib.sha256(src_bytes).hexdigest()
        copied_tree = dest_root / "批量下载集"
        for rel in ("根文件.txt", "子目录/内层 #1.bin", "子目录/深层/深层文件.txt"):
            assert (copied_tree / rel).read_bytes() == (batch_dir / rel).read_bytes(), rel
        assert not (copied_tree / "子目录" / ".hidden-secret").exists()
        assert_no_staging(site.b)

        # Same-name existing file must never be overwritten (task fails, bytes intact).
        sentinel = dest_root / "同名保留.bin"
        keep_bytes = b"pre-existing sentinel - must not be overwritten"
        sentinel.write_bytes(keep_bytes)
        coll = library(rpc, {
            "op": "copy",
            "items": [{"device": alpha_id, "path": "资料/" + same_name.name}],
            "to": beta_id, "target": "收件箱",
        })["tasks"]
        failed = wait_copy(rpc, [coll[0]["id"]], "failed", "copy same-name collision")
        assert "同名" in failed[0]["message"] or "覆盖" in failed[0]["message"], failed
        assert sentinel.read_bytes() == keep_bytes
        assert_no_staging(site.b)

        # Re-copy to an existing name from our own earlier copy also fails cleanly.
        prior_hash = sha256(dest_root / src.name)
        coll2 = library(rpc, {
            "op": "copy",
            "items": [{"device": alpha_id, "path": star_rel}],
            "to": beta_id, "target": "收件箱",
        })["tasks"]
        wait_copy(rpc, [coll2[0]["id"]], "failed", "copy onto copied target")
        assert sha256(dest_root / src.name) == prior_hash
        assert_no_staging(site.b)
        print("PASS browse-only copy denied, explorer-transfer grant, real copy + tasks byte counts, no-overwrite of same-name targets")

        # --- Revoke then re-grant browse: copy must NOT automatically return ---
        site.req("explorer-transfer", {"id": mac_id, "enabled": False})
        site.req("explorer", {"id": mac_id, "enabled": False})
        site.req("explorer", {"id": mac_id, "enabled": True})
        assert library(rpc, {"op": "search", "q": src.name})["canTransfer"] is False
        library_denied(denied, {
            "op": "copy", "items": [{"device": alpha_id, "path": star_rel}],
            "to": beta_id, "target": "收件箱",
        }, contains="授权")

        # Toggle explorer off/on again (without touching explorer-transfer):
        site.req("explorer", {"id": mac_id, "enabled": False})
        site.req("explorer", {"id": mac_id, "enabled": True})
        assert library(rpc, {"op": "resolve", "label": REMOTE_LABEL, "path": star_rel})["canTransfer"] is False
        print("PASS revoke explorer-transfer / revoke+regrant explorer never restores copy permission")

        # --- Native batch downloads into isolated local directory ---
        out = (site.tmp / "batch-out").resolve()
        out.mkdir(mode=0o700)
        # Symlink destination must be refused by validateLocalDestination.
        # (Worker-side localQueue also validates under --desktop-pipe.)
        link_dir = site.tmp / "link-out"
        link_dir.symlink_to(out)
        denied("localQueue", Destination=str(link_dir), Items=[{"path": REMOTE_LABEL + "/资料/说明.txt", "dir": False, "size": len(readme_text), "modified": int(readme.stat().st_mtime)}], Code="{}")
        # Empty items and missing Destination are rejected before any write.
        denied("localQueue", Destination=str(out), Items=[])
        denied("localQueue", Items=[{"path": REMOTE_LABEL + "/资料/说明.txt", "dir": False, "size": len(readme_text), "modified": 0}])

        # Pre-create 说明.txt in destination to verify local download non-overwrite.
        sentinel_local = out / "说明.txt"
        local_sentinel = b"local pre-existing sentinel"
        sentinel_local.write_bytes(local_sentinel)

        # This is the exact pipe message Tauri queue_downloads sends after the
        # native folder picker (Op=localQueue, Items, Destination, Code).
        items = [
            {"path": REMOTE_LABEL + "/资料/批量下载集", "dir": True, "size": 0, "modified": 0},
            {"path": REMOTE_LABEL + "/资料/说明.txt", "dir": False, "size": len(readme_text), "modified": int(readme.stat().st_mtime)},
            {"path": REMOTE_LABEL + "/资料/批量下载集/子目录/内层 #1.bin", "dir": False,
             "size": len(inner_bytes), "modified": int(inner_bin.stat().st_mtime)},
        ]
        submitted_dl = rpc("localQueue", Items=items, Destination=str(out), Code=json.dumps(items))
        assert submitted_dl is True, submitted_dl

        batch_ids = set()
        def batches_ready(tasks):
            # Tasks are returned newest first; collect our three Source roots.
            matched = [t for t in tasks if t["source"] in {i["path"] for i in items}]
            for t in matched:
                batch_ids.add(t["id"])
            ours = [t for t in tasks if t["id"] in batch_ids]
            return len(ours) == len(items) and all(t["state"] in LOCAL_TERMINAL for t in ours)

        done_list = until(lambda: local_tasks(rpc), batches_ready, "localTasks batch completion", timeout=60)
        for t in done_list:
            if t["id"] in batch_ids:
                assert t["state"] == "done", (t["name"], t["state"], t["message"])
                assert t["bytes"] == t["total"], t

        # Directory item lands under its basename with full nested tree intact.
        dl_root = out / "批量下载集"
        for rel in ("根文件.txt", "子目录/内层 #1.bin", "子目录/深层/深层文件.txt"):
            got = dl_root / rel
            assert got.is_file(), ("missing downloaded file", str(got))
            assert sha256(got) == sha256(batch_dir / rel), rel
        assert not (dl_root / "子目录" / ".hidden-secret").exists(), "hidden file must not be downloaded"

        # 说明.txt collision kept sentinel and wrote a " (1)" sibling with real content.
        assert sentinel_local.read_bytes() == local_sentinel, "local existing file overwritten"
        renamed = [p for p in out.glob("说明*.txt") if p.name != "说明.txt"]
        assert len(renamed) == 1 and renamed[0].read_bytes() == readme_text, [p.name for p in out.iterdir()]

        # Third item (same file also inside the directory batch) got a unique name.
        inner_copies = [p for p in out.rglob("*") if p.is_file() and p.name.startswith("内层 #1")]
        assert len(inner_copies) == 2, [str(p) for p in inner_copies]
        for p in inner_copies:
            assert sha256(p) == hashlib.sha256(inner_bytes).hexdigest()
        assert_no_parts(out)

        # Tasks can be dismissed via localTasks control once finished.
        sample_id = next(iter(batch_ids))
        assert rpc("localTasks", Code=json.dumps({"op": "control", "id": sample_id, "action": "dismiss"})) == {"ok": True}
        remaining_ids = {t["id"] for t in local_tasks(rpc)}
        assert sample_id not in remaining_ids

        # Revoking browse makes localQueue fail (SFTP viewer session rejected).
        site.req("explorer", {"id": mac_id, "enabled": False})
        denied("localQueue", Items=[items[1]], Destination=str(out))

    print("ALL PASS macOS native library + copy authorization + batch download end-to-end")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Enable Python assertions for this test")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--nas", type=Path, required=True, help="islet center binary")
    parser.add_argument("--worker", type=Path, required=True, help="macOS desktop pipe worker binary")
    parser.add_argument("--smoke-dir", type=Path, required=True, help="path to center/tests")
    args = parser.parse_args()
    sys.dont_write_bytecode = True
    here = Path(__file__).resolve().parent
    sys.path.insert(0, str(args.smoke_dir.resolve(strict=True)))
    from smoke import TestSite

    # Use a normal, non-hidden, non-symlink short temporary root outside
    # /private/var and ~/Library (both carry UF_HIDDEN or protected names on
    # macOS, which validateLocalDestination/localDirAttrsOK reject). Default
    # to macos (same place center_downloads.py creates scratch).
    default_scratch = Path(__file__).resolve().parents[1]
    scratch_parent = Path(os.environ.get("ISLET_TEST_SCRATCH", str(default_scratch))).resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="isletmaclib-", dir=scratch_parent) as scratch:
        run(TestSite(args.nas.resolve(strict=True), Path(scratch).resolve()),
            args.worker.resolve(strict=True))
