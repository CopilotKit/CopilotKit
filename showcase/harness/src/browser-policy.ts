export function requireBrowserGuest(): void {
  if (process.platform === "darwin") {
    throw new Error(
      "Mac host browser execution is disabled. See scripts/local-browser/README.md for isolated suites.",
    );
  }
}
