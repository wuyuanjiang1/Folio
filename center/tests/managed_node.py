"""Run the node, real paired hub and local volume adapter with a private fixture.

Use a Go overlay so the test-only catalog factory stays out of release builds.
All device roots, identity and authorization data are created for this run.
"""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

center = Path(__file__).resolve().parents[1]
fixture = center / 'tests' / 'testdata' / 'node'
targets = (
    'pkg/deviceindex/managed_hub_fixture.go',
    'cmd/link-node/managed_joint_test.go',
)
if os.name != 'posix':
    raise SystemExit('Requires a Unix socket on macOS or Linux')
with tempfile.TemporaryDirectory(dir=center, prefix='node-test-') as tmp:
    overlay = Path(tmp) / 'test.json'
    replace = {str(center / f): str(fixture / Path(f).name) for f in targets}
    overlay.write_text(json.dumps({'Replace': replace}), encoding='utf-8')
    result = subprocess.run(
        ['go', 'test', '-mod=readonly', '-overlay', str(overlay), '-run', '^TestJointNodeLifecycle$',
         '-count=1', '-v', *sys.argv[1:], './cmd/link-node'],
        cwd=center, env={**os.environ, 'TMPDIR': tmp}, check=False)
    raise SystemExit(result.returncode)
