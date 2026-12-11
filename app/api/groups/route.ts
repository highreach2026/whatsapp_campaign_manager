import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase";
import { formatDbError, requireDb } from "@/lib/qr/dbHelpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const createGroupSchema = z.object({
  name: z.string().trim().min(1, "Group name is required").max(80),
  description: z.string().trim().max(240).optional().nullable(),
  contactIds: z.array(z.string().uuid()).optional(),
});

export async function GET() {
  try {
    const db = supabaseAdmin();
    if (!db) {
      return NextResponse.json({ groups: [], unconfigured: true });
    }

    const { data: groups, error } = await (db.from("contact_groups") as any)
      .select("id,name,description,created_at,updated_at")
      .order("created_at", { ascending: false });

    if (error) {
      const formatted = formatDbError(error);
      return NextResponse.json(
        { groups: [], error: formatted.message, migrationRequired: formatted.migrationRequired },
        { status: formatted.status }
      );
    }

    const { data: members } = await (db.from("contact_group_members") as any).select(
      "group_id,contact_id"
    );

    const { data: contacts } = await (db.from("contacts") as any)
      .select("id,opt_in,opted_out_at");

    const eligibleSet = new Set<string>(
      (contacts || [])
        .filter((c: any) => c.opt_in === true && !c.opted_out_at)
        .map((c: any) => c.id)
    );

    const byGroup = new Map<string, string[]>();
    for (const m of members || []) {
      const list = byGroup.get(m.group_id) || [];
      list.push(m.contact_id);
      byGroup.set(m.group_id, list);
    }

    const enriched = (groups || []).map((g: any) => {
      const memberIds = byGroup.get(g.id) || [];
      const optedInCount = memberIds.filter((id) => eligibleSet.has(id)).length;
      return {
        ...g,
        memberIds,
        memberCount: memberIds.length,
        optedInCount,
      };
    });

    return NextResponse.json({ groups: enriched }, { headers: { "Cache-Control": "no-store" } });
  } catch (error: any) {
    return NextResponse.json({ error: error?.message || "Failed to load groups" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const input = createGroupSchema.parse(await request.json());
    const db = requireDb();

    const { data: group, error } = await (db.from("contact_groups") as any)
      .insert({
        name: input.name,
        description: input.description || null,
      })
      .select("*")
      .single();

    if (error) {
      const formatted = formatDbError(error);
      return NextResponse.json({ error: formatted.message }, { status: formatted.status });
    }

    if (input.contactIds?.length) {
      const rows = input.contactIds.map((contactId) => ({
        group_id: group.id,
        contact_id: contactId,
      }));
      await (db.from("contact_group_members") as any).upsert(rows, {
        onConflict: "group_id,contact_id",
        ignoreDuplicates: true,
      });
    }

    return NextResponse.json({ group }, { status: 201 });
  } catch (error: any) {
    if (error?.name === "ZodError") {
      return NextResponse.json({ error: error.issues?.[0]?.message || "Invalid group data" }, { status: 400 });
    }
    return NextResponse.json({ error: error?.message || "Failed to create group" }, { status: error?.status || 500 });
  }
}
