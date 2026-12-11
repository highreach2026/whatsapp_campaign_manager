import test from "node:test";
import assert from "node:assert/strict";
import {
  extractTemplateVariables,
  renderQrTemplate,
  resolveContactVariable,
} from "../lib/qr/templateEngine";

test("extractTemplateVariables finds unique standard and custom variables in order", () => {
  const body =
    "Hi {{name}} 👋, welcome from {{company}}! Confirm your phone {{phone}} for {{offer}} ({{NAME}}).";
  assert.deepEqual(extractTemplateVariables(body), ["name", "company", "phone", "offer"]);
});

test("renderQrTemplate personalizes standard fields, custom_fields, emojis, and links", () => {
  const contact = {
    name: "Priya Nair",
    phone: "919876543210",
    company: "High Reach Labs",
    city: "Bengaluru",
    custom_fields: { CouponCode: "SAVE25" },
  };
  const body =
    "Hello {{name}} 🚀\nOffer for {{company}} ({{city}}): use {{couponcode}} at https://highreach.media/go";
  const result = renderQrTemplate(body, contact);

  assert.equal(result.missingVariables.length, 0);
  assert.equal(
    result.rendered,
    "Hello Priya Nair 🚀\nOffer for High Reach Labs (Bengaluru): use SAVE25 at https://highreach.media/go"
  );
});

test("renderQrTemplate reports missing variables and supports blank fallback", () => {
  const contact = { name: "Kiran", phone: "919800000001", company: null };
  const strict = renderQrTemplate("Hi {{name}} from {{company}}", contact);
  assert.deepEqual(strict.missingVariables, ["company"]);
  assert.equal(strict.rendered, "Hi Kiran from {{company}}");

  const blank = renderQrTemplate("Hi {{name}} from {{company}}", contact, {
    fallbackForMissing: "",
  });
  assert.deepEqual(blank.missingVariables, ["company"]);
  assert.equal(blank.rendered, "Hi Kiran from ");
});

test("resolveContactVariable handles null/undefined contact gracefully", () => {
  assert.equal(resolveContactVariable(null, "name"), "");
});
