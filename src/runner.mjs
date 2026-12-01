import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { startCommandServer, startStaticServer } from './server.mjs';
import { settleVirtualTick } from './probes/helpers.mjs';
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
    ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'ms-playwright')] : []),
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
        path.join(cacheDir, dir, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
        path.join(cacheDir, dir, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe'),
        path.join(cacheDir, dir, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        path.join(cacheDir, dir, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        path.join(cacheDir, dir, 'chrome-linux', 'chrome'),
        path.join(cacheDir, dir, 'chrome-linux64', 'chrome'),
        path.join(cacheDir, dir, 'chrome-win64', 'chrome.exe'),
      ];
      for (const cand of candidates) {
        if (fs.existsSync(cand)) {
          return { resolvedPath: cand, launchExecutablePath: cand, source: `cache:${dir}` };
        }
      }
    }
  }

  for (const sysPath of [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ]) {
    if (fs.existsSync(sysPath)) {
      return { resolvedPath: sysPath, launchExecutablePath: sysPath, source: 'system-chrome' };
    }
  }

  return { resolvedPath: null, launchExecutablePath: null, source: 'not-found' };
}

function sanitizeShotName(jobId) {
  return jobId.replace(/:/g, '--').replace(/\//g, '__').replace(/[^a-zA-Z0-9._-]+/g, '_') + '.png';
}

async function waitForReady(page, job) {
  const { selector = null, networkIdle = false, timeoutMs = 10000, idleMs = 500 } = job.ready;
  const isVirtual = job.clock === 'virtual';
  const deadline = Date.now() + timeoutMs;
  let quietMs = 0;
  let lastSeq = null;
  let lastStepMs = 0;
  let state = null;
  while (true) {
    state = await page.evaluate((sel) => ({
      found: sel ? Boolean(document.querySelector(sel)) : true,
      inFlight: window.__UI_PROBE_INFLIGHT__ || 0,
      seq: window.__UI_PROBE_IO_SEQ__ || 0,
    }), selector).catch(() => ({ found: false, inFlight: 1, seq: -1 }));
    // Idle means no request in flight and none started/finished for a whole quiet window.
    if (state.inFlight === 0 && state.seq === lastSeq) quietMs += lastStepMs;
    else quietMs = 0;
    lastSeq = state.seq;
    const idleOk = !networkIdle || (state.inFlight === 0 && quietMs >= idleMs);
    // Selector readiness uses the current observation, so an element that vanished again is not ready.
    if (state.found && idleOk) break;
    if (Date.now() >= deadline) {
      const missing = [
        !state.found ? `selector ${selector} not present` : '',
        !idleOk ? `network not idle (${state.inFlight} request(s) in flight)` : '',
      ].filter(Boolean).join('; ');
      return {
        layer: 0,
        rule: 'ready-timeout',
        severity: 'warning',
        selector: selector || '(network)',
        message: `Page was not ready after ${timeoutMs}ms (${missing}); probing anyway`,
        hint: 'Raise ready.timeoutMs or check that the readiness selector / network requests can complete.',
      };
    }
    const advanceVirtual = isVirtual && (state.inFlight === 0 || !networkIdle);
    if (advanceVirtual) {
      // App timers (which may render the selector or start requests) only run when the virtual clock
      // advances; while real I/O is in flight, wait in real time instead of racing virtual time ahead.
      await page.clock.runFor(50);
      await settleVirtualTick(page);
    } else {
      await sleep(25);
    }
    lastStepMs = advanceVirtual ? 50 : 25;
  }
  if (isVirtual) await settleVirtualTick(page);
  return null;
}

async function runSingleJob(browser, job, plan, bases, preloadCache) {
  const startedAt = Date.now();
  const findings = [];
  const pageErrors = [];
  const consoleErrors = [];
  let screenshotPath = null;

  const baseForJob = job.localFile
    ? bases.staticBaseUrl
    : (bases.commandBaseUrl || bases.staticBaseUrl);
  const targetUrl = job.url || new URL(job.path, baseForJob).href;
  const context = await browser.newContext({
    viewport: job.viewport,
    colorScheme: job.theme,
    deviceScaleFactor: plan.deviceScaleFactor ?? 1,
  });

  try {
    await context.addInitScript((ctx) => {
      window.__UI_PROBE_CONTEXT__ = ctx;
      window.__UI_PROBE_INFLIGHT__ = 0;
      window.__UI_PROBE_IO_SEQ__ = 0;

      const origFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;
      if (origFetch) {
        window.fetch = function (...args) {
          window.__UI_PROBE_INFLIGHT__ += 1;
          window.__UI_PROBE_IO_SEQ__ += 1;
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            window.__UI_PROBE_INFLIGHT__ = Math.max(0, window.__UI_PROBE_INFLIGHT__ - 1);
            window.__UI_PROBE_IO_SEQ__ += 1;
          };
          try {
            const p = origFetch(...args);
            if (p && typeof p.then === 'function') {
              p.then(done, done);
            } else {
              done();
            }
            return p;
          } catch (err) {
            done();
            throw err;
          }
        };
      }

      // Response body reads (json/text/...) are separate async I/O after fetch() resolves on headers;
      // track them too so settling waits for the data the app actually renders from.
      const RespProto = typeof Response !== 'undefined' ? Response.prototype : null;
      if (RespProto) {
        for (const method of ['arrayBuffer', 'blob', 'bytes', 'formData', 'json', 'text']) {
          const origRead = RespProto[method];
          if (typeof origRead !== 'function') continue;
          RespProto[method] = function (...args) {
            window.__UI_PROBE_INFLIGHT__ += 1;
            window.__UI_PROBE_IO_SEQ__ += 1;
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              window.__UI_PROBE_INFLIGHT__ = Math.max(0, window.__UI_PROBE_INFLIGHT__ - 1);
              window.__UI_PROBE_IO_SEQ__ += 1;
            };
            try {
              const p = origRead.apply(this, args);
              if (p && typeof p.then === 'function') {
                p.then(done, done);
              } else {
                done();
              }
              return p;
            } catch (err) {
              done();
              throw err;
            }
          };
        }
      }

      const origXhrSend = typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype?.send;
      if (origXhrSend) {
        XMLHttpRequest.prototype.send = function (...args) {
          window.__UI_PROBE_INFLIGHT__ += 1;
          window.__UI_PROBE_IO_SEQ__ += 1;
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            window.__UI_PROBE_INFLIGHT__ = Math.max(0, window.__UI_PROBE_INFLIGHT__ - 1);
            window.__UI_PROBE_IO_SEQ__ += 1;
          };
          if (typeof this.addEventListener === 'function') {
            this.addEventListener('loadend', done, { once: true });
          }
          try {
            return origXhrSend.apply(this, args);
          } catch (err) {
            done();
            throw err;
          }
        };
      }
    }, {
      target: job.target,
      state: job.state,
      data: job.stateData || {},
      viewport: job.viewport,
      theme: job.theme,
    });

    for (const preloadFile of job.preload) {
      let content = preloadCache.get(preloadFile);
      if (content === undefined) {
        content = fs.readFileSync(preloadFile, 'utf8');
        preloadCache.set(preloadFile, content);
      }
      await context.addInitScript({ content });
    }

    const page = await context.newPage();
    page.on('dialog', (dialog) => {
      dialog.dismiss().catch(() => {});
    });
    page.on('pageerror', (err) => pageErrors.push(err.message || String(err)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });

    if (job.clock === 'virtual') {
      await page.clock.install();
    }

    const response = await page.goto(targetUrl, { waitUntil: 'load', timeout: 15000 });
    const httpStatus = response ? response.status() : 0;

    if (httpStatus >= 400) {
      findings.push({
        layer: 0,
        rule: 'http-error',
        severity: 'error',
        selector: '(document)',
        message: `Navigation to ${targetUrl} returned HTTP ${httpStatus}`,
        hint: 'Verify the target path/URL and server route configuration.',
      });
    } else {
      if (job.clock === 'virtual') {
        await settleVirtualTick(page);
        await page.clock.runFor(500);
        await settleVirtualTick(page);
      } else {
        await sleep(500);
      }

      if (job.ready) {
        const readyIssue = await waitForReady(page, job);
        if (readyIssue) findings.push(readyIssue);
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

      const pending = await page.evaluate(() => window.__UI_PROBE_INFLIGHT__ || 0).catch(() => 0);
      if (pending > 0) {
        findings.push({
          layer: 0,
          rule: 'io-pending',
          severity: 'warning',
          selector: '(network)',
          message: `${pending} fetch/XHR request(s) were still pending when probing finished; results may reflect a loading state`,
          hint: 'Use the `ready` option (waitFor selector and/or networkIdle) so probes run after data has rendered.',
        });
      }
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

    const hasFailure = plan.strict
      ? findings.some((f) => f.severity === 'error' || f.severity === 'warning')
      : findings.some((f) => f.severity === 'error');
    const shouldShot =
      plan.screenshots === 'always' ||
      (plan.screenshots === 'fail' && hasFailure);

    if (shouldShot) {
      try {
        fs.mkdirSync(plan.screenshotDir, { recursive: true });
        screenshotPath = path.join(plan.screenshotDir, sanitizeShotName(job.id));
        await page.screenshot({ path: screenshotPath });
      } catch {
        screenshotPath = null;
      }
    }

    const ok = !hasFailure;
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

  let staticServer = null;
  let commandServer = null;
  let browser = null;

  try {
    if (plan.start) {
      commandServer = await startCommandServer(plan.start, plan.rootDir);
    }
    const needsStaticServer = plan.jobs.some(
      (j) => j.localFile || (Boolean(j.path) && !commandServer?.baseUrl)
    );
    if (needsStaticServer) {
      staticServer = await startStaticServer(plan.rootDir);
    }

    const chrom = resolveChromiumExecutable(plan.chromium);
    if (!chrom.resolvedPath || !fs.existsSync(chrom.resolvedPath)) {
      throw new Error(`Chromium executable not found${chrom.resolvedPath ? ` at ${chrom.resolvedPath}` : ''}. Run \`ui-probe doctor\` or install Playwright Chromium.`);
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

    const bases = {
      staticBaseUrl: staticServer?.baseUrl || '',
      commandBaseUrl: commandServer?.baseUrl || '',
    };
    const preloadCache = new Map();
    for (const j of plan.jobs) {
      for (const pf of j.preload) {
        if (!preloadCache.has(pf)) {
          preloadCache.set(pf, fs.readFileSync(pf, 'utf8'));
        }
      }
    }
    const workerCount = Math.min(plan.concurrency, plan.jobs.length);
    const results = new Array(plan.jobs.length);
    let nextIdx = 0;

    const worker = async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= plan.jobs.length) break;
        results[idx] = await runSingleJob(browser, plan.jobs[idx], plan, bases, preloadCache);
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
    // `results` is preallocated and `every`/`filter` skip holes, so count slots that were actually filled.
    const completedJobs = results.filter(Boolean).length;

    return {
      ok: completedJobs === plan.jobs.length && results.every((j) => j.ok),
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
