"""Hermetic CLI and HTTP compatibility tests using a disposable account."""
import sqlite3
import pathlib
import subprocess
import tempfile
import hashlib
import secrets
import json
import sys
import os

sys.dont_write_bytecode = True
from smoke import TestSite


def check(server, importer):
    with tempfile.TemporaryDirectory(dir=pathlib.Path.cwd(), prefix="import-fresh-") as tmp:
        tmp = pathlib.Path(tmp)
        site = TestSite(server, tmp)
        site.data.mkdir(mode=0o700)
        legacy = tmp / "old #1 & 测试.db"
        username = "owner@example.invalid"
        password = "旧站-"+secrets.token_hex(18)
        salt = secrets.token_hex(16)
        old_record = salt + ":" + hashlib.sha256((password+salt).encode()).hexdigest()

        def create(items):
            con = sqlite3.connect(legacy)
            with con:
                con.execute("create table if not exists users(email text, group_users integer,status text,password text,two_factor_secret text)")
                con.execute("delete from users")
                con.executemany("insert into users values(?,?,?,?,?)", items)
            con.close()

        row = [username, 1, "active", old_record, None]
        def import_user():
            old = hashlib.sha256(legacy.read_bytes()).digest()
            p = subprocess.run([importer, "-legacy", str(legacy), "-data", str(site.data)],
                               cwd=tmp, capture_output=True, env=site.env, timeout=25)
            assert old == hashlib.sha256(legacy.read_bytes()).digest()
            assert username.encode() not in p.stdout+p.stderr and old_record.encode() not in p.stdout+p.stderr
            return p.returncode == 0
        for rows in ([], [row,row], [[username,2,*row[2:]]], [[username,1,"disabled",*row[3:]]],
                     [[*row[:-1],"mfa-enabled"]]):
            create(rows)
            assert not import_user() and not list(site.data.iterdir())
        create([row])
        assert import_user()
        assert not import_user()
        print("PASS signed-out migration, one eligible admin only, sources immutable, MFA protected")
        db = site.data/"accounts.db"

        def was_promoted():
            con = sqlite3.connect(db)
            stored = con.execute("select password_hash from users").fetchone()[0]
            con.close()
            assert old_record not in stored and password not in stored
            return not stored.startswith('v4b:')
        assert not was_promoted()
        with site.launch():
            assert site.req("login", {"name": username, "password":"incorrect-test-only"}, deny=True) == 401
            assert not was_promoted()
            result = site.req("login", {"name": username, "password":password})
            assert result["admin"] and result["name"] == username and was_promoted()
            assert site.req("devices")==[]
            site.req("logout",{})
        with site.launch():
            assert site.req("login", {"name": username, "password":password})["admin"]
            site.req("logout",{})
        print("PASS original login, automatic upgrade on authenticated request, logout and restart")
        assert password.encode() not in db.read_bytes() and old_record.encode() not in db.read_bytes()


if __name__ == "__main__":
    check(*(str(pathlib.Path(p).resolve(strict=True)) for p in sys.argv[1:3]))
