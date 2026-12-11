/**
 * Determines whether QR WhatsApp sessions and scheduled campaigns are executed
 * by the external/Vercel Daemon worker (via Supabase command queue) instead of
 * in-process inside Next.js API routes.
 */
export function isRemoteWorkerMode(): boolean {
  if (process.env.QR_WORKER_MODE === "local") return false;
  if (process.env.QR_WORKER_MODE === "remote") return true;

  const isVercel =
    Boolean(process.env.VERCEL) ||
    Boolean(process.env.VERCEL_ENV) ||
    Boolean(process.env.VERCEL_URL) ||
    Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME) ||
    process.cwd().startsWith("/var/task");

  return isVercel;
}
