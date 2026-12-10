(() => {
  const RUNTIME_ID = chrome?.runtime?.id || "";
  if (window.__GNFL_V4_RUNTIME_ID === RUNTIME_ID && window.__GNFL_V4_ACTIVE) return;
  window.__GNFL_V4_RUNTIME_ID = RUNTIME_ID;
  window.__GNFL_V4_ACTIVE = true;

  const AGENT_VERSION = (typeof chrome !== "undefined" && chrome.runtime?.getManifest?.()?.version) || "";
  const DONE_HASH_STORAGE_KEY = "__GNFL_V4_DONE_HASHES";

  let lastUrl = location.href;
  let lastProcessedHash = "";
  let pendingHash = "";
  let pendingTicks = 0;
  let initializedHash = false;
  let isRunning = false;
  let runningStartedAt = 0;
  let isAttaching = false;
  let attachingStartedAt = 0;
  let consecutiveCorrections = 0;
  let v4Enabled = true;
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
    window.__GNFL_V4_ACTIVE = false;
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    return true;
  }

  function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
  }

  function logBg(level, msg) {
    if (!isContextValid()) return;
    chrome.runtime.sendMessage({ type: "V4_LOG", level, msg: String(msg) }).catch(() => {});
  }

  function loadDoneHashes() {
    try {
      const raw = sessionStorage.getItem(DONE_HASH_STORAGE_KEY);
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
      sessionStorage.setItem(DONE_HASH_STORAGE_KEY, JSON.stringify(arr));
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
        if (msg.type === "V4_PING") {
          safeRespond({ ok: true, provider: getProvider(), version: AGENT_VERSION });
          return false;
        }
        if (msg.type === "V4_GET_SUBMIT_GEOMETRY") {
          const composer = findComposer();
          if (composer) composer.focus();
          safeRespond({ ok: true, ...getComposerAndSendGeometry(), composerTextLen: getComposerText(composer).length });
          return false;
        }
        if (msg.type === "V4_CHECK_SUBMITTED") {
          const composer = findComposer();
          const empty = getComposerText(composer).length === 0;
          safeRespond({ ok: true, submitted: isStreaming() || empty, empty, streaming: isStreaming() });
          return false;
        }
        if (msg.type === "V4_DOM_SUBMIT_ONLY") {
          tryDomSubmit(msg.text || "", 4500)
            .then(r => safeRespond(r || { ok: false, error: "Empty DOM submit response" }))
            .catch(e => safeRespond({ ok: false, error: e?.message || String(e) }));
          return true;
        }
        if (msg.type === "V4_FORCE_SCAN_EXEC") {
          (async () => {
            let targetRes = getLastAssistantText();
            let found = targetRes?.text ? findExecPayloadInResponse(targetRes.text, targetRes.codeBlocks) : null;
            if (!found) {
              const nodes = Array.from(document.querySelectorAll('model-response, [data-message-author-role="assistant"], .model-response-text'));
              for (let i = nodes.length - 1; i >= Math.max(0, nodes.length - 8); i--) {
                const el = nodes[i];
                const t = (el.innerText || el.textContent || '').trim();
                if (!t) continue;
                const cbs = Array.from(el.querySelectorAll('pre, code')).map(c => (c.innerText || c.textContent || '').trim()).filter(Boolean);
                const cand = findExecPayloadInResponse(t, cbs);
                if (cand) {
                  targetRes = { text: t, codeBlocks: cbs, source: 'recent-assistant' };
                  found = cand;
                  break;
                }
              }
            }
            const { text, source } = targetRes || {};
            if (!text || !found) {
              return safeRespond({
                ok: false,
                error: `최근 AI 응답(${source || 'none'})에서 실행 가능한 JSON 명령을 찾지 못했습니다.`
              });
            }
            const hash = `${text.length}:${text.slice(0, 80)}:${text.slice(-80)}`;
            const actionsHash = found?.payload?.actions ? ('actions:' + JSON.stringify(found.payload.actions)) : '';
            const doneSet = loadDoneHashes();
            if (!msg.forceRepeat && (lastProcessedHash === hash || doneSet.has(hash) || (actionsHash && doneSet.has(actionsHash)))) {
              const actionsList = Array.isArray(found?.payload?.actions) ? found.payload.actions.map(a => a?.action || 'unknown').join(', ') : 'unknown';
              return safeRespond({
                ok: false,
                alreadyExecuted: true,
                summary: `${found?.payload?.actions?.length || 0}개 액션 (${actionsList})`,
                error: '이미 실행 완료된 마지막 JSON 명령입니다.'
              });
            }
            lastProcessedHash = hash;
            const r = await executeFoundPayload(found, hash);
            safeRespond(r || { ok: false, error: "실행 응답이 비어 있습니다." });
          })().catch(e => safeRespond({ ok: false, error: e?.message || String(e) }));
          return true;
        }
        if (msg.type === "V4_ORGANIZE_MEMORY") {
          (async () => {
            let manualText = "";
            const remote = await chrome.runtime.sendMessage({ type: "V4_FETCH_MEMORY_MANUAL" }).catch(() => null);
            if (remote?.ok && remote.text) {
              manualText = remote.text;
            } else {
              manualText = String(window.GNFL_V4_MEMORY_MANUAL || "");
            }
            const treeRes = await chrome.runtime.sendMessage({ type: "V4_FETCH_MEMORY_TREE" }).catch(() => null);
            const treeMd = (treeRes?.ok && treeRes.markdown) ? `\n\n---\n${treeRes.markdown}\n---` : "";
            const promptMsg = `${manualText}${treeMd}\n\n[요청] 위 매뉴얼 규약과 현재 기억저장소 트리 목차를 대조하여, 이번 대화에서 재사용 가치가 있는 핵심 지식만 ADD / UPDATE / DELETE / NOOP 연산으로 정리해 manage_memories JSON 코드 블록만 출력해 주세요.`;
            const r = await sendToPrompt(promptMsg, { allowSelfHeal: true });
            safeRespond(r || { ok: false, error: "기억정리 프롬프트 전송 응답 없음" });
          })().catch(e => safeRespond({ ok: false, error: e?.message || String(e) }));
          return true;
        }
        if (msg.type === "V4_SEND_MANUAL") {
          resolveManualText(AGENT_VERSION).then(m => sendToPrompt(m.text, { allowSelfHeal: true }))
            .then(r => safeRespond(r || { ok: false, error: "매뉴얼 전송 응답 없음" }))
            .catch(e => safeRespond({ ok: false, error: e?.message || String(e) }));
          return true;
        }
        if (msg.type === "V4_ATTACH_IMAGE") {
          attachImageAndSend(msg.dataUrl, msg.prompt)
            .then(r => safeRespond(r || { ok: false, error: "이미지 첨부 응답 없음" }))
            .catch(e => safeRespond({ ok: false, error: e?.message || String(e) }));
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
    chrome.storage.local.get(["v4Enabled", "v4AntiHallucination"], (r) => {
      if (chrome.runtime.lastError || !r) return;
      if (typeof r.v4Enabled === "boolean") v4Enabled = r.v4Enabled;
      if (typeof r.v4AntiHallucination === "boolean") antiHallucination = r.v4AntiHallucination;
    });
    chrome.storage.onChanged.addListener((ch) => {
      if (ch.v4Enabled) v4Enabled = !!ch.v4Enabled.newValue;
      if (ch.v4AntiHallucination) antiHallucination = !!ch.v4AntiHallucination.newValue;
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
      composer?.closest("form"),
      composer?.closest('[data-testid*="composer"], [class*="composer"]'),
      composer?.parentElement?.parentElement?.parentElement
    ].filter(Boolean);
    for (const root of roots) {
      const m = Array.from(root.querySelectorAll("button")).find(b => {
        if (!isVisible(b) || isButtonDisabled(b) || isBlockedButton(b)) return false;
        const info = `${b.getAttribute("aria-label") || ""} ${b.getAttribute("title") || ""} ${b.getAttribute("data-testid") || ""}`.toLowerCase();
        return b.type === "submit" || info.includes("send") || info.includes("submit") || info.includes("보내기") || info.includes("전송");
      });
      if (m) return m;
    }
    return null;
  }

  function getComposerAndSendGeometry() {
    const composer = findComposer();
    const btn = composer ? findSendButton(composer) : null;
    const cRect = composer ? composer.getBoundingClientRect() : null;
    const bRect = btn ? btn.getBoundingClientRect() : null;
    return {
      hasComposer: Boolean(composer),
      composerCenter: cRect ? { x: Math.round(cRect.left + cRect.width / 2), y: Math.round(cRect.top + cRect.height / 2) } : null,
      sendButtonCenter: bRect ? { x: Math.round(bRect.left + bRect.width / 2), y: Math.round(bRect.top + bRect.height / 2) } : null
    };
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

  function hasUploadSpinner(composer) {
    const scope = composer?.closest("form") || composer?.parentElement?.parentElement?.parentElement;
    if (!scope) return false;
    const spinners = scope.querySelectorAll('[role="progressbar"], .animate-spin, svg.animate-spin, [data-testid*="uploading"], [aria-label*="Uploading"], [aria-label*="업로드 중"]');
    for (const s of spinners) {
      if (isVisible(s)) return true;
    }
    return false;
  }

  async function waitAndClickSend(composer, { maxWaitMs = 8000 } = {}) {
    const deadline = Date.now() + maxWaitMs;
    let clickedTimes = 0;

    while (Date.now() < deadline) {
      const activeComposer = findComposer() || composer;
      if (!activeComposer) return { ok: false, error: "전송 대기 중 AI 입력창이 사라졌습니다." };

      if (hasUploadSpinner(activeComposer)) {
        await sleep(250);
        continue;
      }

      const btn = findSendButton(activeComposer);
      if (btn) {
        btn.click();
        clickedTimes++;
        await sleep(350);
        const curComposer = findComposer() || activeComposer;
        if (isStreaming() || getComposerText(curComposer).length === 0) {
          return { ok: true, via: "button" };
        }
      }
      await sleep(220);
    }

    const finalComposer = findComposer() || composer;
    if (finalComposer && !hasUploadSpinner(finalComposer) && getComposerText(finalComposer).length > 0) {
      finalComposer.focus();
      for (const type of ["keydown", "keypress", "keyup"]) {
        finalComposer.dispatchEvent(new KeyboardEvent(type, {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true
        }));
      }
      await sleep(400);
      if (isStreaming() || getComposerText(finalComposer).length === 0) {
        return { ok: true, via: "enter" };
      }
    }

    return { ok: false, error: "전송 버튼이 활성화되지 않았거나 전송에 실패했습니다." };
  }

  async function tryDomSubmit(text, maxWaitMs = 6000) {
    const composer = findComposer();
    if (!composer) return { ok: false, error: "AI 입력창을 찾지 못했습니다." };
    const trimmed = String(text || "").trim();
    const inserted = setComposerText(composer, text);
    if (!inserted && trimmed.length > 0) {
      return { ok: false, error: "AI 입력창에 텍스트 입력을 실패했습니다." };
    }
    await sleep(200);
    // ProseMirror 비동기 동기화 후에도 본문 전체가 유지되었는지 재검증 (헤더만 남고 본문 누락 방지)
    const curText = getComposerText(findComposer() || composer);
    if (trimmed.length > 0 && curText.length < Math.floor(trimmed.length * 0.8)) {
      return { ok: false, error: `입력창 본문 누락 감지 (기대 ${trimmed.length}자, 실제 ${curText.length}자)` };
    }
    if (trimmed.includes('"results"') && !curText.includes('"results"')) {
      return { ok: false, error: "입력창에서 실행 결과 JSON(results) 본문이 누락되었습니다." };
    }
    return await waitAndClickSend(composer, { maxWaitMs });
  }

  // 3단계 자가복구 제출: 1) DOM 직접 제출 → 2) 탭 활성화 후 DOM 재시도 → 3) background CDP 신뢰 입력/전송
  async function sendToPrompt(text, { allowSelfHeal = true } = {}) {
    const r1 = await tryDomSubmit(text, 5500);
    if (r1.ok) return r1;

    if (!allowSelfHeal || !isContextValid()) return r1;

    logBg("info", `🩺 결과 제출 1차 실패(${r1.error}) → 자동 복구 제출(탭 활성화 + CDP 폴백) 시도`);
    const healRes = await chrome.runtime.sendMessage({
      type: "V4_SELF_HEAL_SUBMIT",
      text: String(text ?? "")
    }).catch(e => ({ ok: false, error: e?.message || String(e) }));

    if (healRes?.ok) {
      logBg("ok", `🩺 결과 제출 자동 복구 성공 (${healRes.via || "self-heal"})`);
      return healRes;
    }

    logBg("error", `결과 제출 최종 실패 (미전송 결과 보관됨): ${healRes?.error || r1.error}`);
    return { ok: false, error: healRes?.error || r1.error };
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
      jsonStr = `${jsonStr.slice(0, 13200)}... [결과 길이 초과로 자동 축약됨]`;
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
    const ext = mime.includes("jpeg") || mime.includes("jpg") ? "jpg" : mime.includes("webp") ? "webp" : "png";
    return new File([bytes], `${baseName}_${Date.now()}.${ext}`, { type: mime });
  }

  function countAttachmentPreviews(composer) {
    const scope = composer?.closest("form") || composer?.closest('[class*="composer"]') || composer?.parentElement?.parentElement?.parentElement || document;
    const found = new Set();
    const selectors = [
      'img[src^="blob:"]',
      'img[src^="data:image"]',
      'img[src*="oaiusercontent"]',
      'img[alt*="Uploaded"]',
      'img[alt*="업로드"]',
      'img[alt*="preview"]',
      'img[alt*="미리보기"]',
      '[data-testid*="attachment"]',
      '[data-testid*="file-tile"]',
      '[data-testid*="image-preview"]',
      'button[aria-label*="Remove file"]',
      'button[aria-label*="Remove image"]',
      'button[aria-label*="Remove attachment"]',
      'button[aria-label*="파일 제거"]',
      'button[aria-label*="이미지 제거"]',
      'button[aria-label*="첨부 파일 제거"]',
      'button[aria-label*="파일 삭제"]',
      'uploader-file-preview',
      'img.preview-image',
      '.file-preview'
    ];
    for (const sel of selectors) {
      try {
        scope.querySelectorAll(sel).forEach(el => {
          if (isVisible(el)) found.add(el);
        });
      } catch {}
    }
    try {
      scope.querySelectorAll('[style*="background-image"], [style*="blob:"], [style*="data:image"]').forEach(el => {
        if (isVisible(el)) found.add(el);
      });
    } catch {}
    return found.size;
  }

  function findImageFileInput(composer, file) {
    const acceptsImage = (input) => {
      if (input.disabled) return false;
      const acc = (input.accept || "").toLowerCase().trim();
      if (!acc) return true;
      const parts = acc.split(",").map(s => s.trim()).filter(Boolean);
      return parts.some(p =>
        p === "image/*" ||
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

  async function waitForPreviewIncrease(composer, beforeCount, timeoutMs = 1400) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (countAttachmentPreviews(composer) > beforeCount || hasUploadSpinner(composer)) {
        return true;
      }
      await sleep(120);
    }
    return false;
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
    const beforePreviews = countAttachmentPreviews(composer);
    const isImageFile = String(file?.type || "").startsWith("image/");
    const strategies = (provider === "gemini" && isImageFile)
      ? [
          { name: "paste", fn: () => attachViaPaste(composer, file) },
          { name: "file-input", fn: () => attachViaFileInput(composer, file) },
          { name: "drop", fn: () => attachViaDrop(composer, file) }
        ]
      : [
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
      if (provider === "gemini" && strat.name === "paste") {
        await sleep(120);
        previewDetected = true;
        break;
      }
      previewDetected = await waitForPreviewIncrease(composer, beforePreviews, 1000);
      if (previewDetected) break;
    }
    if (!attachedVia) {
      return { ok: false, attachedVia: "", previewDetected: false, error: "이미지 첨부 경로(file input / paste)를 찾지 못했습니다." };
    }
    return { ok: true, attachedVia, previewDetected };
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

  async function attachImageAndSend(dataUrl, promptText) {
    if (isAttaching && Date.now() - attachingStartedAt > 40000) {
      isAttaching = false;
    }
    if (isAttaching) {
      return { ok: false, error: "이미 다른 캡처를 첨부하는 중입니다." };
    }
    isAttaching = true;
    attachingStartedAt = Date.now();
    try {
      const composer = await waitForComposerReady(3000);
      if (!composer) return { ok: false, error: "AI 입력창을 찾지 못했습니다. (AI 대화창이 열려 있는지 확인해 주세요)" };

      const file = dataUrlToFile(dataUrl, "capture");
      const att = await attachFileToComposer(composer, file);
      if (!att.ok) {
        return { ok: false, error: att.error };
      }

      await sleep(80);
      const curComposer = findComposer() || composer;
      if (promptText) {
        setComposerText(curComposer, promptText);
      }

      const sendRes = await waitAndClickSend(curComposer, { maxWaitMs: 15000 });
      if (!sendRes.ok) {
        return {
          ok: false,
          attachedVia: att.attachedVia,
          previewDetected: att.previewDetected,
          error: att.previewDetected
            ? `이미지는 첨부되었으나 자동 전송 실패: ${sendRes.error}`
            : `이미지 첨부 확인 불가 및 전송 실패: ${sendRes.error}`
        };
      }
      return { ok: true, attachedVia: att.attachedVia, previewDetected: att.previewDetected, submittedVia: sendRes.via };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    } finally {
      isAttaching = false;
    }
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

  function repairJsonString(raw) {
    let s = String(raw || "").trim();
    // 코드블록 헤더(json / 복사 등) 제거
    const firstBrace = s.indexOf("{");
    const lastBrace = s.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      s = s.slice(firstBrace, lastBrace + 1);
    }
    // 스마트 따옴표 정규화
    s = s.replace(/[\u201C\u201D]/g, '"').replace(/[\u2018\u2019]/g, "'");
    // 문자열 내부 안전 보정 (Windows 경로 백슬래시, 이스케이프 안 된 줄바꿈) + 문자열 외부 주석 제거
    let out = "";
    let inStr = false;
    let isWinPathStr = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (!inStr) {
        // 한 줄 주석(//) 제거
        if (ch === "/" && s[i + 1] === "/") {
          while (i < s.length && s[i] !== "\n") i++;
          continue;
        }
        // 블록 주석(/* ... */) 제거
        if (ch === "/" && s[i + 1] === "*") {
          i += 2;
          while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) i++;
          i++;
          continue;
        }
        if (ch === '"') {
          inStr = true;
          isWinPathStr = /^[A-Za-z]:\\/.test(s.slice(i + 1, i + 4));
        }
        out += ch;
      } else {
        if (ch === "\\") {
          const next = s[i + 1] || "";
          const afterNext = s[i + 2] || "";
          // Windows 경로 문자열("C:\bridge\test.txt") 내부의 \b, \f, \n, \r, \t 뒤에 경로 문자가 이어지면 백슬래시로 자동 보정
          if (isWinPathStr && ["b", "f", "n", "r", "t"].includes(next) && /[A-Za-z0-9_.-]/.test(afterNext)) {
            out += "\\\\";
            continue;
          }
          // 유효한 JSON 이스케이프(\", \\, \/, \b, \f, \n, \r, \t, \uXXXX)가 아니면 Windows 경로 백슬래시로 간주하여 자동 이스케이프
          if (['"', "\\", "/", "b", "f", "n", "r", "t"].includes(next)) {
            out += ch + next;
            i++;
          } else if (next === "u" && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) {
            out += s.slice(i, i + 6);
            i += 5;
          } else {
            out += "\\\\";
          }
          continue;
        }
        if (ch === "\n") { out += "\\n"; continue; }
        if (ch === "\r") { out += "\\r"; continue; }
        if (ch === "\t") { out += "\\t"; continue; }
        if (ch === '"') { inStr = false; isWinPathStr = false; }
        out += ch;
      }
    }
    // 후행 쉼표 제거: ,] 또는 ,}
    out = out.replace(/,\s*([}\]])/g, "$1");
    return out;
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

  function tryParseExecJson(raw) {
    const trimmed = String(raw || "").trim();
    if (!trimmed) return null;
    // 1차: 원본 그대로 파싱
    try {
      const norm = normalizeExecPayload(JSON.parse(trimmed));
      if (norm) return { payload: norm, repaired: false };
    } catch {}
    // 2차: 자동 보정 후 파싱
    try {
      const fixed = repairJsonString(trimmed);
      const norm = normalizeExecPayload(JSON.parse(fixed));
      if (norm) return { payload: norm, repaired: true };
    } catch {}
    return null;
  }

  function extractCleanCodeBlocks(container) {
    const blocks = [];
    const seen = new Set();
    const add = (txt) => {
      const t = String(txt || "").trim();
      if (t && !seen.has(t)) {
        seen.add(t);
        blocks.push(t);
      }
    };
    container.querySelectorAll("pre code, code-block code").forEach(c => add(c.innerText || c.textContent));
    container.querySelectorAll("pre, code-block").forEach(pre => {
      if (pre.querySelector("code")) return;
      add(pre.innerText || pre.textContent);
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
          const codeBlocks = extractCleanCodeBlocks(last);
          if (text || codeBlocks.length) {
            return { text, codeBlocks, source: sel };
          }
        }
      } catch {}
    }

    // 최종 폴백: AI 사이트 DOM 구조가 바뀌었을 때 main 내부 마지막 비-사용자 코드블록 스캔
    const main = document.querySelector('main, [role="main"], infinite-scroller') || document.body;
    const fallbackCodes = Array.from(main.querySelectorAll("pre code, code-block code, pre"))
      .filter(el => isVisible(el) && !isInsideUserOrComposer(el))
      .map(el => (el.innerText || el.textContent || "").trim())
      .filter(Boolean);
    if (fallbackCodes.length > 0) {
      const lastCode = fallbackCodes[fallbackCodes.length - 1];
      return { text: lastCode, codeBlocks: [lastCode], source: "fallback-code-scan" };
    }
    return { text: "", codeBlocks: [], source: "none" };
  }

  function findExecPayloadInResponse(text, codeBlocks) {
    // 1순위: 코드블록 역순 탐색 (원본 + 자동보정)
    for (let i = codeBlocks.length - 1; i >= 0; i--) {
      const raw = codeBlocks[i];
      if (!raw.includes("exec")) continue;
      const parsed = tryParseExecJson(raw);
      if (parsed) return { ...parsed, from: "code-block" };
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
    const p = getProvider();
    const sel = p === "gemini" ? "user-query"
      : p === "chatgpt" ? '[data-message-author-role="user"]'
      : '[data-testid="user-message"]';
    const userNodes = Array.from(document.querySelectorAll(sel)).filter(isVisible);
    if (!userNodes.length) return false;
    const lastUserText = (userNodes[userNodes.length - 1].innerText || "").trim();
    return /\[Browser Agent v[34]\.[0-9.]+ 실행 결과\]/.test(lastUserText);
  }

  function detectHallucination(text, codeBlocks) {
    if (!text || text.includes("브릿지 준비 완료")) return null;
    if (/(?:^|\n)\[Browser Agent v[34]\.[0-9.]+ 실행 결과\]\s*\n?\s*\{/.test(text)) {
      return "실행 결과 블록 날조";
    }
    for (const cb of codeBlocks) {
      if (cb.includes('"mode"') && cb.includes('"exec"')) {
        if (!tryParseExecJson(cb)) return "exec JSON 문법 오류";
      }
    }
    if (wasPrecededByExecResult()) return null;

    const fakeClaim = /(PowerShell|파일|코드|브릿지|스크립트).{0,25}(실행했|수정했|적용했|생성했|저장했|완료했)/;
    if (fakeClaim.test(text) && !text.includes("확인해 주세요") && !text.includes("예시") && !text.includes("탐지")) {
      return "JSON exec 없이 실행/수정 완료 주장";
    }
    return null;
  }

  async function executeFoundPayload(found, hash) {
    consecutiveCorrections = 0;
    isRunning = true;
    runningStartedAt = Date.now();
    try {
      if (!isContextValid()) return { ok: false, error: "확장 컨텍스트 만료" };
      if (found.repaired || found.from === "raw-text-recovery") {
        logBg("info", `🩺 JSON 명령 자동 복구 감지 (${found.from}${found.repaired ? ", 문법 자동보정" : ""})`);
      }
      const batchId = `exec_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      let res = await chrome.runtime.sendMessage({ type: "V4_EXEC", batchId, actions: found.payload.actions });
      if (!res || typeof res !== "object" || !Array.isArray(res.results)) {
        // 채널이 끊겨 빈 응답을 받았을 경우 동일 batchId의 저장된 최신 배치 결과 복구 시도
        for (let w = 0; w < 4; w++) {
          const stored = await chrome.storage.local.get("v4LastExecResponse").catch(() => ({}));
          const candidate = stored?.v4LastExecResponse;
          if (candidate && candidate.batchId === batchId && Array.isArray(candidate.results)) {
            res = candidate;
            break;
          }
          await sleep(300);
        }
      }
      const attachments = Array.isArray(res?.attachments) ? res.attachments : [];
      const cleanRes = (res && typeof res === "object") ? { ...res } : res;
      if (cleanRes && typeof cleanRes === "object") delete cleanRes.attachments;

      // exec 배치에 캡처 이미지(capture_screen / capture_tab)가 포함된 경우
      // 텍스트 JSON만 보내지 않고 실제 이미지 파일을 ChatGPT/Gemini/Claude 입력창에 함께 첨부하여 전송
      if (attachments.length > 0) {
        if (document.hidden) {
          await chrome.runtime.sendMessage({ type: "V4_FOCUS_SENDER_TAB" }).catch(() => {});
          await sleep(250);
        }
        const composer = await waitForComposerReady(3500);
        let attachedCount = 0;
        let anyPreview = false;

        if (composer) {
          logBg("info", `📎 캡처 이미지 ${attachments.length}건을 AI 입력창에 파일로 첨부 중...`);
          for (const item of attachments) {
            const stepEntry = Array.isArray(cleanRes?.results)
              ? cleanRes.results.find(r => r.step === item.step)
              : null;
            try {
              const nameBase = item.fileName
                ? String(item.fileName).replace(/\.[^.]+$/, "")
                : (item.action === "capture_tab"
                  ? `tab_${item.tabId || "active"}`
                  : `screen_mon${item.monitor ?? 1}`);
              const file = dataUrlToFile(item.dataUrl, nameBase);
              const att = await attachFileToComposer(findComposer() || composer, file);
              if (att.ok) {
                attachedCount++;
                if (att.previewDetected) anyPreview = true;
                if (stepEntry?.result) {
                  stepEntry.result.imageAttached = true;
                  stepEntry.result.attachedVia = att.attachedVia;
                  stepEntry.result.previewDetected = att.previewDetected;
                  delete stepEntry.result.imageQueuedForAttach;
                }
              } else if (stepEntry?.result) {
                stepEntry.result.imageAttached = false;
                stepEntry.result.attachError = att.error;
              }
            } catch (attErr) {
              if (stepEntry?.result) {
                stepEntry.result.imageAttached = false;
                stepEntry.result.attachError = attErr?.message || String(attErr);
              }
            }
          }
        } else {
          logBg("error", "캡처 이미지 첨부 실패: AI 입력창을 찾지 못했습니다.");
        }

        const out = formatExecResult(cleanRes);
        logBg("info", `결과+이미지 제출 준비 (첨부 ${attachedCount}/${attachments.length}건, ${out.length}자)`);
        chrome.storage.local.set({ v4LastResultText: out }).catch?.(() => {});

        await sleep(300);
        const curComposer = findComposer() || composer;
        let subRes = { ok: false, error: "AI 입력창을 찾지 못했습니다." };
        if (curComposer) {
          setComposerText(curComposer, out);
          await sleep(200);
          // 이미지 업로드 스피너 종료 및 전송 버튼 활성화까지 최대 15초 대기
          subRes = await waitAndClickSend(curComposer, { maxWaitMs: 15000 });
          if (!subRes.ok && anyPreview) {
            logBg("info", "🩺 이미지는 첨부됨 → CDP 신뢰 전송 버튼 클릭 폴백 시도");
            subRes = await chrome.runtime.sendMessage({
              type: "V4_SELF_HEAL_SUBMIT",
              text: out,
              clickOnly: true
            }).catch(e => ({ ok: false, error: e?.message || String(e) }));
          } else if (!subRes.ok) {
            subRes = await sendToPrompt(out, { allowSelfHeal: true });
          }
        }

        if (subRes?.ok) {
          logBg("ok", `📎 캡처 이미지 ${attachedCount}건 + 실행 결과 전송 완료`);
        } else {
          logBg("error", `캡처+결과 전송 실패: ${subRes?.error || "알 수 없는 오류"}`);
        }
        if (hash) saveDoneHash(hash);
    try {
      if (found?.payload?.actions) saveDoneHash('actions:' + JSON.stringify(found.payload.actions));
    } catch {}
        return { ok: Boolean(subRes?.ok), attachedCount, execRes: cleanRes, submitRes: subRes };
      }

      const out = formatExecResult(cleanRes);
      logBg("info", `결과 제출 준비 (${out.length}자, results=${Array.isArray(cleanRes?.results) ? cleanRes.results.length : 0}건)`);
      // 미전송 결과 안전 보관
      chrome.storage.local.set({ v4LastResultText: out }).catch?.(() => {});
      const subRes = await sendToPrompt(out, { allowSelfHeal: true });
      if (hash) saveDoneHash(hash);
      try {
        if (found?.payload?.actions) saveDoneHash('actions:' + JSON.stringify(found.payload.actions));
      } catch {}
      return { ok: Boolean(subRes?.ok), execRes: cleanRes, submitRes: subRes };
    } catch (e) {
      const err = e?.message || String(e);
      logBg("error", `실행/결과 제출 오류: ${err}`);
      return { ok: false, error: err };
    } finally {
      isRunning = false;
    }
  }

  async function tick() {
    if (cleanupIfInvalid()) return;

    // 멈춘 락 자가복구 워치독
    if (isRunning && Date.now() - runningStartedAt > 150000) {
      isRunning = false;
      logBg("info", "🩺 실행 락 타임아웃 감지 → 자동 해제 완료");
    }
    if (isAttaching && Date.now() - attachingStartedAt > 40000) {
      isAttaching = false;
      logBg("info", "🩺 첨부 락 타임아웃 감지 → 자동 해제 완료");
    }

    // SPA 대화 전환 감지 (ChatGPT/Gemini에서 다른 대화 클릭 시 이전 명령 오실행 방지)
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      initializedHash = false;
      pendingHash = "";
      pendingTicks = 0;
      consecutiveCorrections = 0;
    }

    if (!v4Enabled || isRunning || isAttaching || isStreaming()) return;

    const { text, codeBlocks } = getLastAssistantText();
    if (!text) return;
    const hash = `${text.length}:${text.slice(0, 80)}:${text.slice(-80)}`;

    if (!initializedHash) {
      initializedHash = true;
      lastProcessedHash = hash;
      return;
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

    const found = findExecPayloadInResponse(text, codeBlocks);
    lastProcessedHash = hash;
    pendingHash = "";
    pendingTicks = 0;

    if (found) {
      const doneSet = loadDoneHashes();
      if (doneSet.has(hash)) return;
      await executeFoundPayload(found, hash);
      return;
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
          await sendToPrompt(window.GNFL_V4_CORRECTION(reason), { allowSelfHeal: true });
        } catch {}
        finally {
          isRunning = false;
        }
      }
    }
  }

  // 상시 표시형 실시간 브릿지 상태 및 작업 로그 콘솔 패널
  let hudEl = null;
  let hudTickTimer = null;
  let hudStatusTimer = null;
  let hudState = null;
  let hudBridge = { online: true, version: AGENT_VERSION, slot: "-", workerPort: 0, workerPid: 0, supervisorPort: 18974, error: "", ts: "" };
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
    el.id = "gnfl-v4-live-hud";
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
      try { chrome.storage?.local?.set({ v4HudCollapsed: hudCollapsed }); } catch {}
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
          try { chrome.storage?.local?.set({ v4HudPos: hudPos }); } catch {}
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

    async function resolveManualText(targetVersion = AGENT_VERSION) {
      try {
        if (isContextValid()) {
          const remote = await chrome.runtime.sendMessage({ type: "V4_FETCH_MANUAL", version: targetVersion });
          if (remote?.ok && remote.text) {
            return { text: remote.text, source: remote.source || `GitHub(v${targetVersion})` };
          }
        }
      } catch {}
      return { text: window.GNFL_V4_MANUAL || "", source: `로컬내장(v${targetVersion})` };
    }

    remindBtn?.addEventListener("click", async (e) => {
      e.stopPropagation();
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
        const res = await sendToPrompt(manualText, { allowSelfHeal: true });
        if (res?.ok) {
          logBg("ok", `${source} 매뉴얼 주입 완료`);
        } else {
          logBg("error", `매뉴얼 주입 실패: ${res?.error || "오류"}`);
        }
      } catch (err) {
        logBg("error", `매뉴얼 주입 오류: ${err?.message || err}`);
      } finally {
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

      if (!v4Enabled) {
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
      if (!v4Enabled) mainLabel = "일시정지됨 (확장 비활성)";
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
      chrome.runtime.sendMessage({ type: "V4_STATUS" }, (res) => {
        if (chrome.runtime.lastError) return;
        if (res && typeof res === "object") {
          hudBridge = {
            online: Boolean(res.ok),
            version: res.version || AGENT_VERSION,
            slot: res.slot || "-",
            workerPort: res.workerPort || 0,
            workerPid: res.workerPid || 0,
            supervisorPort: res.supervisorPort || 18974,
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
    chrome.storage?.local?.get(["v4ExecState", "v4BridgeState", "v4Logs", "v4HudCollapsed", "v4HudPos"], (r) => {
      if (typeof r?.v4HudCollapsed === "boolean") hudCollapsed = r.v4HudCollapsed;
      if (r?.v4HudPos && typeof r.v4HudPos.left === "number") hudPos = r.v4HudPos;
      if (r?.v4BridgeState) hudBridge = r.v4BridgeState;
      if (Array.isArray(r?.v4Logs)) hudLogs = r.v4Logs;
      ensureStatusHud();
      renderHudBridge();
      renderHudLogs();
      renderStatusHud(r?.v4ExecState || { status: "idle", label: "대기중" });
    });
    chrome.storage?.onChanged?.addListener((ch, area) => {
      if (area !== "local") return;
      if (ch.v4ExecState) renderStatusHud(ch.v4ExecState.newValue);
      if (ch.v4BridgeState) { hudBridge = ch.v4BridgeState.newValue; renderHudBridge(); renderStatusHud(hudState); }
      if (ch.v4Logs) { hudLogs = ch.v4Logs.newValue || []; renderHudLogs(); }
      if (ch.v4HudCollapsed && typeof ch.v4HudCollapsed.newValue === "boolean") {
        hudCollapsed = ch.v4HudCollapsed.newValue;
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
      if (ch.v4HudPos && ch.v4HudPos.newValue && hudEl && !hudDragging) {
        hudPos = ch.v4HudPos.newValue;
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

  tickTimer = setInterval(tick, 1400);

  pollTimer = setInterval(() => {
    if (cleanupIfInvalid()) return;
    if (isAttaching) return;
    chrome.runtime.sendMessage({ type: "V4_POLL_CAPTURE" }).catch(() => {});
  }, 2500);
})();

