import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_CONFIG_NAMES = [
  'ui-probe.config.mjs',
  'ui-probe.config.js',
  'ui-probe.config.json',
];

export function findConfigFile(cwd) {
  for (const name of DEFAULT_CONFIG_NAMES) {
    const candidate = path.resolve(cwd, name);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

export function parseViewport(vp) {
  if (typeof vp === 'string') {
    const m = vp.trim().match(/^(\d+)x(\d+)$/i);
    if (!m) throw new Error(`Invalid viewport "${vp}"; expected WxH (e.g. 320x280)`);
    const width = Number(m[1]);
    const height = Number(m[2]);
    if (width < 1 || height < 1) {
      throw new Error(`Invalid viewport "${vp}"; width and height must be >= 1`);
    }
    return { width, height };
  }
  if (vp && typeof vp === 'object' && Number.isFinite(vp.width) && Number.isFinite(vp.height)) {
    const width = Math.round(vp.width);
    const height = Math.round(vp.height);
    if (width < 1 || height < 1) {
      throw new Error(`Invalid viewport specification: width and height must be >= 1`);
    }
    return { width, height };
  }
  throw new Error(`Invalid viewport specification: ${JSON.stringify(vp)}`);
}

function toArray(val) {
  if (val == null) return [];
  return Array.isArray(val) ? val : [val];
}

function resolvePreloadList(items, baseDir) {
  return toArray(items)
    .filter(Boolean)
    .map((p) => {
      const abs = path.isAbsolute(p) ? p : path.resolve(baseDir, p);
      if (!fs.existsSync(abs)) {
        throw new Error(`Preload script not found: ${abs}`);
      }
      return abs;
    });
}

function normalizeStates(rawStates) {
  if (!rawStates) return [{ name: 'default', data: {} }];
  if (Array.isArray(rawStates)) {
    return rawStates.map((s, idx) => {
      if (typeof s === 'string') return { name: s, data: {} };
      return { name: s.name || `state-${idx}`, data: s.data || {} };
    });
  }
  if (typeof rawStates === 'object') {
    return Object.entries(rawStates).map(([name, data]) => ({
      name,
      data: data && typeof data === 'object' ? data : {},
    }));
  }
  throw new Error('Invalid states configuration');
}

function deriveNameFromPath(relPath) {
  const clean = relPath.replace(/^[./]+/, '');
  const parts = clean.split('/').filter(Boolean);
  if (parts.length >= 2 && /^index\.html?$/i.test(parts[parts.length - 1])) {
    return parts[parts.length - 2];
  }
  return path.basename(clean).replace(/\.html?$/i, '') || 'page';
}

const VALID_THEMES = new Set(['light', 'dark', 'no-preference']);

// Normalizes one ready source (global, target, or CLI) to canonical keys so sources can be merged.
// Returns null when unset and false when explicitly disabled.
function readyPartial(raw, label) {
  if (raw == null) return null;
  if (raw === false) return false;
  if (raw === true) return { networkIdle: true };
  if (typeof raw === 'string') return { selector: raw };
  if (typeof raw !== 'object') {
    throw new Error(`Invalid ${label} configuration; expected { selector, networkIdle, timeoutMs, idleMs }`);
  }
  const out = {};
  const selector = raw.selector ?? raw.waitFor;
  if (selector !== undefined) out.selector = selector;
  if (raw.networkIdle !== undefined) out.networkIdle = Boolean(raw.networkIdle);
  if (raw.timeoutMs !== undefined) out.timeoutMs = raw.timeoutMs;
  if (raw.idleMs !== undefined) out.idleMs = raw.idleMs;
  return out;
}

function finalizeReady(merged) {
  if (!merged) return null;
  const selector = merged.selector ?? null;
  const networkIdle = Boolean(merged.networkIdle);
  const timeoutMs = merged.timeoutMs ?? 10000;
  const idleMs = merged.idleMs ?? 500;
  if (selector !== null && (typeof selector !== 'string' || !selector.trim())) {
    throw new Error('ready.selector must be a non-empty CSS selector string');
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new Error('ready.timeoutMs must be a non-negative number');
  }
  if (!Number.isFinite(idleMs) || idleMs < 0) {
    throw new Error('ready.idleMs must be a non-negative number');
  }
  if (!selector && !networkIdle) return null;
  return { selector, networkIdle, timeoutMs, idleMs };
}

function validateThemes(themes) {
  for (const th of themes) {
    if (!VALID_THEMES.has(th)) {
      throw new Error(`Invalid theme "${th}"; expected light, dark, or no-preference`);
    }
  }
  return themes;
}

function commonAncestorDir(dirs) {
  if (!dirs.length) return process.cwd();
  const resolved = dirs.map((d) => path.resolve(d));
  const roots = new Set(resolved.map((d) => path.parse(d).root));
  if (roots.size > 1) {
    throw new Error(`Local target files span different filesystem roots: ${[...roots].join(', ')}`);
  }
  const splitParts = resolved.map((d) => d.split(path.sep));
  const rootPrefix = path.parse(resolved[0]).root;
  const minLen = Math.min(...splitParts.map((p) => p.length));
  const shared = [];
  for (let i = 0; i < minLen; i++) {
    const seg = splitParts[0][i];
    if (splitParts.every((p) => p[i] === seg)) shared.push(seg);
    else break;
  }
  if (shared.length === 0 || (shared.length === 1 && shared[0] === '')) {
    return rootPrefix;
  }
  const joined = shared.join(path.sep);
  return joined.length < rootPrefix.length ? rootPrefix : joined;
}

function expandPositionalTargets(rawTargets, searchDir) {
  const results = [];
  for (const raw of rawTargets) {
    if (/^https?:\/\//i.test(raw)) {
      const u = new URL(raw);
      results.push({
        name: u.pathname === '/' ? u.hostname : path.basename(u.pathname) || u.hostname,
        url: raw,
      });
      continue;
    }

    const hasGlob = /[*?{[]/.test(raw);
    if (hasGlob) {
      const matched = fs.globSync(raw, { cwd: searchDir }).sort();
      if (!matched.length) {
        throw new Error(`Target glob matched no files: ${raw}`);
      }
      for (const rel of matched) {
        const abs = path.resolve(searchDir, rel);
        if (fs.statSync(abs).isFile()) {
          results.push({ name: deriveNameFromPath(rel), absPath: abs });
        }
      }
      continue;
    }

    const abs = path.resolve(searchDir, raw);
    if (!fs.existsSync(abs)) {
      throw new Error(`Target file not found: ${raw}`);
    }
    const relForName = path.relative(searchDir, abs).split(path.sep).join('/');
    results.push({ name: deriveNameFromPath(relForName), absPath: abs });
  }
  return results;
}

export async function loadRunPlan({ cwd, targets = [], opts = {} }) {
  let rawConfig = {};
  let baseDir = cwd;
  let configPath = null;

  if (opts.config) {
    configPath = path.resolve(cwd, opts.config);
    if (!fs.existsSync(configPath)) {
      throw new Error(`Config file not found: ${configPath}`);
    }
  } else if (targets.length === 0) {
    configPath = findConfigFile(cwd);
  }

  if (configPath) {
    baseDir = path.dirname(configPath);
    if (configPath.endsWith('.json')) {
      rawConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } else {
      const mod = await import(`${pathToFileURL(configPath).href}?t=${Date.now()}`);
      rawConfig = mod.default ?? mod;
    }
  }

  const rootDir = path.resolve(baseDir, rawConfig.root || '.');
  const defaultConcurrency = Math.max(1, Math.min(os.cpus().length || 4, 6));
  const concurrency = opts.concurrency ?? rawConfig.concurrency ?? defaultConcurrency;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error(`Invalid concurrency ${JSON.stringify(concurrency)}; expected a positive integer`);
  }

  let layers = opts.layers ?? rawConfig.layers ?? [0, 1];
  layers = [...new Set(layers.map(Number).filter((n) => [0, 1, 2].includes(n)))];
  if (opts.mouse && !layers.includes(2)) {
    layers.push(2);
  }
  layers.sort((a, b) => a - b);

  const dwellMs = opts.dwellMs ?? rawConfig.dwellMs ?? 3500;
  const clock = opts.clock ?? rawConfig.clock ?? 'virtual';
  const maxElements = rawConfig.maxElements ?? 120;
  const deviceScaleFactor = rawConfig.deviceScaleFactor ?? 1;
  const screenshots = opts.screenshots ?? rawConfig.screenshots ?? 'fail';
  const screenshotDir = path.resolve(
    opts.screenshotDir ? cwd : baseDir,
    opts.screenshotDir ?? rawConfig.screenshotDir ?? '.ui-probe-shots'
  );

  const globalPreload = [
    ...resolvePreloadList(rawConfig.preload, baseDir),
    ...resolvePreloadList(opts.preload, cwd),
  ];
  const globalIgnore = [
    ...toArray(rawConfig.ignore),
    ...toArray(opts.ignore),
  ];

  const defaultViewports = (opts.viewports ?? rawConfig.viewports ?? ['1280x800']).map(parseViewport);
  const defaultThemes = validateThemes(opts.themes ?? rawConfig.themes ?? ['light']);

  const cliReady = opts.waitFor || opts.networkIdle || opts.readyTimeout != null
    ? {
        ...(opts.waitFor ? { selector: opts.waitFor } : {}),
        ...(opts.networkIdle ? { networkIdle: true } : {}),
        ...(opts.readyTimeout != null ? { timeoutMs: opts.readyTimeout } : {}),
      }
    : null;
  const globalReady = readyPartial(rawConfig.ready, 'ready');

  const hasStartUrl = Boolean(rawConfig.start && typeof rawConfig.start === 'object' && rawConfig.start.url);

  let configuredTargets = [];
  if (targets.length > 0) {
    configuredTargets = expandPositionalTargets(targets, cwd);
  } else if (Array.isArray(rawConfig.targets) && rawConfig.targets.length > 0) {
    configuredTargets = rawConfig.targets.map((t) => {
      if (!hasStartUrl && !t.url && !t.absPath && t.path) {
        return { ...t, absPath: path.resolve(rootDir, t.path.replace(/^\/+/, '')) };
      }
      return t;
    });
  } else if (Array.isArray(rawConfig.entries) && rawConfig.entries.length > 0) {
    configuredTargets = expandPositionalTargets(rawConfig.entries, rootDir);
  } else if (rawConfig.url) {
    configuredTargets = [{ name: 'app', url: rawConfig.url }];
  } else {
    throw new Error('No targets specified and no ui-probe.config.{mjs,js,json} found');
  }

  const localAbsDirs = configuredTargets
    .filter((t) => t.absPath)
    .map((t) => path.dirname(t.absPath));
  const effectiveRootDir = localAbsDirs.length
    ? commonAncestorDir([rootDir, ...localAbsDirs])
    : rootDir;

  const usedTargetNames = new Map();
  const allocTargetName = (baseName) => {
    const count = (usedTargetNames.get(baseName) || 0) + 1;
    usedTargetNames.set(baseName, count);
    return count === 1 ? baseName : `${baseName}-${count}`;
  };

  const jobs = [];
  for (const t of configuredTargets) {
    const rawName = t.name || (t.path ? deriveNameFromPath(t.path) : 'target');
    if (!t.url && !t.path && !t.absPath) {
      throw new Error(`Target "${rawName}" must specify either "url" or "path"`);
    }
    const targetName = allocTargetName(rawName);
    const viewports = opts.viewports
      ? opts.viewports.map(parseViewport)
      : (t.viewports ? t.viewports.map(parseViewport) : defaultViewports);
    const themes = validateThemes(opts.themes ? opts.themes : (t.themes || defaultThemes));
    const states = normalizeStates(t.states);
    const targetPreload = [
      ...globalPreload,
      ...resolvePreloadList(t.preload, baseDir),
    ];
    const targetIgnore = [...new Set([...globalIgnore, ...toArray(t.ignore)])];

    const resolvedRelPath = t.absPath
      ? '/' + path.relative(effectiveRootDir, t.absPath).split(path.sep).map(encodeURIComponent).join('/')
      : (t.path ? (hasStartUrl ? t.path : (t.path.startsWith('/') ? t.path : '/' + t.path.replace(/^[./]+/, ''))) : null);

    const jobLayers = opts.layers
      ? [...opts.layers]
      : (t.layers ? [...t.layers] : [...layers]);
    if (opts.mouse && !jobLayers.includes(2)) {
      jobLayers.push(2);
    }
    const finalLayers = [...new Set(jobLayers.map(Number).filter((n) => [0, 1, 2].includes(n)))].sort((a, b) => a - b);
    const jobDwellMs = opts.dwellMs ?? t.dwellMs ?? rawConfig.dwellMs ?? 3500;
    const jobClock = opts.clock ?? t.clock ?? rawConfig.clock ?? 'virtual';
    const targetReady = readyPartial(t.ready, `targets[${JSON.stringify(rawName)}].ready`);
    // `ready: false` on a target opts out of the global gate; CLI flags still apply.
    const readySources = targetReady === false
      ? [cliReady]
      : [globalReady || null, targetReady, cliReady];
    const presentSources = readySources.filter(Boolean);
    const jobReady = finalizeReady(presentSources.length ? Object.assign({}, ...presentSources) : null);

    for (const st of states) {
      for (const viewport of viewports) {
        for (const theme of themes) {
          const vpLabel = `${viewport.width}x${viewport.height}`;
          const id = `${targetName}:${st.name}@${vpLabel}/${theme}`;
          jobs.push({
            id,
            target: targetName,
            state: st.name,
            stateData: st.data,
            url: t.url || null,
            path: resolvedRelPath,
            localFile: Boolean(t.absPath),
            viewport,
            theme,
            preload: targetPreload,
            ignore: targetIgnore,
            layers: finalLayers,
            dwellMs: jobDwellMs,
            clock: jobClock,
            maxElements: t.maxElements ?? maxElements,
            ready: jobReady,
          });
        }
      }
    }
  }

  const filterStr = opts.filter ? opts.filter.toLowerCase() : null;
  const filteredJobs = filterStr
    ? jobs.filter((j) =>
        j.id.toLowerCase().includes(filterStr) ||
        j.target.toLowerCase().includes(filterStr) ||
        `${j.target}:${j.state}`.toLowerCase().includes(filterStr)
      )
    : jobs;

  return {
    configPath,
    rootDir: effectiveRootDir,
    start: rawConfig.start || null,
    concurrency,
    screenshots,
    screenshotDir,
    deviceScaleFactor,
    chromium: opts.chromium || rawConfig.chromium || null,
    json: Boolean(opts.json),
    strict: Boolean(opts.strict),
    jobs: filteredJobs,
  };
}
