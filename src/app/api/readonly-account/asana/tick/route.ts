import { withFeatureTenant } from "@/lib/isc/feature-tenant";
import { finishPendingAsanaAccounts } from "@/lib/readonly-account/asana";
import { workerAuthorized } from "@/lib/saf-poc/agent-condition";
import { safError, safJson } from "@/lib/saf-poc/http";

export const runtime = "nodejs";

async function POSTUnscoped(request: Request) {
  if (!workerAuthorized(request.headers.get("x-agentforge-worker"))) {
    return safJson({ error: "Unauthorized." }, 401);
  }
  try {
    // The same full pass the desk page runs: finish tracked jobs, pick up tasks in Evaluation
    // that have no saved job, then advance everything. No browser needs to be open.
    return safJson({ jobs: await finishPendingAsanaAccounts() });
  } catch (error) {
    return safError(error);
  }
}

export const POST = withFeatureTenant("test-drive", POSTUnscoped);
