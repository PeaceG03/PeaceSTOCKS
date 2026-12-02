/** Shared policy helpers for the read-only research workflows (not a test file). */
import assert from "node:assert/strict";

/** The `on:` block only (up to the next top-level key). */
export function workflowTriggers(yml: string): string {
  const from = yml.search(/^on:/mu);
  assert.ok(from >= 0, "on: present");
  const rest = yml.slice(from + 3);
  const next = rest.search(/^[A-Za-z]/mu);
  return yml.slice(from, next < 0 ? undefined : from + 3 + next);
}
/** Workflow text without comment lines (policy applies to what runs, not to prose). */
export const workflowCode = (yml: string) => yml.split("\n").filter((l) => !/^\s*#/u.test(l)).join("\n");
/** Top-level `jobs:` split into { name, text } by the two-space job keys. */
export function workflowJobs(yml: string): Array<{ name: string; text: string }> {
  const body = yml.slice(yml.search(/^jobs:\s*$/mu));
  const out: Array<{ name: string; text: string }> = [];
  for (const line of body.split("\n").slice(1)) {
    const m = /^ {2}([A-Za-z0-9_-]+):\s*$/u.exec(line);
    if (m) out.push({ name: m[1]!, text: "" });
    else if (out.length) out.at(-1)!.text += `${line}\n`;
  }
  return out;
}
export function assertDispatchOnly(file: string, yml: string): void {
  const on = workflowTriggers(yml);
  assert.match(on, /^ {2}workflow_dispatch:/mu, file);
  for (const m of on.matchAll(/^ {2}([a-z_]+):/gmu)) assert.equal(m[1], "workflow_dispatch", `${file}: trigger ${m[1]}`);
  assert.doesNotMatch(workflowCode(yml), /\bschedule:|\bcron:/u, file);
}

export function assertReadOnlyResearchWorkflow(file: string, yml: string): void {
  assertDispatchOnly(file, yml);
  const c = workflowCode(yml);
  assert.match(yml, /\npermissions:\n {2}contents: read\nconcurrency:/u, `${file}: top-level contents: read only`);
  assert.doesNotMatch(c, /: write\b/u, `${file}: no write permission anywhere`);
  const all = workflowJobs(yml);
  assert.equal(all.length, 1, file);
  assert.match(all[0]!.text, /^ {4}environment: site$/mu, `${file}: environment site`);
  assert.match(all[0]!.text, /^ {4}if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}$/mu, `${file}: main only`);
  assert.match(c, /\nconcurrency:\n {2}group: [a-z0-9-]+\n {2}cancel-in-progress: false\n/u, `${file}: concurrency`);
  assert.doesNotMatch(yml, /holdout-eval|\bunseal\b/iu, `${file}: zero holdout-eval / unseal references`);
  assert.doesNotMatch(c, /PEACESTOCKS_R2_(ACCESS_KEY_ID|SECRET_ACCESS_KEY)\b/u, `${file}: read keys only`);
  assert.doesNotMatch(c, /MASSIVE_API_KEY|CLOUDFLARE_API_TOKEN|NET_RERUN_DISPATCH_TOKEN|PEACESTOCKS_SITE_ALLOWED_EMAIL/u, file);
  assert.doesNotMatch(c, /git push|git commit|gh workflow run|gh issue|gh pr|wrangler|scanner\.yml/u, `${file}: never pushes, dispatches, alerts, or deploys`);
  assert.doesNotMatch(c, /--heldout-to|holdout-eval|--live|--alerts|--publish/u, file);
  for (const line of yml.split("\n")) if (/\$\{\{/u.test(line)) assert.match(line, /^\s+(?:[A-Za-z0-9_-]+|if): .*\$\{\{ [^}]+ \}\}/u, `${file}: ${line}`);
  for (const line of c.split("\n")) if (/^\s+run: .*\$\{\{/u.test(line)) assert.fail(`${file}: expression inside run: ${line}`);
  // Aggregate-only gate runs before the upload, and the upload is success-only.
  const check = c.indexOf("src/autoresearch-artifact-check.ts");
  const upload = c.indexOf("uses: actions/upload-artifact@v4");
  assert.ok(check > 0 && upload > check, `${file}: artifact check before upload`);
  assert.match(c, /\n {8}if: \$\{\{ success\(\) \}\}\n {8}uses: actions\/upload-artifact@v4\n/u, file);
  assert.doesNotMatch(c, /continue-on-error: true\n(?:.*\n){0,3}.*autoresearch/u, `${file}: autoresearch steps never continue on error`);
}
