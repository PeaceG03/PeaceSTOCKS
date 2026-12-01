import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("research-ideas.yml workflow wiring: manual-only, main-only, site env, read-only, no holdout, aggregate artifact", () => {
  const yml = readFileSync(new URL("../.github/workflows/research-ideas.yml", import.meta.url), "utf8");
  const triggers = yml.slice(yml.indexOf("\non:"), yml.indexOf("\npermissions:"));
  assert.match(triggers, /workflow_dispatch:/u);
  assert.doesNotMatch(triggers, /\b(push|pull_request|pull_request_target|schedule|workflow_run|repository_dispatch|workflow_call):/u);
  assert.doesNotMatch(yml, /cron:/u);
  assert.match(yml, /\npermissions:\n  contents: read\n/u);

  assert.match(yml, /\nconcurrency:\n  group: research-ideas\n  cancel-in-progress: false\n/u);
  assert.doesNotMatch(yml, /peacestocks-r2-writer/u);
  assert.doesNotMatch(yml, /research-baseline/u);

  const jobStart = yml.indexOf("\n  ideas:\n");
  assert.ok(jobStart >= 0, "ideas job present");
  const jobHeader = yml.slice(jobStart, yml.indexOf("\n    steps:\n", jobStart));
  assert.match(jobHeader, /\n    if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}|\n    if: github\.ref == 'refs\/heads\/main'\n/u);
  assert.match(jobHeader, /\n    environment: site\n/u);

  assert.doesNotMatch(yml, /PEACESTOCKS_R2_(ACCESS_KEY_ID|SECRET_ACCESS_KEY)\b/u);
  assert.doesNotMatch(yml, /MASSIVE_API_KEY|CLOUDFLARE_API_TOKEN|NET_RERUN_DISPATCH_TOKEN|PEACESTOCKS_SITE_ALLOWED_EMAIL/u);
  assert.match(yml, /secrets\.PEACESTOCKS_R2_READ_ACCESS_KEY_ID\b/u);
  assert.match(yml, /secrets\.PEACESTOCKS_R2_READ_SECRET_ACCESS_KEY\b/u);
  assert.match(yml, /secrets\.PEACESTOCKS_R2_ACCOUNT_ID\b/u);
  assert.match(yml, /secrets\.PEACESTOCKS_R2_BUCKET\b/u);
  assert.match(yml, /scripts\/trim-step-env\.cjs/u);
  assert.match(yml, /zstd 1\.5\.7/u);
  assert.match(yml, /src\/research-r2-sync\.ts/u);
  assert.match(yml, /src\/research-ideas-cli\.ts/u);
  assert.match(yml, /src\/research-ideas-artifact\.ts/u);
  assert.match(yml, /src\/research-dev-cache\.ts/u);
  assert.doesNotMatch(yml, /holdout-eval/u);
  assert.doesNotMatch(yml, /\bunseal\b/u);
  assert.doesNotMatch(yml, /research-harness-cli/u);
  assert.match(yml, /--heldout-from 2026-08-27/u);
  assert.match(yml, /ideas \\/u);
  assert.match(yml, /actions\/upload-artifact@v4/u);
  assert.match(yml, /name: research-ideas-report/u);
  assert.match(yml, /path: ideas\.json/u);
  assert.match(yml, /\n        if: \$\{\{ success\(\) \}\}\n        uses: actions\/upload-artifact@v4\n/u);
  assert.doesNotMatch(yml, /continue-on-error:.*research/u);

  const syncStart = yml.indexOf("- name: Sync research data from R2");
  const cacheStart = yml.indexOf("- name: Build development feature cache (v3)");
  const ideasStart = yml.indexOf("- name: Run development ideas");
  const summaryStart = yml.indexOf("- name: Write aggregate ideas summary");
  assert.ok(syncStart > 0 && cacheStart > syncStart && ideasStart > cacheStart && summaryStart > ideasStart);
  const syncStep = yml.slice(syncStart, cacheStart);
  const cacheStep = yml.slice(cacheStart, ideasStart);
  const ideasStep = yml.slice(ideasStart, summaryStart);
  assert.match(syncStep, /PEACESTOCKS_R2_READ_ACCESS_KEY_ID/u);
  assert.match(syncStep, /trim-step-env\.cjs PEACESTOCKS_R2_ACCOUNT_ID PEACESTOCKS_R2_BUCKET PEACESTOCKS_R2_READ_ACCESS_KEY_ID PEACESTOCKS_R2_READ_SECRET_ACCESS_KEY --/u);
  assert.doesNotMatch(cacheStep, /PEACESTOCKS_R2_|MASSIVE_|CLOUDFLARE_/u);
  assert.match(cacheStep, /research-dev-cache\.ts/u);
  assert.match(cacheStep, /--heldout-from 2026-08-27/u);
  assert.match(cacheStep, /RUNNER_TEMP\/dev-cache/u);
  assert.doesNotMatch(ideasStep, /PEACESTOCKS_R2_|MASSIVE_|CLOUDFLARE_/u);
  assert.match(ideasStep, /research-ideas-cli\.ts ideas/u);
  assert.match(ideasStep, /--round 3/u);
  assert.doesNotMatch(ideasStep, /--round [12]/u);
  assert.match(ideasStep, /--cache "\$RUNNER_TEMP\/dev-cache\/features\.jsonl"/u);
  assert.doesNotMatch(ideasStep, /holdout-eval|unseal/u);

  for (const line of yml.split("\n")) {
    if (/\$\{\{/u.test(line)) assert.match(line, /^\s+(?:[A-Za-z0-9_-]+|if): .*\$\{\{ [^}]+ \}\}/u, line);
  }

  const summaryStep = yml.slice(summaryStart);
  assert.doesNotMatch(cacheStep, /\bticker\b/iu);
  assert.doesNotMatch(ideasStep, /\bticker\b/iu);
  assert.doesNotMatch(summaryStep, /\bticker\b/iu);
});
