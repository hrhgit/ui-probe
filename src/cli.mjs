import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { findConfigFile, loadRunPlan } from './config.mjs';
import { resolveChromiumExecutable, runSuite } from './runner.mjs';
import { formatHumanReport } from './report.mjs';

const require = createRequire(import.meta.url);

function getSelfVersion() {
  try {
    const pkgPath = require.resolve('../package.json');
    return JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
  } catch {
    return '0.0.0';
  }
}

export function splitCssSelectorList(str) {
  const result = [];
  let depthParen = 0;
  let depthBracket = 0;
  let quote = null;
  let escaped = false;
  let start = 0;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(') {
      depthParen++;
    } else if (ch === ')' && depthParen > 0) {
      depthParen--;
    } else if (ch === '[') {
      depthBracket++;
    } else if (ch === ']' && depthBracket > 0) {
      depthBracket--;
    } else if (ch === ',' && depthParen === 0 && depthBracket === 0) {
      const part = str.slice(start, i).trim();
      if (part) result.push(part);
      start = i + 1;
    }
  }
  const tail = str.slice(start).trim();
  if (tail) result.push(tail);
  return result;
}

const VALID_THEMES = new Set(['light', 'dark', 'no-preference']);

function printHelp() {
  process.stdout.write(`ui-probe - Headless concurrent UI interaction probe

Usage:
  ui-probe doctor [--chromium <path>] [--json]
  ui-probe run [targets...] [options]

Options:
  --config <path>          Config file (.mjs/.js/.json); auto-discovered if omitted
  --filter <substr>        Filter jobs by id, target name, or target:state
  --concurrency <n>        Concurrent BrowserContexts (default: min(cpus, 6))
  --layers <csv>           Comma-separated layers: 0,1,2 (default: 0,1)
  --mouse                  Enable Layer 2 real mouse verification
  --dwell <ms>             Layer 0 observation duration in ms (default: 3500)
  --clock <virtual|real>   Timer mode (default: virtual)
  --viewports <csv>        Override viewports, e.g. 320x280,1280x800
  --themes <csv>           Override themes, e.g. light,dark
  --preload <path>         Preload script path (repeatable)
  --ignore <csv>           Additional CSS selectors to ignore
  --screenshots <mode>     fail | always | never (default: fail)
  --screenshot-dir <dir>   Screenshot output directory (default: .ui-probe-shots)
  --wait-for <selector>    Wait until selector exists before probing (opt-in readiness)
  --network-idle           Wait until no fetch/XHR (incl. body reads) is in flight before probing
  --ready-timeout <ms>     Max readiness wait in ms (default: 10000)
  --chromium <path>        Explicit Chromium executable path
  --json                   Output JSON report on stdout
  --strict                 Treat warnings as failures (exit code 1)
  -v, --version            Show version
  -h, --help               Show this help
`);
}

export function parseArgs(argv) {
  const positionals = [];
  const opts = {
    preload: [],
    ignore: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    if (arg === '-v' || arg === '--version') {
      opts.version = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }

    const eqIdx = arg.indexOf('=');
    const key = eqIdx >= 0 ? arg.slice(2, eqIdx) : arg.slice(2);
    const nextVal = () => {
      if (eqIdx >= 0) return arg.slice(eqIdx + 1);
      if (i + 1 >= argv.length) throw new Error(`Missing value for --${key}`);
      return argv[++i];
    };

    switch (key) {
      case 'mouse':
        opts.mouse = true;
        break;
      case 'json':
        opts.json = true;
        break;
      case 'strict':
        opts.strict = true;
        break;
      case 'config':
        opts.config = nextVal();
        break;
      case 'filter':
        opts.filter = nextVal();
        break;
      case 'concurrency': {
        const n = Number(nextVal());
        if (!Number.isInteger(n) || n < 1) throw new Error('--concurrency must be a positive integer');
        opts.concurrency = n;
        break;
      }
      case 'layers': {
        const parts = nextVal().split(',').map((s) => s.trim());
        if (!parts.length || parts.some((p) => !/^[012]$/.test(p))) {
          throw new Error('--layers must be a comma-separated list of 0, 1, 2');
        }
        opts.layers = [...new Set(parts.map(Number))];
        break;
      }
      case 'dwell': {
        const ms = Number(nextVal());
        if (!Number.isFinite(ms) || ms < 100) throw new Error('--dwell must be >= 100ms');
        opts.dwellMs = ms;
        break;
      }
      case 'clock': {
        const mode = nextVal();
        if (mode !== 'virtual' && mode !== 'real') throw new Error('--clock must be virtual or real');
        opts.clock = mode;
        break;
      }
      case 'viewports': {
        const viewports = nextVal().split(',').map((s) => s.trim()).filter(Boolean);
        if (!viewports.length) throw new Error('--viewports requires at least one WxH value');
        opts.viewports = viewports;
        break;
      }
      case 'themes': {
        const themes = nextVal().split(',').map((s) => s.trim()).filter(Boolean);
        if (!themes.length || themes.some((t) => !VALID_THEMES.has(t))) {
          throw new Error('--themes must be light, dark, or no-preference');
        }
        opts.themes = themes;
        break;
      }
      case 'preload':
        opts.preload.push(nextVal());
        break;
      case 'ignore':
        opts.ignore.push(...splitCssSelectorList(nextVal()));
        break;
      case 'screenshots': {
        const s = nextVal();
        if (!['fail', 'always', 'never'].includes(s)) throw new Error('--screenshots must be fail, always, or never');
        opts.screenshots = s;
        break;
      }
      case 'screenshot-dir':
        opts.screenshotDir = nextVal();
        break;
      case 'wait-for': {
        const sel = nextVal().trim();
        if (!sel) throw new Error('--wait-for requires a CSS selector');
        opts.waitFor = sel;
        break;
      }
      case 'network-idle':
        opts.networkIdle = true;
        break;
      case 'ready-timeout': {
        const ms = Number(nextVal());
        if (!Number.isFinite(ms) || ms < 0) throw new Error('--ready-timeout must be a non-negative number of ms');
        opts.readyTimeout = ms;
        break;
      }
      case 'chromium':
        opts.chromium = nextVal();
        break;
      default:
        throw new Error(`Unknown option: --${key}`);
    }
  }

  return { positionals, opts };
}

function getPlaywrightVersion() {
  try {
    const pkgPath = require.resolve('playwright-core/package.json');
    return JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
  } catch {
    return null;
  }
}

function runDoctor(opts) {
  const cwd = process.cwd();
  const chromium = resolveChromiumExecutable(opts.chromium);
  const configFile = findConfigFile(cwd);
  const info = {
    ok: Boolean(chromium.resolvedPath && fs.existsSync(chromium.resolvedPath)),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    cpus: os.cpus().length,
    playwrightVersion: getPlaywrightVersion(),
    chromium: chromium.resolvedPath || null,
    chromiumSource: chromium.source,
    configFile: configFile || null,
  };

  if (opts.json) {
    process.stdout.write(JSON.stringify(info, null, 2) + '\n');
  } else {
    process.stdout.write([
      `ui-probe doctor`,
      `  node:       ${info.node} (${info.platform}, ${info.cpus} CPUs)`,
      `  playwright: ${info.playwrightVersion || 'missing'}`,
      `  chromium:   ${info.chromium || 'NOT FOUND'} (${info.chromiumSource})`,
      `  config:     ${info.configFile || '(none in cwd)'}`,
      `  status:     ${info.ok ? 'READY' : 'MISSING CHROMIUM'}`,
    ].join('\n') + '\n');
  }
  return info.ok ? 0 : 1;
}

export async function runCli(argv) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`ui-probe error: ${err.message}\n`);
    return 2;
  }

  const { positionals, opts } = parsed;
  if (opts.version) {
    process.stdout.write(getSelfVersion() + '\n');
    return 0;
  }
  if (argv.length === 0 || opts.help) {
    printHelp();
    return 0;
  }

  const subcommand = positionals[0];
  if (subcommand === 'doctor') {
    return runDoctor(opts);
  }

  const targets = subcommand === 'run' ? positionals.slice(1) : positionals;

  let plan;
  try {
    plan = await loadRunPlan({ cwd: process.cwd(), targets, opts });
  } catch (err) {
    process.stderr.write(`ui-probe config error: ${err.message}\n`);
    return 2;
  }

  if (plan.jobs.length === 0) {
    process.stderr.write('ui-probe config error: no jobs matched the given targets/filter\n');
    return 2;
  }

  let report;
  try {
    report = await runSuite(plan);
  } catch (err) {
    process.stderr.write(`ui-probe runtime error: ${err.stack || err.message}\n`);
    return 2;
  }

  if (plan.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    process.stdout.write(formatHumanReport(report) + '\n');
  }

  if (plan.strict) {
    return report.summary.errors === 0 && report.summary.warnings === 0 ? 0 : 1;
  }
  return report.ok ? 0 : 1;
}
