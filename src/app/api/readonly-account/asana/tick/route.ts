import { withFeatureTenant } from "@/lib/isc/feature-tenant";
import { sailPointClientForDesk } from "@/lib/readonly-account/asana-desk";
import { updateAdminAccountMessage } from "@/lib/readonly-account/admin-channel";
import {
  finishPendingAsanaAccounts,
  loadExpiryTaskContext,
  refreshResetOtpDm,
  resetOtpStateFor,
} from "@/lib/readonly-account/asana";
import { advanceTestDriveCampaigns } from "@/lib/readonly-account/certification";
import { expiryKey, finishTestDriveAnswers, type ExpiryRecord } from "@/lib/readonly-account/expiry";
import {
  closeLoginRecordsAfterDeprovision,
  loginSnapshotEnabled,
  runLoginSnapshotBatch,
  snapshotBeforeDeprovision,
} from "@/lib/readonly-account/login-snapshot";
import { processResetRequests, type ResetDelivery } from "@/lib/readonly-account/reset-otp";
import { baseUrlFromRequest, runScheduledAdoptionReportIfDue } from "@/lib/readonly-account/report-tick";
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
  // Deprovision runs before certification. Both write the same expiry record and refresh the admin
  // channel card; running them in parallel let certification overwrite removedAt and strip the
  // deprovision confirmation from Slack.
  const store = getSafPocStore();
  let expiry: Awaited<ReturnType<typeof finishTestDriveAnswers>> | { error: string };
  try {
    expiry = await finishTestDriveAnswers(store, {
      loadTaskContext: (taskGid) => loadExpiryTaskContext(taskGid),
      deprovision: async (entry, opts) => {
        const client = sailPointClientForDesk();
        if (loginSnapshotEnabled() && opts?.taskGid && !opts.checkOnly) {
          await snapshotBeforeDeprovision(store, {
            taskGid: opts.taskGid,
            account: entry,
            extensionCount: opts.extensionCount ?? 0,
            client,
          });
        }
        const outcome = await removeTestDriveAccount(client, {
          identityId: entry.identityId,
          accountName: entry.signInName || entry.account,
        }, { checkOnly: opts?.checkOnly });
        if (
          loginSnapshotEnabled() &&
          opts?.taskGid &&
          !opts.checkOnly &&
          (outcome === "removed" || outcome === "not-found")
        ) {
          await closeLoginRecordsAfterDeprovision(store, {
            taskGid: opts.taskGid,
            account: entry,
            endReason: opts.endReason ?? "unknown",
          });
        }
        return outcome;
      },
      reply: replyToResponseUrl,
      notifyRequester: sendRequesterMessage,
      // An admin or system answer updates the admin channel message, with the names read from Asana.
      adminReply: async (taskGid, result) => {
        const context = await loadExpiryTaskContext(taskGid).catch(() => null);
        await updateAdminAccountMessage(store, taskGid, { context, status: result.message });
      },
    });
  } catch (error) {
    expiry = { error: error instanceof Error ? error.message : "unknown_error" };
  }
  const [jobsResult, resetResult, certResult] = await Promise.allSettled([
    finishPendingAsanaAccounts(),
    processResetRequests(store, {
      inspect: (input) => resetOtpStateFor(input),
      refresh: (input) => refreshResetOtpDm(input),
      loadTaskContext: (taskGid) => loadExpiryTaskContext(taskGid),
      deliver: deliverResetMessage,
    }),
    advanceTestDriveCampaigns(store, sailPointClientForDesk()).then(async (result) => {
      for (const taskGid of result.updated) {
        const record = await store.get<ExpiryRecord>(expiryKey(taskGid));
        if (record?.removedAt) {
          continue;
        }
        const context = await loadExpiryTaskContext(taskGid).catch(() => null);
        await updateAdminAccountMessage(store, taskGid, { context }).catch(() => undefined);
      }
      return result;
    }),
  ]);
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
  let loginSnapshot: Awaited<ReturnType<typeof runLoginSnapshotBatch>> | { skipped: true } = { skipped: true };
  const scheduledReport = await runScheduledAdoptionReportIfDue(store, {
    baseUrl: baseUrlFromRequest(request.headers),
  }).catch((error) => ({
    ran: false,
    error: error instanceof Error ? error.message : "unknown_error",
  }));
  if (loginSnapshotEnabled() && !scheduledReport.ran) {
    loginSnapshot = await runLoginSnapshotBatch(store).catch((error) => ({
      checked: 0,
      failed: 1,
      rateLimited: false,
      remaining: 0,
      error: error instanceof Error ? error.message : "unknown_error",
    }));
  }
  return safJson({ expiry, jobs: jobsResult.value, reset, certifications, loginSnapshot, scheduledReport });
}

export const POST = withFeatureTenant("test-drive", POSTUnscoped);
