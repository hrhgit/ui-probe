# ui-probe

Headless, concurrent UI interaction invariant probe built with Playwright + CDP.

Detects the root causes of UI hover flicker, DOM node thrashing, pseudo-state layout jitter, and viewport/box overflow in seconds — without opening GUI windows or taking over the user's cursor.

## Requirements

- **Node.js** `>= 22.0.0` (uses built-in `node:test` and `fs.globSync`)
- **Playwright Chromium** (installed via `npx playwright-core install chromium`)

## Install

```bash
git clone https://github.com/hrhgit/ui-probe.git
cd ui-probe
npm install
npx playwright-core install chromium
npm link
ui-probe doctor
```

## CLI Usage

```bash
# Auto-discover ui-probe.config.{mjs,js,json} in current working directory
ui-probe run --json

# Run a filtered subset with Layer 2 real mouse verification
ui-probe run --filter agents:live-update --mouse --json

# Zero-config run on local HTML files or live URLs
ui-probe run "widgets/*/index.html" --viewports 320x280,1280x800 --themes light,dark --json
ui-probe run http://127.0.0.1:3000 --layers 0,1,2 --json
```

### Options

- `--config <path>`: Config file path (auto-discovers `ui-probe.config.{mjs,js,json}` if omitted)
- `--filter <substr>`: Filter jobs by id, target name, or `target:state`
- `--concurrency <n>`: Concurrent isolated `BrowserContext` workers (default: `min(cpus, 6)`)
- `--layers <csv>`: Probe layers to run: `0,1,2` (default: `0,1`)
- `--mouse`: Shorthand to enable Layer 2 real mouse verification
- `--dwell <ms>`: Layer 0 observation duration in ms (default: `3500`)
- `--clock <virtual|real>`: Timer mode (default: `virtual`)
- `--viewports <csv>`: Override viewports (e.g. `320x280,1280x800`)
- `--themes <csv>`: Override color schemes (`light,dark`)
- `--preload <path>`: Init script injected before page scripts (repeatable)
- `--ignore <csv>`: Additional CSS selectors to ignore
- `--screenshots <fail|always|never>`: Failure screenshot capture mode (default: `fail`)
- `--screenshot-dir <dir>`: Output directory for screenshots (default: `.ui-probe-shots`)
- `--json`: Print structured JSON report on stdout
- `--strict`: Exit `1` on warnings as well as errors

## Config (`ui-probe.config.mjs`)

```js
export default {
  // Optional command to start a local dev server
  // start: { command: 'npm run dev', url: 'http://127.0.0.1:3000' },
  root: '.',
  concurrency: 6,
  layers: [0, 1],
  dwellMs: 4000,
  clock: 'virtual',
  preload: './tools/ui-probe/shim.js', // receives window.__UI_PROBE_CONTEXT__
  targets: [
    {
      name: 'panel',
      path: 'index.html',
      viewports: ['320x280', '200x280'],
      themes: ['light', 'dark'],
      states: {
        default: { fixture: 'default' },
        'live-update': { fixture: 'live-update' },
      },
    },
  ],
};
```

## Probe Layers & Rules

| Layer | Rule | Severity | What It Catches |
|---|---|---|---|
| **L0** | `dom-churn-recreate` | error | Elements destroyed & recreated during idle/polling (breaks `:hover`, resets animations, drops clicks) |
| **L1** | `hover-pointer-escape` | error | Element bounds shrink/shift away from cursor on `:hover` (causes edge oscillation) |
| **L1** | `sibling-layout-shift` | error / warning | `:hover` / `:hover:active` / `:focus-visible` shifts neighboring elements |
| **L1** | `layout-overflow` / `hover-layout-overflow` | error | Viewport escape or unintended box clipping at rest or on pseudo-state |
| **L1** | `hover-hit-occluded` | warning | Element center becomes occluded by another element during `:hover` |
| **L2** | `hover-edge-oscillation` | error | Repeated `mouseenter`/`mouseleave` events when pointer rests 2px inside element edge |
| **L2** | `hover-dwell-unstable` | error / warning | Target element detaches or loses `:hover` while pointer dwells |
| **L2** | `slow-click-dropped` | error | Target detaches between `mousedown` and `mouseup` across a refresh tick |

## Using as an AI Agent Skill

Copy [skills/ui-probe/SKILL.md](skills/ui-probe/SKILL.md) into your agent's global skills directory (for example `~/.agents/skills/ui-probe/SKILL.md`) so coding agents automatically run `ui-probe` after modifying HTML/CSS/JS UI code.

## License

[MIT](LICENSE)
