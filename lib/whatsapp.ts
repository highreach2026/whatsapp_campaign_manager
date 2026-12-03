
import { optionalEnv, requireEnv } from "./env";

export function graphApiVersion(): string {
  const version = optionalEnv("GRAPH_API_VERSION");

  if (!/^v\d+\.\d+$/.test(version)) {
    throw new Error(
      "Set GRAPH_API_VERSION to the version shown in your Meta app dashboard, e.g. v27.0."
    );
  }

  return version;
}

function apiBase() {
  return `https://graph.facebook.com/${graphApiVersion()}`;
}

const META_ERROR_HINTS: Record<number, string> = {
  0: "Authentication failed. Check your WhatsApp access token.",
  190: "Access token expired or invalid. Generate a valid System User token.",
  10: "Permission denied. Check WhatsApp permissions and WABA access.",
  200: "Permission denied. Check token permissions and asset assignment.",
  100: "Invalid parameter. Check phone number ID, template name, language and variables.",
  131000: "Meta internal error. Retry later.",
  131005: "Access denied. The token lacks permission for this phone number.",
  131008: "A required parameter is missing.",
  131009: "A parameter value is invalid.",
  131021: "Recipient cannot be the same as the business sender phone number.",
  131026: "Message undeliverable. Check the recipient's WhatsApp account.",
  131030: "Recipient is not in the allowed list.",
  131031: "Business account locked or restricted.",
  131042: "Payment issue. Check the WhatsApp Business Account payment method.",
  131045: "Phone number is not registered on Cloud API. Register it with a six-digit PIN.",
  131047: "More than 24 hours since the user last replied. Use an approved template.",
  131049: "Meta limited marketing messages to this user. Try again later.",
  131050: "The user has stopped marketing messages from your business.",
  131051: "Unsupported message type.",
  131052: "Media download error. Re-upload the media and retry.",
  131053: "Media upload error. Check file size and MIME type.",
  131056: "Too many messages to the same user in a short time.",
  131057: "Account is in maintenance mode.",
  131066: "Marketing message not delivered because of template quality or price limits.",
  132000: "Template variable count does not match the approved template.",
  132001: "Template does not exist for this name and language, or is not approved.",
  132005: "Translated template text is too long.",
  132007: "Template content violates WhatsApp policy.",
  132012: "Template parameter format mismatch. Check header media type.",
  132015: "Template paused because of low quality.",
  132016: "Template disabled.",
  133010: "Phone number is not registered on the WhatsApp Business Platform.",
  130429: "Throughput rate limit hit. Slow down.",
  131048: "Spam rate limit hit. Reduce sending volume.",
  135000: "Generic user error.",
  368: "Temporarily blocked for policy violations.",
};

export function describeMetaError(error: any): string {
  if (!error) return "Delivery failed";

  const code = Number(error.code);
  const title = String(error.title || "").trim();
  const errMsg = String(error.message || "").trim();
  const details = String(error.error_data?.details || "").trim();

  const parts: string[] = [];
  if (title) parts.push(title);
  if (errMsg && errMsg !== title) parts.push(errMsg);
  if (details && details !== title && details !== errMsg) parts.push(details);

  const base = parts.join(" — ") || "Meta API error";
  const hint = META_ERROR_HINTS[code];

  return `${Number.isFinite(code) ? `[${code}] ` : ""}${base}${
    hint ? ` (${hint})` : ""
  }`;
}

export async function metaFetch(
  path: string,
  init: RequestInit = {}
) {
  const response = await fetch(`${apiBase()}${path}`, {
    ...init,
    cache: "no-store",
    headers: {
      Authorization: `Bearer ${requireEnv("WHATSAPP_ACCESS_TOKEN")}`,
      ...(init.headers || {}),
    },
  });

  const responseText = await response.text();

  let data: any = null;

  try {
    data = responseText ? JSON.parse(responseText) : {};
  } catch {
    data = { raw: responseText };
  }

  if (!response.ok) {
    const metaError = data?.error;

    const details =
      metaError?.error_data?.details ||
      metaError?.error_user_msg ||
      metaError?.message ||
      "No additional details returned by Meta";

    const message = `${describeMetaError(metaError)} Details: ${details}`;

    const err = new Error(message) as Error & {
      meta?: any;
      status?: number;
      code?: number;
    };

    err.meta = data;
    err.status = response.status;
    err.code = metaError?.code;

    console.error("WhatsApp Meta API error:", {
      endpoint: path,
      status: response.status,
      code: metaError?.code,
      details,
      fbtrace_id: metaError?.fbtrace_id,
    });

    throw err;
  }

  return data;
}

export async function uploadWhatsAppMedia(file: File) {
  const phoneNumberId = requireEnv("WHATSAPP_PHONE_NUMBER_ID");

  const form = new FormData();

  form.append("messaging_product", "whatsapp");
  form.append("file", file, file.name);

  return metaFetch(`/${phoneNumberId}/media`, {
    method: "POST",
    body: form,
  });
}

type TemplateSendInput = {
  to: string;
  templateName: string;
  languageCode: string;
  bodyValues?: string[];
  urlButtonParameter?: string;
  headerMediaId?: string;
  headerType?: "image" | "video" | "document";
};

function messagesEndpoint(phoneNumberId: string) {
  const useMm =
    optionalEnv("WHATSAPP_USE_MARKETING_MESSAGES_API").toLowerCase() ===
    "true";

  return `/${phoneNumberId}/${
    useMm ? "marketing_messages" : "messages"
  }`;
}

export async function sendTemplateMessage(
  input: TemplateSendInput
) {
  const phoneNumberId = requireEnv("WHATSAPP_PHONE_NUMBER_ID");

  const components: any[] = [];

  if (input.headerMediaId && input.headerType) {
    components.push({
      type: "header",
      parameters: [
        {
          type: input.headerType,
          [input.headerType]: {
            id: input.headerMediaId,
          },
        },
      ],
    });
  }

  if (input.bodyValues?.length) {
    components.push({
      type: "body",
      parameters: input.bodyValues.map((text) => ({
        type: "text",
        text,
      })),
    });
  }

  // Dynamic URL buttons require a button component with the URL suffix parameter.
  if (input.urlButtonParameter) {
    components.push({
      type: "button",
      sub_type: "url",
      index: "0",
      parameters: [{
        type: "text",
        text: input.urlButtonParameter,
      }],
    });
  }

  return metaFetch(messagesEndpoint(phoneNumberId), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: input.to,
      type: "template",
      template: {
        name: input.templateName,
        language: {
          code: input.languageCode,
        },
        ...(components.length ? { components } : {}),
      },
    }),
  });
}
