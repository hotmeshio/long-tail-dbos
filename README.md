# Long Tail for DBOS

## DBOS solves reliability. Long Tail solves uncertainty.

Sooner or later, your workflow waits on something outside its control: a reviewer's approval, a correction, a machine's reply. Call `conditional()` there. The workflow parks, the work lands in the right queue, and the answer comes back as a typed value.

```bash
npm install @hotmeshio/long-tail-dbos @dbos-inc/dbos-sdk
```

```ts
import { DBOS } from '@dbos-inc/dbos-sdk';
import { conditional } from '@hotmeshio/long-tail-dbos';

async function reviewOrderFn(orderId: string) {
  const decision = await conditional<{ approved: boolean }>(`review-${orderId}`, {
    role: 'reviewer',
    type: 'order-review',
    metadata: { orderId },
    timeout: '48h',
  });
  if (!decision) return 'expired-or-cancelled';
  return decision.approved ? 'shipped' : 'rejected';
}

export const reviewOrder = DBOS.registerWorkflow(reviewOrderFn, { name: 'reviewOrder' });
```

A reviewer claims the review in the Long Tail dashboard, fills in the role's form and submits. The workflow resumes with their answer: `false` when it expired, `null` when it was cancelled, the same as on HotMesh.

## What you get

- **Queues by role.** Each wait lands in a role. Members work their queues; admins see everything.
- **Forms.** The role declares the form and its schema, and every submission is validated before it reaches the workflow.
- **Claims.** One person works an item at a time, under a time-boxed claim.
- **Deadlines.** `timeout` becomes the escalation's expiry, enforced by Long Tail. A wait with no `timeout` stays open until someone resolves or cancels it.
- **A dashboard.** Queues, escalation detail, your DBOS workflows and each one's timeline.
- **API and MCP.** Anything a person does in the dashboard, a service or an agent does over HTTP or MCP, under the same permissions. `longTailTools()` calls Long Tail's MCP tools from a DBOS step.
- **Invoke and schedules.** Register a DBOS workflow, and people, services and agents start it from the dashboard, HTTP or MCP, or Long Tail starts it on a cron schedule.

`withResolution: true` adds who resolved it and when, and `conditionalOutcome()` returns the raw record. A wait can also prefill its form (`envelope`), attach `files` and `lookups`, carry its own form (`formSchema`, stored in the envelope), pin a form `schemaVersion`, go straight to an `assignee`, link to a `parentId`, collect many items (`batch`, `accumulate`), and be addressed by a `signalKey`.

## Run it

You need Docker.

```bash
docker compose up -d --build             # Postgres, Long Tail, and the example DBOS app
curl -X POST localhost:4000/orders/42    # starts a review for order 42
```

Open http://localhost:3400, sign in as `superadmin` / `l0ngt@1l`, open the **reviewer** queue, claim the review and resolve it.

Everything runs locally on one Postgres database: Long Tail's tables beside DBOS's system tables. The example app runs Long Tail in its own process ([`examples/long-tail.ts`](examples/long-tail.ts)), on the same database as the dashboard. The examples under [`examples/`](examples) show reviews, batch and accumulate waits, an MCP tool call, and a machine line whose route and changeover wait on machines through the same rows people resolve, with a watch that sleeps until a machine finishes. The **Invoke Tool** starts any of them.

## Deploy it

Long Tail runs in your app's process. Your DBOS app starts Long Tail with `dbosProvider` from `@hotmeshio/long-tail-dbos/provider` and passes its SDK client before `DBOS.launch()`. `conditional()` and `longTailTools()` call Long Tail's functions directly, with the same validation and role checks as the HTTP API.

```ts
import { createClient } from '@hotmeshio/long-tail';
import { configureLongTail } from '@hotmeshio/long-tail-dbos';

configureLongTail({ client: createClient({ auth: { userId: workflowBotId } }) });
```

`workflowBotId` is a Long Tail bot account with write access to the roles your workflows use.

**One database or two.** DBOS keeps its system tables in the `dbos` schema of the database it is given, so both can share one database: set `DATABASE_URL`. To keep them apart, give Long Tail `DATABASE_URL` and DBOS `DBOS_SYSTEM_DATABASE_URL`, on the same server or different ones. Long Tail connects to both: it delivers outcomes and lists workflows through the DBOS system database.

## Run it on more than one node

DBOS recovers a node's workflows when a node with the same executor id launches again. A node that dies and stays down would leave its workflows waiting, so each node also runs the takeover: it beats into the DBOS system database, and a live node hands a dead node's pending workflows back to DBOS's queues, where any live node runs them on from their last recorded step. On one node it has nothing to take over, and still keeps that node's own workflows running (see **Lost runs**).

```ts
import { startExecutorTakeover } from '@hotmeshio/long-tail-dbos';

const executorId = process.env.DBOS__VMID!;          // one per node, stable across its restarts
const applicationVersion = process.env.DBOS__APPVERSION!; // the same on every node

// Before DBOS.launch(), so a second process under this executor id is refused before DBOS recovers anything.
const takeover = await startExecutorTakeover({ systemDatabaseUrl, executorId, applicationVersion });
DBOS.setConfig({ name: 'my-app', systemDatabaseUrl, executorID: executorId, applicationVersion });
await DBOS.launch();
// ... on shutdown, before DBOS.shutdown():
await takeover.stop();
```

- **One executor id per node.** Two processes under one id would recover each other's running workflows; the takeover refuses to start while another live process beats under its id.
- **One application version on every node.** DBOS runs a queued workflow only on a node of its version, so a dead node's workflows wait for a node of theirs.
- **Timing.** Each node beats every 5 seconds (`heartbeatMs`) and counts as dead after 60 seconds without one (`staleMs`). A node takes over nothing until it has beaten without a break for `staleMs`, so a database failover, after which every heartbeat looks old, never looks like dead nodes. Every time is the database's clock.
- **One sweep at a time.** A node sweeps only while it holds an advisory lock, and each workflow goes back to the queue it was on.
- **Lost runs.** A database error DBOS does not retry, such as a host name that stops resolving while the database restarts, can end a run in the process while its workflow stays pending under a node that is alive. Each node checks its own pending workflows on every beat and hands back to its queue any that its process has not held for three beats in a row.
- **Steps run at least once.** A node that freezes and comes back may run one step a second time before DBOS stops its stale copy, so steps must be safe to repeat. Long Tail's waits are keyed by workflow and key.
- **Deadlines.** A workflow handed back starts a fresh recovery count and drops its deadline.

## Learn more

- [hotmesh.io](https://hotmesh.io)
- [DBOS on Long Tail](https://hotmesh.io/docs/engines/dbos): setup, configuration, recovery on-prem
- [conditional()](https://hotmesh.io/docs/build/conditional), [forms](https://hotmesh.io/docs/build/forms), [batches and accumulators](https://hotmesh.io/docs/build/batches-and-accumulators)
- [Durable providers](https://hotmesh.io/docs/engines/providers): waits, delivery, invoke and schedules
- [MCP](https://hotmesh.io/docs/build/mcp) and [machines](https://hotmesh.io/docs/build/machines)

## Development

```bash
npm install
npm test                    # unit tests
npm run test:integration    # Long Tail and DBOS in process (docker compose up -d postgres): SDK with
                            # one database, then HTTP with two
npm run test:e2e            # the running stack over HTTP (docker compose up -d --build)
npm run build
```

To release, bump `version` in `package.json` and merge to `main`; CI publishes it to npm.

## License

Apache 2.0 with the Commons Clause. See [LICENSE](LICENSE).
