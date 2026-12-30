"""Stage a locked Dakar release and switch the per-user installation atomically."""

import argparse
import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import uuid

SOURCE = Path(__file__).resolve().parents[1]
HOME = Path.home()


def root(name, fallback):
    """Ignore relative XDG overrides."""
    value = Path(os.getenv(name, ""))
    return value if value.is_absolute() else HOME / fallback


DATA = root("XDG_DATA_HOME", ".local/share") / "dakar"
CONFIG = root("XDG_CONFIG_HOME", ".config") / "dakar"
CACHE = root("XDG_CACHE_HOME", ".cache") / "dakar"
ACTIVE = DATA / "current"
PREVIOUS = DATA / "previous"
BIN = root("DAKAR_BIN_HOME", ".local/bin") / "dakar-review"
HOST = ("node", "odw", "git", "pi", "realpath", "mktemp", "cp", "dirname", "mkdir")


def metadata(directory):
    """Read only Dakar's installation manifest."""
    file = directory / "release.json"
    return json.loads(file.read_text()) if file.is_file() else {}


def switch(link, target):
    """Replace one link on the same filesystem."""
    link.parent.mkdir(parents=True, exist_ok=True)
    temporary = link.with_name(".dakar-" + uuid.uuid4().hex)
    temporary.symlink_to(target)
    os.replace(temporary, link)


def run(directory, *command):
    """Fail before activation if any preparation step fails."""
    subprocess.run(command, cwd=directory, check=True, stdout=subprocess.DEVNULL)


def stage(profile):
    """Export tracked inputs only, build and smoke-test without developer modules."""
    revision = subprocess.check_output(["git", "rev-parse", "--verify", "HEAD"], cwd=SOURCE, text=True).strip()
    releases = DATA / "releases"
    releases.mkdir(exist_ok=True)
    dest = releases / (revision + "-" + profile)
    if dest.exists():
        if metadata(dest).get("revision") != revision:
            raise SystemExit("Unexpected release directory")
        run(dest, "bin/launch", "--help")
        return dest
    with tempfile.TemporaryDirectory(dir=releases) as temp:
        tree = Path(temp) / "release"
        tree.mkdir()
        archive = Path(temp) / "source.tar"
        run(SOURCE, "git", "archive", "-o", str(archive), revision, "bin", "scripts", "src",
            "workflows", "examples", "schemas", "skills", "adapters", "odw.config.json",
            "package.json", "package-lock.json")
        run(tree, "tar", "-xf", str(archive))
        if profile == "luna6":
            for name in ("odw.config.json", "adapters/pi/models.json",
                         "src/workflows/dakar-review/model-routing.ts", "src/workflows/dakar-review/pricing.ts"):
                file = tree / name
                text = file.read_text()
                if not all(model in text for model in ("gpt-5.6-luna", "gpt-5.6-terra")):
                    raise SystemExit("Unsupported model catalogue")
                file.write_text(text.replace("gpt-5.6-luna", "gpt-6-luna").replace("gpt-5.6-terra", "gpt-6.1-terra"))
        install = ("npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund", "--cache", os.getenv("npm_config_cache", str(CACHE / "npm")))
        run(tree, *install, "--include=dev")
        run(tree, "node", "scripts/build-workflow.mjs")
        run(tree, "node", "scripts/build-cli.mjs")
        run(tree, *install, "--omit=dev")
        (tree / "scripts/launch-release.sh").rename(tree / "bin/launch")
        version = json.loads((tree / "package.json").read_text())["version"]
        (tree / "release.json").write_text(json.dumps(dict(version=version, revision=revision, profile=profile)))
        run(tree, "bin/launch", "--help")
        run(tree, "node", "--input-type=module", "-e", "import './scripts/review-config.mjs'; import './scripts/checkpoint-store.mjs'")
        tree.rename(dest)
    return dest


def links():
    """Use stable discovery entries for both supported clients."""
    return {BIN: ACTIVE / "bin/launch",
            root("CODEX_HOME", ".codex") / "skills/dakar-review": ACTIVE / "skills/dakar-review",
            root("CLAUDE_CONFIG_DIR", ".claude") / "skills/dakar-review": ACTIVE / "skills/dakar-review"}


def owned(link, target):
    return link.is_symlink() and link.readlink() == target


def main():
    """Serialise publication and leave running releases available after removal."""
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    for name in ("standalone", "rollback", "inspect", "uninstall"):
        mode.add_argument("--" + name, action="store_true")
    parser.add_argument("--profile", choices=("default", "luna6"))
    parser.add_argument("--codex", action="store_true")
    parser.add_argument("--claude", action="store_true")
    args = parser.parse_args()
    os.umask(0o077)
    missing = [exe for exe in HOST if not shutil.which(exe)]
    if args.inspect:
        first = shutil.which("dakar-review")
        print(json.dumps(dict(metadata(ACTIVE), root=str(ACTIVE.resolve()), missing=missing,
                              command=first, shadowed=bool(first and Path(first).resolve() != BIN.resolve()))))
        return
    DATA.mkdir(parents=True, exist_ok=True)
    with (DATA / ".install.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        entries = links()
        if args.uninstall:
            for link, target in entries.items():
                if owned(link, target):
                    link.unlink()
            for link in (ACTIVE, PREVIOUS):
                if link.is_symlink() and metadata(link):
                    link.unlink()
            return
        if missing:
            raise SystemExit("Missing prerequisites " + ", ".join(missing))
        CONFIG.mkdir(parents=True, exist_ok=True)
        if args.rollback:
            if not metadata(PREVIOUS):
                raise SystemExit("No previous release")
            dest = PREVIOUS.resolve()
            run(dest, "bin/launch", "--help")
        else:
            dest = stage(args.profile or metadata(ACTIVE).get("profile", "default"))
        selected = [pair for pair, enabled in zip(entries.items(), (True, args.codex, args.claude)) if enabled]
        for link, target in selected:
            if owned(link, target):
                continue
            if link.exists() or link.is_symlink():
                raise SystemExit(f"Move the existing entry aside first: {link}")
        if ACTIVE.is_symlink() and ACTIVE.resolve() != dest and metadata(ACTIVE):
            switch(PREVIOUS, ACTIVE.resolve())
        for link, target in selected:
            if not owned(link, target):
                switch(link, target)
        switch(ACTIVE, dest)
        print(dest)


if __name__ == "__main__":
    main()
