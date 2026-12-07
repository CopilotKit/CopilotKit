# Custom thread history across frontend SDKs

Build the workspace packages, install Chromium and run the Angular and Vue checks from the SDK repository root.

```sh
pnpm nx run-many -t build -p @copilotkit/core @copilotkit/angular @copilotkit/vue @copilotkit/react-core
pnpm --dir packages/react-core exec playwright install chromium
node tools/thread-history-browser/frameworks.mjs
```

The command mounts both production-package framework adapters in Chromium, supplies a synthetic runtime and Phoenix channel, then exercises a failed earlier-page request, successful retry, message order, live changes, end of history, complete legacy replay and view teardown. Set `HISTORY_REPORT` to a JSON output path to save the results. Each package's `browser/run-history.fixture.ts` shows the framework-specific subscription and cleanup.

The React suite uses the same public API as the Showcase example. Run it with `pnpm --dir packages/react-core run test:browser --grep 'a custom view'`.

## React Native on an iPhone simulator

The `native` folder contains an Expo Go SDK 56 screen, a synthetic local HTTP/Phoenix peer, and an XCTest that opens the screen and verifies the final native label. The screen opens the newest page, retries a failed earlier request, checks message order, receives a live row and switches to an old-server thread. The test emits only fixture row IDs, states, HTTP counts and errors.

1. Build `pnpm nx run @copilotkit/react-native:build`. Set `SDK_CHECKOUT` to the absolute SDK checkout. Run `node tools/thread-history-browser/native/prepare.mjs` to link the workspace packages to this isolated Expo app. It uses the same React and React Native copies as the existing native demo.
2. Start the local peer from the repo root with `HISTORY_REPORT=/tmp/ios-history.json node tools/thread-history-browser/native/peer.cjs`.
3. In `tools/thread-history-browser/native`, start Metro with `EXPO_NO_TYPESCRIPT_SETUP=1 node node_modules/expo/bin/cli start --go --localhost --port 15195`. Install Expo Go for SDK 56 on an available iPhone simulator. Set `DEVELOPER_DIR` to your Xcode developer directory if the command-line tools point elsewhere. Ensure the simulator can reach Metro on its loopback address.
4. Generate the temporary test project with `xcodegen generate -s ui-test-project.yml`. Run `xcodebuild test -scheme HistoryInteraction -destination "platform=iOS Simulator,id=$SIMULATOR_ID" -parallel-testing-enabled NO`. The test result includes a screenshot. On a repeat, send `curl -fsS -X POST http://127.0.0.1:15194/reset` to reset the local fixture counters first.
