import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase";
import { extractTemplateVariables } from "@/lib/qr/templateEngine";
import { formatDbError, requireDb } from "@/lib/qr/dbHelpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const templateSchema = z.object({
  name: z.string().trim().min(2, "Template name must be at least 2 characters").max(120),
  body: z.string().trim().min(1, "Message text is required").max(4096),
  media_type: z.enum(["image", "video", "document"]).nullable().optional(),
  media_storage_key: z.string().trim().nullable().optional(),
  media_filename: z.string().trim().nullable().optional(),
  media_mime: z.string().trim().nullable().optional(),
  button_text: z.string().trim().max(40, "Button label must be 40 characters or fewer").nullable().optional(),
  button_url: z.string().trim().max(500).nullable().optional(),
});

export async function GET() {
  try {
    const db = supabaseAdmin();
    if (!db) {
      return NextResponse.json({ templates: [], unconfigured: true });
    }

    const { data, error } = await (db.from("qr_templates") as any)
      .select("*")
      .order("updated_at", { ascending: false });

    if (error) {
      const formatted = formatDbError(error);
      return NextResponse.json(
        { templates: [], error: formatted.message, migrationRequired: formatted.migrationRequired },
        { status: formatted.status }
      );
    }

    return NextResponse.json({ templates: data || [] }, { headers: { "Cache-Control": "no-store" } });
  } catch (error: any) {
    return NextResponse.json({ error: error?.message || "Failed to load templates" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const input = templateSchema.parse(await request.json());
    if (Boolean(input.media_type) !== Boolean(input.media_storage_key)) {
      return NextResponse.json(
        { error: "Media type and media attachment must be supplied together." },
        { status: 400 }
      );
    }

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

    const db = requireDb();
    const variables = extractTemplateVariables(input.body);

    const { data, error } = await (db.from("qr_templates") as any)
      .insert({
        name: input.name,
        body: input.body,
        variables,
        media_type: input.media_type || null,
        media_storage_key: input.media_storage_key || null,
        media_filename: input.media_filename || null,
        media_mime: input.media_mime || null,
        button_text: buttonText,
        button_url: buttonUrl,
      })
      .select("*")
      .single();

    if (error) {
      const formatted = formatDbError(error);
      return NextResponse.json({ error: formatted.message }, { status: formatted.status });
    }

    return NextResponse.json({ template: data }, { status: 201 });
  } catch (error: any) {
    if (error?.name === "ZodError") {
      return NextResponse.json({ error: error.issues?.[0]?.message || "Invalid template" }, { status: 400 });
    }
    return NextResponse.json({ error: error?.message || "Failed to save template" }, { status: error?.status || 500 });
  }
}
