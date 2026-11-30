import { ensureBrowserHelpers } from './helpers.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Layer 2: Targeted real headless mouse verification on flagged & representative elements.
 */
export async function runLayer2(page, job, priorFindings = []) {
  await ensureBrowserHelpers(page);

  const preferredSelectors = [
    ...new Set(priorFindings.flatMap((f) => [f.selector, f.container].filter(Boolean))),
  ];

  const targets = await page.evaluate(({ ignore, preferred }) => {
    const H = window.__uiProbeHelpers;
    const all = [...document.querySelectorAll(H.INTERACTIVE_SELECTOR)];
    const chosen = [];
    const chosenSet = new Set();

    const tryAdd = (el) => {
      if (!el || chosenSet.has(el) || !H.isVisibleElement(el, ignore)) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 6 || r.height < 6) return false;
      chosenSet.add(el);
      chosen.push({
        el,
        selector: H.describeSelector(el),
        rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
      });
      return true;
    };

    // Prioritize elements from L0/L1 findings
    for (const sel of preferred) {
      try {
        for (const el of document.querySelectorAll(sel)) {
          const target = el.matches(H.INTERACTIVE_SELECTOR) ? el : el.querySelector(H.INTERACTIVE_SELECTOR);
          if (target) tryAdd(target);
          if (chosen.length >= 12) break;
        }
      } catch {
        // selector might include compound descriptors; fallback below
      }
      if (chosen.length >= 12) break;
    }

    // Fill up to 10 representative visible controls
    for (const el of all) {
      if (chosen.length >= 10) break;
      tryAdd(el);
    }

    window.__uiProbeMouseTargets = chosen.map((c) => c.el);
    return chosen.map((c) => ({ selector: c.selector, rect: c.rect }));
  }, { ignore: job.ignore, preferred: preferredSelectors });

  const findings = [];
  const seen = new Set();
  const pushFinding = (f) => {
    const k = `${f.rule}::${f.selector}`;
    if (seen.has(k)) return;
    seen.add(k);
    findings.push(f);
  };

  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    const cx = t.rect.left + t.rect.width / 2;
    const cy = t.rect.top + t.rect.height / 2;

    // 1. Edge hover oscillation check (2px inside bottom edge)
    await page.evaluate((idx) => {
      const el = window.__uiProbeMouseTargets?.[idx];
      if (!el) return;
      window.__uiProbeEdgeLog = { enter: 0, leave: 0 };
      const onEnter = () => { window.__uiProbeEdgeLog.enter += 1; };
      const onLeave = () => { window.__uiProbeEdgeLog.leave += 1; };
      el.addEventListener('mouseenter', onEnter);
      el.addEventListener('mouseleave', onLeave);
      window.__uiProbeEdgeCleanup = () => {
        el.removeEventListener('mouseenter', onEnter);
        el.removeEventListener('mouseleave', onLeave);
      };
    }, i);

    await page.mouse.move(cx, Math.max(t.rect.top + 1, t.rect.bottom - 2));
    await sleep(180);

    const edgeStats = await page.evaluate(() => {
      window.__uiProbeEdgeCleanup?.();
      return window.__uiProbeEdgeLog || { enter: 0, leave: 0 };
    });

    if (edgeStats.enter + edgeStats.leave > 3) {
      pushFinding({
        layer: 2,
        rule: 'hover-edge-oscillation',
        severity: 'error',
        selector: t.selector,
        message: `Real mouse at bottom edge of ${t.selector} triggered ${edgeStats.enter} enter / ${edgeStats.leave} leave events`,
        evidence: edgeStats,
        hint: 'Keep hover geometry covering the pointer coordinates so :hover does not snap out from under the cursor.',
      });
    }

    // 2. Hover dwell check (center of element across polling/timer interval)
    await page.mouse.move(cx, cy);
    await page.evaluate((idx) => {
      const el = window.__uiProbeMouseTargets?.[idx];
      window.__uiProbeDwell = {
        startConnected: Boolean(el && el.isConnected),
        detached: false,
        hoverLost: false,
        samples: 0,
      };
      if (!el) return;
      const timer = setInterval(() => {
        window.__uiProbeDwell.samples += 1;
        if (!el.isConnected) {
          window.__uiProbeDwell.detached = true;
        } else if (!el.matches(':hover')) {
          window.__uiProbeDwell.hoverLost = true;
        }
      }, 200);
      window.__uiProbeDwellStop = () => clearInterval(timer);
    }, i);

    const dwellMs = Math.min(job.dwellMs, 2200);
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

    const dwellRes = await page.evaluate(() => {
      window.__uiProbeDwellStop?.();
      return window.__uiProbeDwell;
    });

    if (dwellRes && dwellRes.detached) {
      pushFinding({
        layer: 2,
        rule: 'hover-dwell-unstable',
        severity: 'error',
        selector: t.selector,
        message: `Real mouse hover on ${t.selector} lost its target node (detached from DOM) during dwell`,
        evidence: dwellRes,
        hint: 'Update existing elements in place instead of replacing nodes while pointer is hovering.',
      });
    } else if (dwellRes && dwellRes.hoverLost) {
      pushFinding({
        layer: 2,
        rule: 'hover-dwell-unstable',
        severity: 'warning',
        selector: t.selector,
        message: `Element ${t.selector} unexpectedly lost :hover state during real mouse dwell`,
        evidence: dwellRes,
      });
    }
  }

  // 3. Non-destructive slow-click check on the first element (mousedown across 1 refresh interval)
  if (targets.length > 0) {
    const first = targets[0];
    const cx = first.rect.left + first.rect.width / 2;
    const cy = first.rect.top + first.rect.height / 2;
    await page.mouse.move(cx, cy);
    await page.mouse.down();

    if (job.clock === 'virtual') {
      await page.clock.runFor(1100);
      await sleep(35);
    } else {
      await sleep(1100);
    }

    const stillConnected = await page.evaluate(() => {
      const el = window.__uiProbeMouseTargets?.[0];
      return Boolean(el && el.isConnected);
    });

    if (!stillConnected) {
      // Move pointer off-page before mouseup to avoid triggering stray click on replacement node
      await page.mouse.move(0, 0);
      await page.mouse.up();
      pushFinding({
        layer: 2,
        rule: 'slow-click-dropped',
        severity: 'error',
        selector: first.selector,
        message: `Target ${first.selector} was detached between mousedown and mouseup (~1.1s), which drops clicks`,
        hint: 'Keep clickable row/button nodes persistent across background data updates.',
      });
    } else {
      // Move off element before mouseup so Layer 2 doesn't mutate page state unnecessarily
      await page.mouse.move(0, 0);
      await page.mouse.up();
    }
  }

  await page.evaluate(() => {
    delete window.__uiProbeMouseTargets;
    delete window.__uiProbeEdgeLog;
    delete window.__uiProbeEdgeCleanup;
    delete window.__uiProbeDwell;
    delete window.__uiProbeDwellStop;
  }).catch(() => {});

  return findings;
}
