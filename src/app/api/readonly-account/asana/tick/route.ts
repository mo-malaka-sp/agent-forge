import { withFeatureTenant } from "@/lib/isc/feature-tenant";
import { sailPointClientForDesk } from "@/lib/readonly-account/asana-desk";
import { finishPendingAsanaAccounts } from "@/lib/readonly-account/asana";
import { finishTestDriveAnswers } from "@/lib/readonly-account/expiry";
import { replyToResponseUrl } from "@/lib/readonly-account/slack-dm";
import { removeTestDriveAccount } from "@/lib/readonly-account/tenant";
import { workerAuthorized } from "@/lib/saf-poc/agent-condition";
import { safError, safJson } from "@/lib/saf-poc/http";
import { getSafPocStore } from "@/lib/saf-poc/storage";

export const runtime = "nodejs";

async function POSTUnscoped(request: Request) {
  if (!workerAuthorized(request.headers.get("x-agentforge-worker"))) {
    return safJson({ error: "Unauthorized." }, 401);
  }
  // Saved expiry answers go first: they are short, and the requester is waiting on them.
  let expiry: unknown;
  try {
    expiry = await finishTestDriveAnswers(getSafPocStore(), {
      deprovision: (entry) =>
        removeTestDriveAccount(sailPointClientForDesk(), {
          identityId: entry.identityId,
          accountName: entry.signInName || entry.account,
        }),
      reply: replyToResponseUrl,
    });
  } catch (error) {
    expiry = { error: error instanceof Error ? error.message : "unknown_error" };
  }
  try {
    // The same full pass the desk page runs: finish tracked jobs, pick up tasks in Evaluation
    // that have no saved job, then advance everything. No browser needs to be open.
    return safJson({ expiry, jobs: await finishPendingAsanaAccounts() });
  } catch (error) {
    return safError(error);
  }
}

export const POST = withFeatureTenant("test-drive", POSTUnscoped);
