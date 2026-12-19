import { Coordinator, isAiUrl, conversationKey, digest } from "./jobs.js";
const DEFAULT_PORT = 19074;
const SERVICE_ID = "gnflhs-bridge-v5";
const DOCTOR_HOST = "com.gnflhs.bridge_v5_doctor";
const AGENT_VERSION = "5.2.0";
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

function sanitizePayload(value, depth = 0, ancestors = new WeakSet()) {
  if (value === undefined) return null;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value !== 'object') return String(value);
  if (depth > 16) return '[MaxDepth]';
  if (ancestors.has(value)) return '[Circular]';
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map(v => sanitizePayload(v, depth+1, ancestors));
    return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, sanitizePayload(v, depth+1, ancestors)]));
  } finally { ancestors.delete(value); }
}

function isScriptableUrl(url = "") {
  if (!url) return false;
  if (/^(chrome|edge|chrome-extension|moz-extension|devtools|view-source):/i.test(url)) return false;
  if (/^https?:\/\/chromewebstore\.google\.com\//i.test(url)) return false;
  if (/^about:/i.test(url) && url !== "about:blank") return false;
  return true;
}

const GITHUB_MANUAL_BASE = "https://raw.githubusercontent.com/devoursky-dot/gnfl-hub/main/manuals";

async function fetchRemoteManual() {
  return { ok: false, error: "v5 uses its bundled, version-matched manual" };
}

let logTail = Promise.resolve();
function appendLog(level, msg) {
  logTail = logTail.catch(() => {}).then(async () => {
    const { v5Logs = [] } = await chrome.storage.local.get('v5Logs');
    v5Logs.push({ ts: nowTime(), level: ['info','ok','error','warn'].includes(level) ? level : 'info', msg: String(msg) });
    await chrome.storage.local.set({ v5Logs: v5Logs.slice(-50) });
  });
  return logTail.catch(() => {});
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
    chrome.action.setTitle({ title: `GNFLHS Bridge v${AGENT_VERSION} - ${label || status}` }).catch(() => {});
  } catch {}
}

async function setExecState(status, label, lastError = "", meta = {}) {
  try {
    const prevRes = await chrome.storage.local.get("v5ExecState").catch(() => ({}));
    const prev = prevRes?.v5ExecState || {};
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
    await chrome.storage.local.set({ v5ExecState: stateObj });
    updateActionBadge(status, label);
  } catch {}
}

async function isAutoManageEnabled() {
  const { v5AutoManage } = await chrome.storage.local.get("v5AutoManage");
  return v5AutoManage !== false;
}

async function getActivePort() {
  const { v5BridgePort } = await chrome.storage.local.get("v5BridgePort");
  const p = Number(v5BridgePort);
  if (Number.isInteger(p) && p >= 19074 && p <= 19099) {
    cachedPort = p;
  }
  return cachedPort;
}

async function setActivePort(port) {
  const p = Number(port);
  if (Number.isInteger(p) && p >= 19074 && p <= 19099) {
    cachedPort = p;
    await chrome.storage.local.set({ v5BridgePort: p });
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

async function callBridgeRaw(endpoint, payload = null, timeoutMs = 125000, portOverride = null, owner = `${chrome.runtime.id}:system`) {
  if (endpoint === "/exec") {
    return coordinator.local(payload?.actions || [], `ui_${crypto.randomUUID()}`, { owner });
  }
  const port = portOverride || await getActivePort();
  const pairing = (await chrome.storage.session.get("v5Pairing")).v5Pairing;
  if (!pairing?.token) return { ok: false, status: 403, error: "Native host pairing required" };
  const headers = {
    "Content-Type": "application/json",
    "X-GNFL-Client": "ext-v5",
    "Authorization": `Bearer ${pairing.token}`,
    "X-GNFL-Owner": owner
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
    const res = await sendNativeWithTimeout(DOCTOR_HOST, { cmd }, 45000);
    if (res?.ok) {
      if (res.token) { await chrome.storage.session.set({ v5Pairing: { token: res.token } }); delete res.token; }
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

async function callBridge(endpoint, payload = null, timeoutMs = 125000) {
  const pair = (await chrome.storage.session.get("v5Pairing")).v5Pairing;
  if (!pair?.token) await runDoctor("ensure", "v5 pairing");
  // Never heal/replay a mutation merely because its response was lost.
  return callBridgeRaw(endpoint, payload, timeoutMs);
}

function setupAlarms() {
  try {
    chrome.alarms?.create("v5_poll_alarm", { periodInMinutes: 0.5 });
  } catch {
    try { chrome.alarms?.create("v5_poll_alarm", { periodInMinutes: 1 }); } catch {}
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
  if (alarm?.name === "v5_poll_alarm") {
    const st = await callBridgeRaw("/bridge-status", null, 2500);
    if (!st.ok) {
      await autoEnsureOrHeal("ensure", "백그라운드 워치독 연결 끊김 감지");
    }
    pollCaptureOnce();
  }
});
setupAlarms();
bootEnsureBridge("서비스워커 시작");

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
  const { v5TargetAiTabId } = await chrome.storage.local.get("v5TargetAiTabId");
  if (v5TargetAiTabId && aiTabs.some(t => t.id === Number(v5TargetAiTabId))) return Number(v5TargetAiTabId);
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
    const pong = await sendMessageWithTimeout(tabId, { type: "V5_PING" }, 1500).catch(() => null);
    if (pong?.ok) return true;
  }
  return false;
}

async function ensureAiTabConnected(tabId) {
  const ping = await sendMessageWithTimeout(tabId, { type: "V5_PING" }, 1800).catch(() => null);
  if (ping?.ok) return { ok: true, injected: false };
  const injectedOk = await ensureContentScript(tabId);
  if (!injectedOk) {
    return { ok: false, error: "콘텐츠 스크립트 주입 후에도 V5_PING 응답이 없습니다." };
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

  // 실제 대용량 메시지 전송 전 V5_PING 확인 + 미연결 시 executeScript 자동 폴백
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
    const needsInject = /Receiving end does not exist|Could not establish connection/i.test(errText);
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
      throw new Error("대상 탭 디버거가 사용 중입니다. 기존 작업 완료 후 다시 시도하세요.");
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

// 플로팅 버튼 / 전역 단축키 캡처 큐 폴링 (1.5초 간격)
let pollingBusy = false;
let pollingBusyStartedAt = 0;

async function pollCaptureOnce() {
  if (pollingBusy && Date.now() - pollingBusyStartedAt > 60000) pollingBusy = false;
  if (pollingBusy || doctorPromise || coordinator.active.size) return;
  pollingBusy = true;
  pollingBusyStartedAt = Date.now();
  try {
    // Overlay delivery is explicitly bound to the selected AI tab, never an arbitrary tab.
    const { v5TargetAiTabId } = await chrome.storage.local.get("v5TargetAiTabId");
    if (!v5TargetAiTabId) return;
    const pending = await callBridgeRaw('/capture-pending', null, 3000);
    if (!pending?.hasCapture) return;
    const ctx = await coordinator.context({}, { tabId: v5TargetAiTabId });
    const res = await coordinator.local([{ action: "poll_capture", peek: true }], `poll_${crypto.randomUUID()}`, ctx);
    const cap = res?.results?.[0]?.result?.capture;
    if (cap?.artifactId) {
      const result = { ok: true, batchId: `overlay_${cap.id}`, results: [], attachments: [cap], context: ctx };
      const old = await coordinator.record(ctx);
      if (old.lastResult?.batchId === result.batchId && old.delivery !== 'sent') return;
      await coordinator.save(ctx, { lastResult: result, delivery: 'pending' });
      const sent = await sendMessageToAiTab(ctx.tabId, { type: "V5_DELIVER_RESULT", result, conversationKey: ctx.conversationKey }, { activate: false, timeoutMs: 90000 });
      if (sent?.ok) await coordinator.local([{ action: "ack_capture", id: cap.id }], `ack_${cap.id}`, ctx);
      else await coordinator.save(ctx, { delivery: sent?.uncertain ? 'uncertain' : 'pending' });
    }
  } catch {} finally { pollingBusy = false; }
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

const coordinator = new Coordinator({ raw: callBridgeRaw, browser: runBrowserAction,
  browserActions: BROWSER_ACTIONS, normalize: normalizeStepResult, state: setExecState });
chrome.tabs.onRemoved.addListener(tabId => chrome.storage.session.remove([`v5TabSession:${tabId}`, `v5TabLease:${tabId}`]));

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
      if (sender.id !== chrome.runtime.id || (sender.tab && !isAiUrl(sender.url || sender.tab.url))) {
        return safeRespond({ ok: false, error: "Untrusted message sender" });
      }
      if (msg.type === "V5_CONTEXT") {
        const ctx = await coordinator.context(sender, msg);
        const record = await coordinator.record(ctx);
        return safeRespond({ ok: true, ...ctx, record: { delivery: record.delivery, lastError: record.lastError,
          batchId: record.batchId, lastResult: record.lastResult ? { batchId: record.lastResult.batchId, ok: record.lastResult.ok } : null } });
      }
      if (msg.type === "V5_ARTIFACT_CHUNK") {
        return safeRespond(await coordinator.chunk(msg, await coordinator.context(sender, msg)));
      }
      if (msg.type === "V5_CDP_ATTACH_FILE") {
        const tabId = msg.tabId || sender.tab?.id;
        if (!tabId) return safeRespond({ ok: false, error: "No sender tabId" });
        try {
          const ctx = await coordinator.context(sender, msg);
          if (!/^[a-f0-9]{32}$/.test(String(msg.artifactId || ""))) {
            return safeRespond({ ok: false, error: "Invalid artifactId" });
          }
          const info = await coordinator.api.raw(`/artifact-path/${msg.artifactId}`, null, 5000, null, ctx.owner);
          if (!info?.ok || !info?.path) {
            return safeRespond({ ok: false, error: info?.error || "Artifact path lookup failed" });
          }
          const wantImage = String(info.mime || msg.mime || "").startsWith("image/") || String(info.mime || msg.mime || "").startsWith("video/");
          await withDebugger(tabId, async (send) => {
            await send("DOM.enable", {});
            const doc = await send("DOM.getDocument", { depth: -1, pierce: true });
            const q = await send("DOM.querySelectorAll", { nodeId: doc.root.nodeId, selector: 'input[type="file"]' });
            const nodeIds = q?.nodeIds || [];
            if (!nodeIds.length) throw new Error("No file input found in DOM");
            let chosenId = null;
            for (const nid of nodeIds) {
              const desc = await send("DOM.describeNode", { nodeId: nid }).catch(() => null);
              const attrs = desc?.node?.attributes || [];
              const accIdx = attrs.indexOf("accept");
              const accVal = accIdx >= 0 ? String(attrs[accIdx + 1] || "").toLowerCase() : "";
              if (wantImage && accVal.includes("image/")) { chosenId = nid; break; }
              if (!wantImage && !accVal.includes("image/*,video/*")) { chosenId = nid; break; }
            }
            if (!chosenId) chosenId = wantImage && nodeIds.length > 1 ? nodeIds[1] : nodeIds[0];
            await send("DOM.setFileInputFiles", { nodeId: chosenId, files: [info.path] });
          }, 5000);
          return safeRespond({ ok: true, via: "cdp-setFileInputFiles", path: info.path });
        } catch (err) {
          return safeRespond({ ok: false, error: String(err?.message || err) });
        }
      }
      if (msg.type === "V5_TRUSTED_SUBMIT") {
        const tabId = msg.tabId || sender.tab?.id;
        if (!tabId) return safeRespond({ ok: false, error: "No sender tabId" });
        try {
          await chrome.tabs.update(tabId, { active: true }).catch(() => {});
          await withDebugger(tabId, async (send) => {
            if (typeof msg.x === "number" && typeof msg.y === "number" && msg.x > 0 && msg.y > 0) {
              await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: msg.x, y: msg.y, button: "none" });
              await send("Input.dispatchMouseEvent", { type: "mousePressed", x: msg.x, y: msg.y, button: "left", clickCount: 1 });
              await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: msg.x, y: msg.y, button: "left", clickCount: 1 });
              await new Promise(r => setTimeout(r, 120));
            }
            await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }); await send("Input.dispatchKeyEvent", { type: "char", text: "\r", unmodifiedText: "\r", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
            await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
          }, 8000);
          return safeRespond({ ok: true, x: msg.x || 0, y: msg.y || 0 });
        } catch (err) {
          return safeRespond({ ok: false, error: String(err?.message || err), x: msg.x || 0, y: msg.y || 0 });
        }
      }
      if (msg.type === "V5_DELIVERY_BEGIN") {
        const ctx = await coordinator.context(sender, msg);
        await coordinator.lease(ctx);
        return safeRespond({ ok: true });
      }
      if (msg.type === "V5_DELIVERY_STATE") {
        const ctx = await coordinator.context(sender, msg);
        await coordinator.save(ctx, { delivery: String(msg.delivery), pendingText: msg.text || null });
        if (msg.release) await coordinator.release(ctx);
        return safeRespond({ ok: true });
      }
      if (msg.type === "V5_EXEC") {
        const ctx = await coordinator.context(sender, msg);
        const pair = (await chrome.storage.session.get("v5Pairing")).v5Pairing;
        if (!pair?.token) {
          const paired = await runDoctor("ensure", "작업 전 연결");
          if (!paired?.ok) {
            return safeRespond({ ok: false, error: paired?.error || "Native host pairing required" });
          }
        }
        return safeRespond(await coordinator.start(msg, ctx));
      }
      if (msg.type === "V5_BATCH_STATUS") {
        return safeRespond(await coordinator.status(String(msg.batchId), await coordinator.context(sender, msg)));
      }
      if (msg.type === "V5_RESEND_LAST_RESULT") {
        const tabId = msg.tabId || sender.tab?.id || await resolveTargetAiTabId();
        const ctx = await coordinator.context(sender, { ...msg, tabId });
        const record = await coordinator.record(ctx);
        if (!record.lastResult) return safeRespond({ ok: false, error: "이 대화에 보관된 실행 결과가 없습니다." });
        const sent = await sendMessageToAiTab(ctx.tabId, { type: "V5_DELIVER_RESULT", result: record.lastResult,
          conversationKey: ctx.conversationKey, manualRetry: true }, { activate: true, timeoutMs: 120000 });
        if (sent?.ok && typeof record.lastResult.batchId === "string" && record.lastResult.batchId.startsWith("overlay_")) {
          const capId = Number(record.lastResult.batchId.slice("overlay_".length));
          if (Number.isFinite(capId)) {
            await coordinator.local([{ action: "ack_capture", id: capId }], `ack_${capId}`, ctx).catch(() => {});
          }
        }
        return safeRespond(sent);
      }
      if (msg.type === "V5_CAPTURE_SCREEN" || msg.type === "V5_CAPTURE_TO_AI") {
        if (!(await chrome.storage.session.get('v5Pairing')).v5Pairing?.token) await runDoctor('ensure', '캡처 전 연결');
        const tabId = msg.tabId || await resolveTargetAiTabId();
        const ctx = await coordinator.context({}, { tabId });
        const act = msg.type === "V5_CAPTURE_SCREEN" ? { action: "capture_screen", monitor: Number(msg.monitor ?? 1) }
          : { action: "capture_tab", tabId: (await getActiveTabSafe())?.id };
        const result = await coordinator.enqueue({ batchId: `capture_${crypto.randomUUID()}`, actions: [act] }, ctx);
        if (!result.ok) return safeRespond(result);
        return safeRespond(await sendMessageToAiTab(ctx.tabId, { type: "V5_DELIVER_RESULT", result, conversationKey: ctx.conversationKey }, { activate: false, timeoutMs: 120000 }));
      }
      if (msg.type === "V5_STATUS") {
        const st = await callBridgeRaw("/bridge-status", null, 3500);
        const cur = (await chrome.storage.local.get("v5ExecState").catch(() => ({})))?.v5ExecState;
        if (st.ok) {
          consecutiveStatusFails = 0;
          if (st.supervisorPort) await setActivePort(st.supervisorPort);
          await chrome.storage.local.set({
            v5BridgeState: {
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
          v5BridgeState: {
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
                v5BridgeState: {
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
      if (msg.type === "V5_HEAL_BRIDGE") {
        const res = await autoEnsureOrHeal("heal", "사용자 수동 자가복구 요청", { bypassCooldown: true });
        return safeRespond(res);
      }
      if (msg.type === "V5_START_BRIDGE") {
        const res = await autoEnsureOrHeal("ensure", "브릿지 자동 실행 요청", { bypassCooldown: true });
        return safeRespond(res);
      }
      if (msg.type === "V5_FOCUS_SENDER_TAB") {
        const tabId = sender?.tab?.id || msg.tabId;
        if (tabId) {
          const tab = await chrome.tabs.get(tabId).catch(() => null);
          if (tab?.windowId) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
          await chrome.tabs.update(tabId, { active: true }).catch(() => {});
          await sleep(200);
        }
        return safeRespond({ ok: true, tabId: tabId || null });
      }
      if (msg.type === "V5_FORCE_SCAN_EXEC") {
        const targetTabId = await resolveTargetAiTabId(msg.tabId || null);
        if (!targetTabId) {
          await appendLog("error", "명령 스캔 실패: 열린 AI 탭이 없습니다.");
          return safeRespond({ ok: false, error: "열린 AI 탭이 없습니다." });
        }
        await setExecState("running", "명령스캔중");
        const res = await sendMessageToAiTab(targetTabId, { type: "V5_FORCE_SCAN_EXEC", forceRepeat: Boolean(msg.forceRepeat) }, { activate: true, timeoutMs: 140000 });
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
      if (msg.type === "V5_POLL_CAPTURE") {
        pollCaptureOnce();
        return safeRespond({ ok: true });
      }
      if (msg.type === "V5_LIST_AI_TABS") {
        return safeRespond({ ok: true, tabs: await getAiTabs() });
      }
      if (msg.type === "V5_LIST_MONITORS") {
        const res = await callBridge("/exec", { actions: [{ action: "list_monitors" }] }, 6000)
          .catch(e => ({ ok: false, error: e?.message || "모니터 목록 조회 실패" }));
        return safeRespond(res?.results?.[0]?.result || res || { ok: false, error: "모니터 목록 조회 실패" });
      }
      if (msg.type === "V5_LAUNCH_OVERLAY") {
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
      if (msg.type === "V5_HOT_SWAP") {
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
      if (msg.type === "V5_FETCH_MANUAL") {
        const fetched = await fetchRemoteManual(msg.version || AGENT_VERSION);
        return safeRespond(fetched);
      }
      if (msg.type === "V5_SEND_MANUAL") {
        const targetTabId = await resolveTargetAiTabId(msg.tabId || null);
        if (!targetTabId) {
          await appendLog("error", "매뉴얼 전송 실패: 열린 AI 탭이 없습니다.");
          return safeRespond({ ok: false, error: "열린 AI 탭이 없습니다." });
        }
        await setExecState("running", "매뉴얼전송중");
        const res = await sendMessageToAiTab(targetTabId, { type: "V5_SEND_MANUAL" }, { activate: true, timeoutMs: 15000 });
        if (res?.ok) {
          await setExecState("done", "매뉴얼전송");
          await appendLog("ok", `AI 탭(${targetTabId})에 v${AGENT_VERSION} 매뉴얼 전송 완료`);
        } else {
          await setExecState("error", "매뉴얼오류", res?.error || "전송 실패");
          await appendLog("error", `매뉴얼 전송 실패: ${res?.error || "알 수 없는 오류"}`);
        }
        return safeRespond(res);
      }
      if (msg.type === "V5_LOG") {
        await appendLog(msg.level || "info", `${sender.tab ? "탭 " + sender.tab.id + " · " : ""}${msg.msg || ""}`);
        return safeRespond({ ok: true });
      }
      if (msg.type === "V5_CLEAR_LOGS") {
        await chrome.storage.local.set({ v5Logs: [] });
        return safeRespond({ ok: true });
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
