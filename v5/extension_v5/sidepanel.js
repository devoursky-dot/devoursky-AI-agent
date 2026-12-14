const $ = (id) => document.getElementById(id);
const EXT_VERSION = chrome.runtime?.getManifest?.()?.version || "";
if ($("bridgeTitle") && EXT_VERSION) $("bridgeTitle").textContent = `GNFLHS Bridge v${EXT_VERSION}`;
let monitorsLoaded = false;

let execTimer = null;
function renderExecState(st) {
  const el = $("execPill");
  const det = $("execDetail");
  if (execTimer) { clearInterval(execTimer); execTimer = null; }
  if (!st) {
    el.className = "pill"; el.textContent = "● 대기"; el.title = "";
    if (det) det.style.display = "none";
    return;
  }
  const updateRunText = () => {
    const sec = st.startedAt ? ` (${((Date.now() - st.startedAt) / 1000).toFixed(1)}s)` : "";
    el.textContent = `⟳ ${st.label || "실행중"}${sec}`;
  };
  if (st.status === "running") {
    el.className = "pill run";
    updateRunText();
    el.title = st.detail || "";
    execTimer = setInterval(updateRunText, 200);
  } else if (st.status === "error") {
    el.className = "pill err"; el.textContent = `✕ ${st.label || "오류"}`; el.title = st.lastError || "";
  } else if (st.status === "done") {
    el.className = "pill ok"; el.textContent = `✓ ${st.label || "완료"}`; el.title = st.detail || "";
  } else {
    el.className = "pill"; el.textContent = "● 대기"; el.title = "";
  }
  if (det) {
    const line = st.status === "error" ? (st.lastError || st.detail) : st.detail;
    if (line && (st.status === "running" || st.status === "error")) {
      det.style.display = "block";
      det.textContent = `↳ ${line}`;
    } else {
      det.style.display = "none";
    }
  }
}

function renderLogs(logs = []) {
  const box = $("logs");
  box.innerHTML = "";
  for (const item of logs) {
    const div = document.createElement("div");
    div.className = "log-item";
    const icon = item.level === "ok" ? "✓" : item.level === "error" ? "✕" : "▶";
    div.innerHTML = `<span class="ts">[${item.ts}]</span><span class="lv-${item.level}">${icon}</span><span></span>`;
    div.lastChild.textContent = item.msg;
    box.appendChild(div);
  }
  box.scrollTop = box.scrollHeight;
}

async function loadAiTabs() {
  const res = await chrome.runtime.sendMessage({ type: "V5_LIST_AI_TABS" }).catch(() => null);
  const { v5TargetAiTabId } = await chrome.storage.local.get("v5TargetAiTabId");
  const sel = $("targetAi");
  sel.innerHTML = "";
  const tabs = res?.tabs || [];
  if (!tabs.length) {
    sel.innerHTML = '<option value="">열린 AI 탭 없음</option>';
    return;
  }
  let matched = false;
  for (const t of tabs) {
    const opt = document.createElement("option");
    opt.value = String(t.id);
    opt.textContent = `[${t.provider}] ${t.title}`;
    if (Number(v5TargetAiTabId) === t.id) {
      opt.selected = true;
      matched = true;
    }
    sel.appendChild(opt);
  }
  if (!matched) {
    const activeTab = tabs.find(t => t.active) || tabs[0];
    sel.value = String(activeTab.id);
    chrome.storage.local.set({ v5TargetAiTabId: activeTab.id });
  }
}

async function loadMonitors() {
  const res = await chrome.runtime.sendMessage({ type: "V5_LIST_MONITORS" }).catch(() => null);
  if (!res?.ok || !res.monitors?.length) return false;
  const sel = $("monitorSel");
  const prev = sel.value;
  sel.innerHTML = "";
  for (const m of res.monitors) {
    const opt = document.createElement("option");
    opt.value = String(m.index);
    opt.textContent = m.label;
    if (String(m.index) === prev || (!prev && m.index === 1)) opt.selected = true;
    sel.appendChild(opt);
  }
  monitorsLoaded = true;
  return true;
}

async function checkBridge() {
  const st = await chrome.runtime.sendMessage({ type: "V5_STATUS" }).catch(() => null);
  const tabId = Number($("targetAi").value);
  if (tabId) {
    const ctx = await sendBg({ type: 'V5_CONTEXT', tabId });
    renderPendingBadge(ctx?.record && ctx.record.delivery !== 'sent' && ctx.record.lastResult ? { text: 'pending' } : null);
  }
  if (st?.ok) {
    $("bridgeDot").className = "pill ok";
    $("bridgeDot").textContent = "● 생존";
    const supPort = st.supervisorPort || st.port || 19074;
    $("bridgeStatus").textContent = `v${st.version} | :${supPort} (${st.slot})`; if ($("bridgeTitle") && st.version) $("bridgeTitle").textContent = `GNFLHS Bridge v${st.version}`;
    if (!monitorsLoaded) loadMonitors();
  } else {
    monitorsLoaded = false;
    $("bridgeDot").className = "pill err";
    $("bridgeDot").textContent = "✕ 끊김";
    $("bridgeStatus").textContent = st?.error || "브릿지 응답 없음 (자동복구 대기)";
  }
}

async function withBusyButton(btn, fn) {
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  try {
    return await fn();
  } finally {
    btn.disabled = false;
  }
}

function renderPendingBadge(pending) {
  const btn = $("btnResendResult");
  if (!btn) return;
  if (pending?.text) {
    btn.style.borderColor = "var(--warn)";
    btn.style.color = "var(--warn)";
    btn.textContent = "📤 미전송 결과 재전송";
  } else {
    btn.style.borderColor = "";
    btn.style.color = "";
    btn.textContent = "📤 결과 재전송";
  }
}

chrome.storage.local.get(["v5AutoManage", "v5Enabled", "v5AntiHallucination", "v5ExecState", "v5Logs"], (r) => {
  $("chkAutoManage").checked = r.v5AutoManage !== false;
  if (typeof r.v5Enabled === "boolean") $("chkEnabled").checked = r.v5Enabled;
  if (typeof r.v5AntiHallucination === "boolean") $("chkAnti").checked = r.v5AntiHallucination;
  renderExecState(r.v5ExecState);
  renderLogs(r.v5Logs || []);

});

chrome.storage.onChanged.addListener((ch) => {
  if (ch.v5ExecState) renderExecState(ch.v5ExecState.newValue);
  if (ch.v5Logs) renderLogs(ch.v5Logs.newValue || []);

});

chrome.tabs?.onRemoved?.addListener(() => loadAiTabs());
chrome.tabs?.onUpdated?.addListener((_id, info) => {
  if (info.status === "complete" || info.title) loadAiTabs();
});

async function sendBg(msg) {
  try {
    const res = await chrome.runtime.sendMessage(msg);
    if (res === undefined || res === null) {
      return { ok: false, error: "서비스워커 응답이 비어 있습니다." };
    }
    if (!res.ok && !res.alreadyExecuted) renderExecState({ status: 'error', label: '처리 보류', lastError: res.error || '결과를 확인하세요.' });
    return res;
  } catch (e) {
    const err = e?.message || String(e);
    renderExecState({ status: "error", label: "통신오류", lastError: err });
    return { ok: false, error: err };
  }
}

$("targetAi").onchange = (e) => {
  const id = Number(e.target.value);
  if (id) chrome.storage.local.set({ v5TargetAiTabId: id });
};
$("btnRefreshAi").onclick = loadAiTabs;
$("chkAutoManage").onchange = (e) => chrome.storage.local.set({ v5AutoManage: e.target.checked });
$("chkEnabled").onchange = (e) => chrome.storage.local.set({ v5Enabled: e.target.checked });
$("chkAnti").onchange = (e) => chrome.storage.local.set({ v5AntiHallucination: e.target.checked });
$("btnHeal").onclick = () => withBusyButton($("btnHeal"), async () => {
  await sendBg({ type: "V5_HEAL_BRIDGE" });
  monitorsLoaded = false;
  await checkBridge();
  await loadMonitors();
});
$("btnSwap").onclick = () => withBusyButton($("btnSwap"), async () => {
  await sendBg({ type: "V5_HOT_SWAP" });
  await checkBridge();
});
$("btnManual").onclick = () => withBusyButton($("btnManual"), async () => {
  const tid = Number($("targetAi").value) || null;
  await sendBg({ type: "V5_SEND_MANUAL", tabId: tid });
});
$("btnCaptureTab").onclick = () => withBusyButton($("btnCaptureTab"), async () => {
  await sendBg({ type: "V5_CAPTURE_TO_AI", tabId: Number($("targetAi").value) });
});
$("btnCaptureScreen").onclick = () => withBusyButton($("btnCaptureScreen"), async () => {
  await sendBg({ type: "V5_CAPTURE_SCREEN", tabId: Number($("targetAi").value), monitor: Number($("monitorSel").value) });
});
$("btnOverlay").onclick = () => withBusyButton($("btnOverlay"), async () => {
  await sendBg({ type: "V5_LAUNCH_OVERLAY" });
});
function showRepeatConfirmBanner(summary, onConfirm) {
  let overlay = document.getElementById('v5RepeatConfirmOverlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'v5RepeatConfirmOverlay';
    overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,0.68);display:flex;align-items:center;justify-content:center;padding:16px;';
    document.body.appendChild(overlay);
  }
  overlay.innerHTML = `
    <div style="width:100%;max-width:340px;padding:16px;border-radius:12px;background:#1e1b18;border:2px solid #f59e0b;box-shadow:0 12px 32px rgba(0,0,0,0.7);color:#fef3c7;font-size:13px;line-height:1.5;">
      <div style="font-size:15px;font-weight:800;color:#fbbf24;margin-bottom:6px;">⚠️ 이미 실행 완료된 JSON 명령입니다</div>
      <div style="color:#fde68a;margin-bottom:14px;word-break:keep-all;">대상: <b>${String(summary || '마지막 JSON').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}</b><br>이미 실행된 명령을 한 번 더 반복 실행할까요?</div>
      <div style="display:flex;gap:8px;">
        <button id="btnRepeatNo" style="flex:1;padding:8px 10px;border:1px solid #78350f;border-radius:8px;background:#292524;color:#fde68a;font-weight:600;cursor:pointer;">취소</button>
        <button id="btnRepeatYes" style="flex:1;padding:8px 10px;border:none;border-radius:8px;background:#f59e0b;color:#111827;font-weight:800;cursor:pointer;">반복 실행</button>
      </div>
    </div>
  `;
  overlay.style.display = 'flex';
  document.getElementById('btnRepeatYes').onclick = async () => {
    overlay.style.display = 'none';
    await onConfirm();
  };
  document.getElementById('btnRepeatNo').onclick = () => {
    overlay.style.display = 'none';
  };
}

$("btnForceExec").onclick = () => withBusyButton($("btnForceExec"), async () => {
  const tid = Number($("targetAi").value) || null;
  const res = await sendBg({ type: "V5_FORCE_SCAN_EXEC", tabId: tid, forceRepeat: false });
  if (res?.alreadyExecuted) {
    showRepeatConfirmBanner(res.summary, () => withBusyButton($("btnForceExec"), async () => {
      await sendBg({ type: "V5_FORCE_SCAN_EXEC", tabId: tid, forceRepeat: true });
    }));
  }
});
$("btnResendResult").onclick = () => withBusyButton($("btnResendResult"), async () => {
  const tid = Number($("targetAi").value) || null;
  await sendBg({ type: "V5_RESEND_LAST_RESULT", tabId: tid });
});
$("btnClear").onclick = () => sendBg({ type: "V5_CLEAR_LOGS" });

checkBridge();
loadAiTabs();
loadMonitors();
setInterval(checkBridge, 2000);
