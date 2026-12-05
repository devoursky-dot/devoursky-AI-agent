const $ = (id) => document.getElementById(id);

function renderAlert(data) {
  const kind = data?.kind || 'err';
  const detail = data?.detail || '브릿지 연결 또는 실행 중 오류가 발생했습니다.';
  const time = data?.time || new Date().toLocaleTimeString();
  const titleMap = {
    warn: '⚠️ 오토파일럿 안전 일시정지 (WARN)',
    err: '❌ 브릿지 / 명령 실행 오류 (ERR)',
    off: '🔌 로컬 브릿지 연결 끊김 (OFF)',
    ok: '✅ 브릿지 정상 복구됨'
  };
  $('statusBadge').className = `badge ${kind}`;
  $('statusBadge').textContent = kind.toUpperCase();
  $('statusTime').textContent = time;
  $('statusTitle').textContent = titleMap[kind] || titleMap.err;
  $('statusDetail').className = `msg ${kind === 'warn' ? 'warn' : (kind === 'ok' ? 'ok' : '')}`;
  $('statusDetail').textContent = detail;
}

chrome.storage.local.get('lastAlertInfo').then(({ lastAlertInfo }) => {
  if (lastAlertInfo) renderAlert(lastAlertInfo);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.lastAlertInfo?.newValue) {
    renderAlert(changes.lastAlertInfo.newValue);
  }
});

$('btnRecheck').addEventListener('click', async () => {
  $('btnRecheck').disabled = true;
  $('btnRecheck').textContent = '확인 중...';
  try {
    const res = await chrome.runtime.sendMessage({ type: 'CHECK_BRIDGE_NOW' });
    if (res?.ok) {
      renderAlert({ kind: 'ok', detail: '로컬 브릿지(18971)가 정상 응답합니다.', time: new Date().toLocaleTimeString() });
    } else {
      renderAlert({ kind: 'off', detail: res?.error || '브릿지 응답 없음', time: new Date().toLocaleTimeString() });
    }
  } catch (err) {
    renderAlert({ kind: 'off', detail: err?.message || '확인 실패', time: new Date().toLocaleTimeString() });
  } finally {
    $('btnRecheck').disabled = false;
    $('btnRecheck').textContent = '🔄 재연결 확인';
  }
});

$('btnOpenSide').addEventListener('click', async () => {
  try {
    const wins = await chrome.windows.getAll({ windowTypes: ['normal'] });
    const target = wins.find((w) => w.focused) || wins[0];
    if (target?.id) await chrome.sidePanel.open({ windowId: target.id });
    window.close();
  } catch {}
});

$('btnClose').addEventListener('click', () => window.close());
