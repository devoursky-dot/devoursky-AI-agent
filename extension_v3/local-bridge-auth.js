export const LOCAL_BRIDGE_URL = 'http://127.0.0.1:18971';
const BRIDGE_HOST = 'com.gnflhs.bridge_v3';
let bridgeConnection = null;

export function connectLocalBridge() {
  if (!bridgeConnection) {
    bridgeConnection = chrome.runtime.sendNativeMessage(BRIDGE_HOST, { type: 'connect' })
      .catch(() => { throw new Error('이 PC의 브릿지 관리자를 열어 Chrome 자동 연결을 등록하세요.'); })
      .then(result => {
        if (!result?.ok || typeof result.credential !== 'string' || !result.credential) {
          throw new Error('이 Windows 계정에서 브릿지 인증 정보를 읽지 못했습니다. 브릿지 관리자 상태를 확인하세요.');
        }
        return result.credential;
      })
      .catch(err => {
        bridgeConnection = null;
        throw err;
      });
  }
  return bridgeConnection;
}

export function resetLocalBridge() {
  bridgeConnection = null;
}

export function stopLocalBridge() {
  bridgeConnection = null;
  return chrome.runtime.sendNativeMessage(BRIDGE_HOST, { type: 'stop' });
}
