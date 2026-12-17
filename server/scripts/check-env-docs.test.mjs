// Tests for check-env-docs.mjs (issue #887). Run: node --test server/scripts/
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkEnvDocs, envExampleVars } from "./check-env-docs.mjs";

const header = "| Name | Required | Default | Description |\n|------|----------|---------|-------------|\n";

test("collects active and commented-out assignments, ignoring prose", () => {
  const env = "PORT=3001\n# CORS_ORIGIN=http://x\n#   Example: CORS_ALLOWED_ORIGINS=a,b\nPORT=1\n";
  assert.deepEqual(envExampleVars(env), ["PORT", "CORS_ORIGIN"]);
});

test("passes when every variable has a row", () => {
  const docs = header + "| `PORT` | No | `3001` | Port. |\n| `CORS_ORIGIN` | No | — | Alias. |\n";
  const { errors } = checkEnvDocs("PORT=3001\n# CORS_ORIGIN=x\n", docs);
  assert.deepEqual(errors, []);
});

test("fails when a variable is added without a docs row", () => {
  const docs = header + "| `PORT` | No | `3001` | Port. |\n";
  const { errors } = checkEnvDocs("PORT=3001\nNEW_VAR=1\n", docs);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /NEW_VAR/);
});

test("ignores rows in tables with other headers", () => {
  const docs = "| Variable | Description |\n|---|---|\n| `PORT` | Port. |\n";
  const { errors } = checkEnvDocs("PORT=3001\n", docs);
  assert.match(errors[0], /PORT/);
});

test("rejects bad Required values and empty descriptions", () => {
  const docs = header + "| `PORT` | Maybe | `3001` |  |\n";
  const { errors } = checkEnvDocs("PORT=3001\n", docs);
  assert.ok(errors.some((e) => /Required must be/.test(e)));
  assert.ok(errors.some((e) => /empty Description/.test(e)));
});
