import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRunPlan } from '../src/config.mjs';
import { runSuite } from '../src/runner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '..');

function rulesFor(report, targetName) {
  const job = report.jobs.find((j) => j.target === targetName);
  assert.ok(job, `Missing job for target "${targetName}"`);
  return job.findings.map((f) => f.rule);
}

test('L0+L1 concurrent suite detects DOM churn, hover escape, sibling shift, overflow, and passes clean fixture', async () => {
  const plan = await loadRunPlan({
    cwd: pkgRoot,
    targets: [
      'test/fixtures/flicker-idle.html',
      'test/fixtures/flicker-live.html',
      'test/fixtures/hover-jitter.html',
      'test/fixtures/hover-overflow.html',
      'test/fixtures/clean.html',
    ],
    opts: {
      viewports: ['320x240'],
      layers: [0, 1],
      concurrency: 5,
      screenshots: 'never',
    },
  });

  const report = await runSuite(plan);

  assert.equal(report.concurrency, 5);
  assert.ok(rulesFor(report, 'flicker-idle').includes('dom-churn-recreate'));
  assert.ok(rulesFor(report, 'flicker-live').includes('dom-churn-recreate'));

  const jitterRules = rulesFor(report, 'hover-jitter');
  assert.ok(jitterRules.includes('hover-pointer-escape'), `Expected hover-pointer-escape, got ${jitterRules}`);
  assert.ok(jitterRules.includes('sibling-layout-shift'), `Expected sibling-layout-shift, got ${jitterRules}`);

  const overflowRules = rulesFor(report, 'hover-overflow');
  assert.ok(overflowRules.includes('hover-layout-overflow'), `Expected hover-layout-overflow, got ${overflowRules}`);

  const cleanJob = report.jobs.find((j) => j.target === 'clean');
  assert.equal(cleanJob.ok, true, `Clean fixture should pass, got findings: ${JSON.stringify(cleanJob.findings)}`);
  assert.equal(cleanJob.findings.length, 0, `Clean fixture should have 0 warnings/errors, got: ${JSON.stringify(cleanJob.findings)}`);
});

test('L0+L1+L2 real mouse suite verifies edge oscillation, hover dwell instability, and clean fixture', async () => {
  const plan = await loadRunPlan({
    cwd: pkgRoot,
    targets: [
      'test/fixtures/flicker-idle.html',
      'test/fixtures/hover-jitter.html',
      'test/fixtures/clean.html',
    ],
    opts: {
      viewports: ['320x240'],
      layers: [0, 1, 2],
      concurrency: 3,
      screenshots: 'never',
    },
  });

  const report = await runSuite(plan);

  const flickerRules = rulesFor(report, 'flicker-idle');
  assert.ok(flickerRules.includes('hover-dwell-unstable'), `Expected hover-dwell-unstable, got ${flickerRules}`);

  const jitterRules = rulesFor(report, 'hover-jitter');
  assert.ok(
    jitterRules.includes('hover-edge-oscillation') || jitterRules.includes('hover-pointer-escape'),
    `Expected edge oscillation or escape, got ${jitterRules}`
  );

  const cleanJob = report.jobs.find((j) => j.target === 'clean');
  assert.equal(cleanJob.ok, true, `Clean fixture failed with L2: ${JSON.stringify(cleanJob.findings)}`);
  assert.equal(cleanJob.findings.length, 0, `Clean fixture had warnings with L2: ${JSON.stringify(cleanJob.findings)}`);
});
