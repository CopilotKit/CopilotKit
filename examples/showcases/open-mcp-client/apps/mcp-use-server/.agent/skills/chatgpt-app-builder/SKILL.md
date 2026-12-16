---
name: chatgpt-app-builder
description: Deprecated. Use the mcp-apps-builder skill for MCP servers and interactive MCP Apps instead.
---

# Deprecated: use mcp-apps-builder

This skill has been replaced by `mcp-apps-builder`. If it is already installed, use it instead of this entry.

Otherwise, install the replacement from the project directory with Node.js 22.20 or later:

```bash
npx skills@1.11.0 add mcp-use/mcp-use@316afb62a88130a2f492a8ff061574cc2072544f --skill mcp-apps-builder
```

The command pins both the installer version and the upstream commit. Review and retain the generated `skills-lock.json`, which records the installed skill's commit and content hash. Restore that locked version with:

```bash
npx skills@1.11.0 install --frozen-lockfile
```

Follow the installed replacement's `SKILL.md` and references. The legacy instructions in this directory are historical and should not be used for new work.
