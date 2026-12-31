import { withFeatureTenant } from "@/lib/isc/feature-tenant";
import { z } from "zod";

import {
  loadReportSandboxExclusions,
  saveReportSandboxExclusions,
} from "@/lib/readonly-account/report-exclusions";
import { safError, safJson } from "@/lib/saf-poc/http";
import { getSafPocStore } from "@/lib/saf-poc/storage";

export const runtime = "nodejs";

const bodySchema = z.object({
  sandboxes: z.array(z.string()).max(500),
});

async function GETUnscoped() {
  try {
    const store = getSafPocStore();
    const exclusions = await loadReportSandboxExclusions(store);
    return safJson(exclusions);
  } catch (error) {
    return safError(error);
  }
}

async function POSTUnscoped(request: Request) {
  try {
    const input = bodySchema.parse(await request.json());
    const store = getSafPocStore();
    const saved = await saveReportSandboxExclusions(store, input.sandboxes);
    return safJson(saved);
  } catch (error) {
    return safError(error);
  }
}

export const GET = withFeatureTenant("test-drive", GETUnscoped);
export const POST = withFeatureTenant("test-drive", POSTUnscoped);