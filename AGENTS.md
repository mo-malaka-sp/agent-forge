<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# AgentForge

## Purpose
Internal SailPoint app for sales engineers and demo operators. It creates synthetic AI agents and supports identity governance demos. Not for production workloads. See README.md and CONNECTOR_SETUP.md for features and setup.

## Mock and live
- Agents created here are synthetic.
- ISC, AWS, DynamoDB, Bedrock, Slack, Asana and webhook calls may reach real systems. Treat them as live unless the code or configuration proves otherwise.
- Do not call live systems, provision, send messages or run `npm run db:reset` without explicit approval.

## Stack
Next.js 16, React 19, strict TypeScript, Tailwind 4, Zod 4. Deployed on AWS Amplify. Import from `src` with `@/`.

## Commands
- Install: `npm ci`
- Run: `npm run dev` (http://127.0.0.1:3000)
- Test: `npm test`
- Lint: `npm run lint` (has existing errors; do not add new ones)
- Build: `npm run build`

## Where things live
- Pages and API routes: `src/app`
- Domain logic: `src/lib/<domain>`
- Input validation: `src/lib/validation`
- API responses: `src/lib/api/response.ts`
- Session gate and public routes: `src/middleware.ts`
- Agent storage: `src/lib/db/store.ts`
- Tenant and SAF storage: `src/lib/saf-poc/storage.ts`
- Tests: `test/<domain>`

## Change rules
- Keep route handlers thin and put logic in `src/lib`. Validate API input with Zod.
- Keep ISC calls and all secrets on the server. Never put secrets, tenant details or customer data in client code, logs, tests, docs or chat.
- Adding a route to `PUBLIC_PATHS` removes the login check. Get approval and verify the caller another way, such as a signature or token.
- New environment variables go in `.env.example` without values, and in `amplify.yml` if needed at runtime.
- New test folders must be added to the `npm test` script.
- Do not assume Drizzle or SQLite is in use.

## Done when
Tests and build pass, no new lint errors, changed behavior was exercised, docs are current, no secrets are in the diff, and limitations are stated. Deployment and pushes need approval.