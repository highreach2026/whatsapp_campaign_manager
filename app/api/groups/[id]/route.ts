import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { formatDbError, requireDb } from "@/lib/qr/dbHelpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const updateSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(240).nullable().optional(),
});

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const input = updateSchema.parse(await request.json());
    const db = requireDb();

    const { data, error } = await (db.from("contact_groups") as any)
      .update({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        updated_at: new Date().toISOString(),
      })
      .eq("id", id)
      .select("*")
      .single();

    if (error) {
      const formatted = formatDbError(error);
      return NextResponse.json({ error: formatted.message }, { status: formatted.status });
    }

    return NextResponse.json({ group: data });
  } catch (error: any) {
    if (error?.name === "ZodError") {
      return NextResponse.json({ error: error.issues?.[0]?.message || "Invalid group update" }, { status: 400 });
    }
    return NextResponse.json({ error: error?.message || "Failed to update group" }, { status: error?.status || 500 });
  }
}

export async function DELETE(
  _request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const db = requireDb();
    const { error } = await (db.from("contact_groups") as any).delete().eq("id", id);

    if (error) {
      const formatted = formatDbError(error);
      return NextResponse.json({ error: formatted.message }, { status: formatted.status });
    }

    return NextResponse.json({ ok: true });
  } catch (error: any) {
    return NextResponse.json({ error: error?.message || "Failed to delete group" }, { status: error?.status || 500 });
  }
}
