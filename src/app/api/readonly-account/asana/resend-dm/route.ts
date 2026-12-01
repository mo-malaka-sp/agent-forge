import { withFeatureTenant } from "@/lib/isc/feature-tenant";
import { z } from "zod";

import { resendAsanaDm } from "@/lib/readonly-account/asana";
import { safError, safJson } from "@/lib/saf-poc/http";

export const runtime = "nodejs";

const requestSchema = z.object({
  taskGid: z.string().trim().min(1),
});

// Sends the Slack DM again with a new one-time code. Only for a task that is Implemented.
// Body { "taskGid": "<asana task gid>" }
async function POSTUnscoped(request: Request) {
  try {
    const input = requestSchema.parse(await request.json());
    return safJson(await resendAsanaDm(input.taskGid));
  } catch (error) {
    return safError(error);
  }
}

export const POST = withFeatureTenant("test-drive", POSTUnscoped);
