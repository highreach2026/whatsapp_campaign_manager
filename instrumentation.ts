export async function register() {
  if (
    process.env.NEXT_RUNTIME === "nodejs" &&
    process.env.GITHUB_PAGES !== "true" &&
    process.env.QR_AUTO_START_WORKER !== "false"
  ) {
    const { ensureQrRuntimeBootstrapped } = await import("./lib/qr/bootstrap");
    ensureQrRuntimeBootstrapped();
  }
}
