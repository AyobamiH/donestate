"""Build and read back the seven-file source plugin. Never upload or publish."""
import argparse
import hashlib
import io
import json
from pathlib import Path
import re
from zipfile import ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1] / "plugins" / "donestate"
FILES = {".app.json", ".mcp.json", ".codex-plugin/plugin.json"} | {
    f"skills/{skill}/SKILL.md" for skill in
    ("maintain-repository", "monitor-objective", "run-objective", "verify-objective")
}
SECRET = re.compile(rb"-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|github_pat_|gh[pousr]_[A-Za-z0-9]{30,}|sk-[A-Za-z0-9_-]{32,}|AKIA[A-Z0-9]{16}|Bearer [A-Za-z0-9._-]{24,}")


def build():
    files = {}
    for path in ROOT.rglob("*"):
        if path.is_symlink():
            raise ValueError("Plugin links are not permitted")
        if path.is_dir():
            continue
        name = path.relative_to(ROOT).as_posix()
        if name not in FILES or not path.is_file():
            raise ValueError("Unexpected plugin entry")
        data = path.read_bytes()
        if not data.strip() or SECRET.search(data):
            raise ValueError(f"Empty or credential-like content in {name}")
        if name.endswith(".json"):
            json.loads(data)
        files[name] = data
    if files.keys() != FILES:
        raise ValueError("Incomplete plugin")
    buffer = io.BytesIO()
    with ZipFile(buffer, "w") as archive:
        for name, data in sorted(files.items()):
            info = ZipInfo(name, (1980, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, data)
    with ZipFile(buffer) as archive:
        if archive.testzip() or archive.namelist() != sorted(files):
            raise ValueError("Invalid plugin archive")
        for name, data in files.items():
            if archive.read(name) != data:
                raise ValueError("Plugin readback differs")
    return buffer.getvalue()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    blob = build()
    if args.out:
        with args.out.open("xb") as output:
            output.write(blob)
        if args.out.read_bytes() != blob:
            raise ValueError("Written archive differs")
    print(json.dumps({"files": len(FILES), "sha256": hashlib.sha256(blob).hexdigest()}))
