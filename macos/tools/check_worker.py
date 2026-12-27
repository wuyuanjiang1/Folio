#!/usr/bin/env python3
"""Read-only smoke test. The test worker gets an empty, temporary HOME and no pair code."""
from pathlib import Path
import json, os, platform, shutil, subprocess, sys, tempfile
root = Path(__file__).resolve().parents[1]
worker = Path(sys.argv[1]).expanduser().resolve() if len(sys.argv) == 2 else root / "desktop/storage/cloudreve-storage-aarch64-apple-darwin"
if platform.system() != "Darwin" or platform.machine() != "arm64":
    raise SystemExit("请在 Apple Silicon 原生终端运行此检查。")
if not worker.is_file() or not os.access(worker,os.X_OK):
    raise SystemExit("找不到可运行的 ARM64 存储服务。请检查解压权限。")
with tempfile.TemporaryDirectory(prefix="cloudreve-smoke-") as tmp:
    home = Path(tmp)
    # Use a copy to exclude any old migration file adjacent to the installed binary.
    exe = home / "cloudreve-storage"
    shutil.copy2(worker,exe)
    env = {"HOME":tmp, "TMPDIR":tmp, "PATH":"/usr/bin:/bin:/usr/sbin:/sbin", "LANG":"en_US.UTF-8"}
    ops=[{"Op":"state"},{"Op":"state","Code":"refresh"},{"Op":"fileList","Path":""},{"Op":"state"}]
    data="".join(json.dumps(x)+"\n" for x in ops)
    run=subprocess.run([str(exe),"--desktop-pipe"],cwd=home,env=env,input=data,text=True,
                       stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=60,check=False)
    if run.returncode != 0:
        raise SystemExit("隔离服务退出异常。请检查应用签名和进程日志。")
    lines=run.stdout.splitlines()
    if len(lines)!=len(ops):raise SystemExit("状态管道应有四条回复。")
    frames=[json.loads(x) for x in lines]
    if not frames[2].get('error'):raise SystemExit("未配对时仍能浏览，请先检查授权逻辑。")
    for frame in (frames[0],frames[1],frames[3]):
        s=frame["data"]
        if s['platform']!='darwin' or s['paired'] or s['shares'] or s.get('address') or s['status']!='paused':
            raise SystemExit("空白配置下发现非预期状态。停止测试。")
    disks=frames[1]["data"].get("disks") or []
    if not any(x.get('System') and x.get("Path")=="/" and x.get("Total",0)>0 for x in disks):
        raise SystemExit("未识别 Mac 系统盘。请检查 diskutil、卷标识和可用空间。")
    if any(p.name in (".cloudreve-disks.json",".cloudreve-link.json") for p in home.rglob("*.json")):
        raise SystemExit("状态检查不应产生配对记录。")
    print("PASS 空白配置、系统盘识别、未配对拒绝浏览、管道关闭。无共享变更。")
