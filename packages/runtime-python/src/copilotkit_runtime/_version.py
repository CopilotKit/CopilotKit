"""The installed package version, read once from its metadata."""

from importlib.metadata import PackageNotFoundError, version

try:
    VERSION = version("copilotkit-intelligence-runtime")
except PackageNotFoundError:  # Imported from a source tree without an install.
    VERSION = "0.0.0+source"
