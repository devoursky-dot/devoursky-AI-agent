const DEFAULT_PORT = 18974;
const SERVICE_ID = "gnflhs-bridge-v4";
const DOCTOR_HOST = "com.gnflhs.bridge_v4_doctor";
const AGENT_VERSION = "4.6.5";
const AI_HOSTS = ["gemini.google.com", "chatgpt.com", "chat.openai.com", "claude.ai"];
const BROWSER_ACTIONS = new Set([
  "list_tabs", "open_tab", "switch_tab", "close_tab", "navigate",
  "dom_snapshot", "dom_click", "dom_input", "dom_scroll",
  "ax_tree", "cdp_click", "cdp_type", "eval_js", "capture_tab"
]);

chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});
updateActionBadge("idle", "대기중");

let cachedPort = DEFAULT_PORT;
let doctorPromise = null;
let lastAutoHealTs = 0;
let consecutiveStatusFails = 0;

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function nowTime() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function sanitizePayload(value, depth = 0, seen = new WeakSet()) {
  if (value === undefined) return null;
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function" || typeof value === "symbol") return String(value);
  if (depth > 10) return "[MaxDepth]";
  if (typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    if (Array.isArray(value)) {
      return value.map(item => sanitizePayload(item, depth + 1, seen));
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizePayload(v, depth + 1, seen);
    }
    return out;
  }
  return String(value);
}

function isScriptableUrl(url = "") {
  if (!url) return false;
  if (/^(chrome|edge|chrome-extension|moz-extension|devtools|view-source):/i.test(url)) return false;
  if (/^https?:\/\/chromewebstore\.google\.com\//i.test(url)) return false;
  if (/^about:/i.test(url) && url !== "about:blank") return false;
  return true;
}

const GITHUB_MANUAL_BASE = "[https://raw.githubusercontent.com/devoursky-dot/gnfl-hub/main/manuals](https://raw.githubusercontent.com/devoursky-dot/gnfl-hub/main/manuals)";

async function fetchRemoteManual(targetVersion = AGENT_VERSION) {
  const ver = String(targetVersion || AGENT_VERSION).replace(/^v/i, "").trim();
  const candidates = [
    { tag: `v${ver}`, url: `${GITHUB_MANUAL_BASE}/v${encodeURIComponent(ver)}.md` },
    { tag: "latest", url: `${GITHUB_MANUAL_BASE}/latest.md` }
  ];
  for (const item of candidates) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      const res = await fetch(`${item.url}?t=${Date.now()}`, { cache: "no-store", signal: ctrl.signal });
      clearTimeout(timer);
      if (res.ok) {
        const text = (await res.text()).trim();
        if (text && text.includes("GNFLHS Bridge")) {
          try {
            const { v4RemoteManualCache = {} } = await chrome.storage.local.get("v4RemoteManualCache");
            v4RemoteManualCache[ver] = { text, source: `GitHub(${item.tag})`, updatedAt: Date.now() };
            await chrome.storage.local.set({ v4RemoteManualCache });
          } catch {}
          return { ok: true, text, source: `GitHub(${item.tag})`, version: ver };
        }
      }
    } catch {}
  }
  try {
    const { v4RemoteManualCache = {} } = await chrome.storage.local.get("v4RemoteManualCache");
    if (v4RemoteManualCache[ver]?.text) {
      return { ok: true, text: v4RemoteManualCache[ver].text, source: `캐시(v${ver})`, version: ver };
    }
  } catch {}
  return { ok: false, error: "원격/캐시 매뉴얼 없음", version: ver };
}

async function appendLog(level, msg) {
  try {
    const { v4Logs = [] } = await chrome.storage.local.get("v4Logs");
    v4Logs.push({ ts: nowTime(), level, msg: String(msg) });
    if (v4Logs.length > 15) v4Logs.splice(0, v4Logs.length - 15);
    await chrome.storage.local.set({ v4Logs });
  } catch {}
}

function updateActionBadge(status, label = "") {
  try {
    if (!chrome.action) return;
    let text = "ON";
    let color = "#16a34a";
    if (status === "running") {
      const m = String(label || "").match(/(\d+\/\d+)/);
      text = m ? m[1] : "RUN";
      color = "#0284c7";
    } else if (status === "error") {
      text = "ERR";
      color = "#dc2626";
    } else if (status === "offline") {
      text = "OFF";
      color = "#64748b";
    } else if (status === "done") {
      text = "OK";
      color = "#16a34a";
    }
    chrome.action.setBadgeText({ text }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
    chrome.action.setTitle({ title: `GNFLHS Bridge v4.6.4 - ${label || status}` }).catch(() => {});
  } catch {}
}

async function setExecState(status, label, lastError = "", meta = {}) {
  try {
    const prevRes = await chrome.storage.local.get("v4ExecState").catch(() => ({}));
    const prev = prevRes?.v4ExecState || {};
    const startedAt = status === "running"
      ? (prev.status === "running" && prev.startedAt ? prev.startedAt : Date.now())
      : null;
    const stateObj = {
      status,
      label,
      detail: String(meta?.detail || ""),
      step: Number(meta?.step || 0),
      total: Number(meta?.total || 0),
      startedAt,
      lastError: String(lastError || ""),
      ts: nowTime(),
    };
    await chrome.storage.local.set({ v4ExecState: stateObj });
    updateActionBadge(status, label);
  } catch {}
}

async function isAutoManageEnabled() {
  const { v4AutoManage } = await chrome.storage.local.get("v4AutoManage");
  return v4AutoManage !== false;
}

async function getActivePort() {
  const { v4BridgePort } = await chrome.storage.local.get("v4BridgePort");
  const p = Number(v4BridgePort);
  if (Number.isInteger(p) && p >= 18974 && p <= 18999) {
    cachedPort = p;
  }
  return cachedPort;
}

async function setActivePort(port) {
  const p = Number(port);
  if (Number.isInteger(p) && p >= 18974 && p <= 18999) {
    cachedPort = p;
    await chrome.storage.local.set({ v4BridgePort: p });
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 125000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function callBridgeRaw(endpoint, payload = null, timeoutMs = 125000, portOverride = null) {
  const port = portOverride || await getActivePort();
  const headers = {
    "Content-Type": "application/json",
    "X-GNFL-Client": "ext-v4"
  };
  try {
    const res = await fetchWithTimeout(`http://127.0.0.1:${port}${endpoint}`, {
      method: payload === null ? "GET" : "POST",
      headers,
      body: payload === null ? undefined : JSON.stringify(payload)
    }, timeoutMs);
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (endpoint === "/bridge-status" && res.ok && data.service && data.service !== SERVICE_ID) {
      return { ok: false, status: 409, portConflict: true, port, error: `포트 ${port}에 다른 서버(${data.service})가 실행 중` };
    }
    if (!res.ok) {
      return { ok: false, status: res.status, port, error: data.error || `HTTP ${res.status}`, data };
    }
    return { ...data, port };
  } catch (e) {
    const isAbort = e?.name === "AbortError";
    return {
      ok: false,
      status: 0,
      port,
      error: isAbort ? `브릿지 응답 시간 초과 (${Math.round(timeoutMs / 1000)}초)` : `브릿지 서버(${port}) 연결 실패`
    };
  }
}

function sendNativeWithTimeout(host, message, timeoutMs = 16000) {
  return new Promise((resolve) => {
    if (!chrome.runtime?.sendNativeMessage) {
      return resolve({ ok: false, error: "nativeMessaging 권한이 없습니다." });
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve({ ok: false, error: `Doctor 응답 시간 초과 (${Math.round(timeoutMs / 1000)}초)` });
      }
    }, timeoutMs);
    try {
      chrome.runtime.sendNativeMessage(host, message, (resp) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (chrome.runtime.lastError) {
          return resolve({ ok: false, nativeError: true, error: chrome.runtime.lastError.message });
        }
        resolve(resp || { ok: false, error: "Doctor에서 빈 응답을 반환했습니다." });
      });
    } catch (e) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, nativeError: true, error: e?.message || String(e) });
      }
    }
  });
}

async function runDoctor(cmd = "ensure", reason = "") {
  if (doctorPromise) return await doctorPromise;
  doctorPromise = (async () => {
    const label = cmd === "heal" ? "자가복구중" : cmd === "stop" ? "중지중" : "자동실행중";
    if (cmd !== "status") await setExecState("running", label);
    if (reason && cmd !== "status") {
      await appendLog("info", `🩺 Doctor(${cmd}) 시작: ${reason}`);
    }
    const res = await sendNativeWithTimeout(DOCTOR_HOST, { cmd }, 18000);
    if (res?.ok) {
      if (res.port) await setActivePort(res.port);
      consecutiveStatusFails = 0;
      const notes = Array.isArray(res.notes) ? res.notes : [];
      for (const n of notes) await appendLog("ok", `🩺 ${n}`);
      if (cmd !== "status") {
        await setExecState("done", cmd === "heal" ? "복구완료" : "자동연결");
      }
      return res;
    }
    const err = res?.error || "Doctor 실행 실패";
    if (res?.nativeError) {
      await appendLog("error", `Doctor 미등록/연결실패 (확장ID: ${chrome.runtime.id}): ${err}`);
    } else if (cmd !== "status") {
      await appendLog("error", `Doctor(${cmd}) 실패: ${err}`);
    }
    if (cmd !== "status") await setExecState("error", "복구실패", err);
    return res;
  })();
  try {
    return await doctorPromise;
  } finally {
    doctorPromise = null;
  }
}

async function autoEnsureOrHeal(cmd = "ensure", reason = "", { bypassCooldown = false } = {}) {
  if (!bypassCooldown) {
    if (!(await isAutoManageEnabled())) return { ok: false, skipped: true };
    const now = Date.now();
    if (now - lastAutoHealTs < 15000) return { ok: false, throttled: true };
    lastAutoHealTs = now;
  }
  return await runDoctor(cmd, reason);
}

async function callBridge(endpoint, payload = null, timeoutMs = 125000, { allowAutoHeal = true } = {}) {
  const first = await callBridgeRaw(endpoint, payload, timeoutMs);
  if (first.ok) {
    consecutiveStatusFails = 0;
    return first;
  }
  const recoverable = first.status === 0 || first.status === 502 || first.status === 503 || first.portConflict;
  if (!allowAutoHeal || !recoverable) return first;

  const cmd = first.status === 502 || first.portConflict ? "heal" : "ensure";
  const healed = await autoEnsureOrHeal(cmd, `${endpoint} 실패(${first.error})`);
  if (healed?.ok) {
    return await callBridgeRaw(endpoint, payload, timeoutMs, healed.port || null);
  }
  return first;
}

function setupAlarms() {
  try {
    chrome.alarms?.create("v4_poll_alarm", { periodInMinutes: 0.5 });
  } catch {
    try { chrome.alarms?.create("v4_poll_alarm", { periodInMinutes: 1 }); } catch {}
  }
}

async function bootEnsureBridge(trigger) {
  setupAlarms();
  const st = await callBridgeRaw("/bridge-status", null, 2500);
  if (st.ok) {
    if (st.supervisorPort) await setActivePort(st.supervisorPort);
    return;
  }
  await autoEnsureOrHeal("ensure", `확장프로그램 ${trigger} 자동 기동`, { bypassCooldown: false });
}

chrome.runtime.onInstalled?.addListener(() => bootEnsureBridge("설치/리로드"));
chrome.runtime.onStartup?.addListener(() => bootEnsureBridge("크롬 시작"));
chrome.alarms?.onAlarm?.addListener(async (alarm) => {
  if (alarm?.name === "v4_poll_alarm") {
    const st = await callBridgeRaw("/bridge-status", null, 2500);
    if (!st.ok) {
      await autoEnsureOrHeal("ensure", "백그라운드 워치독 연결 끊김 감지");
    }
    pollCaptureOnce();
  }
});
setupAlarms();
bootEnsureBridge("서비스워커 시작");

function isAiUrl(url = "") {
  return AI_HOSTS.some(h => url.includes(h));
}

async function getAiTabs() {
  const tabs = await chrome.tabs.query({});
  return tabs.filter(t => isAiUrl(t.url)).map(t => ({
    id: t.id,
    windowId: t.windowId,
    active: Boolean(t.active),
    discarded: Boolean(t.discarded),
    status: t.status || "complete",
    provider: t.url.includes("gemini") ? "Gemini" : t.url.includes("claude") ? "Claude" : "ChatGPT",
    title: (t.title || "").slice(0, 45),
    url: t.url || ""
  }));
}

async function resolveTargetAiTabId(preferredTabId = null) {
  const aiTabs = await getAiTabs();
  if (!aiTabs.length) return null;
  if (preferredTabId && aiTabs.some(t => t.id === Number(preferredTabId))) return Number(preferredTabId);
  const { v4TargetAiTabId } = await chrome.storage.local.get("v4TargetAiTabId");
  if (v4TargetAiTabId && aiTabs.some(t => t.id === Number(v4TargetAiTabId))) return Number(v4TargetAiTabId);
  const activeAi = aiTabs.find(t => t.active);
  return (activeAi || aiTabs[0]).id;
}

async function waitForTabReady(tabId, timeoutMs = 8000) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return null;
  if (tab.status === "complete" && !tab.discarded) return tab;

  return await new Promise((resolve) => {
    let settled = false;
    const finish = async () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      const latest = await chrome.tabs.get(tabId).catch(() => null);
      resolve(latest);
    };
    const onUpdated = (updatedId, info) => {
      if (updatedId === tabId && info.status === "complete") finish();
    };
    const onRemoved = (removedId) => {
      if (removedId === tabId) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
  });
}

function sendMessageWithTimeout(tabId, message, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error(`AI 탭 응답 시간 초과 (${Math.round(timeoutMs / 1000)}초)`));
      }
    }, timeoutMs);
    chrome.tabs.sendMessage(tabId, message).then((res) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(res);
      }
    }).catch((err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

async function ensureContentScript(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new Error(`대상 탭(${tabId})을 찾을 수 없습니다.`);
  if (!isScriptableUrl(tab.url || "")) {
    throw new Error(`스크립트를 주입할 수 없는 페이지입니다: ${tab.url || "(empty)"}`);
  }
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["manual.js", "content.js"]
  });
  for (let i = 0; i < 4; i++) {
    await sleep(220);
    const pong = await sendMessageWithTimeout(tabId, { type: "V4_PING" }, 1500).catch(() => null);
    if (pong?.ok) return true;
  }
  return false;
}

async function ensureAiTabConnected(tabId) {
  const ping = await sendMessageWithTimeout(tabId, { type: "V4_PING" }, 1800).catch(() => null);
  if (ping?.ok) return { ok: true, injected: false };
  const injectedOk = await ensureContentScript(tabId);
  if (!injectedOk) {
    return { ok: false, error: "콘텐츠 스크립트 주입 후에도 V4_PING 응답이 없습니다." };
  }
  return { ok: true, injected: true };
}

async function sendMessageToAiTab(tabId, message, { activate = false, timeoutMs = 30000 } = {}) {
  let tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return { ok: false, error: `대상 AI 탭(${tabId})을 찾을 수 없습니다.` };
  if (!isScriptableUrl(tab.url || "")) {
    return { ok: false, error: `연결할 수 없는 페이지입니다: ${tab.url || "(empty)"}` };
  }

  if (activate) {
    if (tab.windowId) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    await chrome.tabs.update(tabId, { active: true }).catch(() => {});
    await sleep(220);
    tab = await chrome.tabs.get(tabId).catch(() => tab);
  }

  // 절전(discarded) 또는 로딩 중인 ChatGPT 탭이면 로딩 완료까지 대기
  if (tab.discarded || tab.status === "loading") {
    tab = await waitForTabReady(tabId, 10000);
    if (!tab) return { ok: false, error: "대상 AI 탭이 로딩 중 닫혔습니다." };
    await sleep(250);
  }

  // 실제 대용량 메시지 전송 전 V4_PING 확인 + 미연결 시 executeScript 자동 폴백
  try {
    const conn = await ensureAiTabConnected(tabId);
    if (!conn.ok) {
      return { ok: false, error: `${conn.error} (AI 탭을 새로고침해 주세요)` };
    }
  } catch (e) {
    return { ok: false, error: `콘텐츠 스크립트 주입 실패: ${e?.message || e}` };
  }

  try {
    const res = await sendMessageWithTimeout(tabId, message, timeoutMs);
    if (res === undefined || res === null) {
      return { ok: false, error: "AI 탭에서 빈 응답(undefined)이 반환되었습니다." };
    }
    return sanitizePayload(res);
  } catch (err) {
    const errText = err?.message || String(err);
    const needsInject = /Receiving end does not exist|Could not establish connection|message port closed/i.test(errText);
    if (!needsInject) {
      return { ok: false, error: errText };
    }
    try {
      await ensureContentScript(tabId);
      const retryRes = await sendMessageWithTimeout(tabId, message, timeoutMs);
      if (retryRes === undefined || retryRes === null) {
        return { ok: false, error: "재주입 후에도 AI 탭에서 빈 응답이 반환되었습니다." };
      }
      return sanitizePayload(retryRes);
    } catch (e2) {
      return { ok: false, error: `콘텐츠 스크립트 재연결 실패 (AI 탭을 새로고침해 주세요): ${e2?.message || e2}` };
    }
  }
}

async function withDebugger(tabId, fn, timeoutMs = 20000) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new Error(`탭(${tabId})을 찾을 수 없습니다.`);
  if (!isScriptableUrl(tab.url || "")) {
    throw new Error(`디버거를 연결할 수 없는 페이지입니다: ${tab.url || "(empty)"}`);
  }
  const target = { tabId };
  try {
    await chrome.debugger.attach(target, "1.3");
  } catch (err) {
    if (/already attached/i.test(err?.message || "")) {
      await chrome.debugger.detach(target).catch(() => {});
      await sleep(120);
      await chrome.debugger.attach(target, "1.3");
    } else {
      throw err;
    }
  }
  try {
    const work = fn((method, params = {}) => chrome.debugger.sendCommand(target, method, params));
    return await Promise.race([
      work,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`CDP 명령 시간 초과 (${Math.round(timeoutMs / 1000)}초)`)), timeoutMs))
    ]);
  } finally {
    await chrome.debugger.detach(target).catch(() => {});
  }
}

function collapseMultilineForCdp(text) {
  const s = String(text ?? "");
  // ChatGPT에서 Input.insertText의 개행(\n)이 즉시 Enter 전송으로 처리되어
  // JSON 본문이 잘리는 현상을 막기 위해 한 줄 안전 문자열로 변환
  if (!s.includes("\n")) return s;
  const lines = s.split(/\r?\n/);
  if (lines[0]?.startsWith("[Browser Agent v")) {
    const body = lines.slice(1).join("\n").trim();
    try {
      const compactJson = JSON.stringify(JSON.parse(body));
      return `${lines[0]} ${compactJson}`;
    } catch {
      return `${lines[0]} ${body.replace(/\s+/g, " ")}`;
    }
  }
  return s.replace(/\r?\n/g, " ");
}

async function selfHealSubmitToAiTab(tabId, text, { clickOnly = false } = {}) {
  const targetTabId = tabId || await resolveTargetAiTabId();
  if (!targetTabId) return { ok: false, error: "대상 AI 탭이 없습니다." };

  if (!clickOnly && text) {
    await chrome.storage.local.set({ v4PendingResult: { tabId: targetTabId, text, ts: nowTime() } });
  }

  // 2단계: 대상 AI 탭 활성화(포커스) 후 DOM 재제출
  if (!clickOnly) {
    const domRetry = await sendMessageToAiTab(
      targetTabId,
      { type: "V4_DOM_SUBMIT_ONLY", text },
      { activate: true, timeoutMs: 12000 }
    );
    if (domRetry?.ok) {
      await chrome.storage.local.remove("v4PendingResult");
      return { ok: true, via: `focused-${domRetry.via || "dom"}` };
    }
  }

  // 3단계: 브라우저 신뢰 CDP(Chrome Debugger) 입력 + 클릭/Enter 폴백
  try {
    const geom1 = await sendMessageToAiTab(targetTabId, { type: "V4_GET_SUBMIT_GEOMETRY" }, { activate: true, timeoutMs: 5000 });
    if (!geom1?.hasComposer || !geom1.composerCenter) {
      return { ok: false, error: "CDP 폴백 실패: AI 입력창 좌표를 찾지 못했습니다." };
    }
    const cdpOk = await withDebugger(targetTabId, async (send) => {
      if (!clickOnly && text) {
        await send("Input.dispatchMouseEvent", { type: "mousePressed", x: geom1.composerCenter.x, y: geom1.composerCenter.y, button: "left", clickCount: 1 });
        await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: geom1.composerCenter.x, y: geom1.composerCenter.y, button: "left", clickCount: 1 });
        await sleep(150);

        const safeText = collapseMultilineForCdp(text);
        // 입력창이 비어 있거나 헤더만 남고 본문이 잘린 경우 전체 선택 삭제 후 신뢰 Input.insertText 재주입
        if (geom1.composerTextLen < Math.floor(safeText.trim().length * 0.8)) {
          await send("Input.dispatchKeyEvent", { type: "keyDown", modifiers: 2, key: "a", code: "KeyA", windowsVirtualKeyCode: 65 });
          await send("Input.dispatchKeyEvent", { type: "keyUp", modifiers: 2, key: "a", code: "KeyA", windowsVirtualKeyCode: 65 });
          await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
          await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
          await sleep(100);
          await send("Input.insertText", { text: safeText });
          await sleep(280);
        }
      }

      const geom2 = await sendMessageWithTimeout(targetTabId, { type: "V4_GET_SUBMIT_GEOMETRY" }, 4000).catch(() => null);
      if (geom2?.sendButtonCenter) {
        await send("Input.dispatchMouseEvent", { type: "mousePressed", x: geom2.sendButtonCenter.x, y: geom2.sendButtonCenter.y, button: "left", clickCount: 1 });
        await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: geom2.sendButtonCenter.x, y: geom2.sendButtonCenter.y, button: "left", clickCount: 1 });
        await sleep(450);
        const chk1 = await sendMessageWithTimeout(targetTabId, { type: "V4_CHECK_SUBMITTED" }, 4000).catch(() => null);
        if (chk1?.submitted) return "cdp-click";
      }

      await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await sleep(450);
      const chk2 = await sendMessageWithTimeout(targetTabId, { type: "V4_CHECK_SUBMITTED" }, 4000).catch(() => null);
      return chk2?.submitted ? "cdp-enter" : null;
    }, 15000);

    if (cdpOk) {
      if (!clickOnly) await chrome.storage.local.remove("v4PendingResult");
      return { ok: true, via: cdpOk };
    }
    return { ok: false, error: "CDP 신뢰 입력/전송 후에도 전송이 확인되지 않았습니다." };
  } catch (e) {
    return { ok: false, error: `CDP 자가복구 오류: ${e?.message || e}` };
  }
}

let deliveringImage = false;
let deliveringImageStartedAt = 0;

async function deliverImageToAi(dataUrl, promptText, sourceLabel = "화면") {
  if (deliveringImage && Date.now() - deliveringImageStartedAt > 45000) {
    deliveringImage = false;
    await appendLog("info", "🩺 멈춘 캡처 전송 락 자동 해제됨");
  }
  if (deliveringImage) {
    return { ok: false, error: "이전 캡처를 전송 중입니다. 잠시 후 다시 시도해 주세요." };
  }
  if (!dataUrl || typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/")) {
    const err = "캡처 이미지 데이터가 비어 있거나 형식이 올바르지 않습니다.";
    await setExecState("error", "캡처오류", err);
    await appendLog("error", err);
    return { ok: false, error: err };
  }

  deliveringImage = true;
  deliveringImageStartedAt = Date.now();
  try {
    const targetTabId = await resolveTargetAiTabId();
    if (!targetTabId) {
      await setExecState("error", "AI탭없음", "열린 AI 탭이 없습니다");
      await appendLog("error", "전송 실패: 열린 Gemini/ChatGPT/Claude 탭이 없습니다.");
      return { ok: false, error: "열린 AI 탭이 없습니다." };
    }
    await setExecState("running", "AI탭첨부중");
    const res = await sendMessageToAiTab(
      targetTabId,
      { type: "V4_ATTACH_IMAGE", dataUrl, prompt: promptText },
      { activate: true, timeoutMs: 34000 }
    );
    if (res?.ok) {
      const via = res.attachedVia ? ` (${res.attachedVia})` : "";
      await setExecState("done", "캡처전송");
      await appendLog("ok", `${sourceLabel} 캡처 → AI 탭(${targetTabId}) 전송 완료${via}`);
      return res;
    }

    // 이미지는 첨부되었는데 전송 버튼 클릭만 실패했다면 CDP 신뢰 클릭 1회 자동 시도
    if (res?.previewDetected) {
      await appendLog("info", "🩺 이미지는 첨부됨 → CDP 신뢰 전송 자동 재시도");
      const cdpRes = await selfHealSubmitToAiTab(targetTabId, "", { clickOnly: true });
      if (cdpRes?.ok) {
        await setExecState("done", "캡처전송");
        await appendLog("ok", `${sourceLabel} 캡처 → AI 탭(${targetTabId}) CDP 복구 전송 완료`);
        return { ok: true, attachedVia: res.attachedVia, submittedVia: cdpRes.via, previewDetected: true };
      }
    }

    const err = res?.error || "대상 AI 탭에 캡처를 첨부하지 못했습니다.";
    await setExecState("error", "첨부오류", err);
    await appendLog("error", `캡처 첨부 실패: ${err}`);
    return { ok: false, error: err, attachedVia: res?.attachedVia || null, previewDetected: Boolean(res?.previewDetected) };
  } catch (e) {
    const err = e?.message || String(e);
    await setExecState("error", "첨부예외", err);
    await appendLog("error", `캡처 전송 중 예외: ${err}`);
    return { ok: false, error: err };
  } finally {
    deliveringImage = false;
  }
}

// 플로팅 버튼 / 전역 단축키 캡처 큐 폴링 (1.5초 간격)
let pollingBusy = false;
let pollingBusyStartedAt = 0;

async function pollCaptureOnce() {
  if (pollingBusy && Date.now() - pollingBusyStartedAt > 45000) {
    pollingBusy = false;
  }
  if (pollingBusy || deliveringImage || doctorPromise) return;
  pollingBusy = true;
  pollingBusyStartedAt = Date.now();
  try {
    const res = await callBridgeRaw("/exec", { actions: [{ action: "poll_capture", peek: true }] }, 4000);
    const cap = res?.results?.[0]?.result?.capture;
    if (cap?.dataUrl) {
      await callBridgeRaw("/exec", { actions: [{ action: "ack_capture", id: cap.id }] }, 4000);
      const label = cap.monitor === 0 ? "전체모니터" : `모니터${cap.monitor}`;
      await deliverImageToAi(cap.dataUrl, cap.prompt, label);
    }
  } catch {}
  finally {
    pollingBusy = false;
  }
}

setInterval(pollCaptureOnce, 1500);

async function getActiveTabSafe() {
  let [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!active?.id) {
    [active] = await chrome.tabs.query({ active: true });
  }
  return active || null;
}

async function resolveTargetTab(act, senderTabId) {
  if (act?.tabId !== undefined && act?.tabId !== null && act?.tabId !== "") {
    const explicitId = Number(act.tabId);
    if (!Number.isInteger(explicitId) || explicitId <= 0) {
      return { tab: null, error: `유효하지 않은 tabId: ${act.tabId}` };
    }
    const tab = await chrome.tabs.get(explicitId).catch(() => null);
    if (!tab) {
      return { tab: null, error: `대상 탭(tabId=${explicitId})이 존재하지 않거나 이미 닫혔습니다.` };
    }
    return { tab, error: null };
  }

  const active = await getActiveTabSafe();
  if (active?.id) return { tab: active, error: null };

  if (senderTabId) {
    const senderTab = await chrome.tabs.get(senderTabId).catch(() => null);
    if (senderTab) return { tab: senderTab, error: null };
  }

  const all = await chrome.tabs.query({});
  const fallback = all.find(t => isScriptableUrl(t.url)) || all[0];
  if (fallback) return { tab: fallback, error: null };

  return { tab: null, error: "조작할 수 있는 열린 브라우저 탭이 없습니다." };
}

async function prepareScriptableTab(act, senderTabId) {
  const { tab: initialTab, error } = await resolveTargetTab(act, senderTabId);
  if (!initialTab) return { tab: null, error };
  if (!isScriptableUrl(initialTab.url || "")) {
    return { tab: null, error: `스크립트를 실행할 수 없는 페이지입니다: ${initialTab.url || "(empty)"}` };
  }
  let tab = initialTab;
  if (tab.discarded) {
    await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
    tab = await waitForTabReady(tab.id, 8000);
    if (!tab) return { tab: null, error: "절전 탭 복구 중 탭이 닫혔습니다." };
  } else if (tab.status === "loading") {
    tab = await waitForTabReady(tab.id, 6000) || tab;
  }
  return { tab, error: null };
}

async function runBrowserAction(act, senderTabId) {
  if (!act || typeof act !== "object") {
    return { ok: false, error: "잘못된 브라우저 액션 객체입니다." };
  }
  const kind = String(act.action || "");

  if (kind === "list_tabs") {
    const tabs = await chrome.tabs.query({});
    const mapped = tabs.map(t => ({
      id: t.id,
      windowId: t.windowId,
      active: Boolean(t.active),
      status: t.status || "complete",
      discarded: Boolean(t.discarded),
      title: (t.title || "").slice(0, 80),
      url: t.url || ""
    }));
    return { ok: true, count: mapped.length, tabs: mapped };
  }

  if (kind === "open_tab") {
    const url = String(act.url || "about:blank");
    const created = await chrome.tabs.create({ url, active: act.active !== false });
    let finalTab = created;
    if (act.waitForLoad !== false && url !== "about:blank") {
      finalTab = await waitForTabReady(created.id, Number(act.waitMs || 6000)) || created;
    }
    return {
      ok: true,
      tabId: created.id,
      windowId: finalTab.windowId,
      url: finalTab.url || finalTab.pendingUrl || url,
      title: finalTab.title || "",
      status: finalTab.status || "complete"
    };
  }

  if (kind === "switch_tab") {
    if (act.tabId === undefined || act.tabId === null || act.tabId === "") {
      return { ok: false, error: "switch_tab에는 유효한 tabId가 필요합니다." };
    }
    const { tab, error } = await resolveTargetTab(act, senderTabId);
    if (!tab) return { ok: false, error };
    if (tab.windowId) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    const updated = await chrome.tabs.update(tab.id, { active: true });
    let finalTab = updated;
    if (tab.discarded) {
      finalTab = await waitForTabReady(tab.id, 6000) || updated;
    }
    return {
      ok: true,
      tabId: finalTab.id,
      windowId: finalTab.windowId,
      title: finalTab.title || "",
      url: finalTab.url || "",
      status: finalTab.status || "complete"
    };
  }

  if (kind === "close_tab") {
    const { tab, error } = await resolveTargetTab(act, senderTabId);
    if (!tab) return { ok: false, error };
    await chrome.tabs.remove(tab.id);
    return { ok: true, closedTabId: tab.id };
  }

  if (kind === "navigate") {
    const url = String(act.url || "").trim();
    if (!url) return { ok: false, error: "navigate에는 이동할 url이 필요합니다." };
    const { tab, error } = await resolveTargetTab(act, senderTabId);
    if (!tab) return { ok: false, error };
    await chrome.tabs.update(tab.id, { url });
    let finalTab = tab;
    if (act.waitForLoad !== false) {
      finalTab = await waitForTabReady(tab.id, Number(act.waitMs || 8000)) || tab;
    }
    return {
      ok: true,
      tabId: tab.id,
      url: finalTab.url || url,
      title: finalTab.title || "",
      status: finalTab.status || "complete"
    };
  }

  // 이하 액션은 대상 탭 스크립트/CDP 실행 가능 여부 및 로딩 완료 보장
  const { tab, error } = await prepareScriptableTab(act, senderTabId);
  if (!tab) return { ok: false, error };
  const tabId = tab.id;

  if (kind === "dom_snapshot") {
    const execOut = await chrome.scripting.executeScript({
      target: { tabId },
      func: (limit, textLimit) => {
        const isVis = (el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
        };
        const els = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role="button"],[contenteditable="true"]')).filter(isVis).slice(0, limit);
        const interactive = els.map((el, idx) => {
          const r = el.getBoundingClientRect();
          return {
            idx,
            tag: el.tagName.toLowerCase(),
            id: el.id || null,
            name: el.getAttribute("name") || null,
            role: el.getAttribute("role") || null,
            aria: el.getAttribute("aria-label") || null,
            text: (el.innerText || el.value || el.placeholder || "").trim().slice(0, 80),
            x: Math.round(r.left + r.width / 2),
            y: Math.round(r.top + r.height / 2)
          };
        });
        return {
          ok: true,
          title: document.title || "",
          url: location.href,
          interactiveCount: interactive.length,
          interactive,
          textPreview: (document.body?.innerText || "").trim().slice(0, textLimit)
        };
      },
      args: [Number(act.maxItems || 80), Number(act.maxText || 4000)]
    });
    const res = execOut?.[0]?.result;
    return res ? { ...res, tabId } : { ok: false, tabId, error: "dom_snapshot 스크립트 결과가 비어 있습니다." };
  }

  if (kind === "dom_click") {
    if (!act.selector && !act.text) {
      return { ok: false, tabId, error: "dom_click에는 selector 또는 text가 필요합니다." };
    }
    const execOut = await chrome.scripting.executeScript({
      target: { tabId },
      func: (selector, textMatch) => {
        let el = null;
        if (selector) {
          try { el = document.querySelector(selector); } catch (e) { return { ok: false, error: `잘못된 selector: ${e.message}` }; }
        }
        if (!el && textMatch) {
          const needle = String(textMatch).trim().toLowerCase();
          const candidates = Array.from(document.querySelectorAll('a,button,[role="button"],input[type="submit"],input[type="button"]'));
          el = candidates.find(n => (n.innerText || n.value || n.getAttribute("aria-label") || "").trim().toLowerCase().includes(needle)) || null;
        }
        if (!el) return { ok: false, error: `요소를 찾지 못했습니다 (selector=${selector || "-"}, text=${textMatch || "-"})` };
        el.scrollIntoView({ block: "center", inline: "center" });
        el.click();
        return { ok: true, tag: el.tagName.toLowerCase(), text: (el.innerText || el.value || "").trim().slice(0, 80) };
      },
      args: [act.selector || "", act.text || ""]
    });
    const res = execOut?.[0]?.result;
    return res ? { ...res, tabId } : { ok: false, tabId, error: "dom_click 스크립트 결과가 비어 있습니다." };
  }

  if (kind === "dom_input") {
    if (!act.selector) return { ok: false, tabId, error: "dom_input에는 selector가 필요합니다." };
    const execOut = await chrome.scripting.executeScript({
      target: { tabId },
      func: (selector, value) => {
        let el = null;
        try { el = document.querySelector(selector); } catch (e) { return { ok: false, error: `잘못된 selector: ${e.message}` }; }
        if (!el) return { ok: false, error: `입력 요소를 찾지 못했습니다: ${selector}` };
        el.focus();
        if (el.isContentEditable) {
          document.execCommand("selectAll", false, null);
          const ok = document.execCommand("insertText", false, value);
          if (!ok) {
            el.textContent = value;
            el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
          }
        } else {
          const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set;
          if (setter) setter.call(el, value);
          else el.value = value;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        }
        return { ok: true, selector, length: value.length };
      },
      args: [act.selector || "", String(act.value ?? "")]
    });
    const res = execOut?.[0]?.result;
    return res ? { ...res, tabId } : { ok: false, tabId, error: "dom_input 스크립트 결과가 비어 있습니다." };
  }

  if (kind === "dom_scroll") {
    const execOut = await chrome.scripting.executeScript({
      target: { tabId },
      func: (dx, dy) => {
        window.scrollBy(dx, dy);
        return { ok: true, scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY) };
      },
      args: [Number(act.x || 0), Number(act.y || 600)]
    });
    const res = execOut?.[0]?.result;
    return res ? { ...res, tabId } : { ok: false, tabId, error: "dom_scroll 스크립트 결과가 비어 있습니다." };
  }

  if (kind === "ax_tree") {
    const maxNodes = Number(act.maxNodes || 120);
    return await withDebugger(tabId, async (send) => {
      const { nodes = [] } = await send("Accessibility.getFullAXTree");
      const compact = [];
      for (const n of nodes) {
        const role = n.role?.value || "", name = (n.name?.value || "").trim();
        if (n.ignored || (!name && !["textbox", "searchbox", "combobox", "checkbox"].includes(role))) continue;
        if (["StaticText", "InlineTextBox", "GenericContainer", "none"].includes(role)) continue;
        compact.push({ role, name: name.slice(0, 100) });
        if (compact.length >= maxNodes) break;
      }
      return { ok: true, tabId, totalRawNodes: nodes.length, nodes: compact };
    });
  }

  if (kind === "cdp_click") {
    let x = Number(act.x), y = Number(act.y);
    if ((Number.isNaN(x) || Number.isNaN(y)) && act.selector) {
      const execOut = await chrome.scripting.executeScript({
        target: { tabId },
        func: (sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          el.scrollIntoView({ block: "center" });
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        },
        args: [act.selector]
      });
      const pt = execOut?.[0]?.result;
      if (!pt) return { ok: false, tabId, error: `Selector not found: ${act.selector}` };
      x = pt.x;
      y = pt.y;
    }
    if (Number.isNaN(x) || Number.isNaN(y)) {
      return { ok: false, tabId, error: "cdp_click에는 x, y 좌표 또는 selector가 필요합니다." };
    }
    return await withDebugger(tabId, async (send) => {
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
      return { ok: true, tabId, x: Math.round(x), y: Math.round(y), trusted: true };
    });
  }

  if (kind === "cdp_type") {
    const text = String(act.text ?? "");
    return await withDebugger(tabId, async (send) => {
      if (text) await send("Input.insertText", { text });
      if (act.pressEnter) {
        await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
        await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      }
      return { ok: true, tabId, typedLength: text.length, trusted: true };
    });
  }

  if (kind === "eval_js") {
    const expr = String(act.code ?? act.expression ?? "").trim();
    if (!expr) return { ok: false, tabId, error: "eval_js에는 실행할 code(또는 expression)가 필요합니다." };
    return await withDebugger(tabId, async (send) => {
      const out = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
      if (out.exceptionDetails) {
        const exText = out.exceptionDetails.exception?.description || out.exceptionDetails.text || "JS Exception";
        return { ok: false, tabId, error: exText };
      }
      const val = out.result?.value !== undefined
        ? out.result.value
        : (out.result?.unserializableValue ?? out.result?.description ?? null);
      return { ok: true, tabId, type: out.result?.type || "unknown", value: val };
    });
  }

  if (kind === "capture_tab") {
    return await withDebugger(tabId, async (send) => {
      let format = "jpeg";
      let shot = await send("Page.captureScreenshot", { format: "jpeg", quality: 85 }).catch(() => null);
      if (!shot?.data) {
        format = "png";
        shot = await send("Page.captureScreenshot", { format: "png" });
      }
      if (!shot?.data) return { ok: false, tabId, error: "탭 스크린샷 데이터가 비어 있습니다." };
      const mime = format === "jpeg" ? "image/jpeg" : "image/png";
      return {
        ok: true,
        tabId,
        format,
        mime,
        base64Length: shot.data.length,
        dataUrl: `data:${mime};base64,${shot.data}`
      };
    });
  }

  return { ok: false, tabId, error: `Unknown browser action: ${kind}` };
}

function normalizeStepResult(actionName, rawResult) {
  let r = rawResult;
  if (r === undefined || r === null) {
    return { ok: false, error: `${actionName} 실행 결과가 비어 있습니다(undefined).` };
  }
  if (typeof r !== "object") {
    return { ok: true, value: r };
  }
  const normalized = { ...r };
  if (typeof normalized.ok !== "boolean") {
    normalized.ok = !normalized.error;
  }
  if (actionName === "powershell") {
    normalized.exitCode = typeof normalized.exitCode === "number" ? normalized.exitCode : (normalized.ok ? 0 : -1);
    normalized.stdout = String(normalized.stdout ?? "");
    normalized.stderr = String(normalized.stderr ?? "");
    if (!normalized.ok && !normalized.error) {
      normalized.error = normalized.stderr || `PowerShell 종료 코드 ${normalized.exitCode}`;
    }
  }
  if (actionName === "list_tabs") {
    if (!Array.isArray(normalized.tabs)) normalized.tabs = [];
    normalized.count = normalized.tabs.length;
  }
  if (!normalized.ok && !normalized.error) {
    normalized.error = "실행 실패 (상세 오류 메시지 없음)";
  }
  return sanitizePayload(normalized);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  let responded = false;
  const safeRespond = (payload) => {
    if (responded) return;
    responded = true;
    try {
      sendResponse(sanitizePayload(payload ?? { ok: false, error: "Empty response" }));
    } catch {}
  };

  (async () => {
    try {
      if (!msg || typeof msg !== "object") {
        return safeRespond({ ok: false, error: "Invalid message object" });
      }
      if (msg.type === "V4_STATUS") {
        const st = await callBridgeRaw("/bridge-status", null, 3500);
        const cur = (await chrome.storage.local.get("v4ExecState").catch(() => ({})))?.v4ExecState;
        if (st.ok) {
          consecutiveStatusFails = 0;
          if (st.supervisorPort) await setActivePort(st.supervisorPort);
          await chrome.storage.local.set({
            v4BridgeState: {
              online: true,
              version: st.version || AGENT_VERSION,
              slot: st.slot || "-",
              workerPort: st.workerPort || 0,
              workerPid: st.workerPid || 0,
              supervisorPort: st.supervisorPort || cachedPort,
              error: "",
              ts: nowTime(),
            }
          }).catch(() => {});
          if (st?.activeTask) {
            const t = st.activeTask;
            await setExecState("running", `실행중 (${t.step || 1}/${t.total || 1}: ${t.kind})`, "", {
              step: t.step || 1,
              total: t.total || 1,
              detail: t.detail || "",
            });
          } else if (!cur || cur.status !== "running") {
            updateActionBadge(cur?.status === "error" ? "error" : "idle", "대기중");
          }
          return safeRespond(st);
        }
        await chrome.storage.local.set({
          v4BridgeState: {
            online: false,
            version: AGENT_VERSION,
            slot: "-",
            workerPort: 0,
            workerPid: 0,
            supervisorPort: cachedPort,
            error: String(st?.error || "연결 끊김"),
            ts: nowTime(),
          }
        }).catch(() => {});
        updateActionBadge("offline", "브릿지 끊김");
        consecutiveStatusFails++;
        if (st.portConflict || consecutiveStatusFails >= 2) {
          const cmd = st.portConflict ? "heal" : "ensure";
          const healed = await autoEnsureOrHeal(cmd, st.portConflict ? st.error : "브릿지 연결 끊김 감지");
          if (healed?.ok) {
            const st2 = await callBridgeRaw("/bridge-status", null, 3500, healed.port || null);
            if (st2?.ok) {
              updateActionBadge("idle", "복구완료");
              await chrome.storage.local.set({
                v4BridgeState: {
                  online: true,
                  version: st2.version || AGENT_VERSION,
                  slot: st2.slot || "-",
                  workerPort: st2.workerPort || 0,
                  workerPid: st2.workerPid || 0,
                  supervisorPort: st2.supervisorPort || cachedPort,
                  error: "",
                  ts: nowTime(),
                }
              }).catch(() => {});
            }
            return safeRespond(st2);
          }
        }
        return safeRespond(st);
      }
      if (msg.type === "V4_HEAL_BRIDGE") {
        const res = await autoEnsureOrHeal("heal", "사용자 수동 자가복구 요청", { bypassCooldown: true });
        return safeRespond(res);
      }
      if (msg.type === "V4_START_BRIDGE") {
        const res = await autoEnsureOrHeal("ensure", "브릿지 자동 실행 요청", { bypassCooldown: true });
        return safeRespond(res);
      }
      if (msg.type === "V4_FOCUS_SENDER_TAB") {
        const tabId = sender?.tab?.id || msg.tabId;
        if (tabId) {
          const tab = await chrome.tabs.get(tabId).catch(() => null);
          if (tab?.windowId) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
          await chrome.tabs.update(tabId, { active: true }).catch(() => {});
          await sleep(200);
        }
        return safeRespond({ ok: true, tabId: tabId || null });
      }
      if (msg.type === "V4_SELF_HEAL_SUBMIT") {
        const targetTabId = sender?.tab?.id || msg.tabId || await resolveTargetAiTabId();
        const res = await selfHealSubmitToAiTab(targetTabId, String(msg.text || ""), { clickOnly: Boolean(msg.clickOnly) });
        return safeRespond(res);
      }
      if (msg.type === "V4_FORCE_SCAN_EXEC") {
        const targetTabId = await resolveTargetAiTabId(msg.tabId || null);
        if (!targetTabId) {
          await appendLog("error", "명령 스캔 실패: 열린 AI 탭이 없습니다.");
          return safeRespond({ ok: false, error: "열린 AI 탭이 없습니다." });
        }
        await setExecState("running", "명령스캔중");
        const res = await sendMessageToAiTab(targetTabId, { type: "V4_FORCE_SCAN_EXEC", forceRepeat: Boolean(msg.forceRepeat) }, { activate: true, timeoutMs: 140000 });
        if (res?.ok) {
          await setExecState("done", "명령실행완료");
          await appendLog("ok", msg.forceRepeat ? "마지막 AI JSON 명령 사용자 확인 후 반복 실행 완료" : "마지막 AI JSON 명령 수동 감지/실행 완료");
        } else if (res?.alreadyExecuted) {
          await setExecState("idle", "대기중");
          await appendLog("info", `중복 실행 확인 대기: ${res.summary || '마지막 JSON'}`);
        } else {
          await setExecState("error", "스캔실패", res?.error || "명령 없음");
          await appendLog("error", `마지막 JSON 스캔 실패: ${res?.error || "실행 명령 없음"}`);
        }
        return safeRespond(res);
      }
      if (msg.type === "V4_RESEND_LAST_RESULT") {
        const { v4PendingResult, v4LastResultText } = await chrome.storage.local.get(["v4PendingResult", "v4LastResultText"]);
        const text = v4PendingResult?.text || v4LastResultText;
        if (!text) {
          await appendLog("info", "재전송할 최근 실행 결과가 없습니다.");
          return safeRespond({ ok: false, error: "재전송할 최근 실행 결과가 없습니다." });
        }
        const targetTabId = await resolveTargetAiTabId(msg.tabId || v4PendingResult?.tabId || null);
        await setExecState("running", "결과재전송중");
        const res = await selfHealSubmitToAiTab(targetTabId, text);
        if (res?.ok) {
          await setExecState("done", "결과전송완료");
          await appendLog("ok", `실행 결과 재전송 성공 (${res.via})`);
        } else {
          await setExecState("error", "전송실패", res?.error || "재전송 실패");
          await appendLog("error", `실행 결과 재전송 실패: ${res?.error}`);
        }
        return safeRespond(res);
      }
      if (msg.type === "V4_POLL_CAPTURE") {
        pollCaptureOnce();
        return safeRespond({ ok: true });
      }
      if (msg.type === "V4_LIST_AI_TABS") {
        return safeRespond({ ok: true, tabs: await getAiTabs() });
      }
      if (msg.type === "V4_LIST_MONITORS") {
        const res = await callBridge("/exec", { actions: [{ action: "list_monitors" }] }, 6000);
        return safeRespond(res?.results?.[0]?.result || res || { ok: false, error: "모니터 목록 조회 실패" });
      }
      if (msg.type === "V4_LAUNCH_OVERLAY") {
        const res = await callBridge("/exec", { actions: [{ action: "launch_overlay" }] }, 6000);
        const step = res?.results?.[0]?.result;
        if (step?.ok) {
          await appendLog("info", "항상 위 미니 캡처 버튼 실행 (단축키: Ctrl+Shift+9)");
          return safeRespond(step);
        }
        const err = step?.error || res?.error || "오버레이 실행 실패";
        await appendLog("error", `오버레이 실행 실패: ${err}`);
        return safeRespond({ ok: false, error: err });
      }
      if (msg.type === "V4_HOT_SWAP") {
        await setExecState("running", "교체중");
        const res = await callBridge("/hot-swap", {}, 12000);
        if (res?.ok) {
          await setExecState("done", "교체완료");
          await appendLog("ok", `워커 교체 (${res.slot}/${res.workerPort})`);
        } else {
          await setExecState("error", "교체오류", res?.error || "실패");
          await appendLog("error", `교체 실패: ${res?.error}`);
        }
        return safeRespond(res);
      }
      if (msg.type === "V4_FETCH_MANUAL") {
        const fetched = await fetchRemoteManual(msg.version || AGENT_VERSION);
        return safeRespond(fetched);
      }
      if (msg.type === "V4_FETCH_MEMORY_TREE") {
        try {
          const r = await bridgeFetch("/execute", {
            method: "POST",
            body: JSON.stringify({ actions: [{ action: "get_memory_tree" }] })
          });
          const first = r?.results?.[0]?.result || r;
          return safeRespond(first?.ok ? first : { ok: false, error: first?.error || "트리 조회 실패" });
        } catch (e) {
          return safeRespond({ ok: false, error: e?.message || String(e) });
        }
      }
      if (msg.type === "V4_FETCH_MEMORY_MANUAL") {
        const urls = [
          "https://raw.githubusercontent.com/devoursky-dot/devoursky-AI-agent/main/manuals/memory_organize.md",
          "https://raw.githubusercontent.com/devoursky-dot/gnfl-hub/main/manuals/memory_organize.md"
        ];
        for (const u of urls) {
          try {
            const ctrl = new AbortController();
            const t = setTimeout(() => ctrl.abort(), 5000);
            const r = await fetch(`${u}?t=${Date.now()}`, { cache: "no-store", signal: ctrl.signal });
            clearTimeout(t);
            if (r.ok) {
              const text = (await r.text()).trim();
              if (text && (text.includes("manage_memories") || text.includes("save_structured_memories"))) {
                return safeRespond({ ok: true, text, source: "GitHub" });
              }
            }
          } catch {}
        }
        return safeRespond({ ok: false, error: "GitHub 기억정리 매뉴얼 조회 실패" });
      }
      if (msg.type === "V4_ORGANIZE_MEMORY") {
        const targetTabId = await resolveTargetAiTabId(msg.tabId || null);
        if (!targetTabId) {
          await appendLog("error", "기억정리 실패: 열린 AI 탭이 없습니다.");
          return safeRespond({ ok: false, error: "열린 AI 탭이 없습니다." });
        }
        await setExecState("running", "기억정리전송중");
        const res = await sendMessageToAiTab(targetTabId, { type: "V4_ORGANIZE_MEMORY" }, { activate: true, timeoutMs: 15000 });
        if (res?.ok) {
          await setExecState("done", "기억정리요청");
          await appendLog("ok", `AI 탭(${targetTabId})에 GitHub 기억정리 매뉴얼 전송 완료`);
        } else {
          await setExecState("error", "기억정리오류", res?.error || "전송 실패");
          await appendLog("error", `기억정리 전송 실패: ${res?.error || "알 수 없는 오류"}`);
        }
        return safeRespond(res);
      }
      if (msg.type === "V4_SEND_MANUAL") {
        const targetTabId = await resolveTargetAiTabId(msg.tabId || null);
        if (!targetTabId) {
          await appendLog("error", "매뉴얼 전송 실패: 열린 AI 탭이 없습니다.");
          return safeRespond({ ok: false, error: "열린 AI 탭이 없습니다." });
        }
        await setExecState("running", "매뉴얼전송중");
        const res = await sendMessageToAiTab(targetTabId, { type: "V4_SEND_MANUAL" }, { activate: true, timeoutMs: 15000 });
        if (res?.ok) {
          await setExecState("done", "매뉴얼전송");
          await appendLog("ok", `AI 탭(${targetTabId})에 v${AGENT_VERSION} 매뉴얼 전송 완료`);
        } else {
          await setExecState("error", "매뉴얼오류", res?.error || "전송 실패");
          await appendLog("error", `매뉴얼 전송 실패: ${res?.error || "알 수 없는 오류"}`);
        }
        return safeRespond(res);
      }
      if (msg.type === "V4_LOG") {
        await appendLog(msg.level || "info", msg.msg || "");
        return safeRespond({ ok: true });
      }
      if (msg.type === "V4_CLEAR_LOGS") {
        await chrome.storage.local.set({ v4Logs: [] });
        return safeRespond({ ok: true });
      }
      if (msg.type === "V4_CAPTURE_TO_AI") {
        await setExecState("running", "탭캡처중");
        const active = await getActiveTabSafe();
        if (!active?.id) {
          const err = "캡처할 활성 브라우저 탭을 찾지 못했습니다.";
          await setExecState("error", "캡처오류", err);
          await appendLog("error", err);
          return safeRespond({ ok: false, error: err });
        }
        const url = active.url || "";
        if (!isScriptableUrl(url)) {
          const err = "브라우저 내부 페이지(chrome:// 등)는 탭 캡처가 불가합니다. '전체화면 캡처'를 사용하세요.";
          await setExecState("error", "캡처불가", err);
          await appendLog("error", err);
          return safeRespond({ ok: false, error: err });
        }
        let dataUrl = "";
        try {
          dataUrl = await chrome.tabs.captureVisibleTab(active.windowId, { format: "jpeg", quality: 88 });
        } catch (e1) {
          try {
            dataUrl = await chrome.tabs.captureVisibleTab(active.windowId, { format: "png" });
          } catch (e2) {
            const err = `현재 탭 캡처 실패: ${e2?.message || e1?.message || "창이 최소화되었거나 권한이 없습니다."}`;
            await setExecState("error", "캡처실패", err);
            await appendLog("error", err);
            return safeRespond({ ok: false, error: err });
          }
        }
        return safeRespond(await deliverImageToAi(dataUrl, msg.prompt || "현재 브라우저 탭 캡처입니다. 확인해 주세요.", "브라우저 탭"));
      }
      if (msg.type === "V4_CAPTURE_SCREEN") {
        await setExecState("running", "전체캡처중");
        const mon = Number(msg.monitor ?? 1);
        const res = await callBridge("/exec", { actions: [{ action: "capture_screen", monitor: mon }] }, 25000);
        const r = res?.results?.[0]?.result;
        if (!res?.ok || !r?.ok || !r.dataUrl) {
          const err = r?.error || res?.error || "브릿지 캡처 실패";
          await setExecState("error", "캡처오류", err);
          await appendLog("error", `전체화면 캡처 실패: ${err}`);
          return safeRespond({ ok: false, error: err });
        }
        const label = mon === 0 ? "전체모니터" : `모니터${mon}`;
        return safeRespond(await deliverImageToAi(r.dataUrl, msg.prompt || `PC ${label} 캡처입니다. 확인해 주세요.`, label));
      }
      if (msg.type === "V4_EXEC") {
        const actions = Array.isArray(msg.actions) ? msg.actions : [];
        const batchId = String(msg.batchId || `exec_${Date.now()}`);
        await setExecState("running", `실행중 (0/${actions.length})`, "", { step: 0, total: actions.length, detail: "배치 시작" });
        await appendLog("info", `배치 실행 시작 (${actions.length}개)`);
        const results = [];
        const attachments = [];
        let hasError = false;
        let firstErr = "";

        for (let i = 0; i < actions.length; i++) {
          const act = actions[i];
          const name = String(act?.action || "unknown");
          const detailText = String(act?.command || act?.path || act?.url || act?.selector || "").replace(/\s+/g, " ").slice(0, 90);
          await setExecState("running", `실행중 (${i + 1}/${actions.length}: ${name})`, "", {
            step: i + 1,
            total: actions.length,
            detail: detailText,
          });
          let rawResult;
          if (BROWSER_ACTIONS.has(name)) {
            try {
              rawResult = await runBrowserAction(act, sender?.tab?.id);
            } catch (err) {
              rawResult = { ok: false, error: err?.message || String(err) };
            }
          } else {
            try {
              const bridgeRes = await callBridge("/exec", { actions: [act] }, 130000);
              if (Array.isArray(bridgeRes?.results) && bridgeRes.results.length > 0 && bridgeRes.results[0]?.result !== undefined) {
                rawResult = bridgeRes.results[0].result;
              } else if (bridgeRes && typeof bridgeRes === "object") {
                rawResult = bridgeRes;
              } else {
                rawResult = { ok: false, error: "로컬 브릿지에서 빈 응답을 반환했습니다." };
              }
            } catch (err) {
              rawResult = { ok: false, error: err?.message || String(err) };
            }
          }
          const normalized = normalizeStepResult(name, rawResult);

          // capture_screen / capture_tab / pack_zip 등에서 반환된 dataUrl 파일(이미지/ZIP)을 실제 파일 첨부용으로 분리 수집
          if (
            normalized.ok &&
            typeof normalized.dataUrl === "string" &&
            (normalized.dataUrl.startsWith("data:image/") || normalized.dataUrl.startsWith("data:application/zip")) &&
            act?.attach !== false
          ) {
            attachments.push({
              step: i + 1,
              action: name,
              fileName: normalized.fileName || null,
              monitor: normalized.monitor ?? null,
              tabId: normalized.tabId ?? null,
              width: normalized.width ?? null,
              height: normalized.height ?? null,
              bytes: normalized.bytes ?? normalized.base64Length ?? null,
              mime: normalized.mime || (normalized.dataUrl.startsWith("data:application/zip") ? "application/zip" : "image/jpeg"),
              dataUrl: normalized.dataUrl
            });
            // 텍스트 JSON에서는 거대한 base64 문자열을 제거하고 첨부 예정 메타데이터만 유지
            delete normalized.dataUrl;
            normalized.imageQueuedForAttach = true;
          }

          results.push({ step: i + 1, action: name, ok: normalized.ok, result: normalized });
          if (!normalized.ok) {
            hasError = true;
            if (!firstErr) firstErr = normalized.error || normalized.stderr || "실행 오류";
            await appendLog("error", `[${i + 1}/${actions.length}] ${name} 실패: ${String(normalized.error || normalized.stderr || "").slice(0, 100)}`);
          } else {
            await appendLog("ok", `[${i + 1}/${actions.length}] ${name} 성공`);
          }
        }

        if (hasError) await setExecState("error", "오류발생", firstErr);
        else await setExecState("done", attachments.length ? "첨부전송중" : "완료");

        const metaPayload = sanitizePayload({
          ok: !hasError,
          batchId,
          agentVersion: AGENT_VERSION,
          batchCount: actions.length,
          executed: results.length,
          attachedImagesCount: attachments.length,
          results
        });
        await chrome.storage.local.set({ v4LastExecResponse: metaPayload }).catch(() => {});

        return safeRespond({
          ...metaPayload,
          attachments
        });
      }
      return safeRespond({ ok: false, error: `Unknown message type: ${msg.type}` });
    } catch (e) {
      const err = e?.message || String(e);
      await setExecState("error", "오류", err);
      await appendLog("error", err);
      return safeRespond({ ok: false, error: err });
    }
  })();
  return true;
});
