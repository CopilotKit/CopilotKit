import subprocess
import sys
from pathlib import Path


def test_agent_server_imports_and_registers_routes(monkeypatch):
    integration_root = Path(__file__).resolve().parents[2]
    monkeypatch.setenv("PYTHONPATH", str(integration_root / "src"))
    monkeypatch.setenv("OPENAI_API_KEY", "sk-test")
    monkeypatch.setenv("AGNO_TELEMETRY", "false")

    # Importing the server patches the executor and HTTP clients process-wide.
    # A fresh interpreter exercises startup without leaking those patches.
    subprocess.run(
        [
            sys.executable,
            "-c",
            """
from agent_server import app

paths = app.openapi()["paths"]
expected_posts = {
    "/agui",
    "/interrupt-adapted/agui",
    "/reasoning/agui",
    "/shared-state-rw/agui",
    "/subagents/agui",
    "/gen-ui-agent/agui",
    "/agent-config/agui",
    "/declarative-gen-ui/agui",
    "/mcp-apps/agui",
    "/open-gen-ui/agui",
    "/multimodal/agui",
    "/byoc-hashbrown/agui",
    "/byoc-json-render/agui",
    "/a2ui-fixed-schema/agui",
}
missing_posts = expected_posts - {
    path for path, methods in paths.items() if "post" in methods
}
assert not missing_posts, f"Missing POST routes: {sorted(missing_posts)}"
assert "get" in paths.get("/declarative-gen-ui/status", {})
""",
        ],
        cwd=integration_root,
        check=True,
        timeout=60,
    )
