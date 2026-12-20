#!/usr/bin/env node
/**
 * check-env-docs.mjs (issue #887)
 *
 * Fails when a variable in server/.env.example has no row in the
 * reference tables of docs/environment.md.
 *
 * A variable counts as declared in .env.example when a line assigns it,
 * either active (`PORT=3001`) or commented out (`# CORS_ORIGIN=...`).
 * A row counts as documented when it sits in a table whose header is
 * exactly `| Name | Required | Default | Description |`, its first cell is
 * the variable name in backticks, and its Required cell is Yes, No or Prod.
 *
 * Usage: node server/scripts/check-env-docs.mjs [envExamplePath] [docsPath]
 * Exit code 0 when in sync, 1 otherwise. No dependencies, so it runs in CI
 * before `pnpm install`.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const envPath = resolve(process.argv[2] ?? resolve(repoRoot, "server/.env.example"));
const docsPath = resolve(process.argv[3] ?? resolve(repoRoot, "docs/environment.md"));

const EXPECTED_HEADER = ["Name", "Required", "Default", "Description"];
const REQUIRED_VALUES = new Set(["Yes", "No", "Prod"]);

export function envExampleVars(text) {
  const vars = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^#?\s*([A-Z][A-Z0-9_]*)=/.exec(line);
    if (m && !vars.includes(m[1])) vars.push(m[1]);
  }
  return vars;
}

function cells(line) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

export function documentedVars(text) {
  const rows = new Map();
  const problems = [];
  const lines = text.split(/\r?\n/);
  let inTable = false;
  lines.forEach((line, i) => {
    if (!line.trim().startsWith("|")) {
      inTable = false;
      return;
    }
    const c = cells(line);
    if (c.join("|") === EXPECTED_HEADER.join("|")) {
      inTable = true;
      return;
    }
    if (!inTable || /^:?-+:?$/.test(c[0])) return;
    const m = /^`([A-Z][A-Z0-9_]*)`$/.exec(c[0]);
    if (!m) {
      problems.push(`line ${i + 1}: first cell must be a variable name in backticks`);
      return;
    }
    const name = m[1];
    if (c.length !== EXPECTED_HEADER.length) {
      problems.push(`line ${i + 1}: ${name} has ${c.length} cells, expected ${EXPECTED_HEADER.length}`);
    }
    if (!REQUIRED_VALUES.has(c[1])) {
      problems.push(`line ${i + 1}: ${name} Required must be one of Yes, No, Prod (got "${c[1]}")`);
    }
    if (!c[3]) problems.push(`line ${i + 1}: ${name} has an empty Description`);
    if (rows.has(name)) problems.push(`line ${i + 1}: ${name} is documented more than once`);
    rows.set(name, c);
  });
  return { rows, problems };
}

export function checkEnvDocs(envText, docsText) {
  const vars = envExampleVars(envText);
  const { rows, problems } = documentedVars(docsText);
  const missing = vars.filter((v) => !rows.has(v));
  const errors = [...problems];
  if (missing.length) {
    errors.push(
      `Variables in server/.env.example without a row in docs/environment.md: ${missing.join(", ")}`
    );
  }
  const extra = [...rows.keys()].filter((v) => !vars.includes(v));
  return { vars, errors, extra };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { vars, errors, extra } = checkEnvDocs(
    readFileSync(envPath, "utf8"),
    readFileSync(docsPath, "utf8")
  );
  for (const v of extra) {
    console.warn(`warning: ${v} is documented but not in server/.env.example`);
  }
  if (errors.length) {
    for (const e of errors) console.error(`error: ${e}`);
    console.error(
      "\nAdd a `| Name | Required | Default | Description |` row for each variable to docs/environment.md."
    );
    process.exit(1);
  }
  console.log(`OK: all ${vars.length} variables in server/.env.example are documented.`);
}
