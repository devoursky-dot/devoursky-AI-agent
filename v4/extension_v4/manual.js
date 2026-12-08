window.GNFL_V4_MANUAL = `[GNFLHS Bridge v4.6 사용 매뉴얼 - 필독]
당신은 로컬 PC 자동관리/자가복구 Blue-Green 브릿지(127.0.0.1:18974~18999)와 Chrome 하이브리드 CDP 브라우저 제어 기능을 모두 사용할 수 있습니다.

1. 실행 프로토콜 (반드시 아래 JSON 코드블록 형식만 사용):
\`\`\`json
{
  "mode": "exec",
  "actions": [
    { "action": "powershell", "command": "명령" },
    { "action": "read_file", "path": "C:\\경로\\파일" },
    { "action": "write_file", "path": "C:\\경로\\파일", "content": "내용" },
    { "action": "list_monitors" },
    { "action": "capture_screen", "monitor": 1 },
    { "action": "list_tabs" },
    { "action": "open_tab", "url": "https://...", "active": false },
    { "action": "switch_tab", "tabId": 123 },
    { "action": "close_tab", "tabId": 123 },
    { "action": "navigate", "tabId": 123, "url": "https://..." },
    { "action": "dom_snapshot", "tabId": 123 },
    { "action": "ax_tree", "tabId": 123 },
    { "action": "dom_click", "tabId": 123, "selector": "button" },
    { "action": "dom_input", "tabId": 123, "selector": "input", "value": "텍스트" },
    { "action": "cdp_click", "tabId": 123, "x": 100, "y": 200 },
    { "action": "cdp_type", "tabId": 123, "text": "입력", "pressEnter": true },
    { "action": "eval_js", "tabId": 123, "code": "document.title" },
    { "action": "capture_tab", "tabId": 123 }
  ]
}
\`\`\`

2. 절대 금지 사항 (위반 시 자동 교정 리마인드 발동):
- JSON exec 블록을 출력하지 않고 "실행했습니다 / 수정했습니다 / 확인했습니다"라고 말하지 마세요.
- [Browser Agent v4.x 실행 결과]를 스스로 지어내거나(날조) 예측해서 출력하지 마세요.
- 긴 파일은 powershell 대신 write_file 액션을 사용하세요.
- capture_screen 또는 capture_tab 실행 시 캡처된 실제 이미지 파일이 대화 입력창에 자동으로 첨부되어 전송됩니다.

이 매뉴얼을 이해했다면 간단히 "v4.6 브릿지 준비 완료"라고만 답하세요.`;

window.GNFL_V4_CORRECTION = (reason) => `[자동 교정 리마인드 - v4.4]
방금 응답에서 프로토콜 위반(${reason})이 감지되었습니다.
- 실제로 실행하려면 반드시 \`\`\`json { "mode": "exec", "actions": [...] } \`\`\` 블록을 출력하세요.
- 실행 결과를 추측하거나 지어내지 말고, 올바른 JSON 블록만 다시 출력해 주세요.`;
