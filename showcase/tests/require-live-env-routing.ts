export function requireLiveEnvRouting(): void {
  if (process.platform === "darwin") {
    throw new Error("Live showcase env-routing is disabled on Mac.");
  }
}
