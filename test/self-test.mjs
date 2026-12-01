import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from '../src/cli.mjs';
import { loadRunPlan, parseViewport } from '../src/config.mjs';
import { runSuite } from '../src/runner.mjs';
import { startCommandServer } from '../src/server.mjs';
import { formatHumanReport } from '../src/report.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '..');

function rulesFor(report, targetName) {
  const job = report.jobs.find((j) => j.target === targetName);
  assert.ok(job, `Missing job for target "${targetName}"`);
  return job.findings.map((f) => f.rule);
}

test('L0+L1 concurrent suite detects DOM churn, hover escape, sibling shift, overflow, animated churn, and avoids false positives', async () => {
  const plan = await loadRunPlan({
    cwd: pkgRoot,
    targets: [
      'test/fixtures/flicker-idle.html',
      'test/fixtures/flicker-live.html',
      'test/fixtures/flicker-animated.html',
      'test/fixtures/hover-jitter.html',
      'test/fixtures/hover-overflow.html',
      'test/fixtures/swap-keys.html',
      'test/fixtures/spinner-clean.html',
      'test/fixtures/clean.html',
    ],
    opts: {
      viewports: ['320x240'],
      layers: [0, 1],
      concurrency: 6,
      screenshots: 'never',
    },
  });

  const report = await runSuite(plan);

  assert.equal(report.concurrency, 6);
  assert.ok(rulesFor(report, 'flicker-idle').includes('dom-churn-recreate'));
  assert.ok(rulesFor(report, 'flicker-live').includes('dom-churn-recreate'));
  assert.ok(
    rulesFor(report, 'flicker-animated').includes('dom-churn-recreate'),
    `Expected dom-churn-recreate for detached animated nodes, got ${rulesFor(report, 'flicker-animated')}`
  );

  const jitterRules = rulesFor(report, 'hover-jitter');
  assert.ok(jitterRules.includes('hover-pointer-escape'), `Expected hover-pointer-escape, got ${jitterRules}`);
  assert.ok(jitterRules.includes('sibling-layout-shift'), `Expected sibling-layout-shift, got ${jitterRules}`);

  const overflowRules = rulesFor(report, 'hover-overflow');
  assert.ok(overflowRules.includes('hover-layout-overflow'), `Expected hover-layout-overflow, got ${overflowRules}`);

  for (const cleanTarget of ['clean', 'swap-keys', 'spinner-clean']) {
    const cleanJob = report.jobs.find((j) => j.target === cleanTarget);
    assert.equal(
      cleanJob.ok,
      true,
      `Fixture "${cleanTarget}" should pass, got findings: ${JSON.stringify(cleanJob.findings)}`
    );
    assert.equal(
      cleanJob.findings.length,
      0,
      `Fixture "${cleanTarget}" should have 0 warnings/errors, got: ${JSON.stringify(cleanJob.findings)}`
    );
  }
});

test('L0+L1+L2 real mouse suite verifies edge oscillation, dwell instability (fresh target), slow-click drop, and clean fixture', async () => {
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

  const flickerJob = report.jobs.find((j) => j.target === 'flicker-idle');
  const dwellFinding = flickerJob.findings.find((f) => f.rule === 'hover-dwell-unstable');
  assert.ok(dwellFinding, `Expected hover-dwell-unstable, got ${JSON.stringify(flickerJob.findings)}`);
  assert.equal(dwellFinding.evidence.startConnected, true);

  const slowClickFinding = flickerJob.findings.find((f) => f.rule === 'slow-click-dropped');
  assert.ok(slowClickFinding, `Expected slow-click-dropped, got ${JSON.stringify(flickerJob.findings)}`);

  const jitterRules = rulesFor(report, 'hover-jitter');
  assert.ok(
    jitterRules.includes('hover-edge-oscillation'),
    `Expected Layer 2 hover-edge-oscillation, got ${jitterRules}`
  );

  const cleanJob = report.jobs.find((j) => j.target === 'clean');
  assert.equal(cleanJob.ok, true, `Clean fixture failed with L2: ${JSON.stringify(cleanJob.findings)}`);
  assert.equal(cleanJob.findings.length, 0, `Clean fixture had warnings with L2: ${JSON.stringify(cleanJob.findings)}`);
});

test('CLI parseArgs rejects trailing commas in --layers and invalid --themes', () => {
  assert.throws(() => parseArgs(['run', '--layers', '1,']), /--layers/);
  assert.throws(() => parseArgs(['run', '--layers', '9']), /--layers/);
  assert.throws(() => parseArgs(['run', '--themes', 'bogus']), /--themes/);
  assert.equal(parseArgs(['--version']).opts.version, true);
});

test('loadRunPlan deduplicates target names, honors CLI overrides over per-target config, and handles ../ paths', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-probe-cfg-'));
  try {
    const subA = path.join(tmpDir, 'a');
    const subB = path.join(tmpDir, 'b');
    fs.mkdirSync(subA, { recursive: true });
    fs.mkdirSync(subB, { recursive: true });
    fs.writeFileSync(path.join(subA, 'panel.html'), '<button>A</button>');
    fs.writeFileSync(path.join(subB, 'panel.html'), '<button>B</button>');
    fs.writeFileSync(
      path.join(subA, 'ui-probe.config.json'),
      JSON.stringify({
        targets: [
          { name: 'dup', path: 'panel.html', layers: [0], dwellMs: 1200, clock: 'real' },
          { name: 'dup', path: '../b/panel.html' },
        ],
      })
    );

    const planOverrides = await loadRunPlan({
      cwd: subA,
      opts: { layers: [1], dwellMs: 500, clock: 'virtual' },
    });
    assert.deepEqual(planOverrides.jobs.map((j) => j.target), ['dup', 'dup-2']);
    assert.deepEqual(planOverrides.jobs[0].layers, [1]);
    assert.equal(planOverrides.jobs[0].dwellMs, 500);
    assert.equal(planOverrides.jobs[0].clock, 'virtual');

    const planSibling = await loadRunPlan({
      cwd: subA,
      targets: ['../b/panel.html'],
    });
    assert.equal(fs.existsSync(path.join(planSibling.rootDir, planSibling.jobs[0].path)), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runner --strict fails report.ok on warnings and joins trailing-slash start.url cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-probe-strict-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'warn.html'),
      `<style>.row{display:flex;gap:8px}.b:active{border:4px solid red;padding:8px}</style>
       <div class="row"><button class="b" type="button">Tap</button><span>Neighbor</span></div>`
    );
    const plan = await loadRunPlan({
      cwd: tmpDir,
      targets: ['warn.html'],
      opts: { viewports: ['320x200'], layers: [1], screenshots: 'never', strict: true },
    });
    const report = await runSuite(plan);
    assert.equal(report.summary.errors, 0);
    assert.ok(report.summary.warnings >= 1, 'Expected warning on :hover:active sibling shift');
    assert.equal(report.ok, false, '--strict should set report.ok to false when warnings exist');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('startCommandServer drains >100KB stdout without deadlocking and shuts down cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-probe-srv-'));
  const scriptPath = path.join(tmpDir, 'noisy-server.mjs');
  const http = await import('node:http');
  const s = http.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const freePort = s.address().port;
  await new Promise((r) => s.close(r));

  fs.writeFileSync(
    scriptPath,
    `import http from 'node:http';
const server = http.createServer((req, res) => { res.end('ok'); });
server.listen(${freePort}, '127.0.0.1', () => {
  for (let i = 0; i < 128; i++) process.stdout.write('log-line-' + i + '-' + 'x'.repeat(1024) + '\\n');
});`
  );

  const srv = await startCommandServer(
    { command: `node ${JSON.stringify(scriptPath)}`, url: `http://127.0.0.1:${freePort}/`, timeoutMs: 5000 },
    tmpDir
  );
  try {
    const res = await fetch(`http://127.0.0.1:${freePort}/`);
    assert.equal(res.status, 200);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('HTTP 404 navigation produces http-error and fails job', async () => {
  const http = await import('node:http');
  const server = http.createServer((req, res) => {
    res.writeHead(404);
    res.end('Not Found');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    const plan = await loadRunPlan({
      cwd: pkgRoot,
      targets: [`http://127.0.0.1:${port}/missing-page`],
      opts: { viewports: ['320x240'], layers: [0, 1], screenshots: 'never' },
    });
    const report = await runSuite(plan);
    assert.equal(report.ok, false);
    assert.ok(report.jobs[0].findings.some((f) => f.rule === 'http-error'));
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('L0 catches dynamically mounted animated node recreated on later ticks', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-probe-dyn-anim-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'dyn-anim.html'),
      `<style>
        .dot { display:inline-block; width:8px; height:8px; animation: spin 1s linear infinite; }
        @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
      </style>
      <div id="mount"></div>
      <script>
        setTimeout(() => {
          document.getElementById('mount').innerHTML = '<span class="badge"><i class="dot"></i>Live</span>';
        }, 600);
        setTimeout(() => {
          document.getElementById('mount').innerHTML = '<span class="badge"><i class="dot"></i>Live</span>';
        }, 1200);
      </script>`
    );
    const plan = await loadRunPlan({
      cwd: tmpDir,
      targets: ['dyn-anim.html'],
      opts: { viewports: ['320x200'], layers: [0], dwellMs: 2000, screenshots: 'never' },
    });
    const report = await runSuite(plan);
    assert.equal(report.ok, false);
    assert.ok(report.jobs[0].findings.some((f) => f.rule === 'dom-churn-recreate'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('L2 avoids false positive when button center is occluded and catches 3s polling in standalone L2 mode', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-probe-l2-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'occluded.html'),
      `<style>
        body { margin: 20px; position: relative; }
        .wrap { position: relative; width: 120px; height: 40px; }
        #btn { width: 100%; height: 100%; }
        .cover { position: absolute; left: 40px; top: 0; width: 40px; height: 40px; background: rgba(0,0,0,0.2); }
      </style>
      <div class="wrap">
        <button id="btn" type="button">Occluded Center</button>
        <div class="cover"></div>
      </div>`
    );
    const occPlan = await loadRunPlan({
      cwd: tmpDir,
      targets: ['occluded.html'],
      opts: { viewports: ['320x200'], layers: [2], dwellMs: 1200, screenshots: 'never' },
    });
    const occReport = await runSuite(occPlan);
    assert.equal(occReport.jobs[0].findings.length, 0, `Expected 0 findings, got ${JSON.stringify(occReport.jobs[0].findings)}`);

    fs.writeFileSync(
      path.join(tmpDir, 'poll3s.html'),
      `<ul id="list"></ul>
       <script>
         function draw() {
           document.getElementById('list').innerHTML = '<li><button type="button" style="width:120px;height:36px">Row</button></li>';
         }
         draw();
         setInterval(draw, 3000);
       </script>`
    );
    const pollPlan = await loadRunPlan({
      cwd: tmpDir,
      targets: ['poll3s.html'],
      opts: { viewports: ['320x200'], layers: [2], dwellMs: 3500, screenshots: 'never' },
    });
    const pollReport = await runSuite(pollPlan);
    assert.ok(
      pollReport.jobs[0].findings.some((f) => f.rule === 'hover-dwell-unstable'),
      `Expected standalone L2 with dwellMs=3500 to catch 3s polling, got ${JSON.stringify(pollReport.jobs[0].findings)}`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('config ../ path loads 200 OK in runSuite and start.url subpath preserves relative prefix', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-probe-paths-'));
  const http = await import('node:http');
  const seenUrls = [];
  const server = http.createServer((req, res) => {
    seenUrls.push(req.url);
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<button type="button">Settings</button>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    const subA = path.join(tmpDir, 'a');
    const subB = path.join(tmpDir, 'b');
    fs.mkdirSync(subA, { recursive: true });
    fs.mkdirSync(subB, { recursive: true });
    fs.writeFileSync(path.join(subA, 'panel.html'), '<button type="button">A</button>');
    fs.writeFileSync(path.join(subB, 'panel.html'), '<button type="button">B</button>');
    fs.writeFileSync(
      path.join(subA, 'ui-probe.config.json'),
      JSON.stringify({
        targets: [
          { name: 'local-a', path: 'panel.html' },
          { name: 'sibling-b', path: '../b/panel.html' },
        ],
      })
    );
    const cfgPlan = await loadRunPlan({ cwd: subA, opts: { layers: [0, 1], dwellMs: 200, screenshots: 'never' } });
    const cfgReport = await runSuite(cfgPlan);
    assert.equal(cfgReport.ok, true, `Sibling ../ path failed: ${JSON.stringify(cfgReport.jobs)}`);

    const subpathCfg = path.join(tmpDir, 'subpath.config.json');
    fs.writeFileSync(
      subpathCfg,
      JSON.stringify({
        start: { command: 'node -e "setInterval(() => {}, 1000)"', url: `http://127.0.0.1:${port}/app/` },
        targets: [{ name: 'settings', path: 'settings' }],
      })
    );
    const subPlan = await loadRunPlan({ cwd: tmpDir, opts: { config: subpathCfg, layers: [1], screenshots: 'never' } });
    const subReport = await runSuite(subPlan);
    assert.equal(subReport.ok, true);
    assert.ok(seenUrls.includes('/app/settings'), `Expected /app/settings, saw ${JSON.stringify(seenUrls)}`);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseViewport, --viewports validation, and flag-only runCli without explicit run subcommand', async () => {
  assert.throws(() => parseViewport('0x0'), />= 1/);
  assert.throws(() => parseViewport({ width: 0, height: 100 }), />= 1/);
  assert.throws(() => parseArgs(['run', '--viewports', '']), /--viewports/);
  assert.throws(() => parseArgs(['run', '--viewports', ',']), /--viewports/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-probe-cli-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'ok.html'), '<button type="button">OK</button>');
    const cfgPath = path.join(tmpDir, 'ui-probe.config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        targets: [{ name: 'ok', path: 'ok.html', layers: [1], screenshots: 'never' }],
      })
    );
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execFileAsync = promisify(execFile);
    const { stdout } = await execFileAsync(
      process.execPath,
      [path.join(pkgRoot, 'bin/ui-probe.mjs'), '--config', cfgPath, '--screenshots', 'never', '--json'],
      { cwd: tmpDir }
    );
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.summary.totalJobs, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('clickable cursor:pointer divs are caught by L0, L1, and L2 without button/role', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-probe-ptr-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'ptr-churn.html'),
      `<div id="list"></div>
       <script>
         function draw() {
           document.getElementById('list').innerHTML =
             '<div class="card" style="cursor:pointer;padding:8px">Clickable Card</div>';
         }
         draw();
         setInterval(draw, 500);
       </script>`
    );
    fs.writeFileSync(
      path.join(tmpDir, 'ptr-jitter.html'),
      `<style>
         .card { cursor: pointer; padding: 10px 16px; border: 1px solid #ccc; display: inline-block; }
         .card:hover { transform: translateY(-6px); }
       </style>
       <div class="card">Jitter Card</div>`
    );

    const planChurn = await loadRunPlan({
      cwd: tmpDir,
      targets: ['ptr-churn.html'],
      opts: { viewports: ['320x200'], layers: [0, 2], dwellMs: 1200, screenshots: 'never' },
    });
    const rChurn = await runSuite(planChurn);
    const rulesChurn = rChurn.jobs[0].findings.map((f) => f.rule);
    assert.ok(rulesChurn.includes('dom-churn-recreate'), `L0 missed cursor:pointer churn: ${rulesChurn}`);
    assert.ok(rulesChurn.includes('hover-dwell-unstable'), `L2 missed cursor:pointer dwell: ${rulesChurn}`);

    const planJitter = await loadRunPlan({
      cwd: tmpDir,
      targets: ['ptr-jitter.html'],
      opts: { viewports: ['320x200'], layers: [1, 2], dwellMs: 500, screenshots: 'never' },
    });
    const rJitter = await runSuite(planJitter);
    const rulesJitter = rJitter.jobs[0].findings.map((f) => f.rule);
    assert.ok(rulesJitter.includes('hover-pointer-escape'), `L1 missed cursor:pointer escape: ${rulesJitter}`);
    assert.ok(rulesJitter.includes('hover-edge-oscillation'), `L2 missed cursor:pointer oscillation: ${rulesJitter}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('L1 catches sibling-layout-shift on large DOM (>250 elements) and ignores input overflow & opacity:0 popovers', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-probe-large-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'large-dom.html'),
      `<style>
         .row { display: flex; gap: 8px; }
         .grow:hover { border: 4px solid red; padding: 8px; }
       </style>
       <div id="filler"></div>
       <div class="row"><button class="grow" type="button">Btn</button><span>Neighbor</span></div>
       <script>
         const f = document.getElementById('filler');
         for (let i = 0; i < 260; i++) {
           const d = document.createElement('div');
           d.style.cssText = 'width:10px;height:2px;display:inline-block;';
           f.appendChild(d);
         }
       </script>`
    );
    const largePlan = await loadRunPlan({
      cwd: tmpDir,
      targets: ['large-dom.html'],
      opts: { viewports: ['400x300'], layers: [1], screenshots: 'never' },
    });
    const largeReport = await runSuite(largePlan);
    assert.ok(
      largeReport.jobs[0].findings.some((f) => f.rule === 'sibling-layout-shift'),
      `L1 missed sibling shift past 200 DOM elements: ${JSON.stringify(largeReport.jobs[0].findings)}`
    );

    fs.writeFileSync(
      path.join(tmpDir, 'form-popover.html'),
      `<style>
         html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; }
         .popover { position: fixed; top: 10px; left: 0; opacity: 0; pointer-events: none; }
         .popover .inner { width: 900px; height: 20px; }
       </style>
       <input type="text" style="width:120px" value="This is a very long text string inside a narrow input control">
       <div class="popover"><div class="inner">Hidden overflowing child</div></div>`
    );
    const formPlan = await loadRunPlan({
      cwd: tmpDir,
      targets: ['form-popover.html'],
      opts: { viewports: ['320x200'], layers: [1], screenshots: 'never' },
    });
    const formReport = await runSuite(formPlan);
    assert.equal(
      formReport.jobs[0].findings.length,
      0,
      `Expected 0 findings on form input + opacity:0 popover, got ${JSON.stringify(formReport.jobs[0].findings)}`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mixed config paths (/panel.html + ../b), CLI local file with start.url, and spaces/# in filename', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-probe-mixed-'));
  const http = await import('node:http');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<button type="button">Remote</button>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    const subA = path.join(tmpDir, 'a');
    const subB = path.join(tmpDir, 'b');
    fs.mkdirSync(subA, { recursive: true });
    fs.mkdirSync(subB, { recursive: true });
    fs.writeFileSync(path.join(subA, 'panel.html'), '<button type="button">A</button>');
    fs.writeFileSync(path.join(subB, 'panel.html'), '<button type="button">B</button>');
    fs.writeFileSync(path.join(subA, 'my page #1.html'), '<button type="button">Encoded</button>');

    const mixedCfg = path.join(subA, 'mixed.config.json');
    fs.writeFileSync(
      mixedCfg,
      JSON.stringify({
        targets: [
          { name: 'root-rel', path: '/panel.html' },
          { name: 'parent-rel', path: '../b/panel.html' },
        ],
      })
    );
    const mixedPlan = await loadRunPlan({
      cwd: subA,
      opts: { config: mixedCfg, layers: [1], screenshots: 'never' },
    });
    const mixedReport = await runSuite(mixedPlan);
    assert.equal(mixedReport.ok, true, `Mixed config paths failed: ${JSON.stringify(mixedReport.jobs)}`);

    const startCfg = path.join(subA, 'start.config.json');
    fs.writeFileSync(
      startCfg,
      JSON.stringify({
        start: { command: 'node -e "setInterval(() => {}, 1000)"', url: `http://127.0.0.1:${port}/` },
        targets: [{ name: 'remote', path: '/' }],
      })
    );
    const localWithStartPlan = await loadRunPlan({
      cwd: subA,
      targets: ['my page #1.html'],
      opts: { config: startCfg, layers: [1], screenshots: 'never' },
    });
    const localWithStartReport = await runSuite(localWithStartPlan);
    assert.equal(localWithStartReport.ok, true, `Local file + # space + start.url failed: ${JSON.stringify(localWithStartReport.jobs)}`);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('L0 counts all 5 unkeyed items, dialogs do not hang, --ignore preserves :is(...) commas, and missing url/path fails', async () => {
  assert.deepEqual(parseArgs(['run', '--ignore', ':is(.a, .b), .c']).opts.ignore, [':is(.a, .b)', '.c']);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-probe-misc-'));
  try {
    await assert.rejects(
      () => loadRunPlan({ cwd: tmpDir, targets: [], opts: {} }) // tested cleanly below with bad config
    );

    const badCfg = path.join(tmpDir, 'bad.json');
    fs.writeFileSync(badCfg, JSON.stringify({ targets: [{ name: 'broken' }] }));
    await assert.rejects(
      () => loadRunPlan({ cwd: tmpDir, opts: { config: badCfg } }),
      /must specify either "url" or "path"/
    );

    fs.writeFileSync(
      path.join(tmpDir, 'five-unkeyed.html'),
      `<ul id="list"></ul>
       <script>
         alert('hello');
         function draw() {
           document.getElementById('list').innerHTML = Array.from({ length: 5 }, (_, i) =>
             '<li><button type="button">Row ' + i + '</button></li>'
           ).join('');
         }
         draw();
         setInterval(draw, 500);
       </script>`
    );
    const plan = await loadRunPlan({
      cwd: tmpDir,
      targets: ['five-unkeyed.html'],
      opts: { viewports: ['320x240'], layers: [0], dwellMs: 1200, screenshots: 'never' },
    });
    const report = await runSuite(plan);
    const finding = report.jobs[0].findings.find((f) => f.rule === 'dom-churn-recreate');
    assert.ok(finding, 'Expected dom-churn-recreate on 5-item unkeyed list');
    assert.ok(
      finding.evidence.recreatedCount >= 5,
      `Expected recreatedCount >= 5 across items, got ${finding.evidence.recreatedCount}`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('scale & regression: ~1500-node SPA catches ancestor tooltip overflow, :hover escape, :active shift, L2 edge oscillation, and 300-row keyed L0 churn quickly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-probe-scale-'));
  try {
    const cells = [];
    for (let i = 0; i < 80; i++) {
      cells.push(`
        <div class="c c-${i % 15}"><div class="d1"><div class="d2"><div class="d3"><div class="d4">
        <div class="d5"><div class="d6"><div class="d7"><div class="d8"><div class="d9">
          <span class="lbl"><i></i>${i}</span>
          <button type="button" class="b b-${i % 15}">B${i}</button>
        </div></div></div></div></div></div></div></div></div></div>`);
    }
    cells[9] = `
      <div class="c card-tip"><div class="d1"><div class="d2">
        <button type="button" class="b-tip">TipBtn</button>
        <div class="tip">Overflowing tooltip panel</div>
      </div></div></div>`;
    cells[10] = `
      <div class="c"><button type="button" class="escape-b">EscapeBtn</button></div>`;
    cells[11] = `
      <div class="c"><button type="button" class="active-shift">ActiveBtn</button><span class="sib">Sib</span></div>`;

    fs.writeFileSync(
      path.join(tmpDir, 'scale-spa.html'),
      `<!doctype html><meta charset="utf-8">
       <style>
         * { box-sizing: border-box; margin: 0; padding: 0; }
         body { width: 1280px; height: 800px; overflow: hidden; display: grid; grid-template-columns: repeat(10, 1fr); grid-template-rows: repeat(8, 1fr); font: 11px/1.2 sans-serif; }
         .c { position: relative; border: 1px solid #eee; display: flex; align-items: center; padding: 2px; }
         button { font-size: 10px; padding: 2px 6px; border: 1px solid #bbb; background: #fafafa; }
         button:hover { background: #e8e8e8; }
         .tip { display: none; position: absolute; left: 40px; top: 0; width: 220px; background: #111; color: #fff; }
         .card-tip:hover .tip { display: block; }
         .escape-b:hover { transform: translateY(-6px); }
         .active-shift:active { border: 4px solid #c00; padding: 8px; }
       </style>
       <body>${cells.join('')}</body>`
    );

    fs.writeFileSync(
      path.join(tmpDir, 'keyed-300.html'),
      `<ul id="list"></ul>
       <script>
         let rev = false;
         function draw() {
           rev = !rev;
           const rows = [];
           for (let k = 0; k < 300; k++) {
             const i = rev ? (299 - k) : k;
             rows.push('<li data-id="r-' + i + '"><button type="button">Row ' + i + '</button></li>');
           }
           document.getElementById('list').innerHTML = rows.join('');
         }
         draw();
         setInterval(draw, 500);
       </script>`
    );

    const spaPlan = await loadRunPlan({
      cwd: tmpDir,
      targets: ['scale-spa.html'],
      opts: { viewports: ['1280x800'], layers: [0, 1, 2], dwellMs: 1200, screenshots: 'never' },
    });
    const spaReport = await runSuite(spaPlan);
    const spaRules = spaReport.jobs[0].findings.map((f) => f.rule);
    assert.ok(spaRules.includes('hover-layout-overflow'), `Expected hover-layout-overflow, got ${spaRules}`);
    assert.ok(spaRules.includes('hover-pointer-escape'), `Expected hover-pointer-escape, got ${spaRules}`);
    assert.ok(spaRules.includes('sibling-layout-shift'), `Expected sibling-layout-shift on :active, got ${spaRules}`);
    assert.ok(spaRules.includes('hover-edge-oscillation'), `Expected hover-edge-oscillation in L2, got ${spaRules}`);
    assert.ok(
      spaReport.jobs[0].durationMs < 6000,
      `Expected ~1500-node SPA L0+L1+L2 to complete < 6000ms, took ${spaReport.jobs[0].durationMs}ms`
    );

    const churnPlan = await loadRunPlan({
      cwd: tmpDir,
      targets: ['keyed-300.html'],
      opts: { viewports: ['400x300'], layers: [0], dwellMs: 1200, screenshots: 'never' },
    });
    const churnReport = await runSuite(churnPlan);
    const churnFinding = churnReport.jobs[0].findings.find((f) => f.rule === 'dom-churn-recreate');
    assert.ok(churnFinding, 'Expected dom-churn-recreate on 300-row keyed reverse list');
    assert.ok(
      churnFinding.evidence.recreatedCount >= 300,
      `Expected recreatedCount >= 300, got ${churnFinding.evidence.recreatedCount}`
    );
    assert.ok(
      churnReport.jobs[0].durationMs < 6000,
      `Expected 300-row keyed L0 churn to complete < 6000ms, took ${churnReport.jobs[0].durationMs}ms`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('L0 honors ancestor --ignore selector and catches real fetch() async churn under virtual clock', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-probe-l0-io-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'ignored-ancestor.html'),
      `<div class="debug-panel"><ul id="dbg"></ul></div>
       <script>
         function draw() {
           document.getElementById('dbg').innerHTML = '<li><button type="button">Log line</button></li>';
         }
         draw();
         setInterval(draw, 500);
       </script>`
    );

    const ignorePlan = await loadRunPlan({
      cwd: tmpDir,
      targets: ['ignored-ancestor.html'],
      opts: { viewports: ['320x200'], layers: [0], dwellMs: 1200, ignore: ['.debug-panel'], screenshots: 'never' },
    });
    const ignoreReport = await runSuite(ignorePlan);
    assert.equal(ignoreReport.ok, true, `Ignored ancestor container should pass, got ${JSON.stringify(ignoreReport.jobs[0].findings)}`);
    assert.equal(ignoreReport.jobs[0].findings.length, 0);

    fs.writeFileSync(path.join(tmpDir, 'data.json'), JSON.stringify({ items: ['Alpha', 'Beta'] }));
    fs.writeFileSync(
      path.join(tmpDir, 'fetch-churn.html'),
      `<ul id="feed"></ul>
       <script>
         let tick = 0;
         function poll() {
           tick += 1;
           fetch('./data.json?t=' + tick)
             .then((r) => r.json())
             .then((data) => {
               document.getElementById('feed').innerHTML = data.items
                 .map((label, i) => '<li data-id="f-' + i + '"><button type="button">' + label + ' #' + tick + '</button></li>')
                 .join('');
             });
         }
         poll();
         setInterval(poll, 500);
       </script>`
    );

    const fetchPlan = await loadRunPlan({
      cwd: tmpDir,
      targets: ['fetch-churn.html'],
      opts: { viewports: ['320x200'], layers: [0], dwellMs: 1500, clock: 'virtual', screenshots: 'never' },
    });
    const fetchReport = await runSuite(fetchPlan);
    const fetchFinding = fetchReport.jobs[0].findings.find((f) => f.rule === 'dom-churn-recreate');
    assert.ok(
      fetchFinding,
      `Expected dom-churn-recreate for async fetch() under virtual clock, got ${JSON.stringify(fetchReport.jobs[0].findings)}`
    );
    assert.ok(
      fetchFinding.evidence.recreatedCount >= 4,
      `Expected recreatedCount >= 4 across fetch polls, got ${fetchFinding.evidence.recreatedCount}`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('invalid concurrency is rejected up front and the text report tolerates missing jobs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-probe-conc-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'page.html'), '<button>ok</button>');
    for (const bad of [0, -2, 'auto', 1.5]) {
      fs.writeFileSync(
        path.join(tmpDir, 'ui-probe.config.json'),
        JSON.stringify({ concurrency: bad, targets: [{ name: 'p', path: 'page.html' }] })
      );
      await assert.rejects(
        () => loadRunPlan({ cwd: tmpDir, targets: [], opts: {} }),
        /concurrency/,
        `Expected concurrency ${JSON.stringify(bad)} to be rejected`
      );
    }
    const text = formatHumanReport({
      summary: { passedJobs: 0, totalJobs: 1, errors: 0, warnings: 0 },
      concurrency: 1,
      wallMs: 1,
      jobs: [null],
    });
    assert.match(text, /0\/1 passed/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('L1 forces :focus and ancestor :focus-within, not only :focus-visible', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-probe-focus-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'focus.html'),
      `<style>
        body { margin: 20px; font: 14px sans-serif; }
        .row { display: flex; gap: 8px; }
        button { border: 1px solid #333; padding: 4px 8px; background: #eee; }
        #f1:focus { border-width: 8px; }
        .wrap:focus-within { padding: 20px; }
      </style>
      <div class="row"><button id="f1">focus rule</button><span class="sib">neighbor A</span></div>
      <div class="wrap row"><button id="f2">focus-within rule</button><span class="sib2">neighbor B</span></div>`
    );
    const plan = await loadRunPlan({
      cwd: tmpDir,
      targets: ['focus.html'],
      opts: { viewports: ['400x240'], layers: [1], screenshots: 'never' },
    });
    const report = await runSuite(plan);
    const shifts = report.jobs[0].findings.filter((f) => f.rule === 'sibling-layout-shift');
    assert.ok(shifts.some((f) => f.selector === 'button#f1'), `Expected :focus shift on #f1, got ${JSON.stringify(report.jobs[0].findings)}`);
    assert.ok(shifts.some((f) => f.selector === 'button#f2'), `Expected :focus-within shift on #f2, got ${JSON.stringify(report.jobs[0].findings)}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('virtual-clock L1 re-measures baselines when data renders mid-probe; ready gate and io-pending warning', async () => {
  const http = await import('node:http');
  const buttons = Array.from({ length: 40 }, (_, i) => `<button class="b">btn ${i}</button>`).join('');
  const midProbePage = `<style>
      body { margin: 0; font: 14px sans-serif; }
      #banner { height: 120px; background: #fcc; }
      button { margin: 4px; padding: 6px 10px; }
      button:hover { color: red; }
    </style>
    <div id="slot"></div>${buttons}
    <script>
      // Simulate data that lands while L1 is running: start the request when the probe's
      // no-transition style appears, then render a banner that pushes every button down.
      new MutationObserver((recs, mo) => {
        if (!document.getElementById('__ui_probe_no_transition')) return;
        mo.disconnect();
        fetch('/api').then((r) => r.json()).then(() => {
          const b = document.createElement('div');
          b.id = 'banner';
          document.getElementById('slot').appendChild(b);
        });
      }).observe(document.head, { childList: true });
    </script>`;
  const latePage = `<style>
      body { margin: 0; font: 14px sans-serif; }
      .row { display: flex; gap: 8px; }
      #late-btn { border: 1px solid #333; }
      #late-btn:hover { border-width: 6px; }
    </style>
    <div id="root"></div>
    <script>
      fetch('/slow').then((r) => r.json()).then(() => {
        document.getElementById('root').innerHTML =
          '<div class="row"><button id="late-btn">late</button><span class="sib">neighbor</span></div><p id="loaded">ok</p>';
      });
    </script>`;
  const server = http.createServer((req, res) => {
    if (req.url === '/api') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[1,2,3]');
    } else if (req.url === '/slow') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      }, 700);
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(req.url.startsWith('/late') ? latePage : midProbePage);
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-probe-ready-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'ui-probe.config.mjs'),
      `export default {
        viewports: ['400x600'],
        layers: [1],
        screenshots: 'never',
        targets: [
          { name: 'mid', url: '${base}/mid' },
          { name: 'late-noready', url: '${base}/late' },
          { name: 'late-idle', url: '${base}/late', ready: { networkIdle: true, timeoutMs: 5000 } },
          { name: 'late-selector', url: '${base}/late', ready: { selector: '#loaded', timeoutMs: 5000 } },
          { name: 'late-timeout', url: '${base}/late', ready: { selector: '#never', timeoutMs: 150 } },
        ],
      };`
    );
    const plan = await loadRunPlan({ cwd: tmpDir, targets: [], opts: {} });
    const report = await runSuite(plan);
    const rules = (name) => report.jobs.find((j) => j.target === name).findings.map((f) => f.rule);

    const mid = report.jobs.find((j) => j.target === 'mid').findings;
    assert.ok(
      !mid.some((f) => f.rule === 'hover-pointer-escape' || f.rule === 'hover-hit-occluded' || f.rule === 'sibling-layout-shift'),
      `Expected no false positives from a mid-probe render, got ${JSON.stringify(mid)}`
    );

    assert.ok(rules('late-noready').includes('io-pending'), `Expected io-pending, got ${rules('late-noready')}`);
    assert.ok(!rules('late-noready').includes('sibling-layout-shift'));
    for (const name of ['late-idle', 'late-selector']) {
      assert.ok(rules(name).includes('sibling-layout-shift'), `Expected ${name} to probe the loaded button, got ${rules(name)}`);
      assert.ok(!rules(name).includes('io-pending') && !rules(name).includes('ready-timeout'), `${name}: ${rules(name)}`);
    }
    assert.ok(rules('late-timeout').includes('ready-timeout'), `Expected ready-timeout, got ${rules('late-timeout')}`);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('startCommandServer close() kills background children after the shell wrapper exits', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-probe-orphan-'));
  const http = await import('node:http');
  const s = http.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const freePort = s.address().port;
  await new Promise((r) => s.close(r));
  const scriptPath = path.join(tmpDir, 'bg-server.mjs');
  fs.writeFileSync(
    scriptPath,
    `import http from 'node:http';
http.createServer((req, res) => res.end('ok')).listen(${freePort}, '127.0.0.1');`
  );
  try {
    const srv = await startCommandServer(
      { command: `node ${JSON.stringify(scriptPath)} & sleep 0.3`, url: `http://127.0.0.1:${freePort}/`, timeoutMs: 5000 },
      tmpDir
    );
    await new Promise((r) => setTimeout(r, 600)); // wrapper shell has exited; server lives on in the group
    await srv.close();
    await assert.rejects(
      () => fetch(`http://127.0.0.1:${freePort}/`, { signal: AbortSignal.timeout(1000) }),
      'Background server should be gone after close()'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
