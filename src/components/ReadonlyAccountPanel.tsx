"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { TenantPicker } from "@/components/TenantPicker";
import { WebhookLogList } from "@/components/WebhookLogList";
import type {
  ActivationResult,
  CreateResult,
  SetupResult,
  StepStatus,
} from "@/lib/readonly-account/tenant";

const POLL_INTERVAL_MS = 4000;

type WebhookLogEntry = { at: string; message: string };
type DeskStorage = { storage: "dynamodb" | "local"; storedAt: string };
const MAX_POLLS = 30;

const STATUS_STYLES: Record<StepStatus, string> = {
  found: "text-zinc-600 dark:text-zinc-300",
  ok: "text-emerald-700 dark:text-emerald-300",
  created: "text-emerald-700 dark:text-emerald-300",
  updated: "text-amber-700 dark:text-amber-300",
  pending: "text-zinc-500",
  failed: "text-red-700 dark:text-red-300",
};

async function post<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok && !("steps" in (payload as object))) {
    throw new Error(payload.error ?? `Request failed (${response.status}).`);
  }
  return payload;
}

function DeskField({
  label,
  value,
  onChange,
  type = "text",
  placeholder = "",
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  placeholder?: string;
}) {
  return (
    <label className="block space-y-1 text-xs">
      <span className="text-zinc-500">{label}</span>
      <input
        type={type}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        className="w-full rounded-md border border-zinc-300 bg-white px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-950"
      />
    </label>
  );
}

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function ReadonlyAccountPanel() {
  const [busy, setBusy] = useState<"setup" | "create" | "asana" | null>(null);
  const [desk, setDesk] = useState({
    asanaToken: "",
    asanaTokenSet: false,
    projectName: "Test Drive Requests - Testing",
    triggerStatus: "New request",
    workingStatus: "Evaluation",
    doneStatus: "Implemented",
    declinedStatus: "Declined",
    accountField: "Sandbox account",
    codeField: "Initial password",
    tenantLinkField: "",
    tenantLinkTemplate: "https://{tenant}.identitynow-demo.com",
  });
  const [deskSaved, setDeskSaved] = useState<string | null>(null);
  const [deskStorage, setDeskStorage] = useState<DeskStorage | null>(null);
  const [deskStorageError, setDeskStorageError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [setup, setSetup] = useState<SetupResult | null>(null);
  const [created, setCreated] = useState<CreateResult | null>(null);
  const [activation, setActivation] = useState<ActivationResult | null>(null);
  const [timedOut, setTimedOut] = useState(false);
  const [redirectEmail, setRedirectEmail] = useState("");
  const [webhookLog, setWebhookLog] = useState<WebhookLogEntry[]>([]);
  const [asanaJobs, setAsanaJobs] = useState<
    Array<{ userId: string; detail: string; done: boolean }>
  >([]);
  const [resendTaskGid, setResendTaskGid] = useState("");
  const [resendBusy, setResendBusy] = useState(false);
  const [resendResult, setResendResult] = useState<string | null>(null);
  const [reportFrom, setReportFrom] = useState(() => {
    const now = new Date();
    return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;
  });
  const [reportTo, setReportTo] = useState(() => new Date().toISOString().slice(0, 10));
  const [reportPreview, setReportPreview] = useState("");
  const [reportExcludedSandboxes, setReportExcludedSandboxes] = useState("");
  const [reportExcludedSaved, setReportExcludedSaved] = useState<string | null>(null);
  const [reportExcludedBusy, setReportExcludedBusy] = useState(false);

  async function resendDm() {
    setResendBusy(true);
    setResendResult(null);
    try {
      const result = await post<{ dmSent?: boolean; dmDetail?: string }>(
        "/api/readonly-account/asana/resend-dm",
        { taskGid: resendTaskGid.trim() },
      );
      setResendResult(result.dmDetail ?? "The DM was sent again.");
    } catch (caught) {
      setResendResult(caught instanceof Error ? caught.message : "The DM could not be sent again.");
    } finally {
      setResendBusy(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    async function refreshAsana() {
      try {
        const logResponse = await fetch("/api/readonly-account/asana/webhook/log");
        if (logResponse.ok && !cancelled) {
          const body = (await logResponse.json()) as { entries?: WebhookLogEntry[] };
          setWebhookLog(body.entries ?? []);
        }
      } catch {
        // The log is optional while a delivery is still in flight.
      }
      try {
        const finishResponse = await fetch("/api/readonly-account/asana/finish", { method: "POST" });
        if (finishResponse.ok && !cancelled) {
          const body = (await finishResponse.json()) as {
            jobs?: Array<{ userId: string; detail: string; done: boolean }>;
          };
          setAsanaJobs(body.jobs ?? []);
        }
      } catch {
        // SailPoint may still be creating the identity.
      }
    }
    void fetch("/api/readonly-account/report/exclusions")
      .then((response) => response.json())
      .then((payload: { sandboxes?: string[] }) => {
        if (Array.isArray(payload.sandboxes)) {
          setReportExcludedSandboxes(payload.sandboxes.join("\n"));
        }
      })
      .catch(() => undefined);

    void fetch("/api/readonly-account/asana/desk")
      .then(async (response) => {
        if (cancelled) {
          return;
        }
        const body = (await response.json()) as {
          desk?: typeof desk;
          storage?: DeskStorage;
          storageError?: string;
        };
        if (body.desk && response.ok) {
          setDesk((current) => ({ ...current, ...body.desk, asanaToken: "" }));
        }
        setDeskStorage(body.storage ?? null);
        setDeskStorageError(body.storageError ?? null);
      })
      .catch(() => undefined);
    void refreshAsana();
    const timer = setInterval(() => void refreshAsana(), POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  async function saveReportExclusions() {
    setReportExcludedBusy(true);
    setReportExcludedSaved(null);
    try {
      const sandboxes = reportExcludedSandboxes
        .split(/[\n,]+/)
        .map((value) => value.trim())
        .filter(Boolean);
      const response = await fetch("/api/readonly-account/report/exclusions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sandboxes }),
      });
      const body = (await response.json()) as { sandboxes?: string[]; error?: string };
      if (!response.ok) {
        throw new Error(body.error ?? `Save failed (${response.status}).`);
      }
      setReportExcludedSandboxes((body.sandboxes ?? sandboxes).join("\n"));
      setReportExcludedSaved(`Saved ${body.sandboxes?.length ?? sandboxes.length} excluded sandbox(es).`);
    } catch (error) {
      setReportExcludedSaved(error instanceof Error ? error.message : "Save failed.");
    } finally {
      setReportExcludedBusy(false);
    }
  }

  function missingDeskInputs(): string[] {
    const missing: string[] = [];
    const requireText = (value: string, label: string) => {
      if (!value.trim()) {
        missing.push(label);
      }
    };
    if (!desk.asanaToken.trim() && !desk.asanaTokenSet) {
      missing.push("Asana access token");
    }
    requireText(desk.projectName, "Asana project");
    requireText(desk.tenantLinkField, "Tenant link field");
    requireText(desk.triggerStatus, "Trigger status");
    requireText(desk.workingStatus, "Working status");
    requireText(desk.doneStatus, "Done status");
    requireText(desk.declinedStatus, "Error status");
    requireText(desk.accountField, "Account field");
    requireText(desk.codeField, "Code field");
    if (!desk.tenantLinkTemplate.includes("{tenant}")) {
      missing.push("Tenant link");
    }
    return missing;
  }

  async function saveDesk() {
    const missing = missingDeskInputs();
    if (missing.length > 0) {
      setDeskSaved(null);
      setError(`Enter ${missing.join(", ")} before connecting.`);
      return;
    }
    setBusy("asana");
    setError(null);
    setDeskSaved(null);
    try {
      const saved = await post<{
        desk: { asanaTokenSet: boolean };
        webhook?: { projectName: string };
        webhookError?: string;
        storage?: DeskStorage;
      }>("/api/readonly-account/asana/desk", {
        ...desk,
        asanaToken: desk.asanaToken,
      });
      setDesk((current) => ({
        ...current,
        asanaToken: "",
        asanaTokenSet: saved.desk.asanaTokenSet,
      }));
      setDeskStorage(saved.storage ?? null);
      setDeskStorageError(null);
      setDeskSaved(
        saved.webhookError
          ? `Saved. Webhook was not registered. ${saved.webhookError}`
          : `Watching ${saved.webhook?.projectName ?? desk.projectName}. A New request starts account creation.`,
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Back desk save failed.");
    } finally {
      setBusy(null);
    }
  }

  async function runSetup() {
    setBusy("setup");
    setError(null);
    try {
      setSetup(await post<SetupResult>("/api/readonly-account/setup"));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Setup failed.");
    } finally {
      setBusy(null);
    }
  }

  async function runCreate() {
    setBusy("create");
    setError(null);
    setCreated(null);
    setActivation(null);
    setTimedOut(false);
    try {
      const result = await post<CreateResult>("/api/readonly-account/create", {
        email: redirectEmail.trim(),
      });
      setCreated(result);
      let processed = false;
      let inviteSent = false;
      let inviteError: string | null = null;
      for (let attempt = 0; attempt < MAX_POLLS; attempt += 1) {
        await wait(POLL_INTERVAL_MS);
        const next: ActivationResult = await post<ActivationResult>("/api/readonly-account/activate", {
          ...result.refs,
          userId: result.user.id,
          accountName: result.refs.accountNameIsEmail ? result.user.email : result.user.id,
          taskId: result.taskId,
          redirectEmail: result.emailRedirect ?? "",
          inviteSent,
          inviteError,
          attempt,
          processed,
        });
        processed = next.processed;
        inviteSent = next.inviteSent;
        inviteError = next.inviteError;
        setActivation(next);
        if (next.done) {
          return;
        }
      }
      setTimedOut(true);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Account creation failed.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-4">
      {error ? (
        <p className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
          {error}
        </p>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-2">
        <section className="space-y-3 rounded-md border border-zinc-200 p-4 dark:border-zinc-800">
          <div className="space-y-1">
            <h2 className="text-sm font-medium">1. Set up tenant</h2>
            <p className="text-xs text-zinc-600 dark:text-zinc-400">
              Makes sure the active lifecycle state exists and Helpdesk digit-token reset is on for
              the tenant. It also starts the first machine account campaign, which takes about 12 minutes:
              run it again until that step says ok. Read-only access is granted to each identity when it is
              activated. Safe to run again.
            </p>
          </div>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void runSetup()}
            className="rounded-md border border-zinc-300 px-3 py-1.5 text-xs font-medium disabled:opacity-50 dark:border-zinc-700"
          >
            {busy === "setup" ? "Setting up…" : "Set up tenant"}
          </button>
          {setup ? (
            <ul className="space-y-1 text-xs">
              {setup.steps.map((step) => (
                <li key={`${step.label}-${step.status}`} className="flex flex-wrap gap-x-2">
                  <span className="font-medium">{step.label}</span>
                  <span className={STATUS_STYLES[step.status]}>{step.status}</span>
                  <span className="break-all text-zinc-500">{step.detail}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </section>

        <section className="space-y-3 rounded-md border border-zinc-200 p-4 dark:border-zinc-800">
          <div className="space-y-1">
            <h2 className="text-sm font-medium">2. Create test account</h2>
            <p className="text-xs text-zinc-600 dark:text-zinc-400">
              Adds one unique user, then waits until the identity is active and has the role.
            </p>
          </div>
          <label className="block text-xs">
            <span className="font-medium text-zinc-800 dark:text-zinc-200">
              Send tenant emails to
            </span>
            <input
              type="email"
              value={redirectEmail}
              onChange={(event) => setRedirectEmail(event.target.value)}
              placeholder="you@example.com"
              autoComplete="email"
              disabled={busy !== null}
              className="mt-1 w-full rounded-md border border-zinc-300 bg-white px-3 py-2 font-mono text-xs disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900"
            />
            <span className="mt-1 block text-zinc-500">
              Saves this as the Email Templates test address. Every email from the tenant goes
              there until you switch Email Templates back to Intended Recipients.
            </span>
          </label>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void runCreate()}
            className="rounded-md bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
          >
            {busy === "create" ? "Working…" : "Create test account"}
          </button>
          {created ? (
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
              <dt className="text-zinc-500">Sign-in id</dt>
              <dd className="font-mono">{created.user.id}</dd>
              <dt className="text-zinc-500">Name</dt>
              <dd>{created.user.name}</dd>
              <dt className="text-zinc-500">Email</dt>
              <dd className="break-all font-mono">{created.user.email}</dd>
              <dt className="text-zinc-500">Tenant emails</dt>
              <dd className="break-all font-mono">{created.emailRedirect ?? "unchanged"}</dd>
              <dt className="text-zinc-500">Account task</dt>
              <dd className="break-all font-mono">{created.taskId ?? "not returned"}</dd>
              <dt className="text-zinc-500">Lifecycle</dt>
              <dd>{activation?.lifecycleState ?? "pending"}</dd>
              <dt className="text-zinc-500">IdentityNow account</dt>
              <dd>
                {activation?.accountEnabled == null
                  ? "pending"
                  : activation.accountEnabled
                    ? "enabled"
                    : "disabled"}
              </dd>
              <dt className="text-zinc-500">Read-only access</dt>
              <dd>{activation?.roleAssigned ? "granted" : "not yet"}</dd>
            </dl>
          ) : null}
          {activation ? (
            <p
              className={`text-xs ${activation.done ? "text-emerald-700 dark:text-emerald-300" : "text-zinc-600 dark:text-zinc-400"}`}
            >
              {activation.detail}
            </p>
          ) : null}
          {timedOut ? (
            <p className="text-xs text-amber-700 dark:text-amber-300">
              Still not complete after two minutes. Check the identity in the tenant.
            </p>
          ) : null}
        </section>
      </div>

      <section className="space-y-3 rounded-md border border-zinc-200 p-4 dark:border-zinc-800">
        <div className="space-y-1">
          <h2 className="text-sm font-medium">3. Back desk</h2>
          <p className="text-xs text-zinc-600 dark:text-zinc-400">
            SAF TestDrive Accounts only. When a task status is {desk.triggerStatus}, AgentForge sets it to{" "}
            {desk.workingStatus}, creates a @testmail.identitysoon.com account, and writes the account, reset
            code, and tenant link. Success sets the status to {desk.doneStatus} and Test Drive Status to Done.
            An error sets the status to {desk.declinedStatus} and posts the error on the task. POC Slack replies
            are on{" "}
            <Link href="/poc-tracker" className="underline underline-offset-2">
              SAF POC Tracker
            </Link>
            .
          </p>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <DeskField
            label="Asana access token"
            type="password"
            value={desk.asanaToken}
            placeholder={desk.asanaTokenSet ? "Saved. Enter a new token to replace it." : ""}
            onChange={(asanaToken) => setDesk({ ...desk, asanaToken })}
          />
          <div className="sm:col-span-2">
            <TenantPicker feature="test-drive" label="SailPoint tenant for Test Drive" />
          </div>
          <DeskField
            label="Asana project"
            value={desk.projectName}
            onChange={(projectName) => setDesk({ ...desk, projectName })}
          />
          <DeskField
            label="Tenant link field"
            value={desk.tenantLinkField}
            placeholder="Required. Custom field that receives the tenant URL"
            onChange={(tenantLinkField) => setDesk({ ...desk, tenantLinkField })}
          />
          <DeskField
            label="Trigger status"
            value={desk.triggerStatus}
            onChange={(triggerStatus) => setDesk({ ...desk, triggerStatus })}
          />
          <DeskField
            label="Working status"
            value={desk.workingStatus}
            onChange={(workingStatus) => setDesk({ ...desk, workingStatus })}
          />
          <DeskField
            label="Done status"
            value={desk.doneStatus}
            onChange={(doneStatus) => setDesk({ ...desk, doneStatus })}
          />
          <DeskField
            label="Error status"
            value={desk.declinedStatus}
            onChange={(declinedStatus) => setDesk({ ...desk, declinedStatus })}
          />
          <DeskField
            label="Account field"
            value={desk.accountField}
            onChange={(accountField) => setDesk({ ...desk, accountField })}
          />
          <DeskField
            label="Code field"
            value={desk.codeField}
            onChange={(codeField) => setDesk({ ...desk, codeField })}
          />
          <DeskField
            label="Tenant link"
            value={desk.tenantLinkTemplate}
            onChange={(tenantLinkTemplate) => setDesk({ ...desk, tenantLinkTemplate })}
          />
        </div>
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => void saveDesk()}
          className="rounded-md border border-zinc-300 px-3 py-1.5 text-xs font-medium disabled:opacity-50 dark:border-zinc-700"
        >
          {busy === "asana" ? "Saving…" : "Save and connect"}
        </button>
        {deskSaved ? <p className="text-xs text-emerald-700 dark:text-emerald-300">{deskSaved}</p> : null}
        {deskStorageError ? (
          <p className="text-xs text-red-700 dark:text-red-300">
            The saved back desk could not be read: {deskStorageError}
          </p>
        ) : null}
        {deskStorage?.storage === "dynamodb" ? (
          <p className="text-xs text-zinc-500">
            Saved to DynamoDB table {deskStorage.storedAt}. The desk survives deploys.
          </p>
        ) : null}
        {deskStorage?.storage === "local" ? (
          <p className="text-xs text-amber-700 dark:text-amber-300">
            This server keeps the desk in a local file, which a deploy erases. Set SAF_POC_TABLE_NAME in Amplify and
            redeploy.
          </p>
        ) : null}
        <WebhookLogList
          entries={webhookLog}
          empty="No webhook deliveries yet. This list updates when a task changes in the TestDrive project."
        />
          {asanaJobs.length > 0 ? (
            <ul className="space-y-1 text-xs">
              {asanaJobs.map((job) => (
                <li key={job.userId}>
                  <span className="font-mono">{job.userId}</span> {job.detail}
                </li>
              ))}
            </ul>
          ) : null}
        <div className="space-y-2 rounded-md border border-zinc-200 p-3 dark:border-zinc-800">
          <p className="text-xs text-zinc-600 dark:text-zinc-400">
            Resend the Slack DM when the requester did not get it. This issues a new 60-minute code and updates the
            task. Use the Asana task ID.
          </p>
          <div className="flex gap-2">
            <input
              aria-label="Asana task ID"
              value={resendTaskGid}
              onChange={(event) => setResendTaskGid(event.target.value)}
              placeholder="Asana task ID"
              className="w-48 rounded-md border border-zinc-300 bg-transparent px-2 py-1 text-xs dark:border-zinc-700"
            />
            <button
              type="button"
              disabled={resendBusy || !resendTaskGid.trim()}
              onClick={() => void resendDm()}
              className="rounded-md border border-zinc-300 px-3 py-1 text-xs font-medium disabled:opacity-50 dark:border-zinc-700"
            >
              {resendBusy ? "Sending…" : "Resend Slack DM"}
            </button>
          </div>
          {resendResult ? <p className="text-xs text-zinc-700 dark:text-zinc-300">{resendResult}</p> : null}
        </div>
        <div className="space-y-2 rounded-md border border-zinc-200 p-3 dark:border-zinc-800">
          <p className="text-xs font-medium text-zinc-800 dark:text-zinc-200">Adoption report (company-level)</p>
          <p className="text-xs text-zinc-600 dark:text-zinc-400">
            Leadership rollup (allowlisted users) or operator view (any signed-in Forge user): per sandbox account.
            Excluded sandboxes below are hidden from the operator report only — accounts stay on the tenant.
          </p>
          <label className="block space-y-1 text-xs">
            <span className="text-zinc-500">Excluded sandbox accounts (one per line or comma-separated)</span>
            <textarea
              value={reportExcludedSandboxes}
              onChange={(event) => setReportExcludedSandboxes(event.target.value)}
              placeholder="daring.badger2964&#10;hugo.kim@testmail.identitysoon.com"
              rows={4}
              className="block w-full rounded-md border border-zinc-300 bg-white px-2 py-1.5 font-mono text-xs dark:border-zinc-700 dark:bg-zinc-950"
            />
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={reportExcludedBusy}
              onClick={() => void saveReportExclusions()}
              className="rounded-md border border-zinc-300 px-3 py-1 text-xs font-medium disabled:opacity-50 dark:border-zinc-700"
            >
              {reportExcludedBusy ? "Saving…" : "Save excluded sandboxes"}
            </button>
            {reportExcludedSaved ? (
              <span className="text-xs text-zinc-600 dark:text-zinc-400">{reportExcludedSaved}</span>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-2 text-xs">
            <label className="space-y-1">
              <span className="text-zinc-500">From</span>
              <input
                type="date"
                value={reportFrom}
                onChange={(event) => setReportFrom(event.target.value)}
                className="block rounded-md border border-zinc-300 bg-transparent px-2 py-1 dark:border-zinc-700"
              />
            </label>
            <label className="space-y-1">
              <span className="text-zinc-500">To</span>
              <input
                type="date"
                value={reportTo}
                onChange={(event) => setReportTo(event.target.value)}
                className="block rounded-md border border-zinc-300 bg-transparent px-2 py-1 dark:border-zinc-700"
              />
            </label>
            <label className="min-w-[12rem] flex-1 space-y-1">
              <span className="text-zinc-500">Preview task IDs (optional)</span>
              <input
                value={reportPreview}
                onChange={(event) => setReportPreview(event.target.value)}
                placeholder="1234567890, 1234567891"
                className="block w-full rounded-md border border-zinc-300 bg-transparent px-2 py-1 dark:border-zinc-700"
              />
            </label>
          </div>
          <div className="flex flex-wrap gap-2">
            <a
              href={`/api/readonly-account/report?audience=operator&from=${encodeURIComponent(reportFrom)}&to=${encodeURIComponent(reportTo)}&format=html`}
              className="rounded-md border border-zinc-300 px-3 py-1 text-xs font-medium dark:border-zinc-700"
            >
              Operator report (HTML)
            </a>
            <a
              href={`/api/readonly-account/report?audience=operator&from=${encodeURIComponent(reportFrom)}&to=${encodeURIComponent(reportTo)}&format=csv`}
              className="rounded-md border border-zinc-300 px-3 py-1 text-xs font-medium dark:border-zinc-700"
            >
              Operator CSV
            </a>
            <a
              href={`/api/readonly-account/report?from=${encodeURIComponent(reportFrom)}&to=${encodeURIComponent(reportTo)}&format=html${reportPreview.trim() ? `&preview=${encodeURIComponent(reportPreview.trim())}` : ""}`}
              className="rounded-md border border-zinc-300 px-3 py-1 text-xs font-medium text-zinc-500 dark:border-zinc-700"
            >
              Leadership HTML
            </a>
          </div>
        </div>
      </section>
    </div>
  );
}
