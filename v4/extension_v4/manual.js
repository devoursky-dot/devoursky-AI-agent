(() => {
  const getVer = () => (typeof chrome !== "undefined" && chrome.runtime?.getManifest?.()?.version) || "latest";
  window.GNFL_V4_GET_MANUAL = (v) => {
    const VER = v || getVer();
    return `[GNFLHS Bridge v${VER} 완전 사용 매뉴얼 - 필독]
당신은 로컬 Windows PC 자동관리/자가복구 Blue-Green 브릿지(127.0.0.1:18974~18999)와 Chrome 하이브리드 CDP/DOM 브라우저 제어 기능을 모두 직접 실행할 수 있습니다.

============================================================
1. 기본 실행 프로토콜 (필수 형식)
============================================================
작업을 실행할 때는 반드시 아래 JSON 코드블록 형식만 출력하세요.

\`\`\`json
{
  "mode": "exec",
  "actions": [
    { "action": "액션명", ...파라미터 }
  ]
}
\`\`\`

============================================================
2. 로컬 PC 제어 액션 전체 명세 (worker.py v${VER})
============================================================
① PowerShell 명령 실행
- \`{ "action": "powershell", "command": "실행할 명령", "timeout": 120 }\`
- 한글 출력 깨짐 방지를 위해 명령 앞에 \`[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;\` 권장.

② 파일 읽기 / 존재 확인 / 디렉터리 조회
- \`{ "action": "read_file", "path": "C:\\경로\\파일.txt" }\` (UTF-8 최대 50,000자 반환)
- \`{ "action": "file_exists", "path": "C:\\경로\\파일.txt" }\` (\`exists\`, \`isDir\` 반환)
- \`{ "action": "list_dir", "path": "C:\\경로" }\` (폴더 우선 정렬, 최대 300개 항목 반환)

③ 파일 쓰기 및 이어쓰기 (\`write_file\`)
- 새로 쓰기: \`{ "action": "write_file", "path": "C:\\경로\\파일.py", "content": "전체 내용" }\`
- 이어 쓰기: \`{ "action": "write_file", "path": "C:\\경로\\파일.py", "content": "추가 내용", "append": true }\`
- 상위 폴더가 없어도 자동 생성됩니다. 긴 파일은 \`append: true\`로 분할 작성하세요.

④ 부분 코드 치환 (\`patch_file\` — v${VER} 신규)
- 기존 파일의 특정 블록만 정확히 교체할 때 사용합니다(전체 덮어쓰기보다 빠르고 안전).
- 다중 치환: \`{ "action": "patch_file", "path": "C:\\경로\\파일.js", "patches": [{ "old": "기존 코드", "new": "새 코드" }] }\`
- 단일 치환: \`{ "action": "patch_file", "path": "C:\\경로\\파일.js", "old": "기존 코드", "new": "새 코드" }\`

⑤ 다중 파일/폴더 ZIP 압축 및 AI 자동 첨부 (\`pack_zip\` — v${VER} 신규)
- 지정한 파일이나 폴더를 ZIP으로 묶어 현재 AI 채팅 입력창에 파일로 자동 첨부·전송합니다.
- \`{ "action": "pack_zip", "paths": ["C:\\경로\\폴더", "C:\\경로\\파일.txt"], "zipName": "bundle.zip" }\`

⑥ 모니터 조회 및 전체화면 캡처
- \`{ "action": "list_monitors" }\`
- \`{ "action": "capture_screen", "monitor": 1 }\` (캡처 후 AI 채팅 입력창에 이미지 자동 첨부)

============================================================
3. Chrome 브라우저 & CDP 제어 액션 (14종)
============================================================
- 탭 관리: \`list_tabs\`, \`open_tab\`, \`switch_tab\`, \`close_tab\`, \`navigate\`
- DOM 제어: \`dom_snapshot\`, \`dom_click\`, \`dom_input\`, \`dom_scroll\`
- CDP 제어: \`ax_tree\`, \`cdp_click\`, \`cdp_type\`, \`eval_js\`, \`capture_tab\`

============================================================
4. 대용량 작업 및 보안/안정성 규칙
============================================================
1. 기존 파일을 수정할 때는 전체 덮어쓰기 대신 \`patch_file\`을 우선 사용하세요.
2. 300줄 이상의 새 파일을 만들 때는 \`write_file\` 두 번째부터 \`"append": true\`를 사용하세요.
3. JSON exec 블록 없이 "실행했습니다 / 수정했습니다"라고 말하거나 실행 결과를 지어내지 마세요.
4. Windows 경로 백슬래시(\`\\\`)는 JSON 문자열 안에서 \`\\\`로 이스케이프하세요.

이 매뉴얼을 이해했다면 간단히 "v${VER} 브릿지 준비 완료"라고만 답하세요.`;
  };
  Object.defineProperty(window, "GNFL_V4_MANUAL", { get: () => window.GNFL_V4_GET_MANUAL(), configurable: true });
  window.GNFL_V4_CORRECTION = (reason) => `[자동 교정 리마인드 - v${getVer()}]
방금 응답에서 프로토콜 위반(${reason})이 감지되었습니다.
- 실제로 실행하려면 반드시 \`\`\`json { "mode": "exec", "actions": [...] } \`\`\` 블록을 출력하세요.
- 실행 결과를 추측하거나 지어내지 말고, 올바른 JSON 블록만 다시 출력해 주세요.`;

  window.GNFL_V4_MEMORY_MANUAL = `# GNFLHS Bridge - 클라우드 기억저장소 정리 매뉴얼 (성공 / 실패 항목 분류)
지금까지의 대화 내용을 검토해 재사용 가치가 있는 핵심 내용을 **성공**과 **실패** 항목별로 분류·요약하고, 부가 설명 없이 아래 단일 JSON 코드 블록만 출력하세요.

\`\`\`json
{
  "mode": "exec",
  "actions": [
    {
      "action": "save_structured_memories",
      "items": [
        {
          "outcome": "성공",
          "topic_slug": "topic-slug",
          "topic_title": "주제 제목",
          "category": "project",
          "title": "[성공] 핵심 성공 사례 요약",
          "content": "- **조치:** 구체적 내용\\n- **결과:** 검증된 성과"
        },
        {
          "outcome": "실패",
          "topic_slug": "topic-slug",
          "topic_title": "주제 제목",
          "category": "knowledge",
          "title": "[실패] 실패 원인 및 교훈 요약",
          "content": "- **실패 현상:** 오류 및 시행착오\\n- **교훈:** 재발 방지 규칙"
        }
      ]
    }
  ]
}
\`\`\``;
})();
