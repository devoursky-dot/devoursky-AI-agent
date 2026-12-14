(() => {
  const RUNTIME_ID = chrome?.runtime?.id || "";
  if (window.__GNFL_V5_RUNTIME_ID === RUNTIME_ID && window.__GNFL_V5_ACTIVE) return;
  window.__GNFL_V5_RUNTIME_ID = RUNTIME_ID;
  window.__GNFL_V5_ACTIVE = true;

  const AGENT_VERSION = (typeof chrome !== "undefined" && chrome.runtime?.getManifest?.()?.version) || "";
  const DONE_HASH_STORAGE_KEY = "__GNFL_V5_DONE_HASHES";

  let lastUrl = location.href;
  let conversationArmed = false;
  let baselineUserCount = 0;
  let baselineAssistantCount = 0;
  let lastProcessedHash = "";
  let pendingHash = "";
  let pendingTicks = 0;
  let initializedHash = false;
  let isRunning = false;
  let runningStartedAt = 0;
  let isAttaching = false;
  let attachingStartedAt = 0;
  let consecutiveCorrections = 0;
  let v5Enabled = true;
  let antiHallucination = true;
  let tickTimer = null;
  let pollTimer = null;
  let mutationDebounce = null;

  function isContextValid() {
    try {
      return Boolean(chrome && chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  function cleanupIfInvalid() {
    if (isContextValid()) return false;
    window.__GNFL_V5_ACTIVE = false;
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    return true;
  }

  function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
  }

  function logBg(level, msg) {
    if (!isContextValid()) return;
    chrome.runtime.sendMessage({ type: "V5_LOG", level, msg: String(msg) }).catch(() => {});
  }

  function loadDoneHashes() {
    try {
      const raw = sessionStorage.getItem(DONE_HASH_STORAGE_KEY + ":" + conversationKey());
      const arr = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(arr) ? arr.slice(-80) : []);
    } catch {
      return new Set();
    }
  }

  function saveDoneHash(hash) {
    if (!hash) return;
    try {
      const s = loadDoneHashes();
      s.add(hash);
      const arr = Array.from(s).slice(-80);
      sessionStorage.setItem(DONE_HASH_STORAGE_KEY + ":" + conversationKey(), JSON.stringify(arr));
    } catch {}
  }

  // 메시지 수신 리스너를 최상단 초기화 직후 즉시 등록하여 'Receiving end does not exist' 방지
  if (isContextValid() && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!isContextValid()) return false;
      let responded = false;
      const safeRespond = (payload) => {
        if (responded) return;
        responded = true;
        try {
          sendResponse(payload ?? { ok: false, error: "Empty response" });
        } catch {}
      };

      try {
        if (!msg || typeof msg !== "object") {
          safeRespond({ ok: false, error: "Invalid message" });
          return false;
        }
        if (msg.type === "V5_PING") {
          safeRespond({ ok: true, provider: getProvider(), version: AGENT_VERSION });
          return false;
        }
        if (msg.type === "V5_FORCE_SCAN_EXEC") {
          if (isRunning || isAttaching) { safeRespond({ ok: false, error: "이 탭의 작업이 진행 중입니다." }); return false; }
          (async () => {
            let targetRes = getLastAssistantText();
            let found = targetRes?.text ? findExecPayloadInResponse(targetRes.text, targetRes.codeBlocks) : null;
            if (!found) {
              const nodes = Array.from(document.querySelectorAll('model-response, [data-message-author-role="assistant"], article[data-turn="assistant"], .model-response-text, .font-claude-message, .font-claude-response, [data-testid="assistant-message"]'));
              for (let i = nodes.length - 1; i >= Math.max(0, nodes.length - 8); i--) {
                const el = nodes[i];
                const t = (el.innerText || el.textContent || '').trim();
                if (!t) continue;
                const cbs = extractCleanCodeBlocks(el);
                const cand = findExecPayloadInResponse(t, cbs);
                if (cand) {
                  targetRes = { text: t, codeBlocks: cbs, source: 'recent-assistant' };
                  found = cand;
                  break;
                }
              }
            }
            const { text, source, codeBlocks } = targetRes || {};
            if (!text || !found) {
              const hasModeExec = Boolean(text && text.includes('mode') && text.includes('exec'));
              return safeRespond({
                ok: false,
                error: hasModeExec
                  ? `JSON 명령이 감지되었으나 문법 오류로 파싱 실패 (${source || 'none'}, blocks=${(codeBlocks || []).length})`
                  : `최근 AI 응답(${source || 'none'}, len=${(text || '').length}, blocks=${(codeBlocks || []).length})에서 실행 가능한 JSON 명령을 찾지 못했습니다.`
              });
            }
            const hash = await responseFingerprint(text);
            const doneSet = loadDoneHashes();
            if (!msg.forceRepeat && (doneSet.has(hash))) {
              const actionsList = Array.isArray(found?.payload?.actions) ? found.payload.actions.map(a => a?.action || 'unknown').join(', ') : 'unknown';
              return safeRespond({
                ok: false,
                alreadyExecuted: true,
                summary: `${found?.payload?.actions?.length || 0}개 액션 (${actionsList})`,
                error: '이미 실행 완료된 마지막 JSON 명령입니다.'
              });
            }
            lastProcessedHash = hash;
            const r = await executeFoundPayload(found, hash, Boolean(msg.forceRepeat));
            safeRespond(r || { ok: false, error: "실행 응답이 비어 있습니다." });
          })().catch(e => safeRespond({ ok: false, error: e?.message || String(e) }));
          return true;
        }
        if (msg.type === "V5_SEND_MANUAL") {
          if (isRunning || isAttaching) { safeRespond({ ok: false, error: '이 탭의 작업이 진행 중입니다.' }); return false; }
          isAttaching = true;
          const prevArmed = conversationArmed;
          conversationArmed = true;
          resolveManualText(AGENT_VERSION).then(m => sendToPrompt(m.text))
            .then(r => { if (!r?.ok && !r?.uncertain) conversationArmed = prevArmed; safeRespond(r || { ok: false, error: "매뉴얼 전송 응답 없음" }); })
            .catch(e => { conversationArmed = prevArmed; safeRespond({ ok: false, error: e?.message || String(e) }); })
            .finally(() => { isAttaching = false; });
          return true;
        }
        if (msg.type === "V5_DELIVER_RESULT") {
          if (isRunning || isAttaching) { safeRespond({ ok: false, error: "이 탭의 작업이 진행 중입니다." }); return false; }
          isAttaching = true;
          deliverResult(msg.result, Boolean(msg.manualRetry)).then(safeRespond).catch(e => safeRespond({ ok: false, error: e.message }))
            .finally(() => { isAttaching = false; });
          return true;
        }
        safeRespond({ ok: false, error: `Unknown content message: ${msg.type}` });
        return false;
      } catch (err) {
        safeRespond({ ok: false, error: err?.message || String(err) });
        return false;
      }
    });
  }

  if (isContextValid()) {
    chrome.storage.local.get(["v5Enabled", "v5AntiHallucination"], (r) => {
      if (chrome.runtime.lastError || !r) return;
      if (typeof r.v5Enabled === "boolean") v5Enabled = r.v5Enabled;
      if (typeof r.v5AntiHallucination === "boolean") antiHallucination = r.v5AntiHallucination;
    });
    chrome.storage.onChanged.addListener((ch) => {
      if (ch.v5Enabled) v5Enabled = !!ch.v5Enabled.newValue;
      if (ch.v5AntiHallucination) antiHallucination = !!ch.v5AntiHallucination.newValue;
    });
  }

  function getProvider() {
    const h = location.hostname;
    if (h.includes("gemini.google.com")) return "gemini";
    if (h.includes("chatgpt.com") || h.includes("chat.openai.com")) return "chatgpt";
    if (h.includes("claude.ai")) return "claude";
    return null;
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity || "1") === 0) {
      return false;
    }
    if (style.display === "contents") return true;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function isButtonDisabled(btn) {
    if (!btn) return true;
    return Boolean(
      btn.disabled ||
      btn.hasAttribute("disabled") ||
      btn.getAttribute("aria-disabled") === "true" ||
      btn.getAttribute("data-disabled") === "true"
    );
  }

  function dismissObstructingPopups() {
    try {
      const backdrops = document.querySelectorAll('.cdk-overlay-backdrop, [data-backdrop], .modal-backdrop');
      for (const bd of backdrops) {
        if (isVisible(bd)) {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
          break;
        }
      }
    } catch {}
  }

  function isStreaming() {
    const btns = document.querySelectorAll(
      'button[data-testid="stop-button"], button[aria-label*="Stop streaming"], button[aria-label*="Stop generating"], button[aria-label*="Stop response"], button[aria-label*="스트리밍 중지"], button[aria-label*="응답 중지"], button[aria-label*="생성 중지"]'
    );
    for (const b of btns) {
      if (isVisible(b) && !isButtonDisabled(b) && !b.closest('nav, aside, [role="navigation"]')) {
        return true;
      }
    }
    const composer = findComposer();
    const form = composer?.closest("form") || composer?.parentElement?.parentElement?.parentElement;
    if (form) {
      const formStop = form.querySelectorAll('button[aria-label*="Stop"], button[aria-label*="중지"]');
      for (const b of formStop) {
        if (isVisible(b) && !isButtonDisabled(b)) return true;
      }
    }
    return false;
  }

  function findComposer() {
    const p = getProvider();
    const map = {
      gemini: [
        'rich-textarea div[contenteditable="true"]',
        'div[contenteditable="true"][role="textbox"]',
        'textarea'
      ],
      chatgpt: [
        'div#prompt-textarea[contenteditable="true"]',
        '#prompt-textarea',
        'div[contenteditable="true"].ProseMirror',
        'textarea[data-id="root"]',
        'div[contenteditable="true"][role="textbox"]',
        'textarea'
      ],
      claude: [
        'div[contenteditable="true"][data-testid="chat-input"]',
        'div[contenteditable="true"].ProseMirror',
        'div[contenteditable="true"][role="textbox"]',
        'fieldset div[contenteditable="true"]',
        'div[contenteditable="true"]'
      ]
    };
    const fallbackAll = [
      ...(map[p] || []),
      'div[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"].ProseMirror',
      'div[contenteditable="true"]',
      'textarea'
    ];
    for (const sel of fallbackAll) {
      try {
        const els = document.querySelectorAll(sel);
        for (const el of els) {
          if (isVisible(el) && !el.closest('nav, aside, [role="navigation"]')) return el;
        }
      } catch {}
    }
    return null;
  }

  function getComposerText(composer) {
    if (!composer) return "";
    if (composer.tagName === "TEXTAREA" || composer.tagName === "INPUT") {
      return (composer.value || "").trim();
    }
    return (composer.innerText || composer.textContent || "").replace(/\u200B/g, "").trim();
  }

  function isBlockedButton(btn) {
    if (!btn) return true;
    const info = `${btn.getAttribute("aria-label") || ""} ${btn.getAttribute("title") || ""} ${btn.getAttribute("data-testid") || ""} ${typeof btn.className === "string" ? btn.className : ""}`.toLowerCase();
    const blocked = [
      "sidebar", "drawer", "navigation", "nav", "menu", "toggle",
      "사이드바", "메뉴", "열기", "닫기",
      "stop", "중지", "voice", "speech", "dictate", "음성", "받아쓰기",
      "share", "공유", "attach", "upload", "첨부", "업로드",
      "remove", "delete", "제거", "삭제", "search", "검색",
      "copy", "복사", "edit", "편집", "regenerate", "다시 생성"
    ];
    if (blocked.some(k => info.includes(k))) return true;
    if (btn.closest('nav, aside, [role="navigation"], [role="menu"]')) return true;
    return false;
  }

  function findSendButton(composer) {
    const direct = [
      'button[aria-label*="메시지 보내기"]',
      'button[data-testid="send-button"]',
      'button#composer-submit-button',
      'button[aria-label*="Send prompt"]',
      'button[aria-label*="프롬프트 보내기"]',
      'button[aria-label*="Send message"]',
      'button[aria-label*="Send Message"]',
      'button[aria-label*="보내기"]',
      'button[aria-label*="전송"]',
      'button[aria-label*="Send"]',
      'button.send-button'
    ];
    for (const sel of direct) {
      const btns = document.querySelectorAll(sel);
      for (const b of btns) {
        if (isVisible(b) && !isButtonDisabled(b) && !isBlockedButton(b)) return b;
      }
    }
    const roots = [
      composer?.closest("fieldset"),
      composer?.closest("input-area-v2"),
      composer?.closest("form"),
      composer?.closest('[data-testid*="composer"], [class*="composer"], [class*="input-area"]'),
      composer?.parentElement?.parentElement?.parentElement,
      composer?.parentElement?.parentElement?.parentElement?.parentElement?.parentElement
    ].filter(Boolean);
    for (const root of roots) {
      const candidates = Array.from(root.querySelectorAll('button, [role="button"]'));
      const m = candidates.find(b => {
        if (!isVisible(b) || isButtonDisabled(b) || isBlockedButton(b)) return false;
        const icon = b.querySelector('mat-icon, .mat-icon, svg');
        const iconName = `${icon?.getAttribute('fonticon') || ''} ${icon?.getAttribute('data-mat-icon-name') || ''} ${icon?.textContent || ''}`.trim().toLowerCase();
        const info = `${b.getAttribute("aria-label") || ""} ${b.getAttribute("title") || ""} ${b.getAttribute("data-testid") || ""} ${b.getAttribute("data-utid") || ""} ${b.className || ""} ${iconName}`.toLowerCase();
        return b.type === "submit" || iconName === "send" || iconName === "arrow_upward" || info.includes("send") || info.includes("submit") || info.includes("메시지 보내기") || info.includes("보내기") || info.includes("전송");
      });
      if (m) return m;
    }
    return null;
  }

  function setComposerText(composer, text) {
    const value = String(text ?? "");
    const trimmed = value.trim();
    dismissObstructingPopups();
    composer.focus();

    if (composer.tagName === "TEXTAREA" || composer.tagName === "INPUT") {
      const proto = composer.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(composer, value);
      else composer.value = value;
      composer.dispatchEvent(new Event("input", { bubbles: true }));
      composer.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }

    // 실제 본문 전체가 입력되었는지 검증 (기존 60자 기준은 헤더만 들어가고 JSON 본문이 잘려도 통과하는 문제 있었음)
    const expectedMin = Math.floor(trimmed.length * 0.85);
    const expectsResults = trimmed.includes('"results"');
    const hasFullPayload = () => {
      const cur = getComposerText(composer);
      if (trimmed.length === 0) return true;
      if (cur.length < expectedMin) return false;
      if (expectsResults && !cur.includes('"results"')) return false;
      return true;
    };

    const clearSelectionAndContent = () => {
      try {
        const sel = window.getSelection();
        if (sel) {
          const range = document.createRange();
          range.selectNodeContents(composer);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        document.execCommand("delete", false, null);
      } catch {}
    };

    const hasNewline = value.includes("\n");

    // 1차: 개행이 없는 단일 줄(실행 결과 JSON 등)은 execCommand("insertText")가 가장 빠르고
    // Blink의 insertParagraph(조기 Enter 제출)가 절대 발생하지 않음
    if (!hasNewline) {
      try {
        clearSelectionAndContent();
        document.execCommand("insertText", false, value);
      } catch {}
      if (hasFullPayload()) {
        composer.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      }
    }

    // 2차: 멀티라인 텍스트(매뉴얼/교정) 또는 1차 미달 시 합성 paste 우선 시도
    // (ProseMirror에서 개행 포함 execCommand("insertText")는 첫 \n에서 조기 Enter 제출될 수 있음)
    try {
      clearSelectionAndContent();
      const dt = new DataTransfer();
      dt.setData("text/plain", value);
      composer.focus();
      composer.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
    } catch {}

    if (hasFullPayload()) {
      return true;
    }

    // 3차: <p> 블록 구조 유지 삽입 (ProseMirror 스키마 호환)
    try {
      composer.innerHTML = "";
      const lines = value.split("\n");
      for (const line of lines) {
        const p = document.createElement("p");
        if (line.length > 0) p.textContent = line;
        else p.appendChild(document.createElement("br"));
        composer.appendChild(p);
      }
      composer.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
      composer.dispatchEvent(new Event("change", { bubbles: true }));
    } catch {}

    if (hasFullPayload()) {
      return true;
    }

    // 4차 최후 폴백: 개행을 공백으로 평탄화하여 단일 줄 atomic insertText 보장
    try {
      const flat = value.replace(/\r?\n/g, " ");
      clearSelectionAndContent();
      document.execCommand("insertText", false, flat);
      composer.dispatchEvent(new Event("input", { bubbles: true }));
    } catch {}

    return hasFullPayload() || getComposerText(composer).length > 0;
  }

  function getComposerScope(composer) {
    if (getProvider() === "gemini") {
      const inputArea = composer?.closest?.("input-area-v2") || composer?.closest?.("fieldset") || document.querySelector("input-area-v2");
      if (inputArea) return inputArea;
    }
    const form = composer?.closest?.("form");
    if (form) {
      const parent = form.parentElement;
      if (parent && parent !== document.body && parent.tagName !== "MAIN" && !parent.matches?.('article, [data-message-author-role]')) {
        return parent;
      }
      return form;
    }
    return composer?.closest?.('[class*="composer"]') || composer?.parentElement?.parentElement?.parentElement || document;
  }

  function hasUploadSpinner(composer) {
    const scope = getComposerScope(composer);
    if (!scope) return false;
    const spinners = scope.querySelectorAll('[role="progressbar"], .animate-spin, svg.animate-spin, [data-testid*="uploading"], [aria-label*="Uploading"], [aria-label*="업로드 중"]');
    for (const s of spinners) {
      if (isVisible(s) && !s.closest?.('article, [data-message-author-role], model-response, user-query, #gnfl-v5-live-hud')) return true;
    }
    return false;
  }

  function isNewChatPath(pathname = "") {
    const p = String(pathname || "").replace(/\/+$/, "") || "/";
    return p === "/" || p === "/app" || p === "/new" || /^\/u\/\d+\/app$/.test(p) || /^\/gem\/[^/]+$/.test(p) || /^\/g\/[^/]+(?:\/project)?$/.test(p);
  }

  async function waitForSendButton(timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const btn = findSendButton(findComposer());
      if (btn) return btn;
      await sleep(150);
    }
    return findSendButton(findComposer());
  }

  function normalizeSpace(s) {
    return String(s || "").replace(/\s+/g, " ").trim();
  }

  function isInsideComposerOrHud(el) {
    if (!el || typeof el.closest !== "function") return false;
    return Boolean(el.closest('form, #prompt-textarea, rich-textarea, [contenteditable="true"], #gnfl-v5-live-hud'));
  }

  function getUserMessageNodes() {
    const provider = getProvider();
    const selector = provider === 'gemini'
      ? 'user-query, user-query-content, .user-query-container, .query-text, [data-test-id="user-query"]'
      : provider === 'chatgpt'
      ? '[data-message-author-role="user"], [data-turn="user"], .user-message-bubble-color'
      : '[data-testid="user-message"], .font-user-message';
    return Array.from(document.querySelectorAll(selector)).filter(n => !isInsideComposerOrHud(n));
  }

  function getAssistantMessageCount() {
    const nodes = document.querySelectorAll(
      'model-response, [data-message-author-role="assistant"], .font-claude-message, .font-claude-response, [data-testid="assistant-message"]'
    );
    return nodes.length;
  }

  function countMarkerOccurrences(text) {
    const needle = normalizeSpace(text);
    if (!needle) return 0;
    const countIn = (haystack) => {
      if (!haystack) return 0;
      let count = 0;
      let idx = 0;
      while ((idx = haystack.indexOf(needle, idx)) !== -1) {
        count++;
        idx += needle.length;
      }
      return count;
    };
    const userNodes = getUserMessageNodes();
    let total = 0;
    for (const n of userNodes) {
      total += countIn(normalizeSpace(n.innerText || n.textContent || ''));
    }
    if (total > 0) return total;
    const main = document.querySelector?.('main, chat-window, [role="main"]');
    if (main && typeof main.cloneNode === "function") {
      const clone = main.cloneNode(true);
      clone.querySelectorAll?.('form, #prompt-textarea, rich-textarea, [contenteditable="true"], #gnfl-v5-live-hud').forEach(e => e.remove());
      return countIn(normalizeSpace(clone.innerText || clone.textContent || ''));
    }
    return 0;
  }

  async function sendToPrompt(text) {
    const key = conversationKey();
    const startedFromNewChat = isNewChatPath(new URL(location.href).pathname);
    const composer = findComposer();
    if (!composer) return { ok: false, error: 'AI 입력창을 찾지 못했습니다.' };
    const current = getComposerText(composer);
    if (current && current !== String(text).trim()) return { ok: false, error: '작성 중인 초안을 먼저 전송하거나 비워 주세요.' };
    if (isStreaming() || countAttachmentPreviews(composer)) return { ok: false, error: '응답 또는 첨부 작업이 진행 중입니다.' };
    if (!setComposerText(composer, text)) return { ok: false, error: '입력 실패' };
    await sleep(250);
    if (!startedFromNewChat && conversationKey() !== key) return { ok: false, error: '대화가 변경되었습니다.' };
    const button = await waitForSendButton(2000);
    if (!button) return { ok: false, error: '전송 버튼이 준비되지 않았습니다. 입력창을 확인하세요.' };
    const firstLine = String(text).trim().split(/\r?\n/)[0].trim();
    const marker = (firstLine || String(text).trim()).slice(0, 80);
    const prevLen = getComposerText(findComposer() || composer).length;
    const beforeUserCount = getUserMessageNodes().length;
    const beforeAssistantCount = getAssistantMessageCount();
    const beforeOccurrences = countMarkerOccurrences(marker);
    button.click();
    let clearedTicks = 0;
    for (let i=0; i<40; i++) {
      await sleep(250);
      const urlChanged = conversationKey() !== key;
      if (!startedFromNewChat && urlChanged) break;
      if (countMarkerOccurrences(marker) > beforeOccurrences) {
        return { ok: true, via: 'confirmed-user-message' };
      }
      if (getUserMessageNodes().length > beforeUserCount) {
        return { ok: true, via: 'confirmed-new-user-turn' };
      }
      const curComposer = findComposer() || composer;
      const curLen = curComposer ? getComposerText(curComposer).length : 0;
      const cleared = curLen === 0 || (prevLen > 200 && curLen < Math.floor(prevLen * 0.15));
      if (cleared) {
        clearedTicks++;
        if (isStreaming() || getAssistantMessageCount() > beforeAssistantCount || (startedFromNewChat && urlChanged) || clearedTicks >= 4) {
          return { ok: true, via: isStreaming() ? 'confirmed-streaming' : 'confirmed-composer-cleared' };
        }
      } else {
        clearedTicks = 0;
      }
    }
    return { ok: false, error: !button ? '[전송 5초 초과] 전송 버튼 미활성화' : '[전송 5초 초과] 입력창 전송 미반영 (첨부/버튼 응답 없음)' };
  }

  // 거대한 실행 결과가 ChatGPT/Gemini 입력창을 멈추지 않도록 안전 크기(약 14KB)로 자동 압축
  function compactValue(val, depth = 0) {
    if (val === undefined) return null;
    if (val === null) return null;
    if (typeof val === "string") {
      if (val.length <= 4000) return val;
      return `${val.slice(0, 2600)}\n... [중간 ${val.length - 3400}자 자동 생략] ...\n${val.slice(-800)}`;
    }
    if (Array.isArray(val)) {
      if (depth > 8) return `[Array(${val.length})]`;
      const sliced = val.slice(0, 60).map(v => compactValue(v, depth + 1));
      if (val.length > 60) sliced.push(`... +${val.length - 60} more items`);
      return sliced;
    }
    if (typeof val === "object") {
      if (depth > 8) return "[Object]";
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        if (k === "dataUrl" && typeof v === "string" && v.length > 200) {
          out[k] = `${v.slice(0, 80)}... (length=${v.length})`;
        } else {
          out[k] = compactValue(v, depth + 1);
        }
      }
      return out;
    }
    return val;
  }

  function formatExecResult(res) {
    const safeRes = (res && typeof res === "object")
      ? res
      : { ok: false, agentVersion: AGENT_VERSION, error: "백그라운드 실행 응답이 비어 있습니다(undefined).", results: [] };
    const compacted = compactValue(safeRes);
    // ChatGPT ProseMirror에서 execCommand/insertText의 첫 개행(\n)이 Enter 조기 제출로 처리되어
    // "[Browser Agent ...] " 헤더만 전송되고 본문 JSON이 날아가는 문제를 원천 차단하기 위해 단일 줄 JSON 사용
    let jsonStr = JSON.stringify(compacted) || "{}";
    if (jsonStr.length > 14000) {
      jsonStr = JSON.stringify({ ok: safeRes.ok, batchId: safeRes.batchId, executed: safeRes.executed,
        truncated: true, note: '전체 결과는 확장프로그램에 보관됩니다. 큰 로컬 출력은 결과 ZIP으로 첨부됩니다.',
        results: (safeRes.results || []).map(r => ({ step: r.step, action: r.action, ok: r.ok, error: String(r.result?.error || '').slice(0, 200) })) });
    }
    return `[Browser Agent v${AGENT_VERSION} 실행 결과] ${jsonStr}`;
  }

  function dataUrlToFile(dataUrl, baseName = "capture") {
    const match = String(dataUrl || "").match(/^data:([^;]+);base64,(.+)$/);
    if (!match) throw new Error("유효하지 않은 이미지 데이터(dataUrl)입니다.");
    const mime = match[1] || "image/png";
    const binStr = atob(match[2]);
    const len = binStr.length;
    if (len === 0) throw new Error("이미지 데이터가 0바이트입니다.");
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = binStr.charCodeAt(i);
    const ext = mime.includes("jpeg") || mime.includes("jpg") ? "jpg" : mime.includes("webp") ? "webp" : mime === "application/zip" ? "zip" : mime === "application/json" ? "json" : "png";
    return new File([bytes], `${String(baseName).replace(/\.[^.]+$/, "")}_${Date.now()}.${ext}`, { type: mime });
  }

  function isOutsideComposerAndHistory(el, composer) {
    if (!el) return false;
    if (composer && (el === composer || composer.contains?.(el) || el.contains?.(composer))) return false;
    if (el.closest?.('article, [data-message-author-role], model-response, user-query, nav, aside, [role="navigation"], #gnfl-v5-live-hud')) return false;
    return true;
  }

  function countFileNameChips(scope, composer, fileName) {
    const name = String(fileName || "").trim();
    if (!name || !scope?.querySelectorAll) return 0;
    const lowerName = name.toLowerCase();
    const stem = lowerName.replace(/\.[^.]+$/, "");
    let hits = 0;
    try {
      const els = scope.querySelectorAll('div, span, p, a, button, li');
      for (const el of els) {
        if (!isVisible(el) || !isOutsideComposerAndHistory(el, composer)) continue;
        if (el.children && el.children.length > 2) continue;
        const txt = (el.innerText || el.textContent || "").trim().toLowerCase();
        if (!txt || txt.length > 200) continue;
        if (txt.includes(lowerName) || (stem.length >= 6 && txt.includes(stem))) {
          hits++;
        }
      }
    } catch {}
    return hits;
  }

  function countAttachmentPreviews(composer, expectedFileName = "") {
    const scope = getComposerScope(composer);
    const found = new Set();
    const selectors = [
      'img[src^="blob:"]',
      'img[src^="data:image"]',
      'img[src*="oaiusercontent"]',
      'img[src*="googleusercontent"]',
      'img[alt*="Uploaded"]',
      'img[alt*="업로드"]',
      'img[alt*="preview"]',
      'img[alt*="미리보기"]',
      '[data-testid*="attachment"]',
      '[data-testid*="file-tile"]',
      '[data-testid*="file-chip"]',
      '[data-testid*="image-preview"]',
      '[data-testid*="uploaded-file"]',
      'button[aria-label*="Remove"]',
      'button[aria-label*="remove"]',
      'button[aria-label*="Delete"]',
      'button[aria-label*="제거"]',
      'button[aria-label*="삭제"]',
      'button[title*="Remove"]',
      'button[title*="제거"]',
      'button[title*="삭제"]',
      'uploader-file-preview',
      '.attachment-preview-wrapper img',
      'button[aria-label*="첨부파일 삭제"]',
      'img.preview-image',
      '.file-preview'
    ];
    for (const sel of selectors) {
      try {
        scope.querySelectorAll(sel).forEach(el => {
          if (!isVisible(el) || !isOutsideComposerAndHistory(el, composer)) return;
          if (el.tagName === "BUTTON") {
            const info = `${el.getAttribute("aria-label") || ""} ${el.getAttribute("title") || ""} ${el.getAttribute("data-testid") || ""}`.toLowerCase();
            if (/send|submit|보내기|전송|stop|중지|voice|음성|dictate|받아쓰기|search|검색/.test(info)) return;
          }
          found.add(el);
        });
      } catch {}
    }
    try {
      scope.querySelectorAll('[style*="background-image"], [style*="blob:"], [style*="data:image"]').forEach(el => {
        if (isVisible(el) && isOutsideComposerAndHistory(el, composer)) found.add(el);
      });
    } catch {}
    const nameHits = expectedFileName ? countFileNameChips(scope, composer, expectedFileName) : 0;
    return found.size + nameHits;
  }

  function findImageFileInput(composer, file) {
    const acceptsImage = (input) => {
      if (input.disabled) return false;
      const acc = (input.accept || "").toLowerCase().trim();
      if (!acc) return true;
      const parts = acc.split(",").map(s => s.trim()).filter(Boolean);
      return parts.some(p =>
        (p === "image/*" && file.type.startsWith("image/")) ||
        p === file.type.toLowerCase() ||
        (p.startsWith(".") && file.name.toLowerCase().endsWith(p)) ||
        p === "*/*"
      );
    };
    const all = Array.from(document.querySelectorAll('input[type="file"]')).filter(acceptsImage);
    if (!all.length) return null;
    const nonCamera = all.filter(i => !i.hasAttribute("capture"));
    const pool = nonCamera.length ? nonCamera : all;
    const form = composer?.closest("form");
    const main = composer?.closest("main");
    return (
      pool.find(i => form?.contains(i) && i.multiple) ||
      pool.find(i => form?.contains(i)) ||
      pool.find(i => main?.contains(i)) ||
      pool.find(i => i.multiple) ||
      pool[0]
    );
  }

  async function waitForPreviewIncrease(composer, beforeCount, timeoutMs = 5000, expectedFileName = "") {
    const deadline = Date.now() + timeoutMs;
    let sawSpinner = false;
    while (Date.now() < deadline) {
      const curComposer = findComposer() || composer;
      if (countAttachmentPreviews(curComposer, expectedFileName) > beforeCount) {
        return true;
      }
      if (hasUploadSpinner(curComposer)) {
        sawSpinner = true;
      } else if (sawSpinner) {
        // 업로드 스피너가 나타났다가 종료되면 첨부 완료로 재확인
        await sleep(200);
        return countAttachmentPreviews(findComposer() || curComposer, expectedFileName) > beforeCount || true;
      }
      await sleep(120);
    }
    return sawSpinner;
  }

  function attachViaFileInput(composer, file) {
    const input = findImageFileInput(composer, file);
    if (!input) return false;
    try { input.value = ""; } catch {}
    const dt = new DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }

  function attachViaPaste(composer, file) {
    composer.focus();
    const dt = new DataTransfer();
    dt.items.add(file);
    const ev = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt });
    composer.dispatchEvent(ev);
    return true;
  }

  function attachViaDrop(composer, file) {
    const target = composer.closest("form") || composer;
    const dt = new DataTransfer();
    dt.items.add(file);
    for (const type of ["dragenter", "dragover", "drop"]) {
      const ev = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt });
      target.dispatchEvent(ev);
    }
    return true;
  }

  async function attachFileToComposer(composer, file) {
    const provider = getProvider();
    const fileName = String(file?.name || "");
    const beforePreviews = countAttachmentPreviews(composer, fileName);
    const strategies = [
          { name: "file-input", fn: () => attachViaFileInput(composer, file) },
          { name: "paste", fn: () => attachViaPaste(composer, file) },
          { name: "drop", fn: () => attachViaDrop(composer, file) }
        ];

    let attachedVia = "";
    let previewDetected = false;
    for (const strat of strategies) {
      const triggered = strat.fn();
      if (!triggered) continue;
      attachedVia = strat.name;
      previewDetected = await waitForPreviewIncrease(composer, beforePreviews, 8000, fileName);
      if (!previewDetected) {
        const postComposer = findComposer() || composer;
        if (countAttachmentPreviews(postComposer, fileName) > beforePreviews || hasUploadSpinner(postComposer)) {
          previewDetected = true;
        }
      }
      if (previewDetected) break;
    }
    if (!attachedVia && !previewDetected) {
      return { ok: false, attachedVia: "", previewDetected: false, error: "이미지 첨부 경로(file input / paste)를 찾지 못했습니다." };
    }
    return { ok: previewDetected, attachedVia, previewDetected, error: previewDetected ? null : "첨부 미리보기 확인 실패: 모든 첨부 경로에서 미리보기를 감지하지 못했습니다." };
  }

  async function waitForComposerReady(timeoutMs = 3000) {
    let composer = findComposer();
    const deadline = Date.now() + timeoutMs;
    while (!composer && Date.now() < deadline) {
      await sleep(250);
      composer = findComposer();
    }
    return composer;
  }

  // ==================== 자가복구 대화 감지 & JSON 자동 보정 ====================

  function extractBalancedJsonCandidates(text) {
    const s = String(text || "");
    const results = [];
    let i = 0;
    while (i < s.length) {
      const start = s.indexOf("{", i);
      if (start === -1) break;
      let depth = 0;
      let inStr = false;
      let esc = false;
      let end = -1;
      for (let j = start; j < s.length; j++) {
        const ch = s[j];
        if (inStr) {
          if (esc) { esc = false; continue; }
          if (ch === "\\") { esc = true; continue; }
          if (ch === '"') inStr = false;
        } else {
          if (ch === '"') inStr = true;
          else if (ch === "{") depth++;
          else if (ch === "}") {
            depth--;
            if (depth === 0) { end = j; break; }
          }
        }
      }
      if (end !== -1) {
        const slice = s.slice(start, end + 1);
        if (slice.includes('"mode"') || slice.includes("“mode”")) {
          results.push(slice);
        }
        i = end + 1;
      } else {
        i = start + 1;
      }
    }
    return results;
  }

  function normalizeExecPayload(obj) {
    if (!obj || typeof obj !== "object") return null;
    if (obj.mode !== "exec") return null;
    if (Array.isArray(obj.actions) && obj.actions.length > 0) return obj;
    // AI가 actions 배열 없이 단일 action만 쓴 경우도 자동 래핑
    if (typeof obj.action === "string" && obj.action.trim()) {
      const single = { ...obj };
      delete single.mode;
      return { mode: "exec", actions: [single] };
    }
    return null;
  }

  function cleanDomInvisibleChars(raw) {
    return String(raw || "")
      .replace(/[\u00A0\u2007\u202F]/g, " ")
      .replace(/[\u200B-\u200D\uFEFF]/g, "")
      .trim();
  }

  function tryParseExecJson(raw) {
    const trimmed = cleanDomInvisibleChars(raw);
    if (!trimmed) return null;
    // 1차: 원본 그대로 파싱 (NBSP/ZWSP 등 브라우저 렌더링 공백만 정규화)
    try {
      const norm = normalizeExecPayload(JSON.parse(trimmed));
      if (norm) return { payload: norm, repaired: false };
    } catch {}
    return null;
  }

  function extractCleanCodeBlocks(container) {
    const blocks = [];
    const seen = new Set();
    const add = (txt) => {
      const t = cleanDomInvisibleChars(txt);
      if (t && !seen.has(t)) {
        seen.add(t);
        blocks.push(t);
      }
    };
    container.querySelectorAll("pre code, code-block code, .cm-content, code-block .code-container, [data-testid*='code'] code").forEach(c => add(c.innerText || c.textContent));
    container.querySelectorAll("pre, code-block").forEach(pre => {
      if (pre.querySelector("code, .cm-content")) return;
      add(pre.innerText || pre.textContent);
    });
    container.querySelectorAll("code").forEach(c => {
      const txt = c.innerText || c.textContent || "";
      if (txt.includes("{") && txt.includes("exec")) add(txt);
    });
    return blocks;
  }

  function isInsideUserOrComposer(el) {
    if (!el) return true;
    return Boolean(el.closest(
      '[data-message-author-role="user"], user-query, [data-testid="user-message"], form, #prompt-textarea, rich-textarea, [contenteditable="true"]'
    ));
  }

  function getLastAssistantText() {
    const p = getProvider();
    const selectorTiers = p === "gemini"
      ? [
          "model-response",
          "message-content",
          '[data-test-id*="response"], .response-content'
        ]
      : p === "chatgpt"
      ? [
          '[data-message-author-role="assistant"]',
          'article[data-turn="assistant"] .markdown',
          'article[data-turn="assistant"]',
          'article[data-testid^="conversation-turn-"] .markdown',
          'main .markdown.prose'
        ]
      : [
          '.font-claude-message, .font-claude-response, [data-testid="assistant-message"]',
          'div[data-is-streaming]',
          'main .standard-markdown'
        ];

    for (const sel of selectorTiers) {
      try {
        const nodes = Array.from(document.querySelectorAll(sel))
          .filter(n => isVisible(n) && !isInsideUserOrComposer(n));
        if (nodes.length > 0) {
          const last = nodes[nodes.length - 1];
          // Gemini 생각 과정(model-thoughts) 제외
          let text = "";
          if (p === "gemini") {
            const clone = last.cloneNode(true);
            clone.querySelectorAll('model-thoughts, .thoughts-container, [data-test-id="thoughts-content"]').forEach(e => e.remove());
            text = (clone.innerText || clone.textContent || "").trim();
          } else {
            text = (last.innerText || last.textContent || "").trim();
          }
          let codeBlocks = [];
          if (p === "gemini") {
            const codeSource = last.cloneNode(true);
            codeSource.querySelectorAll('model-thoughts, .thoughts-container, [data-test-id="thoughts-content"]').forEach(e => e.remove());
            codeBlocks = extractCleanCodeBlocks(codeSource);
          } else {
            codeBlocks = extractCleanCodeBlocks(last);
          }
          if (text || codeBlocks.length) {
            return { text, codeBlocks, source: sel };
          }
        }
      } catch {}
    }

    // 최종 폴백: AI 사이트 DOM 구조가 바뀌었을 때 main 내부 마지막 비-사용자 코드블록 스캔
    try {
      const main = document.querySelector?.('main, [role="main"], chat-window, infinite-scroller') || document.body;
      if (main) {
        const fallbackCodes = Array.from(main.querySelectorAll(".cm-content, pre code, code-block code, pre"))
          .filter(el => isVisible(el) && !isInsideUserOrComposer(el) && !isInsideComposerOrHud(el))
          .map(el => cleanDomInvisibleChars(el.innerText || el.textContent))
          .filter(Boolean);
        if (fallbackCodes.length > 0) {
          const lastCode = fallbackCodes[fallbackCodes.length - 1];
          return { text: lastCode, codeBlocks: [lastCode], source: "fallback-code-scan" };
        }
      }
    } catch {}

    return { text: "", codeBlocks: [], source: "none" };
  }

  function findExecPayloadInResponse(text, codeBlocks) {
    // 1순위: 코드블록 역순 탐색 (유효 JSON만 허용, 코드블록 상단 언어/복사 헤더는 균형 중괄호로 분리)
    for (let i = codeBlocks.length - 1; i >= 0; i--) {
      const raw = codeBlocks[i];
      if (!raw.includes("exec")) continue;
      const parsed = tryParseExecJson(raw);
      if (parsed) return { ...parsed, from: "code-block" };
      if (raw.includes("{")) {
        const innerCandidates = extractBalancedJsonCandidates(raw);
        for (let j = innerCandidates.length - 1; j >= 0; j--) {
          const innerParsed = tryParseExecJson(innerCandidates[j]);
          if (innerParsed) return { ...innerParsed, from: "code-block-json" };
        }
      }
    }
    // 2순위: AI가 ```json 펜스 없이 일반 본문에 JSON을 쓴 경우 균형 중괄호 스캐너로 자동 감지
    if (text && text.includes("exec") && text.includes("{")) {
      const candidates = extractBalancedJsonCandidates(text);
      for (let i = candidates.length - 1; i >= 0; i--) {
        const parsed = tryParseExecJson(candidates[i]);
        if (parsed) return { ...parsed, from: "raw-text-recovery" };
      }
    }
    return null;
  }

  function wasPrecededByExecResult() {
    const userNodes = getUserMessageNodes().filter(isVisible);
    if (!userNodes.length) return false;
    const lastUserText = (userNodes[userNodes.length - 1].innerText || "").trim();
    return /\[Browser Agent v[345]\.[0-9.]+ 실행 결과\]|\[GNFL v5 result /.test(lastUserText);
  }

  function detectHallucination(text, codeBlocks) {
    if (!text || text.includes("브릿지 준비 완료")) return null;
    if (/(?:^|\n)(?:\[GNFL v5 result [^\]]+\]\s*)?\[Browser Agent v[345]\.[0-9.]+ 실행 결과\]\s*\n?\s*\{/.test(text)) {
      return "실행 결과 블록 날조";
    }
    for (const cb of codeBlocks) {
      if (cb.includes('"mode"') && cb.includes('"exec"')) {
        if (!findExecPayloadInResponse(cb, [cb])) return "exec JSON 문법 오류";
      }
    }
    if (text.includes('"mode"') && text.includes('"exec"') && !findExecPayloadInResponse(text, codeBlocks)) {
      return "exec JSON 문법 오류";
    }
    if (wasPrecededByExecResult()) return null;

    const fakeClaim = /(PowerShell|파일|코드|브릿지|스크립트).{0,25}(실행했|수정했|적용했|생성했|저장했|완료했)/;
    if (fakeClaim.test(text) && !text.includes("확인해 주세요") && !text.includes("예시") && !text.includes("탐지")) {
      return "JSON exec 없이 실행/수정 완료 주장";
    }
    return null;
  }

  function conversationKey(url = location.href) {
    const u = new URL(url); return u.origin + u.pathname.replace(/\/$/, '') + u.search;
  }
  async function sha256(text) {
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), b => b.toString(16).padStart(2, '0')).join('');
  }
  async function responseFingerprint(text) {
    const assistants = document.querySelectorAll('model-response, [data-message-author-role="assistant"], .font-claude-message, [data-testid="assistant-message"]');
    const users = document.querySelectorAll('user-query, [data-message-author-role="user"], [data-testid="user-message"]');
    const el = assistants[assistants.length - 1];
    const identity = el?.getAttribute('data-message-id') || el?.id || `${assistants.length}:${users.length}`;
    return sha256(conversationKey() + ':' + identity + ':' + text);
  }
  async function getContext() {
    const res = await chrome.runtime.sendMessage({ type: 'V5_CONTEXT', conversationKey: conversationKey() });
    if (!res?.ok) throw new Error(res?.error || 'Context unavailable');
    return res;
  }
  function assertConversation(ctx) {
    if (conversationKey() !== ctx.conversationKey) throw new Error('대화가 바뀌었습니다. 원래 대화에 결과를 보관했습니다.');
  }
  async function resolveManualText() { return { text: window.GNFL_V5_MANUAL || '', source: 'v5 내장 매뉴얼' }; }
  async function artifactFile(item, ctx) {
    if (item.dataUrl) return dataUrlToFile(item.dataUrl, item.fileName || 'capture');
    if (!item.artifactId || !Number.isInteger(item.bytes) || item.bytes < 1 || item.bytes > 24 * 1024 * 1024) throw new Error('Invalid artifact metadata');
    const chunks = []; let offset = 0;
    while (offset < item.bytes) {
      assertConversation(ctx);
      let chunk;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          chunk = await chrome.runtime.sendMessage({ type: 'V5_ARTIFACT_CHUNK', artifactId: item.artifactId, offset, conversationKey: ctx.conversationKey });
          if (chunk?.ok) break;
        } catch {}
        await sleep(250 * (attempt + 1));
      }
      if (!chunk?.ok || chunk.offset !== offset || chunk.sha256 !== item.sha256 || chunk.bytes !== item.bytes) throw new Error('Artifact chunk mismatch or download failure');
      const bytes = Uint8Array.from(atob(chunk.data), c => c.charCodeAt(0));
      if (!bytes.length || chunk.nextOffset !== offset + bytes.length || chunk.nextOffset > item.bytes) throw new Error('Invalid chunk boundary');
      chunks.push(bytes); offset = chunk.nextOffset;
    }
    const blob = new Blob(chunks, { type: item.mime });
    const bytes = await blob.arrayBuffer();
    const checksum = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
    if (checksum !== item.sha256) throw new Error('첨부파일 SHA-256 불일치: 전송을 중단했습니다.');
    return new File([bytes], item.fileName, { type: item.mime });
  }
  function userMessageContains(text) {
    const needle = normalizeSpace(text);
    if (!needle) return false;
    const nodes = getUserMessageNodes();
    if (nodes.slice(-6).some(n => normalizeSpace(n.innerText || n.textContent || '').includes(needle))) {
      return true;
    }
    const main = document.querySelector?.('main, chat-window, [role="main"]');
    if (main && typeof main.cloneNode === "function") {
      const clone = main.cloneNode(true);
      clone.querySelectorAll?.('form, #prompt-textarea, rich-textarea, [contenteditable="true"], #gnfl-v5-live-hud').forEach(e => e.remove());
      if (normalizeSpace(clone.innerText || clone.textContent || '').includes(needle)) {
        return true;
      }
    }
    return false;
  }
  async function deliverResult(result, manualRetry = false) {
    const key = result.context?.conversationKey;
    const begin = await chrome.runtime.sendMessage({ type: 'V5_DELIVERY_BEGIN', conversationKey: key });
    if (!begin?.ok) return { ok: false, error: begin?.error || '대상 탭이 사용 중입니다.' };
    let outcome;
    try { outcome = await deliverResultInner(result, manualRetry); return outcome; }
    finally {
      await chrome.runtime.sendMessage({ type: 'V5_DELIVERY_STATE', conversationKey: key,
        delivery: outcome?.ok ? 'sent' : outcome?.uncertain ? 'uncertain' : 'pending', release: true }).catch(() => {});
    }
  }
  async function deliverResultInner(result, manualRetry = false) {
    const ctx = result.context;
    if (!ctx) return { ok: false, error: 'Missing result conversation' };
    const marker = `[GNFL v5 result ${result.batchId}]`;
    const mark = async delivery => chrome.runtime.sendMessage({ type: 'V5_DELIVERY_STATE', conversationKey: ctx.conversationKey, delivery }).catch(() => {});
    assertConversation(ctx);
    if (userMessageContains(marker)) { await mark('sent'); return { ok: true, alreadySent: true }; }
    if (isStreaming()) return { ok: false, error: 'AI가 응답 중입니다. 완료 후 결과 재전송을 눌러 주세요.' };
    let composer = await waitForComposerReady(4000);
    if (!composer) return { ok: false, error: '입력창을 찾지 못했습니다. 결과는 보관되어 있습니다.' };
    // User drafts and attachments are never silently replaced.
    const existing = getComposerText(composer);
    if (existing && !existing.includes(marker)) return { ok: false, error: '입력 중인 초안이 있습니다. 전송 또는 비운 뒤 결과 재전송을 눌러 주세요.' };
    if (countAttachmentPreviews(composer) > 0 && !existing.includes(marker)) return { ok: false, error: '기존 첨부파일이 있습니다. 입력창을 정리한 뒤 재전송하세요.' };
    const lockKey = `__GNFL_V5_DELIVERY:${ctx.owner}:${result.batchId}`;
    const delivery = sessionStorage.getItem(lockKey);
    if (delivery === 'sending' && !manualRetry) return { ok: false, uncertain: true, error: '이전 전송 상태가 불확실합니다. 대화를 확인한 뒤 수동 재전송하세요.' };
    const attachments = result.attachments || []; try { sessionStorage.setItem("__GNFL_DELIVERY_TRACE", JSON.stringify({ step: "start", ts: Date.now(), attLen: attachments.length, previews: countAttachmentPreviews(composer) })); } catch {}
    const clean = { ...result }; delete clean.attachments; delete clean.context;
    const text = marker + ' ' + formatExecResult(clean);
    try {
      assertConversation(ctx);
      // A result marker lets retries recognize attachments already in this composer.
      setComposerText(composer, text);
      const attached = new Set(JSON.parse(sessionStorage.getItem(lockKey + ':files') || '[]'));
      for (const [index, item] of attachments.entries()) {
        const id = item.artifactId || `${result.batchId}:${index}`;
        if (attached.has(id) && countAttachmentPreviews(composer) > 0) continue;
        let att = null;
        if (item.artifactId && isContextValid()) {
          try {
            const cdpRes = await chrome.runtime.sendMessage({ type: 'V5_CDP_ATTACH_FILE', artifactId: item.artifactId, mime: item.mime || '' });
            if (cdpRes?.ok) {
              const prevOk = await waitForPreviewIncrease(findComposer() || composer, countAttachmentPreviews(findComposer() || composer), 2500, item.fileName || '');
              if (prevOk) att = { ok: true, previewDetected: true, via: 'cdp-setFileInputFiles' };
            }
          } catch {}
        }
        if (!att) {
          const file = await artifactFile(item, ctx);
          assertConversation(ctx);
          att = await attachFileToComposer(findComposer() || composer, file);
        }
        if (!att.ok || !att.previewDetected) throw new Error(att.error || '첨부파일 미리보기를 확인하지 못했습니다. 자동 전송을 보류했습니다.');
        attached.add(id); sessionStorage.setItem(lockKey + ':files', JSON.stringify([...attached]));
      }
      assertConversation(ctx);
      composer = findComposer() || composer;
      const deadline = Date.now() + 5000;
      while (hasUploadSpinner(composer) && Date.now() < deadline) { await sleep(250); assertConversation(ctx); }
      if (hasUploadSpinner(composer)) throw new Error('업로드가 완료되지 않았습니다. 결과를 보관했습니다.');
      if (!getComposerText(composer).includes(marker)) throw new Error('전송 전 입력창 검증 실패');
      const button = await waitForSendButton(3000);
      const startedFromNewChat = isNewChatPath(new URL(location.href).pathname);
      const prevLen = getComposerText(findComposer() || composer).length;
      const beforeUserCount = getUserMessageNodes().length;
      const beforeAssistantCount = getAssistantMessageCount();
      sessionStorage.setItem(lockKey, 'sending'); await mark('uncertain');
      const dispatchEnterSubmit = (targetEl) => {
        if (!targetEl) return;
        try { targetEl.focus(); } catch {}
        for (const kType of ['keydown', 'keypress', 'keyup']) {
          try {
            targetEl.dispatchEvent(new KeyboardEvent(kType, {
              key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
              bubbles: true, cancelable: true, composed: true, view: window
            }));
          } catch {}
        }
      };
      const triggerTrustedSubmit = async (btnEl, compEl) => {
        let x = 0, y = 0;
        if (btnEl && typeof btnEl.getBoundingClientRect === 'function') {
          const r = btnEl.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) { x = Math.round(r.left + r.width / 2); y = Math.round(r.top + r.height / 2); }
        }
        const activeComp = findComposer() || compEl; if (activeComp) { try { activeComp.focus(); activeComp.click?.(); } catch {} }
        const res = await chrome.runtime.sendMessage({ type: 'V5_TRUSTED_SUBMIT', x, y }).catch(e => ({ ok: false, error: String(e?.message || e) }));
        try { sessionStorage.setItem('__GNFL_LAST_TRUSTED_DEBUG', JSON.stringify({ ts: Date.now(), x, y, res })); } catch {}
        return res;
      };
      if (button) {
        for (const evType of ['pointerdown', 'mousedown', 'mouseup', 'click']) {
          try { button.dispatchEvent(new MouseEvent(evType, { bubbles: true, cancelable: true, view: window })); } catch {}
        }
        try { button.click(); } catch {}
        if (attachments.length > 0 || countAttachmentPreviews(findComposer() || composer) > 0) {
          await sleep(getProvider() === 'gemini' ? 650 : 250);
          const postClickComp = findComposer() || composer;
          const stillHasDraft = postClickComp && (getComposerText(postClickComp).includes(marker) || countAttachmentPreviews(postClickComp) > 0);
          if (stillHasDraft && !userMessageContains(marker) && !isStreaming()) {
            await triggerTrustedSubmit(findSendButton(postClickComp) || button, postClickComp);
          }
        }
      } else {
        dispatchEnterSubmit(findComposer() || composer);
        await triggerTrustedSubmit(null, findComposer() || composer);
      }
      let enterFallbackSent = !button;
      const sentStart = Date.now();
      const until = sentStart + 5000;
      let clearedTicks = 0;
      while (Date.now() < until) {
        if (!enterFallbackSent && (Date.now() - sentStart) >= 1000 && !userMessageContains(marker) && !isStreaming()) {
          const cNow = findComposer() || composer;
          if (cNow && getComposerText(cNow).includes(marker)) {
            enterFallbackSent = true;
            dispatchEnterSubmit(cNow);
            const btnRetry = findSendButton(cNow);
            if (btnRetry) { try { btnRetry.click(); } catch {} }
          }
        }
        if (!startedFromNewChat) assertConversation(ctx);
        if (userMessageContains(marker)) { sessionStorage.setItem(lockKey, 'sent'); await mark('sent'); return { ok: true }; }
        const curComposer = findComposer() || composer;
        const curLen = curComposer ? getComposerText(curComposer).length : 0;
        const cleared = curLen === 0 && countAttachmentPreviews(curComposer) === 0;
        if (cleared && prevLen > 0) {
          clearedTicks++;
          if (isStreaming() || getUserMessageNodes().length > beforeUserCount || getAssistantMessageCount() > beforeAssistantCount
              || (startedFromNewChat && conversationKey() !== ctx.conversationKey) || clearedTicks >= 5) {
            sessionStorage.setItem(lockKey, 'sent'); await mark('sent'); return { ok: true };
          }
        } else {
          clearedTicks = 0;
        }
        await sleep(250);
      }
      return { ok: false, uncertain: true, error: '전송 확인 시간 초과. 실제 대화를 확인한 뒤 필요할 때만 수동 재전송하세요.' };
    } catch (e) { const errMsg = String(e?.message || e || '전송 오류'); try { const cErr = findComposer() || composer; if (cErr) { const fallbackText = `${marker} [전송 오류 자동 보고 - 5초 초과/실패] ${errMsg}`; setComposerText(cErr, fallbackText); await sleep(200); const btnErr = findSendButton(cErr); if (btnErr) { try { btnErr.click(); } catch {} await triggerTrustedSubmit(btnErr, cErr); } else { dispatchEnterSubmit(cErr); await triggerTrustedSubmit(null, cErr); } } } catch {} sessionStorage.setItem(lockKey, 'pending'); await mark('pending'); return { ok: false, uncertain: false, error: errMsg, fallbackSent: true }; }
  }
  async function executeFoundPayload(found, hash, forceRepeat = false) {
    if (isRunning || isAttaching) return { ok: false, error: '이 탭의 이전 작업이 진행 중입니다.' };
    conversationArmed = true;
    consecutiveCorrections = 0; isRunning = true; runningStartedAt = Date.now();
    let ctx = null;
    let deliveryCalled = false;
    try {
      ctx = await getContext();
      const batchId = forceRepeat ? `exec_${crypto.randomUUID()}` : `exec_${await sha256(ctx.owner + ':' + hash)}`;
      let res = await chrome.runtime.sendMessage({ type: 'V5_EXEC', batchId, actions: found.payload.actions, conversationKey: ctx.conversationKey });
      if (res?.accepted) {
        const deadline = Date.now() + 30 * 60 * 1000;
        while (Date.now() < deadline) {
          assertConversation(ctx);
          await sleep(1000);
          let status;
          try { status = await chrome.runtime.sendMessage({ type: 'V5_BATCH_STATUS', batchId, conversationKey: ctx.conversationKey }); }
          catch { continue; }
          if (status?.complete) { res = status.result; break; }
          if (status && !status.ok) throw new Error(status.error || '작업 조회 실패');
        }
      }
      if (!Array.isArray(res?.results)) throw new Error(res?.error || '결과 연결이 끊겼습니다. 같은 명령 ID로 복구할 수 있습니다.');
      saveDoneHash(hash);
      assertConversation(ctx);
      deliveryCalled = true;
      const sent = await deliverResult(res);
      logBg(sent.ok ? 'ok' : 'error', `탭 ${ctx.tabId} 실행 결과: ${sent.ok ? '전송 확인' : sent.error}`);
      return { ok: !!sent.ok, execRes: res, submitRes: sent };
    } catch (e) {
      if (ctx && !deliveryCalled) {
        await chrome.runtime.sendMessage({ type: 'V5_DELIVERY_STATE', conversationKey: ctx.conversationKey, delivery: 'pending', release: true }).catch(() => {});
      }
      logBg('error', e.message); return { ok: false, error: e.message };
    }
    finally { isRunning = false; }
  }

  async function tick() {
    if (cleanupIfInvalid() || !baselineReady) return;
    try {
      // SPA 대화 전환 감지 (ChatGPT/Gemini에서 다른 대화 클릭 시 이전 명령 오실행 방지)
      if (conversationKey(location.href) !== conversationKey(lastUrl)) {
        const previousPath = new URL(lastUrl).pathname;
        const fromNewChat = isNewChatPath(previousPath);
        if (!fromNewChat) conversationArmed = false;
        lastUrl = location.href;
        initializedHash = false;
        pendingHash = "";
        pendingTicks = 0;
        consecutiveCorrections = 0;
        const existing = getLastAssistantText();
        lastProcessedHash = fromNewChat && conversationArmed ? '' : existing.text ? await responseFingerprint(existing.text) : '';
        baselineUserCount = getUserMessageNodes().length;
        baselineAssistantCount = getAssistantMessageCount();
        initializedHash = true;
        return;
      }

      if (!v5Enabled || isRunning || isAttaching) return;

      // 기존 대화 로드 이후 새 스트리밍 시작 또는 새 사용자/어시스턴트 턴 추가 감지 시 자동 활성화
      // (한글 IME Enter, 전송 버튼 DOM 변경, 재생성/편집 전송 등으로 keydown/click이 누락되어도 새 응답을 놓치지 않음)
      if (!conversationArmed) {
        const curUserCount = getUserMessageNodes().length;
        const curAssistantCount = getAssistantMessageCount();
        if (isStreaming()) {
          conversationArmed = true;
        } else if (baselineUserCount === 0 && baselineAssistantCount === 0 && !isNewChatPath(new URL(location.href).pathname)) {
          // 기존 대화 URL이 늦게 하이드레이션된 경우 과거 기록을 기준선으로 고정하고 자동 실행하지 않음
          if (curUserCount > 0 || curAssistantCount > 0) {
            const existing = getLastAssistantText();
            lastProcessedHash = existing.text ? await responseFingerprint(existing.text) : '';
            baselineUserCount = curUserCount;
            baselineAssistantCount = curAssistantCount;
          }
          return;
        } else if (curUserCount > baselineUserCount || curAssistantCount > baselineAssistantCount) {
          conversationArmed = true;
        } else {
          return;
        }
      }

      if (isStreaming()) return;

      const { text, codeBlocks, source } = getLastAssistantText();
      if (!text) return;
      const hash = await responseFingerprint(text);

      if (!initializedHash) {
        initializedHash = true;
      }

      if (hash === lastProcessedHash) {
        pendingHash = "";
        pendingTicks = 0;
        return;
      }

      // 스트리밍 직후 DOM 안정화 대기 (연속 2틱 동일할 때만 실행)
      if (hash !== pendingHash) {
        pendingHash = hash;
        pendingTicks = 1;
        return;
      }
      pendingTicks++;
      if (pendingTicks < 2) return;

      if (isRunning || isAttaching || conversationKey() !== conversationKey(lastUrl)) return;
      const found = findExecPayloadInResponse(text, codeBlocks);
      lastProcessedHash = hash;
      pendingHash = "";
      pendingTicks = 0;

      if (found) {
        const doneSet = loadDoneHashes();
        if (doneSet.has(hash)) return;
        const names = (found.payload?.actions || []).map(a => a?.action || "unknown").join(", ");
        logBg("info", `⚡ JSON 명령 감지 (${source}/${found.from}): ${names}`);
        await executeFoundPayload(found, hash);
        return;
      }

      if (text.includes('"mode"') && text.includes('exec')) {
        logBg("warn", `JSON 명령 파싱 실패 (${source}, blocks=${codeBlocks.length}) — JSON 문법/백슬래시 이스케이프를 확인하세요.`);
      }

      if (antiHallucination && consecutiveCorrections < 2) {
        const reason = detectHallucination(text, codeBlocks);
        if (reason) {
          consecutiveCorrections++;
          isRunning = true;
          runningStartedAt = Date.now();
          try {
            if (!isContextValid()) return;
            logBg("error", `헛소리 감지(${reason}) -> 자동 교정 전송`);
            await sendToPrompt(window.GNFL_V5_CORRECTION(reason), { allowSelfHeal: true });
          } catch {}
          finally {
            isRunning = false;
          }
        }
      }
    } catch (err) {
      logBg("error", `감지 루프 오류: ${err?.message || err}`);
    }
  }

  // 상시 표시형 실시간 브릿지 상태 및 작업 로그 콘솔 패널
  let hudEl = null;
  let hudTickTimer = null;
  let hudStatusTimer = null;
  let hudState = null;
  let hudBridge = { online: true, version: AGENT_VERSION, slot: "-", workerPort: 0, workerPid: 0, supervisorPort: 19074, error: "", ts: "" };
  let hudLogs = [];
  let hudCollapsed = false;
  let hudPos = null;
  let hudDragging = false;
  let hudDomBuilt = false;

  function escapeHtml(s) {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  function ensureStatusHud() {
    if (hudEl && document.body?.contains(hudEl)) return hudEl;
    if (!document.body) return null;

    const el = document.createElement("div");
    el.id = "gnfl-v5-live-hud";
    el.style.cssText = [
      "position:fixed",
      "right:16px",
      "bottom:16px",
      "z-index:2147483646",
      "width:230px",
      "max-width:calc(100vw - 32px)",
      "border-radius:12px",
      "font-family:'Segoe UI',system-ui,sans-serif",
      "font-size:12px",
      "line-height:1.4",
      "color:#f8fafc",
      "background:rgba(15,23,42,0.95)",
      "border:1px solid rgba(56,189,248,0.45)",
      "box-shadow:0 12px 32px rgba(0,0,0,0.45)",
      "backdrop-filter:blur(8px)",
      "pointer-events:auto",
      "overflow:hidden",
      "transition:width .18s ease, border-color .2s ease"
    ].join(";");

    el.innerHTML = `
      <div id="gnfl-hud-header" style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;background:rgba(30,41,59,0.92);border-bottom:1px solid rgba(148,163,184,0.18);cursor:move;user-select:none;">
        <div style="display:flex;align-items:center;gap:7px;min-width:0;">
          <span id="gnfl-hud-conn-dot" style="font-size:11px;color:#4ade80;">●</span>
          <span id="gnfl-hud-title" style="font-weight:700;color:#f1f5f9;white-space:nowrap;">Bridge v${AGENT_VERSION}</span>
          <span id="gnfl-hud-meta" style="font-size:10.5px;color:#94a3b8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">연결 확인중...</span>
        </div>
        <div style="display:flex;align-items:center;gap:4px;flex-shrink:0;">
          <button id="gnfl-hud-remind" title="브릿지 사용 매뉴얼을 AI에게 전송" style="background:rgba(14,116,144,0.75);border:1px solid rgba(56,189,248,0.45);color:#e0f2fe;border-radius:6px;padding:2px 6px;font-size:10.5px;font-weight:600;cursor:pointer;">리마인드</button>
          <button id="gnfl-hud-toggle" title="접기/펼치기" style="background:rgba(51,65,85,0.8);border:1px solid rgba(148,163,184,0.25);color:#e2e8f0;border-radius:6px;padding:2px 7px;font-size:11px;font-weight:700;cursor:pointer;">－</button>
        </div>
      </div>
      <div id="gnfl-hud-body">
        <div id="gnfl-hud-status-box" style="padding:6px 8px;border-bottom:1px solid rgba(148,163,184,0.15);background:rgba(15,23,42,0.65);">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <span id="gnfl-hud-exec-label" style="font-weight:600;color:#38bdf8;">● 대기중</span>
            <span id="gnfl-hud-exec-time" style="font-size:11px;color:#94a3b8;font-variant-numeric:tabular-nums;"></span>
          </div>
          <div id="gnfl-hud-exec-detail" style="display:none;margin-top:4px;font-family:Consolas,monospace;font-size:11px;color:#cbd5e1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></div>
          <div id="gnfl-hud-exec-err" style="display:none;margin-top:4px;font-family:Consolas,monospace;font-size:11px;color:#fca5a5;word-break:break-all;"></div>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;padding:3px 8px;font-size:10px;color:#94a3b8;background:rgba(2,6,23,0.45);">
          <span>실시간 작업 로그</span>
          <span id="gnfl-hud-log-count">0건</span>
        </div>
        <div id="gnfl-hud-logs" style="max-height:115px;overflow-y:auto;padding:5px 8px 6px;font-family:Consolas,'Malgun Gothic',monospace;font-size:10px;line-height:1.45;background:rgba(2,6,23,0.72);"></div>
      </div>
    `;

    document.body.appendChild(el);
    hudEl = el;
    hudDomBuilt = true;

    const toggleBtn = el.querySelector("#gnfl-hud-toggle");
    const remindBtn = el.querySelector("#gnfl-hud-remind");
    const headerEl = el.querySelector("#gnfl-hud-header");

    const applyCollapse = () => {
      const bodyEl = el.querySelector("#gnfl-hud-body");
      if (!bodyEl) return;
      if (hudCollapsed) {
        bodyEl.style.display = "none";
        el.style.width = "205px";
        if (toggleBtn) toggleBtn.textContent = "□";
        if (remindBtn) remindBtn.style.display = "inline-block";
      } else {
        bodyEl.style.display = "block";
        el.style.width = "235px";
        if (toggleBtn) toggleBtn.textContent = "－";
        if (remindBtn) remindBtn.style.display = "inline-block";
        const logBox = el.querySelector("#gnfl-hud-logs");
        if (logBox) logBox.scrollTop = logBox.scrollHeight;
      }
      try { chrome.storage?.local?.set({ v5HudCollapsed: hudCollapsed }); } catch {}
    };

    const applyHudPosition = (pos) => {
      if (!pos || typeof pos.left !== "number" || typeof pos.top !== "number") return;
      const maxL = Math.max(8, window.innerWidth - (el.offsetWidth || 230) - 8);
      const maxT = Math.max(8, window.innerHeight - (el.offsetHeight || 40) - 8);
      const clampedL = Math.min(Math.max(8, pos.left), maxL);
      const clampedT = Math.min(Math.max(8, pos.top), maxT);
      el.style.right = "auto";
      el.style.bottom = "auto";
      el.style.left = clampedL + "px";
      el.style.top = clampedT + "px";
    };

    if (hudPos) requestAnimationFrame(() => applyHudPosition(hudPos));

    let dragMoved = false;
    let startX = 0, startY = 0, origLeft = 0, origTop = 0;

    headerEl?.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      if (e.target === remindBtn || e.target === toggleBtn) return;
      const rect = el.getBoundingClientRect();
      startX = e.clientX;
      startY = e.clientY;
      origLeft = rect.left;
      origTop = rect.top;
      dragMoved = false;
      hudDragging = true;

      const onMove = (ev) => {
        if (!hudDragging) return;
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (!dragMoved && Math.hypot(dx, dy) < 4) return;
        dragMoved = true;
        const nextPos = { left: origLeft + dx, top: origTop + dy };
        applyHudPosition(nextPos);
      };

      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        hudDragging = false;
        if (dragMoved) {
          const r = el.getBoundingClientRect();
          hudPos = { left: Math.round(r.left), top: Math.round(r.top) };
          try { chrome.storage?.local?.set({ v5HudPos: hudPos }); } catch {}
        }
      };

      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });

    headerEl?.addEventListener("click", (e) => {
      if (e.target === remindBtn || e.target === toggleBtn) return;
      if (dragMoved) { dragMoved = false; return; }
      hudCollapsed = !hudCollapsed;
      applyCollapse();
    });

    toggleBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      hudCollapsed = !hudCollapsed;
      applyCollapse();
    });

    window.addEventListener("resize", () => {
      if (hudPos) applyHudPosition(hudPos);
    });

    remindBtn?.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (isRunning || isAttaching) { logBg('info', '현재 탭 작업 완료 후 리마인드를 전송하세요.'); return; }
      isAttaching = true;
      const prevText = remindBtn.textContent;
      remindBtn.disabled = true;
      remindBtn.textContent = "동기화중";
      try {
        const { text: manualText, source } = await resolveManualText(AGENT_VERSION);
        if (!manualText) {
          logBg("error", "사용 가능한 매뉴얼이 없습니다.");
          return;
        }
        remindBtn.textContent = "전송중";
        const prevArmed = conversationArmed;
        conversationArmed = true;
        const res = await sendToPrompt(manualText, { allowSelfHeal: true });
        if (res?.ok) {
          logBg("ok", `${source} 매뉴얼 주입 완료`);
        } else {
          if (!res?.uncertain) conversationArmed = prevArmed;
          logBg("error", `매뉴얼 주입 실패: ${res?.error || "오류"}`);
        }
      } catch (err) {
        logBg("error", `매뉴얼 주입 오류: ${err?.message || err}`);
      } finally {
        isAttaching = false;
        remindBtn.disabled = false;
        remindBtn.textContent = prevText;
      }
    });

    applyCollapse();
    return el;
  }

  function renderHudBridge() {
    const el = ensureStatusHud();
    if (!el) return;
    const dot = el.querySelector("#gnfl-hud-conn-dot");
    const meta = el.querySelector("#gnfl-hud-meta");
    const b = hudBridge || {};
    if (b.online) {
      if (dot) dot.style.color = "#4ade80";
      const slotTxt = b.slot && b.slot !== "-" ? `${b.slot}` : "online";
      const portTxt = b.workerPort ? `:${b.workerPort}` : "";
      const pidTxt = b.workerPid ? ` (PID ${b.workerPid})` : "";
      if (meta) meta.textContent = `● 연결됨 · ${slotTxt}${portTxt}${pidTxt}`;
    } else {
      if (dot) dot.style.color = "#f87171";
      if (meta) meta.textContent = `✕ 끊김 (${b.error || "오프라인"})`;
    }
  }

  function renderHudLogs() {
    const el = ensureStatusHud();
    if (!el) return;
    const logBox = el.querySelector("#gnfl-hud-logs");
    const cntEl = el.querySelector("#gnfl-hud-log-count");
    if (!logBox) return;
    const recent = Array.isArray(hudLogs) ? hudLogs.slice(-15) : [];
    if (cntEl) cntEl.textContent = `${recent.length}건`;
    if (recent.length === 0) {
      logBox.innerHTML = `<div style="color:#64748b;">대기 중 — 실행 로그가 여기에 실시간 표시됩니다.</div>`;
      return;
    }
    logBox.innerHTML = recent.map((item) => {
      const lvl = String(item?.level || "info");
      let c = "#cbd5e1";
      let badge = "•";
      if (lvl === "error") { c = "#fca5a5"; badge = "✕"; }
      else if (lvl === "warn") { c = "#fcd34d"; badge = "!"; }
      else if (lvl === "ok" || lvl === "done") { c = "#86efac"; badge = "✓"; }
      return `<div style="color:${c};margin-bottom:2px;word-break:break-word;">` +
        `<span style="color:#64748b;">[${escapeHtml(item?.ts || "")}]</span> ` +
        `<span>${badge} ${escapeHtml(item?.msg || "")}</span>` +
        `</div>`;
    }).join("");
    logBox.scrollTop = logBox.scrollHeight;
  }

  function renderStatusHud(st) {
    hudState = st;
    const el = ensureStatusHud();
    if (!el) return;
    if (hudTickTimer) { clearInterval(hudTickTimer); hudTickTimer = null; }

    const lblEl = el.querySelector("#gnfl-hud-exec-label");
    const timeEl = el.querySelector("#gnfl-hud-exec-time");
    const detEl = el.querySelector("#gnfl-hud-exec-detail");
    const errEl = el.querySelector("#gnfl-hud-exec-err");

    const updateText = () => {
      const s = hudState || { status: "idle", label: "대기중" };
      const elapsed = s.startedAt ? ((Date.now() - s.startedAt) / 1000).toFixed(1) + "s" : "";
      let dot = "●";
      let border = hudBridge?.online === false ? "rgba(239,68,68,0.75)" : "rgba(56,189,248,0.45)";
      let accent = "#94a3b8";

      if (!v5Enabled) {
        dot = "⏸"; accent = "#fbbf24"; border = "rgba(251,191,36,0.55)";
      } else if (isAttaching) {
        dot = "📎"; accent = "#c084fc"; border = "rgba(192,132,252,0.65)";
      } else if (s.status === "running" || isRunning) {
        dot = "⟳"; accent = "#38bdf8"; border = "rgba(56,189,248,0.85)";
      } else if (s.status === "done") {
        dot = "✓"; accent = "#4ade80"; border = "rgba(34,197,94,0.65)";
      } else if (s.status === "error") {
        dot = "✕"; accent = "#f87171"; border = "rgba(239,68,68,0.8)";
      }

      el.style.borderColor = border;
      let mainLabel = s.label || "대기중";
      if (!v5Enabled) mainLabel = "일시정지됨 (확장 비활성)";
      else if (isAttaching && s.status !== "running") mainLabel = "캡처/파일 자동 첨부 중...";
      else if (isRunning && s.status !== "running") mainLabel = "AI 지시 파싱 및 브릿지 전달 중...";

      if (lblEl) {
        lblEl.style.color = accent;
        lblEl.textContent = `${dot} ${mainLabel}`;
      }
      if (timeEl) {
        timeEl.textContent = elapsed || s.ts || "";
      }
      if (detEl) {
        if (s.detail) {
          detEl.style.display = "block";
          detEl.textContent = `↳ ${s.detail}`;
        } else {
          detEl.style.display = "none";
        }
      }
      if (errEl) {
        if (s.status === "error" && s.lastError) {
          errEl.style.display = "block";
          errEl.textContent = `오류: ${s.lastError}`;
        } else {
          errEl.style.display = "none";
        }
      }
    };

    updateText();
    if (st?.status === "running" || isRunning || isAttaching) {
      hudTickTimer = setInterval(updateText, 200);
    }
  }

  function pollHudBridgeStatus() {
    if (!isContextValid()) return;
    try {
      chrome.runtime.sendMessage({ type: "V5_STATUS" }, (res) => {
        if (chrome.runtime.lastError) return;
        if (res && typeof res === "object") {
          hudBridge = {
            online: Boolean(res.ok),
            version: res.version || AGENT_VERSION,
            slot: res.slot || "-",
            workerPort: res.workerPort || 0,
            workerPid: res.workerPid || 0,
            supervisorPort: res.supervisorPort || 19074,
            error: res.error || "",
            ts: new Date().toTimeString().slice(0, 8),
          };
          renderHudBridge();
          renderStatusHud(hudState);
        }
      });
    } catch {}
  }

  try {
    chrome.storage?.local?.get(["v5ExecState", "v5BridgeState", "v5Logs", "v5HudCollapsed", "v5HudPos"], (r) => {
      if (typeof r?.v5HudCollapsed === "boolean") hudCollapsed = r.v5HudCollapsed;
      if (r?.v5HudPos && typeof r.v5HudPos.left === "number") hudPos = r.v5HudPos;
      if (r?.v5BridgeState) hudBridge = r.v5BridgeState;
      if (Array.isArray(r?.v5Logs)) hudLogs = r.v5Logs;
      ensureStatusHud();
      renderHudBridge();
      renderHudLogs();
      renderStatusHud(r?.v5ExecState || { status: "idle", label: "대기중" });
    });
    chrome.storage?.onChanged?.addListener((ch, area) => {
      if (area !== "local") return;
      if (ch.v5ExecState) renderStatusHud(ch.v5ExecState.newValue);
      if (ch.v5BridgeState) { hudBridge = ch.v5BridgeState.newValue; renderHudBridge(); renderStatusHud(hudState); }
      if (ch.v5Logs) { hudLogs = ch.v5Logs.newValue || []; renderHudLogs(); }
      if (ch.v5HudCollapsed && typeof ch.v5HudCollapsed.newValue === "boolean") {
        hudCollapsed = ch.v5HudCollapsed.newValue;
        if (hudEl) {
          const bodyEl = hudEl.querySelector("#gnfl-hud-body");
          const toggleBtn = hudEl.querySelector("#gnfl-hud-toggle");
          const clearBtn = hudEl.querySelector("#gnfl-hud-clear");
          if (bodyEl) bodyEl.style.display = hudCollapsed ? "none" : "block";
          hudEl.style.width = hudCollapsed ? "195px" : "230px";
          if (toggleBtn) toggleBtn.textContent = hudCollapsed ? "□" : "－";
          if (clearBtn) clearBtn.style.display = hudCollapsed ? "none" : "inline-block";
        }
      }
      if (ch.v5HudPos && ch.v5HudPos.newValue && hudEl && !hudDragging) {
        hudPos = ch.v5HudPos.newValue;
        hudEl.style.right = "auto";
        hudEl.style.bottom = "auto";
        hudEl.style.left = hudPos.left + "px";
        hudEl.style.top = hudPos.top + "px";
      }
    });
    setTimeout(() => { ensureStatusHud(); pollHudBridgeStatus(); }, 600);
    hudStatusTimer = setInterval(pollHudBridgeStatus, 2500);
  } catch {}

  // MutationObserver + setInterval 하이브리드 감지 (응답 종료 직후 반응 속도 향상 + 누락 방지)
  try {
    const mo = new MutationObserver(() => {
      if (mutationDebounce || isRunning || isAttaching) return;
      mutationDebounce = setTimeout(() => {
        mutationDebounce = null;
        tick();
      }, 900);
    });
    if (document.body) {
      mo.observe(document.body, { childList: true, subtree: true });
    }
  } catch {}

  document.addEventListener?.('keydown', event => {
    const isEnter = event.key === 'Enter' || event.code === 'Enter' || event.keyCode === 13 || (event.key === 'Process' && event.code === 'Enter');
    if (!event.isTrusted || !isEnter || event.shiftKey) return;
    const composer = findComposer();
    if (composer && (event.target === composer || composer.contains(event.target))) conversationArmed = true;
  }, true);
  const armOnSendPointer = event => {
    if (!event.isTrusted) return;
    const composer = findComposer();
    const button = findSendButton(composer);
    if (button && (event.target === button || button.contains(event.target))) {
      conversationArmed = true;
      return;
    }
    const form = composer?.closest?.("form");
    const clickedBtn = event.target?.closest?.("button");
    if (form && clickedBtn && form.contains(clickedBtn) && !isBlockedButton(clickedBtn)) {
      conversationArmed = true;
    }
  };
  document.addEventListener?.('pointerdown', armOnSendPointer, true);
  document.addEventListener?.('click', armOnSendPointer, true);
  document.addEventListener?.('submit', event => {
    const composer = findComposer();
    if (composer && event.target?.contains?.(composer)) conversationArmed = true;
  }, true);
  const initialResponse = getLastAssistantText();
  baselineUserCount = getUserMessageNodes().length;
  baselineAssistantCount = getAssistantMessageCount();
  let baselineReady = false;
  Promise.resolve(initialResponse.text ? responseFingerprint(initialResponse.text) : '').then(hash => {
    lastProcessedHash = hash; initializedHash = true; baselineReady = true;
  });
  tickTimer = setInterval(tick, 1400);

  pollTimer = setInterval(() => {
    if (cleanupIfInvalid()) return;
    if (isAttaching) return;
    chrome.runtime.sendMessage({ type: "V5_POLL_CAPTURE" }).catch(() => {});
  }, 2500);
})();
