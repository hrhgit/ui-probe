import { ensureBrowserHelpers } from './helpers.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function advancePause(page, job, ms) {
  if (job.clock === 'virtual') {
    await page.clock.runFor(ms);
    await sleep(35);
  } else {
    await sleep(ms);
  }
}

async function resolveTargetState(page, desc, ignore, slotName) {
  return page.evaluate(({ d, ign, slot }) => {
    const H = window.__uiProbeHelpers;
    let el = null;

    if (d.selector) {
      try {
        const list = document.querySelectorAll(d.selector);
        if (d.nth >= 0 && list[d.nth] && H.isVisibleElement(list[d.nth], ign)) {
          el = list[d.nth];
        } else {
          for (const candidate of list) {
            if (H.isVisibleElement(candidate, ign)) {
              el = candidate;
              break;
            }
          }
        }
      } catch {
        // fallback below
      }
    }

    if (!el && Number.isInteger(d.fallbackIdx)) {
      const candidate = [...document.querySelectorAll('*')].filter(
        (n) => n.matches(H.INTERACTIVE_SELECTOR) || H.isClickablePointer(n)
      )[d.fallbackIdx];
      if (candidate && H.isVisibleElement(candidate, ign)) {
        el = candidate;
      }
    }

    if (!el || !el.isConnected) return { skip: true };

    const r = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const left = Math.max(0, r.left);
    const top = Math.max(0, r.top);
    const right = Math.min(vw, r.right);
    const bottom = Math.min(vh, r.bottom);

    if (right - left < 6 || bottom - top < 6) return { skip: true };

    const cx = (left + right) / 2;
    const cy = (top + bottom) / 2;

    const edgePoints = [];
    if (r.bottom <= vh - 1) edgePoints.push({ edge: 'bottom', x: cx, y: Math.max(top + 1, bottom - 2) });
    if (r.top >= 1) edgePoints.push({ edge: 'top', x: cx, y: Math.min(bottom - 1, top + 2) });
    if (r.left >= 1) edgePoints.push({ edge: 'left', x: Math.min(right - 1, left + 2), y: cy });
    if (r.right <= vw - 1) edgePoints.push({ edge: 'right', x: Math.max(left + 1, right - 2), y: cy });

    const offX = r.left >= 10 ? 0 : vw - 1;
    const offY = r.top >= 10 ? 0 : vh - 1;

    window[slot] = el;
    return {
      skip: false,
      selector: H.describeSelector(el),
      disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
      cx,
      cy,
      offX,
      offY,
      edgePoints,
    };
  }, { d: desc, ign: ignore, slot: slotName });
}

/**
 * Layer 2: Targeted real headless mouse verification on flagged & representative elements.
 */
export async function runLayer2(page, job, priorFindings = []) {
  await ensureBrowserHelpers(page);

  const preferredSelectors = [
    ...new Set(priorFindings.flatMap((f) => [f.selector, f.container].filter(Boolean))),
  ];

  const descriptors = await page.evaluate(({ ignore, preferred }) => {
    const H = window.__uiProbeHelpers;
    const isInteractiveOrPointer = (el) => el.matches(H.INTERACTIVE_SELECTOR) || H.isClickablePointer(el);
    const all = document.body ? [...document.body.querySelectorAll('*')].filter(isInteractiveOrPointer) : [];
    const chosen = [];
    const chosenSet = new Set();

    const tryAdd = (el) => {
      if (!el || chosenSet.has(el) || !H.isVisibleElement(el, ignore)) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 6 || r.height < 6) return false;
      chosenSet.add(el);

      const selector = H.describeSelector(el);
      let nth = -1;
      try {
        nth = [...document.querySelectorAll(selector)].indexOf(el);
      } catch {
        nth = -1;
      }
      const fallbackIdx = all.indexOf(el);
      chosen.push({ selector, nth, fallbackIdx });
      return true;
    };

    for (const sel of preferred) {
      try {
        for (const el of document.querySelectorAll(sel)) {
          const target = isInteractiveOrPointer(el)
            ? el
            : [...el.querySelectorAll('*')].find(isInteractiveOrPointer);
          if (target) tryAdd(target);
          if (chosen.length >= 12) break;
        }
      } catch {
        // compound descriptor from L0/L1; ignore if not direct queryable selector
      }
      if (chosen.length >= 12) break;
    }

    for (const el of all) {
      if (chosen.length >= 10) break;
      tryAdd(el);
    }

    return chosen;
  }, { ignore: job.ignore, preferred: preferredSelectors });

  const findings = [];
  const seen = new Set();
  const pushFinding = (f) => {
    const k = `${f.rule}::${f.selector}`;
    if (seen.has(k)) return;
    seen.add(k);
    findings.push(f);
  };

  for (const desc of descriptors) {
    // 1. Multi-edge hover oscillation check using freshly resolved live element
    const edgeTarget = await resolveTargetState(page, desc, job.ignore, '__uiProbeCurrentEl');
    if (edgeTarget.skip) continue;

    for (const pt of edgeTarget.edgePoints) {
      await page.mouse.move(edgeTarget.offX, edgeTarget.offY);
      await sleep(20);
      const boundOk = await page.evaluate(() => {
        const el = window.__uiProbeCurrentEl;
        if (!el || !el.isConnected) return false;
        window.__uiProbeEdgeLog = { enter: 0, leave: 0 };
        const onEnter = () => { window.__uiProbeEdgeLog.enter += 1; };
        const onLeave = () => { window.__uiProbeEdgeLog.leave += 1; };
        el.addEventListener('mouseenter', onEnter);
        el.addEventListener('mouseleave', onLeave);
        window.__uiProbeEdgeCleanup = () => {
          el.removeEventListener('mouseenter', onEnter);
          el.removeEventListener('mouseleave', onLeave);
        };
        return true;
      });
      if (!boundOk) break;

      let edgeStats = { connected: false, enter: 0, leave: 0 };
      try {
        const tangentX = pt.edge === 'left' || pt.edge === 'right' ? pt.x : pt.x + 0.5;
        const tangentY = pt.edge === 'top' || pt.edge === 'bottom' ? pt.y : pt.y + 0.5;

        await page.mouse.move(pt.x, pt.y);
        await advancePause(page, job, 120);
        // Tangent subpixel nudge triggers Chromium hit-test re-evaluation at the same edge distance
        await page.mouse.move(tangentX, tangentY);
        await advancePause(page, job, 120);
        await page.mouse.move(pt.x, pt.y);
        await advancePause(page, job, 100);
      } finally {
        edgeStats = await page.evaluate(() => {
          window.__uiProbeEdgeCleanup?.();
          const el = window.__uiProbeCurrentEl;
          return {
            connected: Boolean(el && el.isConnected),
            ...(window.__uiProbeEdgeLog || { enter: 0, leave: 0 }),
          };
        }).catch(() => ({ connected: false, enter: 0, leave: 0 }));
      }

      if (edgeStats.connected && edgeStats.enter + edgeStats.leave >= 3) {
        pushFinding({
          layer: 2,
          rule: 'hover-edge-oscillation',
          severity: 'error',
          selector: edgeTarget.selector,
          message: `Real mouse at ${pt.edge} edge of ${edgeTarget.selector} triggered ${edgeStats.enter} enter / ${edgeStats.leave} leave events`,
          evidence: { edge: pt.edge, enter: edgeStats.enter, leave: edgeStats.leave },
          hint: 'Keep hover geometry covering the pointer coordinates so :hover does not snap out from under the cursor.',
        });
        break;
      }
    }

    // 2. Hover dwell check on a freshly resolved live element
    const dwellTarget = await resolveTargetState(page, desc, job.ignore, '__uiProbeDwellEl');
    if (dwellTarget.skip) continue;

    await page.mouse.move(dwellTarget.cx, dwellTarget.cy);
    const armed = await page.evaluate(() => {
      const el = window.__uiProbeDwellEl;
      if (!el || !el.isConnected) return false;
      window.__uiProbeDwell = {
        startConnected: true,
        startedHovered: el.matches(':hover'),
        detached: false,
        hoverLost: false,
        samples: 0,
      };
      const timer = setInterval(() => {
        window.__uiProbeDwell.samples += 1;
        if (!el.isConnected) {
          window.__uiProbeDwell.detached = true;
        } else if (window.__uiProbeDwell.startedHovered && !el.matches(':hover')) {
          window.__uiProbeDwell.hoverLost = true;
        }
      }, 200);
      window.__uiProbeDwellStop = () => clearInterval(timer);
      return true;
    });

    if (!armed) continue;

    const dwellMs = job.clock === 'virtual' ? job.dwellMs : Math.min(job.dwellMs, 4000);
    let dwellRes = null;
    try {
      if (job.clock === 'virtual') {
        let rem = dwellMs;
        while (rem > 0) {
          const chunk = Math.min(500, rem);
          await page.clock.runFor(chunk);
          await sleep(35);
          rem -= chunk;
        }
      } else {
        await sleep(dwellMs);
      }
    } finally {
      dwellRes = await page.evaluate(() => {
        window.__uiProbeDwellStop?.();
        return window.__uiProbeDwell;
      }).catch(() => null);
    }

    if (dwellRes && dwellRes.startConnected && dwellRes.detached) {
      pushFinding({
        layer: 2,
        rule: 'hover-dwell-unstable',
        severity: 'error',
        selector: dwellTarget.selector,
        message: `Real mouse hover on ${dwellTarget.selector} lost its target node (detached from DOM) during dwell`,
        evidence: dwellRes,
        hint: 'Update existing elements in place instead of replacing nodes while pointer is hovering.',
      });
    } else if (dwellRes && dwellRes.startConnected && dwellRes.hoverLost) {
      pushFinding({
        layer: 2,
        rule: 'hover-dwell-unstable',
        severity: 'warning',
        selector: dwellTarget.selector,
        message: `Element ${dwellTarget.selector} unexpectedly lost :hover state during real mouse dwell`,
        evidence: dwellRes,
      });
    }
  }

  // 3. Non-destructive slow-click check on a freshly resolved enabled connected element
  let slowClickTarget = null;
  for (const desc of descriptors) {
    const resolved = await resolveTargetState(page, desc, job.ignore, '__uiProbeSlowClickEl');
    if (!resolved.skip) {
      if (!slowClickTarget) slowClickTarget = resolved;
      if (!resolved.disabled) {
        slowClickTarget = resolved;
        break;
      }
    }
  }

  if (slowClickTarget) {
    await page.mouse.move(slowClickTarget.cx, slowClickTarget.cy);
    const armedClick = await page.evaluate(() => Boolean(window.__uiProbeSlowClickEl?.isConnected));
    if (armedClick) {
      const holdMs = job.clock === 'virtual'
        ? Math.max(1100, job.dwellMs)
        : Math.min(Math.max(1100, job.dwellMs), 4000);
      let stillConnected = true;
      await page.mouse.down();
      try {
        if (job.clock === 'virtual') {
          let rem = holdMs;
          while (rem > 0) {
            const chunk = Math.min(500, rem);
            await page.clock.runFor(chunk);
            await sleep(35);
            rem -= chunk;
          }
        } else {
          await sleep(holdMs);
        }
        stillConnected = await page.evaluate(() => Boolean(window.__uiProbeSlowClickEl?.isConnected));
      } finally {
        await page.mouse.move(slowClickTarget.offX, slowClickTarget.offY).catch(() => {});
        await page.mouse.up().catch(() => {});
      }

      if (!stillConnected) {
        pushFinding({
          layer: 2,
          rule: 'slow-click-dropped',
          severity: 'error',
          selector: slowClickTarget.selector,
          message: `Target ${slowClickTarget.selector} was detached between mousedown and mouseup (~${holdMs}ms), which drops clicks`,
          hint: 'Keep clickable row/button nodes persistent across background data updates.',
        });
      }
    }
  }

  await page.evaluate(() => {
    delete window.__uiProbeCurrentEl;
    delete window.__uiProbeEdgeLog;
    delete window.__uiProbeEdgeCleanup;
    delete window.__uiProbeDwellEl;
    delete window.__uiProbeDwell;
    delete window.__uiProbeDwellStop;
    delete window.__uiProbeSlowClickEl;
  }).catch(() => {});

  return findings;
}
