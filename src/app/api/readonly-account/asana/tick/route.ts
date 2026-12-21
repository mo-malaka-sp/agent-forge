import { withFeatureTenant } from "@/lib/isc/feature-tenant";
import { sailPointClientForDesk } from "@/lib/readonly-account/asana-desk";
import { updateAdminAccountMessage } from "@/lib/readonly-account/admin-channel";
import {
  finishPendingAsanaAccounts,
  loadExpiryTaskContext,
  refreshResetOtpDm,
  resetOtpStateFor,
} from "@/lib/readonly-account/asana";
import { advanceTestDriveCampaigns, stopMachineCampaign } from "@/lib/readonly-account/certification";
import { finishTestDriveAnswers } from "@/lib/readonly-account/expiry";
import { processResetRequests, type ResetDelivery } from "@/lib/readonly-account/reset-otp";
import { replyToResponseUrl, sendRequesterMessage } from "@/lib/readonly-account/slack-dm";
import { removeTestDriveAccount } from "@/lib/readonly-account/tenant";
import { workerAuthorized } from "@/lib/saf-poc/agent-condition";
import { safError, safJson } from "@/lib/saf-poc/http";
import { getSafPocStore } from "@/lib/saf-poc/storage";

export const runtime = "nodejs";

// Shows a Reset OTP result. Slack's response_url replaces the follow-up while it is still accepted
// (30 minutes after the click). After that, the result is posted as a new DM.
const RESPONSE_URL_LIFETIME_MS = 30 * 60 * 1000;
const deliverResetMessage: ResetDelivery = async ({ slackUserId, requestedAt, responseUrl, message }) => {
  const fresh = Boolean(responseUrl) && Date.now() - Date.parse(requestedAt) < RESPONSE_URL_LIFETIME_MS;
  if (fresh) {
    await replyToResponseUrl(responseUrl, message, true);
    return;
  }
  await sendRequesterMessage(slackUserId, message);
};

async function POSTUnscoped(request: Request) {
  if (!workerAuthorized(request.headers.get("x-agentforge-worker"))) {
    return safJson({ error: "Unauthorized." }, 401);
  }
  // Run the expiry pass and the Asana pass independently so a slow deprovision never blocks
  // Asana provisioning, and cap deprovisions per tick.
  const store = getSafPocStore();
  const [expiryResult, jobsResult, resetResult, certResult] = await Promise.allSettled([
    finishTestDriveAnswers(store, {
      loadTaskContext: (taskGid) => loadExpiryTaskContext(taskGid),
      deprovision: async (entry, opts) => {
        if (!opts?.checkOnly) {
          await stopMachineCampaign(sailPointClientForDesk(), entry).catch((error) => {
            console.error(
              JSON.stringify({
                timestamp: new Date().toISOString(),
                kind: "cert-campaign-stop",
                account: entry.account,
                error: error instanceof Error ? error.message : "unknown_error",
              }),
            );
          });
        }
        return removeTestDriveAccount(
          sailPointClientForDesk(),
          {
            identityId: entry.identityId,
            accountName: entry.signInName || entry.account,
          },
          { checkOnly: opts?.checkOnly },
        );
      },
      reply: replyToResponseUrl,
      notifyRequester: sendRequesterMessage,
      // An admin or system answer updates the admin channel message, with the names read from Asana.
      adminReply: async (taskGid, result) => {
        const context = await loadExpiryTaskContext(taskGid).catch(() => null);
        await updateAdminAccountMessage(getSafPocStore(), taskGid, { context, status: result.message });
      },
    }),
    finishPendingAsanaAccounts(),
    processResetRequests(store, {
      inspect: (input) => resetOtpStateFor(input),
      refresh: (input) => refreshResetOtpDm(input),
      loadTaskContext: (taskGid) => loadExpiryTaskContext(taskGid),
      deliver: deliverResetMessage,
    }),
    advanceTestDriveCampaigns(store, sailPointClientForDesk()).then(async (result) => {
      for (const taskGid of result.updated) {
        const context = await loadExpiryTaskContext(taskGid).catch(() => null);
        await updateAdminAccountMessage(store, taskGid, { context }).catch(() => undefined);
      }
      return result;
    }),
  ]);
  const expiry =
    expiryResult.status === "fulfilled"
      ? expiryResult.value
      : { error: expiryResult.reason instanceof Error ? expiryResult.reason.message : "unknown_error" };
  if (jobsResult.status === "rejected") {
    return safError(jobsResult.reason);
  }
  const reset =
    resetResult.status === "fulfilled"
      ? resetResult.value
      : { error: resetResult.reason instanceof Error ? resetResult.reason.message : "unknown_error" };
  const certifications =
    certResult.status === "fulfilled"
      ? certResult.value
      : { error: certResult.reason instanceof Error ? certResult.reason.message : "unknown_error" };
  return safJson({ expiry, jobs: jobsResult.value, reset, certifications });
}

export const POST = withFeatureTenant("test-drive", POSTUnscoped);
