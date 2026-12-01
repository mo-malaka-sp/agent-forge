/**
 * Create the TestDriveUsers source, its account schema, and its identity profile
 * on a SailPoint tenant. Safe to run again: it reuses anything that already exists.
 *
 * Credentials come from the environment, not from this file:
 *
 *   ISC_TENANT=company26548-poc \
 *   ISC_CLIENT_ID=... ISC_CLIENT_SECRET=... \
 *   node scripts/setup-testdrive-source.mjs
 *
 * ISC_DOMAIN defaults to identitynow-demo.com.
 */

const TENANT = process.env.ISC_TENANT?.trim() || "company26548-poc";
const DOMAIN = process.env.ISC_DOMAIN?.trim() || "identitynow-demo.com";
const CLIENT_ID = process.env.ISC_CLIENT_ID?.trim() || "";
const CLIENT_SECRET = process.env.ISC_CLIENT_SECRET?.trim() || "";
const SOURCE_NAME = "TestDriveUsers";
const OWNER_SOURCE = "ISC Admins";
const ACCOUNT_ATTRIBUTES = ["id", "name", "givenName", "familyName", "e-mail", "type", "status", "location"];

if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error("Set ISC_CLIENT_ID and ISC_CLIENT_SECRET in the environment, then run again.");
  process.exit(1);
}

const API = `https://${TENANT}.api.${DOMAIN}`;

const tokenResponse = await fetch(`${API}/oauth/token`, {
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    grant_type: "client_credentials",
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
  }),
});
if (!tokenResponse.ok) {
  console.error(`Token request failed: HTTP ${tokenResponse.status}. Check the client ID, secret, and tenant.`);
  process.exit(1);
}
const { access_token: accessToken } = await tokenResponse.json();
const headers = {
  Authorization: `Bearer ${accessToken}`,
  Accept: "application/json",
  "Content-Type": "application/json",
};

async function call(method, path, body) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // Keep the raw text when the response is not JSON.
  }
  return { status: response.status, body: parsed, text };
}

function fail(message, response) {
  console.error(message);
  if (response) console.error(`HTTP ${response.status}: ${response.text.slice(0, 400)}`);
  process.exit(1);
}

const nameFilter = (name) => `?filters=${encodeURIComponent(`name eq "${name}"`)}`;

// 1. Owner: reuse the owner of an existing source, so the setup does not hard-code tenant ids.
const owner = await call("GET", `/v3/sources${nameFilter(OWNER_SOURCE)}`);
const ownerSource = Array.isArray(owner.body) ? owner.body[0] : null;
if (!ownerSource?.owner?.id) {
  fail(`Could not find an owner: no source named "${OWNER_SOURCE}" with an owner.`, owner);
}
const ownerRef = { type: "IDENTITY", id: ownerSource.owner.id, name: ownerSource.owner.name };
console.log(`owner: ${ownerRef.name} (${ownerRef.id})`);

// 2. Source.
const existing = await call("GET", `/v3/sources${nameFilter(SOURCE_NAME)}`);
let source = Array.isArray(existing.body) ? existing.body.find((item) => item.name === SOURCE_NAME) : null;
if (source) {
  console.log(`source: already exists (${source.id})`);
} else {
  const created = await call("POST", "/v3/sources?provisionAsCsv=true", {
    name: SOURCE_NAME,
    description: "Delimited file source for SAF Test Drive accounts",
    owner: ownerRef,
    connector: "delimited-file-angularsc",
    connectorClass: "sailpoint.connector.delimitedfile.DelimitedFileConnector",
    connectionType: "file",
    connectorAttributes: {
      delimiter: ",",
      hasHeader: true,
      indexColumn: "id",
      indexColumns: ["id"],
      filetransport: "local",
      host: "local",
    },
  });
  if (created.status >= 300) fail("Could not create the source.", created);
  source = created.body;
  console.log(`source: created (${source.id})`);
}

// 3. Account schema: add any Test Drive attributes that are missing.
const schemas = await call("GET", `/v3/sources/${source.id}/schemas`);
if (schemas.status >= 300) fail("Could not read the source schemas.", schemas);
let account = (Array.isArray(schemas.body) ? schemas.body : []).find(
  (item) => String(item.name).toLowerCase() === "account",
);
const attribute = (name) => ({ name, type: "STRING", isMulti: false, isEntitlement: false, isGroup: false });
if (!account) {
  const made = await call("POST", `/v3/sources/${source.id}/schemas`, {
    name: "account",
    nativeObjectType: "User",
    identityAttribute: "id",
    displayAttribute: "name",
    attributes: ACCOUNT_ATTRIBUTES.map(attribute),
  });
  if (made.status >= 300) fail("Could not create the account schema.", made);
  console.log("schema: account created");
} else {
  const have = new Set((account.attributes || []).map((item) => item.name));
  const missing = ACCOUNT_ATTRIBUTES.filter((name) => !have.has(name));
  if (missing.length === 0) {
    console.log("schema: account already has the Test Drive attributes");
  } else {
    const updated = await call("PUT", `/v3/sources/${source.id}/schemas/${account.id}`, {
      ...account,
      attributes: [...(account.attributes || []), ...missing.map(attribute)],
    });
    if (updated.status >= 300) fail(`Could not add ${missing.join(", ")} to the schema.`, updated);
    console.log(`schema: added ${missing.join(", ")}`);
  }
}

// 4. Identity profile authoritative for the source.
const profiles = await call("GET", "/v3/identity-profiles?limit=250");
const profileList = Array.isArray(profiles.body) ? profiles.body : [];
const linked = profileList.find((item) => item.authoritativeSource?.id === source.id);
if (linked) {
  console.log(`identity profile: already exists (${linked.id})`);
} else {
  const transform = (identityAttributeName, attributeName) => ({
    identityAttributeName,
    transformDefinition: {
      type: "accountAttribute",
      attributes: { sourceId: source.id, sourceName: SOURCE_NAME, attributeName },
    },
  });
  const profile = await call("POST", "/v3/identity-profiles", {
    name: SOURCE_NAME,
    description: `Authoritative identity profile for ${SOURCE_NAME}`,
    owner: ownerRef,
    authoritativeSource: { type: "SOURCE", id: source.id, name: SOURCE_NAME },
    identityAttributeConfig: {
      enabled: true,
      attributeTransforms: [
        transform("uid", "id"),
        transform("email", "e-mail"),
        transform("lastname", "familyName"),
        transform("firstname", "givenName"),
        transform("displayName", "name"),
      ],
    },
  });
  if (profile.status >= 300) fail("Could not create the identity profile.", profile);
  console.log(`identity profile: created (${profile.body.id})`);
}

console.log("done. Next: point the app at this tenant, restart the dev server, then click Set up tenant.");
