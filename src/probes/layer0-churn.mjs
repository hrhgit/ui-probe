import { ensureBrowserHelpers } from './helpers.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Layer 0: Observe DOM mutations while idle to detect unnecessary node teardown & recreation.
 */
export async function runLayer0(page, job) {
  await ensureBrowserHelpers(page);

  await page.evaluate((ignoreSelectors) => {
    const H = window.__uiProbeHelpers;
    const interactiveSel = H.INTERACTIVE_SELECTOR;

    function normText(el) {
      return (el.textContent || '')
        .trim()
        .replace(/\s+/g, ' ')
        .replace(/\d+/g, '#')
        .slice(0, 120);
    }

    const animatedNodes = new WeakSet();
    const pointerNodes = new WeakSet();

    function isAnimatedComputed(node) {
      const cs = getComputedStyle(node);
      return Boolean(cs.animationName && cs.animationName !== 'none' && cs.animationPlayState !== 'paused');
    }

    function recordTrackedSubtree(root) {
      if (!root || root.nodeType !== 1 || !root.isConnected || H.isIgnored(root, ignoreSelectors)) return;
      if (isAnimatedComputed(root)) animatedNodes.add(root);
      if (H.isClickablePointer(root)) pointerNodes.add(root);
      for (const child of root.querySelectorAll('*')) {
        if (H.isIgnored(child, ignoreSelectors)) continue;
        if (isAnimatedComputed(child)) animatedNodes.add(child);
        if (H.isClickablePointer(child)) pointerNodes.add(child);
      }
    }

    function hasTrackedInSet(el, weakSet, liveCheck) {
      if (el.isConnected) {
        if (liveCheck(el)) {
          weakSet.add(el);
          return true;
        }
        for (const child of el.querySelectorAll('*')) {
          if (H.isIgnored(child, ignoreSelectors)) continue;
          if (liveCheck(child)) {
            weakSet.add(child);
            return true;
          }
        }
        return false;
      }
      if (weakSet.has(el)) return true;
      for (const child of el.querySelectorAll('*')) {
        if (H.isIgnored(child, ignoreSelectors)) continue;
        if (weakSet.has(child)) return true;
      }
      return false;
    }

    function isFlagWorthy(el) {
      if (!el || el.nodeType !== 1) return false;
      if (H.isIgnored(el, ignoreSelectors)) return false;
      if (el.matches(interactiveSel)) return true;
      for (const child of el.querySelectorAll(interactiveSel)) {
        if (!H.isIgnored(child, ignoreSelectors)) return true;
      }
      if (hasTrackedInSet(el, animatedNodes, isAnimatedComputed)) return true;
      if (hasTrackedInSet(el, pointerNodes, H.isClickablePointer)) return true;
      return false;
    }

    function extractExplicitKey(el) {
      const attrs = ['data-sid', 'data-id', 'data-key', 'data-testid', 'id'];
      for (const attr of attrs) {
        const v = el.getAttribute(attr);
        if (v) return `${attr}=${v}`;
      }
      for (const attr of attrs) {
        const child = el.querySelector(`[${attr}]`);
        if (child) {
          const v = child.getAttribute(attr);
          if (v) return `child:${attr}=${v}`;
        }
      }
      return null;
    }

    function getSignature(el) {
      const cls = typeof el.className === 'string'
        ? el.className.trim().split(/\s+/).filter(Boolean).sort().join('.')
        : '';
      const tagCls = `${el.tagName.toLowerCase()}${cls ? '.' + cls : ''}`;
      const explicit = extractExplicitKey(el);
      const rawNorm = normText(el);
      if (explicit) {
        return {
          key: `key:${explicit}`,
          hasExplicitKey: true,
          tagCls,
          rawNorm,
          selector: H.describeSelector(el),
        };
      }
      const label = el.getAttribute('aria-label') || el.getAttribute('title') || '';
      return {
        key: `struct:${tagCls}|${label.replace(/\d+/g, '#')}|${rawNorm}`,
        hasExplicitKey: false,
        tagCls,
        rawNorm,
        selector: H.describeSelector(el),
      };
    }

    const removedPool = new Map(); // parentElement -> Array<{ ...sig, removedAt }>
    const events = [];

    function prunePool(now) {
      for (const [parent, arr] of removedPool) {
        const kept = arr.filter((item) => now - item.removedAt <= 300);
        if (kept.length) removedPool.set(parent, kept);
        else removedPool.delete(parent);
      }
    }

    const observer = new MutationObserver((records) => {
      const now = performance.now();
      prunePool(now);

      for (const rec of records) {
        if (rec.type !== 'childList') continue;
        const parent = rec.target;
        if (!parent || parent.nodeType !== 1 || H.isIgnored(parent, ignoreSelectors)) continue;

        for (const node of rec.removedNodes) {
          if (node.nodeType !== 1 || !isFlagWorthy(node)) continue;
          const sig = getSignature(node);
          if (!removedPool.has(parent)) removedPool.set(parent, []);
          removedPool.get(parent).push({ ...sig, removedAt: now });
        }
      }

      for (const rec of records) {
        if (rec.type !== 'childList') continue;
        const parent = rec.target;
        if (!parent || parent.nodeType !== 1 || H.isIgnored(parent, ignoreSelectors)) continue;

        for (const node of rec.addedNodes) {
          if (node.nodeType === 1 && node.isConnected) {
            recordTrackedSubtree(node);
          }
        }

        const pool = removedPool.get(parent);
        if (!pool || !pool.length) continue;

        for (const node of rec.addedNodes) {
          if (node.nodeType !== 1 || !isFlagWorthy(node)) continue;
          const sig = getSignature(node);
          let matchIdx = pool.findIndex((item) => item.key === sig.key);
          if (matchIdx < 0 && !sig.hasExplicitKey) {
            matchIdx = pool.findIndex((item) => !item.hasExplicitKey && item.tagCls === sig.tagCls);
          }
          if (matchIdx >= 0) {
            const matched = pool.splice(matchIdx, 1)[0];
            events.push({
              container: H.describeSelector(parent),
              childTagCls: sig.tagCls,
              selector: sig.selector,
              key: sig.key,
              unchanged: matched.rawNorm === sig.rawNorm,
              tickBucket: Math.floor(now / 250),
            });
          }
        }
      }
    });

    if (document.body) {
      recordTrackedSubtree(document.body);
      observer.observe(document.body, { childList: true, subtree: true });
    }

    window.__uiProbeL0 = {
      collect() {
        observer.disconnect();
        return events;
      },
    };
  }, job.ignore);

  const stepMs = 500;
  if (job.clock === 'virtual') {
    let remaining = job.dwellMs;
    while (remaining > 0) {
      const chunk = Math.min(stepMs, remaining);
      await page.clock.runFor(chunk);
      await sleep(35);
      remaining -= chunk;
    }
  } else {
    await sleep(job.dwellMs);
  }

  const events = await page.evaluate(() => {
    return window.__uiProbeL0 ? window.__uiProbeL0.collect() : [];
  });

  if (!events.length) return [];

  const groups = new Map();
  for (const ev of events) {
    const groupKey = `${ev.container}::${ev.childTagCls}`;
    if (!groups.has(groupKey)) {
      groups.set(groupKey, {
        container: ev.container,
        childTagCls: ev.childTagCls,
        selector: `${ev.container} > ${ev.selector}`,
        recreatedCount: 0,
        unchangedCount: 0,
        ticks: new Set(),
        sampleKeys: [],
      });
    }
    const g = groups.get(groupKey);
    g.recreatedCount += 1;
    if (ev.unchanged) g.unchangedCount += 1;
    g.ticks.add(ev.tickBucket);
    if (g.sampleKeys.length < 4 && !g.sampleKeys.includes(ev.key)) {
      g.sampleKeys.push(ev.key);
    }
  }

  const findings = [];
  for (const g of groups.values()) {
    const unchangedRatio = Number((g.unchangedCount / g.recreatedCount).toFixed(2));
    findings.push({
      layer: 0,
      rule: 'dom-churn-recreate',
      severity: 'error',
      container: g.container,
      selector: g.selector,
      message: `${g.childTagCls} inside ${g.container} was destroyed and recreated ${g.recreatedCount} time(s) across ${g.ticks.size} tick(s) during idle observation`,
      evidence: {
        recreatedCount: g.recreatedCount,
        ticksAffected: g.ticks.size,
        unchangedRatio,
        sampleKeys: g.sampleKeys,
      },
      hint: 'Patch existing DOM nodes in place (keyed reconciliation) instead of replaceChildren() or innerHTML.',
    });
  }

  return findings;
}
