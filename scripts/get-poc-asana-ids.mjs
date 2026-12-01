#!/usr/bin/env node
/**
 * Read-only helper: prints the Asana IDs needed for the Power Automate guide.
 *
 *   ASANA_ACCESS_TOKEN=... node scripts/get-poc-asana-ids.mjs
 *
 * Optional: ASANA_PROJECT_NAME (default "POC Gateway - Request Management").
 * Prints the project GID, each section name and GID, and the Product dropdown options.
 * Makes GET requests only. Never prints the token.
 */

const token = process.env.ASANA_ACCESS_TOKEN;
const projectName = process.env.ASANA_PROJECT_NAME || "POC Gateway - Request Management";
const base = "https://app.asana.com/api/1.0";

if (!token) {
  console.error("Set ASANA_ACCESS_TOKEN (a token for a member of the project) and run again.");
  process.exit(1);
}

async function get(path) {
  const response = await fetch(`${base}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error(`Asana GET ${path.split("?")[0]} failed with HTTP ${response.status}`);
  }
  return response.json();
}

async function getAll(path) {
  const items = [];
  let offset = "";
  do {
    const joiner = path.includes("?") ? "&" : "?";
    const page = await get(`${path}${joiner}limit=100${offset ? `&offset=${encodeURIComponent(offset)}` : ""}`);
    items.push(...(page.data || []));
    offset = page.next_page?.offset || "";
  } while (offset);
  return items;
}

async function main() {
  const workspaces = await getAll("/workspaces?opt_fields=name");
  let project = null;

  for (const workspace of workspaces) {
    const projects = await getAll(`/projects?workspace=${workspace.gid}&archived=false&opt_fields=name`);
    const match = projects.find((p) => p.name.trim().toLowerCase() === projectName.trim().toLowerCase());
    if (match) {
      project = { ...match, workspace: workspace.name };
      break;
    }
  }

  if (!project) {
    console.error(`No project named "${projectName}" found for this token. Check the name and that the token owner is a member.`);
    process.exit(2);
  }

  console.log(`Project: ${project.name}`);
  console.log(`  GID: ${project.gid}`);
  console.log(`  Workspace: ${project.workspace}`);

  const sections = await getAll(`/projects/${project.gid}/sections?opt_fields=name`);
  console.log("\nSections:");
  for (const section of sections) {
    console.log(`  ${section.name}: ${section.gid}`);
  }

  const settings = await getAll(
    `/projects/${project.gid}/custom_field_settings?opt_fields=custom_field.name,custom_field.resource_subtype,custom_field.enum_options.name,custom_field.enum_options.enabled`
  );
  const product = settings.map((s) => s.custom_field).find((f) => f?.name?.trim().toLowerCase() === "product");

  console.log("\nProduct dropdown options:");
  if (!product?.enum_options) {
    console.log("  No Product dropdown found on this project.");
  } else {
    for (const option of product.enum_options) {
      console.log(`  ${option.name}${option.enabled === false ? " (disabled)" : ""}`);
    }
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(3);
});
