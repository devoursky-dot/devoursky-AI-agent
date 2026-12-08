const AI_PATTERNS = [
  'https://gemini.google.com/*', '*://gemini.google.com/*',
  'https://chatgpt.com/*', '*://chatgpt.com/*',
  'https://chat.openai.com/*', '*://chat.openai.com/*',
  'https://claude.ai/*', '*://claude.ai/*'
];

const BS = String.fromCharCode(92);
const $= (id) => document.getElementById(id);
const btnMenuToggle =$('btnMenuToggle');
const menuDrawer = $('menuDrawer');
const bridgeStatus =$('bridgeStatus');
const manualMeta = $('manualMeta');
const memoryCountMeta =$('memoryCountMeta');
const webAiStatus = $('webAiStatus');
const localAiStatus = $('localAiStatus');
const chkAutoPilot =$('chkAutoPilot');
const recallQuery = $('recallQuery');
const recallResults =$('recallResults');
const logArea = $('logArea');
const aiInputArea =$('aiInputArea');
const aiOutputArea = $('aiOutputArea');
const screenshotPreview =$('screenshotPreview');

const vaultDirInput = $('vaultDirInput');
const workspaceDirInput = $('workspaceDirInput');
const storagePathMeta = $('storagePathMeta');
let lastRecallItems = [];
let checkSequence = 0;

function setMenuOpen(open) {
  if (!menuDrawer || !btnMenuToggle) return;
  menuDrawer.classList.toggle('open', open);
  btnMenuToggle.classList.toggle('active', open);
  btnMenuToggle.setAttribute('aria-expanded', String(open));
}

btnMenuToggle?.addEventListener('click', (e) => {
  e.stopPropagation();
  setMenuOpen(!menuDrawer?.classList.contains('open'));
});

document.addEventListener('click', (e) => {
  if (!menuDrawer?.classList.contains('open')) return;
  if (menuDrawer.contains(e.target) || btnMenuToggle?.contains(e.target)) return;
  setMenuOpen(false);
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && menuDrawer?.classList.contains('open')) setMenuOpen(false);
});

function appendLog(obj) {
  if (!logArea) return;
  const text = typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2);
  logArea.value = (`[${new Date().toLocaleTimeString()}]\n${text}\n\n` + logArea.value).slice(0, 30000);
}

function extractJsonCandidate(raw) {
  let text = String(raw || '').trim();
  const fence = '```';
  const fStart = text.indexOf(fence);
  if (fStart !== -1) {
    const lineEnd = text.indexOf('\n', fStart);
    const fEnd = lineEnd !== -1 ? text.indexOf(fence, lineEnd + 1) : -1;
    if (fEnd !== -1) text = text.slice(lineEnd + 1, fEnd).trim();
  }
  const firstBrace = text.indexOf('{');
  const firstBracket = text.indexOf('[');
  if (firstBracket !== -1 && (firstBrace === -1 || firstBracket < firstBrace)) {
    const lastBracket = text.lastIndexOf(']');
    if (lastBracket > firstBracket) return text.slice(firstBracket, lastBracket + 1);
  }
  if (firstBrace !== -1) {
    const lastBrace = text.lastIndexOf('}');
    if (lastBrace > firstBrace) return text.slice(firstBrace, lastBrace + 1);
  }
  return text;
}

function isHex4(s) {
  if (s.length !== 4) return false;
  for (let i = 0; i < 4; i++) {
    const c = s.charCodeAt(i);
    if (!((c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

function repairInvalidJsonEscapes(str) {
  const validEsc = new Set([BS, '"', '/', 'b', 'f', 'n', 'r', 't']);
  let out = '';
  let inStr = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '"' && (i === 0 || str[i - 1] !== BS)) {
      inStr = !inStr;
      out += ch;
      continue;
    }
    if (inStr && ch === BS) {
      const nxt = str[i + 1] || '';
      if (nxt === 'u' && isHex4(str.slice(i + 2, i + 6))) {
        out += str.slice(i, i + 6);
        i += 5;
      } else if (validEsc.has(nxt)) {
        out += BS + nxt;
        i += 1;
      } else {
        out += BS + BS;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

function parseClipboardJsonSafe(raw) {
  const candidate = extractJsonCandidate(raw);
  if (!candidate) throw new Error('클립보드가 비어 있거나 JSON 내용을 찾지 못했습니다.');
  try {
    return { parsed: JSON.parse(candidate), repaired: false };
  } catch (firstErr) {
    const repaired = repairInvalidJsonEscapes(candidate);
    if (repaired !== candidate) {
      try {
        return { parsed: JSON.parse(repaired), repaired: true };
      } catch (secondErr) {
        throw new Error(`${secondErr.message} (자동 보정 후에도 파싱 실패)`);
      }
    }
    throw new Error(firstErr.message);
  }
}

async function sendRuntimeAsync(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function isSupportedAiTabUrl(url = '') {
  return url.includes('gemini.google.com') || url.includes('chatgpt.com') || url.includes('chat.openai.com') || url.includes('claude.ai');
}

function getAiProviderRank(url = '') {
  if (url.includes('gemini.google.com')) return 1;
  if (url.includes('chatgpt.com') || url.includes('chat.openai.com')) return 2;
  if (url.includes('claude.ai')) return 3;
  return 99;
}

async function getActiveAiTab() {
  const [activeFocused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (activeFocused && isSupportedAiTabUrl(activeFocused.url)) return activeFocused;
  const allTabs = await chrome.tabs.query({});
  const aiTabs = allTabs.filter(t => t && isSupportedAiTabUrl(t.url));
  if (!aiTabs.length) return null;
  aiTabs.sort((a, b) => ((b.active ? 1 : 0) - (a.active ? 1 : 0)) || ((b.lastAccessed || 0) - (a.lastAccessed || 0)) || (getAiProviderRank(a.url) - getAiProviderRank(b.url)));
  return aiTabs[0];
}

function sendTabMessageAsync(tabId, message) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, message, (res) => {
      if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
      else resolve(res);
    });
  });
}

async function checkWebAi() {
  if (!webAiStatus) return;
  try {
    const tab = await findTargetAiTab();
    if (tab && tab.url) {
      const label = tab.url.includes('gemini.google.com') ? 'Gemini 연결됨' : (tab.url.includes('claude.ai') ? 'Claude 연결됨' : 'ChatGPT 연결됨');
      webAiStatus.textContent = label;
      webAiStatus.className = 'status-ok';
    } else {
      webAiStatus.textContent = '열린 웹 AI 탭 없음';
      webAiStatus.className = 'status-warn';
    }
  } catch {
    webAiStatus.textContent = '확인 불가';
    webAiStatus.className = 'status-warn';
  }
}

async function checkBridge(showLog = false) {
  if (!bridgeStatus) return;
  const sequence = ++checkSequence;
  bridgeStatus.textContent = '연결 확인 중...';
  bridgeStatus.className = 'status-err';
  try {
    const res = await sendRuntimeAsync({ type: 'CHECK_BRIDGE' });
    if (sequence !== checkSequence) return;
    const main = res?.ok ? `메인 v${res.data.version}` : res?.error || '응답 없음';
    const companion = res?.companionOk ? '보조 연결됨' : res?.companionError || '보조 응답 없음';
    const companionRequired = res?.companionRequired !== false;
    bridgeStatus.textContent = companionRequired ? `${main} · ${companion}` : main;
    bridgeStatus.className = res?.ok && (!companionRequired || res?.companionOk) ? 'status-ok' : 'status-err';
    const d = res?.data || {};
    if (manualMeta) manualMeta.textContent = res?.ok ? `매뉴얼 저장 · ${d.manualUpdatedAt || '미생성'}` : '매뉴얼 · 연결 확인 필요';
    if (memoryCountMeta) memoryCountMeta.textContent = typeof d.totalMemories === 'number' ? `총 ${d.totalMemories}건` : '';
    if (localAiStatus) {
      const models = Array.isArray(d.ollamaModels) ? d.ollamaModels : [];
      if (res?.ok && d.ollamaRunning) {
        localAiStatus.textContent = models.length ? `${models[0]} 준비됨` : 'Ollama 실행 중';
        localAiStatus.className = 'status-ok';
      } else if (res?.ok) {
        localAiStatus.textContent = '대기 중 (필요 시 자동 시작)';
        localAiStatus.className = 'status-warn';
      } else {
        localAiStatus.textContent = '브릿지 필요';
        localAiStatus.className = 'status-err';
      }
    }
    const bStart = $("btnStartBridge"), bStop = $("btnStopBridge");
    if (bStart) bStart.textContent = res?.ok ? "🔄 브릿지 재시작" : "▶ 브릿지 시작";
    if (bStop) bStop.disabled = !res?.ok;
    if (res?.ok) {
      if (vaultDirInput && d.memoryVault) vaultDirInput.value = d.memoryVault;
      if (workspaceDirInput && d.cwd) workspaceDirInput.value = d.cwd;
    }
    if (showLog) appendLog(bridgeStatus.textContent);
  } catch (err) {
    if (sequence !== checkSequence) return;
    bridgeStatus.textContent = `연결 실패 · ${err.message}`;
    if (showLog) appendLog(bridgeStatus.textContent);
  }
}

const connectionReady = chrome.storage.local.set({
  pcName: 'LocalPC', autoSubmitResult: true, autoSaveMemory: true, autoRemind: true
}).then(() => chrome.storage.local.get({ autoPilot: false, enabledAi: { gemini: true, chatgpt: true, claude: true } })).then(cfg => {
  void checkWebAi();
  if (chkAutoPilot) chkAutoPilot.checked = cfg.autoPilot;
  const ea = cfg.enabledAi || { gemini: true, chatgpt: true, claude: true }; if ($("chkAiGemini")) $("chkAiGemini").checked = ea.gemini !== false; if ($("chkAiChatgpt")) $("chkAiChatgpt").checked = ea.chatgpt !== false; if ($("chkAiClaude")) $("chkAiClaude").checked = ea.claude !== false;
  void checkBridge();
});

function renderAiIoEntry(entry) {
  if (!entry || !entry.text) return;
  const line = `[${entry.time || new Date().toLocaleTimeString()}] (${entry.source || 'AI'})\n${String(entry.text).slice(0, 2000)}\n\n`;
  if (entry.direction === 'in' && aiInputArea) {
    aiInputArea.value = (line + aiInputArea.value).slice(0, 20000);
  } else if (entry.direction === 'out' && aiOutputArea) {
    aiOutputArea.value = (line + aiOutputArea.value).slice(0, 20000);
  }
}

chrome.storage.session.get({ aiIoHistory: [] }).then(({ aiIoHistory }) => {
  if (Array.isArray(aiIoHistory)) [...aiIoHistory].reverse().forEach(renderAiIoEntry);
}).catch(() => {});

$('btnClearAiIo')?.addEventListener('click', () => {
  if (aiInputArea) aiInputArea.value = '';
  if (aiOutputArea) aiOutputArea.value = '';
  chrome.storage.session.set({ aiIoHistory: [] }).catch(() => {});
});

let lastActivitySeq = 0;
function appendActivityLine(entry) {
  if (!entry || !entry.message || !logArea) return;
  const line = `[${entry.time || new Date().toLocaleTimeString()}] [${entry.source || 'Bridge'}] ${entry.message}`;
  logArea.value = `${line}\n${logArea.value}`.slice(0, 16000);
  if (entry.source === 'LocalAI' && localAiStatus) {
    if (entry.state === 'running') {
      localAiStatus.textContent = entry.message;
      localAiStatus.className = 'status-warn';
    } else {
      localAiStatus.textContent = entry.message;
      localAiStatus.className = 'status-ok';
    }
  }
}
let isPollingBridgeActivity = false;
async function pollBridgeActivity() {
  if (isPollingBridgeActivity) return;
  isPollingBridgeActivity = true;
  try {
    const res = await sendRuntimeAsync({ type: 'GET_ACTIVITY_LOG', since: lastActivitySeq });
    if (res?.ok && Array.isArray(res.items) && res.items.length) {
      res.items.forEach(appendActivityLine);
    }
    if (typeof res?.seq === 'number' && res.seq > lastActivitySeq) {
      lastActivitySeq = res.seq;
    }
  } catch {} finally {
    isPollingBridgeActivity = false;
  }
}
setInterval(pollBridgeActivity, 2000);
void pollBridgeActivity();

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'BRIDGE_ACTIVITY_EVENT') appendActivityLine(msg.entry);
  if (msg?.type === 'AI_IO_EVENT') renderAiIoEntry(msg.entry);
  if (msg?.type === 'BATCH_COMPLETED_EVENT') {
    if (msg.report?.circuitBreakerTripped && chkAutoPilot) {
      chkAutoPilot.checked = false;
      appendLog(`오토파일럿 안전 일시정지: ${msg.report.circuitBreakerTripped}`);
    }
    appendLog(msg.report);
  }
});

$('btnPing')?.addEventListener('click', async () => {
  await connectionReady;
  await checkWebAi();
  await checkBridge(true);
});

$('btnClearLog')?.addEventListener('click', () => { if (logArea) logArea.value = ''; });

['chkAiGemini', 'chkAiChatgpt', 'chkAiClaude'].forEach(id => {
  $(id)?.addEventListener('change', async () => {
    const enabledAi = { gemini: !!$('chkAiGemini')?.checked, chatgpt: !!$('chkAiChatgpt')?.checked, claude: !!$('chkAiClaude')?.checked };
    await chrome.storage.local.set({ enabledAi });
    appendLog(`감지 대상 AI: Gemini=${enabledAi.gemini}, ChatGPT=${enabledAi.chatgpt}, Claude=${enabledAi.claude}`);
  });
});

$('btnStartBridge')?.addEventListener('click', async () => {
  appendLog('브릿지(18971) 시작 요청 중...');
  const res = await chrome.runtime.sendMessage({ type: 'START_V3_BRIDGE' }).catch(e => ({ ok: false, error: e?.message }));
  await checkBridge();
  appendLog(res?.ok ? '브릿지(18971)가 시작되었습니다.' : `브릿지 시작 실패: ${res?.error || '알 수 없음'}`);
});

$('btnStopBridge')?.addEventListener('click', async () => {
  appendLog('브릿지(18971) 종료 요청 중...');
  const res = await chrome.runtime.sendMessage({ type: 'STOP_V3_BRIDGE' }).catch(e => ({ ok: false, error: e?.message }));
  await checkBridge();
  appendLog(res?.ok && res?.stopped ? '브릿지(18971)가 종료되었습니다.' : `브릿지 종료 확인: ${res?.error || JSON.stringify(res)}`);
});

chkAutoPilot?.addEventListener('change', async () => {
  const enabled = chkAutoPilot.checked;
  await chrome.storage.local.set({ autoPilot: enabled });
  const aiTabs = await chrome.tabs.query({ url: AI_PATTERNS });
  for (const t of aiTabs) chrome.tabs.sendMessage(t.id, { type: 'SET_AUTO_WATCH', enabled }).catch(() => {});
  appendLog(`오토파일럿: ${enabled ? '활성화됨' : '비활성화됨'}`);
});

$('btnRefreshManual')?.addEventListener('click', async () => {
  const btn = $('btnRefreshManual');
  const origText = btn ? btn.textContent : '📘 메뉴얼 새로고침 (기억·규칙 반영)';
  if (btn) { btn.disabled = true; btn.textContent = '⏳ 요약본 읽고 AI 검토 요청 중...'; }
  appendLog('전체 기억 요약본·주제 파일을 읽어 AI 매뉴얼 검토를 요청 중...');
  try {
    const report = await sendRuntimeAsync({ type: 'RUN_BATCH', injectToAi: false, batch: { actions: [{ action: 'run_plugin', name: 'memory_summary', params: { mode: 'prepare_manual_refresh' } }] } });
    const res = report?.results?.[0]?.result?.result || report?.results?.[0]?.result;
    if (!res?.ok) {
      if (btn) btn.textContent = `❌ 실패: ${String(res?.error || report?.error || '오류').slice(0, 22)}`;
      return;
    }
    const promptText = [
      '[매뉴얼 새로고침 요청 · AI 직접 검토 및 작성]',
      `- 저장할 매뉴얼 경로: ${res.manualPath}`,
      `- 총 기억 수: ${res.totalMemories}건`,
      '',
      '아래 전체 기억 요약본과 주제별 분류 파일, 기존 매뉴얼을 직접 검토하여:',
      '1) 현재 작업에 적용할 핵심 규칙과 환경 정보를 새로 정리하고,',
      '2) AI가 언제든지 과거 기억을 조회·검색할 수 있도록 Topics/*.md 조회 및 recall_memory JSON 사용법을 명시한 뒤,',
      `3) ${res.manualPath} 파일을 최신 마크다운으로 다시 저장하고, 마지막으로 아래 JSON을 실행해 클라우드(manuals/latest)에 동기화해 주세요:`,
      '{"actions":[{"action":"run_plugin","name":"memory_summary","params":{"mode":"push_manual"}}]}',
      '',
      '[전체 기억 요약본]',
      res.summaryText || '',
      '',
      '[주제별 분류 파일 내용]',
      res.topicsText || '(없음)'
    ].join('\n');
    const inj = await sendRuntimeAsync({ type: 'INJECT_TEXT_TO_AI', text: promptText, autoSubmit: true });
    appendLog(inj?.ok ? 'AI 대화창에 매뉴얼 검토·작성 요청을 전송했습니다.' : `AI창 주입 실패: ${inj?.error}`);
    if (btn) btn.textContent = inj?.ok ? '✅ AI 매뉴얼 검토 요청 완료' : '❌ 열린 AI창 없음';
  } catch (err) { appendLog(`매뉴얼 새로고침 오류: ${err?.message || err}`); if (btn) btn.textContent = '❌ 오류 (로그 확인)'; }
  finally { setTimeout(() => { if (btn) { btn.disabled = false; btn.textContent = origText; } }, 4500); }
});

async function triggerManualRemind() {
  try {
    appendLog('매뉴얼 불러오는 중...');
    const report = await sendRuntimeAsync({
      type: 'RUN_BATCH', injectToAi: false,
      batch: { actions: [{ action: 'load_manual', includeLiveStatus: true, maxChars: 24000 }] }
    });
    const stepRes = report?.results?.[0]?.result;
    if (!stepRes?.ok || !stepRes.remindPrompt) {
      appendLog(`매뉴얼 불러오기 실패: ${stepRes?.error || report?.error || '매뉴얼을 읽지 못했습니다.'}`);
      return;
    }
    const injectRes = await sendRuntimeAsync({ type: 'INJECT_TEXT_TO_AI', text: stepRes.remindPrompt, autoSubmit: true });
    if (injectRes?.ok) {
      appendLog({ message: '매뉴얼 리마인드 주입 완료', target: injectRes.targetTitle || injectRes.targetUrl || injectRes.provider, updatedAt: stepRes.updatedAt });
    } else {
      appendLog(`AI 입력창 주입 실패: ${injectRes?.error || '열린 AI 대화창 탭을 확인하세요.'}`);
    }
  } catch (err) {
    appendLog(`매뉴얼 불러오기 오류: ${err.message}`);
  }
}

$('btnQuickRemind')?.addEventListener('click', triggerManualRemind);

$('btnSaveStoragePath')?.addEventListener('click', async () => {
  const vaultDir = vaultDirInput ? vaultDirInput.value.trim() : '';
  const workspaceDir = workspaceDirInput ? workspaceDirInput.value.trim() : '';
  if (!vaultDir && !workspaceDir) {
    appendLog('변경할 저장소 경로를 입력하세요.');
    return;
  }
  if (storagePathMeta) storagePathMeta.textContent = '경로 적용 중...';
  const report = await sendRuntimeAsync({
    type: 'RUN_BATCH', injectToAi: false,
    batch: { actions: [{ action: 'set_storage_config', vaultDir, workspaceDir }] }
  });
  const stepRes = report?.results?.[0]?.result;
  if (stepRes?.ok) {
    if (storagePathMeta) storagePathMeta.textContent = `적용 완료 (기억 ${stepRes.totalMemories ?? 0}건)`;
    appendLog({ message: '포터블 저장소 경로 적용 완료', vaultDir: stepRes.vaultDir, workspaceDir: stepRes.workspaceDir, totalMemories: stepRes.totalMemories });
    void checkBridge(false);
  } else {
    if (storagePathMeta) storagePathMeta.textContent = `적용 실패: ${stepRes?.error || report?.error || '오류'}`;
    appendLog(`저장소 경로 적용 실패: ${stepRes?.error || report?.error}`);
  }
});

$('btnCloudSync')?.addEventListener('click', async () => {
  const btn = $('btnCloudSync');
  const origText = btn ? btn.textContent : '☁️ 클라우드 기억 동기화 · 요약 갱신';
  if (btn) { btn.disabled = true; btn.textContent = '⏳ 클라우드 동기화 및 새 기억 확인 중...'; }
  appendLog('클라우드(Firestore) 기억·요약본 동기화 중...');
  try {
    const report = await sendRuntimeAsync({ type: 'RUN_BATCH', injectToAi: false, batch: { actions: [{ action: 'run_plugin', name: 'memory_summary', params: { mode: 'sync_and_get_new', pushLimit: 40, pullLimit: 80, newLimit: 20 } }] } });
    const res = report?.results?.[0]?.result?.result || report?.results?.[0]?.result;
    appendLog(res || report);
    if (!res?.ok) {
      if (btn) btn.textContent = `❌ 실패: ${String(res?.syncError || res?.error || report?.error || '오류').slice(0, 22)}`;
      return;
    }
    if ((res.newMemoriesCount || 0) > 0) {
      const promptText = [
        `[클라우드 기억 동기화 완료 · 새 기억 ${res.newMemoriesCount}건 AI 분류·요약 요청]`,
        `- 전체 요약본 경로: ${res.summaryPath}`,
        `- 주제별 분류 폴더: ${res.topicsDir}`,
        `- 기존 주제 파일: ${(res.existingTopics || []).join(', ') || '없음'}`,
        '',
        '아래 새로 추가된 기억을 직접 읽고 중요한 내용을 판단해 주제별 마크다운 파일(Topics/<주제>.md)로 분류·저장하고,',
        `전체 기억 요약본(${res.summaryPath})도 갱신한 뒤 마지막으로 아래 JSON을 실행해 체크포인트와 클라우드 업로드를 완료해 주세요:`,
        `{"actions":[{"action":"run_plugin","name":"memory_summary","params":{"mode":"mark_summarized","latestTs":"${res.latestTs}"}}]}`,
        '',
        '[새로 추가된 기억 목록]',
        res.newMemoriesText || ''
      ].join('\n');
      const inj = await sendRuntimeAsync({ type: 'INJECT_TEXT_TO_AI', text: promptText, autoSubmit: true });
      if (btn) btn.textContent = inj?.ok ? `✅ 동기화 완료 · AI 요약 요청 (${res.newMemoriesCount}건)` : `✅ 동기화 완료 (AI창 없음 · ${res.newMemoriesCount}건)`;
    } else {
      if (btn) btn.textContent = `✅ 동기화 완료 (새 기억 없음 · 클라우드 최신)`;
    }
    void checkBridge(false);
  } catch (err) { appendLog(`클라우드 동기화 오류: ${err?.message || err}`); if (btn) btn.textContent = '❌ 동기화 오류 (로그 확인)'; }
  finally { setTimeout(() => { if (btn) { btn.disabled = false; btn.textContent = origText; } }, 4500); }
});

$('btnCaptureMonitor')?.addEventListener('click', async () => {
  try {
    appendLog('모니터/창 선택 대화상자를 여는 중...');
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: { cursor: 'always' }, audio: false });
    const video = document.createElement('video');
    video.srcObject = stream;
    await video.play();
    await new Promise(r => setTimeout(r, 150));
    const maxW = 1440;
    const scale = video.videoWidth > maxW ? maxW / video.videoWidth : 1;
    const w = Math.max(1, Math.round(video.videoWidth * scale));
    const h = Math.max(1, Math.round(video.videoHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    canvas.getContext('2d').drawImage(video, 0, 0, w, h);
    stream.getTracks().forEach(t => t.stop());
    const base64DataUrl = canvas.toDataURL('image/jpeg', 0.85);
    if (screenshotPreview) {
      screenshotPreview.src = base64DataUrl;
      screenshotPreview.style.display = 'block';
    }
    const pasteRes = await sendRuntimeAsync({ type: 'PASTE_IMAGE_TO_AI', base64DataUrl });
    const res = await sendRuntimeAsync({ type: 'RUN_BATCH', batch: { actions: [{ action: 'save_screenshot', filename: `monitor_${Date.now()}.jpg`, base64DataUrl }] }, injectToAi: false });
    appendLog({ ok: true, message: `모니터/창 캡처 완료 및 ${pasteRes?.provider || 'AI'} 입력창 자동 첨부됨`, saved: res?.results?.[0]?.result });
  } catch (err) {
    appendLog(`모니터 캡처 취소 또는 오류: ${err.message}`);
  }
});
