import type { SafPocConfig } from "@/lib/saf-poc/config";

export const POC_WORKFLOW_NAME = "POC SAF Event Bus Email";
export const POC_DATADOG_WORKFLOW_NAME = "POC SAF Datadog Intake";
export const WORKFLOWS_PATH = "/workflows/v1";
export const WORKFLOW_TRIGGERS_PATH = "/workflow-library/v1/triggers";
export const TRIGGER_SUBSCRIPTIONS_PATH = "/trigger-subscriptions/v1";
const RISK_LEVEL_CHANGE_TRIGGER_ID = "idn:caep-risk-level-change-events";
const RISK_LEVEL_CHANGE_EVENT =
  "https://schemas.openid.net/secevent/caep/event-type/risk-level-change";
const RISK_EVENT =
  `$.trigger.ssfEvent.events['${RISK_LEVEL_CHANGE_EVENT}']`;
export const CAEP_EMAIL_RECIPIENT = "{{$.trigger.ssfEvent.sub_id.email}}";
export const CAEP_EMAIL_SUBJECT =
  `{{${RISK_EVENT}.principal}}: risk {{${RISK_EVENT}.previous_level}} to {{${RISK_EVENT}.current_level}}`;
const RISK_EMAIL_BODY = [
  `<p><strong>{{${RISK_EVENT}.principal}}</strong> had a CAEP risk-level change.</p>`,
  `<p>Identity: {{$.trigger.identityAttributes.name}}<br>`,
  `Email: {{$.trigger.ssfEvent.sub_id.email}}<br>`,
  `Previous level: {{${RISK_EVENT}.previous_level}}<br>`,
  `Current level: {{${RISK_EVENT}.current_level}}<br>`,
  `Reason: {{${RISK_EVENT}.risk_reason}}</p>`,
  "<p>SailPoint correlated the event and started this workflow.</p>",
].join("");

const HTML_BODY = /<(!doctype html|html|head|title)\b/i;

// A tenant behind Cloudflare can answer with a full HTML block page. That page is
// unreadable in an Asana comment, so it is replaced with a one-line explanation.
export function summarizeSailPointBody(body: string): string {
  const text = body.trim();
  if (!HTML_BODY.test(text)) {
    return text;
  }
  const title = (text.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").replace(/\s+/g, " ").trim();
  const quoted = title ? ` ("${title}")` : "";
  if (/cloudflare/i.test(text)) {
    // Cloudflare block pages name the rule that fired (error code) and a Ray ID that
    // identifies the request in Cloudflare's logs. Both are needed to find the cause.
    const code =
      text.match(/cf-error-code[^>]*>\s*(\d{3,4})/i)?.[1] ?? text.match(/\bError\s+(\d{4})\b/)?.[1] ?? "";
    const ray = text.match(/Ray ID:?\s*(?:<[^>]*>\s*)*([0-9a-f]{10,20}(?:-[A-Z]{3})?)/i)?.[1] ?? "";
    const details = [code ? `error ${code}` : "", ray ? `Ray ID ${ray}` : ""].filter(Boolean).join(", ");
    return `Cloudflare blocked the request${quoted}${details ? ` (${details})` : ""}. This is a network block in front of the tenant, not a SailPoint permission error.`;
  }
  return `The tenant answered with a web page instead of an API response${quoted}.`;
}

export class SailPointApiError extends Error {
  readonly status: number;

  constructor(status: number, responseBody: string, request?: string) {
    super(
      `SailPoint API returned HTTP ${status}${request ? ` for ${request}` : ""}. ${summarizeSailPointBody(responseBody)}`.slice(
        0,
        500,
      ),
    );
    this.name = "SailPointApiError";
    this.status = status;
  }
}

export type WorkflowTrigger = {
  id: string;
  name: string;
  type: "EVENT" | "SCHEDULED" | "EXTERNAL";
  supportedLevels?: string[];
};

export type DatadogWorkflowSetup = {
  tenant: string;
  origin: string;
  trigger: WorkflowTrigger;
  workflowId: string;
  workflowName: string;
  enabled: boolean;
  webhookUrl: string;
  created: boolean;
  testExecutionId: string | null;
};

export type WorkflowSetup = {
  tenant: string;
  origin: string;
  trigger: WorkflowTrigger;
  workflowId: string;
  workflowName: string;
  enabled: boolean;
  email: string;
  created: boolean;
  repaired: boolean;
  testExecutionId: string | null;
  subscription: {
    id: string;
    enabled: boolean;
    triggerId: string;
    filter: string;
  } | null;
};

type LibraryTrigger = {
  id?: string;
  name?: string;
  displayName?: string;
  type?: string;
  attributes?: { id?: string; name?: string };
  inputSchema?: unknown;
};

type WorkflowRecord = {
  id?: string;
  name?: string;
  enabled?: boolean;
  definition?: {
    steps?: {
      "Send Email"?: {
        attributes?: {
          subject?: string;
          body?: string;
          recipientEmailList?: string[];
        };
      };
    };
  };
  trigger?: {
    attributes?: { id?: string; "filter.$"?: string };
  };
};

type TriggerSubscriptionRecord = {
  id?: string;
  enabled?: boolean;
  triggerId?: string;
  filter?: string;
  workflowConfig?: { workflowId?: string };
};

type FetchLike = typeof fetch;

export type SailPointSetupConfig = Pick<
  SafPocConfig,
  | "tenant"
  | "apiBase"
  | "clientId"
  | "clientSecret"
  | "ownerId"
  | "ownerName"
  | "triggerName"
  | "notifyEmail"
> & {
  passwordClientId?: string;
  passwordClientSecret?: string;
};

export function identityFromAccessToken(token: string): {
  id: string;
  name: string;
} {
  const payload = token.split(".")[1];
  if (!payload) {
    return { id: "", name: "" };
  }
  try {
    const claims = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    return {
      id: typeof claims.identity_id === "string" ? claims.identity_id : "",
      name:
        typeof claims.user_name === "string"
          ? claims.user_name
          : typeof claims.name === "string"
            ? claims.name
            : "",
    };
  } catch {
    return { id: "", name: "" };
  }
}

function triggerFromLibrary(trigger: LibraryTrigger): WorkflowTrigger | null {
  const id = trigger.attributes?.id || trigger.id || "";
  const name = trigger.name || trigger.displayName || trigger.attributes?.name || id;
  const type =
    trigger.type === "SCHEDULED" || trigger.type === "EXTERNAL"
      ? trigger.type
      : "EVENT";
  if (!id || !name) {
    return null;
  }
  return { id, name, type, supportedLevels: riskLevelsFromSchema(trigger) };
}

export function riskLevelsFromSchema(schema: unknown): string[] {
  const levels = new Set<string>();
  const visit = (value: unknown, path = ""): void => {
    if (Array.isArray(value)) {
      if (/current.?level|previous.?level/i.test(path)) {
        for (const item of value) {
          if (typeof item === "string" && /^(LOW|MEDIUM|HIGH|CRITICAL)$/i.test(item)) {
            levels.add(item.toUpperCase());
          }
        }
      }
      value.forEach((item) => visit(item, path));
      return;
    }
    if (!value || typeof value !== "object") return;
    for (const [childKey, child] of Object.entries(value as Record<string, unknown>)) {
      visit(child, path ? `${path}.${childKey}` : childKey);
    }
  };
  visit(schema);
  return [...levels];
}

function matchesTrigger(trigger: WorkflowTrigger, expected: string): boolean {
  const needle = expected.trim().toLowerCase();
  return (
    trigger.name.toLowerCase() === needle || trigger.id.toLowerCase() === needle
  );
}

export function workflowSettingsStatus(input: {
  workflow: WorkflowRecord | null;
  subscription: { enabled?: boolean; filter?: string } | null;
  notifyEmail: string;
  triggerId: string;
}): "missing" | "repair" | "ready" {
  if (!input.workflow?.id) {
    return "missing";
  }
  const email = input.workflow.definition?.steps?.["Send Email"]?.attributes;
  const triggerFilter = input.workflow.trigger?.attributes?.["filter.$"]?.trim() ?? "";
  const subscriptionFilter = input.subscription?.filter?.trim() ?? "";
  const ready =
    input.workflow.enabled === true &&
    input.workflow.trigger?.attributes?.id === input.triggerId &&
    triggerFilter.length === 0 &&
    email?.subject === CAEP_EMAIL_SUBJECT &&
    email?.body === RISK_EMAIL_BODY &&
    (email.recipientEmailList ?? []).includes(CAEP_EMAIL_RECIPIENT) &&
    input.subscription?.enabled === true &&
    subscriptionFilter.length === 0;
  return ready ? "ready" : "repair";
}

export function buildWorkflowBody(input: {
  ownerId: string;
  ownerName: string;
  email: string;
  trigger: WorkflowTrigger;
}): Record<string, unknown> {
  const owner: Record<string, string> = { type: "IDENTITY", id: input.ownerId };
  if (input.ownerName) {
    owner.name = input.ownerName;
  }
  return {
    name: POC_WORKFLOW_NAME,
    owner,
    description:
      "Sends the POC verification email when the configured trigger fires.",
    enabled: false,
    definition: {
      start: "Send Email",
      steps: {
        "Send Email": {
          actionId: "sp:send-email",
          versionNumber: 2,
          attributes: {
            recipientEmailList: [CAEP_EMAIL_RECIPIENT],
            subject: CAEP_EMAIL_SUBJECT,
            body: RISK_EMAIL_BODY,
            context: {},
          },
          nextStep: "success",
          type: "action",
        },
        success: { type: "success" },
      },
    },
    trigger: {
      type: input.trigger.type,
      attributes: {
        id: input.trigger.id,
      },
    },
  };
}

export function buildWorkflowTestInput(
  trigger: WorkflowTrigger,
  email: string,
): Record<string, unknown> {
  if (
    trigger.id !== RISK_LEVEL_CHANGE_TRIGGER_ID &&
    trigger.name !== "CAEP Risk Level Change Events"
  ) {
    return {};
  }
  return {
    pk: `poc#${email}`,
    correlatedID: { format: "email", value: email },
    identityAttributes: {
      id: "poc-test-identity",
      name: "POC Test",
      alias: email,
      type: null,
      state: "ACTIVE",
      inactive: false,
      protected: false,
      disabled: false,
      correlated: true,
      created: "2026-10-07T00:00:00.000Z",
      modified: "2026-10-07T00:00:00.000Z",
    },
    ssfEvent: {
      iss: "https://agentforge.example/",
      jti: "poc-risk-level-change",
      iat: 1748625243,
      aud: ["https://sp.example.com/caep"],
      txn: "poc-risk-level-change",
      sub_id: { format: "complex", user: { format: "email", email }, email },
      events: {
        [RISK_LEVEL_CHANGE_EVENT]: {
          subject: { format: "email", email },
          current_level: "HIGH",
          previous_level: "LOW",
          event_timestamp: 1615304991,
          principal: "POC Agent",
          risk_reason: "PASSWORD_FOUND_IN_DATA_BREACH",
        },
      },
    },
  };
}

async function readError(response: Response): Promise<string> {
  return (await response.text()).slice(0, 2000);
}

// A retired or paused tenant redirects every API call to a web page, for example
// https://maintenance.identitynow-demo.com/. fetch follows the redirect and gets
// HTML with status 200, which would otherwise surface as a raw JSON parser error.
function assertNotRedirected(response: Response, origin: string, label: string): void {
  if (response.redirected) {
    throw new Error(
      `${label} on ${origin} was redirected to ${response.url}. That tenant is not answering API calls (it may be retired or in maintenance). Check SAF_TENANT, SAF_API_BASE, and the tenant saved in AgentForge.`,
    );
  }
}

// A tenant URL that points at the admin web app, or at a host without the API,
// returns an HTML page with status 200. Say so instead of a raw parser error.
function parseSailPointText(text: string, origin: string, label: string): unknown {
  if (text.trimStart().startsWith("<")) {
    throw new Error(
      `${label} returned a web page instead of API data from ${origin}. Check SAF_TENANT, SAF_API_BASE, and the tenant saved in AgentForge.`,
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${label} returned data that is not JSON from ${origin}.`);
  }
}

async function parseSailPointJson(response: Response, origin: string, label: string): Promise<unknown> {
  return parseSailPointText(await response.text(), origin, label);
}

export function createSailPointClient(
  config: SailPointSetupConfig,
  fetchImpl: FetchLike = fetch,
) {
  const origin = config.apiBase;
  let accessToken = "";

  const fetchToken = async (
    scope?: string,
    credentials?: { clientId: string; clientSecret: string },
  ): Promise<string> => {
    const clientId = credentials?.clientId || config.clientId;
    const clientSecret = credentials?.clientSecret || config.clientSecret;
    if (!clientId || !clientSecret) {
      throw new Error(
        "Save the ISC tenant connection, or set SAF_CLIENT_ID and SAF_CLIENT_SECRET.",
      );
    }
    if (!origin) {
      throw new Error("Set SAF_TENANT or save the ISC tenant connection first.");
    }
    const params = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
    });
    if (scope) {
      params.set("scope", scope);
    }
    const response = await fetchImpl(`${origin}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
    });
    assertNotRedirected(response, origin, "POST /oauth/token");
    if (!response.ok) {
      throw new SailPointApiError(response.status, await readError(response), `POST ${origin}/oauth/token`);
    }
    const body = (await parseSailPointJson(response, origin, "POST /oauth/token")) as { access_token?: string };
    if (!body.access_token) {
      throw new Error("SailPoint token response did not include an access token.");
    }
    return body.access_token;
  };

  const authorize = async (): Promise<string> => {
    accessToken = await fetchToken();
    return accessToken;
  };

  const send = async (
    token: string,
    method: string,
    requestPath: string,
    body?: unknown,
    contentType = "application/json",
    extraHeaders?: Record<string, string>,
  ) => {
    const label = `${method} ${requestPath.split("?")[0]}`;
    let response: Awaited<ReturnType<FetchLike>> | null = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      response = await fetchImpl(`${origin}${requestPath}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          ...extraHeaders,
          ...(body === undefined ? {} : { "Content-Type": contentType }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      assertNotRedirected(response, origin, label);
      if (response.status !== 429 || attempt === 2) {
        break;
      }
      const retryAfter = Number(response.headers.get("retry-after"));
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 10_000) : 1_000;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
    if (!response || !response.ok) {
      throw new SailPointApiError(response?.status ?? 0, response ? await readError(response) : "", label);
    }
    if (response.status === 204) {
      return null;
    }
    const text = await response.text();
    return text ? parseSailPointText(text, origin, label) : null;
  };

  const request = async (
    method: string,
    requestPath: string,
    body?: unknown,
    contentType = "application/json",
    extraHeaders?: Record<string, string>,
  ) => {
    if (!accessToken) {
      await authorize();
    }
    return send(accessToken, method, requestPath, body, contentType, extraHeaders);
  };

  const passwordCredentials = () => {
    const clientId = config.passwordClientId?.trim() ?? "";
    const clientSecret = config.passwordClientSecret?.trim() ?? "";
    if (!clientId || !clientSecret || clientId === config.clientId) {
      return null;
    }
    return { clientId, clientSecret };
  };

  const requestWithScope = async (
    scope: string,
    method: string,
    requestPath: string,
    body?: unknown,
    contentType = "application/json",
    extraHeaders?: Record<string, string>,
    credentials?: { clientId: string; clientSecret: string },
  ) => send(await fetchToken(scope, credentials), method, requestPath, body, contentType, extraHeaders);

  const listAll = async <T>(
    requestPath: string,
    extraHeaders?: Record<string, string>,
  ): Promise<T[]> => {
    const records: T[] = [];
    const limit = 250;
    for (let offset = 0; ; offset += limit) {
      const separator = requestPath.includes("?") ? "&" : "?";
      const page = (await request(
        "GET",
        `${requestPath}${separator}limit=${limit}&offset=${offset}`,
        undefined,
        "application/json",
        extraHeaders,
      )) as T[] | { items?: T[] } | null;
      const items = Array.isArray(page)
        ? page
        : page && Array.isArray(page.items)
          ? page.items
          : null;
      if (!items) {
        throw new Error("SailPoint list response was not an array.");
      }
      records.push(...items);
      if (items.length < limit || records.length >= 1000) {
        return records;
      }
    }
  };

  return {
    origin,
    authorize,
    async listTriggers(): Promise<WorkflowTrigger[]> {
      const library = await listAll<LibraryTrigger>(WORKFLOW_TRIGGERS_PATH);
      return library.flatMap((trigger) => {
        const parsed = triggerFromLibrary(trigger);
        return parsed ? [parsed] : [];
      });
    },
    async findWorkflow(name = POC_WORKFLOW_NAME): Promise<WorkflowRecord | null> {
      const workflows = await listAll<WorkflowRecord>(WORKFLOWS_PATH);
      return workflows.find((workflow) => workflow.name === name) ?? null;
    },
    async getWorkflow(id: string): Promise<WorkflowRecord | null> {
      return (await request("GET", `${WORKFLOWS_PATH}/${id}`)) as WorkflowRecord | null;
    },
    async findWorkflowSubscription(
      workflowId: string,
    ): Promise<TriggerSubscriptionRecord | null> {
      try {
        const subscriptions = await listAll<TriggerSubscriptionRecord>(
          TRIGGER_SUBSCRIPTIONS_PATH,
        );
        return (
          subscriptions.find(
            (subscription) => subscription.workflowConfig?.workflowId === workflowId,
          ) ?? null
        );
      } catch (error) {
        if (
          error instanceof SailPointApiError &&
          (error.status === 403 || error.status === 404)
        ) {
          return null;
        }
        throw error;
      }
    },
    async     listRecords(
      requestPath: string,
      extraHeaders?: Record<string, string>,
    ): Promise<unknown[]> {
      return listAll<unknown>(requestPath, extraHeaders);
    },
    request,
    requestWithScope,
    passwordCredentials,
  };
}

export async function setupTest1(
  config: SailPointSetupConfig,
  options: { fetchImpl?: FetchLike; sendTest?: boolean } = {},
): Promise<WorkflowSetup> {
  if (!config.tenant) {
    throw new Error("Set SAF_TENANT or save the ISC tenant connection first.");
  }
  if (!config.notifyEmail) {
    throw new Error(
      "Set SAF_NOTIFY_EMAIL to the inbox that should receive the verification email.",
    );
  }

  const client = createSailPointClient(config, options.fetchImpl);
  const token = await client.authorize();
  const tokenIdentity = identityFromAccessToken(token);
  const ownerId = config.ownerId || tokenIdentity.id;
  const ownerName = config.ownerName || tokenIdentity.name;
  if (!ownerId) {
    throw new Error(
      "Set SAF_OWNER_ID to the admin identity that will own the workflow.",
    );
  }

  const triggers = await client.listTriggers();
  const trigger = triggers.find((candidate) =>
    matchesTrigger(candidate, config.triggerName),
  );
  if (!trigger) {
    const available = triggers.map((candidate) => candidate.name).sort();
    throw new Error(
      `No workflow trigger matches "${config.triggerName}". Available triggers: ${available.join(", ") || "none"}.`,
    );
  }

  const body = buildWorkflowBody({
    ownerId,
    ownerName,
    email: config.notifyEmail,
    trigger,
  });
  const listed = await client.findWorkflow();
  const existing = listed?.id ? await client.getWorkflow(listed.id) : null;
  const existingSubscription = existing?.id
    ? await client.findWorkflowSubscription(existing.id)
    : null;
  const status = workflowSettingsStatus({
    workflow: existing,
    subscription: existingSubscription,
    notifyEmail: config.notifyEmail,
    triggerId: trigger.id,
  });
  let workflowId = existing?.id ?? "";

  if (status === "repair" && existing?.enabled) {
    await client.request(
      "PATCH",
      `${WORKFLOWS_PATH}/${existing.id}`,
      [{ op: "replace", path: "/enabled", value: false }],
      "application/json-patch+json",
    );
  }
  if (status === "repair" && workflowId) {
    await client.request("PUT", `${WORKFLOWS_PATH}/${workflowId}`, body);
  } else if (status === "missing") {
    const createdWorkflow = (await client.request(
      "POST",
      WORKFLOWS_PATH,
      body,
    )) as WorkflowRecord;
    workflowId = createdWorkflow.id ?? "";
  }
  if (!workflowId) {
    throw new Error("SailPoint did not return a workflow id.");
  }

  const setEnabled = (value: boolean) =>
    client.request(
      "PATCH",
      `${WORKFLOWS_PATH}/${workflowId}`,
      [{ op: "replace", path: "/enabled", value }],
      "application/json-patch+json",
    );

  let testExecutionId: string | null = null;
  if (options.sendTest) {
    // SailPoint rejects test runs on an enabled workflow.
    if (status === "ready") {
      await setEnabled(false);
    }
    try {
      const execution = (await client.request(
        "POST",
        `${WORKFLOWS_PATH}/${workflowId}/test`,
        { input: buildWorkflowTestInput(trigger, config.notifyEmail) },
      )) as { workflowExecutionId?: string } | null;
      testExecutionId = execution?.workflowExecutionId ?? null;
    } finally {
      await setEnabled(true);
    }
  } else if (status !== "ready") {
    await setEnabled(true);
  }
  const subscriptionRecord = await client.findWorkflowSubscription(workflowId);

  return {
    tenant: config.tenant,
    origin: client.origin,
    trigger,
    workflowId,
    workflowName: POC_WORKFLOW_NAME,
    enabled: true,
    email: config.notifyEmail,
    created: status === "missing",
    repaired: status === "repair",
    testExecutionId,
    subscription: subscriptionRecord?.id
      ? {
          id: subscriptionRecord.id,
          enabled: Boolean(subscriptionRecord.enabled),
          triggerId: subscriptionRecord.triggerId ?? "",
          filter: subscriptionRecord.filter ?? "",
        }
      : null,
  };
}

export function buildDatadogWebhookPayload(): Record<string, unknown> {
  return {
    eventType: "RiskStateChanged",
    risk: {
      id: "databricks-policy-risk",
      severity: "critical",
      status: "open",
      previousStatus: "low",
      title: "Policy Concierge risk changed",
    },
    identity: {
      id: "sp-agent-policy",
      name: "sp-agent-policy",
      type: "service-principal",
    },
    agent: {
      id: "ka-9ba32b9f-endpoint",
      name: "Policy-Concierge",
    },
  };
}

export function selectExternalTrigger(
  triggers: WorkflowTrigger[],
): WorkflowTrigger | null {
  return (
    triggers.find((trigger) => trigger.type === "EXTERNAL") ??
    triggers.find((trigger) => trigger.name.toLowerCase().includes("external")) ??
    null
  );
}

export function buildDatadogWorkflowBody(input: {
  ownerId: string;
  ownerName: string;
  trigger: WorkflowTrigger;
  webhookUrl: string;
  webhookToken: string;
}): Record<string, unknown> {
  const owner: Record<string, string> = { type: "IDENTITY", id: input.ownerId };
  if (input.ownerName) {
    owner.name = input.ownerName;
  }
  const requestHeaders: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  if (input.webhookToken) {
    requestHeaders["x-saf-webhook-token"] = input.webhookToken;
  }
  return {
    name: POC_DATADOG_WORKFLOW_NAME,
    owner,
    description: "Posts a SAF risk event to the AgentForge Datadog webhook.",
    enabled: false,
    definition: {
      start: "Post Datadog Webhook",
      steps: {
        "Post Datadog Webhook": {
          actionId: "sp:http",
          versionNumber: 2,
          attributes: {
            method: "post",
            url: input.webhookUrl,
            requestContentType: "json",
            requestHeaders,
            jsonRequestBody: buildDatadogWebhookPayload(),
          },
          nextStep: "success",
          type: "action",
        },
        success: { type: "success" },
      },
    },
    trigger: {
      type: input.trigger.type,
      attributes: {
        id: input.trigger.id,
      },
    },
  };
}

export async function setupTest2(
  config: SailPointSetupConfig,
  options: {
    webhookUrl: string;
    webhookToken: string;
    fetchImpl?: FetchLike;
    sendTest?: boolean;
  },
): Promise<DatadogWorkflowSetup> {
  if (!config.tenant) {
    throw new Error("Set SAF_TENANT or save the ISC tenant connection first.");
  }
  const webhookUrl = options.webhookUrl.trim();
  if (!webhookUrl.startsWith("https://")) {
    throw new Error(
      "SailPoint can call the Datadog webhook only at the public HTTPS AgentForge URL.",
    );
  }

  const client = createSailPointClient(config, options.fetchImpl);
  const token = await client.authorize();
  const tokenIdentity = identityFromAccessToken(token);
  const ownerId = config.ownerId || tokenIdentity.id;
  const ownerName = config.ownerName || tokenIdentity.name;
  if (!ownerId) {
    throw new Error(
      "Set SAF_OWNER_ID to the admin identity that will own the workflow.",
    );
  }

  const trigger = selectExternalTrigger(await client.listTriggers());
  if (!trigger) {
    throw new Error(
      "No external workflow trigger is available, so the Datadog workflow cannot be tested.",
    );
  }

  const body = buildDatadogWorkflowBody({
    ownerId,
    ownerName,
    trigger,
    webhookUrl,
    webhookToken: options.webhookToken,
  });
  const existing = await client.findWorkflow(POC_DATADOG_WORKFLOW_NAME);
  let workflowId = existing?.id ?? "";
  const created = !workflowId;

  if (existing?.id && existing.enabled) {
    await client.request(
      "PATCH",
      `${WORKFLOWS_PATH}/${existing.id}`,
      [{ op: "replace", path: "/enabled", value: false }],
      "application/json-patch+json",
    );
  }
  if (workflowId) {
    await client.request("PUT", `${WORKFLOWS_PATH}/${workflowId}`, body);
  } else {
    const createdWorkflow = (await client.request(
      "POST",
      WORKFLOWS_PATH,
      body,
    )) as WorkflowRecord;
    workflowId = createdWorkflow.id ?? "";
  }
  if (!workflowId) {
    throw new Error("SailPoint did not return a workflow id.");
  }

  let testExecutionId: string | null = null;
  if (options.sendTest) {
    const execution = (await client.request(
      "POST",
      `${WORKFLOWS_PATH}/${workflowId}/test`,
      { input: {} },
    )) as { workflowExecutionId?: string } | null;
    testExecutionId = execution?.workflowExecutionId ?? null;
  }

  await client.request(
    "PATCH",
    `${WORKFLOWS_PATH}/${workflowId}`,
    [{ op: "replace", path: "/enabled", value: true }],
    "application/json-patch+json",
  );

  return {
    tenant: config.tenant,
    origin: client.origin,
    trigger,
    workflowId,
    workflowName: POC_DATADOG_WORKFLOW_NAME,
    enabled: true,
    webhookUrl,
    created,
    testExecutionId,
  };
}
