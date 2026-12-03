import { execFileSync } from "node:child_process";

const stackName = process.env.SAF_POC_STACK_NAME || "agentforge-saf-poc";
const tableName = process.env.SAF_POC_TABLE_NAME || "agentforge-saf-poc";
const roleName = process.env.AMPLIFY_COMPUTE_ROLE_NAME || "";
const workerCallbackUrl = process.env.SAF_POC_WORKER_CALLBACK_URL || "";
const workerToken = process.env.SAF_POC_WORKER_TOKEN || "";
// Optional. Leave unset for the daily default. Set to "rate(1 minute)" only while testing short expiries.
const expirySweepSchedule = process.env.SAF_POC_EXPIRY_SWEEP_SCHEDULE || "cron(0 9 * * ? *)";

execFileSync(
  "aws",
  [
    "cloudformation",
    "deploy",
    "--stack-name",
    stackName,
    "--template-file",
    "infra/saf-poc-dynamodb.yaml",
    "--capabilities",
    "CAPABILITY_NAMED_IAM",
    "--parameter-overrides",
    `TableName=${tableName}`,
    `AmplifyComputeRoleName=${roleName}`,
    `WorkerCallbackUrl=${workerCallbackUrl}`,
    `WorkerToken=${workerToken}`,
    `ExpirySweepSchedule=${expirySweepSchedule}`,
  ],
  { stdio: "inherit" },
);

console.log(`Set SAF_POC_TABLE_NAME=${tableName} and the worker token in Amplify, then redeploy.`);
