import { NextRequest, NextResponse } from "next/server";
import { guessMimeFromStorageKey, readQrMediaBuffer } from "@/lib/qr/sessionStore";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ key: string }> }
) {
  try {
    const { key } = await context.params;
    const buffer = await readQrMediaBuffer(key);
    const mime = guessMimeFromStorageKey(key);

    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        "Content-Type": mime,
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return new NextResponse("Media not found", { status: 404 });
  }
}
