import test from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { parseContactsFile } from "../lib/qr/contactImporter";

test("parseContactsFile imports CSV, normalizes Indian numbers, deduplicates, and rejects missing opt_in", async () => {
  const csv = [
    "phone,name,company,city,opt_in,opt_in_source,plan",
    "9876543210,Aarav,Acme,Bengaluru,yes,website_form,Pro",
    "919876543210,Aarav Duplicate,Acme,Bengaluru,yes,website_form,Enterprise",
    "9876500000,Unconsented User,NoConsent Co,Mumbai,no,cold_list,Basic",
    "12345,Bad Phone,Invalid Co,Delhi,yes,form,Basic",
  ].join("\n");

  const result = await parseContactsFile(Buffer.from(csv, "utf8"), "leads.csv", "text/csv");
  assert.equal(result.format, "csv");
  assert.equal(result.valid.length, 1);
  assert.equal(result.valid[0].phone, "919876543210");
  assert.equal(result.valid[0].custom_fields.plan, "Enterprise");
  assert.equal(result.valid[0].opt_in, true);
  assert.equal(result.rejected.length, 2);
});

test("parseContactsFile imports Excel (.xlsx) workbooks with opt-in enforcement", async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Contacts");
  sheet.addRow(["Phone", "Name", "Company", "City", "Opt In", "PromoTier"]);
  sheet.addRow(["9845012345", "Meera", "Nova Studio", "Pune", "true", "Gold"]);
  sheet.addRow(["9845099999", "Skipped Lead", "Other Co", "Pune", "false", "Silver"]);

  const raw = await workbook.xlsx.writeBuffer();
  const buffer = Buffer.from(raw);

  const result = await parseContactsFile(
    buffer,
    "contacts.xlsx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  );

  assert.equal(result.format, "xlsx");
  assert.equal(result.valid.length, 1);
  assert.equal(result.valid[0].phone, "919845012345");
  assert.equal(result.valid[0].name, "Meera");
  assert.equal(result.valid[0].company, "Nova Studio");
  assert.equal(result.valid[0].custom_fields.promotier, "Gold");
  assert.equal(result.rejected.length, 1);
});

test("parseContactsFile recognizes Mobile Number, Business Name, and City / Area headers while keeping opt_in mandatory", async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Leads");
  sheet.addRow(["Business Name", "Mobile Number", "City / Area", "Opt In"]);
  sheet.addRow(["Bright Kids", "+91 96320 82933", "Bengaluru", "yes"]);
  sheet.addRow(["No Consent School", "+91 94810 04440", "Bengaluru", ""]);

  const raw = await workbook.xlsx.writeBuffer();
  const result = await parseContactsFile(
    Buffer.from(raw),
    "business_list.xlsx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  );

  assert.equal(result.valid.length, 1);
  assert.equal(result.valid[0].phone, "919632082933");
  assert.equal(result.valid[0].name, "Bright Kids");
  assert.equal(result.valid[0].company, "Bright Kids");
  assert.equal(result.valid[0].city, "Bengaluru");
  assert.equal(result.rejected.length, 1);
  assert.match(result.rejected[0].reason, /opt_in/);
});

test("parseContactsFile rejects legacy .xls with clear guidance", async () => {
  await assert.rejects(
    () => parseContactsFile(Buffer.from("fake"), "old_leads.xls", "application/vnd.ms-excel"),
    /Legacy \.xls format is not supported/
  );
});
