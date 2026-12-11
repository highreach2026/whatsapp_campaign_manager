import { getBaileysManager } from "./baileysManager";
import { getQrScheduler } from "./scheduler";

const globalBoot = globalThis as unknown as {
  __hrQrBootstrapped?: boolean;
};

/**
 * Ensures the persistent Baileys session restoration and durable background
 * campaign scheduler are initialized once per Node.js server process.
 */
export function ensureQrRuntimeBootstrapped(): void {
  if (globalBoot.__hrQrBootstrapped) return;
  if (process.env.GITHUB_PAGES === "true") return;
  if (process.env.QR_AUTO_START_WORKER === "false") return;

  globalBoot.__hrQrBootstrapped = true;

  const manager = getBaileysManager();
  const scheduler = getQrScheduler();

  scheduler.start();
  void manager.restoreSavedSessionsOnce().catch((err) => {
    console.error("[QR-Bootstrap] Session restore error:", err?.message || err);
  });
}
