"""End-to-end regression for Folio chunked file delivery (send ops).

Spins up a real temporary ``islet`` center on fresh 127.0.0.1 ports with random
admin credentials and isolated HOME/config directories, plus real macOS
``--desktop-pipe`` worker subprocesses (one sender, one receiver Link).

Covers:
  * unauthenticated HTTP and unpaired / browse-only / non-transfer workers denied;
  * sendList root/folder pagination, writable/online flags and offline snapshots;
  * chunked upload from a never-shared local folder (768 KiB chunks + tail),
    nonce/id replay idempotency, conflicting or out-of-order chunk rejection,
    oversized chunk rejection, mid-upload seal failure, sendAbort semantics,
    repeated seal and post-seal start returning sealed=true without duplicates;
  * nested and empty directories (explicit and implicit parents, cross-file
    stream chunks) and manifest path-traversal validation;
  * receiver Link paused -> center task queued/waiting offline (plus task
    pause/resume and offline sendRefs queueing) -> receiver back online ->
    automatic landing with exact bytes;
  * reverse NAS -> specified computer writable share via sendRefs (file and
    folder, nonce idempotency, invalid/conflicting refs rejected);
  * same-name file/directory collisions never overwrite existing content;
  * revoking transfer/browse immediately denies new deliveries.

Run from macos/ after building center/islet and the local storage worker:

    python3 tests/center_send.py --nas ../center/islet \
        --worker desktop/storage/cloudreve-storage-aarch64-apple-darwin
"""
from contextlib import contextmanager, ExitStack
import time
from pathlib import Path
import argparse
import base64
import hashlib
import http.client
import json
import os
import secrets
import shutil
import sys
import tempfile

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from center_library import (  # noqa: E402
    pipe_worker,
    until,
    library,
    library_denied,
    sha256,
    copy_tasks,
    assert_no_staging,
    assert_no_parts,
)

CHUNK = 768 * 1024
TERMINAL = {"done", "failed", "canceled"}
SEND_OPS = ("sendList", "sendStart", "sendChunk", "sendSeal", "sendAbort", "sendRefs")
BAD_REQ = {"op": "sendStart", "nonce": "0" * 32, "to": "beta", "target": "", "files": [{"path": "a.bin", "size": 1, "dir": False}]}


def nonce():
    return secrets.token_hex(16)


def b64(data):
    return base64.b64encode(data).decode("ascii")


def task_by_id(rpc, task_id):
    for t in copy_tasks(rpc):
        if t["id"] == task_id:
            return t
    return None


def wait_tasks(rpc, task_ids, expected, label, timeout=90):
    def ready(tasks):
        by_id = {t["id"]: t for t in tasks}
        return all(by_id.get(tid, {}).get("state") in TERMINAL for tid in task_ids)

    tasks = until(lambda: copy_tasks(rpc), ready, label + " terminal", timeout=timeout)
    by_id = {t["id"]: t for t in tasks}
    out = []
    for tid in task_ids:
        t = by_id[tid]
        assert t["state"] == expected, (label, t["id"], t["state"], t["message"])
        assert t.get("delivery") is True, (label, "expected delivery=true on center task", t)
        out.append(t)
    return out


def admin_req(site, path, payload=None, **kw):
    """site.req with one reconnect on stale keepalive sockets."""
    for attempt in (0, 1):
        try:
            return site.req(path, payload, **kw)
        except (http.client.HTTPException, ConnectionError, TimeoutError):
            if attempt == 1:
                raise
            try:
                site.api.close()
            except Exception:
                pass
            site.api = http.client.HTTPConnection(site.url, timeout=18)


def send_list(rpc, device="", path="", offset=0):
    res = library(rpc, {"op": "sendList", "device": device, "path": path, "offset": offset})
    for key in ("canTransfer", "items", "total", "writable", "online"):
        assert key in res, (key, res)
    assert isinstance(res["items"], list) and isinstance(res["total"], int), res
    assert isinstance(res["canTransfer"], bool) and isinstance(res["writable"], bool), res
    for item in res["items"]:
        assert item["dir"] is True, item
        for key in ("device", "name", "label", "path", "online", "writable"):
            assert key in item, (key, item)
    return res


def try_send_list(rpc, device, path, offset=0):
    try:
        return send_list(rpc, device, path, offset)
    except AssertionError:
        return None


def send_stream(rpc, task_id, stream, start=0):
    pos = start
    while pos < len(stream):
        piece = stream[pos:pos + CHUNK]
        res = library(rpc, {"op": "sendChunk", "id": task_id, "offset": pos, "body": b64(piece)})
        assert res.get("offset") == pos + len(piece), ("chunk offset mismatch", pos, res)
        if res.get("digest"):
            assert res["digest"] == hashlib.sha256(piece).hexdigest(), ("chunk digest mismatch", pos)
        pos = res["offset"]
    return pos


def pair_worker(site, rpc, label):
    invite = admin_req(site, "connect/pair", dict(name=label, address=site.link))
    assert invite["code"].split("|")[0] == site.link
    rpc("pairOnly", Code=invite["code"])
    state = until(lambda: rpc("state"), lambda s: s["paired"] or s["status"] == "failed", label + " pairOnly")
    assert state["paired"] and not state["shares"], state
    return invite["id"]


def device_online(site, device_id, online, timeout=30):
    def check(devices):
        row = next((d for d in devices if d["id"] == device_id), None)
        return row is not None and row["online"] is online
    return until(lambda: admin_req(site, "devices"), check, "device online=%s" % online, timeout=timeout)


@contextmanager
def two_workers(sender_bin, receiver_bin, root):
    sroot = root / "pipe-sender"
    rroot = root / "pipe-receiver"
    sroot.mkdir(mode=0o700)
    rroot.mkdir(mode=0o700)
    with ExitStack() as sending, pipe_worker(receiver_bin, rroot) as receiver:
        sender = sending.enter_context(pipe_worker(sender_bin, sroot))
        yield sender, receiver, sending.close


def run(site, worker, receiver_worker):
    site.env.update(
        TMPDIR=str(site.tmp),
        TEMP=str(site.tmp),
        TMP=str(site.tmp),
        PATH="/usr/bin:/bin:/usr/sbin:/sbin",
        XDG_CONFIG_HOME=str(site.tmp / "xdg-config"),
        XDG_CACHE_HOME=str(site.tmp / "xdg-cache"),
    )
    site.login["name"] = "folio-e2e-" + secrets.token_hex(6)
    site.login["password"] = secrets.token_hex(24)
    site.init()

    # Never-shared local source folder: it is deliberately outside every device
    # root and is never added to worker Shares or the center devices.json.
    unshared = site.tmp / "本机未共享源"
    unshared.mkdir()
    big_name = "未共享大文件.bin"
    big_payload = os.urandom(2 * CHUNK + 12345)
    (unshared / big_name).write_bytes(big_payload)
    assert not (unshared / ".cloudreve-device-id").exists()

    # NAS (beta) fixtures, created before launch so the initial scan indexes them.
    inbox = site.b / "收件箱"
    inbox.mkdir()
    pager = site.b / "分页集"
    pager.mkdir()
    for i in range(65):
        (pager / ("子目录%02d" % i)).mkdir()
    (site.b / "同名目录").mkdir()
    (site.b / "同名目录" / "保留.txt").write_bytes(b"sentinel-inside-existing-dir")
    nas_shared = site.b / "共享资料"
    (nas_shared / "内层").mkdir(parents=True)
    (nas_shared / "空子目录").mkdir()
    inner_ref_bytes = os.urandom(96 * 1024 + 11)
    (nas_shared / "内层" / "内层.bin").write_bytes(inner_ref_bytes)
    (nas_shared / "根.txt").write_bytes("NAS共享根文件".encode("utf8"))
    single_ref_bytes = os.urandom(4096 + 17)
    (site.b / "nas-单发.txt").write_bytes(single_ref_bytes)
    (inbox / "已有同名.bin").write_bytes(b"pre-existing-inbox-sentinel")

    with ExitStack() as server, two_workers(worker, receiver_worker, site.tmp) as (send_pipe, recv_pipe, shutdown_sender):
        server.enter_context(site.launch())
        sender_rpc, sender_denied = send_pipe
        receiver_rpc, receiver_denied = recv_pipe

        # --- 1. Unauthenticated HTTP and unpaired worker are forbidden ---------
        site.cookie = ""
        assert admin_req(site, "library", {"op": "sendList", "device": "", "path": ""}, deny=True) == 401
        site.req("login", site.login)
        saved_cookie = site.cookie
        site.cookie = ""
        assert admin_req(site, "library", {"op": "sendList", "device": "", "path": ""}, deny=True) == 401
        site.cookie = saved_cookie

        bad_chunk_id = "a" * 32
        unauth_reqs = [
            {"op": "sendList", "device": "", "path": "", "offset": 0},
            BAD_REQ,
            {"op": "sendChunk", "id": bad_chunk_id, "offset": 0, "body": b64(b"x")},
            {"op": "sendSeal", "id": bad_chunk_id},
            {"op": "sendAbort", "id": bad_chunk_id},
            {"op": "sendRefs", "nonce": nonce(), "to": "beta", "target": "", "items": [{"device": "alpha", "path": "资料/说明.txt"}]},
        ]
        for req in unauth_reqs:
            sender_denied("library", Code=json.dumps(req))
        st0 = sender_rpc("state")
        assert st0["platform"] == "darwin" and not st0["paired"] and not st0["shares"], st0
        print("PASS unauthenticated HTTP 401 and unpaired --desktop-pipe denied for all six send ops")

        # --- 2. Pair + browse-only denial, then explorer-transfer grant --------
        sender_id = pair_worker(site, sender_rpc, "Mac投递-" + secrets.token_hex(3))
        for req in unauth_reqs:
            sender_denied("library", Code=json.dumps(req))
        print("PASS paired without browse grant still denied for all six send ops")

        admin_req(site, "explorer", dict(id=sender_id, enabled=True))
        for req in (BAD_REQ, unauth_reqs[2], unauth_reqs[3], unauth_reqs[4], unauth_reqs[5]):
            library_denied(sender_denied, req, contains="授权")
        browse_list = send_list(sender_rpc, "", "", 0)
        assert browse_list["canTransfer"] is False, browse_list
        assert browse_list["writable"] is False, browse_list
        assert browse_list["total"] >= 4 and len(browse_list["items"]) == browse_list["total"], browse_list
        for item in browse_list["items"]:
            assert item["path"] == "" and item["dir"] is True, item
        assert any(i["device"] == "ro" and i["writable"] is False for i in browse_list["items"]), browse_list

        admin_req(site, "explorer-transfer", dict(id=sender_id, enabled=True))
        root_list = send_list(sender_rpc, "", "", 0)
        assert root_list["canTransfer"] is True and root_list["writable"] is False, root_list
        ro_list = send_list(sender_rpc, "ro", "", 0)
        assert ro_list["writable"] is False and ro_list["online"] is True, ro_list

        # Browse permission alone cannot write to a read-only destination either.
        ro_start = {"op": "sendStart", "nonce": nonce(), "to": "ro", "target": "", "files": [{"path": "禁写.txt", "size": 1, "dir": False}]}
        library_denied(sender_denied, ro_start)
        assert not (site.ro / "禁写.txt").exists()

        # Pagination: 65 child directories, pages of 60.
        p0 = until(lambda: try_send_list(sender_rpc, "beta", "分页集", 0),
                   lambda r: r is not None and r.get("total") == 65 and len(r["items"]) == 60,
                   "sendList page 0 (60/65)")
        p1 = send_list(sender_rpc, "beta", "分页集", 60)
        assert len(p1["items"]) == 5 and p1["total"] == 65 and p1["writable"] is True, p1
        page_paths = [i["path"] for i in p0["items"] + p1["items"]]
        assert len(set(page_paths)) == 65 and all(p.startswith("分页集/") for p in page_paths), len(set(page_paths))
        print("PASS browse-only canTransfer=false + send denial, explorer-transfer grant, read-only target denied, 60-item pagination")

        # Revoking and re-granting browse must not restore transfer permission.
        admin_req(site, "explorer-transfer", dict(id=sender_id, enabled=False))
        admin_req(site, "explorer", dict(id=sender_id, enabled=False))
        admin_req(site, "explorer", dict(id=sender_id, enabled=True))
        assert send_list(sender_rpc, "beta", "", 0)["canTransfer"] is False
        library_denied(sender_denied, BAD_REQ, contains="授权")
        admin_req(site, "explorer-transfer", dict(id=sender_id, enabled=True))
        assert send_list(sender_rpc, "beta", "", 0)["canTransfer"] is True

        # --- 3. Chunked upload from never-shared folder: 768 KiB + tail, idempotency, seal rules ---
        files_manifest = [{"path": big_name, "size": len(big_payload), "dir": False}]
        big_nonce = nonce()
        start1 = library(sender_rpc, {"op": "sendStart", "nonce": big_nonce, "to": "beta", "target": "收件箱", "files": files_manifest})
        task_id = start1["id"]
        assert isinstance(task_id, str) and len(task_id) >= 16 and task_id != big_nonce, start1
        assert start1["offset"] == 0 and start1["sealed"] is False, start1

        first = big_payload[:CHUNK]
        c1 = library(sender_rpc, {"op": "sendChunk", "id": task_id, "offset": 0, "body": b64(first)})
        assert c1["offset"] == CHUNK and c1["digest"] == hashlib.sha256(first).hexdigest(), c1

        # Mid-upload seal must fail and must not create a center task.
        library_denied(sender_denied, {"op": "sendSeal", "id": task_id})
        assert task_by_id(sender_rpc, task_id) is None, "unsealed partial upload must not appear in tasks"
        assert not (inbox / big_name).exists()
        proof = dict(op="sendChunk", id=task_id, verify=True, offset=0, length=len(first))
        verified = library(sender_rpc, proof)
        assert verified["digest"] == hashlib.sha256(first).hexdigest() and verified["offset"] == CHUNK
        assert "body" not in verified
        for invalid in (dict(offset=1), dict(length=CHUNK - 1), dict(body=b64(b"x"))):
            library_denied(sender_denied, {**proof, **invalid})

        # Resume with identical nonce+manifest returns same id and current offset.
        start_resume = library(sender_rpc, {"op": "sendStart", "nonce": big_nonce, "to": "beta", "target": "收件箱", "files": files_manifest})
        assert start_resume["id"] == task_id and start_resume["offset"] == CHUNK and start_resume["sealed"] is False, start_resume

        # Exact replay of an old chunk is idempotent and does not advance offset past new data.
        replay = library(sender_rpc, {"op": "sendChunk", "id": task_id, "offset": 0, "body": b64(first)})
        assert replay["offset"] == CHUNK and replay["digest"] == hashlib.sha256(first).hexdigest(), replay

        # Conflicting old chunk, out-of-order offset, and nonce reused with a changed manifest are rejected.
        library_denied(sender_denied, {"op": "sendChunk", "id": task_id, "offset": 0, "body": b64(os.urandom(CHUNK))})
        library_denied(sender_denied, {"op": "sendChunk", "id": task_id, "offset": 4096, "body": b64(b"out-of-order")})
        library_denied(sender_denied, {"op": "sendStart", "nonce": big_nonce, "to": "beta", "target": "收件箱",
                                      "files": [{"path": "换了名字.bin", "size": len(big_payload), "dir": False}]})
        start_after_bad = library(sender_rpc, {"op": "sendStart", "nonce": big_nonce, "to": "beta", "target": "收件箱", "files": files_manifest})
        assert start_after_bad["id"] == task_id and start_after_bad["offset"] == CHUNK, start_after_bad

        # Remaining full chunk + tail, then idempotent seal and post-seal start.
        send_stream(sender_rpc, task_id, big_payload, start=CHUNK)
        # Native recovery verifies the original prefix after the tail is sent.
        # Both digest-only checks and exact replay report the full committed size.
        for request in (proof, dict(op="sendChunk", id=task_id, offset=0, body=b64(first))):
            checked = library(sender_rpc, request)
            assert checked["offset"] == len(big_payload) and checked["digest"] == c1["digest"], checked
        seal1 = library(sender_rpc, {"op": "sendSeal", "id": task_id})
        assert seal1["id"] == task_id and seal1["sealed"] is True, seal1
        seal2 = library(sender_rpc, {"op": "sendSeal", "id": task_id})
        assert seal2["id"] == task_id and seal2["sealed"] is True, seal2
        after_seal = library(sender_rpc, {"op": "sendStart", "nonce": big_nonce, "to": "beta", "target": "收件箱", "files": files_manifest})
        assert after_seal["id"] == task_id and after_seal["sealed"] is True, after_seal

        # sendAbort on sealed task cannot withdraw a handed-off center task.
        assert library(sender_rpc, {"op": "sendAbort", "id": task_id}) == {"ok": True}
        done_big = wait_tasks(sender_rpc, [task_id], "done", "never-shared 768KiB upload")
        assert done_big[0]["bytes"] == len(big_payload) == done_big[0]["total"], done_big
        matches = [t for t in copy_tasks(sender_rpc) if t["id"] == task_id]
        assert len(matches) == 1, "nonce retry must not create duplicate center tasks"
        assert (inbox / big_name).read_bytes() == big_payload
        assert (unshared / big_name).read_bytes() == big_payload, "local source modified"
        assert_no_staging(site.b)
        assert_no_parts(inbox)
        assert library(sender_rpc, {"op": "control", "id": task_id, "action": "dismiss"}) == {"ok": True}
        assert task_by_id(sender_rpc, task_id) is None
        print("PASS never-shared upload: 768 KiB chunks + tail, digest, mid-seal failure, nonce/replay idempotency, repeat seal, abort-after-seal safe")

        # Oversized block, abort idempotency and post-abort seal failure on a separate upload.
        over_id = library(sender_rpc, {"op": "sendStart", "nonce": nonce(), "to": "beta", "target": "收件箱",
                                      "files": [{"path": "超限块.bin", "size": CHUNK + 1, "dir": False}]})["id"]
        library_denied(sender_denied, {"op": "sendChunk", "id": over_id, "offset": 0, "body": b64(b"z" * (CHUNK + 1))})
        assert library(sender_rpc, {"op": "sendAbort", "id": over_id}) == {"ok": True}
        assert library(sender_rpc, {"op": "sendAbort", "id": over_id}) == {"ok": True}
        library_denied(sender_denied, {"op": "sendSeal", "id": over_id})
        library_denied(sender_denied, {"op": "sendChunk", "id": over_id, "offset": 0, "body": b64(b"x")})
        print("PASS oversized 768KiB+1 chunk rejected, sendAbort idempotent and terminal for unsealed staging")

        # --- 4. Directory upload: nested, implicit and empty directories, cross-file stream ---
        dir_root = "项目投递集"
        f1 = os.urandom(CHUNK - 29)   # forces chunk span across into f2
        f2 = os.urandom(5123)
        entries = [
            {"path": dir_root, "size": 0, "dir": True},
            {"path": dir_root + "/文档/a.bin", "size": len(f1), "dir": False},  # implicit parent 文档
            {"path": dir_root + "/空目录", "size": 0, "dir": True},
            {"path": dir_root + "/文档/深层/空叶子", "size": 0, "dir": True},     # implicit parents 深层
            {"path": dir_root + "/文档/b.txt", "size": len(f2), "dir": False},
            {"path": dir_root + "/空文件.txt", "size": 0, "dir": False},
        ]
        dir_stream = f1 + f2
        dstart = library(sender_rpc, {"op": "sendStart", "nonce": nonce(), "to": "beta", "target": "收件箱", "files": entries})
        assert dstart["offset"] == 0 and dstart["sealed"] is False
        assert dstart["id"] != ""
        send_stream(sender_rpc, dstart["id"], dir_stream)
        library(sender_rpc, {"op": "sendSeal", "id": dstart["id"]})
        wait_tasks(sender_rpc, [dstart["id"]], "done", "nested directory upload")
        landed_dir = inbox / dir_root
        assert (landed_dir / "文档/a.bin").read_bytes() == f1
        assert (landed_dir / "文档/b.txt").read_bytes() == f2
        assert (landed_dir / "空文件.txt").is_file() and (landed_dir / "空文件.txt").stat().st_size == 0
        assert (landed_dir / "空目录").is_dir()
        assert (landed_dir / "文档/深层/空叶子").is_dir()

        # Pure empty directory tree (zero stream bytes) needs no sendChunk.
        empty_root = "纯空目录包"
        estart = library(sender_rpc, {"op": "sendStart", "nonce": nonce(), "to": "beta", "target": "收件箱",
                                      "files": [{"path": empty_root, "size": 0, "dir": True},
                                                {"path": empty_root + "/子空", "size": 0, "dir": True}]})
        assert estart["sealed"] is False
        library(sender_rpc, {"op": "sendSeal", "id": estart["id"]})
        wait_tasks(sender_rpc, [estart["id"]], "done", "pure empty directories")
        assert (inbox / empty_root / "子空").is_dir()

        # Unsafe manifests rejected before any bytes are accepted.
        for bad_files in (
            [{"path": "../逃逸.txt", "size": 1, "dir": False}],
            [{"path": dir_root + "/../../逃逸2.txt", "size": 1, "dir": False}],
            [{"path": "/绝对路径.txt", "size": 1, "dir": False}],
            [{"path": "甲/a.txt", "size": 1, "dir": False}, {"path": "乙/b.txt", "size": 1, "dir": False}],
            [{"path": "重复.txt", "size": 1, "dir": False}, {"path": "重复.txt", "size": 1, "dir": False}],
            [{"path": ".隐藏文件", "size": 1, "dir": False}],
        ):
            library_denied(sender_denied, {"op": "sendStart", "nonce": nonce(), "to": "beta", "target": "收件箱", "files": bad_files})
        for bad_nonce in ("short", nonce().upper(), "z" * 32):
            library_denied(sender_denied, {"op": "sendStart", "nonce": bad_nonce, "to": "beta", "target": "收件箱", "files": [{"path": "n.txt", "size": 0, "dir": False}]})
        print("PASS directory upload (nested/implicit/empty dirs, cross-file chunks, 0-byte file) and manifest/nonce validation")

        # --- 5. Receiver Link paused -> offline queue -> back online auto landing ---
        rinvite = admin_req(site, "connect/pair", dict(name="Mac接收-" + secrets.token_hex(3), address=site.link))
        receiver_rpc("pairOnly", Code=rinvite["code"])
        rstate = until(lambda: receiver_rpc("state"), lambda s: s["paired"] or s["status"] == "failed", "receiver pairOnly")
        assert rstate["paired"], rstate
        receiver_id = rinvite["id"]
        admin_req(site, "explorer", dict(id=receiver_id, enabled=True))

        # Ask the worker for the identity of a disposable folder on the
        # actual mounted data volume. Never share a whole system disk.
        share = site.tmp.resolve(strict=True) / "receiver-data"
        share.mkdir(mode=0o700)
        recv_inbox = share / "收件箱"
        recv_inbox.mkdir(mode=0o700)
        offered = receiver_rpc("offer", Path=str(share))
        assert offered["Path"] == str(share) and offered["Identity"] and not offered.get("System")
        recv_shares = [{"Label": "接收盘", "Path": str(share), "Identity": offered["Identity"], "Write": True}]
        recv_target_rel = "接收盘/收件箱"
        receiver_rpc("apply", Shares=recv_shares, Code="")
        until(lambda: receiver_rpc("state"), lambda s: s["status"] == "online" or s["status"] == "failed", "receiver Link online")
        assert receiver_rpc("state")["status"] == "online", receiver_rpc("state")
        device_online(site, receiver_id, True)

        # Index/browse receiver folders so sender's sendList reflects writable=true (online).
        def online_target():
            sl = try_send_list(sender_rpc, receiver_id, recv_target_rel)
            if sl is None:
                # Trigger center index/locate through sendList parent chain.
                parts = recv_target_rel.split("/")
                cur = ""
                for seg in parts:
                    cur = cur + "/" + seg if cur else seg
                    try_send_list(sender_rpc, receiver_id, cur)
                return None
            return sl if sl.get("writable") else None

        until(online_target, lambda sl: sl is not None and sl["online"] is True, "receiver writable target online", timeout=40)
        # A folder visited before an external change must stay cached until
        # this device's explicit scan. Merely searching must not discover it.
        scan_dir = recv_inbox / "手动索引"
        scan_dir.mkdir()
        sample = scan_dir / "manual-refresh-only.txt"
        sample.write_bytes(b"not indexed by a timer")
        query = {"op": "search", "device": receiver_id, "q": sample.name}
        assert admin_req(site, "library", query)["total"] == 0
        admin_req(site, f"devices/{receiver_id}/scan", {})
        found = until(lambda: admin_req(site, "library", query),
                      lambda p: p["total"] == 1 and not p.get("scanning"),
                      "manual remote device refresh", timeout=8)
        assert found["items"][0]["path"] == f"{recv_target_rel}/{scan_dir.name}/{sample.name}"
        print("PASS explicit device scan finds a new nested file, indexed search alone does not")
        # Root-level sendList on the receiver device also shows writable flags on entries.
        r_root_sl = send_list(sender_rpc, receiver_id, "", 0)
        assert any(i["path"] == "接收盘" and i["writable"] for i in r_root_sl["items"]), r_root_sl

        # Pause the receiver's Link (not the sender) until center marks it offline.
        assert receiver_rpc("pause") is True
        assert until(lambda: receiver_rpc("state"), lambda s: s["status"] == "paused", "receiver paused")["status"] == "paused"
        device_online(site, receiver_id, False)
        assert receiver_rpc("state")["status"] == "paused", "receiver Link must stay paused (no auto reconnect)"

        # Offline target remains selectable (last-known writable), flagged online=false.
        off_sl = send_list(sender_rpc, receiver_id, recv_target_rel)
        assert off_sl["writable"] is True and off_sl["online"] is False and off_sl["canTransfer"] is True, off_sl

        off_name = "离线排队文件.bin"
        off_payload = os.urandom(256 * 1024 + 77)
        ostart = library(sender_rpc, {"op": "sendStart", "nonce": nonce(), "to": receiver_id, "target": recv_target_rel,
                                      "files": [{"path": off_name, "size": len(off_payload), "dir": False}]})
        send_stream(sender_rpc, ostart["id"], off_payload)
        library(sender_rpc, {"op": "sendSeal", "id": ostart["id"]})

        # NAS -> offline computer sendRefs folder is also accepted and queued.
        rref_off = library(sender_rpc, {"op": "sendRefs", "nonce": nonce(), "to": receiver_id, "target": recv_target_rel,
                                        "items": [{"device": "beta", "path": "共享资料"}]})
        assert rref_off["sealed"] is True and rref_off["id"], rref_off

        # Both tasks surface in merged center tasks with delivery=true and non-terminal offline states.
        def queued_offline(tasks):
            by_id = {t["id"]: t for t in tasks}
            a, b = by_id.get(ostart["id"]), by_id.get(rref_off["id"])
            return a if (a and b and a["state"] in ("waiting", "queued", "running", "paused") and b["state"] in ("waiting", "queued", "running", "paused")) else None

        until(lambda: copy_tasks(sender_rpc), queued_offline, "offline tasks queued/waiting", timeout=30)
        off_task_a = task_by_id(sender_rpc, ostart["id"])
        off_task_b = task_by_id(sender_rpc, rref_off["id"])
        assert off_task_a and off_task_a.get("delivery") is True, off_task_a
        assert off_task_b and off_task_b.get("delivery") is True, off_task_b

        # Task pause/resume control via standard library control op while offline.
        assert library(sender_rpc, {"op": "control", "id": ostart["id"], "action": "pause"}) == {"ok": True}
        until(lambda: task_by_id(sender_rpc, ostart["id"]), lambda t: t and t["state"] == "paused", "center task paused offline")
        # Restore both the paused blob and waiting NAS reference with the
        # same encrypted hub key and the original desktop grant.
        server.close()
        server.enter_context(site.launch())
        assert task_by_id(sender_rpc, ostart["id"])["state"] == "paused"
        until(lambda: copy_tasks(sender_rpc), queued_offline, "recovered offline queue", timeout=15)
        restored = send_list(sender_rpc, receiver_id, recv_target_rel)
        assert not restored["online"] and restored["writable"], restored
        print("PASS actual center restart keeps offline tasks, pause and destination index")
        assert library(sender_rpc, {"op": "control", "id": ostart["id"], "action": "resume"}) == {"ok": True}

        # Give it a moment: nothing may land while receiver Link is paused/offline.
        deadline = time.monotonic() + 2.5
        while time.monotonic() < deadline:
            assert not (recv_inbox / off_name).exists(), "file landed on offline receiver before reconnect"
            assert not (recv_inbox / "共享资料").exists(), "sendRefs folder landed while receiver offline"
            t_now = task_by_id(sender_rpc, ostart["id"])
            assert t_now is None or t_now["state"] != "done", t_now
            time.sleep(0.1)
        assert_no_staging(recv_inbox)

        # Bring the receiver Link back online -> center auto-delivers without sender retry.
        assert receiver_rpc("apply", Shares=recv_shares, Code="") is True
        until(lambda: receiver_rpc("state"), lambda s: s["status"] == "online" or s["status"] == "failed", "receiver Link back online", timeout=40)
        assert receiver_rpc("state")["status"] == "online", receiver_rpc("state")
        device_online(site, receiver_id, True, timeout=40)
        wait_tasks(sender_rpc, [ostart["id"], rref_off["id"]], "done", "auto delivery after receiver online", timeout=90)
        assert (recv_inbox / off_name).read_bytes() == off_payload
        assert (recv_inbox / "共享资料/内层/内层.bin").read_bytes() == inner_ref_bytes
        assert (recv_inbox / "共享资料/根.txt").read_text(encoding="utf8") == "NAS共享根文件"
        assert (recv_inbox / "共享资料/空子目录").is_dir()
        assert_no_staging(recv_inbox)
        assert_no_parts(recv_inbox)
        print("PASS receiver Link paused: sendList offline last-known writable, sendStart + offline sendRefs queued, task pause/resume, auto landing on reconnect")

        # --- 6. Reverse NAS -> specified computer writable share via sendRefs ---
        # Choose target via sendList verification (canTransfer + writable + dir).
        check_target = send_list(sender_rpc, receiver_id, recv_target_rel)
        assert check_target["canTransfer"] is True and check_target["writable"] is True and check_target["online"] is True

        n_single = nonce()
        sr1 = library(sender_rpc, {"op": "sendRefs", "nonce": n_single, "to": receiver_id, "target": recv_target_rel,
                                   "items": [{"device": "beta", "path": "nas-单发.txt"}]})
        assert sr1["sealed"] is True and isinstance(sr1["id"], str)
        sr1_again = library(sender_rpc, {"op": "sendRefs", "nonce": n_single, "to": receiver_id, "target": recv_target_rel,
                                         "items": [{"device": "beta", "path": "nas-单发.txt"}]})
        assert sr1_again["id"] == sr1["id"] and sr1_again["sealed"] is True, (sr1, sr1_again)
        # Same nonce with different parameters must fail, never silently send elsewhere.
        library_denied(sender_denied, {"op": "sendRefs", "nonce": n_single, "to": receiver_id, "target": "",
                                       "items": [{"device": "beta", "path": "nas-单发.txt"}]})
        library_denied(sender_denied, {"op": "sendRefs", "nonce": n_single, "to": receiver_id, "target": recv_target_rel,
                                       "items": [{"device": "beta", "path": "资料/说明.txt"}]})
        library_denied(sender_denied, {"op": "sendRefs", "nonce": n_single, "to": receiver_id, "target": recv_target_rel,
                                       "items": [{"device": "beta", "path": "nas-单发.txt"}, {"device": "beta", "path": "nas-单发.txt"}]})
        library_denied(sender_denied, {"op": "sendRefs", "nonce": nonce(), "to": receiver_id, "target": recv_target_rel, "items": []})
        library_denied(sender_denied, {"op": "sendRefs", "nonce": nonce(), "to": receiver_id, "target": recv_target_rel,
                                       "items": [{"device": "beta", "path": ""}]})
        library_denied(sender_denied, {"op": "sendRefs", "nonce": nonce(), "to": receiver_id, "target": recv_target_rel,
                                       "items": [{"device": "beta", "path": "../secret"}]})
        # Same source path and destination path / child-of-source rejected.
        library_denied(sender_denied, {"op": "sendRefs", "nonce": nonce(), "to": "beta", "target": "",
                                       "items": [{"device": "beta", "path": "nas-单发.txt"}]})
        library_denied(sender_denied, {"op": "sendRefs", "nonce": nonce(), "to": "beta", "target": "共享资料",
                                       "items": [{"device": "beta", "path": "共享资料"}]})

        wait_tasks(sender_rpc, [sr1["id"]], "done", "NAS single file sendRefs to computer")
        assert (recv_inbox / "nas-单发.txt").read_bytes() == single_ref_bytes
        assert len([t for t in copy_tasks(sender_rpc) if t["id"] == sr1["id"]]) == 1

        # NAS directory sendRefs into a subfolder selected through sendList items.
        sub_inbox = recv_inbox / "NAS收件"
        sub_inbox.mkdir()
        sub_rel = recv_target_rel + "/NAS收件"
        sub_sl = send_list(sender_rpc, receiver_id, sub_rel)
        assert sub_sl["writable"] is True and sub_sl["online"] is True, sub_sl
        sr_dir = library(sender_rpc, {"op": "sendRefs", "nonce": nonce(), "to": receiver_id, "target": sub_rel,
                                      "items": [{"device": "beta", "path": "共享资料"}]})
        assert sr_dir["sealed"] is True
        wait_tasks(sender_rpc, [sr_dir["id"]], "done", "NAS folder sendRefs to computer subdir")
        assert (sub_inbox / "共享资料/内层/内层.bin").read_bytes() == inner_ref_bytes
        assert (sub_inbox / "共享资料/空子目录").is_dir()
        assert (recv_inbox / "nas-单发.txt").read_bytes() == single_ref_bytes
        print("PASS reverse NAS -> specified computer writable share sendRefs (file+subdir, nonce replay, conflicting/invalid refs rejected)")

        # --- 7. Same-name collisions never overwrite (upload file, upload dir, sendRefs) ---
        keep_name = "已有同名.bin"
        keep_bytes = (inbox / keep_name).read_bytes()
        cstart = library(sender_rpc, {"op": "sendStart", "nonce": nonce(), "to": "beta", "target": "收件箱",
                                      "files": [{"path": keep_name, "size": 4096, "dir": False}]})
        library(sender_rpc, {"op": "sendChunk", "id": cstart["id"], "offset": 0, "body": b64(os.urandom(4096))})
        seal_or_err = library(sender_rpc, {"op": "sendSeal", "id": cstart["id"]})
        assert seal_or_err["sealed"] is True
        failed_file = wait_tasks(sender_rpc, [cstart["id"]], "failed", "upload same-name file collision")
        assert ("同名" in failed_file[0]["message"] or "已存在" in failed_file[0]["message"] or "覆盖" in failed_file[0]["message"]), failed_file[0]
        assert (inbox / keep_name).read_bytes() == keep_bytes

        dcol_start = library(sender_rpc, {"op": "sendStart", "nonce": nonce(), "to": "beta", "target": "",
                                          "files": [{"path": "同名目录", "size": 0, "dir": True},
                                                    {"path": "同名目录/新增.txt", "size": 3, "dir": False}]})
        library(sender_rpc, {"op": "sendChunk", "id": dcol_start["id"], "offset": 0, "body": b64(b"NEW")})
        library(sender_rpc, {"op": "sendSeal", "id": dcol_start["id"]})
        failed_dir = wait_tasks(sender_rpc, [dcol_start["id"]], "failed", "upload same-name directory collision")
        assert ("同名" in failed_dir[0]["message"] or "已存在" in failed_dir[0]["message"] or "覆盖" in failed_dir[0]["message"]), failed_dir[0]
        assert (site.b / "同名目录/保留.txt").read_bytes() == b"sentinel-inside-existing-dir"
        assert not (site.b / "同名目录/新增.txt").exists()

        # sendRefs collision on receiver computer (existing file already in recv_inbox).
        ref_coll_name = "共享资料"
        coll_target_dir = recv_inbox / ref_coll_name
        # coll_target_dir already exists from the earlier offline folder delivery.
        before_marker = (coll_target_dir / "内层/内层.bin").read_bytes()
        sr_coll = library(sender_rpc, {"op": "sendRefs", "nonce": nonce(), "to": receiver_id, "target": recv_target_rel,
                                       "items": [{"device": "beta", "path": ref_coll_name}]})
        assert sr_coll["sealed"] is True
        failed_ref = wait_tasks(sender_rpc, [sr_coll["id"]], "failed", "sendRefs same-name collision")
        assert ("同名" in failed_ref[0]["message"] or "已存在" in failed_ref[0]["message"] or "覆盖" in failed_ref[0]["message"]), failed_ref[0]
        assert (coll_target_dir / "内层/内层.bin").read_bytes() == before_marker

        # File-to-file sendRefs collision with exact sentinel bytes preserved.
        collision_file_bytes = (recv_inbox / "nas-单发.txt").read_bytes()
        sr_file_coll = library(sender_rpc, {"op": "sendRefs", "nonce": nonce(), "to": receiver_id, "target": recv_target_rel,
                                            "items": [{"device": "beta", "path": "nas-单发.txt"}]})
        wait_tasks(sender_rpc, [sr_file_coll["id"]], "failed", "sendRefs same-name file collision")
        assert (recv_inbox / "nas-单发.txt").read_bytes() == collision_file_bytes == single_ref_bytes
        assert_no_staging(site.b)
        assert_no_staging(recv_inbox)
        assert_no_parts(inbox)
        print("PASS same-name file/dir collisions fail cleanly without overwriting existing files or partial staging leftovers")

        # --- 8. Revocation immediately blocks new send operations ---
        admin_req(site, "explorer-transfer", dict(id=sender_id, enabled=False))
        assert send_list(sender_rpc, "beta", "", 0)["canTransfer"] is False
        library_denied(sender_denied, {"op": "sendStart", "nonce": nonce(), "to": "beta", "target": "收件箱",
                                       "files": [{"path": "revoked.bin", "size": 1, "dir": False}]}, contains="授权")
        library_denied(sender_denied, {"op": "sendRefs", "nonce": nonce(), "to": receiver_id, "target": recv_target_rel,
                                       "items": [{"device": "beta", "path": "nas-单发.txt"}]}, contains="授权")
        assert not (inbox / "revoked.bin").exists()
        admin_req(site, "explorer", dict(id=sender_id, enabled=False))
        sender_denied("library", Code=json.dumps({"op": "sendList", "device": "", "path": "", "offset": 0}))
        assert_no_staging(site.b)
        print("PASS revoking cross-device transfer then browse blocks sendList/sendStart/sendRefs again")

        # Reauthorize only this temporary peer. Shut it down completely
        # after sealing, then restart the center before the receiver returns.
        admin_req(site, "explorer", dict(id=sender_id, enabled=True))
        admin_req(site, "explorer-transfer", dict(id=sender_id, enabled=True))
        receiver_rpc("pause")
        device_online(site, receiver_id, False)
        payload = os.urandom(CHUNK + 411)
        request = dict(op="sendStart", nonce=nonce(), to=receiver_id, target=recv_target_rel,
                       files=[dict(path="sender-gone.bin", size=len(payload))])
        ident = library(sender_rpc, request)["id"]
        send_stream(sender_rpc, ident, payload)
        assert library(sender_rpc, {"op": "sendSeal", "id": ident})["sealed"]
        shutdown_sender()
        server.close()
        server.enter_context(site.launch())
        receiver_rpc("apply", Shares=recv_shares, Code="")
        final = recv_inbox / "sender-gone.bin"
        until(final.exists, bool, "delivery without sender process", timeout=45)
        assert final.read_bytes() == payload
        until(lambda: (site.data / ".folio-outbox" / (ident + ".bin")).exists(), lambda b: not b,
              "temporary payload cleared after receipt", timeout=10)
        print("PASS sender process exits, center restarts and receiver gets the complete payload")

    print("ALL PASS Folio center file delivery (center_send.py) end-to-end")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Enable Python assertions for this test")
    default_nas = HERE.parents[1] / "center" / "islet"
    default_worker = HERE.parent / "desktop/storage/cloudreve-storage-aarch64-apple-darwin"
    default_smoke = HERE.parents[1] / "center" / "tests"
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--nas", type=Path, default=default_nas, help="islet center binary (default: center/islet)")
    parser.add_argument("--worker", type=Path, default=default_worker, help="macOS desktop pipe worker binary (default: desktop/storage/cloudreve-storage-aarch64-apple-darwin)")
    parser.add_argument("--receiver-worker", type=Path, default=None, help="optional separate worker binary for receiver Link (defaults to --worker)")
    parser.add_argument("--smoke-dir", type=Path, default=default_smoke, help="path to center/tests containing smoke.py")
    args = parser.parse_args()
    if not args.nas.is_file() or not args.worker.is_file():
        parser.error("Build center/islet and the macOS worker first or pass --nas and --worker")
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(args.smoke_dir.resolve(strict=True)))
    from smoke import TestSite

    # Shared test roots must be in a non-hidden directory.
    default_scratch = HERE.parent
    scratch_parent = Path(os.environ.get("ISLET_TEST_SCRATCH", str(default_scratch))).resolve(strict=True)
    parts = scratch_parent.relative_to("/").parts
    if any(p.startswith(".") for p in parts):
        scratch_parent = default_scratch.resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="isletsend-", dir=scratch_parent) as scratch:
        root = Path(scratch).resolve()
        run(
            TestSite(args.nas.resolve(strict=True), root),
            args.worker.resolve(strict=True),
            (args.receiver_worker or args.worker).resolve(strict=True),
        )
