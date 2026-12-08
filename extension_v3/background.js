import { schoolAiHealth, schoolJobStatus, startSchoolJob, uploadSchoolInput, downloadSchoolResult, getSchoolFile } from './school-ai.js';
import { LOCAL_BRIDGE_URL, connectLocalBridge, resetLocalBridge, stopLocalBridge } from './local-bridge-auth.js';

const AGENT_VERSION = chrome.runtime.getManifest().version;
let consecutiveAutoErrors = 0;
const MAX_AUTO_ERRORS = 3;
let isAutoRunning = false;

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

const BADGE_STYLES = {
  run:  { text: 'RUN',  color: '#2563eb', title: 'devoursky-AI-agent: 명령 실행 중...' },
  auto: { text: 'AUTO', color: '#0284c7', title: 'devoursky-AI-agent: 브릿지 정상 · 오토파일럿 ON' },
  on:   { text: 'ON',   color: '#059669', title: 'devoursky-AI-agent: 브릿지 정상 · 대기 중' },
  warn: { text: 'WARN', color: '#d97706', title: 'devoursky-AI-agent: 주의' },
  err:  { text: 'ERR',  color: '#dc2626', title: 'devoursky-AI-agent: 실행 오류' },
  off:  { text: 'OFF',  color: '#dc2626', title: 'devoursky-AI-agent: 브릿지 연결 끊김' }
};

let lastAlertKey = '';
let alertPopupWindowId = null;

async function openAlertPopup(kind, detail = '') {
  const key = `${kind}:${detail}`;
  const alertPayload = { kind, detail: String(detail || ''), time: new Date().toLocaleTimeString() };
  await chrome.storage.local.set({ lastAlertInfo: alertPayload }).catch(() => {});
  if (alertPopupWindowId != null) {
    try {
      await chrome.windows.get(alertPopupWindowId);
      await chrome.windows.update(alertPopupWindowId, { focused: true });
      lastAlertKey = key;
      return;
    } catch { alertPopupWindowId = null; }
  }
  if (lastAlertKey === key) return;
  lastAlertKey = key;
  try {
    const win = await chrome.windows.create({
      url: chrome.runtime.getURL('alert-popup.html'),
      type: 'popup',
      width: 400,
      height: 255,
      focused: true
    });
    alertPopupWindowId = win?.id ?? null;
  } catch {}
}

chrome.windows.onRemoved.addListener((winId) => {
  if (winId === alertPopupWindowId) alertPopupWindowId = null;
});

async function setActionBadge(kind, detail = '') {
  const st = BADGE_STYLES[kind] || BADGE_STYLES.off;
  const title = detail ? `${st.title} — ${String(detail).slice(0, 120)}` : st.title;
  await chrome.action.setBadgeText({ text: st.text }).catch(() => {});
  await chrome.action.setBadgeBackgroundColor({ color: st.color }).catch(() => {});
  await chrome.action.setBadgeTextColor({ color: '#ffffff' }).catch(() => {});
  await chrome.action.setTitle({ title }).catch(() => {});
  if (kind === 'warn' || kind === 'err' || kind === 'off') {
    await openAlertPopup(kind, detail || st.title);
  } else if (kind === 'on' || kind === 'auto') {
    lastAlertKey = '';
  }
}

async function refreshBridgeBadge() {
  try {
    const [pingRes, cfg] = await Promise.all([
      requestBridge('/exec', { action: 'ping' }, 3500),
      getConfig()
    ]);
    if (pingRes && pingRes.ok === true) {
      await setActionBadge(cfg.autoPilot ? 'auto' : 'on');
      return true;
    }
    await setActionBadge('err', pingRes?.error || '브릿지 응답 오류');
    return false;
  } catch (err) {
    await setActionBadge('off', err?.message || '연결 실패');
    return false;
  }
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create('bridge_health_check', { periodInMinutes: 1 });
  void refreshBridgeBadge();
});
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create('bridge_health_check', { periodInMinutes: 1 });
  void refreshBridgeBadge();
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm?.name === 'bridge_health_check') void refreshBridgeBadge();
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.autoPilot) void refreshBridgeBadge();
});
chrome.alarms.create('bridge_health_check', { periodInMinutes: 1 });
void refreshBridgeBadge();

async function getConfig() {
  const cfg = await chrome.storage.local.get({
    pcName: 'LocalPC',
    autoPilot: false,
    autoSubmitResult: true,
    autoSaveMemory: true,
    enabledAi: { gemini: true, chatgpt: true, claude: true }
  });
  return cfg;
}

const ASYNC_BRIDGE_ACTIONS = new Set([
  'aider', 'audio_transcribe', 'powershell', 'vision_analyze', 'extract_keyframes',
  'pdf_to_images', 'tts_speak', 'save_chat_turn', 'save_chat_batch', 'save_knowledge',
  'recall_memory', 'run_plugin'
]);

function bridgeAddress(companion = false) {
  return companion ? 'http://127.0.0.1:18962' : LOCAL_BRIDGE_URL;
}

async function requestBridge(endpoint, payload, timeoutMs, companion = false, _retried = false) {
  const base = bridgeAddress(companion);
  const token = await connectLocalBridge();
  const service = companion ? '추가 서비스' : '메인 브릿지';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(base + endpoint, {
      method: payload === null ? 'GET' : 'POST',
      headers: {
        'Content-Type': 'application/json',
        [companion ? 'X-Agent-Token' : 'X-Bridge-Token']: token
      },
      body: payload === null ? undefined : JSON.stringify(payload),
      redirect: 'error',
      signal: controller.signal
    });
    if (res.status === 401) {
      resetLocalBridge();
      throw new Error(`${service} 자동 연결 실패. 같은 Windows 계정으로 브릿지를 다시 시작하세요.`);
    }
    const data = await res.json();
    if (!res.ok) {
      throw new Error(`${service} HTTP ${res.status}: ${data.error || '요청 실패'}`);
    }
    return data;
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error(`${service} 응답 시간 초과 (${timeoutMs / 1000}초) · ${payload?.action || endpoint}`);
    }
    if (err instanceof TypeError) {
      if (!companion && !_retried) {
        try { resetLocalBridge(); await connectLocalBridge(); return await requestBridge(endpoint, payload, timeoutMs, false, true); } catch (_) {}
      }
      const detail = '이 PC에서 브릿지를 시작했는지 확인하세요.';
      throw new Error(`${service} 연결 실패 (${base}). ${detail}`);
    }
    if (err instanceof SyntaxError) throw new Error(`${service} 응답 형식 오류 (${base}).`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function callLocalBridge(payload) {
  if (!ASYNC_BRIDGE_ACTIONS.has(payload.action)) return requestBridge('/exec', payload, 20000);
  const started = await requestBridge('/tasks/start', payload, 10000);
  const deadline = Date.now() + 275000;
  while (Date.now() < deadline) {
    const status = await requestBridge('/tasks/status', { taskId: started.taskId }, 10000);
    if (status.done) return status.result;
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  return { ok: false, error: '브릿지 작업이 진행 중입니다. 중복 실행 전에 대상 PC를 확인하세요.', taskId: started.taskId };
}

async function checkBridges() {
  const [main, companion] = await Promise.allSettled([
    requestBridge('/exec', { action: 'ping' }, 5000),
    requestBridge('/health', null, 5000, true)
  ]);
  return {
    ok: main.status === 'fulfilled' && main.value.ok === true,
    data: main.value,
    error: main.reason?.message || main.value?.error,
    companionOk: companion.status === 'fulfilled' && companion.value.ok === true && companion.value.port === 18962,
    companionError: companion.reason?.message || companion.value?.error
  };
}

function tabAccessError(tab, cause) {
  const message = String(cause?.message || cause);
  const protectedPage = !isWebTab(tab) || /extensions gallery|chromewebstore|cannot access a chrome|blocked by policy/i.test(message);
  const loadFailed = /error page|net::ERR/i.test(message);
  const needsSitePermission = !protectedPage && !loadFailed && /permission|cannot access contents|cannot access page|blocked|not allowed/i.test(message);
  const error = new Error(protectedPage ? 'Chrome 보호 페이지 또는 조직 정책으로 본문과 입력을 제어할 수 없습니다.'
    : loadFailed ? 'Chrome에 사이트 로드 오류가 표시됩니다. 해당 탭에서 연결 오류를 먼저 확인하세요.'
    : needsSitePermission ? '이 사이트의 접근 권한을 확인하세요. 사이드 패널에서 사이트 접근을 허용하거나 Chrome의 사이트 액세스 설정을 확인하세요.'
    : message);
  error.needsSitePermission = needsSitePermission;
  return error;
}

async function sendMessageToTabSafe(tabId, message) {
  if (!tabId) throw new Error('유효한 대상 탭 ID가 없습니다.');
  const send = () => chrome.tabs.sendMessage(tabId, message, { frameId: 0 });
  try {
    return await send();
  } catch (err) {
    const detail = String(err?.message || err);
    if (!/Receiving end does not exist|Could not establish connection|message port closed/i.test(detail)) throw err;
    const tab = await chrome.tabs.get(tabId);
    if (!isWebTab(tab)) throw tabAccessError(tab, err);
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
      return await send();
    } catch (error) {
      throw tabAccessError(tab, error);
    }
  }
}

function isAiEnabledForUrl(url = '', enabledAi = { gemini: true, chatgpt: true, claude: true }) {
  if (url.includes('gemini.google.com')) return enabledAi?.gemini !== false;
  if (url.includes('chatgpt.com') || url.includes('chat.openai.com')) return enabledAi?.chatgpt !== false;
  if (url.includes('claude.ai')) return enabledAi?.claude !== false;
  return true;
}

function isSupportedAiUrl(url = '') {
  return /^https:\/\/(gemini\.google\.com|chatgpt\.com|chat\.openai\.com|claude\.ai)(?:[/?#]|$)/i.test(url);
}

function getAiProviderRank(url = '') {
  if (url.includes('gemini.google.com')) return 1;
  if (url.includes('chatgpt.com') || url.includes('chat.openai.com')) return 2;
  if (url.includes('claude.ai')) return 3;
  return 99;
}

async function findBestAiTab(preferredTabId = null) {
  if (preferredTabId) {
    try {
      const pref = await chrome.tabs.get(preferredTabId);
      if (pref && isSupportedAiUrl(pref.url)) return pref;
    } catch (_) {}
  }
  const [activeFocused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (activeFocused && isSupportedAiUrl(activeFocused.url)) return activeFocused;
  const allTabs = await chrome.tabs.query({});
  const aiTabs = allTabs.filter(t => t && isSupportedAiUrl(t.url));
  if (!aiTabs.length) return null;
  aiTabs.sort((a, b) => ((b.active ? 1 : 0) - (a.active ? 1 : 0)) || ((b.lastAccessed || 0) - (a.lastAccessed || 0)) || (getAiProviderRank(a.url) - getAiProviderRank(b.url)));
  return aiTabs[0];
}

async function findAllAiTabs() {
  const allTabs = await chrome.tabs.query({});
  return allTabs.filter(t => t && isSupportedAiUrl(t.url));
}

async function captureTabScreenshot(tabId, cropRect = null, dpr = 1, maxWidth = 1280) {
  const tab = await chrome.tabs.get(tabId);
  const verifyActiveTab = async () => {
    const [active] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
    if (active?.id !== tabId) throw new Error('캡처 중 활성 탭이 바뀌었습니다. 원하는 탭에서 다시 캡처하세요.');
  };
  const win = await chrome.windows.get(tab.windowId);
  if (!win.focused) await chrome.windows.update(tab.windowId, { focused: true });
  if (!tab.active) {
    await chrome.tabs.update(tabId, { active: true });
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  await verifyActiveTab();
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  await verifyActiveTab();
  const resp = await fetch(dataUrl);
  const bitmap = await createImageBitmap(await resp.blob());
  let sx = 0, sy = 0, sw = bitmap.width, sh = bitmap.height;
  if (cropRect && cropRect.width > 0 && cropRect.height > 0) {
    sx = Math.max(0, Math.round(cropRect.x * dpr));
    sy = Math.max(0, Math.round(cropRect.y * dpr));
    sw = Math.min(bitmap.width - sx, Math.round(cropRect.width * dpr));
    sh = Math.min(bitmap.height - sy, Math.round(cropRect.height * dpr));
  }
  const scale = sw > maxWidth ? maxWidth / sw : 1;
  const dw = Math.max(1, Math.round(sw * scale));
  const dh = Math.max(1, Math.round(sh * scale));
  const canvas = new OffscreenCanvas(dw, dh);
  canvas.getContext('2d').drawImage(bitmap, sx, sy, sw, sh, 0, 0, dw, dh);
  const outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.82 });
  const bytes = new Uint8Array(await outBlob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return {
    ok: true,
    capturedUrl: tab.url,
    capturedTitle: tab.title,
    mimeType: 'image/jpeg',
    width: dw,
    height: dh,
    sizeKB: Math.round(bytes.length / 1024),
    base64DataUrl: `data:image/jpeg;base64,${btoa(binary)}`
  };
}

async function pasteImageToAiTab(base64DataUrl, preferredTabId = null) {
  const target = await findBestAiTab(preferredTabId);
  if (!target) return { ok: false, error: '열린 AI 대화창(Gemini / ChatGPT / Claude) 탭이 없습니다.' };
  await chrome.windows.update(target.windowId, { focused: true }).catch(() => {});
  await chrome.tabs.update(target.id, { active: true }).catch(() => {});
  await new Promise(r => setTimeout(r, 200));
  const res = await sendMessageToTabSafe(target.id, { type: 'PASTE_IMAGE_EVENT', base64DataUrl });
  return { ...res, targetUrl: target.url, targetTitle: target.title };
}

async function recordAiIo(direction, source, text) {
  const clean = String(text || '').trim();
  if (!clean) return;
  const entry = { direction, source, text: clean.slice(0, 2000), time: new Date().toLocaleTimeString() };
  try {
    const { aiIoHistory = [] } = await chrome.storage.session.get({ aiIoHistory: [] });
    const next = [entry, ...aiIoHistory].slice(0, 24);
    await chrome.storage.session.set({ aiIoHistory: next });
  } catch (_) {}
  chrome.runtime.sendMessage({ type: 'AI_IO_EVENT', entry }).catch(() => {});
}

async function injectTextToAiTab(text, autoSubmit = false, preferredTabId = null) {
  void recordAiIo('in', 'AI 입력', text);
  const target = await findBestAiTab(preferredTabId);
  if (!target) return { ok: false, error: '열린 AI 대화창(Gemini / ChatGPT / Claude) 탭이 없습니다.' };
  await chrome.windows.update(target.windowId, { focused: true }).catch(() => {});
  await chrome.tabs.update(target.id, { active: true }).catch(() => {});
  await new Promise(r => setTimeout(r, 180));
  const res = await sendMessageToTabSafe(target.id, { type: 'INJECT_AI_RESULT', text, autoSubmit });
  return { ...res, targetUrl: target.url, targetTitle: target.title };
}

function isWebTab(tab) {
  return Boolean(tab?.id && /^https?:\/\//i.test(tab.url || ''));
}

async function rememberWorkingTab(id) {
  await chrome.storage.session.set({ workingTabId: id });
}

async function resolveWorkingTabId(explicitTabId = null) {
  if (explicitTabId) return explicitTabId;
  const { workingTabId } = await chrome.storage.session.get('workingTabId');
  if (workingTabId) {
    const saved = await chrome.tabs.get(workingTabId).catch(() => null);
    if (isWebTab(saved)) return saved.id;
  }
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return isWebTab(active) ? active.id : null;
}

function tabInfo(tab) {
  return { tabId: tab.id, windowId: tab.windowId, url: tab.url, title: tab.title || '', active: Boolean(tab.active) };
}

async function listWebTabs() {
  const tabs = (await chrome.tabs.query({})).filter(isWebTab).map(tabInfo);
  const workingTabId = await resolveWorkingTabId();
  return { ok: true, tabs, workingTabId };
}

async function selectWebTab(id) {
  if (!Number.isInteger(Number(id)) || Number(id) <= 0) throw new Error('list_tabs에서 확인한 tabId를 지정하세요.');
  const tab = await chrome.tabs.get(Number(id));
  if (!isWebTab(tab)) throw new Error('HTTP(S) 웹 탭만 제어할 수 있습니다.');
  await chrome.tabs.update(tab.id, { active: true });
  await rememberWorkingTab(tab.id);
  return { ok: true, ...tabInfo({ ...tab, active: true }) };
}

function parseWebAddress(value) {
  let url;
  try {
    url = new URL(typeof value === 'string' ? value.trim() : '');
  } catch (_) {
    throw new Error('https:// 또는 http://로 시작하는 전체 사이트 주소를 입력하세요.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('사용자 이름이나 비밀번호를 포함하지 않은 HTTP(S) 주소만 열 수 있습니다.');
  }
  return url.href;
}

async function waitForOpenedPage(tabId) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === 'complete' && !tab.pendingUrl) {
      if (!isWebTab(tab)) return { ok: false, ...tabInfo(tab), error: '브라우저가 웹페이지를 열지 못했습니다.' };
      try {
        const ready = await sendMessageToTabSafe(tabId, { type: 'CHECK_DOM_READY' });
        if (ready?.ok) return { ok: true, ...tabInfo(tab), controlAvailable: true };
      } catch (error) {
        return { ok: true, ...tabInfo(tab), controlAvailable: false,
          error: error.message, needsSitePermission: error.needsSitePermission === true };
      }
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return { ok: false, tabId, error: '페이지가 로드되지 않았거나 확장프로그램으로 제어할 수 없습니다.' };
}

async function runActionBatch(batch, explicitTabId = null, sourceAiTabId = null) {
  const actions = Array.isArray(batch?.actions) ? batch.actions : [];
  const results = [];
  let workingTabId = await resolveWorkingTabId(explicitTabId);
  let lastScreenshot = null;
  const bridgeActionSet = new Set([
    'ping', 'get_system_status', 'write_file', 'append_file', 'read_file', 'read_image_base64', 'list_dir',
    'powershell', 'aider', 'save_screenshot', 'vision_analyze', 'audio_transcribe', 'pdf_to_images',
    'extract_keyframes', 'save_chat_turn', 'save_chat_batch', 'save_knowledge', 'recall_memory',
    'save_manual', 'load_manual', 'tts_speak', 'patch_file', 'list_plugins', 'save_plugin', 'run_plugin', 'get_storage_config', 'set_storage_config'
  ]);

  for (let i = 0; i < actions.length; i++) {
    const step = actions[i];
    const act = step?.action;
    chrome.runtime.sendMessage({ type: 'BRIDGE_ACTIVITY_EVENT', entry: { time: new Date().toLocaleTimeString(), source: '실행', state: 'running', message: `▶ [${i + 1}/${actions.length}] ${act} 시작` } }).catch(() => {});
    let stepResult;
    try {
      if (act === 'reload_extension') {
        stepResult = { ok: true, reloading: true };
        setTimeout(() => chrome.runtime.reload(), 500);
      } else if (act === 'list_tabs') {
        stepResult = { ...await listWebTabs(), workingTabId };
      } else if (act === 'select_tab') {
        stepResult = await selectWebTab(step.tabId);
        workingTabId = stepResult.tabId;
      } else if (act === 'school_ai_request') {
        stepResult = await requestSchoolModel(step, workingTabId, sourceAiTabId);
      } else if (act === 'school_ai_status') {
        const job = await schoolJobStatus(step.jobId);
        stepResult = { ...job, jobId: step.jobId, ok: job.state !== 'failed' };
      } else if (act === 'school_ai_download') {
        const download = await downloadSchoolResult(step.fileId);
        stepResult = await downloadResult(download.downloadId, Date.now() + 18000);
      } else if (act === 'school_ai_attach_result') {
        const target = await v261Target(step.aiTabId ?? sourceAiTabId);
        if (target.error) throw new Error(target.error);
        const item = await getSchoolFile(step.fileId);
        if (!await v261Consent(target.tab, `학교 AI 결과 파일을 이 대화창에 첨부합니다.\n${item.name}`)) {
          throw new Error('결과 파일 첨부를 취소했습니다.');
        }
        stepResult = await sendMessageToTabSafe(target.tab.id, {
          type: 'ATTACH_AI_FILE', expectedUrl: target.tab.url, item
        });
      } else if (act === 'upload_to_ai' || act === 'v261_attach_file') {
        stepResult = await uploadToAi(step, workingTabId, sourceAiTabId);
      } else if (act === 'download_ai_file' || act === 'v261_download_ai_file') {
        stepResult = await downloadAiFile(step, sourceAiTabId);
      } else if (act === 'open_url') {
        const url = parseWebAddress(step.url);
        const tab = await chrome.tabs.create({ url, active: true });
        workingTabId = tab.id;
        stepResult = await waitForOpenedPage(workingTabId);
        if (stepResult.ok) await rememberWorkingTab(workingTabId);
      } else if (act === 'navigate' || act === 'goto') {
        const tabId = step.tabId == null ? workingTabId : Number(step.tabId);
        if (!Number.isInteger(tabId) || tabId <= 0) throw new Error('대상 tabId를 지정하세요.');
        const url = parseWebAddress(step.url);
        await chrome.tabs.update(tabId, { url, active: step.active !== false });
        workingTabId = tabId;
        stepResult = await waitForOpenedPage(tabId);
        if (stepResult.ok) await rememberWorkingTab(tabId);
      } else if (act === 'reload_tab' || act === 'reload') {
        const tabId = step.tabId == null ? workingTabId : Number(step.tabId);
        if (!Number.isInteger(tabId) || tabId <= 0) throw new Error('대상 tabId를 지정하세요.');
        await chrome.tabs.reload(tabId, { bypassCache: step.bypassCache !== false });
        await new Promise(r => setTimeout(r, 250));
        workingTabId = tabId;
        stepResult = await waitForOpenedPage(tabId);
        if (stepResult.ok) await rememberWorkingTab(tabId);
      } else if (act === 'close_tab') {
        const tabId = step.tabId == null ? workingTabId : Number(step.tabId);
        if (!Number.isInteger(tabId) || tabId <= 0) throw new Error('닫을 tabId를 지정하세요.');
        await chrome.tabs.remove(tabId);
        if (workingTabId === tabId) workingTabId = null;
        stepResult = { ok: true, closedTabId: tabId };
      } else if (act === 'focus_tab') {
        const tabId = step.tabId == null ? workingTabId : Number(step.tabId);
        if (!Number.isInteger(tabId) || tabId <= 0) throw new Error('포커스할 tabId를 지정하세요.');
        const tab = await chrome.tabs.get(tabId);
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
        await chrome.tabs.update(tabId, { active: true });
        workingTabId = tabId;
        await rememberWorkingTab(tabId);
        stepResult = { ok: true, ...tabInfo({ ...tab, active: true }) };
      } else if (act === 'evaluate_js' || act === 'eval_js') {
        const tabId = step.tabId == null ? workingTabId : Number(step.tabId);
        if (!Number.isInteger(tabId) || tabId <= 0) throw new Error('먼저 웹 탭을 열거나 tabId를 지정하세요.');
        const tab = await chrome.tabs.get(tabId);
        if (!isWebTab(tab)) throw new Error('HTTP(S) 웹 탭에서만 JS를 실행할 수 있습니다.');
        const code = String(step.code ?? step.expression ?? step.script ?? '').trim();
        if (!code) throw new Error('실행할 code 또는 expression이 비어 있습니다.');
        const world = step.world === 'ISOLATED' ? 'ISOLATED' : 'MAIN';
        try {
          const execRes = await chrome.scripting.executeScript({
            target: { tabId },
            world,
            func: async (src) => {
              const fn = new Function('return (async () => { return (' + src + '); })()');
              try {
                return { ok: true, value: await fn() };
              } catch (syntaxErr) {
                const fnBlock = new Function('return (async () => {' + src + '})()');
                return { ok: true, value: await fnBlock() };
              }
            },
            args: [code]
          });
          const out = execRes?.[0]?.result;
          stepResult = out && typeof out === 'object' ? { tabId, url: tab.url, ...out } : { ok: true, tabId, url: tab.url, value: out };
        } catch (scriptErr) {
          const debuggee = { tabId };
          try {
            await chrome.debugger.attach(debuggee, '1.3');
            const evalOut = await chrome.debugger.sendCommand(debuggee, 'Runtime.evaluate', {
              expression: code,
              awaitPromise: true,
              returnByValue: true
            });
            if (evalOut?.exceptionDetails) {
              stepResult = { ok: false, tabId, error: evalOut.exceptionDetails.text || 'JS 실행 예외', details: evalOut.exceptionDetails };
            } else {
              stepResult = { ok: true, tabId, url: tab.url, viaDebugger: true, value: evalOut?.result?.value };
            }
          } finally {
            await chrome.debugger.detach(debuggee).catch(() => {});
          }
        }
      } else if (V261_ACTIONS.has(act)) {
        stepResult = await v261Execute(step);
      } else if (act === 'get_browser_context') {
        const id = Number(step.tabId || workingTabId);
        if (!Number.isInteger(id) || id <= 0) stepResult = {ok:false,error:'NO_TARGET_TAB'};
        else {
          const tab=await chrome.tabs.get(id);
          stepResult={ok:true,tabId:tab.id,url:tab.url||'',title:tab.title||'',active:!!tab.active};
        }
      } else if (act === 'list_ai_tabs') {
        const tabs=await chrome.tabs.query({});
        stepResult={ok:true,tabs:tabs.filter(t=>isSupportedAiUrl(t.url||'')).map(t=>({tabId:t.id,title:t.title||'',url:t.url||'',active:!!t.active}))};
      } else if (act === 'send_image_to_gemini' || act === 'send_image_to_ai') {
        const imgRes = await callLocalBridge({ action: 'read_image_base64', path: step.path });
        if (imgRes?.ok && imgRes.base64DataUrl) {
          const pasteRes = await pasteImageToAiTab(imgRes.base64DataUrl);
          stepResult = pasteRes?.ok ? { ok: true, attachedPath: imgRes.path, targetUrl: pasteRes.targetUrl } : pasteRes;
        } else {
          stepResult = { ok: false, error: imgRes?.error || '이미지 로드 실패' };
        }
      } else if (bridgeActionSet.has(act)) {
        stepResult = await callLocalBridge((act === 'save_screenshot' && lastScreenshot) ? { ...step, base64DataUrl: lastScreenshot.base64DataUrl } : step);
      } else if (act === 'capture_screenshot') {
        let cropRect = null, dpr = 1;
        if (step.selector || step.id || step.text || typeof step.ai_id === 'number') {
          const rectRes = await sendMessageToTabSafe(workingTabId, { type: 'EXEC_DOM_ACTION', step: { ...step, action: 'get_rect' } });
          if (rectRes?.ok) { cropRect = rectRes.rect; dpr = rectRes.dpr || 1; }
        }
        const shot = await captureTabScreenshot(workingTabId, cropRect, dpr, step.maxWidth || 1280);
        lastScreenshot = shot;
        let savedPath = null;
        let saveError = null;
        try {
          const saveRes = await callLocalBridge({ action: 'save_screenshot', filename: step.filename || `capture_${Date.now()}.jpg`, base64DataUrl: shot.base64DataUrl });
          if (saveRes?.ok) savedPath = saveRes.path;
          else saveError = saveRes?.error || '브릿지에 캡처 저장 실패';
        } catch (err) {
          saveError = err.message;
        }
        stepResult = { ok: true, capturedUrl: shot.capturedUrl, capturedTitle: shot.capturedTitle, width: shot.width, height: shot.height, sizeKB: shot.sizeKB, savedPath, ...(saveError ? { saveError } : {}), base64DataUrl: step.includeBase64 ? shot.base64DataUrl : savedPath ? '[stored_in_panel_and_bridge]' : '[stored_in_panel]' };
      } else if (['read_tab','click','dblclick','hover','mouse_drag','input','key_press','keyboard','select','scroll','wait','wait_for_selector','get_rect','get_dom','inspect_dom','page_metrics','apps_script_write','apps_script_run'].includes(act)) {
        const tabId = step.tabId == null ? workingTabId : Number(step.tabId);
        if (!Number.isInteger(tabId) || tabId <= 0) throw new Error('먼저 웹 탭을 열거나 select_tab으로 지정하세요.');
        try {
          stepResult = await sendMessageToTabSafe(tabId, { type: 'EXEC_DOM_ACTION', step });
        } catch (err) {
          if (act !== 'read_tab') throw err;
          const tab = await chrome.tabs.get(tabId);
          stepResult = { ...tabInfo(tab), ok: false, limited: true, error: err.message,
            needsSitePermission: err.needsSitePermission === true };
        }
      } else {
        stepResult = {ok:false,error:'UNSUPPORTED_ACTION: '+String(act)};
      }
    } catch (err) {
      stepResult = { ok: false, error: err.message, ...(err.needsSitePermission ? { needsSitePermission: true } : {}) };
    }
    results.push({ step: i + 1, action: act, result: stepResult });
    if ((act === 'open_url' || act === 'select_tab' || step?.stopOnError) && stepResult?.ok === false) break;
  }
  return { agentVersion: AGENT_VERSION, ...(batch?.id ? { replyTo: batch.id } : {}), batchCount: actions.length, executed: results.length, lastScreenshot, results };
}

async function reportToAiTab(reportObj, autoSubmit = false, preferredTabId = null) {
  if (reportObj.results.some(({ action, result }) =>
    action?.startsWith?.('school_ai_') || ((action === 'upload_to_ai' || action === 'v261_attach_file') && result?.state === 'selected'))) {
    return { ok: true, skipped: true };
  }
  const summaryPayload = { agentVersion: reportObj.agentVersion, ...(reportObj.replyTo ? { replyTo: reportObj.replyTo } : {}), batchCount: reportObj.batchCount, executed: reportObj.executed, results: reportObj.results };
  const formatted = `[Browser Agent v${AGENT_VERSION} 실행 결과]\n${JSON.stringify(summaryPayload, null, 2)}`;
  return await injectTextToAiTab(formatted, autoSubmit, preferredTabId);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'CHECK_BRIDGE_NOW') {
    refreshBridgeBadge()
      .then((ok) => sendResponse({ ok, error: ok ? '' : '로컬 브릿지(18971) 연결 실패' }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  if (msg.type === 'RUN_BATCH') {
    const fromSidePanel = sender.url === chrome.runtime.getURL('sidepanel.html');
    if (!fromSidePanel && sender.tab && (!isSupportedAiUrl(sender.url) || (!Array.isArray(msg.batch?.actions) || msg.batch.actions.some(step => step?.action !== 'save_chat_batch')))) {
      sendResponse({ ok: false, error: '지원 AI 탭에서는 대화 백업만 직접 요청할 수 있습니다.' });
      return false;
    }
    const preferredAiTabId = isSupportedAiUrl(sender?.tab?.url) ? sender.tab.id : null;
    const isQuietBackup = Array.isArray(msg.batch?.actions) && msg.batch.actions.every(s => s?.action === 'save_chat_batch');
    if (!isQuietBackup) void setActionBadge('run');
    runActionBatch(msg.batch, msg.explicitTabId || null, preferredAiTabId)
      .then(async (report) => {
        if (msg.injectToGemini || msg.injectToAi) {
          const cfg = await getConfig();
          await reportToAiTab(report, msg.autoSubmit ?? cfg.autoSubmitResult, preferredAiTabId).catch(() => {});
        }
        const failStep = (report.results || []).find(r => r.result && r.result.ok === false);
        if (failStep) {
          await setActionBadge('err', `${failStep.action}: ${failStep.result.error || '실패'}`);
        } else if (!isQuietBackup) {
          void refreshBridgeBadge();
        }
        sendResponse(report);
      })
      .catch((err) => {
        void setActionBadge('err', err?.message || err);
        sendResponse({ ok: false, error: String(err?.message || err) });
      });
    return true;
  }
  if (msg.type === 'PASTE_IMAGE_TO_GEMINI' || msg.type === 'PASTE_IMAGE_TO_AI') {
    const preferredAiTabId = isSupportedAiUrl(sender?.tab?.url) ? sender.tab.id : null;
    pasteImageToAiTab(msg.base64DataUrl, preferredAiTabId)
      .then(res => sendResponse(res))
      .catch(err => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }
  if (msg.type === 'INJECT_TEXT_TO_GEMINI' || msg.type === 'INJECT_TEXT_TO_AI') {
    const preferredAiTabId = isSupportedAiUrl(sender?.tab?.url) ? sender.tab.id : null;
    injectTextToAiTab(msg.text || '', Boolean(msg.autoSubmit), preferredAiTabId)
      .then(res => sendResponse(res))
      .catch(err => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }
  if (msg.type === 'AUTO_REMIND_NEW_CHAT') {
    if (!isSupportedAiUrl(sender?.tab?.url || sender?.url || '')) return false;
    (async () => {
      try {
        const cfg = await chrome.storage.local.get({ autoRemind: true, autoSubmitResult: true });
        if (!cfg.autoRemind) { sendResponse({ ok: false, skipped: true, reason: 'auto_remind_disabled' }); return; }
        const res = await callLocalBridge({ action: 'load_manual', includeLiveStatus: true, maxChars: 24000 });
        if (!res?.ok || !res.remindPrompt) { sendResponse({ ok: false, error: res?.error || 'load_manual failed' }); return; }
        sendResponse({ ok: true, remindPrompt: res.remindPrompt, autoSubmit: Boolean(cfg.autoSubmitResult) });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
    })();
    return true;
  }
  if (msg.type === 'START_V3_BRIDGE') {
    (async () => {
      try {
        resetLocalBridge();
        await connectLocalBridge();
        const ok = await refreshBridgeBadge();
        sendResponse({ ok });
      } catch (err) { sendResponse({ ok: false, error: err?.message || String(err) }); }
    })();
    return true;
  }
  if (msg.type === 'STOP_V3_BRIDGE') {
    (async () => {
      try {
        const res = await stopLocalBridge();
        await setActionBadge('off', '브릿지(18971)가 중지되었습니다.');
        sendResponse({ ok: !!res?.ok, stopped: !!res?.stopped });
      } catch (err) { sendResponse({ ok: false, error: err?.message || String(err) }); }
    })();
    return true;
  }
  if (msg.type === 'AI_JSON_PARSE_ERROR') {
    void setActionBadge('warn', `JSON 구문 오류: ${String(msg.error || '').slice(0, 80)}`);
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === 'AI_AUTO_BATCH_DETECTED' || msg.type === 'GEMINI_AUTO_BATCH_DETECTED') {
    if (!isSupportedAiUrl(sender.url)) return false;
    (async () => {
      if (isAutoRunning) {
        sendResponse({ ok: false, skipped: true, reason: 'already_running' });
        return;
      }
      isAutoRunning = true;
      const sourceAiTabId = isSupportedAiUrl(sender?.tab?.url) ? sender.tab.id : null;
      void recordAiIo('out', '웹AI JSON 감지', JSON.stringify(msg.batch, null, 2));
      try {
        const cfg = await getConfig();
        if (!cfg.autoPilot) {
          sendResponse({ ok: false, skipped: true, reason: 'autopilot_off' });
          return;
        }
        if (!isAiEnabledForUrl(sender.url, cfg.enabledAi)) {
          sendResponse({ ok: false, skipped: true, reason: 'provider_disabled' });
          return;
        }
        void setActionBadge('run');
        const report = await runActionBatch(msg.batch, null, sourceAiTabId);
        const failStep = report.results.find(r => r.result && r.result.ok === false);
        const hasError = Boolean(failStep);
        consecutiveAutoErrors = hasError ? consecutiveAutoErrors + 1 : 0;
        if (consecutiveAutoErrors >= MAX_AUTO_ERRORS) {
          await chrome.storage.local.set({ autoPilot: false });
          consecutiveAutoErrors = 0;
          await setActionBadge('warn', '연속 3회 실패로 오토파일럿 일시정지');
          const aiTabs = await findAllAiTabs();
          for (const t of aiTabs) sendMessageToTabSafe(t.id, { type: 'SET_AUTO_WATCH', enabled: false }).catch(() => {});
          chrome.runtime.sendMessage({ type: 'BATCH_COMPLETED_EVENT', report: { ...report, circuitBreakerTripped: '연속 3회 실패로 오토파일럿이 안전 일시정지되었습니다.' } }).catch(() => {});
        } else {
          await reportToAiTab(report, cfg.autoSubmitResult, sourceAiTabId).catch(() => {});
          if (failStep) await setActionBadge('err', `${failStep.action}: ${failStep.result.error || '실패'}`);
          else void refreshBridgeBadge();
          chrome.runtime.sendMessage({ type: 'BATCH_COMPLETED_EVENT', report }).catch(() => {});
        }
        sendResponse({ ok: true, report });
      } catch (err) {
        await setActionBadge('err', err?.message || err);
        sendResponse({ ok: false, error: String(err?.message || err) });
      } finally {
        isAutoRunning = false;
      }
    })();
    return true;
  }
  if (msg.type === 'LIST_WEB_TABS' || msg.type === 'SELECT_WEB_TAB') {
    if (sender.url !== chrome.runtime.getURL('sidepanel.html')) return false;
    const task = msg.type === 'LIST_WEB_TABS' ? listWebTabs() : selectWebTab(msg.tabId);
    task.then(sendResponse).catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  }
  if (msg.type === 'CHECK_SCHOOL_AI') {
    schoolAiHealth().then(sendResponse)
      .catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  }
  if (msg.type === 'AI_CHAT_IO_LOG') {
    void recordAiIo(msg.direction === 'in' ? 'in' : 'out', msg.source || 'AI 대화', msg.text || '');
    return false;
  }
  if (msg.type === 'CHECK_BRIDGE') {
    checkBridges()
      .then(sendResponse)
      .catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  }
  if (msg.type === 'GET_ACTIVITY_LOG') {
    (async () => {
      const token = await getBridgeToken();
      if (!token) return { ok: false, items: [] };
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), 4000);
      let res;
      try {
        res = await fetch(`${LOCAL_BRIDGE_URL}/activity-log?since=${Number(msg.since || 0)}`, {
          headers: { 'X-Bridge-Token': token },
          signal: ac.signal
        });
      } finally {
        clearTimeout(t);
      }
      return await res.json();
    })().then(sendResponse).catch(() => sendResponse({ ok: false, items: [] }));
    return true;
  }
});


// GNFLHS v2.61 additions: loaded in the existing background service worker.
// Action names: v261_pc_context, v261_browser_context, v261_attach_file,
// v261_save_ai_file, v261_download_ai_file, v261_local_ai,
// v261_workflow, v261_job_status, v261_job_cancel.
const V261_ACTIONS = new Set(['v261_pc_context','v261_browser_context',
 'v261_save_ai_file','v261_local_ai','v261_workflow',
 'v261_job_status','v261_job_cancel','v261_local_ai_wait']);

async function v261Local(action, options = {}) {
  try {
    return await requestBridge('/action', { ...options, action },
      20000, true);
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function waitForLocalGeneration(options) {
  const call = (payload) => requestBridge('/action', payload, 10000, true);
  const started = await call({ ...options, action: 'start_generation' });
  if (!started.ok) return started;
  const deadline = Date.now() + 165000;
  while (Date.now() < deadline) {
    const status = await call({ action: 'job_status', jobId: started.result.jobId });
    if (!status.ok) return status;
    const job = status.result;
    if (job.state === 'done') return { ok: true, ...job.results[0] };
    if (job.state === 'failed' || job.state === 'cancelled') return { ok: false, error: job.message };
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  return { ok: false, error: 'Ollama 작업 상태 확인 시간 초과', jobId: started.result.jobId };
}

async function v261Target(tabId) {
  let tab;
  if (Number.isInteger(Number(tabId)) && Number(tabId)>0) tab=await chrome.tabs.get(Number(tabId));
  else {tab=await findBestAiTab();}
  if (!tab || !/^https:\/\/(chatgpt\.com|chat\.openai\.com|gemini\.google\.com|claude\.ai)(\/|$)/i.test(tab.url||'')) {
    return {error:'Select an open ChatGPT, Gemini or Claude tab'};
  }
  return {tab};
}

async function v261Consent(tab, description) {
  const result=await chrome.scripting.executeScript({target:{tabId:tab.id},
    func:(message, expectedUrl)=>location.href === expectedUrl &&
      window.confirm(`devoursky-AI-agent v${AGENT_VERSION}\n\n`+message+'\n\n허용하시겠습니까?'),
    args:[description, tab.url]});
  return result?.[0]?.result === true;
}

function safeAttachmentName(value, fallback = '') {
  const name = typeof value === 'string' ? value.trim().replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').replace(/[. ]+$/, '') : '';
  return name ? name.slice(0, 160) : fallback;
}

async function requestSchoolModel(step, workingTabId, sourceAiTabId) {
  const health = await schoolAiHealth();
  if (!Object.hasOwn(health.tasks, step.task)) throw new Error('학교에서 준비된 모델이 없는 작업입니다.');
  const prompt = typeof step.prompt === 'string' ? step.prompt.trim() : '';
  if (prompt.length > 16000 || (!prompt && step.task !== 'transcribe')) throw new Error('질문은 16,000자 이하로 입력하세요.');
  const inputs = step.inputs ?? [];
  if (!Array.isArray(inputs) || inputs.length > 4) throw new Error('입력 파일은 최대 4개입니다.');
  const sources = [];
  const labels = [];
  for (const item of inputs) {
    if (item?.source === 'file' && typeof item.path === 'string' && item.path.trim()) {
      sources.push(item);
      labels.push(item.path);
    } else if (item?.source === 'browser_screenshot') {
      const tab = await chrome.tabs.get(Number(item.tabId ?? workingTabId));
      parseWebAddress(tab.url);
      sources.push({ source: item.source, tab });
      labels.push(`탭 화면: ${tab.title || tab.url} (${tab.url})`);
    } else {
      throw new Error('입력 source는 file 또는 browser_screenshot이어야 합니다.');
    }
  }
  const delivery = step.result?.delivery ?? 'panel';
  if (!['panel', 'origin_chat_draft'].includes(delivery)) throw new Error('결과 전달은 panel 또는 origin_chat_draft만 지원합니다.');
  const destination = (sources.length || delivery === 'origin_chat_draft')
    ? await v261Target(step.aiTabId ?? sourceAiTabId) : null;
  if (destination?.error) throw new Error('파일 전달 확인 또는 결과 초안을 받을 AI 대화 탭을 열어 주세요.');
  if (sources.length && !await v261Consent(destination.tab,
    `학교 AI (${health.source === 'local' ? '이 PC에서 실행 중인 모델' : '학교 서버'})에 다음 자료를 보냅니다.\n${labels.join('\n')}`)) {
    return { ok: false, error: '학교 AI로 자료 보내기를 취소했습니다.' };
  }

  const fileIds = [];
  for (const source of sources) {
    let item;
    if (source.source === 'file') {
      const read = await v261Local('read_attachment', { path: source.path });
      if (!read.ok) return read;
      item = read.result;
    } else {
      let shot;
      try {
        shot = await captureTabScreenshot(source.tab.id);
      } catch (err) {
        if (/activeTab|<all_urls>|permission/i.test(err.message)) {
          throw new Error('사이드 패널의 화면 첨부 권한을 먼저 허용하세요.');
        }
        throw err;
      }

      if (shot.capturedUrl !== source.tab.url || (await chrome.tabs.get(source.tab.id)).url !== source.tab.url) {
        throw new Error('캡처 대상 페이지가 바뀌었습니다.');
      }
      item = { name: 'browser-screenshot.jpg', mime: 'image/jpeg', base64: shot.base64DataUrl.split(',')[1] };
    }
    fileIds.push((await uploadSchoolInput(item)).fileId);
  }
  const { jobId } = await startSchoolJob(step.task, prompt, fileIds, step.result?.file === true);
  const deadline = Date.now() + 240000;
  while (Date.now() < deadline) {
    let job;
    try {
      job = await schoolJobStatus(jobId);
    } catch (err) {
      return { ok: false, jobId, error: err.message };
    }
    if (job.state === 'failed') return { ok: false, jobId, error: job.error };
    if (job.state === 'done') {
      const output = { ok: true, jobId, state: 'done', ...job.result };
      if (delivery === 'origin_chat_draft') {
        output.draft = await sendMessageToTabSafe(destination.tab.id, {
          type: 'SCHOOL_AI_DRAFT', expectedUrl: destination.tab.url, text: job.result.text
        }).catch(err => ({ ok: false, error: err.message }));
      }
      return output;
    }
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  return { ok: true, jobId, state: 'running' };
}

async function uploadToAi(step, workingTabId, sourceAiTabId) {
  const target = await v261Target(step.aiTabId ?? step.tabId ?? sourceAiTabId);
  if (target.error) return { ok: false, error: target.error };
  const kind = step.source || (step.path ? 'file' : '');
  let source;
  let description;
  if (kind === 'file') {
    if (typeof step.path !== 'string' || !step.path.trim()) throw new Error('첨부할 PC 파일의 path를 입력하세요.');
    description = `이 PC 파일을 아래 AI 대화창에 첨부합니다.\n${step.path}`;
  } else if (kind === 'screenshot' || kind === 'browser_context') {
    const id = Number(step.sourceTabId ?? workingTabId);
    if (!Number.isInteger(id) || id <= 0) throw new Error('캡처할 웹 탭을 열거나 sourceTabId를 지정하세요.');
    source = await chrome.tabs.get(id);
    parseWebAddress(source.url);
    const type = kind === 'screenshot' ? '화면 이미지' : step.includeText === true ? '페이지 정보와 본문' : '페이지 정보';
    description = `다음 탭의 ${type}를 파일로 첨부합니다.\n${source.title || ''}\n${source.url}`;
  } else {
    throw new Error('source는 file, screenshot, browser_context 중 하나여야 합니다.');
  }

  if (!await v261Consent(target.tab, `${description}\n\n대상 대화창: ${target.tab.url}`)) {
    return { ok: false, error: '첨부가 취소되었습니다.' };
  }
  let item;
  if (kind === 'file') {
    const result = await v261Local('read_attachment', { path: step.path });
    if (!result.ok) return result;
    item = { ...result.result, name: safeAttachmentName(result.result.name, 'attachment') };
  } else if (kind === 'screenshot') {
    if ((await chrome.tabs.get(source.id)).url !== source.url) throw new Error('원본 탭의 페이지가 바뀌었습니다.');
    let shot;
    try {
      shot = await captureTabScreenshot(source.id);
    } catch (err) {
      if (/activeTab|<all_urls>|permission/i.test(err.message)) {
        throw new Error('화면을 첨부하려면 사이드 패널에서 화면 첨부 권한을 허용하세요.');
      }
      throw err;
    }
    if (shot.capturedUrl !== source.url || (await chrome.tabs.get(source.id)).url !== source.url) {
      throw new Error('원본 탭의 페이지가 바뀌었습니다.');
    }
    item = { name: 'browser-screenshot.jpg', mime: 'image/jpeg', base64: shot.base64DataUrl.split(',')[1] };
  } else {
    const result = await sendMessageToTabSafe(source.id, {
      type: 'EXPORT_BROWSER_CONTEXT', expectedUrl: source.url, includeText: step.includeText === true
    });
    if (!result?.ok) return result || { ok: false, error: '브라우저 상태를 읽지 못했습니다.' };
    const bytes = new TextEncoder().encode(JSON.stringify(result.context, null, 2));
    item = { name: 'browser-context.json', mime: 'application/json', base64: btoa(String.fromCharCode(...bytes)) };
  }
  const result = await sendMessageToTabSafe(target.tab.id, {
    type: 'ATTACH_AI_FILE', expectedUrl: target.tab.url, item
  });
  if (kind === 'screenshot' && (await chrome.tabs.get(target.tab.id)).url === target.tab.url) {
    await chrome.tabs.update(target.tab.id, { active: true });
  }
  return result ? { ...result, tabId: target.tab.id } : { ok: false, error: '대화창이 파일 첨부 요청에 응답하지 않았습니다.' };
}

async function downloadResult(id, deadline) {
  while (Date.now() < deadline) {
    const [download] = await chrome.downloads.search({ id });
    if (download?.state === 'complete') {
      return { ok: true, state: 'complete', downloadId: id, path: download.filename, bytes: download.fileSize };
    }
    if (download?.state === 'interrupted') {
      return { ok: false, state: 'interrupted', downloadId: id, error: download.error || '다운로드가 중단되었습니다.' };
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return { ok: true, state: 'in_progress', downloadId: id };
}

async function downloadAiFile(step, sourceAiTabId) {
  const target = await v261Target(step.aiTabId ?? step.tabId ?? sourceAiTabId);
  if (target.error) return { ok: false, error: target.error };
  const tab = target.tab;
  const byLink = typeof step.selector === 'string' || typeof step.text === 'string';
  const url = typeof step.url === 'string' ? step.url.trim() : '';
  const query = { selector: step.selector, text: step.text, url };
  let href = url;
  if (byLink || /^(sandbox|blob):/i.test(url)) {
    const link = await sendMessageToTabSafe(tab.id, { type: 'FIND_AI_FILE_LINK', expectedUrl: tab.url, query });
    if (!link?.ok) return link || { ok: false, error: '대화창에서 다운로드 링크를 찾지 못했습니다.' };
    href = link.href;
  }
  const https = /^https:\/\//i.test(href);
  if (https) href = parseWebAddress(href);
  else if (!/^(sandbox|blob):/i.test(href)) throw new Error('HTTPS 주소 또는 대화창의 파일 링크를 지정하세요.');
  if (href.startsWith('blob:') && new URL(href).origin !== new URL(tab.url).origin) {
    throw new Error('이 대화창에서 만든 파일 링크만 열 수 있습니다.');
  }
  if (!await v261Consent(tab, `Chrome 다운로드 폴더에 파일을 저장합니다.\n${href}`)) {
    return { ok: false, error: '다운로드가 취소되었습니다.' };
  }
  const deadline = Date.now() + 18000;
  if (https) {
    const id = await chrome.downloads.download({
      url: href, filename: safeAttachmentName(step.filename) || undefined,
      saveAs: step.saveAs === true, conflictAction: 'uniquify'
    });
    return downloadResult(id, deadline);
  }
  const startedAfter = new Date().toISOString();
  const sourceOrigin = new URL(tab.url).origin;
  let expectedName = href.startsWith('sandbox:') ? new URL(href).pathname.split('/').at(-1) : '';
  try { expectedName = decodeURIComponent(expectedName); } catch (_) {}
  const clicked = await sendMessageToTabSafe(tab.id, {
    type: 'CLICK_AI_FILE_LINK', expectedUrl: tab.url, query, href
  });
  if (!clicked?.ok) return clicked || { ok: false, error: '대화창의 파일 링크를 열지 못했습니다.' };
  while (Date.now() < deadline) {
    const downloads = await chrome.downloads.search({ startedAfter });
    const matching = downloads.filter(item => {
      if (item.url === href || item.referrer === tab.url) return true;
      if (!expectedName || !item.url?.startsWith('blob:') || new URL(item.url).origin !== sourceOrigin) return false;
      const actualName = item.filename?.split(/[\\/]/).at(-1);
      return actualName === expectedName;
    });
    if (matching.length === 1) return downloadResult(matching[0].id, deadline);
    if (matching.length > 1) break;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return { ok: false, state: 'unconfirmed', error: '링크를 열었지만 다운로드 파일을 식별하지 못했습니다. Chrome 다운로드 목록을 확인하세요.' };
}

async function v261Execute(step) {
  try {
    switch(step.action) {
      case 'v261_pc_context': {
        const data=await v261Local('pc_context',{path:step.path,processes:step.processes!==false});
        return data.ok ? {ok:true,...data.result} : data;
      }
      case 'v261_browser_context': {
        const t=await v261Target(step.tabId);
        if (t.error) return {ok:false,error:t.error};
        const captures=await chrome.scripting.executeScript({target:{tabId:t.tab.id},func:()=>({
          title:document.title, url:location.href,
          text:(document.body?.innerText||'').slice(0,8000),
          controls:[...document.querySelectorAll('input,textarea,button,select,[contenteditable="true"]')].slice(0,50).map((el,i)=>({
            index:i,tag:el.tagName,role:el.getAttribute('role'),type:el.getAttribute('type'),
            name:el.getAttribute('name'),label:el.getAttribute('aria-label'),
            text:(el.innerText||el.value||'').slice(0,120)}))
        })});
        return {ok:true,tabId:t.tab.id,context:captures[0].result};
      }
      case 'v261_save_ai_file': {
        if(!step.path)return {ok:false,error:'path required'};
        const t=await v261Target(step.tabId);
        if(t.error)return {ok:false,error:t.error};
        if(!await v261Consent(t.tab,'다음 PC 경로에 파일을 저장합니다:\n'+step.path))
          return {ok:false,error:'USER_DECLINED'};
        const payload={path:step.path,overwrite:step.overwrite===true};
        if(typeof step.text==='string')payload.text=step.text;
        else if(typeof step.base64==='string')payload.base64=step.base64;
        else return {ok:false,error:'text or base64 required'};
        const data=await v261Local('save_file',payload);
        return data.ok ? {ok:true,...data.result} : data;
      }
      case 'v261_local_ai_wait': {
        const tab = step.tabId ? await chrome.tabs.get(Number(step.tabId)) : await findBestAiTab();
        if (!tab || !isSupportedAiUrl(tab.url || '')) return {ok:false,error:'AI_TAB_REQUIRED'};
        const model = String(step.model || 'qwen2.5-coder:7b');
        const prompt = String(step.prompt || '').trim();
        if (!prompt) return {ok:false,error:'prompt required'};
        if (!await v261Consent(tab, 'Ollama 모델 '+model+'에 질문을 전송합니다.\n질문: '+prompt.slice(0,300))) return {ok:false,error:'USER_DECLINED'};
        void recordAiIo('in', `로컬AI(${model})`, prompt);
        const genRes = await waitForLocalGeneration({ model, prompt, timeout: step.timeout || 120 });
        if (genRes?.ok && genRes.response) void recordAiIo('out', `로컬AI(${model})`, genRes.response);
        return genRes;
      }
      case 'v261_local_ai': {
        const t=await v261Target(step.tabId);
        if(t.error)return {ok:false,error:t.error};
        if(!['ollama','aider'].includes(step.tool))return {ok:false,error:'tool must be ollama or aider'};
        if(!await v261Consent(t.tab,'로컬 AI '+step.tool+' 작업을 실행합니다.\n인수: '+JSON.stringify(step.args||[])))return {ok:false,error:'USER_DECLINED'};
        const data=await v261Local('start_job',{tool:step.tool,args:step.args||[],cwd:step.cwd,timeout:step.timeout||300});
        return data.ok ? {ok:true,...data.result} : data;
      }
      case 'v261_workflow': {
        const t=await v261Target(step.tabId);
        if(t.error)return {ok:false,error:t.error};
        if(!Array.isArray(step.steps))return {ok:false,error:'steps array required'};
        if(!await v261Consent(t.tab,'연속 작업 '+step.steps.length+'개를 로컬 PC에서 실행합니다.\n'+step.steps.map(x=>JSON.stringify(x)).join('\n').slice(0,1800)))return {ok:false,error:'USER_DECLINED'};
        const data=await v261Local('start_job',{steps:step.steps});
        return data.ok ? {ok:true,...data.result} : data;
      }
      case 'v261_job_status': {
        const data=await v261Local('job_status',{jobId:step.jobId});
        return data.ok ? {ok:true,...data.result} : data;
      }
      case 'v261_job_cancel': {
        const data=await v261Local('cancel_job',{jobId:step.jobId});
        return data.ok ? {ok:true,...data.result} : data;
      }
      default:return {ok:false,error:'UNSUPPORTED_V261_ACTION'};
    }
  } catch(err) {return {ok:false,error:String(err.message||err)};}
}

