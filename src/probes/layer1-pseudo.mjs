import { ensureBrowserHelpers } from './helpers.mjs';

async function resolveObjectArrayNodeIds(cdp, expression, count, objectGroup) {
  const nodeIds = new Array(count).fill(null);
  if (count <= 0) return nodeIds;

  const EVAL_CHUNK = 1000;
  const REQ_CONCURRENCY = 64;
  try {
    for (let start = 0; start < count; start += EVAL_CHUNK) {
      const end = Math.min(count, start + EVAL_CHUNK);
      const evalRes = await cdp.send('Runtime.evaluate', {
        expression: `${expression}.slice(${start}, ${end})`,
        objectGroup,
        returnByValue: false,
      });
      const arrayObjectId = evalRes?.result?.objectId;
      if (!arrayObjectId) continue;

      const propsRes = await cdp.send('Runtime.getProperties', {
        objectId: arrayObjectId,
        ownProperties: true,
      });

      const entries = [];
      for (const prop of propsRes?.result || []) {
        if (!/^\d+$/.test(prop.name)) continue;
        const objectId = prop.value?.objectId;
        if (!objectId) continue;
        entries.push({ idx: start + Number(prop.name), objectId });
      }

      for (let i = 0; i < entries.length; i += REQ_CONCURRENCY) {
        const batch = entries.slice(i, i + REQ_CONCURRENCY);
        const resolved = await Promise.all(
          batch.map((entry) =>
            cdp
              .send('DOM.requestNode', { objectId: entry.objectId })
              .then((req) => req?.nodeId || null)
              .catch(() => null)
          )
        );
        for (let k = 0; k < batch.length; k++) {
          nodeIds[batch[k].idx] = resolved[k];
        }
      }
    }
  } finally {
    await cdp.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => {});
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

  try {
    const setupAndDiscovery = await page.evaluate(({
      ignore,
      maxElements,
      precomputePrep,
    }) => {
      const H = window.__uiProbeHelpers;
      const combinedIgnore = H.compileIgnoreSelector(ignore);
      window.__uiProbeIgnore = combinedIgnore;

      const baselineLayout = document.body ? H.checkLayoutIssues(combinedIgnore) : [];
      const hasRunningAnimations = typeof document.getAnimations === 'function' && document.getAnimations().length > 0;

      // 1. Disable transitions & CSS animations temporarily so steady-state geometry is measured
      const styleEl = document.createElement('style');
      styleEl.id = '__ui_probe_no_transition';
      styleEl.textContent = '*, *::before, *::after { transition-duration: 0s !important; transition-delay: 0s !important; animation: none !important; }';
      (document.head || document.documentElement).appendChild(styleEl);
      if (document.body) void document.body.offsetHeight;

      const frozenBaseline = hasRunningAnimations && document.body ? H.checkLayoutIssues(combinedIgnore) : [];
      const baselineSet = new Set(baselineLayout.map((item) => item.key));
      for (const item of frozenBaseline) baselineSet.add(item.key);
      window.__uiProbeBaselineKeys = baselineSet;
      window.__uiProbeReportedRestKeys = new Set(baselineSet);

      if (!document.body) {
        return { baselineLayout, targets: [], uniqueCount: 0, globalPoolCount: 0 };
      }

      const matchesIgnore = (el) =>
        Boolean((el.id && el.id.startsWith('__ui_probe')) || (combinedIgnore && el.matches(combinedIgnore)));

      if (matchesIgnore(document.documentElement)) {
        return { baselineLayout, targets: [], uniqueCount: 0, globalPoolCount: 0 };
      }
      const rootCs = getComputedStyle(document.documentElement);
      if (rootCs.display === 'none' || rootCs.visibility === 'hidden' || Number(rootCs.opacity) <= 0.01) {
        return { baselineLayout, targets: [], uniqueCount: 0, globalPoolCount: 0 };
      }

      // 2. Analyze CSSOM stylesheets to discover which selectors can actually match :hover / :active / :focus*
      const HOVER_RE = /:hover(?![a-zA-Z0-9_-])/;
      const ACTIVE_RE = /:active(?![a-zA-Z0-9_-])/;
      const FOCUS_RE = /:focus(?:-visible|-within)?(?![a-zA-Z0-9_-])/;
      const STRIP_TOP_RE = /^(:hover|:active|:focus-visible|:focus-within|:focus|::[a-zA-Z0-9_-]+(?:\([^)]*\))?|:(?:before|after|first-line|first-letter)(?![a-zA-Z0-9_-]))/;

      let cssomComplete = true;
      let hoverAll = false;
      let activeAll = false;
      let focusAll = false;
      const hoverSelSet = new Set();
      const activeSelSet = new Set();
      const focusSelSet = new Set();

      function splitTopLevel(str, isDelim) {
        const parts = [];
        let dp = 0;
        let db = 0;
        let q = null;
        let esc = false;
        let start = 0;
        for (let i = 0; i < str.length; i++) {
          const ch = str[i];
          if (esc) {
            esc = false;
            continue;
          }
          if (ch === '\\') {
            esc = true;
            continue;
          }
          if (q) {
            if (ch === q) q = null;
            continue;
          }
          if (ch === '"' || ch === "'") q = ch;
          else if (ch === '(') dp++;
          else if (ch === ')' && dp > 0) dp--;
          else if (ch === '[') db++;
          else if (ch === ']' && db > 0) db--;
          else if (dp === 0 && db === 0 && isDelim(ch)) {
            const p = str.slice(start, i).trim();
            if (p) parts.push(p);
            start = i + 1;
          }
        }
        const tail = str.slice(start).trim();
        if (tail) parts.push(tail);
        return parts;
      }

      function stripTopLevelPseudoTokens(compound) {
        let out = '';
        let dp = 0;
        let db = 0;
        let q = null;
        let esc = false;
        for (let i = 0; i < compound.length; i++) {
          const ch = compound[i];
          if (esc) {
            out += ch;
            esc = false;
            continue;
          }
          if (ch === '\\') {
            out += ch;
            esc = true;
            continue;
          }
          if (q) {
            out += ch;
            if (ch === q) q = null;
            continue;
          }
          if (ch === '"' || ch === "'") {
            out += ch;
            q = ch;
            continue;
          }
          if (ch === '(') dp++;
          else if (ch === ')' && dp > 0) dp--;
          else if (ch === '[') db++;
          else if (ch === ']' && db > 0) db--;
          else if (dp === 0 && db === 0 && ch === ':') {
            const m = compound.slice(i).match(STRIP_TOP_RE);
            if (m) {
              i += m[0].length - 1;
              continue;
            }
          }
          out += ch;
        }
        return out.trim();
      }

      function pseudoInsideParensOrHas(sel) {
        if (/:has\(/i.test(sel)) return { h: HOVER_RE.test(sel), a: ACTIVE_RE.test(sel), f: FOCUS_RE.test(sel) };
        let h = false;
        let a = false;
        let f = false;
        let dp = 0;
        let db = 0;
        let q = null;
        let esc = false;
        for (let i = 0; i < sel.length; i++) {
          const ch = sel[i];
          if (esc) { esc = false; continue; }
          if (ch === '\\') { esc = true; continue; }
          if (q) { if (ch === q) q = null; continue; }
          if (ch === '"' || ch === "'") q = ch;
          else if (ch === '(') dp++;
          else if (ch === ')' && dp > 0) dp--;
          else if (ch === '[') db++;
          else if (ch === ']' && db > 0) db--;
          else if (dp > 0 && db === 0 && ch === ':') {
            const rest = sel.slice(i);
            if (HOVER_RE.test(rest) && rest.startsWith(':hover')) h = true;
            else if (ACTIVE_RE.test(rest) && rest.startsWith(':active')) a = true;
            else if (FOCUS_RE.test(rest) && rest.startsWith(':focus')) f = true;
          }
        }
        return { h, a, f };
      }

      function processSelectorText(selText, nestedInRule) {
        const list = splitTopLevel(selText, (c) => c === ',');
        for (const complexSel of list) {
          const hasH = HOVER_RE.test(complexSel);
          const hasA = ACTIVE_RE.test(complexSel);
          const hasF = FOCUS_RE.test(complexSel);
          if (!hasH && !hasA && !hasF) continue;

          if (nestedInRule || complexSel.includes('&')) {
            if (hasH) hoverAll = true;
            if (hasA) activeAll = true;
            if (hasF) focusAll = true;
            continue;
          }

          const parenFlags = pseudoInsideParensOrHas(complexSel);
          if (parenFlags.h) hoverAll = true;
          if (parenFlags.a) activeAll = true;
          if (parenFlags.f) focusAll = true;

          const compounds = splitTopLevel(complexSel, (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '>' || c === '+' || c === '~');
          for (const comp of compounds) {
            const ch = !parenFlags.h && HOVER_RE.test(comp);
            const ca = !parenFlags.a && ACTIVE_RE.test(comp);
            const cf = !parenFlags.f && FOCUS_RE.test(comp);
            if (!ch && !ca && !cf) continue;

            const base = stripTopLevelPseudoTokens(comp);
            if (!base || base === '*') {
              if (ch) hoverAll = true;
              if (ca) activeAll = true;
              if (cf) focusAll = true;
              continue;
            }
            let valid = false;
            try {
              document.documentElement.matches(base);
              valid = true;
            } catch {
              valid = false;
            }
            if (!valid) {
              if (ch) hoverAll = true;
              if (ca) activeAll = true;
              if (cf) focusAll = true;
              continue;
            }
            if (ch && !hoverAll) hoverSelSet.add(base);
            if (ca && !activeAll) activeSelSet.add(base);
            if (cf && !focusAll) focusSelSet.add(base);
          }
        }
      }

      function walkRules(rules, nestedInRule) {
        for (let i = 0; i < rules.length; i++) {
          const rule = rules[i];
          if (typeof rule.selectorText === 'string') {
            processSelectorText(rule.selectorText, nestedInRule);
            if (rule.cssRules && rule.cssRules.length) {
              walkRules(rule.cssRules, true);
            }
          } else if (rule.styleSheet) {
            walkSheet(rule.styleSheet);
          } else if (rule.cssRules) {
            walkRules(rule.cssRules, nestedInRule);
          } else if (rule.type === 3) {
            cssomComplete = false;
          }
        }
      }

      function walkSheet(sheet) {
        if (!sheet) return;
        try {
          const rules = sheet.cssRules;
          if (!rules) {
            cssomComplete = false;
            return;
          }
          walkRules(rules, false);
        } catch {
          cssomComplete = false;
        }
      }

      for (const sheet of document.styleSheets) {
        if (!cssomComplete) break;
        walkSheet(sheet);
      }
      if (cssomComplete && Array.isArray(document.adoptedStyleSheets)) {
        for (const sheet of document.adoptedStyleSheets) {
          if (!cssomComplete) break;
          walkSheet(sheet);
        }
      }

      let hoverSel = '';
      let activeSel = '';
      let focusSel = '';
      if (cssomComplete) {
        if (!hoverAll && hoverSelSet.size) {
          hoverSel = [...hoverSelSet].join(', ');
          try { document.documentElement.matches(hoverSel); } catch { hoverAll = true; }
        }
        if (!activeAll && activeSelSet.size) {
          activeSel = [...activeSelSet].join(', ');
          try { document.documentElement.matches(activeSel); } catch { activeAll = true; }
        }
        if (!focusAll && focusSelSet.size) {
          focusSel = [...focusSelSet].join(', ');
          try { document.documentElement.matches(focusSel); } catch { focusAll = true; }
        }
      }

      // 3. Single-pass candidate & visible pool DFS
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const interactiveAncestors = new Set();
      for (const ia of document.body.querySelectorAll(H.INTERACTIVE_SELECTOR)) {
        if (matchesIgnore(ia)) continue;
        for (let p = ia.parentElement; p && p !== document.documentElement; p = p.parentElement) {
          if (interactiveAncestors.has(p)) break;
          interactiveAncestors.add(p);
        }
      }

      const pointerAncestors = new Set();
      const visibleSet = new WeakSet();
      const globalPool = [];
      const visibleNodes = [];

      function visit(el, parentCursor) {
        if (matchesIgnore(el)) return;
        if (el.shadowRoot) cssomComplete = false;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0.01) return;

        const r = el.getBoundingClientRect();
        const isVisible =
          r.width >= 2 &&
          r.height >= 2 &&
          r.right > 0 &&
          r.left < vw &&
          r.bottom > 0 &&
          r.top < vh;

        if (isVisible && el !== document.body) {
          visibleSet.add(el);
          if (globalPool.length < 200) {
            globalPool.push({
              el,
              left: r.left,
              top: r.top,
              width: r.width,
              height: r.height,
            });
          }

          const isSemantic = el.matches(H.INTERACTIVE_SELECTOR);
          const isPointer = !isSemantic && cs.cursor === 'pointer' && parentCursor !== 'pointer';
          if (isPointer) {
            for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
              if (pointerAncestors.has(p)) break;
              pointerAncestors.add(p);
            }
          }
          visibleNodes.push({
            el,
            isDirect: isSemantic || isPointer,
            rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
            pointerActive: cs.pointerEvents !== 'none',
          });
        }

        const nextCursor = el === document.body ? 'auto' : cs.cursor;
        for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
          visit(c, nextCursor);
        }
      }

      visit(document.body, 'auto');

      const groupCounts = new Map();
      const rawTargets = [];
      const COMPONENT_SEL = 'li, [class*="card"], [class*="row"], [class*="item"]';

      for (const item of visibleNodes) {
        if (rawTargets.length >= maxElements) break;
        const el = item.el;
        if (!item.isDirect) {
          if (
            !el.matches(COMPONENT_SEL) ||
            (!interactiveAncestors.has(el) && !pointerAncestors.has(el))
          ) {
            continue;
          }
        }

        const parentSel = el.parentElement ? H.describeSelector(el.parentElement) : 'root';
        const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).sort().join('.') : '';
        const grp = `${parentSel}::${el.tagName}.${cls}`;
        const prev = groupCounts.get(grp) || 0;
        if (prev >= 6) continue;
        groupCounts.set(grp, prev + 1);
        rawTargets.push(item);
      }

      const uniqueNodes = [];
      const nodeToIdx = new Map();
      const getUniqueIdx = (node) => {
        let idx = nodeToIdx.get(node);
        if (idx === undefined) {
          idx = uniqueNodes.length;
          uniqueNodes.push(node);
          nodeToIdx.set(node, idx);
        }
        return idx;
      };

      const targets = [];
      const targetMeta = [];
      const prepped = [];
      const restDocScroll = {
        dsw: document.documentElement.scrollWidth,
        dsh: document.documentElement.scrollHeight,
        bsw: document.body.scrollWidth,
        bsh: document.body.scrollHeight,
      };
      window.__uiProbeGlobalPool = globalPool;
      window.__uiProbeVisibleSet = visibleSet;
      // Re-walks the page after a late render so newly inserted/visible neighbors take part in shift checks.
      window.__uiProbeL1RebuildPool = () => {
        globalPool.length = 0;
        const walk = (el) => {
          if (matchesIgnore(el)) return;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0.01) return;
          if (el !== document.body) {
            const r = el.getBoundingClientRect();
            if (r.width >= 2 && r.height >= 2 && r.right > 0 && r.left < vw && r.bottom > 0 && r.top < vh) {
              visibleSet.add(el);
              if (globalPool.length < 200) {
                globalPool.push({ el, left: r.left, top: r.top, width: r.width, height: r.height });
              }
            }
          }
          for (let c = el.firstElementChild; c; c = c.nextElementSibling) walk(c);
        };
        walk(document.body);
      };
      window.__uiProbeDocScroll = restDocScroll;

      const computeScopeRoot = (t) => {
        if (t.matches(COMPONENT_SEL)) return t;
        let walk = t.parentElement;
        for (let d = 0; d < 6 && walk && walk !== document.body && walk !== document.documentElement; d++) {
          if (walk.matches(COMPONENT_SEL)) return walk;
          walk = walk.parentElement;
        }
        const p = t.parentElement;
        if (p && p !== document.body && p !== document.documentElement && p.childElementCount <= 32) {
          return p;
        }
        if (p === document.body && document.body.childElementCount <= 32) {
          return document.body;
        }
        return t;
      };

      const buildTargetPrep = (t, r, pointerActive, chainNodes, hoverAncestors, scopeRoot, docScroll) => {
        const cx = (Math.max(0, r.left) + Math.min(vw, r.right)) / 2;
        const cy = (Math.max(0, r.top) + Math.min(vh, r.bottom)) / 2;
        const hitEl = pointerActive ? document.elementFromPoint(cx, cy) : null;
        const beforeHit = Boolean(hitEl && (t === hitEl || t.contains(hitEl) || hitEl.contains(t)));

        const chainNodeSet = new Set(chainNodes);
        const localSiblings = [];
        const localSet = new Set();
        const addLocal = (el) => {
          if (!el || localSiblings.length >= 48 || localSet.has(el)) return;
          if (!el.isConnected || el === t || chainNodeSet.has(el) || t.contains(el)) return;
          if (!visibleSet.has(el)) return;
          const or = el.getBoundingClientRect();
          if (or.width < 2 || or.height < 2) return;
          localSet.add(el);
          localSiblings.push({ el, left: or.left, top: or.top, width: or.width, height: or.height });
        };

        for (const base of [t.parentElement, t.parentElement?.parentElement, t.parentElement?.parentElement?.parentElement]) {
          if (!base || !base.children) continue;
          for (const sib of base.children) addLocal(sib);
        }
        for (const anc of hoverAncestors) {
          if (localSiblings.length >= 48) break;
          const ap = anc?.parentElement;
          if (!ap || !ap.children) continue;
          for (const sib of ap.children) addLocal(sib);
        }

        return {
          gen: window.__uiProbeL1MutGen || 0,
          beforeRect: r,
          cx,
          cy,
          beforeHit,
          scopeRoot,
          localSiblings,
          localSet,
          chainNodeSet,
          beforeTargetScroll: { sw: t.scrollWidth, sh: t.scrollHeight },
          beforeDocScroll: docScroll,
          beforeChainDims: chainNodes.map((node) => ({
            el: node,
            sw: node.scrollWidth,
            sh: node.scrollHeight,
            cw: node.clientWidth,
            ch: node.clientHeight,
          })),
        };
      };

      window.__uiProbeL1ScopeRoot = computeScopeRoot;
      window.__uiProbeL1BuildPrep = buildTargetPrep;

      if (precomputePrep) {
        // Virtual-clock preps are measured once up front; count later DOM mutations (e.g. a late
        // fetch render) so each check can detect a stale baseline and re-measure it.
        window.__uiProbeL1MutGen = 0;
        const mutObserver = new MutationObserver(() => {
          window.__uiProbeL1MutGen += 1;
        });
        mutObserver.observe(document.documentElement, {
          subtree: true,
          childList: true,
          attributes: true,
          characterData: true,
        });
        window.__uiProbeL1MutObserver = mutObserver;
      }

      for (const item of rawTargets) {
        const t = item.el;
        const chainNodes = [];
        let cur = t;
        let depth = 0;
        while (cur && cur !== document.documentElement && depth < 48) {
          chainNodes.push(cur);
          cur = cur.parentElement;
          depth++;
        }

        const disabled = Boolean(t.disabled || t.getAttribute('aria-disabled') === 'true');
        const focusable = t.matches('a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex="-1"])');

        const hoverNodes = !cssomComplete || hoverAll
          ? chainNodes
          : (hoverSel ? chainNodes.filter((n) => n.matches(hoverSel)) : []);
        const activeNodes = disabled
          ? []
          : (!cssomComplete || activeAll
              ? chainNodes
              : (activeSel ? chainNodes.filter((n) => n.matches(activeSel)) : []));

        const needsHover = hoverNodes.length > 0;
        const needsActive = !disabled && activeNodes.length > 0;
        const needsFocus = Boolean(
          !disabled &&
            focusable &&
            (!cssomComplete ||
              focusAll ||
              (focusSel &&
                (chainNodes.some((n) => n.matches(focusSel)) || document.documentElement.matches(focusSel))))
        );

        if (!needsHover && !needsActive && !needsFocus) continue;

        const hoverChainIndices = hoverNodes.map(getUniqueIdx);
        const activeUnionSet = new Set(hoverChainIndices);
        for (const n of activeNodes) activeUnionSet.add(getUniqueIdx(n));
        const activeUnionIndices = needsActive ? [...activeUnionSet] : [];
        const targetUniqueIdx = needsFocus ? getUniqueIdx(t) : null;
        // Real focus also matches :focus-within on every ancestor of the focused element.
        // chainNodes stops below <html>, so include the root element explicitly (e.g. html:focus-within).
        const focusWithinIndices = needsFocus
          ? [...chainNodes.slice(1), document.documentElement]
              .filter((n) => !cssomComplete || focusAll || (focusSel && n.matches(focusSel)))
              .map(getUniqueIdx)
          : [];
        const scopeRoot = computeScopeRoot(t);

        if (precomputePrep) {
          prepped.push(
            buildTargetPrep(t, item.rect, item.pointerActive, chainNodes, hoverNodes, scopeRoot, restDocScroll)
          );
        }

        targets.push(t);
        targetMeta.push({
          selector: H.describeSelector(t),
          disabled,
          focusable,
          needsHover,
          needsActive,
          needsFocus,
          hoverChainIndices,
          activeUnionIndices,
          targetUniqueIdx,
          focusWithinIndices,
        });
      }

      window.__uiProbeTargets = targets;
      window.__uiProbeUniqueNodes = uniqueNodes;
      if (precomputePrep) {
        window.__uiProbePrepped = prepped;
      }

      return {
        baselineLayout,
        targets: targetMeta,
        uniqueCount: uniqueNodes.length,
        globalPoolCount: globalPool.length,
      };
    }, {
      ignore: job.ignore,
      maxElements: job.maxElements || 120,
      precomputePrep: job.clock === 'virtual',
    });

    for (const issue of setupAndDiscovery.baselineLayout || []) {
      pushFinding({
        layer: 1,
        rule: 'layout-overflow',
        severity: 'error',
        selector: issue.selector,
        message: issue.message,
        hint: 'Ensure containers allow shrinking (min-width: 0), scroll cleanly, or mark intentional decorations with data-allow-overflow.',
      });
    }

    if (setupAndDiscovery.targets.length === 0) return findings;

    await cdp.send('DOM.enable');
    await cdp.send('CSS.enable');
    await cdp.send('DOM.getDocument', { depth: 0 });

    const uniqueNodeIds = await resolveObjectArrayNodeIds(
      cdp,
      'window.__uiProbeUniqueNodes',
      setupAndDiscovery.uniqueCount,
      'ui-probe-l1'
    );

    const activeForced = new Map(); // nodeId -> comma-joined pseudo key
    const setForcedMap = async (desiredMap) => {
      const ops = [];
      for (const [nid] of activeForced) {
        if (!desiredMap.has(nid)) {
          ops.push([nid, []]);
        }
      }
      for (const [nid, pseudoArr] of desiredMap) {
        const nextKey = pseudoArr.join(',');
        if (activeForced.get(nid) !== nextKey) {
          ops.push([nid, pseudoArr]);
        }
      }
      if (!ops.length) return;
      for (const [nid, pseudoArr] of ops) {
        if (pseudoArr.length) activeForced.set(nid, pseudoArr.join(','));
        else activeForced.delete(nid);
      }
      await Promise.all(
        ops.map(([nodeId, forcedPseudoClasses]) =>
          cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses }).catch(() => {})
        )
      );
    };

    try {
      const isVirtual = job.clock === 'virtual';

      for (let i = 0; i < setupAndDiscovery.targets.length; i++) {
        const meta = setupAndDiscovery.targets[i];
        let prepOk = true;

        const measurePrep = async (intoVirtualSlot) => {
          await setForcedMap(new Map());
          const livePrep = await page.evaluate(({ index, ignore, hoverNodeIndices, virtualSlot }) => {
            const H = window.__uiProbeHelpers;
            const target = window.__uiProbeTargets?.[index];
            if (!target || !target.isConnected || !H.isVisibleElement(target, ignore)) {
              return { skip: true };
            }

            const r = target.getBoundingClientRect();
            const cs = getComputedStyle(target);
            const chainNodes = [];
            let cur = target;
            let depth = 0;
            while (cur && cur !== document.documentElement && depth < 48) {
              chainNodes.push(cur);
              cur = cur.parentElement;
              depth++;
            }
            const uniq = window.__uiProbeUniqueNodes || [];
            const hoverAncestors = hoverNodeIndices.map((idx) => uniq[idx]).filter(Boolean);
            const scopeRoot = window.__uiProbeL1ScopeRoot(target);
            const liveDocScroll = {
              dsw: document.documentElement.scrollWidth,
              dsh: document.documentElement.scrollHeight,
              bsw: document.body.scrollWidth,
              bsh: document.body.scrollHeight,
            };

            let newRestIssues = [];
            if (virtualSlot && window.__uiProbeRefreshedGen !== (window.__uiProbeL1MutGen || 0)) {
              // The page changed since discovery: refresh the shared rest-state baselines once per DOM generation.
              window.__uiProbeRefreshedGen = window.__uiProbeL1MutGen || 0;
              window.__uiProbeL1RebuildPool?.();
              const restIssues = H.checkLayoutIssues(window.__uiProbeIgnore ?? ignore);
              const reported = window.__uiProbeReportedRestKeys;
              if (reported) {
                newRestIssues = restIssues.filter((iss) => !reported.has(iss.key));
                for (const iss of newRestIssues) reported.add(iss.key);
              }
              const baselineKeys = window.__uiProbeBaselineKeys;
              if (baselineKeys) {
                // Replace (not extend) so issues fixed by the late render are no longer filtered out.
                baselineKeys.clear();
                for (const iss of restIssues) baselineKeys.add(iss.key);
              }
            }

            const prep = window.__uiProbeL1BuildPrep(
              target,
              { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
              cs.pointerEvents !== 'none',
              chainNodes,
              hoverAncestors,
              scopeRoot,
              liveDocScroll
            );
            if (virtualSlot) {
              window.__uiProbePrepped[index] = prep;
            } else {
              window.__uiProbePrep = prep;
            }
            return { skip: false, newRestIssues };
          }, {
            index: i,
            ignore: job.ignore,
            hoverNodeIndices: meta.hoverChainIndices,
            virtualSlot: intoVirtualSlot,
          });
          for (const issue of livePrep.newRestIssues || []) {
            pushFinding({
              layer: 1,
              rule: 'layout-overflow',
              severity: 'error',
              selector: issue.selector,
              message: issue.message,
              hint: 'Ensure containers allow shrinking (min-width: 0), scroll cleanly, or mark intentional decorations with data-allow-overflow.',
            });
          }
          return !livePrep.skip;
        };

        if (!isVirtual) {
          prepOk = await measurePrep(false);
        }

        if (!prepOk) continue;

        const evaluateCheck = (pseudoLabel) =>
          page.evaluate(({ index, ignoreFallback, label, isVirtualMode }) => {
            const H = window.__uiProbeHelpers;
            const target = window.__uiProbeTargets?.[index];
            const prepData = isVirtualMode ? window.__uiProbePrepped?.[index] : window.__uiProbePrep;
            if (!target || !target.isConnected || !prepData) return { detached: true };
            if (isVirtualMode && prepData.gen !== (window.__uiProbeL1MutGen || 0)) return { stale: true };

            // Force synchronous layout recalculation
            void document.body.offsetHeight;

            const ar = target.getBoundingClientRect();
            const br = prepData.beforeRect;

            const retracted = [];
            if (label === ':hover') {
              if (ar.left - br.left >= 2) retracted.push(`left +${(ar.left - br.left).toFixed(1)}px`);
              if (br.right - ar.right >= 2) retracted.push(`right -${(br.right - ar.right).toFixed(1)}px`);
              if (ar.top - br.top >= 2) retracted.push(`top +${(ar.top - br.top).toFixed(1)}px`);
              if (br.bottom - ar.bottom >= 2) retracted.push(`bottom -${(br.bottom - ar.bottom).toFixed(1)}px`);
            }
            const centerEscaped =
              label === ':hover' &&
              (prepData.cx < ar.left || prepData.cx > ar.right || prepData.cy < ar.top || prepData.cy > ar.bottom);

            let occludedBy = null;
            if (label === ':hover' && prepData.beforeHit && ar.width >= 2 && ar.height >= 2) {
              const hit = document.elementFromPoint(prepData.cx, prepData.cy);
              if (hit && hit !== target && !target.contains(hit) && !hit.contains(target)) {
                occludedBy = H.describeSelector(hit);
              }
            }

            const shifted = [];
            const checkShiftList = (list, filterOutLocalAndAncestors) => {
              for (const item of list) {
                if (!item.el.isConnected) continue;
                if (filterOutLocalAndAncestors) {
                  if (item.el === target || prepData.chainNodeSet.has(item.el) || prepData.localSet.has(item.el) || target.contains(item.el)) {
                    continue;
                  }
                }
                const nr = item.el.getBoundingClientRect();
                if (
                  Math.abs(nr.left - item.left) >= 1.5 ||
                  Math.abs(nr.top - item.top) >= 1.5 ||
                  Math.abs(nr.width - item.width) >= 1.5 ||
                  Math.abs(nr.height - item.height) >= 1.5
                ) {
                  shifted.push({
                    selector: H.describeSelector(item.el),
                    dx: Number((nr.left - item.left).toFixed(1)),
                    dy: Number((nr.top - item.top).toFixed(1)),
                    dw: Number((nr.width - item.width).toFixed(1)),
                    dh: Number((nr.height - item.height).toFixed(1)),
                  });
                  if (shifted.length >= 3) return;
                }
              }
            };

            checkShiftList(prepData.localSiblings, false);

            const targetRectChanged =
              Math.abs(ar.left - br.left) >= 0.5 ||
              Math.abs(ar.top - br.top) >= 0.5 ||
              Math.abs(ar.right - br.right) >= 0.5 ||
              Math.abs(ar.bottom - br.bottom) >= 0.5;
            const targetScrollChanged =
              target.scrollWidth !== prepData.beforeTargetScroll.sw ||
              target.scrollHeight !== prepData.beforeTargetScroll.sh;
            const docScrollChanged =
              document.documentElement.scrollWidth !== prepData.beforeDocScroll.dsw ||
              document.documentElement.scrollHeight !== prepData.beforeDocScroll.dsh ||
              document.body.scrollWidth !== prepData.beforeDocScroll.bsw ||
              document.body.scrollHeight !== prepData.beforeDocScroll.bsh;
            let chainDimsChanged = false;
            for (const c of prepData.beforeChainDims) {
              if (
                !c.el.isConnected ||
                c.el.scrollWidth !== c.sw ||
                c.el.scrollHeight !== c.sh ||
                c.el.clientWidth !== c.cw ||
                c.el.clientHeight !== c.ch
              ) {
                chainDimsChanged = true;
                break;
              }
            }

            if (shifted.length === 0 && (targetRectChanged || targetScrollChanged || docScrollChanged || chainDimsChanged)) {
              checkShiftList(window.__uiProbeGlobalPool || [], true);
            }

            const ignoreArg = window.__uiProbeIgnore !== undefined ? window.__uiProbeIgnore : ignoreFallback;
            const scanRoot =
              !targetRectChanged && !targetScrollChanged && shifted.length === 0 && !docScrollChanged && !chainDimsChanged
                ? prepData.scopeRoot
                : document.body;
            const currentLayout = H.checkLayoutIssues(ignoreArg, scanRoot);
            const baselineSet = window.__uiProbeBaselineKeys;
            const newLayout = baselineSet
              ? currentLayout.filter((iss) => !baselineSet.has(iss.key))
              : currentLayout;

            return {
              detached: false,
              retracted,
              centerEscaped,
              occludedBy,
              shifted,
              newLayout,
            };
          }, { index: i, ignoreFallback: job.ignore, label: pseudoLabel, isVirtualMode: isVirtual });

        // In virtual-clock mode, re-measure the rest baseline once if the DOM changed since it was taken.
        const runCheck = async (pseudoLabel, desired) => {
          await setForcedMap(desired);
          let check = await evaluateCheck(pseudoLabel);
          if (check.stale) {
            if (!(await measurePrep(true))) return { detached: true };
            await setForcedMap(desired);
            check = await evaluateCheck(pseudoLabel);
          }
          return check;
        };

        const recordCheckFindings = (pseudoLabel, check) => {
          if (check.detached || check.stale) return;

          if (check.retracted.length || check.centerEscaped) {
            pushFinding({
              layer: 1,
              rule: 'hover-pointer-escape',
              severity: 'error',
              pseudo: pseudoLabel,
              selector: meta.selector,
              message: `${meta.selector} shrinks or shifts away on :hover (${check.retracted.join(', ') || 'center escaped'}), which can cause edge hover oscillation`,
              evidence: { retracted: check.retracted, centerEscaped: check.centerEscaped },
              hint: 'Avoid directional translate/margin/size shrinkage on :hover; keep hit bounds stationary or expand symmetrically.',
            });
          }

          if (check.shifted.length) {
            pushFinding({
              layer: 1,
              rule: 'sibling-layout-shift',
              severity: pseudoLabel === ':hover' ? 'error' : 'warning',
              pseudo: pseudoLabel,
              selector: meta.selector,
              message: `Applying ${pseudoLabel} on ${meta.selector} shifted ${check.shifted.length} sibling/neighbor element(s) (first: ${check.shifted[0].selector})`,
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
                pseudo: pseudoLabel,
                selector: nl.selector,
                message: `Applying ${pseudoLabel} on ${meta.selector} caused layout overflow: ${nl.message}`,
                hint: 'Contain hover growth within the viewport/parent or use transform with margin clearance.',
              });
            }
          }

          if (check.occludedBy) {
            pushFinding({
              layer: 1,
              rule: 'hover-hit-occluded',
              severity: 'warning',
              pseudo: pseudoLabel,
              selector: meta.selector,
              message: `Center point of ${meta.selector} becomes occluded by ${check.occludedBy} during :hover`,
              hint: 'Ensure hover-revealed overlays do not cover the trigger hit area, or use pointer-events: none.',
            });
          }
        };

        let targetDetached = false;
        if (meta.needsHover) {
          const desired = new Map();
          for (const uIdx of meta.hoverChainIndices) {
            const nid = uniqueNodeIds[uIdx];
            if (nid) desired.set(nid, ['hover']);
          }
          if (desired.size) {
            const hoverCheck = await runCheck(':hover', desired);
            recordCheckFindings(':hover', hoverCheck);
            targetDetached = Boolean(hoverCheck.detached);
          }
        }

        if (!targetDetached && meta.needsActive) {
          const desired = new Map();
          for (const uIdx of meta.activeUnionIndices) {
            const nid = uniqueNodeIds[uIdx];
            if (nid) desired.set(nid, ['hover', 'active']);
          }
          if (desired.size) {
            const activeCheck = await runCheck(':hover:active', desired);
            recordCheckFindings(':hover:active', activeCheck);
            targetDetached = Boolean(activeCheck.detached);
          }
        }

        if (!targetDetached && meta.needsFocus && meta.targetUniqueIdx !== null) {
          const targetNid = uniqueNodeIds[meta.targetUniqueIdx];
          if (targetNid) {
            const desired = new Map([[targetNid, ['focus', 'focus-visible', 'focus-within']]]);
            for (const uIdx of meta.focusWithinIndices) {
              const nid = uniqueNodeIds[uIdx];
              if (nid && nid !== targetNid) desired.set(nid, ['focus-within']);
            }
            const focusCheck = await runCheck(':focus-visible', desired);
            recordCheckFindings(':focus-visible', focusCheck);
          }
        }
      }
    } finally {
      await setForcedMap(new Map()).catch(() => {});
    }
  } finally {
    await page.evaluate(() => {
      window.__uiProbeL1MutObserver?.disconnect();
      delete window.__uiProbeL1MutObserver;
      delete window.__uiProbeL1MutGen;
      delete window.__uiProbeRefreshedGen;
      delete window.__uiProbeL1RebuildPool;
      delete window.__uiProbeReportedRestKeys;
      document.getElementById('__ui_probe_no_transition')?.remove();
      delete window.__uiProbeTargets;
      delete window.__uiProbeBeforeOthers;
      delete window.__uiProbeVisiblePool;
      delete window.__uiProbeVisibleSet;
      delete window.__uiProbeGlobalPool;
      delete window.__uiProbeUniqueNodes;
      delete window.__uiProbePrepped;
      delete window.__uiProbeDocScroll;
      delete window.__uiProbeFallbackChain;
      delete window.__uiProbePrep;
      delete window.__uiProbeBaselineKeys;
      delete window.__uiProbeIgnore;
      delete window.__uiProbeL1ScopeRoot;
      delete window.__uiProbeL1BuildPrep;
    }).catch(() => {});
  }

  return findings;
}
