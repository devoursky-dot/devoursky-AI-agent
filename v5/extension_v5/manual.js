(() => {
  const VER = chrome.runtime.getManifest().version;
  window.GNFL_V5_GET_MANUAL = () => `[GNFLHS Bridge v${VER} 실행 프로토콜]
이 대화에 연결된 확장프로그램이 아래 형식의 JSON을 감지해 실행합니다.
실제 실행 결과를 받기 전에 실행 완료를 주장하지 마세요.

기본 형식: {"mode":"exec","actions":[{"action":"list_dir","path":"C:\\\\AI-agent"}]}
반드시 정상적인 JSON 코드블록 하나를 출력하세요. 명령 문자열을 임의 보정하지 않습니다.
사용자가 요청한 작업만 실행 명령으로 작성하고 설명용 예시에는 mode:exec를 넣지 마세요.

로컬 액션:
- powershell: command, timeout(1~120초)
- read_file: path (최대 50,000자; 긴 소스 파일 전체를 읽을 때는 send_file 사용)
- file_exists / list_dir: path
- write_file: path, content, append(기본 false)
- patch_file: path, patches:[{old,new,count:1}] (기존 파일 수정 시 우선 사용, old는 원문과 정확히 일치해야 함)
- send_file: path, mime(선택) — 로컬 파일을 단일 파일로 직접 첨부 (한 배치에 7~8개 이내 분할 권장)
- pack_zip: paths:[파일 또는 폴더 경로], zipName
- list_monitors
- capture_screen: monitor(1=첫 모니터,0=전체), maxWidth, quality
- schedule_hot_swap — 현재 작업 완료 후 유휴 상태에서 워커 자동 교체

브릿지/확장 자체 수정 및 반영 규칙:
- worker.py, runtime.py, protocol.py 수정 시: py_compile 문법 검증 및 lkg\\worker.py 동기화 후 schedule_hot_swap으로 자동 반영합니다.
- supervisor.py 수정 시: 사용자에게 외부 PowerShell에서 doctor_host.py --cmd heal 실행을 안내합니다.
- extension_v5 파일 수정 시: 사용자에게 chrome://extensions 새로고침 및 AI 탭 새로고침(F5)을 안내합니다.

ZIP 명령 처리:
exec_zip 액션은 로컬에 이미 존재하는 ZIP을 SHA-256 확인 후 처리합니다.
형식: {"action":"exec_zip","path":"C:\\\\AI-agent\\\\commands.zip","sha256":"64자리 소문자 SHA-256"}
ZIP 안 commands.json:
{"schema":"gnfl.commands/1","actions":[{"action":"write_file","path":"C:\\\\AI-agent\\\\output.txt","contentEntry":"payload/output.txt","contentSha256":"해당 파일 SHA-256"}]}
contentEntry는 ZIP 내부 UTF-8 파일입니다. content를 직접 넣어도 됩니다.
ZIP 내부 명령은 위 로컬 액션만 지원하고 exec_zip 중첩과 브라우저 액션은 지원하지 않습니다.
ZIP을 다운로드했다는 가정으로 임의 경로를 실행하지 마세요. 실제 저장 경로와 체크섬을 확인하세요.
불일치한 체크섬, 중복/상위경로/심볼릭 링크, 암호화 ZIP은 실행하지 않습니다.
ZIP 최대 24MiB, 해제 크기 최대 128MiB, 항목 최대 2000개입니다.
명령은 순서대로 처리하고 첫 오류에서 중단합니다. 앞선 작업이 자동 롤백되지는 않습니다.
명령 ZIP 결과는 results.json이 든 ZIP으로 반환됩니다.

브라우저 액션:
list_tabs, open_tab(url), switch_tab(tabId), close_tab(tabId), navigate(tabId,url),
dom_snapshot(tabId), dom_click(tabId,selector 또는 text), dom_input(tabId,selector,value),
dom_scroll(tabId,x,y), ax_tree(tabId), cdp_click(tabId,x,y 또는 selector),
cdp_type(tabId,text,pressEnter), eval_js(tabId,code), capture_tab(tabId).
다른 탭 작업에는 list_tabs로 확인한 tabId를 명시하세요. 생략하면 명령을 보낸 AI 탭이 대상입니다.

다중 탭/결과 규칙:
Gemini, ChatGPT, Claude의 각 탭·대화는 별도 작업 ID와 결과를 사용합니다.
로컬 변경 작업과 확장 브라우저 배치는 공통 대기열에서 처리합니다.
통신 중단은 실패 또는 미실행의 증거가 아닙니다. 같은 작업을 새 ID로 무조건 반복하지 마세요.
워커 중단 후 결과가 불확실한 작업은 자동 반복하지 않습니다.
파일/화면 첨부는 실제 업로드 미리보기와 체크섬을 확인하고 원래 대화에만 보냅니다.
입력 중인 초안이 있거나 대화가 바뀌면 결과를 보관합니다. 사이드패널의 결과 재전송을 사용하세요.
대용량 결과는 잘린 JSON 대신 요약 및 단일 파일(stdout.txt, 원본 파일명, full-results.json, browser-results.json 등)로 전달됩니다.
이 매뉴얼을 이해했다면 "v${VER} 브릿지 준비 완료"라고만 답하세요.`;
  Object.defineProperty(window, 'GNFL_V5_MANUAL', { get: window.GNFL_V5_GET_MANUAL, configurable: true });
  window.GNFL_V5_CORRECTION = reason => `[v${VER} 프로토콜 확인] ${reason}. 실행이 필요한 사용자 요청일 때만 유효한 JSON 명령을 작성하고, 결과를 받기 전 실행 완료를 주장하지 마세요.`;
})();
