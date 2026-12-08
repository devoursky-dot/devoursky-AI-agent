const $ = id => document.getElementById(id);
async function refresh() {
  const st = await chrome.runtime.sendMessage({ type: "V4_STATUS" }).catch(() => null);
  $("status").textContent = st?.ok
    ? `연결됨 (v${st.version} | 슬롯: ${st.slot} | 워커포트: ${st.workerPort})`
    : `연결 안 됨: ${st?.error || "브릿지 꺼짐"}`;
}
chrome.storage.local.get(["v4Enabled", "v4AntiHallucination"], r => {
  if (typeof r.v4Enabled === "boolean") $("chkEnabled").checked = r.v4Enabled;
  if (typeof r.v4AntiHallucination === "boolean") $("chkAnti").checked = r.v4AntiHallucination;
});
$("chkEnabled").onchange = e => chrome.storage.local.set({ v4Enabled: e.target.checked });
$("chkAnti").onchange = e => chrome.storage.local.set({ v4AntiHallucination: e.target.checked });
$("btnManual").onclick = async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const res = await chrome.runtime.sendMessage({ type: "V4_SEND_MANUAL", tabId: tab?.id || null }).catch(e => ({ ok: false, error: e?.message || String(e) }));
  if (res?.ok) window.close();
  else $("status").textContent = `매뉴얼 전송 실패: ${res?.error || "오류"}`;
};
$("btnSwap").onclick = async () => {
  const res = await chrome.runtime.sendMessage({ type: "V4_HOT_SWAP" }).catch(() => null);
  $("status").textContent = res?.ok ? `교체 완료 -> ${res.slot} (${res.workerPort})` : `교체 실패: ${res?.error || "오류"}`;
};
refresh();
