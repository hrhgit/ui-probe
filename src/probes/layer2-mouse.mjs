import { ensureBrowserHelpers, settleVirtualTick } from './helpers.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function advancePause(page, job, ms) {
  if (job.clock === 'virtual') {
    await page.clock.runFor(ms);
    await settleVirtualTick(page);
    await sleep(6);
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
      const combinedIgnore = H.compileIgnoreSelector(ign);
      const matchesIgnore = (n) =>
        Boolean((n.id && n.id.startsWith('__ui_probe')) || (combinedIgnore && n.matches(combinedIgnore)));
      let count = 0;
      function findByIdx(node, parentCursor) {
        if (!node || el) return;
        if (matchesIgnore(node)) return;
        const cs = getComputedStyle(node);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0.01) return;
        const isSemantic = node !== document.body && node.matches(H.INTERACTIVE_SELECTOR);
        const isPointer = node !== document.body && !isSemantic && cs.cursor === 'pointer' && parentCursor !== 'pointer';
        if (isSemantic || isPointer) {
          if (count === d.fallbackIdx) {
            el = node;
            return;
          }
          count += 1;
        }
        const nextCursor = node === document.body ? 'auto' : cs.cursor;
        for (let c = node.firstElementChild; c && !el; c = c.nextElementSibling) {
          findByIdx(c, nextCursor);
        }
      }
      if (document.body) findByIdx(document.body, 'auto');
      if (el && !H.isVisibleElement(el, ign)) {
        el = null;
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
      rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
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

  const l0Ran = job.layers.includes(0);
  const l1Ran = job.layers.includes(1);
  const isRealClock = job.clock === 'real';

  const l1EdgeSelectors = [
    ...new Set(
      priorFindings
        .filter(
          (f) =>
            f.layer === 1 &&
            ['hover-pointer-escape', 'sibling-layout-shift', 'hover-hit-occluded', 'hover-layout-overflow'].includes(f.rule)
        )
        .flatMap((f) => [f.selector, f.container].filter(Boolean))
    ),
  ];
  const l0DwellSelectors = [
    ...new Set(
      priorFindings
        .filter((f) => f.layer === 0 && f.rule === 'dom-churn-recreate')
        .flatMap((f) => [f.selector, f.container].filter(Boolean))
    ),
  ];

  const edgePreferred = !l1Ran
    ? [...new Set([...l1EdgeSelectors, ...l0DwellSelectors])]
    : l1EdgeSelectors;
  const dwellPreferred = l0DwellSelectors;

  const edgeFlaggedCap = 8;
  const edgeUnflaggedCap = l1Ran ? 2 : 6;
  const dwellFlaggedCap = 4;
  const dwellUnflaggedCap = l0Ran
    ? l0DwellSelectors.length > 0
      ? 1
      : isRealClock
        ? 1
        : 2
    : isRealClock
      ? 2
      : 4;

  const { edgeDescriptors, dwellDescriptors } = await page.evaluate(({
    ignore,
    edgePref,
    dwellPref,
    edgeFlagCap,
    edgeUnflagCap,
    dwellFlagCap,
    dwellUnflagCap,
  }) => {
    const H = window.__uiProbeHelpers;
    const combinedIgnore = H.compileIgnoreSelector(ignore);
    const matchesIgnore = (el) =>
      Boolean((el.id && el.id.startsWith('__ui_probe')) || (combinedIgnore && el.matches(combinedIgnore)));

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const all = [];
    const allSet = new Set();
    const fallbackIdxMap = new Map();

    function collect(el, parentCursor) {
      if (matchesIgnore(el)) return;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0.01) return;

      const isBody = el === document.body;
      if (!isBody) {
        const isSemantic = el.matches(H.INTERACTIVE_SELECTOR);
        const isPointer = !isSemantic && cs.cursor === 'pointer' && parentCursor !== 'pointer';
        if (isSemantic || isPointer) {
          const idx = fallbackIdxMap.size;
          fallbackIdxMap.set(el, idx);
          const r = el.getBoundingClientRect();
          if (r.width >= 6 && r.height >= 6 && r.right > 0 && r.left < vw && r.bottom > 0 && r.top < vh) {
            all.push(el);
            allSet.add(el);
          }
        }
      }

      const nextCursor = isBody ? 'auto' : cs.cursor;
      for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
        collect(c, nextCursor);
      }
    }

    if (document.body && !matchesIgnore(document.documentElement)) {
      const rootCs = getComputedStyle(document.documentElement);
      if (rootCs.display !== 'none' && rootCs.visibility !== 'hidden' && Number(rootCs.opacity) > 0.01) {
        collect(document.body, 'auto');
      }
    }

    const toDescriptor = (el) => {
      const selector = H.describeSelector(el);
      let nth = -1;
      try {
        nth = [...document.querySelectorAll(selector)].indexOf(el);
      } catch {
        nth = -1;
      }
      return {
        selector,
        nth,
        fallbackIdx: fallbackIdxMap.get(el) ?? -1,
      };
    };

    const classSig = (el) => {
      const cls = typeof el.className === 'string'
        ? el.className.trim().split(/\s+/).filter(Boolean).sort().join('.')
        : '';
      return `${el.tagName}.${cls}`;
    };

    const findInteractiveInSubtree = (root) => {
      if (allSet.has(root)) return root;
      for (const d of root.querySelectorAll('*')) {
        if (allSet.has(d)) return d;
      }
      return null;
    };

    const buildSelection = (preferredSels, flagCap, unflagCap) => {
      const out = [];
      const chosenSet = new Set();
      let flaggedCount = 0;

      for (const sel of preferredSels) {
        if (flaggedCount >= flagCap) break;
        try {
          for (const el of document.querySelectorAll(sel)) {
            const target = findInteractiveInSubtree(el);
            if (target && !chosenSet.has(target)) {
              chosenSet.add(target);
              out.push(toDescriptor(target));
              flaggedCount += 1;
              if (flaggedCount >= flagCap) break;
            }
          }
        } catch {
          // ignore non-queryable compound selector
        }
      }

      let unflaggedCount = 0;
      const seenSigs = new Set();
      for (const el of all) {
        if (unflaggedCount >= unflagCap) break;
        if (chosenSet.has(el)) continue;
        const sig = classSig(el);
        if (seenSigs.has(sig)) continue;
        seenSigs.add(sig);
        chosenSet.add(el);
        out.push(toDescriptor(el));
        unflaggedCount += 1;
      }
      for (const el of all) {
        if (unflaggedCount >= unflagCap) break;
        if (chosenSet.has(el)) continue;
        chosenSet.add(el);
        out.push(toDescriptor(el));
        unflaggedCount += 1;
      }
      return out;
    };

    return {
      edgeDescriptors: buildSelection(edgePref, edgeFlagCap, edgeUnflagCap),
      dwellDescriptors: buildSelection(dwellPref, dwellFlagCap, dwellUnflagCap),
    };
  }, {
    ignore: job.ignore,
    edgePref: edgePreferred,
    dwellPref: dwellPreferred,
    edgeFlagCap: edgeFlaggedCap,
    edgeUnflagCap: edgeUnflaggedCap,
    dwellFlagCap: dwellFlaggedCap,
    dwellUnflagCap: dwellUnflaggedCap,
  });

  const findings = [];
  const seen = new Set();
  const pushFinding = (f) => {
    const k = `${f.rule}::${f.selector}`;
    if (seen.has(k)) return;
    seen.add(k);
    findings.push(f);
  };

  // 1. Multi-edge hover oscillation check on flagged + representative elements
  for (const desc of edgeDescriptors) {
    const edgeTarget = await resolveTargetState(page, desc, job.ignore, '__uiProbeCurrentEl');
    if (edgeTarget.skip) continue;

    for (const pt of edgeTarget.edgePoints) {
      await page.mouse.move(edgeTarget.offX, edgeTarget.offY);
      const boundOk = await page.evaluate(() => {
        const el = window.__uiProbeCurrentEl;
        if (!el || !el.isConnected) return false;
        void document.body?.offsetHeight;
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
      let cleanedInQuick = false;
      try {
        const tangentX = pt.edge === 'left' || pt.edge === 'right' ? pt.x : pt.x + 0.5;
        const tangentY = pt.edge === 'top' || pt.edge === 'bottom' ? pt.y : pt.y + 0.5;

        await page.mouse.move(pt.x, pt.y);
        await advancePause(page, job, 120);

        const quick = await page.evaluate((br) => {
          const el = window.__uiProbeCurrentEl;
          const log = window.__uiProbeEdgeLog || { enter: 0, leave: 0 };
          if (!el || !el.isConnected) {
            window.__uiProbeEdgeCleanup?.();
            return { done: true, connected: false, enter: log.enter, leave: log.leave };
          }
          if (log.enter === 1 && log.leave === 0 && el.matches(':hover')) {
            const r = el.getBoundingClientRect();
            const moved =
              Math.abs(r.left - br.left) >= 0.5 ||
              Math.abs(r.top - br.top) >= 0.5 ||
              Math.abs(r.right - br.right) >= 0.5 ||
              Math.abs(r.bottom - br.bottom) >= 0.5;
            if (!moved) {
              window.__uiProbeEdgeCleanup?.();
              return { done: true, connected: true, enter: 1, leave: 0 };
            }
          }
          return { done: false };
        }, edgeTarget.rect).catch(() => ({ done: false }));

        if (quick.done) {
          cleanedInQuick = true;
          edgeStats = { connected: quick.connected, enter: quick.enter, leave: quick.leave };
        } else {
          // Tangent subpixel nudge triggers Chromium hit-test re-evaluation at the same edge distance
          await page.mouse.move(tangentX, tangentY);
          await advancePause(page, job, 120);
          await page.mouse.move(pt.x, pt.y);
          await advancePause(page, job, 100);
        }
      } finally {
        if (!cleanedInQuick) {
          edgeStats = await page.evaluate(() => {
            window.__uiProbeEdgeCleanup?.();
            const el = window.__uiProbeCurrentEl;
            return {
              connected: Boolean(el && el.isConnected),
              ...(window.__uiProbeEdgeLog || { enter: 0, leave: 0 }),
            };
          }).catch(() => ({ connected: false, enter: 0, leave: 0 }));
        }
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
  }

  // 2. Hover dwell check on flagged + representative live elements
  for (const desc of dwellDescriptors) {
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
          await settleVirtualTick(page);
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
  const candidatePool = [];
  const seenDescs = new Set();
  for (const desc of [...dwellDescriptors, ...edgeDescriptors]) {
    const dk = `${desc.selector}::${desc.nth}`;
    if (seenDescs.has(dk)) continue;
    seenDescs.add(dk);
    candidatePool.push(desc);
  }

  let slowClickTarget = null;
  for (const desc of candidatePool) {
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
            await settleVirtualTick(page);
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
