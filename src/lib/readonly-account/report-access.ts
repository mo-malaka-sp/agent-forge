import { adminUsername } from "@/lib/auth/credentials";

export function reportUsernames(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.READONLY_REPORT_USERNAMES?.trim();
  if (!raw) {
    return [adminUsername()];
  }
  const names = raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  return names.length > 0 ? names : [adminUsername()];
}

export function canViewAdoptionReport(sessionUsername: string | null, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!sessionUsername) {
    return false;
  }
  return reportUsernames(env).includes(sessionUsername);
}

/** Operator report: any signed-in AgentForge user. */
export function canViewOperatorReport(sessionUsername: string | null): boolean {
  return Boolean(sessionUsername);
}