#!/usr/bin/env python3
"""Run the allowlisted offline Chromium suite through a local Linux Docker daemon."""

import json
import os
from pathlib import Path
import signal
import stat
import subprocess
import sys
import tempfile
import uuid

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
LOCK = Path(os.environ.get("CPK_BROWSER_LOCK", "/tmp/copilotkit-browser-run.lock"))
DOCKER_SOCKET = Path("/var/run/docker.sock")
DOCKER_CLIENTS = {
    "darwin": Path("/Applications/Docker.app/Contents/Resources/bin/docker"),
    "linux": Path("/usr/bin/docker"),
}
IMAGES = {
    "arm64": "sha256:040190be07ce081a025d95f2aeab57b588bed4f19165c1c93cb765372d368463",
    "amd64": "sha256:eac9b0a5312cdab40ee8c2429df5bf19bffdccf8f3bf3c42268e173f97541645",
}
SOURCES = (
    "test/integration/sse-counter.test.ts",
    "src/browser-policy.ts",
    "src/probes/helpers/sse-interceptor.ts",
)


def prepare_context(context):
    files = [
        (HERE / name, Path(name))
        for name in ("Dockerfile", "package.json", "package-lock.json", "guest.mjs")
    ]
    for name in SOURCES:
        path = Path("showcase/harness") / name
        files.append((ROOT / path, path))
    for source, relative in files:
        if source.resolve() != source or not stat.S_ISREG(source.stat().st_mode):
            raise RuntimeError(f"Expected a regular checkout file: {source}")
        destination = context / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(source.read_bytes())


def docker_environment(private, client):
    bin_dir = private / "bin"
    bin_dir.mkdir()
    (bin_dir / "docker").symlink_to(client)
    home = private / "home"
    home.mkdir()
    config = private / "config"
    config.mkdir()
    # A nonempty anonymous auth map suppresses Docker's default helper discovery.
    (config / "config.json").write_text(
        json.dumps({"auths": {"mcr.microsoft.com": {}}})
    )
    return {
        "PATH": str(bin_dir),
        "HOME": str(home),
        "DOCKER_CONFIG": str(config),
        "DOCKER_HOST": f"unix://{DOCKER_SOCKET}",
        # The legacy builder applies the explicit memory and CPU quota below.
        "DOCKER_BUILDKIT": "0",
    }


def run():
    if sys.argv[1:] != ["showcase-sse"]:
        raise RuntimeError("Usage: python3 scripts/local-browser/run.py showcase-sse")
    client = DOCKER_CLIENTS.get(sys.platform)
    if client is None or not client.is_file() or not DOCKER_SOCKET.is_socket():
        raise RuntimeError("A trusted local Docker CLI and Unix socket are required")

    if not LOCK.is_absolute():
        raise RuntimeError("CPK_BROWSER_LOCK must be an absolute path")
    LOCK.mkdir(mode=0o700)  # Atomic, before pull/build. An occupied slot fails closed.
    owner = f"copilotkit-local-browser-{uuid.uuid4().hex}"
    image = f"{owner}:guest"
    release_lock = True
    try:
        (LOCK / "owner").write_text(owner + "\n")
        with tempfile.TemporaryDirectory(prefix="cpk-local-browser-") as work:
            private = Path(work)
            env = docker_environment(private, client)
            context = private / "context"
            prepare_context(context)

            def docker(*arguments, seconds=30, capture=False, check=True):
                return subprocess.run(
                    [str(private / "bin/docker"), *arguments],
                    env=env,
                    cwd=private,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE if capture else None,
                    text=True,
                    check=check,
                    timeout=seconds,
                ).stdout

            platform = docker(
                "info", "--format", "{{.OSType}}/{{.Architecture}}", capture=True
            ).strip()
            architecture = {
                "linux/aarch64": "arm64",
                "linux/arm64": "arm64",
                "linux/x86_64": "amd64",
                "linux/amd64": "amd64",
            }.get(platform)
            if architecture is None:
                raise RuntimeError(f"Unsupported Docker daemon platform: {platform}")
            browser = (
                f"mcr.microsoft.com/playwright:v1.59.1-noble@{IMAGES[architecture]}"
            )
            docker("pull", browser, seconds=480)
            build_interrupted = False
            create_interrupted = False
            try:
                try:
                    docker(
                        "build",
                        "--pull=false",
                        "--force-rm",
                        "--memory=4g",
                        "--memory-swap=4g",
                        "--cpu-period=100000",
                        "--cpu-quota=200000",
                        "--build-arg",
                        f"BROWSER_IMAGE={browser}",
                        "--tag",
                        image,
                        str(context),
                        seconds=300,
                    )
                except (subprocess.TimeoutExpired, KeyboardInterrupt, SystemExit):
                    build_interrupted = True
                    release_lock = False
                    raise
                release_lock = False
                try:
                    container = docker(
                        "create",
                        "--pull=never",
                        "--label",
                        f"copilotkit.browser.owner={owner}",
                        "--cidfile",
                        str(private / "guest.cid"),
                        "--init",
                        "--network=none",
                        "--user=1000:1000",
                        "--cpus=2",
                        "--memory=4g",
                        "--memory-swap=4g",
                        "--pids-limit=512",
                        "--shm-size=256m",
                        "--read-only",
                        "--tmpfs=/tmp:rw,nosuid,nodev,size=512m,mode=1777",
                        "--cap-drop=ALL",
                        "--security-opt=no-new-privileges",
                        image,
                        "showcase-sse",
                        capture=True,
                    ).strip()
                except (subprocess.TimeoutExpired, KeyboardInterrupt, SystemExit):
                    create_interrupted = True
                    raise
                docker("start", "--attach", container, seconds=175)
                status = docker(
                    "inspect",
                    "--format",
                    "{{.State.ExitCode}}",
                    container,
                    capture=True,
                ).strip()
                if status != "0":
                    raise RuntimeError(f"Browser guest exited with status {status}")
            finally:
                if not release_lock and not build_interrupted:
                    # Also handles interruption after create reached the daemon
                    # but before the client wrote its cidfile or stdout.
                    containers = docker(
                        "ps",
                        "-aq",
                        "--no-trunc",
                        "--filter",
                        f"label=copilotkit.browser.owner={owner}",
                        capture=True,
                    ).split()
                    if containers:
                        docker("rm", "--force", *containers)
                    release_lock = bool(containers) or not create_interrupted
                docker("image", "rm", image, check=False)
    finally:
        marker = LOCK / "owner"
        if release_lock and marker.is_file() and marker.read_text() == owner + "\n":
            marker.unlink()
            LOCK.rmdir()
        elif not release_lock:
            print(
                f"Docker cleanup unverified. Retained slot {LOCK} owned by {owner}.",
                file=sys.stderr,
            )


def interrupted(signum, _frame):
    raise SystemExit(128 + signum)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, interrupted)
    try:
        run()
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
