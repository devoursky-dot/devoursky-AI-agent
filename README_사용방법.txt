GNFLHS v2.61

집 PC 및 가상머신

1. bridge와 extension 폴더를 같은 상위 폴더에 복사합니다.
2. bridge\GNFLHS_관리자_실행.vbs를 더블클릭해 브릿지를 모두 시작합니다.
3. Chrome 확장프로그램 페이지에서 개발자 모드를 켜고 extension 폴더를 로드합니다.
4. 브릿지 관리자가 이 Windows 계정에 Chrome 자동 연결을 등록합니다.
5. 학교 AI는 이 PC의 v2.61 브릿지를 통해 연결됩니다. 패널을 열 때 자동 확인합니다.

브라우저 제어, 파일·기억·명령 작업은 이 PC에서 실행됩니다. 학교 AI 요청은
school_ai_request 명령을 사용할 때만 v2.61 브릿지가 학교 AI 전용 앱에 요청을
전달합니다. 학교 PC에서는 그 PC에서 실행 중인 AI 앱에 직접 전달합니다.

학교 PC

school-ai-server 폴더를 복사합니다. school-ai-server\README.md의 설정 절차와
부팅 자동 실행 등록을 참고하세요. 이 서버 앱은 Python 3과 기존 로컬 모델을
사용합니다. 집 PC에는 school-ai-server 폴더가 필요하지 않습니다.

웹사이트 열고 제어하기

다음 작업 JSON을 복사한 후 사이드 패널의 '클립보드 읽어와서 즉시 실행'을 누릅니다.

   {"actions":[{"action":"open_url","url":"https://example.com/"},{"action":"read_tab"}]}

open_url은 사이트를 새 탭에 열고, 같은 작업에 이어지는 페이지 제어는 그 탭에서
실행합니다. 새로 연 탭은 다음 JSON 명령에도 작업 탭으로 기억됩니다.
사이드 패널의 탭 목록에서 다른 탭을 선택하거나 list_tabs와 select_tab 명령을
사용할 수 있습니다. 본문 읽기가 차단되면 탭 제목과 주소를 먼저 표시합니다.
사이트 권한 문제라면 사이드 패널에 사이트 접근 허용 버튼이 표시됩니다.

   {"actions":[{"action":"list_tabs"}]}
   {"actions":[{"action":"select_tab","tabId":123},{"action":"read_tab"}]}
   {"actions":[{"action":"click","x":120,"y":180},{"action":"input","focused":true,"value":"새 입력"}]}

click의 x, y는 브라우저 탭 화면의 왼쪽 위를 (0, 0)으로 하는 CSS 픽셀 좌표입니다.


AI 대화창의 파일 다운로드와 첨부

열린 ChatGPT·Gemini·Claude 대화창을 사용합니다. 대화창이 여러 개라면
명령에 aiTabId를 지정할 수 있습니다. AI 답변의 JSON 코드 블록은 오토파일럿이
켜져 있을 때 실행되며, 수동으로는 클립보드 실행을 사용할 수 있습니다.
다운로드 및 첨부 전에 확인창이 나타납니다.

   {"actions":[{"action":"download_ai_file","text":"보고서.csv"}]}
   {"actions":[{"action":"download_ai_file","url":"https://example.com/report.csv"}]}
   {"actions":[{"action":"upload_to_ai","source":"file","path":"C:\\work\\report.csv"}]}
   {"actions":[{"action":"upload_to_ai","source":"screenshot","sourceTabId":123}]}
   {"actions":[{"action":"upload_to_ai","source":"browser_context","sourceTabId":123}]}

다운로드는 Chrome이 실행 중인 PC의 다운로드 폴더에 저장됩니다. 완료가
확인되면 결과의 path에 저장 위치가 표시됩니다. 대화창 링크는 text 또는
selector로 지정할 수 있습니다. sandbox/blob 링크는 대화창에서 직접 엽니다.
링크를 눌렀지만 파일을 식별하지 못한 경우 Chrome 다운로드 목록에서 확인합니다.

PC 파일 첨부는 Chrome이 열린 PC의 v2.61 추가 서비스와 로컬 토큰을 사용합니다.
브라우저 탭 화면 첨부는 필요할 때 '화면 첨부 권한 허용'을 누릅니다.
sourceTabId를 생략하면 작업 대상 탭을 사용합니다. browser_context에는 탭
제목, URL, 화면 크기와 스크롤 위치가 들어갑니다. 필요하면 includeText:true로
페이지 본문 일부를 포함할 수 있습니다. 첨부가 선택되면 AI 대화창에서 파일
미리보기를 확인한 후 전송합니다.


학교 AI 작업 명령

   {"actions":[{"action":"school_ai_request","task":"chat","prompt":"질문 내용","result":{"file":true}}]}

   {"actions":[{"action":"school_ai_request","task":"analyze_image","prompt":"화면을 설명해 주세요","inputs":[{"source":"browser_screenshot"}],"result":{"delivery":"origin_chat_draft"}}]}

입력 파일은 {"source":"file","path":"C:\\work\\sample.png"}로 지정합니다.
준비된 모델이 있을 때 transcribe 작업도 같은 형식으로 오디오 파일을 받습니다.
결과는 실행 로그에서 확인할 수 있습니다. 요청이 처리 중이면
school_ai_status의 jobId로 조회합니다. 결과에 fileId가 있으면
school_ai_download로 내려받거나 school_ai_attach_result로 대화창에 첨부합니다.
화면을 보내려면 화면 첨부 권한을 먼저 허용합니다.
