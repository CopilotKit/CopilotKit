# Local browser verification

Run the offline Showcase SSE Chromium suite from the repository root.

```sh
python3 scripts/local-browser/run.py showcase-sse
```

The runner uses the local Linux Docker socket and the installed Docker Desktop
CLI on Mac or `/usr/bin/docker` on Linux. It acquires `/tmp/copilotkit-browser-run.lock` before the image pull or
build. Coordinated runs can set `CPK_BROWSER_LOCK` to their shared absolute
lock path. If another worker holds the slot, wait for the owner to release it.
If the runner cannot confirm Docker cleanup, it retains its lock and prints
its owner for independent verification.

The build has a private Docker PATH, HOME and config, anonymous registry access,
a pinned Playwright 1.59.1 image for the daemon architecture, and a locked
npm install without lifecycle scripts. It copies only the suite's explicit
source files. The guest uses a nonroot account, a read-only root, no host mounts,
no inherited secrets, and no network. It has 2 CPUs, 4 GiB RAM, and a 150-second
test timeout. Vitest uses one worker and zero retries. The runner requires an
exact match for the five named passing SSE assertions and removes only its own
guest and image tag.

## Browser-free checks

```sh
node --test scripts/local-browser/policy.test.mjs
PYTHONDONTWRITEBYTECODE=1 python3 scripts/local-browser/test_runner.py
```

The Node check uses inert imports. Run it with Node.js 22.18 or later in the
22.x line, or Node.js 24 or later. The shell check runs on Mac and uses sentinel
commands. The Python checks substitute the Docker client and test lock
ownership and error handling.

## Verification gaps

- **Native and other browsers.** Installed Chrome helpers, native Mac browser
  behavior, Inspector screenshots, and WebKit or Firefox are outside this
  guest. Stop before opening raw Playwright UI, report or codegen commands,
  browser MCP, host Chrome, or a persistent browser profile. The repository MCP
  configuration provides Nx and CopilotKit documentation tools.
- **Service-dependent suites.** The runner covers the Showcase SSE interceptor.
  Full Showcase cells and Compose services, React browser suites, the
  Inspector workbench, starter image gates, public examples, and demos need
  their own supported guest setup. Record those suites separately.
- **Live flows.** Live Showcase environment routing and Slack browser token
  capture are blocked on Mac. Authorized non-Mac workflows remain available
  separately. Slack API validation and other credentialed or live
  service lanes are separate from the offline suite. Keep credentials,
  profiles, browser tools, and host UI out of local browser verification.

Run existing Linux CI workflows through their normal triggers.
