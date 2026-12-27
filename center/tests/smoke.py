"""Offline end-to-end test. Run in a writable, non-hidden development directory.

Usage: python tests/smoke.py path/to/islet
No external packages, active services, production credentials or real shares required.
"""
import contextlib
import hashlib
import http.client
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlencode


def address():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return "127.0.0.1:" + str(sock.getsockname()[1])


class TestSite:
    __test__ = False

    def __init__(self, exe, root):
        self.exe = str(Path(exe).resolve(strict=True))
        self.tmp = root
        self.data = root / "state"
        self.login = {"name": "tester", "password": secrets.token_hex(24)}
        self.url = address()
        self.link = address()
        while self.link == self.url:
            self.link = address()
        self.api = http.client.HTTPConnection(self.url, timeout=18)
        self.env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT", "WINDIR", "LANG") if k in os.environ}
        self.env.update(TEMP=str(root), TMP=str(root), HOME=str(root), USERPROFILE=str(root))
        self.cookie = ""

    def init(self):
        init = [self.exe, "init", "-data", str(self.data), "-admin", self.login["name"]]

        def create(pw):
            return subprocess.run(init, input=(pw + "\n").encode(), cwd=self.tmp, env=self.env,
                                  stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=10)
        assert create("bad").returncode != 0
        result = create(self.login["password"])
        assert result.returncode == 0, result.stdout.decode(errors="replace")
        assert self.login["password"].encode() not in result.stdout
        self.manifest = self.data / "devices.json"
        self.identity = self.data / "accounts.db"
        old = hashlib.sha256(self.identity.read_bytes()).digest()
        assert create(secrets.token_hex(20)).returncode != 0
        assert hashlib.sha256(self.identity.read_bytes()).digest() == old
        cfg = json.loads(self.manifest.read_text(encoding="utf8"))
        assert cfg["Devices"] == []
        self.a = self.tmp / "alpha"
        self.b = self.tmp / "beta"
        self.ro = self.tmp / "locked"
        for key, name, folder in (("alpha", "工作电脑", self.a), ("beta", "家庭 NAS", self.b), ("ro", "只读归档", self.ro)):
            folder.mkdir()
            (folder / ".cloudreve-device-id").write_text(key, encoding="utf8")
            cfg["Devices"].append(dict(ID=key, Name=name, Root=str(folder), Writable=key != "ro"))
        (self.a / "资料").mkdir()
        (self.a / "资料" / "说明.txt").write_text("Hello, 书匣", encoding="utf8")
        (self.a / ".private").write_text("keep", encoding="utf8")
        (self.a / "Windows").mkdir()
        (self.a / "Windows" / "secret.txt").write_text("keep", encoding="utf8")
        (self.ro / "样本.txt").write_text("readonly", encoding="utf8")
        self.manifest.write_text(json.dumps(cfg), encoding="utf8")

    def req(self, path, payload=None, *, params=None, binary=None, headers=None, deny=False, raw=False):
        hdr = {"X-Islet": "1", "Cookie": self.cookie, **(headers or {})}
        body = None
        if payload is not None:
            hdr["Content-Type"] = "application/json"
            body = json.dumps(payload).encode()
        if binary is not None:
            hdr["Content-Type"] = "application/octet-stream"
            body = binary
        self.api.request("GET" if body is None else "POST", "/api/" + path + ("?" + urlencode(params) if params else ""), body, hdr)
        with self.api.getresponse() as resp:
            result = resp.read()
            if deny:
                assert 400 <= resp.status < 500, (path, resp.status)
                return resp.status
            assert 200 <= resp.status < 300, (path, resp.status, result[:120])
            if path == "login":
                self.cookie = resp.getheader("Set-Cookie").split(";")[0]
            if raw:
                return resp.status, resp.headers, result
            return json.loads(result)["data"]

    @contextlib.contextmanager
    def launch(self, *extra):
        args = [self.exe, "serve", "-data", str(self.data), "-listen", self.url, "-link", self.link, *extra]
        with (self.tmp / "output.log").open("ab") as log:
            p = subprocess.Popen(args, cwd=self.tmp, env=self.env, stdout=log, stderr=log)
            try:
                for _ in range(100):
                    if p.poll() is not None:
                        raise AssertionError((self.tmp / "output.log").read_text(encoding="utf8", errors="replace")[-480:])
                    try:
                        if self.req("health")["ready"]:
                            break
                    except ConnectionRefusedError:
                        self.api.close()
                        time.sleep(.12)
                else:
                    raise AssertionError("No health response")
                yield
            finally:
                self.api.close()
                if p.poll() is None:
                    p.terminate()
                try:
                    p.wait(timeout=12)
                except subprocess.TimeoutExpired:
                    p.kill()
                    p.wait()

    def check(self):
        r = self.req
        base = "devices/alpha/"

        def listing(parent=""):
            return r(base + "list", params={"path": parent})["entries"]

        def entry(path):
            parent = path.rpartition("/")[0]
            return next(e for e in listing(parent) if e["path"] == path)

        def action(op, current=None, **attrs):
            return r(base + "action", {"op": op, **(current or {}), **attrs})

        self.init()
        with self.launch():
            assert r("devices", deny=True) == 401
            assert r("login", self.login)["admin"]
            for key in ("alpha", "beta", "ro"):
                r("devices/" + key + "/scan", {})
            assert len(r("devices")) == 3
            assert [k["path"] for k in listing()] == ["资料"]
            for blocked in (".private", "Windows/secret.txt", "../state/accounts.db"):
                r(base + "content", params={"path": blocked}, deny=True)
            print("PASS fresh initialization, login, three local roots and protected paths")
            test = "测试 + #1.txt"
            path = "资料/" + test
            content = "示例".encode() * 9000
            query = {"path": "资料", "name": test, "bytes": len(content)}
            r(base + "upload", binary=content, params=query)
            r(base + "upload", binary=content, params=query, deny=True)
            r("devices/ro/upload", binary=content, params={**query, "path": ""}, deny=True)
            r("devices/ro/action", {"op": "mkdir", "path": "", "name": "新增"}, deny=True)
            assert not (self.ro / "新增").exists()
            assert (self.a / path).read_bytes() == content
            status, headers, body = r(base + "content", params={"path": path}, raw=True)
            assert status == 200 and body == content and headers["Content-Disposition"].startswith("attachment")
            status, _, part = r(base + "content", params={"path": path}, headers={"Range": "bytes=8-34"}, raw=True)
            assert status == 206 and part == content[8:35]
            old = entry(path)
            ver = r(base + "text", params={"path": path})
            assert ver["text"].encode() == content
            action("edit", old, version=ver["version"], text="新的内容")
            assert (self.a / path).read_text(encoding="utf8") == "新的内容"
            r(base + "content", params={k: old[k] for k in ("path", "size", "modified")}, deny=True)
            r(base + "action", {"op": "trash", **old}, deny=True)
            assert r(base + "list", params={"q": "测试", "path": ""})["total"] == 1
            print("PASS Unicode upload, read-only, range, search, optimistic file editing and stale rejection")
            action("mkdir", path="", name="临时")
            action("rename", entry("临时"), name="已重命名")
            action("rename", entry(path), name="报告.txt")
            current = entry("资料/报告.txt")
            action("copy", current, to="beta", target="", name="副本.txt")
            assert (self.b / "副本.txt").read_bytes() == (self.a / "资料/报告.txt").read_bytes()
            action("move", current, to="alpha", target="已重命名", name="原件.txt")
            action("trash", entry("已重命名"))
            records = r(base + "trash")
            rec = next(row for row in records if row["path"] == "已重命名")
            action("restore", record=rec["id"])
            assert (self.a / "已重命名/原件.txt").read_text(encoding="utf8") == "新的内容"
            assert (self.a / ".private").read_bytes() == b"keep"
            print("PASS folder and file rename, copy, move, trash and restore of nested data")
        with self.launch():
            assert r("session")["name"] == self.login["name"]
            r("logout", {})
            assert r("session", deny=True) == 401
            print("PASS restart and logout")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Enable assertions for the test")
    with tempfile.TemporaryDirectory(prefix="islet-test-", dir=Path.cwd()) as scratch:
        TestSite(sys.argv[1], Path(scratch).resolve()).check()
