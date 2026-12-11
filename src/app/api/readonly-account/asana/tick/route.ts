import { withFeatureTenant } from "@/lib/isc/feature-tenant";
import { sailPointClientForDesk } from "@/lib/readonly-account/asana-desk";
import { updateAdminAccountMessage } from "@/lib/readonly-account/admin-channel";
import { finishPendingAsanaAccounts, loadExpiryTaskContext } from "@/lib/readonly-account/asana";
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
  // Run the expiry pass and the Asana pass independently so a slow deprovision never blocks
  // Asana provisioning, and cap deprovisions per tick.
  const [expiryResult, jobsResult] = await Promise.allSettled([
    finishTestDriveAnswers(getSafPocStore(), {
      loadTaskContext: (taskGid) => loadExpiryTaskContext(taskGid),
      deprovision: (entry, opts) =>
        removeTestDriveAccount(
          sailPointClientForDesk(),
          {
            identityId: entry.identityId,
            accountName: entry.signInName || entry.account,
          },
          { checkOnly: opts?.checkOnly },
        ),
      reply: replyToResponseUrl,
      // An admin's answer updates the admin channel message, with the names read from Asana.
      adminReply: async (taskGid, result) => {
        const context = await loadExpiryTaskContext(taskGid).catch(() => null);
        await updateAdminAccountMessage(getSafPocStore(), taskGid, { context, status: result.message });
      },
    }),
    finishPendingAsanaAccounts(),
  ]);
  const expiry =
    expiryResult.status === "fulfilled"
      ? expiryResult.value
      : { error: expiryResult.reason instanceof Error ? expiryResult.reason.message : "unknown_error" };
  if (jobsResult.status === "rejected") {
    return safError(jobsResult.reason);
  }
  return safJson({ expiry, jobs: jobsResult.value });
}

export const POST = withFeatureTenant("test-drive", POSTUnscoped);
