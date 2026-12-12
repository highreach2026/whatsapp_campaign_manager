import Papa from "papaparse";
import ExcelJS from "exceljs";
import { looksLikePhone, normalizePhone } from "@/lib/phone";

const STANDARD_COLUMNS = new Set([
  "phone",
  "mobile",
  "mobile_number",
  "contact_number",
  "whatsapp",
  "phone_number",
  "name",
  "full_name",
  "business_name",
  "company",
  "company_name",
  "city",
  "city_/_area",
  "city_area",
  "tags",
  "opt_in",
  "optin",
  "consent",
  "opt_in_source",
]);

function boolValue(value: unknown): boolean {
  const v = String(value ?? "").trim().toLowerCase();
  return ["1", "true", "yes", "y", "opted-in", "opted_in"].includes(v);
}

function cellToString(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") {
    const obj = value as Record<string, any>;
    if ("text" in obj && typeof obj.text === "string") return obj.text.trim();
    if ("result" in obj && obj.result !== undefined && obj.result !== null) {
      return String(obj.result).trim();
    }
    if (Array.isArray(obj.richText)) {
      return obj.richText.map((part: any) => String(part?.text || "")).join("").trim();
    }
    if (value instanceof Date) return value.toISOString();
  }
  return String(value).trim();
}

export interface ParsedContactRecord {
  phone: string;
  name: string | null;
  company: string | null;
  city: string | null;
  tags: string[];
  custom_fields: Record<string, string>;
  opt_in: boolean;
  opt_in_source: string;
  opt_in_at: string;
  opted_out_at: null;
  updated_at: string;
}

export interface RejectedContactRow {
  phone: string;
  reason: string;
}

export interface ContactParseResult {
  valid: ParsedContactRecord[];
  rejected: RejectedContactRow[];
  format: "csv" | "xlsx";
}

async function parseSpreadsheetRows(
  buffer: Buffer,
  filename: string,
  mimeType: string
): Promise<{ rows: Record<string, string>[]; format: "csv" | "xlsx" }> {
  const lowerName = (filename || "").toLowerCase();
  const isXlsx =
    lowerName.endsWith(".xlsx") ||
    mimeType === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

  if (lowerName.endsWith(".xls") && !lowerName.endsWith(".xlsx")) {
    throw new Error(
      "Legacy .xls format is not supported. Please save your spreadsheet as .xlsx or .csv and re-upload."
    );
  }

  if (isXlsx) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as any);
    const worksheet = workbook.worksheets[0];
    if (!worksheet) {
      throw new Error("Excel workbook does not contain any sheets.");
    }

    const headers: string[] = [];
    const headerRow = worksheet.getRow(1);
    headerRow.eachCell({ includeEmpty: true }, (cell, colNumber) => {
      headers[colNumber] = cellToString(cell.value).toLowerCase().replace(/\s+/g, "_");
    });

    if (!headers.some(Boolean)) {
      throw new Error("Excel sheet is missing a header row.");
    }

    const rows: Record<string, string>[] = [];
    worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      if (rowNumber === 1) return;
      const record: Record<string, string> = {};
      let hasValue = false;
      row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        const key = headers[colNumber];
        if (!key) return;
        const str = cellToString(cell.value);
        if (str) hasValue = true;
        record[key] = str;
      });
      if (hasValue) rows.push(record);
    });

    return { rows, format: "xlsx" };
  }

  const csvText = buffer.toString("utf8");
  const parsed = Papa.parse<Record<string, string>>(csvText, {
    header: true,
    skipEmptyLines: true,
    transformHeader: (h) => h.trim().toLowerCase().replace(/\s+/g, "_"),
  });

  if (parsed.errors.length) {
    throw new Error(parsed.errors[0].message);
  }

  return { rows: parsed.data, format: "csv" };
}

export async function parseContactsFile(
  buffer: Buffer,
  filename: string,
  mimeType: string
): Promise<ContactParseResult> {
  const { rows, format } = await parseSpreadsheetRows(buffer, filename, mimeType);
  const validByPhone = new Map<string, ParsedContactRecord>();
  const rejected: RejectedContactRow[] = [];
  const nowIso = new Date().toISOString();

  for (const row of rows) {
    const rawPhone =
      row.phone ||
      row.mobile ||
      row.mobile_number ||
      row.contact_number ||
      row.whatsapp ||
      row.phone_number ||
      "";
    const phone = normalizePhone(rawPhone);
    if (!looksLikePhone(phone)) {
      rejected.push({ phone: rawPhone, reason: "Invalid or missing phone number" });
      continue;
    }

    // Hard opt-in compliance gate: every imported row must explicitly carry opt-in consent.
    if (!boolValue(row.opt_in || row.optin || row.consent || "")) {
      rejected.push({ phone, reason: "Missing opt_in=true/yes consent marker" });
      continue;
    }

    const customFields: Record<string, string> = {};
    for (const [key, val] of Object.entries(row)) {
      const cleaned = String(val ?? "").trim();
      if (!STANDARD_COLUMNS.has(key) && cleaned) {
        customFields[key] = cleaned;
      }
    }

    const resolvedName = (row.name || row.full_name || row.business_name || "").trim() || null;
    const resolvedCompany = (row.company || row.company_name || row.business_name || "").trim() || null;
    const resolvedCity = (row.city || row["city_/_area"] || row.city_area || "").trim() || null;

    validByPhone.set(phone, {
      phone,
      name: resolvedName,
      company: resolvedCompany,
      city: resolvedCity,
      tags: (row.tags || "")
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean),
      custom_fields: customFields,
      opt_in: true,
      opt_in_source: (row.opt_in_source || "").trim() || `${format}_import`,
      opt_in_at: nowIso,
      opted_out_at: null,
      updated_at: nowIso,
    });
  }

  return {
    valid: Array.from(validByPhone.values()),
    rejected,
    format,
  };
}
