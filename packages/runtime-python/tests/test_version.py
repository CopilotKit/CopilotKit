import tomllib
from pathlib import Path

from copilotkit_runtime._version import VERSION


def test_reported_version_is_the_installed_package_version() -> None:
    project = tomllib.loads((Path(__file__).parents[1] / "pyproject.toml").read_text())["project"]
    assert VERSION == project["version"]
