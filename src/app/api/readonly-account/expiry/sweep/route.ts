import { withFeatureTenant } from "@/lib/isc/feature-tenant";
import { loadExpiryTaskContext } from "@/lib/readonly-account/asana";
import { sweepTestDriveExpiries } from "@/lib/readonly-account/expiry";
import { workerAuthorized } from "@/lib/saf-poc/agent-condition";
import { safError, safJson } from "@/lib/saf-poc/http";
import { getSafPocStore } from "@/lib/saf-poc/storage";

export const runtime = "nodejs";

// Called once a day by the scheduler. Sends the 10-business-day prompt for each due
// Test Drive request, and repeats it daily until the requester answers.
async function POSTUnscoped(request: Request) {
  if (!workerAuthorized(request.headers.get("x-agentforge-worker"))) {
    return safJson({ error: "Unauthorized." }, 401);
  }
  try {
    return safJson({
      expiry: await sweepTestDriveExpiries(getSafPocStore(), {
        loadTaskContext: (taskGid) => loadExpiryTaskContext(taskGid),
      }),
    });
  } catch (error) {
    return safError(error);
  }
}

export const POST = withFeatureTenant("test-drive", POSTUnscoped);
