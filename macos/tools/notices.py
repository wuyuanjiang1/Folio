"""Include the license files of the production packages in the local build."""
from pathlib import Path
import json

root = Path(__file__).resolve().parents[1]
modules = root / "desktop/ui/node_modules"
items = []
for name in ("react", "react-dom", "scheduler", "@tauri-apps/api", "lucide-react"):
    package = modules / name
    version = json.loads((package / "package.json").read_text())["version"]
    license_file = "LICENSE_MIT" if name == "@tauri-apps/api" else "LICENSE"
    items.extend([name + " " + version, (package / license_file).read_text(), ""])
(root / "许可/前端依赖.txt").write_text("\n".join(items), encoding="utf-8")
