import { NextRequest, NextResponse } from "next/server";
import { saveQrMediaFile } from "@/lib/qr/sessionStore";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  try {
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File)) {
      return NextResponse.json({ error: "Attachment file is required." }, { status: 400 });
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const saved = await saveQrMediaFile(buffer, file.name, file.type);

    return NextResponse.json(
      {
        ...saved,
        url: `/api/qr/media/${saved.storageKey}`,
      },
      { status: 201 }
    );
  } catch (error: any) {
    return NextResponse.json(
      { error: error?.message || "Failed to store template attachment." },
      { status: 400 }
    );
  }
}
