import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { extractTemplateVariables } from "@/lib/qr/templateEngine";
import { formatDbError, requireDb } from "@/lib/qr/dbHelpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const updateSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  body: z.string().trim().min(1).max(4096).optional(),
  media_type: z.enum(["image", "video", "document"]).nullable().optional(),
  media_storage_key: z.string().trim().nullable().optional(),
  media_filename: z.string().trim().nullable().optional(),
  media_mime: z.string().trim().nullable().optional(),
  button_text: z.string().trim().max(40).nullable().optional(),
  button_url: z.string().trim().max(500).nullable().optional(),
});

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const input = updateSchema.parse(await request.json());
    const db = requireDb();

    const patch: Record<string, any> = {
      updated_at: new Date().toISOString(),
    };
    if (input.name !== undefined) patch.name = input.name;
    if (input.body !== undefined) {
      patch.body = input.body;
      patch.variables = extractTemplateVariables(input.body);
    }
    if (input.media_type !== undefined) patch.media_type = input.media_type;
    if (input.media_storage_key !== undefined) patch.media_storage_key = input.media_storage_key;
    if (input.media_filename !== undefined) patch.media_filename = input.media_filename;
    if (input.media_mime !== undefined) patch.media_mime = input.media_mime;
    if (input.button_text !== undefined || input.button_url !== undefined) {
      const buttonText = input.button_text?.trim() || null;
      const buttonUrl = input.button_url?.trim() || null;
      if (Boolean(buttonText) !== Boolean(buttonUrl)) {
        return NextResponse.json(
          { error: "Website button label and URL must both be provided together." },
          { status: 400 }
        );
      }
      if (buttonUrl && !/^https?:\/\/\S+$/i.test(buttonUrl)) {
        return NextResponse.json(
          { error: "Website button URL must start with http:// or https://." },
          { status: 400 }
        );
      }
      patch.button_text = buttonText;
      patch.button_url = buttonUrl;
    }

    const { data, error } = await (db.from("qr_templates") as any)
      .update(patch)
      .eq("id", id)
      .select("*")
      .single();

    if (error) {
      const formatted = formatDbError(error);
      return NextResponse.json({ error: formatted.message }, { status: formatted.status });
    }

    return NextResponse.json({ template: data });
  } catch (error: any) {
    if (error?.name === "ZodError") {
      return NextResponse.json({ error: error.issues?.[0]?.message || "Invalid template update" }, { status: 400 });
    }
    return NextResponse.json({ error: error?.message || "Failed to update template" }, { status: error?.status || 500 });
  }
}

export async function DELETE(
  _request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const db = requireDb();
    const { error } = await (db.from("qr_templates") as any).delete().eq("id", id);

    if (error) {
      const formatted = formatDbError(error);
      return NextResponse.json({ error: formatted.message }, { status: formatted.status });
    }

    return NextResponse.json({ ok: true });
  } catch (error: any) {
    return NextResponse.json({ error: error?.message || "Failed to delete template" }, { status: error?.status || 500 });
  }
}
