"""Inert Docker-client tests. No daemon or browser is contacted."""

import importlib.util
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location(
    "browser_runner", Path(__file__).with_name("run.py")
)
runner = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(runner)


class RunnerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.directory = Path(self.tmp.name).resolve()
        self.client = self.directory / "docker"
        self.client.touch()
        self.lock = self.directory / "lock"
        self.calls = []

    def invoke(self, reply):
        with (
            patch.object(runner, "LOCK", self.lock),
            patch.object(runner, "DOCKER_CLIENTS", {sys.platform: self.client}),
            patch.object(Path, "is_socket", return_value=True),
            patch.object(sys, "argv", ["run.py", "showcase-sse"]),
            patch.object(runner.subprocess, "run", side_effect=reply),
        ):
            runner.run()

    def reply(self, argv, **kwargs):
        executable, command, *args = argv
        self.assertTrue(self.lock.is_dir())
        self.assertTrue((self.lock / "owner").is_file())
        private = Path(kwargs["cwd"])
        env = kwargs["env"]
        self.assertEqual(env["PATH"], str(private / "bin"))
        self.assertEqual(env["HOME"], str(private / "home"))
        self.assertEqual(env["DOCKER_CONFIG"], str(private / "config"))
        self.assertEqual(
            set(env),
            {"PATH", "HOME", "DOCKER_CONFIG", "DOCKER_HOST", "DOCKER_BUILDKIT"},
        )
        self.assertEqual(Path(executable).resolve(), self.client)
        self.assertNotIn("credsStore", (private / "config/config.json").read_text())
        self.calls.append((command, args))
        output = {
            "info": "linux/aarch64",
            "create": "guest-id",
            "ps": "guest-id",
            "inspect": "0",
        }.get(command)
        return subprocess.CompletedProcess(argv, 0, output)

    def test_occupied_slot_blocks_all_docker_calls(self):
        self.lock.mkdir()
        (self.lock / "owner").write_text("another worker")
        with self.assertRaises(FileExistsError):
            self.invoke(self.reply)
        self.assertEqual(self.calls, [])
        self.assertEqual((self.lock / "owner").read_text(), "another worker")

    def test_runtime_and_cleanup_use_owned_guest_and_private_client(self):
        self.invoke(self.reply)
        self.assertFalse(self.lock.exists())
        commands = dict(self.calls)
        for option in (
            "--network=none",
            "--user=1000:1000",
            "--cpus=2",
            "--memory=4g",
            "--read-only",
        ):
            self.assertIn(option, commands["create"])
        self.assertFalse(
            any(
                arg.startswith(("--volume", "--mount", "--env"))
                for arg in commands["create"]
            )
        )
        self.assertEqual(commands["rm"], ["--force", "guest-id"])

    def test_guest_failure_still_cleans_its_container(self):
        def failed_guest(argv, **kwargs):
            result = self.reply(argv, **kwargs)
            if argv[1] == "inspect":
                result.stdout = "1"
            return result

        with self.assertRaisesRegex(RuntimeError, "exited with status 1"):
            self.invoke(failed_guest)
        self.assertFalse(self.lock.exists())
        self.assertEqual(dict(self.calls)["rm"], ["--force", "guest-id"])

    def test_interrupted_create_cleans_only_matching_label(self):
        def interrupt(argv, **kwargs):
            result = self.reply(argv, **kwargs)
            if argv[1] == "create":
                raise subprocess.TimeoutExpired(argv, 30)
            return result

        with self.assertRaises(subprocess.TimeoutExpired):
            self.invoke(interrupt)
        self.assertFalse(self.lock.exists())
        commands = dict(self.calls)
        self.assertIn("--filter", commands["ps"])
        self.assertEqual(commands["rm"], ["--force", "guest-id"])
        self.assertNotIn("start", commands)

    def test_interrupted_build_keeps_lock_while_daemon_state_is_unknown(self):
        def interrupt(argv, **kwargs):
            result = self.reply(argv, **kwargs)
            if argv[1] == "build":
                raise subprocess.TimeoutExpired(argv, 300)
            return result

        with self.assertRaises(subprocess.TimeoutExpired):
            self.invoke(interrupt)
        self.assertTrue(self.lock.exists())
        self.assertNotIn("create", dict(self.calls))


if __name__ == "__main__":
    unittest.main()
