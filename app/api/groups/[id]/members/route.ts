import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { formatDbError, requireDb } from "@/lib/qr/dbHelpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const membersSchema = z.object({
  contactIds: z.array(z.string().uuid()).min(1),
});

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const input = membersSchema.parse(await request.json());
    const db = requireDb();

    const rows = input.contactIds.map((contactId) => ({
      group_id: id,
      contact_id: contactId,
    }));

    const { error } = await (db.from("contact_group_members") as any).upsert(rows, {
      onConflict: "group_id,contact_id",
      ignoreDuplicates: true,
    });

    if (error) {
      const formatted = formatDbError(error);
      return NextResponse.json({ error: formatted.message }, { status: formatted.status });
    }

    return NextResponse.json({ ok: true, added: rows.length });
  } catch (error: any) {
    if (error?.name === "ZodError") {
      return NextResponse.json({ error: error.issues?.[0]?.message || "Invalid contact IDs" }, { status: 400 });
    }
    return NextResponse.json({ error: error?.message || "Failed to update group members" }, { status: error?.status || 500 });
  }
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const input = membersSchema.parse(await request.json());
    const db = requireDb();

    for (let i = 0; i < input.contactIds.length; i += 100) {
      const { error } = await (db.from("contact_group_members") as any)
        .delete()
        .eq("group_id", id)
        .in("contact_id", input.contactIds.slice(i, i + 100));

      if (error) {
        const formatted = formatDbError(error);
        return NextResponse.json({ error: formatted.message }, { status: formatted.status });
      }
    }

    return NextResponse.json({ ok: true, removed: input.contactIds.length });
  } catch (error: any) {
    if (error?.name === "ZodError") {
      return NextResponse.json({ error: error.issues?.[0]?.message || "Invalid contact IDs" }, { status: 400 });
    }
    return NextResponse.json({ error: error?.message || "Failed to remove group members" }, { status: error?.status || 500 });
  }
}
