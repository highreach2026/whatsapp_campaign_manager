import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase";
import { parseContactsFile } from "@/lib/qr/contactImporter";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: NextRequest) {
  try {
    const form = await request.formData();
    const file = form.get("file");
    const confirmed = form.get("confirmedOptIn") === "true";
    const groupIdRaw = String(form.get("groupId") || "").trim();

    if (!(file instanceof File)) {
      return NextResponse.json({ error: "CSV or Excel (.xlsx) file is required." }, { status: 400 });
    }
    if (!confirmed) {
      return NextResponse.json(
        { error: "You must confirm these contacts gave High Reach permission to message them on WhatsApp." },
        { status: 400 }
      );
    }
    if (groupIdRaw && !UUID_REGEX.test(groupIdRaw)) {
      return NextResponse.json({ error: "Invalid contact group ID." }, { status: 400 });
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const { valid, rejected, format } = await parseContactsFile(buffer, file.name, file.type);

    let addedToGroup = 0;

    if (valid.length) {
      const db = supabaseAdmin();
      if (!db) {
        return NextResponse.json(
          { error: "Supabase database connection is not configured yet. Please update SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.local." },
          { status: 400 }
        );
      }

      const { data: upserted, error } = await (db.from("contacts") as any)
        .upsert(valid, { onConflict: "phone" })
        .select("id");

      if (error) return NextResponse.json({ error: error.message }, { status: 500 });

      if (groupIdRaw && Array.isArray(upserted) && upserted.length) {
        const memberships = upserted.map((row: any) => ({
          group_id: groupIdRaw,
          contact_id: row.id,
        }));
        const { error: grpErr } = await (db.from("contact_group_members") as any).upsert(
          memberships,
          { onConflict: "group_id,contact_id", ignoreDuplicates: true }
        );
        if (!grpErr) {
          addedToGroup = memberships.length;
        }
      }
    }

    return NextResponse.json({
      imported: valid.length,
      rejected: rejected.length,
      rejectedRows: rejected.slice(0, 50),
      format,
      addedToGroup,
    });
  } catch (error: any) {
    return NextResponse.json(
      { error: error?.message || "Failed to parse contacts file." },
      { status: 400 }
    );
  }
}
