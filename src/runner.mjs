import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { startCommandServer, startStaticServer } from './server.mjs';
import { runLayer0 } from './probes/layer0-churn.mjs';
import { runLayer1 } from './probes/layer1-pseudo.mjs';
import { runLayer2 } from './probes/layer2-mouse.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function resolveChromiumExecutable(explicitPath) {
  const fromEnv = explicitPath || process.env.UI_PROBE_CHROMIUM;
  if (fromEnv) {
    return { resolvedPath: path.resolve(fromEnv), launchExecutablePath: path.resolve(fromEnv), source: 'explicit' };
  }

  try {
    const defaultPath = chromium.executablePath();
    if (defaultPath && fs.existsSync(defaultPath)) {
      return { resolvedPath: defaultPath, launchExecutablePath: undefined, source: 'playwright-default' };
    }
  } catch {
    // inspect cache manually below
  }

  const cacheDirs = [
    path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
    path.join(os.homedir(), '.cache', 'ms-playwright'),
  ];

  for (const cacheDir of cacheDirs) {
    if (!fs.existsSync(cacheDir)) continue;
    const dirs = fs.readdirSync(cacheDir)
      .filter((d) => /^chromium(_headless_shell)?-\d+$/.test(d))
      .sort((a, b) => {
        const ra = Number(a.split('-').pop());
        const rb = Number(b.split('-').pop());
        return rb - ra;
      });

    for (const dir of dirs) {
      const candidates = [
        path.join(cacheDir, dir, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
        path.join(cacheDir, dir, 'chrome-headless-shell-mac-x64', 'chrome-headless-shell'),
        path.join(cacheDir, dir, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        path.join(cacheDir, dir, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        path.join(cacheDir, dir, 'chrome-linux', 'chrome'),
      ];
      for (const cand of candidates) {
        if (fs.existsSync(cand)) {
          return { resolvedPath: cand, launchExecutablePath: cand, source: `cache:${dir}` };
        }
      }
    }
  }

  const systemMacChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (fs.existsSync(systemMacChrome)) {
    return { resolvedPath: systemMacChrome, launchExecutablePath: systemMacChrome, source: 'system-chrome' };
  }

  return { resolvedPath: null, launchExecutablePath: null, source: 'not-found' };
}

function sanitizeShotName(jobId) {
  return jobId.replace(/[^a-zA-Z0-9._-]+/g, '_') + '.png';
}

async function runSingleJob(browser, job, plan, baseUrl) {
  const startedAt = Date.now();
  const findings = [];
  const pageErrors = [];
  const consoleErrors = [];
  let screenshotPath = null;

  const targetUrl = job.url || `${baseUrl}${job.path}`;
  const context = await browser.newContext({
    viewport: job.viewport,
    colorScheme: job.theme,
    deviceScaleFactor: 2,
  });

  try {
    await context.addInitScript((ctx) => {
      window.__UI_PROBE_CONTEXT__ = ctx;
    }, {
      target: job.target,
      state: job.state,
      data: job.stateData || {},
      viewport: job.viewport,
      theme: job.theme,
    });

    for (const preloadFile of job.preload) {
      const content = fs.readFileSync(preloadFile, 'utf8');
      await context.addInitScript({ content });
    }

    const page = await context.newPage();
    page.on('pageerror', (err) => pageErrors.push(err.message || String(err)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });

    if (job.clock === 'virtual') {
      await page.clock.install();
    }

    await page.goto(targetUrl, { waitUntil: 'load', timeout: 15000 });

    if (job.clock === 'virtual') {
      await sleep(50);
      await page.clock.runFor(500);
      await sleep(50);
    } else {
      await sleep(500);
    }

    if (job.layers.includes(0)) {
      findings.push(...(await runLayer0(page, job)));
    }

    if (job.layers.includes(1)) {
      const cdp = await context.newCDPSession(page);
      try {
        findings.push(...(await runLayer1(page, cdp, job)));
      } finally {
        await cdp.detach().catch(() => {});
      }
    }

    if (job.layers.includes(2)) {
      findings.push(...(await runLayer2(page, job, findings)));
    }

    for (const msg of [...new Set(pageErrors)]) {
      findings.push({
        layer: 0,
        rule: 'page-error',
        severity: 'error',
        selector: '(window)',
        message: msg,
      });
    }

    for (const msg of [...new Set(consoleErrors)]) {
      findings.push({
        layer: 0,
        rule: 'console-error',
        severity: 'error',
        selector: '(console)',
        message: msg,
      });
    }

    const hasError = findings.some((f) => f.severity === 'error');
    const shouldShot =
      plan.screenshots === 'always' ||
      (plan.screenshots === 'fail' && hasError);

    if (shouldShot) {
      fs.mkdirSync(plan.screenshotDir, { recursive: true });
      screenshotPath = path.join(plan.screenshotDir, sanitizeShotName(job.id));
      await page.screenshot({ path: screenshotPath });
    }

    const ok = !hasError;
    return {
      id: job.id,
      target: job.target,
      state: job.state,
      viewport: `${job.viewport.width}x${job.viewport.height}`,
      theme: job.theme,
      ok,
      durationMs: Date.now() - startedAt,
      screenshot: screenshotPath,
      findings,
    };
  } catch (err) {
    return {
      id: job.id,
      target: job.target,
      state: job.state,
      viewport: `${job.viewport.width}x${job.viewport.height}`,
      theme: job.theme,
      ok: false,
      durationMs: Date.now() - startedAt,
      screenshot: screenshotPath,
      findings: [
        ...findings,
        {
          layer: 0,
          rule: 'runner-error',
          severity: 'error',
          selector: '(runner)',
          message: err.message || String(err),
        },
      ],
    };
  } finally {
    await context.close().catch(() => {});
  }
}

export async function runSuite(plan) {
  const suiteStart = Date.now();
  const needsStaticServer = plan.jobs.some((j) => Boolean(j.path));

  let staticServer = null;
  let commandServer = null;
  let browser = null;

  try {
    if (plan.start) {
      commandServer = await startCommandServer(plan.start, plan.rootDir);
    }
    if (needsStaticServer) {
      staticServer = await startStaticServer(plan.rootDir);
    }

    const chrom = resolveChromiumExecutable(plan.chromium);
    if (!chrom.resolvedPath) {
      throw new Error('Chromium executable not found. Run `ui-probe doctor` or install Playwright Chromium.');
    }

    browser = await chromium.launch({
      headless: true,
      ...(chrom.launchExecutablePath ? { executablePath: chrom.launchExecutablePath } : {}),
      args: [
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
      ],
    });

    const baseUrl = commandServer?.baseUrl || staticServer?.baseUrl || '';
    const workerCount = Math.min(plan.concurrency, plan.jobs.length);
    const results = new Array(plan.jobs.length);
    let nextIdx = 0;

    const worker = async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= plan.jobs.length) break;
        results[idx] = await runSingleJob(browser, plan.jobs[idx], plan, baseUrl);
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    const errors = results.reduce(
      (sum, j) => sum + j.findings.filter((f) => f.severity === 'error').length,
      0
    );
    const warnings = results.reduce(
      (sum, j) => sum + j.findings.filter((f) => f.severity === 'warning').length,
      0
    );
    const passedJobs = results.filter((j) => j.ok).length;

    return {
      ok: errors === 0,
      wallMs: Date.now() - suiteStart,
      concurrency: workerCount,
      summary: {
        totalJobs: results.length,
        passedJobs,
        failedJobs: results.length - passedJobs,
        errors,
        warnings,
      },
      jobs: results,
    };
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (staticServer) await staticServer.close().catch(() => {});
    if (commandServer) await commandServer.close().catch(() => {});
  }
}
