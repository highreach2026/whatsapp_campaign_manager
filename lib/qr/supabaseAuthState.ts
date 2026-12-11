import crypto from "node:crypto";
import {
  BufferJSON,
  initAuthCreds,
  proto,
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalDataTypeMap,
} from "@whiskeysockets/baileys";
import { supabaseAdmin } from "@/lib/supabase";

function deriveEncryptionKey(): Buffer {
  const secret =
    process.env.QR_SESSION_ENCRYPTION_KEY?.trim() ||
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!secret) {
    throw new Error(
      "Set QR_SESSION_ENCRYPTION_KEY (or SUPABASE_SERVICE_ROLE_KEY) for encrypted session storage."
    );
  }
  return crypto.createHash("sha256").update(secret).digest();
}

export function encryptSessionPayload(plaintext: string): string {
  const key = deriveEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`;
}

export function decryptSessionPayload(encoded: string): string {
  const parts = String(encoded || "").split(":");
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new Error("Unsupported encrypted session payload format.");
  }
  const key = deriveEncryptionKey();
  const iv = Buffer.from(parts[1], "base64");
  const tag = Buffer.from(parts[2], "base64");
  const ciphertext = Buffer.from(parts[3], "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

export async function hasSupabaseSavedSession(accountId: string): Promise<boolean> {
  const db = supabaseAdmin();
  if (!db) return false;
  const { data } = await (db.from("whatsapp_session_state") as any)
    .select("key_id")
    .eq("account_id", accountId)
    .eq("key_id", "creds")
    .maybeSingle();
  return Boolean(data?.key_id);
}

export async function deleteSupabaseSession(accountId: string): Promise<void> {
  const db = supabaseAdmin();
  if (!db) return;
  await (db.from("whatsapp_session_state") as any)
    .delete()
    .eq("account_id", accountId);
}

/**
 * AES-256-GCM encrypted Baileys auth state stored in Supabase (`whatsapp_session_state`).
 * Allows WhatsApp sessions to persist cleanly across Vercel Daemon redeploys without local disk.
 */
export async function useSupabaseAuthState(accountId: string): Promise<{
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
}> {
  const db = supabaseAdmin();
  if (!db) {
    throw new Error("Supabase is not configured.");
  }

  async function readData(keyId: string): Promise<any | null> {
    const { data, error } = await (db!.from("whatsapp_session_state") as any)
      .select("encrypted_data")
      .eq("account_id", accountId)
      .eq("key_id", keyId)
      .maybeSingle();
    if (error || !data?.encrypted_data) return null;
    try {
      const json = decryptSessionPayload(data.encrypted_data);
      return JSON.parse(json, BufferJSON.reviver);
    } catch {
      return null;
    }
  }

  async function writeData(keyId: string, value: any): Promise<void> {
    const json = JSON.stringify(value, BufferJSON.replacer);
    const encrypted = encryptSessionPayload(json);
    const { error } = await (db!.from("whatsapp_session_state") as any).upsert(
      {
        account_id: accountId,
        key_id: keyId,
        encrypted_data: encrypted,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "account_id,key_id" }
    );
    if (error) throw new Error(`Failed to persist session key: ${error.message}`);
  }

  async function removeData(keyId: string): Promise<void> {
    await (db!.from("whatsapp_session_state") as any)
      .delete()
      .eq("account_id", accountId)
      .eq("key_id", keyId);
  }

  const creds: AuthenticationCreds = (await readData("creds")) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const result: { [id: string]: SignalDataTypeMap[typeof type] } = {};
          if (!ids.length) return result;
          const keyIds = ids.map((id) => `${type}-${id}`);
          const { data } = await (db.from("whatsapp_session_state") as any)
            .select("key_id, encrypted_data")
            .eq("account_id", accountId)
            .in("key_id", keyIds);

          const byKey = new Map<string, string>();
          for (const row of data || []) {
            byKey.set(row.key_id, row.encrypted_data);
          }

          for (const id of ids) {
            const raw = byKey.get(`${type}-${id}`);
            if (!raw) continue;
            try {
              let value = JSON.parse(decryptSessionPayload(raw), BufferJSON.reviver);
              if (type === "app-state-sync-key" && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              result[id] = value;
            } catch {
              // ignore corrupt key
            }
          }
          return result;
        },
        set: async (data) => {
          const upserts: Array<Record<string, any>> = [];
          const deletes: string[] = [];
          const nowIso = new Date().toISOString();

          for (const category of Object.keys(data) as Array<keyof SignalDataTypeMap>) {
            const entries = data[category];
            if (!entries) continue;
            for (const [id, value] of Object.entries(entries)) {
              const keyId = `${category}-${id}`;
              if (value) {
                upserts.push({
                  account_id: accountId,
                  key_id: keyId,
                  encrypted_data: encryptSessionPayload(
                    JSON.stringify(value, BufferJSON.replacer)
                  ),
                  updated_at: nowIso,
                });
              } else {
                deletes.push(keyId);
              }
            }
          }

          if (upserts.length) {
            const { error } = await (db.from("whatsapp_session_state") as any).upsert(
              upserts,
              { onConflict: "account_id,key_id" }
            );
            if (error) throw new Error(`Failed to persist signal keys: ${error.message}`);
          }
          if (deletes.length) {
            await (db.from("whatsapp_session_state") as any)
              .delete()
              .eq("account_id", accountId)
              .in("key_id", deletes);
          }
        },
      },
    },
    saveCreds: async () => {
      await writeData("creds", creds);
    },
  };
}
