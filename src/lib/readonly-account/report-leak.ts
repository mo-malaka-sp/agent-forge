const EMAIL = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi;
const OTP_CODE = /\b\d{4,8}\b/;

const OPERATOR_ALLOWED_EMAIL_DOMAINS = ["@testmail.identitysoon.com"];

export function reportOutputLooksLikeLeak(text: string, options: { operator?: boolean } = {}): string | null {
  const emails = text.match(EMAIL) ?? [];
  for (const email of emails) {
    const lower = email.toLowerCase();
    if (options.operator && OPERATOR_ALLOWED_EMAIL_DOMAINS.some((domain) => lower.endsWith(domain))) {
      continue;
    }
    return "email address";
  }
  if (text.includes("CUSTOMER_EMAIL:") || text.includes("SANDBOX_ACCOUNT:")) {
    return "asana fulfillment block";
  }
  if (text.includes("Requester:") && !text.includes("Requester count")) {
    return "requester line";
  }
  const lower = text.toLowerCase();
  if (lower.includes("initial password") || lower.includes("one-time")) {
    if (OTP_CODE.test(text)) {
      return "possible one-time code";
    }
  }
  if (!options.operator && text.includes("@sailpoint.com")) {
    return "sailpoint email";
  }
  return null;
}