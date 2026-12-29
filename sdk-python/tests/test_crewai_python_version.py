"""The CrewAI integration needs Python 3.11 or later.

On Python 3.10 the ``crewai`` extra installs no CrewAI, so importing
``copilotkit.crewai`` must fail with a clear message.
"""

import importlib
import sys
from collections import namedtuple

import pytest

_VersionInfo = namedtuple(
    "_VersionInfo", ["major", "minor", "micro", "releaselevel", "serial"]
)


def _drop_crewai_modules():
    for name in list(sys.modules):
        if name == "copilotkit.crewai" or name.startswith("copilotkit.crewai."):
            del sys.modules[name]


def test_import_on_python_310_raises_clear_error(monkeypatch):
    saved = {
        name: mod
        for name, mod in sys.modules.items()
        if name == "copilotkit.crewai" or name.startswith("copilotkit.crewai.")
    }
    # Load the base package first, so the fake version below only reaches
    # the version check at the top of copilotkit/crewai/__init__.py.
    importlib.import_module("copilotkit")
    _drop_crewai_modules()
    monkeypatch.setattr(sys, "version_info", _VersionInfo(3, 10, 14, "final", 0))
    try:
        with pytest.raises(ImportError) as exc_info:
            importlib.import_module("copilotkit.crewai")
    finally:
        monkeypatch.undo()
        _drop_crewai_modules()
        sys.modules.update(saved)

    message = str(exc_info.value)
    assert "Python 3.11 or later" in message
    assert "Python 3.10" in message
    assert 'pip install "copilotkit[crewai]"' in message
