import { ensureBrowserHelpers } from './helpers.mjs';

async function getNodeIdsForExpressions(cdp, expressions) {
  const nodeIds = [];
  for (const expr of expressions) {
    let objectId = null;
    let resolved = null;
    try {
      const evalRes = await cdp.send('Runtime.evaluate', {
        expression: expr,
        returnByValue: false,
      });
      objectId = evalRes?.result?.objectId || null;
      if (objectId) {
        const req = await cdp.send('DOM.requestNode', { objectId });
        if (req?.nodeId) resolved = req.nodeId;
      }
    } catch {
      // ignore detached / unresolvable nodes
    } finally {
      if (objectId) {
        await cdp.send('Runtime.releaseObject', { objectId }).catch(() => {});
      }
    }
    nodeIds.push(resolved);
  }
  return nodeIds;
}

/**
 * Layer 1: Forced pseudo-state geometry & layout integrity probe via CDP.
 */
export async function runLayer1(page, cdp, job) {
  await ensureBrowserHelpers(page);
  const findings = [];
  const seen = new Set();

  const pushFinding = (f) => {
    const k = `${f.rule}::${f.selector}::${f.pseudo || ''}`;
    if (seen.has(k)) return;
    seen.add(k);
    findings.push(f);
  };

  // Baseline layout check
  const baselineLayout = await page.evaluate((ignore) => {
    return window.__uiProbeHelpers.checkLayoutIssues(ignore);
  }, job.ignore);

  for (const issue of baselineLayout) {
    pushFinding({
      layer: 1,
      rule: 'layout-overflow',
      severity: 'error',
      selector: issue.selector,
      message: issue.message,
      hint: 'Ensure containers allow shrinking (min-width: 0), scroll cleanly, or mark intentional decorations with data-allow-overflow.',
    });
  }

  // Disable transitions & CSS animations temporarily so steady-state geometry is measured
  await page.evaluate(() => {
    const s = document.createElement('style');
    s.id = '__ui_probe_no_transition';
    s.textContent = '*, *::before, *::after { transition-duration: 0s !important; transition-delay: 0s !important; animation: none !important; }';
    (document.head || document.documentElement).appendChild(s);
    if (document.body) void document.body.offsetHeight;
  });

  try {
    const candidateCount = await page.evaluate(({ ignore, maxElements }) => {
      const H = window.__uiProbeHelpers;
      const raw = document.body ? [...document.body.querySelectorAll('*')] : [];
      const pointerNodes = raw.filter((el) => !el.matches(H.INTERACTIVE_SELECTOR) && H.isClickablePointer(el));
      const groupCounts = new Map();
      const targets = [];

      for (const el of raw) {
        if (targets.length >= maxElements) break;
        if (!H.isVisibleElement(el, ignore)) continue;

        const isDirect = el.matches(H.INTERACTIVE_SELECTOR) || H.isClickablePointer(el);
        const isContainerCandidate =
          !isDirect &&
          el.matches('li, [class*="card"], [class*="row"], [class*="item"]') &&
          (el.querySelector(H.INTERACTIVE_SELECTOR) !== null || pointerNodes.some((p) => el.contains(p)));
        if (!isDirect && !isContainerCandidate) {
          continue;
        }

        const parentSel = el.parentElement ? H.describeSelector(el.parentElement) : 'root';
        const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).sort().join('.') : '';
        const grp = `${parentSel}::${el.tagName}.${cls}`;
        const prev = groupCounts.get(grp) || 0;
        if (prev >= 6) continue;
        groupCounts.set(grp, prev + 1);
        targets.push(el);
      }

      window.__uiProbeTargets = targets;
      return targets.length;
    }, { ignore: job.ignore, maxElements: job.maxElements || 120 });

    if (candidateCount === 0) return findings;

    await cdp.send('DOM.enable');
    await cdp.send('CSS.enable');
    await cdp.send('DOM.getDocument', { depth: 0 });

    const frozenBaseline = await page.evaluate((ignore) => {
      return window.__uiProbeHelpers.checkLayoutIssues(ignore);
    }, job.ignore);
    const baselineLayoutKeys = [
      ...new Set([...baselineLayout.map((i) => i.key), ...frozenBaseline.map((i) => i.key)]),
    ];

    for (let i = 0; i < candidateCount; i++) {
      const prep = await page.evaluate(({ index, ignore }) => {
        const H = window.__uiProbeHelpers;
        const target = window.__uiProbeTargets?.[index];
        if (!target || !target.isConnected || !H.isVisibleElement(target, ignore)) {
          return { skip: true };
        }

        const r = target.getBoundingClientRect();
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const visLeft = Math.max(0, r.left);
        const visTop = Math.max(0, r.top);
        const visRight = Math.min(vw, r.right);
        const visBottom = Math.min(vh, r.bottom);
        const cx = (visLeft + visRight) / 2;
        const cy = (visTop + visBottom) / 2;
        const cs = getComputedStyle(target);
        const pointerActive = cs.pointerEvents !== 'none';
        const hitEl = pointerActive ? document.elementFromPoint(cx, cy) : null;
        const beforeHit = Boolean(hitEl && (target === hitEl || target.contains(hitEl) || hitEl.contains(target)));

        // Sample up to 200 visible non-descendant, non-ancestor elements, prioritizing direct & nearby siblings first
        const others = [];
        const otherSet = new Set();
        const addOther = (el) => {
          if (!el || others.length >= 200 || otherSet.has(el)) return;
          if (el === target || target.contains(el) || el.contains(target)) return;
          if (!H.isVisibleElement(el, ignore)) return;
          otherSet.add(el);
          const ocs = getComputedStyle(el);
          const or = el.getBoundingClientRect();
          others.push({
            el,
            selector: H.describeSelector(el),
            left: or.left,
            top: or.top,
            width: or.width,
            height: or.height,
            position: ocs.position,
          });
        };

        for (const base of [target.parentElement, target.parentElement?.parentElement, target.parentElement?.parentElement?.parentElement]) {
          if (!base || !base.children) continue;
          for (const sib of base.children) addOther(sib);
        }

        const all = document.body ? document.body.querySelectorAll('*') : [];
        for (const el of all) {
          if (others.length >= 200) break;
          addOther(el);
        }
        window.__uiProbeBeforeOthers = others;

        // Collect ancestor elements up to document.body
        const chainNodes = [];
        let cur = target;
        let depth = 0;
        while (cur && cur !== document.documentElement && depth < 48) {
          chainNodes.push(cur);
          cur = cur.parentElement;
          depth++;
        }
        window.__uiProbeChain = chainNodes;

        const disabled = Boolean(target.disabled || target.getAttribute('aria-disabled') === 'true');
        const focusable = target.matches('a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex="-1"])');

        return {
          skip: false,
          selector: H.describeSelector(target),
          beforeRect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
          cx,
          cy,
          beforeHit,
          chainLen: chainNodes.length,
          disabled,
          focusable,
        };
      }, { index: i, ignore: job.ignore });

      if (prep.skip || !prep.chainLen) continue;

      const chainExprs = Array.from({ length: prep.chainLen }, (_, idx) => `window.__uiProbeChain[${idx}]`);
      const alignedNodeIds = await getNodeIdsForExpressions(cdp, chainExprs);
      const targetNodeId = alignedNodeIds[0];
      if (!targetNodeId) continue;

      const validChainIds = alignedNodeIds.filter(Boolean);
      const statesToTest = [
        { label: ':hover', pseudo: ['hover'], nodeIds: validChainIds },
      ];
      if (!prep.disabled) {
        statesToTest.push({ label: ':hover:active', pseudo: ['hover', 'active'], nodeIds: validChainIds });
        if (prep.focusable) {
          statesToTest.push({ label: ':focus-visible', pseudo: ['focus-visible'], nodeIds: [targetNodeId] });
        }
      }

      for (const st of statesToTest) {
        const forcedIds = [];
        try {
          for (const nid of st.nodeIds) {
            await cdp.send('CSS.forcePseudoState', { nodeId: nid, forcedPseudoClasses: st.pseudo });
            forcedIds.push(nid);
          }

          const check = await page.evaluate(({ index, prepData, baselineKeys, ignore, pseudoLabel }) => {
            const H = window.__uiProbeHelpers;
            const target = window.__uiProbeTargets?.[index];
            if (!target || !target.isConnected) return { detached: true };

            // Force synchronous layout recalculation
            void document.body.offsetHeight;

            const ar = target.getBoundingClientRect();
            const br = prepData.beforeRect;

            const retracted = [];
            if (pseudoLabel === ':hover') {
              if (ar.left - br.left >= 2) retracted.push(`left +${(ar.left - br.left).toFixed(1)}px`);
              if (br.right - ar.right >= 2) retracted.push(`right -${(br.right - ar.right).toFixed(1)}px`);
              if (ar.top - br.top >= 2) retracted.push(`top +${(ar.top - br.top).toFixed(1)}px`);
              if (br.bottom - ar.bottom >= 2) retracted.push(`bottom -${(br.bottom - ar.bottom).toFixed(1)}px`);
            }
            const centerEscaped =
              pseudoLabel === ':hover' &&
              (prepData.cx < ar.left || prepData.cx > ar.right || prepData.cy < ar.top || prepData.cy > ar.bottom);

            let occludedBy = null;
            if (pseudoLabel === ':hover' && prepData.beforeHit && ar.width >= 2 && ar.height >= 2) {
              const hit = document.elementFromPoint(prepData.cx, prepData.cy);
              if (hit && hit !== target && !target.contains(hit) && !hit.contains(target)) {
                occludedBy = H.describeSelector(hit);
              }
            }

            const shifted = [];
            const beforeOthers = window.__uiProbeBeforeOthers || [];
            for (const item of beforeOthers) {
              if (!item.el.isConnected) continue;
              const nr = item.el.getBoundingClientRect();
              if (
                Math.abs(nr.left - item.left) >= 1.5 ||
                Math.abs(nr.top - item.top) >= 1.5 ||
                Math.abs(nr.width - item.width) >= 1.5 ||
                Math.abs(nr.height - item.height) >= 1.5
              ) {
                shifted.push({
                  selector: item.selector,
                  dx: Number((nr.left - item.left).toFixed(1)),
                  dy: Number((nr.top - item.top).toFixed(1)),
                  dw: Number((nr.width - item.width).toFixed(1)),
                  dh: Number((nr.height - item.height).toFixed(1)),
                });
                if (shifted.length >= 3) break;
              }
            }

            const currentLayout = H.checkLayoutIssues(ignore);
            const newLayout = currentLayout.filter((iss) => !baselineKeys.includes(iss.key));

            return {
              detached: false,
              retracted,
              centerEscaped,
              occludedBy,
              shifted,
              newLayout,
            };
          }, {
            index: i,
            prepData: prep,
            baselineKeys: baselineLayoutKeys,
            ignore: job.ignore,
            pseudoLabel: st.label,
          });

          if (check.detached) continue;

          if (check.retracted.length || check.centerEscaped) {
            pushFinding({
              layer: 1,
              rule: 'hover-pointer-escape',
              severity: 'error',
              pseudo: st.label,
              selector: prep.selector,
              message: `${prep.selector} shrinks or shifts away on :hover (${check.retracted.join(', ') || 'center escaped'}), which can cause edge hover oscillation`,
              evidence: { retracted: check.retracted, centerEscaped: check.centerEscaped },
              hint: 'Avoid directional translate/margin/size shrinkage on :hover; keep hit bounds stationary or expand symmetrically.',
            });
          }

          if (check.shifted.length) {
            pushFinding({
              layer: 1,
              rule: 'sibling-layout-shift',
              severity: st.label === ':hover' ? 'error' : 'warning',
              pseudo: st.label,
              selector: prep.selector,
              message: `Applying ${st.label} on ${prep.selector} shifted ${check.shifted.length} sibling/neighbor element(s) (first: ${check.shifted[0].selector})`,
              evidence: { shifted: check.shifted },
              hint: 'Avoid changing border width, padding, margin, font-weight, or dimensions on hover/active; reserve transparent border space or use outline/box-shadow/transform.',
            });
          }

          if (check.newLayout.length) {
            for (const nl of check.newLayout) {
              pushFinding({
                layer: 1,
                rule: 'hover-layout-overflow',
                severity: 'error',
                pseudo: st.label,
                selector: nl.selector,
                message: `Applying ${st.label} on ${prep.selector} caused layout overflow: ${nl.message}`,
                hint: 'Contain hover growth within the viewport/parent or use transform with margin clearance.',
              });
            }
          }

          if (check.occludedBy) {
            pushFinding({
              layer: 1,
              rule: 'hover-hit-occluded',
              severity: 'warning',
              pseudo: st.label,
              selector: prep.selector,
              message: `Center point of ${prep.selector} becomes occluded by ${check.occludedBy} during :hover`,
              hint: 'Ensure hover-revealed overlays do not cover the trigger hit area, or use pointer-events: none.',
            });
          }
        } finally {
          for (const nid of forcedIds) {
            await cdp.send('CSS.forcePseudoState', { nodeId: nid, forcedPseudoClasses: [] }).catch(() => {});
          }
        }
      }
    }
  } finally {
    await page.evaluate(() => {
      document.getElementById('__ui_probe_no_transition')?.remove();
      delete window.__uiProbeTargets;
      delete window.__uiProbeBeforeOthers;
      delete window.__uiProbeChain;
    }).catch(() => {});
  }

  return findings;
}
