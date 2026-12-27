"""Two concurrent initializers must never replace or discard another administrator."""
from pathlib import Path
import contextlib
import hashlib
import os
import secrets
import subprocess
import sys
import tempfile
import time


def test(exe, parent, precreate):
    dst = parent / "private"
    if precreate:
        dst.mkdir(mode=0o700)

    def command(i):
        return [exe, "init", "-data", str(dst), "-admin", "admin" + str(i)]

    with contextlib.ExitStack() as resources:
        group = [resources.enter_context(subprocess.Popen(
            command(n), cwd=parent, stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )) for n in range(6)]
        time.sleep(0.15)
        for item in group:
            try:
                item.stdin.write((secrets.token_hex(18) + "\n").encode())
                item.stdin.close()
            except BrokenPipeError:
                pass
        winners = [n for n, item in enumerate(group) if item.wait(timeout=20) == 0]
        assert len(winners) == 1, winners
    assert not (dst / ".init.lock").exists()
    expected = "admin" + str(winners[0])
    listing = subprocess.run([exe, "users", "-data", str(dst)], cwd=parent,
                             capture_output=True, check=True, timeout=10)
    assert expected.encode() in listing.stdout
    assert len([x for x in listing.stdout.splitlines() if b"admin" in x]) == 1

    def snapshot():
        return {p.name: hashlib.sha256(p.read_bytes()).digest() for p in dst.iterdir() if p.is_file()}

    before = snapshot()
    assert "devices.json" in before and "accounts.db" in before
    assert subprocess.run(command(7), input=b"not-a-real-password\n", cwd=parent,
                          capture_output=True, timeout=10).returncode != 0
    assert snapshot() == before


if __name__ == "__main__":
    binary = str(Path(sys.argv[1]).resolve(strict=True))
    for existing in (False, True):
        with tempfile.TemporaryDirectory(dir=Path.cwd(), prefix="islet-init-") as tmp:
            test(binary, Path(tmp), existing)
    print("PASS simultaneous init in new and existing empty dirs, single account, no overwrites")
