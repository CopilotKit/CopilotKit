if (process.platform === "darwin") {
  throw new Error(
    "Live Slack browser verification requires an isolated environment. See scripts/local-browser/README.md.",
  );
}
