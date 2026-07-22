import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const workflow = readFileSync(
  new URL("../../../.github/workflows/online-worker.yml", import.meta.url),
  "utf8",
);

test("production deployment is serialized and never deploys secrets one at a time", () => {
  assert.match(
    workflow,
    /if: github\.event_name == 'workflow_dispatch' && inputs\.deploy && github\.ref == 'refs\/heads\/main'/u,
  );
  assert.match(
    workflow,
    /concurrency:\s+group: online-production\s+cancel-in-progress: false/u,
  );
  assert.doesNotMatch(workflow, /wrangler secret put/u);
  assert.match(workflow, /wrangler deploy[^\n]*\\\s+--secrets-file/u);
});

test("production deployment validates, migrates, deploys once, then performs a strict smoke test", () => {
  const configure = workflow.indexOf("configure-production.mjs");
  const migrate = workflow.indexOf("db:migrate:production");
  const deploy = workflow.indexOf("pnpm exec wrangler deploy");
  const health = workflow.indexOf("check-production-health.mjs");
  const cleanup = workflow.indexOf("Remove temporary Worker secrets");

  assert.ok(configure >= 0);
  assert.ok(configure < migrate);
  assert.ok(migrate < deploy);
  assert.ok(deploy < health);
  assert.ok(health < cleanup);
  assert.match(workflow.slice(cleanup), /if: always\(\)/u);
});

test("production deployment forwards the explicit Clerk instance mode with a strict default", () => {
  assert.match(
    workflow,
    /CLERK_INSTANCE_TYPE: \$\{\{ vars\.CLERK_INSTANCE_TYPE \|\| 'production' \}\}/u,
  );
});
