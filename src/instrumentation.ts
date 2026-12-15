export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startAutoReleaseWorker } = await import("./lib/auto-release-worker");
    startAutoReleaseWorker();
  }
}
