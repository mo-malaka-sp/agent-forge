import fs from "node:fs";
import path from "node:path";

export type CompanyAliasEntry = { canonical: string; matches: string[] };

let cached: CompanyAliasEntry[] | null = null;

function defaultAliasesPath(): string {
  return path.join(process.cwd(), "config/readonly-account/company-aliases.json");
}

export function loadCompanyAliases(filePath = defaultAliasesPath()): CompanyAliasEntry[] {
  if (!fs.existsSync(filePath)) {
    return [];
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { aliases?: CompanyAliasEntry[] };
  return (parsed.aliases ?? []).filter(
    (entry) => typeof entry.canonical === "string" && Array.isArray(entry.matches),
  );
}

export function companyAliasesForReport(): CompanyAliasEntry[] {
  if (cached) {
    return cached;
  }
  cached = loadCompanyAliases();
  return cached;
}

export function resetCompanyAliasesCacheForTests(): void {
  cached = null;
}

function normalizeCompanyName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[.,]/g, "")
    .replace(/\s+/g, " ");
}

export function canonicalCompanyKey(rawName: string, aliases: CompanyAliasEntry[] = companyAliasesForReport()): string {
  const normalized = normalizeCompanyName(rawName);
  if (!normalized) {
    return "";
  }
  for (const entry of aliases) {
    const canonical = normalizeCompanyName(entry.canonical);
    const variants = [canonical, ...entry.matches.map((match) => normalizeCompanyName(match))];
    if (variants.includes(normalized)) {
      return canonical;
    }
  }
  return normalized;
}