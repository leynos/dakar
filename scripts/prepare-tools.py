"""Prepare one immutable, offline inspection tree per trusted toolchain and Git range."""

import concurrent.futures
import fcntl
import hashlib
import json
import os
from pathlib import Path
import resource
import shutil
import subprocess
import sys
import tempfile
import time

START = time.monotonic()
LIMIT = 120
MANIFESTS = {"Cargo.toml": "rust", "pyproject.toml": "python", "package.json": "node"}
LOCKS = {"rust": "Cargo.lock", "python": "uv.lock", "node": "package-lock.json"}


def elapsed():
    return round(1000 * (time.monotonic() - START))


def remaining():
    if time.monotonic() - START >= LIMIT:
        raise TimeoutError("Preparation deadline exceeded")
    return LIMIT - (time.monotonic() - START)


def command(args, cwd="/", seconds=30, env=None, capture=True):
    """Never forward repository-controlled build logs to the model or the journal."""
    result = subprocess.run(
        args,
        cwd=cwd,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=min(seconds, remaining()),
    )
    if result.returncode:
        raise RuntimeError(f"{Path(args[0]).name} exited {result.returncode}")
    return result.stdout


def git(repo, *args):
    return command(["git", "--no-replace-objects", "-C", str(repo), *args])


def materialise(repo, head, tree):
    """Write blobs verbatim, without filters, hooks, attributes or inherited Git metadata."""
    records = git(repo, "ls-tree", "-rz", head).split(b"\0")[:-1]
    if len(records) > 50000:
        raise ValueError("Checkout exceeds 50000 entries")
    size = 0
    with subprocess.Popen(
        ["git", "--no-replace-objects", "-C", str(repo), "cat-file", "--batch"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    ) as objects:
        try:
            for record in records:
                remaining()
                meta, name = record.split(b"\t", 1)
                mode, kind, oid = meta.split()
                relative = Path(os.fsdecode(name))
                if (
                    kind != b"blob"
                    or relative.is_absolute()
                    or set(relative.parts) & {"..", ".git"}
                ):
                    raise ValueError("Unsupported submodule or unsafe path")
                target = tree / relative
                if target.parent.resolve() != target.parent:
                    raise ValueError("Unsafe parent link")
                target.parent.mkdir(parents=True, exist_ok=True)
                objects.stdin.write(oid + b"\n")
                objects.stdin.flush()
                count = int(objects.stdout.readline().split()[2])
                size += count
                if size > 512 * 1024**2:
                    raise ValueError("Checkout exceeds 512 MiB")
                blob = objects.stdout.read(count)
                if len(blob) != count or objects.stdout.read(1) != b"\n":
                    raise ValueError("Incomplete Git object")
                if mode == b"120000":
                    link = Path(os.fsdecode(blob))
                    if link.is_absolute() or not (
                        target.parent / link
                    ).resolve().is_relative_to(tree):
                        raise ValueError("External checkout link")
                    target.symlink_to(link)
                else:
                    with target.open("xb") as file:
                        file.write(blob)
                    target.chmod(0o700 if mode == b"100755" else 0o600)
        finally:
            objects.kill()


def projects(tree):
    """Group nested workspace members under the nearest locked ancestor."""
    found = set()
    for name, language in MANIFESTS.items():
        for file in tree.rglob(name):
            project = file.parent
            while project != tree and not (project / LOCKS[language]).is_file():
                project = project.parent
            if not (project / LOCKS[language]).is_file():
                project = file.parent
            found.add((language, str(project.relative_to(tree))))
    if len(found) > 32:
        raise ValueError("Too many project roots")
    return sorted(found)


def tool(language):
    """Resolve host tools outside the repository, before entering an empty environment."""
    if language == "rust":
        cargo = Path(command(["rustup", "which", "cargo"]).decode().strip())
        binaries = [cargo, cargo.with_name("rustc")]
        root = cargo.parents[1]
    elif language == "node":
        binaries = [Path(shutil.which(name) or "/missing") for name in ("node", "npm")]
        root = binaries[0].parents[1]
    else:
        binaries = [Path(shutil.which("uv") or "/missing"), Path("/usr/bin/python3")]
        root = binaries[0]
    versions = [command([str(exe), "--version"]).decode().strip() for exe in binaries]
    if (
        root in (Path("/"), Path("/home"), Path.home(), Path.home() / ".local")
        or root.is_symlink()
    ):
        raise ValueError("Toolchain requires a dedicated prefix")
    if language == "rust":
        versions.append(command([str(binaries[1]), "-vV"]).decode().strip())
    return str(root), versions


def sandbox(tree, project, language, prefix, args, readonly=False):
    """Mount only the operating system, one toolchain and one disposable tree."""
    bind = "--ro-bind" if readonly else "--bind"
    paths = [prefix if language == "python" else prefix + "/bin", "/usr/bin"]
    if language == "python":
        paths[0] = str(Path(prefix).parent)
    argv = [
        "prlimit",
        "--nproc=4096",
        "--as=8589934592",
        "--cpu=45",
        "--fsize=268435456",
        "--nofile=512",
        "bwrap",
        "--die-with-parent",
        "--unshare-all",
        "--new-session",
        "--cap-drop",
        "ALL",
        "--ro-bind",
        "/usr",
        "/usr",
        "--symlink",
        "usr/bin",
        "/bin",
        "--symlink",
        "usr/lib",
        "/lib",
        "--symlink",
        "usr/lib64",
        "/lib64",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--tmpfs",
        "/tmp",
        "--ro-bind",
        prefix,
        prefix,
        bind,
        str(tree),
        str(tree),
        "--chdir",
        str(project),
        "--setenv",
        "HOME",
        "/tmp",
        "--setenv",
        "PATH",
        ":".join(paths),
        "--setenv",
        "CARGO_TARGET_DIR",
        str(project / "target"),
        "--setenv",
        "CARGO_BUILD_JOBS",
        "2",
        "--setenv",
        "UV_OFFLINE",
        "1",
        "--setenv",
        "UV_PYTHON_DOWNLOADS",
        "never",
        "--setenv",
        "PYTHONDONTWRITEBYTECODE",
        "1",
        "--setenv",
        "npm_config_offline",
        "true",
        "--",
        *args,
    ]
    return command(argv, seconds=55, env={"PATH": "/usr/bin:/usr/sbin"}, capture=False)


def recipes(language, project):
    if language == "rust":
        return [["cargo", "build", "--locked", "--offline"]], [
            "cargo",
            "metadata",
            "--locked",
            "--offline",
            "--format-version=1",
            "--no-deps",
        ]
    if language == "python":
        return [
            [
                "uv",
                "sync",
                "--locked",
                "--offline",
                "--no-install-project",
                "--python",
                "/usr/bin/python3",
            ]
        ], [
            ".venv/bin/python",
            "-I",
            "-c",
            "import sys, importlib.metadata; assert sys.prefix != sys.base_prefix; list(importlib.metadata.distributions())",
        ]
    if not (project / "package.json").resolve().is_relative_to(project):
        raise ValueError("Unsafe package manifest")
    package = json.loads((project / "package.json").read_text())
    steps = [["npm", "ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"]]
    if "build" in package.get("scripts", {}):
        steps.append(["npm", "run", "--ignore-scripts", "build"])
    return steps, [
        "node",
        "-e",
        "const p=require('./package.json'); for (const k of Object.keys(p.dependencies||{})) require.resolve(k)",
    ]


def prepare_project(tree, name, language, tools, hit):
    start = elapsed()
    project = tree / name
    result = dict(path=name, language=language, cacheHit=hit, ready=False)
    try:
        if project.resolve() != project or not project.is_relative_to(tree):
            raise ValueError("Invalid project directory")
        if not (project / LOCKS[language]).is_file():
            raise ValueError("Missing " + LOCKS[language])
        if not tools:
            raise ValueError("Missing host toolchain for " + language)
        prefix, versions = tools
        result.update(versions=versions, directory=str(project))
        steps, probe = recipes(language, project)
        if not hit:
            for step in steps:
                sandbox(tree, project, language, prefix, step)
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            workers = [
                pool.submit(sandbox, tree, project, language, prefix, probe, True)
                for _ in range(2)
            ]
            for worker in workers:
                worker.result()
        result.update(ready=True, workers=2)
    except (subprocess.TimeoutExpired, TimeoutError):
        result.update(error="Preparation timed out", timeout=True)
    except (OSError, RuntimeError, ValueError, TypeError, AttributeError) as error:
        result.update(
            error=str(error)[:160] + ". Check offline dependencies and toolchain."
        )
    return dict(result, elapsedMs=elapsed() - start)


def fingerprint(tree):
    """Reject incomplete or modified cached build products before reuse."""
    digest = hashlib.sha256()
    for item in sorted(tree.rglob("*")):
        remaining()
        digest.update(os.fsencode(str(item.relative_to(tree))) + b"\0")
        digest.update(str(item.lstat().st_mode).encode() + b"\0")
        if item.is_symlink():
            if not item.resolve().is_relative_to(tree) and not (
                item.parent.name == "bin"
                and item.name.startswith("python")
                and item.resolve().parent == Path("/usr/bin")
            ):
                raise ValueError("External build link")
            digest.update(os.fsencode(item.readlink()))
        elif item.is_file():
            with item.open("rb") as file:
                digest.update(hashlib.file_digest(file, "sha256").digest())
        elif not item.is_dir():
            raise ValueError("Unexpected build output type")
    return digest.hexdigest()


def prepare(repo, base, head, state):
    """Publish a completion marker only after both worker probes pass."""
    tools = {}
    for language in LOCKS:
        try:
            tools[language] = tool(language)
        except (OSError, RuntimeError, ValueError):
            tools[language] = None
    for commit in (base, head):
        if (
            git(repo, "rev-parse", "--verify", commit + "^{commit}").decode().strip()
            != commit
        ):
            raise ValueError("Expected exact Git commit IDs")
    key = hashlib.sha256(
        json.dumps(
            [
                str(repo),
                base,
                head,
                tools,
                os.uname().machine,
                os.getuid(),
                Path(__file__).read_text(),
            ]
        ).encode()
    ).hexdigest()
    directory = state / "dakar" / "worktrees" / "prepared" / key
    if directory.resolve().is_relative_to(repo) or directory.resolve() != directory:
        raise ValueError(
            "Keep preparation state outside the repository and symlink-free"
        )
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (directory / "lock").open("a") as lock:
        wait_start = elapsed()
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                remaining()
                time.sleep(0.05)
        lock_time = elapsed() - wait_start
        marker = directory / "ready.json"
        if marker.exists():
            saved = json.loads(marker.read_text())
            tree = directory / saved["tree"]
            plan = saved["plan"]
            if (
                not isinstance(plan, list)
                or tree.parent != directory
                or tree.is_symlink()
                or not tree.name.startswith("source-")
            ):
                raise ValueError("Invalid cache entry")
            hit = tree.is_dir() and fingerprint(tree) == saved["fingerprint"]
            if not hit:
                marker.unlink()
        else:
            hit = False
        if not hit:
            tree = Path(tempfile.mkdtemp(dir=directory, prefix="source-"))
            materialise(repo, head, tree)
            plan = projects(tree)
            hit = False
        results = [
            prepare_project(tree, name, lang, tools[lang], hit) for lang, name in plan
        ]
        ready = all(item["ready"] for item in results)
        if ready and not hit:
            temporary = directory / "publishing"
            temporary.write_text(
                json.dumps(
                    dict(tree=tree.name, plan=plan, fingerprint=fingerprint(tree))
                )
            )
            temporary.replace(marker)
        if not ready:
            marker.unlink(missing_ok=True)
        disk = int(command(["du", "-sk", str(tree)]).split()[0])
        return dict(
            ready=ready,
            diskKiB=disk,
            root=str(tree) if ready else None,
            projects=results,
            key=key,
            cacheHit=hit,
            lockMs=lock_time,
        )


if __name__ == "__main__":
    os.umask(0o077)
    try:
        result = prepare(
            Path(sys.argv[1]).resolve(),
            sys.argv[2],
            sys.argv[3],
            Path(sys.argv[4]).absolute(),
        )
    except (
        OSError,
        RuntimeError,
        ValueError,
        IndexError,
        KeyError,
        subprocess.SubprocessError,
    ) as error:
        result = dict(ready=False, error=str(error)[:160])
    usage = resource.getrusage(resource.RUSAGE_CHILDREN)
    print(
        json.dumps(
            dict(
                result,
                elapsedMs=elapsed(),
                cpuSeconds=usage.ru_utime + usage.ru_stime,
                peakChildKiB=usage.ru_maxrss,
                lsp="unprobed",
                graph="unprobed",
            )
        )
    )
