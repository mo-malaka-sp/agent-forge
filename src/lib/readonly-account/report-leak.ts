const EMAIL = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/i;
const SANDBOX_ACCOUNT = /\b[a-z][a-z0-9._-]{2,}\b/i;
const TASK_GID = /\b[0-9]{13,16}\b/;
const OTP_CODE = /\b\d{4,8}\b/;

export function reportOutputLooksLikeLeak(text: string): string | null {
  if (EMAIL.test(text)) {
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
  if (text.includes("@sailpoint.com")) {
    return "sailpoint email";
  }
  void SANDBOX_ACCOUNT;
  void TASK_GID;
  return null;
}