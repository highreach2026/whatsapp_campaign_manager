/**
 * Determines whether QR WhatsApp sessions and scheduled campaigns are executed
 * by the external/Vercel Daemon worker (via Supabase command queue) instead of
 * in-process inside Next.js API routes.
 */
export function isRemoteWorkerMode(): boolean {
  if (process.env.QR_WORKER_MODE === "local") return false;
  if (process.env.QR_WORKER_MODE === "remote") return true;
  return process.env.VERCEL === "1";
}
