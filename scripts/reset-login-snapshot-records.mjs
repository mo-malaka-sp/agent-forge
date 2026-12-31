#!/usr/bin/env node
/**
 * Lists READONLY_LOGIN# records for explicit Asana task IDs, then deletes them after confirmation.
 * Usage: node scripts/reset-login-snapshot-records.mjs --task 1234567890123 [--yes]
 */
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";

const PARTITION = "SAF_POC";
const PREFIX = "READONLY_LOGIN#";

function parseArgs(argv) {
  const tasks = [];
  let yes = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--yes") {
      yes = true;
    } else if (arg === "--task" && argv[index + 1]) {
      tasks.push(argv[index + 1].trim());
      index += 1;
    }
  }
  return { tasks: [...new Set(tasks)], yes };
}

async function main() {
  const { tasks, yes } = parseArgs(process.argv.slice(2));
  if (tasks.length === 0) {
    console.error("Pass at least one --task <gid>.");
    process.exit(1);
  }
  for (const task of tasks) {
    if (!/^[0-9]{5,20}$/.test(task)) {
      console.error(`Invalid task id: ${task}`);
      process.exit(1);
    }
  }
  const tableName = process.env.SAF_POC_TABLE_NAME?.trim();
  if (!tableName) {
    console.error("Set SAF_POC_TABLE_NAME.");
    process.exit(1);
  }
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const keys = [];
  for (const taskGid of tasks) {
    const response = await client.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
        ExpressionAttributeValues: { ":pk": PARTITION, ":prefix": `${PREFIX}${taskGid}#` },
      }),
    );
    for (const item of response.Items ?? []) {
      keys.push(String(item.sk));
    }
  }
  if (keys.length === 0) {
    console.log("No login snapshot records found for those task IDs.");
    return;
  }
  console.log("Records to delete:");
  for (const key of keys) {
    console.log(`  ${key}`);
  }
  if (!yes) {
    const rl = readline.createInterface({ input, output });
    const answer = await rl.question("Delete these records? Type yes: ");
    rl.close();
    if (answer.trim().toLowerCase() !== "yes") {
      console.log("Cancelled.");
      return;
    }
  }
  for (const key of keys) {
    await client.send(new DeleteCommand({ TableName: tableName, Key: { pk: PARTITION, sk: key } }));
  }
  console.log(`Deleted ${keys.length} record(s).`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});