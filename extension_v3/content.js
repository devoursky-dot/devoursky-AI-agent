(() => {
  if (window.__GNFLHS_AGENT_V2_LOADED__) return;
  window.__GNFLHS_AGENT_V2_LOADED__ = true;

  let elementRegistry = new Map();
  let autoObserver = null;
  let autoPollTimer = null;
  let memorySyncTimer = null;
  let isSyncingMemory = false;
  const processedHashes = new Set();
  const savedTurnHashes = new Set();

  function isContextValid() {
    try {
      return Boolean(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  }

  function cleanupInvalidContext() {
    if (autoObserver) { try { autoObserver.disconnect(); } catch (_) {} autoObserver = null; }
    if (autoPollTimer) { clearInterval(autoPollTimer); autoPollTimer = null; }
    if (memorySyncTimer) { clearInterval(memorySyncTimer); memorySyncTimer = null; }
  }

  function safeRuntimeSend(message, cb) {
    if (!isContextValid()) {
      cleanupInvalidContext();
      if (cb) cb({ ok: false, error: 'Extension context invalidated' });
      return;
    }
    try {
      if (cb) {
        chrome.runtime.sendMessage(message, (res) => {
          const err = chrome.runtime.lastError;
          if (err) cb({ ok: false, error: err.message });
          else cb(res);
        });
      } else {
        chrome.runtime.sendMessage(message, () => { void chrome.runtime.lastError; });
      }
    } catch (e) {
      cleanupInvalidContext();
      if (cb) cb({ ok: false, error: String(e?.message || e) });
    }
  }

  function safeRuntimeSendAsync(message) {
    return new Promise((resolve) => safeRuntimeSend(message, resolve));
  }

  async function safeStorageGetAsync(defaults) {
    if (isContextValid()) {
      try {
        const cfg = await chrome.storage.local.get(defaults);
        if (isContextValid()) return cfg;
      } catch (parseErr) { safeRuntimeSend({ type: "AI_JSON_PARSE_ERROR", error: parseErr?.message || "JSON parse failed" }); }
    }
    cleanupInvalidContext();
    return defaults;
  }

  function collapseSpaces(str) {
    let out = '';
    let prevSpace = false;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      const isSp = ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
      if (isSp) {
        if (!prevSpace) { out += ' '; prevSpace = true; }
      } else {
        out += ch;
        prevSpace = false;
      }
    }
    return out.trim();
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    const view = el.ownerDocument?.defaultView || window;
    const style = view.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function getElementLabel(el) {
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea') {
      return ((el.type === 'password' ? '' : el.value) || el.placeholder || el.getAttribute('aria-label') || el.name || '').trim().slice(0, 80);
    }
    if (tag === 'select') {
      return Array.from(el.options || []).map(o => o.text.trim()).join(' | ').slice(0, 100);
    }
    const raw = (el.innerText || el.textContent || el.getAttribute('aria-label') || el.title || '').trim();
    return collapseSpaces(raw).slice(0, 80);
  }

  function buildUniqueSelector(el) {
    if (el.id) return `#${CSS.escape(el.id)}`;
    const parts = [];
    let cur = el;
    const rootBody = el.ownerDocument?.body || document.body;
    while (cur && cur.nodeType === 1 && cur !== rootBody && parts.length < 5) {
      let part = cur.tagName.toLowerCase();
      if (cur.dataset && cur.dataset.testid) {
        part += `[data-testid="${CSS.escape(cur.dataset.testid)}"]`;
        parts.unshift(part);
        break;
      }
      const parent = cur.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter(c => c.tagName === cur.tagName);
        if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(cur) + 1})`;
      }
      parts.unshift(part);
      cur = parent;
    }
    return parts.join(' > ');
  }

  function getAllSearchRoots() {
    const roots = [document];
    document.querySelectorAll('iframe').forEach(ifr => {
      try {
        if (ifr.contentDocument && ifr.contentDocument.body) roots.push(ifr.contentDocument);
      } catch (_) {}
    });
    return roots;
  }

  function viewportRect(el) {
    const rect = el.getBoundingClientRect();
    let x = rect.left;
    let y = rect.top;
    let view = el.ownerDocument.defaultView;
    while (view && view !== window) {
      const frame = view.frameElement;
      if (!frame) break;
      const bounds = frame.getBoundingClientRect();
      x += bounds.left + frame.clientLeft;
      y += bounds.top + frame.clientTop;
      view = frame.ownerDocument.defaultView;
    }
    return { x, y, width: rect.width, height: rect.height };
  }

  function scanInteractiveElements() {
    elementRegistry.clear();
    const standardSelector = 'button, input, select, textarea, a[href], [role="button"], [role="tab"], [role="menuitem"], [onclick], [tabindex]';
    const roots = getAllSearchRoots();
    const candidateSet = new Set();
    for (const r of roots) r.querySelectorAll(standardSelector).forEach(el => candidateSet.add(el));
    for (const r of roots) {
      const view = r.defaultView || window;
      r.querySelectorAll('div, span, li, label, p').forEach(el => {
        if (candidateSet.has(el) || !isVisible(el)) return;
        if (view.getComputedStyle(el).cursor === 'pointer') {
          const text = (el.innerText || '').trim();
          if (text.length > 0 && text.length <= 60 && el.children.length <= 3) candidateSet.add(el);
        }
      });
    }
    const results = [];
    let idx = 0;
    for (const el of candidateSet) {
      if (!isVisible(el) || el.disabled) continue;
      const tag = el.tagName.toLowerCase();
      const label = getElementLabel(el);
      const role = el.getAttribute('role') || '';
      const isCustom = !['button', 'input', 'select', 'textarea', 'a'].includes(tag);
      const rect = viewportRect(el);
      elementRegistry.set(idx, el);
      results.push({
        ai_id: idx, tag,
        type: el.type || role || (isCustom ? 'clickable-custom' : tag),
        text: label, id: el.id || undefined, selector: buildUniqueSelector(el),
        inIframe: el.ownerDocument !== document ? true : undefined,
        rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) }
      });
      idx++;
    }
    return results;
  }

  function hitTest(x, y, root = document) {
    const el = root.elementFromPoint(x, y);
    if (!el) return { el: null };
    if (el.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (inner && inner !== el) return { el: inner, point: { x, y } };
    }
    if (el.tagName === 'IFRAME' && el.contentDocument) {
      const bounds = el.getBoundingClientRect();
      return hitTest(x - bounds.left - el.clientLeft, y - bounds.top - el.clientTop, el.contentDocument);
    }
    if (el.tagName === 'IFRAME') throw new Error('다른 도메인의 iframe 내부는 해당 페이지를 별도 탭으로 열어야 제어할 수 있습니다.');
    return { el, point: { x, y } };
  }

  function resolveTargetElement(step) {
    if (['click', 'input', 'get_rect'].includes(step.action) && (step.x != null || step.y != null)) {
      if (!Number.isFinite(step.x) || !Number.isFinite(step.y)) throw new Error('화면 좌표 x, y를 숫자로 지정하세요.');
      return { ...hitTest(step.x, step.y), matchedBy: 'coordinates' };
    }
    if (step.focused === true) {
      let el = document.activeElement;
      while (el?.shadowRoot?.activeElement || (el?.tagName === 'IFRAME' && el.contentDocument?.activeElement)) {
        el = el.shadowRoot?.activeElement || el.contentDocument.activeElement;
      }
      return { el, matchedBy: 'focused' };
    }
    if (step.selector) {
      for (const r of getAllSearchRoots()) {
        const found = r.querySelector(step.selector);
        if (found) return { el: found, matchedBy: 'selector' };
      }
    }
    if (step.id) {
      for (const r of getAllSearchRoots()) {
        const found = r.getElementById(step.id);
        if (found) return { el: found, matchedBy: 'id' };
      }
    }
    if (step.text !== undefined && step.text !== null && String(step.text).trim() !== '' && step.action !== 'input') {
      const targetText = String(step.text).trim();
      const scanned = scanInteractiveElements();
      const exact = scanned.find(item => item.text === targetText && (!step.tag || item.tag === step.tag.toLowerCase()));
      if (exact && elementRegistry.has(exact.ai_id)) return { el: elementRegistry.get(exact.ai_id), matchedBy: 'exact_text' };
      const partial = scanned.find(item => item.text.includes(targetText) && (!step.tag || item.tag === step.tag.toLowerCase()));
      if (partial && elementRegistry.has(partial.ai_id)) return { el: elementRegistry.get(partial.ai_id), matchedBy: 'partial_text' };
    }
    if (typeof step.ai_id === 'number') {
      if (!elementRegistry.has(step.ai_id)) scanInteractiveElements();
      const found = elementRegistry.get(step.ai_id);
      if (found && found.isConnected) return { el: found, matchedBy: 'ai_id' };
    }
    return { el: null, matchedBy: null };
  }

  function isDisabled(el) {
    return el.matches(':disabled') || Boolean(el.closest('[aria-disabled="true"], [inert]'));
  }

  function simulateClick(el, point = null) {
    if (isDisabled(el)) throw new Error('비활성화된 요소를 클릭할 수 없습니다.');
    if (!point) el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
    const view = el.ownerDocument?.defaultView || window;
    const rect = el.getBoundingClientRect();
    const opts = {
      bubbles: true, cancelable: true, composed: true, view, button: 0,
      clientX: point?.x ?? rect.left + rect.width / 2,
      clientY: point?.y ?? rect.top + rect.height / 2
    };
    el.dispatchEvent(new PointerEvent('pointerdown', opts));
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.dispatchEvent(new PointerEvent('pointerup', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
    if (point) {
      const control = el.closest('input, textarea, select, button, [contenteditable], a[href]');
      control?.focus();
      el.dispatchEvent(new view.MouseEvent('click', opts));
    } else {
      el.click();
    }
  }

  function setNativeValue(el, value) {
    const tag = el.tagName.toLowerCase();
    if (isDisabled(el) || el.readOnly) throw new Error('비활성화되었거나 읽기 전용인 입력란입니다.');
    const textInput = tag === 'input' && !['button', 'checkbox', 'file', 'hidden', 'image', 'radio', 'reset', 'submit'].includes(el.type);
    if (!el.isContentEditable && tag !== 'textarea' && !textInput) {
      throw new Error('텍스트를 입력할 수 있는 요소가 아닙니다.');
    }
    el.focus();
    const view = el.ownerDocument?.defaultView || window;
    if (el.isContentEditable) {
      const sel = view.getSelection();
      if (sel) {
        const range = el.ownerDocument.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      try {
        el.ownerDocument.execCommand('insertText', false, value);
      } catch (_) {
        el.textContent = value;
      }
      if ((el.innerText || el.textContent || '').trim() !== String(value).trim()) {
        el.textContent = value;
      }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: value, inputType: 'insertText' }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    const proto = tag === 'textarea' ? view.HTMLTextAreaElement.prototype : view.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    const previous = el.value;
    setter.call(el, value);
    if (el.value !== value) {
      setter.call(el, previous);
      throw new Error('입력란에서 지정한 값을 사용할 수 없습니다.');
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  async function executeDomAction(step) {
    const act = step.action;
    if (act === 'read_tab') {
      const elements = scanInteractiveElements();
      return {
        ok: true, url: location.href, title: document.title,
        scrollY: Math.round(window.scrollY),
        viewport: { width: window.innerWidth, height: window.innerHeight },
        documentHeight: document.documentElement.scrollHeight,
        interactiveElements: elements.slice(0, 60), totalInteractiveElements: elements.length,
        pageTextPreview: (document.body.innerText || '').slice(0, 2000)
      };
    }
    if (act === 'wait') {
      const ms = Math.min(Math.max(Number(step.ms) || 300, 50), 30000);
      await new Promise(r => setTimeout(r, ms));
      return { ok: true, waitedMs: ms };
    }
    if (act === 'scroll') {
      if (step.selector || typeof step.ai_id === 'number') {
        const { el } = resolveTargetElement(step);
        if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); return { ok: true, scrolledToElement: true }; }
      }
      window.scrollBy({ top: Number(step.y ?? step.deltaY ?? 500), behavior: 'instant' });
      return { ok: true, scrollY: Math.round(window.scrollY) };
    }
    if (act === 'click') {
      const { el, matchedBy, point } = resolveTargetElement(step);
      if (!el) return { ok: false, error: `클릭 대상을 찾지 못했습니다 (selector=${step.selector || ''}, text=${step.text || ''})` };
      simulateClick(el, point);
      return { ok: true, clicked: getElementLabel(el) || el.tagName, matchedBy };
    }
    if (act === 'dblclick') {
      const { el, matchedBy, point } = resolveTargetElement(step);
      if (!el) return { ok: false, error: `더블클릭 대상을 찾지 못했습니다 (selector=${step.selector || ''})` };
      simulateClick(el, point);
      el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, view: window, clientX: point?.x || 0, clientY: point?.y || 0 }));
      return { ok: true, dblclicked: getElementLabel(el) || el.tagName, matchedBy };
    }
    if (act === 'hover') {
      const { el, matchedBy, point } = resolveTargetElement(step);
      if (!el) return { ok: false, error: `호버 대상을 찾지 못했습니다 (selector=${step.selector || ''})` };
      const r = el.getBoundingClientRect();
      const cx = point?.x ?? (r.left + r.width / 2);
      const cy = point?.y ?? (r.top + r.height / 2);
      ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove'].forEach(t => {
        el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy }));
      });
      return { ok: true, hovered: getElementLabel(el) || el.tagName, matchedBy };
    }
    if (act === 'mouse_drag') {
      const { el } = step.selector || step.text || typeof step.ai_id === 'number' ? resolveTargetElement(step) : { el: null };
      const r = el ? el.getBoundingClientRect() : { left: Number(step.fromX || 0), top: Number(step.fromY || 0), width: 0, height: 0 };
      const sx = Number(step.fromX ?? (r.left + r.width / 2));
      const sy = Number(step.fromY ?? (r.top + r.height / 2));
      const ex = Number(step.toX ?? (sx + Number(step.dx || 0)));
      const ey = Number(step.toY ?? (sy + Number(step.dy || 0)));
      const targetEl = el || document.elementFromPoint(sx, sy) || document.body;
      targetEl.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: sx, clientY: sy, button: 0 }));
      targetEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: sx, clientY: sy, button: 0 }));
      const steps = Math.max(2, Math.min(20, Number(step.steps || 6)));
      for (let k = 1; k <= steps; k++) {
        const mx = sx + ((ex - sx) * k) / steps;
        const my = sy + ((ey - sy) * k) / steps;
        document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, clientX: mx, clientY: my, button: 0 }));
        document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: mx, clientY: my, button: 0 }));
      }
      document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, clientX: ex, clientY: ey, button: 0 }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: ex, clientY: ey, button: 0 }));
      return { ok: true, from: { x: Math.round(sx), y: Math.round(sy) }, to: { x: Math.round(ex), y: Math.round(ey) } };
    }
    if (act === 'key_press' || act === 'keyboard') {
      if (step.selector) {
        const { el } = resolveTargetElement(step);
        if (el) el.focus();
      }
      const target = document.activeElement || document.body;
      if (typeof step.insertText === 'string' && step.insertText.length) {
        document.execCommand('insertText', false, step.insertText);
        return { ok: true, inserted: step.insertText.length, target: target.tagName };
      }
      const key = String(step.key || 'Enter');
      const code = String(step.code || (key.length === 1 ? `Key${key.toUpperCase()}` : key));
      const keyCodeMap = { Enter: 13, Backspace: 8, Delete: 46, Escape: 27, Tab: 9, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, ' ': 32 };
      const keyCode = Number(step.keyCode || keyCodeMap[key] || key.charCodeAt(0) || 0);
      const opts = { key, code, keyCode, which: keyCode, ctrlKey: Boolean(step.ctrlKey), shiftKey: Boolean(step.shiftKey), altKey: Boolean(step.altKey), metaKey: Boolean(step.metaKey), bubbles: true, cancelable: true };
      const downOk = target.dispatchEvent(new KeyboardEvent('keydown', opts));
      if (downOk && !opts.ctrlKey && !opts.metaKey && !opts.altKey) {
        if (key === 'Backspace') document.execCommand('delete');
        else if (key === 'Delete') document.execCommand('forwardDelete');
        else if (key === 'Enter' && target.isContentEditable) document.execCommand('insertParagraph');
      }
      target.dispatchEvent(new KeyboardEvent('keyup', opts));
      return { ok: true, key, defaultPrevented: !downOk, target: target.tagName };
    }
    if (act === 'wait_for_selector') {
      const sel = String(step.selector || '').trim();
      if (!sel) return { ok: false, error: 'selector가 필요합니다.' };
      const desired = step.state || 'visible';
      const timeout = Math.min(Math.max(Number(step.timeout) || 8000, 200), 30000);
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        const el = document.querySelector(sel);
        const vis = Boolean(el && isVisible(el));
        if (desired === 'attached' && el) return { ok: true, state: 'attached', selector: sel };
        if (desired === 'visible' && vis) return { ok: true, state: 'visible', selector: sel };
        if (desired === 'hidden' && !vis) return { ok: true, state: 'hidden', selector: sel };
        await new Promise(r => setTimeout(r, 120));
      }
      return { ok: false, error: `wait_for_selector 시간 초과 (${sel}, state=${desired})` };
    }
    if (act === 'get_dom' || act === 'inspect_dom') {
      const el = step.selector ? document.querySelector(step.selector) : document.body;
      if (!el) return { ok: false, error: `DOM 요소를 찾지 못했습니다: ${step.selector}` };
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return {
        ok: true,
        tag: el.tagName,
        id: el.id || null,
        className: typeof el.className === 'string' ? el.className : '',
        rect: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
        computedStyle: { display: cs.display, position: cs.position, marginTop: cs.marginTop, padding: cs.padding, height: cs.height, minHeight: cs.minHeight },
        childCount: el.children.length,
        children: Array.from(el.children).slice(0, 40).map((c, idx) => ({
          index: idx, tag: c.tagName, id: c.id || null,
          className: typeof c.className === 'string' ? c.className : '',
          rect: { x: Math.round(c.getBoundingClientRect().left), y: Math.round(c.getBoundingClientRect().top), width: Math.round(c.getBoundingClientRect().width), height: Math.round(c.getBoundingClientRect().height) },
          text: (c.innerText || '').trim().slice(0, 80)
        })),
        innerText: (el.innerText || '').slice(0, Number(step.maxText || 2000)),
        outerHTML: el.outerHTML.slice(0, Number(step.maxHtml || 4000))
      };
    }
    if (act === 'page_metrics') {
      return {
        ok: true,
        url: location.href,
        title: document.title,
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY),
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        scrollWidth: document.documentElement.scrollWidth,
        scrollHeight: document.documentElement.scrollHeight,
        activeTag: document.activeElement?.tagName || null,
        activeId: document.activeElement?.id || null
      };
    }
    if (act === 'input') {
      const { el, matchedBy } = resolveTargetElement(step);
      if (!el) return { ok: false, error: `입력 대상을 찾지 못했습니다 (selector=${step.selector || ''})` };
      const textVal = String(step.text ?? step.value ?? '');
      setNativeValue(el, textVal);
      return { ok: true, inputLength: textVal.length, matchedBy };
    }
    if (act === 'select') {
      const { el, matchedBy } = resolveTargetElement(step);
      if (!el || el.tagName.toLowerCase() !== 'select') return { ok: false, error: 'select 요소를 찾지 못했습니다.' };
      const val = String(step.value ?? step.text ?? '');
      if (isDisabled(el)) return { ok: false, error: '비활성화된 선택 목록입니다.' };
      const options = Array.from(el.options).filter(o => !o.matches(':disabled'));
      const opt = options.find(o => o.value === val) || (val && options.find(o => o.text.trim().includes(val)));
      if (!opt) return { ok: false, error: `옵션을 찾지 못했습니다: ${val}` };
      el.value = opt.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, selected: opt.text.trim(), matchedBy };
    }
    if (act === 'get_rect') {
      const { el, matchedBy } = resolveTargetElement(step);
      if (!el) return { ok: false, error: '영역 측정 대상을 찾지 못했습니다.' };
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
      const view = el.ownerDocument?.defaultView || window;
      const cs = view.getComputedStyle(el);
      return {
        ok: true, matchedBy, dpr: window.devicePixelRatio || 1,
        rect: viewportRect(el),
        computedStyle: { display: cs.display, position: cs.position, width: cs.width, height: cs.height }
      };
    }
    if (act === 'apps_script_write') {
      const code = String(step.code ?? step.text ?? '');
      if (!code.trim()) return { ok: false, error: '입력할 code가 비어 있습니다.' };
      const editorInput = document.querySelector('.monaco-editor textarea.inputarea');
      if (!editorInput) return { ok: false, error: 'Apps Script Monaco 에디터를 찾지 못했습니다. 코드 편집 화면을 먼저 여세요.' };
      const viewLines = document.querySelector('.monaco-editor .view-lines');
      if (viewLines) simulateClick(viewLines);
      editorInput.focus();
      await new Promise(r => setTimeout(r, 120));
      document.execCommand('selectAll');
      await new Promise(r => setTimeout(r, 60));
      document.execCommand('delete');
      await new Promise(r => setTimeout(r, 60));
      const dt = new DataTransfer();
      dt.setData('text/plain', code);
      editorInput.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
      await new Promise(r => setTimeout(r, 150));
      if (!(document.querySelector('.monaco-editor .view-lines')?.innerText || '').trim()) {
        document.execCommand('insertText', false, code);
      }
      await new Promise(r => setTimeout(r, 200));
      let saved = false;
      if (step.save !== false) {
        const saveBtn = Array.from(document.querySelectorAll('button')).find(b => {
          if (!isVisible(b) || isDisabled(b)) return false;
          const lbl = (b.getAttribute('aria-label') || b.getAttribute('data-tooltip') || b.innerText || '').toLowerCase();
          return lbl.includes('프로젝트 저장') || lbl.includes('save project') || lbl === '저장' || lbl === 'save';
        });
        if (saveBtn) { simulateClick(saveBtn); saved = true; }
      }
      return { ok: true, length: code.length, saved, preview: (document.querySelector('.monaco-editor .view-lines')?.innerText || '').slice(0, 300) };
    }
    if (act === 'apps_script_run') {
      const findRunBtn = () => Array.from(document.querySelectorAll('button')).find(b => {
        if (!isVisible(b) || isDisabled(b)) return false;
        const aria = (b.getAttribute('aria-label') || b.getAttribute('data-tooltip') || '').toLowerCase();
        const txt = collapseSpaces(b.innerText || '').toLowerCase();
        if (aria.includes('디버그') || aria.includes('debug') || txt.includes('디버그') || txt.includes('debug') || txt.includes('playlist_play')) return false;
        return aria.includes('선택한 함수 실행') || aria.includes('run the selected function') || txt === '실행' || txt === 'play_arrow 실행' || txt === 'play_arrow실행' || txt === 'run';
      });
      let runBtn = findRunBtn();
      const deadline = Date.now() + 6000;
      while (!runBtn && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 300));
        runBtn = findRunBtn();
      }
      if (!runBtn) return { ok: false, error: '활성화된 Apps Script 실행 버튼을 찾지 못했습니다.' };
      simulateClick(runBtn);
      return { ok: true, clicked: collapseSpaces(runBtn.innerText || runBtn.getAttribute('aria-label') || '실행') };
    }
    return { ok: false, error: `지원하지 않는 DOM 액션: ${act}` };
  }

  function getAiProvider() {
    const h = location.hostname;
    if (h.includes('gemini.google.com')) return 'gemini';
    if (h.includes('chatgpt.com') || h.includes('chat.openai.com')) return 'chatgpt';
    if (h.includes('claude.ai')) return 'claude';
    return null;
  }

  function isAiChatPage() {
    return Boolean(getAiProvider());
  }

  function getAiSessionId() {
    const provider = getAiProvider() || 'ai';
    const parts = (location.pathname || '').split('/').filter(Boolean);
    const id = parts.length >= 2 ? parts[parts.length - 1] : 'main';
    return `${provider}_${id}`;
  }

  function getAiPageTitle() {
    const provider = getAiProvider() || 'AI';
    let cleaned = String(document.title || `${provider} Chat`).trim();
    for (const suffix of [' - Google Gemini', ' - ChatGPT', ' - Claude']) {
      if (cleaned.toLowerCase().endsWith(suffix.toLowerCase())) {
        cleaned = cleaned.slice(0, -suffix.length).trim();
      }
    }
    return cleaned || `${provider} Chat`;
  }

  function findAiComposerElement() {
    const provider = getAiProvider();
    const selectorsByProvider = {
      gemini: ['rich-textarea div[contenteditable="true"]', 'div[contenteditable="true"][role="textbox"]', 'textarea'],
      chatgpt: ['#prompt-textarea', 'div#prompt-textarea[contenteditable="true"]', 'textarea[data-id="root"]', 'div[contenteditable="true"][data-placeholder]', 'div[contenteditable="true"][role="textbox"]', 'textarea'],
      claude: ['div[contenteditable="true"][data-testid="chat-input"]', 'div.ProseMirror[contenteditable="true"]', 'div[contenteditable="true"][role="textbox"]', 'fieldset div[contenteditable="true"]', 'textarea']
    };
    const list = selectorsByProvider[provider] || ['rich-textarea div[contenteditable="true"]', '#prompt-textarea', 'div.ProseMirror[contenteditable="true"]', 'div[contenteditable="true"][role="textbox"]', 'textarea'];
    for (const sel of list) {
      const el = document.querySelector(sel);
      if (el && isVisible(el)) return el;
    }
    return Array.from(document.querySelectorAll('[contenteditable="true"], textarea')).find(isVisible) || null;
  }

  function isBlockedPopupOrMenuButton(btn) {
    if (!btn) return true;
    const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
    const txt = (btn.innerText || btn.textContent || '').trim().toLowerCase();
    const combined = `${aria} ${txt}`;
    if (['stop', '중지', 'voice', '음성', 'share', '공유', 'export', '내보내기', 'docs', 'gmail', 'attach', '첨부'].some(k => combined.includes(k))) {
      return true;
    }
    if (btn.closest('[role="menu"], [role="dialog"]:not([data-testid*="composer"]), .cdk-overlay-pane')) {
      return true;
    }
    return false;
  }

  function dismissObstructingPopups() {
    document.querySelectorAll('.cdk-overlay-backdrop, [data-backdrop], .modal-backdrop').forEach(bd => {
      if (bd && bd.offsetParent !== null) {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true }));
      }
    });
  }

  function findAiSendButton(composerEl = null) {
    dismissObstructingPopups();
    const provider = getAiProvider();
    const isSidebarOrNav = (btn) => {
      const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
      const title = (btn.getAttribute('title') || '').toLowerCase();
      const testid = (btn.getAttribute('data-testid') || '').toLowerCase();
      const cls = (typeof btn.className === 'string' ? btn.className : '').toLowerCase();
      const info = `${aria} ${title} ${testid} ${cls}`;
      if (['sidebar', 'drawer', 'navigation', 'nav', 'menu', 'toggle', '사이드바', '메뉴', '목록', '열기', '닫기'].some(k => info.includes(k))) return true;
      if (btn.closest('nav, aside, [role="navigation"]')) return true;
      return false;
    };
    const candidates = [
      'button[data-testid="send-button"]',
      'button[aria-label*="Send Message"]',
      'button[aria-label*="보내기"]',
      'button[aria-label*="전송"]',
      'button[aria-label*="Send"]',
      'button.send-button'
    ];
    for (const sel of candidates) {
      const btn = document.querySelector(sel);
      if (btn && isVisible(btn) && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true' && !isBlockedPopupOrMenuButton(btn) && !isSidebarOrNav(btn)) return btn;
    }
    const containers = [
      composerEl?.closest('form'),
      composerEl?.closest('[class*="composer"], [class*="input"], [data-testid*="composer"]'),
      composerEl?.parentElement?.parentElement?.parentElement
    ].filter(Boolean);
    for (const root of containers) {
      const matched = Array.from(root.querySelectorAll('button')).find(btn => {
        if (!isVisible(btn) || btn.disabled || btn.getAttribute('aria-disabled') === 'true' || isBlockedPopupOrMenuButton(btn) || isSidebarOrNav(btn)) return false;
        const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
        const title = (btn.getAttribute('title') || '').toLowerCase();
        const testid = (btn.getAttribute('data-testid') || '').toLowerCase();
        if (['stop', '중지', 'voice', '음성', 'share', '공유', 'export', '내보내기'].some(k => `${aria} ${title} ${testid}`.includes(k))) return false;
        if (btn.type === 'submit' || testid.includes('send') || aria.includes('send') || aria.includes('보내기') || aria.includes('전송') || title.includes('보내기') || title.includes('전송')) return true;
        return false;
      });
      if (matched) return matched;
    }
    if (provider === 'claude') {
      const match = Array.from(document.querySelectorAll('button')).filter(b => isVisible(b) && !b.disabled && !isBlockedPopupOrMenuButton(b) && !isSidebarOrNav(b)).find(b => {
        const lbl = (b.getAttribute('aria-label') || '').toLowerCase();
        return lbl.includes('send') || lbl.includes('보내기') || lbl.includes('전송');
      });
      if (match) return match;
    }
    return null;
  }  function isAiStreaming() {
    const stopBtn = document.querySelector('button[aria-label*="중지"], button[aria-label*="Stop"], button[data-testid="stop-button"]');
    return Boolean(stopBtn && isVisible(stopBtn));
  }

  function cleanExtractedTurnText(raw) {
    if (!raw) return '';
    let txt = String(raw).replace(/\r\n/g, '\n').trim();
    txt = txt.replace(/\n?JSON\n\{[\s\S]*?"mode"\s*:\s*"exec"[\s\S]*?\}(?=\n|$)/g, (m) => {
      const idm = m.match(/"id"\s*:\s*"([^"]+)"/);
      return idm ? `\n[실행 명령: ${idm[1]}]` : '\n[실행 명령 생략]';
    });
    for (const prefix of ['말씀하신 내용', 'You said', 'Gemini의 응답', "Gemini's response", 'ChatGPT', 'Claude']) {
      if (txt.toLowerCase().startsWith(prefix.toLowerCase())) {
        txt = txt.slice(prefix.length).trim();
      }
    }
    txt = txt.replace(/^완료\s*\n+/g, '').replace(/\n+완료\s*$/g, '').trim();
    for (const footer of ['Gemini는 AI이며 인물 등에 관한 정보 제공 시 실수를 할 수 있습니다', 'ChatGPT는 실수를 할 수 있습니다', 'Claude는 AI이며 실수를 할 수 있습니다']) {
      const idx = txt.toLowerCase().indexOf(footer.toLowerCase());
      if (idx !== -1) txt = txt.slice(0, idx).trim();
    }
    const half = Math.floor(txt.length / 2);
    if (half >= 8) {
      const a = txt.slice(0, half).trim();
      const b = txt.slice(half).trim();
      if (a && a === b) txt = a;
    }
    return txt.replace(/\n{3,}/g, '\n\n').trim();
  }

  function extractAiTurns() {
    const provider = getAiProvider();
    const turns = [];
    if (provider === 'gemini') {
      const semanticNodes = document.querySelectorAll('user-query, model-response');
      if (semanticNodes.length > 0) {
        semanticNodes.forEach(node => {
          if (node.closest('rich-textarea')) return;
          const clone = node.cloneNode(true);
          clone.querySelectorAll('model-thoughts, .thoughts-container, [data-test-id="thoughts-content"]').forEach(el => el.remove());
          const role = node.tagName.toLowerCase() === 'user-query' ? 'User' : 'Gemini';
          const txt = cleanExtractedTurnText(clone.innerText || '');
          if (txt.length >= 2) turns.push({ role, text: txt.slice(0, 15000) });
        });
        if (turns.length > 0) return turns;
      }
    }
    if (provider === 'chatgpt') {
      const msgNodes = document.querySelectorAll('[data-message-author-role]');
      if (msgNodes.length > 0) {
        msgNodes.forEach(node => {
          const attrRole = (node.getAttribute('data-message-author-role') || '').toLowerCase();
          const role = attrRole === 'user' ? 'User' : 'ChatGPT';
          const txt = cleanExtractedTurnText(node.innerText || '');
          if (txt.length >= 2) turns.push({ role, text: txt.slice(0, 15000) });
        });
        if (turns.length > 0) return turns;
      }
    }
    const mainContainer = document.querySelector('infinite-scroller, main, [role="main"]') || document.body;
    const rawText = (mainContainer.innerText || '').trim();
    if (!turns.length && rawText.length >= 2) {
      turns.push({ role: provider || 'AI', text: cleanExtractedTurnText(rawText).slice(0, 15000) });
    }
    return turns;
  }

  async function syncAiChatsToVault(forceAll = false) {
    if (!isContextValid()) { cleanupInvalidContext(); return { ok: false, error: '확장프로그램 컨텍스트가 만료되었습니다.' }; }
    if (!isAiChatPage()) return { ok: false, error: 'AI 대화 페이지가 아닙니다.' };
    if (isSyncingMemory && !forceAll) return { ok: true, skipped: true, reason: 'sync_in_progress' };
    if (isAiStreaming() && !forceAll) return { ok: true, skipped: true, reason: 'ai_streaming' };
    const cfg = await safeStorageGetAsync({ autoSaveMemory: true, pcName: 'LocalPC' });
    if (!isContextValid()) return { ok: false, error: '확장프로그램이 다시 로드되었습니다. 탭을 새로고침하세요.' };
    if (!cfg.autoSaveMemory && !forceAll) return { ok: true, skipped: true, reason: 'auto_save_disabled' };
    const turns = extractAiTurns();
    const sessionId = getAiSessionId();
    const pageTitle = getAiPageTitle();
    if (!turns.length) return { ok: true, totalTurns: 0, saved: 0, updated: 0, skipped: 0 };
    const pending = [];
    const pendingHashes = [];
    turns.forEach((t, idx) => {
      const hash = `${sessionId}:${idx}:${t.role}:${t.text.length}:${t.text.slice(0, 80)}`;
      if (!forceAll && savedTurnHashes.has(hash)) return;
      pending.push(t);
      pendingHashes.push(hash);
    });
    if (!pending.length) return { ok: true, totalTurns: turns.length, saved: 0, updated: 0, skipped: turns.length };
    isSyncingMemory = true;
    try {
      const report = await safeRuntimeSendAsync({
        type: 'RUN_BATCH',
        injectToAi: false,
        batch: { actions: [{ action: 'save_chat_batch', sessionId, turns: pending, sourcePc: cfg.pcName || 'UnknownPC', title: pageTitle, force: false }] }
      });
      const stepRes = report?.results?.[0]?.result;
      if (stepRes?.ok) {
        pendingHashes.forEach(h => savedTurnHashes.add(h));
        pending.slice(-2).forEach(t => {
          safeRuntimeSend({ type: 'AI_CHAT_IO_LOG', direction: t.role === 'User' ? 'in' : 'out', source: t.role, text: t.text });
        });
        return { ok: true, sessionId, title: pageTitle, totalTurns: turns.length, sentTurns: pending.length, saved: stepRes.saved || 0, updated: stepRes.updated || 0, skipped: stepRes.skipped || 0, file: stepRes.file || '' };
      }
      return { ok: false, error: stepRes?.error || report?.error || '브릿지 백업 실패' };
    } finally {
      isSyncingMemory = false;
    }
  }

  async function injectToAiPrompt(payloadText, autoSubmit = false) {
    const composer = findAiComposerElement();
    if (!composer) return { ok: false, error: 'AI 대화창 입력란을 찾지 못했습니다.' };
    setNativeValue(composer, payloadText);
    const result = { ok: true, provider: getAiProvider() || 'unknown', injectedLength: payloadText.length };
    if (!autoSubmit) return { ...result, autoSubmitted: false, submitted: false };

    for (let attempt = 0; attempt < 15; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 150));
      const sendBtn = findAiSendButton(composer);
      if (sendBtn && !isDisabled(sendBtn)) {
        simulateClick(sendBtn);
        await new Promise(resolve => setTimeout(resolve, 200));
        if (isAiStreaming() || !findAiSendButton(composer)) {
          return { ...result, autoSubmitted: true, submitted: true };
        }
      }
    }
    try {
      composer.focus();
      for (const evType of ['keydown', 'keypress', 'keyup']) {
        composer.dispatchEvent(new KeyboardEvent(evType, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      }
      await new Promise(resolve => setTimeout(resolve, 250));
      if (isAiStreaming() || !findAiSendButton(composer)) {
        return { ...result, autoSubmitted: true, submitted: true, via: 'enter-fallback' };
      }
    } catch (_) {}
    return { ...result, ok: false, autoSubmitted: false, submitted: false,
      error: '입력란에 텍스트를 넣었지만 활성화된 전송 버튼을 찾지 못했습니다.' };
  }

  async function pasteImageToAiEditor(dataUrl) {
    const composer = findAiComposerElement();
    if (!composer) return { ok: false, error: 'AI 대화창 입력란을 찾지 못했습니다.' };
    composer.focus();
    const blob = await (await fetch(dataUrl)).blob();
    const file = new File([blob], `screenshot_${Date.now()}.jpg`, { type: blob.type || 'image/jpeg' });
    const dt = new DataTransfer();
    dt.items.add(file);
    composer.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    return { ok: true, provider: getAiProvider() || 'unknown' };
  }

  function findAiFileLink(query = {}) {
    const all = query.selector ? document.querySelectorAll(query.selector) : document.querySelectorAll('a[href]');
    const links = [...new Set(Array.from(all, el => el.closest('a[href]')).filter(Boolean))];
    const text = query.text?.trim();
    const matches = links.filter(link => isVisible(link) &&
      (!query.url || link.href === query.url || link.getAttribute('href') === query.url) &&
      (!text || (link.innerText || link.getAttribute('aria-label') || '').trim().includes(text)));
    if (matches.length !== 1) {
      throw new Error(matches.length ? '다운로드 링크가 여러 개입니다. 링크의 selector를 지정하세요.' : '대화창에 일치하는 다운로드 링크가 없습니다.');
    }
    return matches[0];
  }

  function attachAiFile(item) {
    const data = atob(item.base64);
    const bytes = new Uint8Array(data.length);
    for (let i = 0; i < bytes.length; i++) bytes[i] = data.charCodeAt(i);
    const file = new File([bytes], item.name, { type: item.mime || '' });
    const accepts = input => {
      const types = input.accept.toLowerCase().split(',').map(type => type.trim()).filter(Boolean);
      return !types.length || types.some(type => type.startsWith('.')
        ? file.name.toLowerCase().endsWith(type)
        : type.endsWith('/*') ? file.type.startsWith(type.slice(0, -1)) : file.type === type);
    };
    const inputs = [...document.querySelectorAll('input[type="file"]')].filter(input => !isDisabled(input) && accepts(input));
    const composer = findAiComposerElement();
    const form = composer?.closest('form');
    const input = inputs.find(el => form?.contains(el)) || inputs.find(el => el.multiple) || inputs[0];
    if (!input) return { ok: false, error: '호환되는 파일 입력란이 없습니다. 대화창의 첨부 메뉴를 열고 지원 파일 형식인지 확인하세요.' };

    const transfer = new DataTransfer();
    transfer.items.add(file);
    input.files = transfer.files;
    input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, state: 'selected', name: file.name, bytes: file.size,
      message: '대화창에 파일을 전달했습니다. 첨부 미리보기를 확인한 후 전송하세요.' };
  }

  function handleFileAction(msg) {
    if (location.href !== msg.expectedUrl) throw new Error('작업 중 페이지가 바뀌었습니다. 다시 확인하세요.');
    if (msg.type === 'EXPORT_BROWSER_CONTEXT') {
      return { ok: true, context: {
        url: location.href, title: document.title, scrollY: Math.round(window.scrollY),
        viewport: { width: innerWidth, height: innerHeight },
        ...(msg.includeText ? { text: (document.body?.innerText || '').slice(0, 8000) } : {})
      } };
    }
    if (!isAiChatPage()) throw new Error('지원하는 AI 대화창이 아닙니다.');
    if (msg.type === 'ATTACH_AI_FILE') return attachAiFile(msg.item);
    const link = findAiFileLink(msg.query);
    if (msg.type === 'CLICK_AI_FILE_LINK') {
      if (link.href !== msg.href) throw new Error('다운로드 링크가 바뀌었습니다.');
      link.click();
    }
    return { ok: true, href: link.href };
  }

  function tolerantParseBatchJson(rawText) {
    try { return JSON.parse(rawText); } catch (_) {}
    let s = String(rawText || '').trim();
    let out = '', inStr = false, esc = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (inStr) {
        if (esc) {
          if (!'"\\/bfnrtu'.includes(ch)) out += '\\';
          out += ch; esc = false;
        } else if (ch === '\\') {
          out += ch; esc = true;
        } else if (ch === '"') {
          out += ch; inStr = false;
        } else if (ch === '\n') {
          out += '\\n';
        } else if (ch === '\r') {
          out += '\\r';
        } else if (ch === '\t') {
          out += '\\t';
        } else {
          out += ch;
        }
      } else {
        if (ch === '"') inStr = true;
        out += ch;
      }
    }
    out = out.replace(/,(\s*[}\]])/g, '$1');
    return JSON.parse(out);
  }

  function checkAndRunLatestBatch() {
    if (!isContextValid()) { cleanupInvalidContext(); return; }
    if (isAiStreaming()) return;
    const codeBlocks = document.querySelectorAll('pre, code, code-block');
    if (!codeBlocks.length) return;
    for (let i = codeBlocks.length - 1; i >= Math.max(0, codeBlocks.length - 6); i--) {
      const raw = (codeBlocks[i].innerText || '').trim();
      const startIdx = raw.indexOf('{');
      const endIdx = raw.lastIndexOf('}');
      if (startIdx === -1 || endIdx <= startIdx) continue;
      const jsonCandidate = raw.slice(startIdx, endIdx + 1);
      if (!jsonCandidate.includes('"actions"')) continue;
      const fallbackHash = `${jsonCandidate.length}:${jsonCandidate.slice(0, 80)}:${jsonCandidate.slice(-80)}`;
      if (processedHashes.has(fallbackHash)) return;
      try {
        const parsed = tolerantParseBatchJson(jsonCandidate);
        if (parsed.mode && parsed.mode !== 'exec') continue;
        const cmdId = typeof parsed.id === 'string' && parsed.id.trim() ? `id:${parsed.id.trim()}` : fallbackHash;
        if (processedHashes.has(cmdId)) return;
        if (Array.isArray(parsed.actions) && parsed.actions.length > 0 && parsed.actions.every(a => a && typeof a.action === 'string' && a.action.trim())) {
          processedHashes.add(fallbackHash);
          processedHashes.add(cmdId);
          safeRuntimeSend({ type: 'AI_AUTO_BATCH_DETECTED', batch: parsed });
          return;
        }
      } catch (_) {}
    }
  }

  function markExistingBlocksAsProcessed() {
    document.querySelectorAll('pre, code, code-block').forEach(el => {
      const raw = (el.innerText || '').trim();
      const startIdx = raw.indexOf('{');
      const endIdx = raw.lastIndexOf('}');
      if (startIdx !== -1 && endIdx > startIdx) {
        const jsonCandidate = raw.slice(startIdx, endIdx + 1);
        if (jsonCandidate.includes('"actions"')) {
          processedHashes.add(`${jsonCandidate.length}:${jsonCandidate.slice(0, 80)}:${jsonCandidate.slice(-80)}`);
        }
      }
    });
  }

  function startAiAutoWatcher(enabled) {
    if (autoObserver) { autoObserver.disconnect(); autoObserver = null; }
    if (autoPollTimer) { clearInterval(autoPollTimer); autoPollTimer = null; }
    if (!enabled || !isAiChatPage() || !isContextValid()) return;
    let debounceTimer = null;
    autoObserver = new MutationObserver(() => {
      if (!isContextValid()) { cleanupInvalidContext(); return; }
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(checkAndRunLatestBatch, 600);
    });
    autoObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
    autoPollTimer = setInterval(checkAndRunLatestBatch, 1500);
  }

  if (isContextValid() && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!isContextValid()) { cleanupInvalidContext(); return false; }
      if (['ATTACH_AI_FILE', 'FIND_AI_FILE_LINK', 'CLICK_AI_FILE_LINK', 'EXPORT_BROWSER_CONTEXT'].includes(msg.type)) {
        try {
          sendResponse(handleFileAction(msg));
        } catch (err) {
          sendResponse({ ok: false, error: err.message });
        }
        return false;
      }
      if (msg.type === 'SCHOOL_AI_DRAFT') {
        if (!isAiChatPage() || location.href !== msg.expectedUrl) {
          sendResponse({ ok: false, error: '원래 AI 대화창이 열려 있지 않습니다.' });
          return false;
        }
        try {
          const composer = findAiComposerElement();
          if (!composer) throw new Error('AI 입력란을 찾지 못했습니다.');
          const existing = composer.isContentEditable ? composer.innerText : composer.value;
          if (existing?.trim()) throw new Error('작성 중인 초안을 유지했습니다. 학교 AI 결과는 실행 로그에서 확인하세요.');
          setNativeValue(composer, msg.text);
          sendResponse({ ok: true });
        } catch (err) {
          sendResponse({ ok: false, error: err.message });
        }
        return false;
      }
      if (msg.type === 'CHECK_DOM_READY') {
        sendResponse({ ok: true });
        return false;
      }
      if (msg.type === 'EXEC_DOM_ACTION') {
        executeDomAction(msg.step).then(sendResponse).catch(err => sendResponse({ ok: false, error: err.message }));
        return true;
      }
      if (msg.type === 'INJECT_AI_RESULT' || msg.type === 'INJECT_GEMINI_RESULT') {
        injectToAiPrompt(msg.text, Boolean(msg.autoSubmit)).then(sendResponse)
          .catch(err => sendResponse({ ok: false, error: err.message }));
        return true;
      }
      if (msg.type === 'PASTE_IMAGE_EVENT') {
        pasteImageToAiEditor(msg.base64DataUrl).then(sendResponse).catch(err => sendResponse({ ok: false, error: err.message }));
        return true;
      }
      if (msg.type === 'SET_AUTO_WATCH') {
        if (msg.enabled) markExistingBlocksAsProcessed();
        startAiAutoWatcher(Boolean(msg.enabled));
        sendResponse({ ok: true, watching: Boolean(msg.enabled) });
        return false;
      }
      if (msg.type === 'FORCE_SYNC_MEMORY') {
        syncAiChatsToVault(true).then(sendResponse).catch(err => sendResponse({ ok: false, error: String(err?.message || err) }));
        return true;
      }
      if (msg.type === 'GET_AI_CONVERSATION' || msg.type === 'GET_GEMINI_CONVERSATION') {
        const turns = extractAiTurns();
        const recent = turns.slice(-Number(msg.maxTurns || 12)).map(t => ({ role: t.role, text: t.text.slice(0, 1200) }));
        sendResponse({ ok: true, provider: getAiProvider() || 'unknown', sessionId: getAiSessionId(), title: getAiPageTitle(), url: location.href, totalTurns: turns.length, turns: recent });
        return false;
      }
    });
  }

  let autoRemindBusy = false;
  let hadTurnsBefore = false;
  async function maybeAutoRemindNewChat() {
    if (!isAiChatPage() || !isContextValid() || autoRemindBusy || isAiStreaming()) return;
    const turns = extractAiTurns();
    if (turns.length > 0) {
      hadTurnsBefore = true;
      return;
    }
    const key = `__gnflhs_reminded_${location.pathname}`;
    if (hadTurnsBefore) {
      hadTurnsBefore = false;
      try { sessionStorage.removeItem(key); } catch (_) {}
    }
    try {
      if (sessionStorage.getItem(key) === '1') return;
    } catch (_) {}
    const composer = findAiComposerElement();
    if (!composer) return;
    const existing = (composer.isContentEditable ? composer.innerText : composer.value) || '';
    if (existing.trim()) return;
    const cfg = await safeStorageGetAsync({ autoRemind: true });
    if (!cfg.autoRemind || !isContextValid()) return;
    autoRemindBusy = true;
    try {
      sessionStorage.setItem(key, '1');
      const res = await safeRuntimeSendAsync({ type: 'AUTO_REMIND_NEW_CHAT' });
      if (res?.ok && res.remindPrompt) {
        await injectToAiPrompt(res.remindPrompt, Boolean(res.autoSubmit));
      }
    } catch (_) {} finally {
      autoRemindBusy = false;
    }
  }

  if (isAiChatPage() && isContextValid()) {
    safeStorageGetAsync({ autoPilot: false }).then(cfg => {
      if (cfg.autoPilot) {
        markExistingBlocksAsProcessed();
        startAiAutoWatcher(true);
      }
    });
    if (isAiChatPage()) {
      memorySyncTimer = setInterval(() => {
        if (!isContextValid()) { cleanupInvalidContext(); return; }
        syncAiChatsToVault(false).catch(() => {});
      }, 8000);
      setTimeout(() => {
        if (isContextValid()) maybeAutoRemindNewChat().catch(() => {});
      }, 1800);
      window.__gnflRemindTimer = setInterval(() => {
        if (!isContextValid()) { clearInterval(window.__gnflRemindTimer); cleanupInvalidContext(); return; }
        maybeAutoRemindNewChat().catch(() => {});
      }, 3500);
    }
  }
})();
