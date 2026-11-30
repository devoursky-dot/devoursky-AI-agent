import { LOCAL_BRIDGE_URL } from './local-bridge-auth.js';

async function schoolAiFetch(path, options = {}) {
  let response;
  try {
    response = await fetch(LOCAL_BRIDGE_URL + '/school-ai' + path, {
      ...options, redirect: 'error', credentials: 'omit', cache: 'no-store',
      signal: AbortSignal.timeout(23000)
    });
  } catch (err) {
    if (err.name === 'TimeoutError') throw new Error('v2.7.1 브릿지의 학교 AI 응답 시간이 초과되었습니다.');
    throw new Error('이 PC의 v2.7.1 브릿지에 연결하지 못했습니다. 브릿지 실행 상태를 확인하세요.');
  }
  if (response.status === 404 && path === '/v1/health') {
    throw new Error('이 PC의 v2.7.1 브릿지를 최신 파일로 다시 시작하세요.');
  }
  let data;
  try {
    data = await response.json();
  } catch (_) {
    throw new Error('학교 AI에서 JSON 응답을 받지 못했습니다. 서버 주소를 확인하세요.');
  }
  if (!response.ok || !data.ok) throw new Error(data.error || `학교 AI HTTP ${response.status}`);
  return data;
}

export async function schoolAiHealth() {
  const result = await schoolAiFetch('/v1/health');
  if (result.service !== 'gnflhs-school-ai') throw new Error('학교 AI 전용 서버 주소를 확인하세요.');
  return result;
}

export async function uploadSchoolInput(item) {
  const content = atob(item.base64);
  const bytes = new Uint8Array(content.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = content.charCodeAt(i);
  return schoolAiFetch('/v1/files', {
    method: 'POST', body: bytes,
    headers: { 'Content-Type': item.mime || 'application/octet-stream', 'X-Filename': encodeURIComponent(item.name) }
  });
}

export function schoolJobStatus(id) {
  return schoolAiFetch('/v1/jobs/' + encodeURIComponent(id));
}

export function startSchoolJob(task, prompt, fileIds, resultFile) {
  return schoolAiFetch('/v1/jobs', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ task, prompt, fileIds, resultFile })
  });
}

export function getSchoolFile(fileId) {
  return schoolAiFetch('/v1/files/' + encodeURIComponent(fileId));
}

export async function downloadSchoolResult(fileId) {
  const file = await getSchoolFile(fileId);
  const downloadId = await chrome.downloads.download({
    url: `data:${file.mime};base64,${file.base64}`, filename: file.name, conflictAction: 'uniquify'
  });
  return { ok: true, downloadId, name: file.name };
}
