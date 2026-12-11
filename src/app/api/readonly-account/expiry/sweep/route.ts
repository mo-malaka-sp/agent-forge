import { withFeatureTenant } from "@/lib/isc/feature-tenant";
import { isAuthUserActivated, loadExpiryTaskContext } from "@/lib/readonly-account/asana";
import { sweepTestDriveExpiries } from "@/lib/readonly-account/expiry";
import { sweepUnactivatedOtpAccounts } from "@/lib/readonly-account/reset-otp";
import { workerAuthorized } from "@/lib/saf-poc/agent-condition";
import { safError, safJson } from "@/lib/saf-poc/http";
import { getSafPocStore } from "@/lib/saf-poc/storage";

export const runtime = "nodejs";

// Called by the scheduler. Sends the 10-business-day prompt for each due Test Drive request,
// and checks active accounts past the OTP delay to offer Reset OTP if the customer has not logged in.
async function POSTUnscoped(request: Request) {
  if (!workerAuthorized(request.headers.get("x-agentforge-worker"))) {
    return safJson({ error: "Unauthorized." }, 401);
  }
  const store = getSafPocStore();
  const [expiryResult, otpResult] = await Promise.allSettled([
    sweepTestDriveExpiries(store, {
      loadTaskContext: (taskGid) => loadExpiryTaskContext(taskGid),
    }),
    sweepUnactivatedOtpAccounts(store, {
      checkActivated: (account) => isAuthUserActivated(account.identityId),
      loadTaskContext: (taskGid) => loadExpiryTaskContext(taskGid),
    }),
  ]);
  if (expiryResult.status === "rejected" && otpResult.status === "rejected") {
    return safError(expiryResult.reason);
  }
  return safJson({
    expiry:
      expiryResult.status === "fulfilled"
        ? expiryResult.value
        : { error: expiryResult.reason instanceof Error ? expiryResult.reason.message : "unknown_error" },
    otp:
      otpResult.status === "fulfilled"
        ? otpResult.value
        : { error: otpResult.reason instanceof Error ? otpResult.reason.message : "unknown_error" },
  });
}

export const POST = withFeatureTenant("test-drive", POSTUnscoped);
