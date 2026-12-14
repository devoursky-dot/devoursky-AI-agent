# GNFLHS Web-AI Bridge v5.1.0

v4와 별도 폴더·포트·Native Host·저장 키로 동작하는 Windows용 업데이트입니다.
Gemini, ChatGPT, Claude의 탭마다 명령과 결과를 구분하며, ZIP 파일은 체크섬을 확인하고 전송합니다.

## Windows 빠른 설치

전체 ZIP을 풀고 v5 폴더의 INSTALL_GNFLHS_v5.bat를 실행합니다. Python 3.10 이상이 필요합니다. Chrome 또는 Edge에서 extension_v5를 압축해제된 확장 프로그램으로 등록하고 실제 ID를 입력합니다. 확장 프로그램은 AI 응답에 따라 로컬 명령을 실행할 수 있으므로 신뢰하는 대화에서만 사용하세요.

기존 v5 사용자는 작업을 마친 후 기존 확장 프로그램을 끄고 기존 브릿지를 종료하세요. 새 폴더에서 설치하고 두 버전을 동시에 실행하지 마세요. 이전 PC의 data 폴더와 호스트 등록 파일은 복사하지 마세요.

5.1.0은 이미지와 문서 동시 첨부, 전송 버튼 교체 대기 및 ChatGPT Work 사용자 메시지 확인을 개선합니다.

## 수동 설치와 시작

1. Python 3.10 이상과 Chrome/Edge 120 이상을 사용합니다. 개발·검증 환경은 Python 3.12입니다.
2. PowerShell에서 의존성을 설치합니다.

   ```powershell
   cd C:\AI-agent\v5
   python -m pip install -r requirements.txt
   ```

   HTTP·파일·ZIP 처리는 표준 라이브러리만 사용합니다. `mss`, `Pillow`는 화면 캡처에 필요하고, 오버레이는 Python의 `tkinter`를 사용합니다.
3. `chrome://extensions` 또는 `edge://extensions`에서 개발자 모드를 켠 뒤 **압축해제된 확장 프로그램 로드**로 `C:\AI-agent\v5\extension_v5`를 선택합니다.
4. 표시된 확장 ID를 사용해 아래 스크립트를 실행합니다. 경로 기반 ID 계산도 지원하지만 실제 ID를 명시하는 편이 확실합니다.

   ```powershell
   .\start_v5.ps1 -ExtensionId "확장관리화면의32자리ID"
   ```

   현재 Python 경로에 맞는 실행 파일과 Native Host 설정을 생성하고, 현재 사용자 Chrome/Edge 레지스트리에 등록합니다. 관리자 권한은 필요하지 않습니다.
5. AI 대화 탭을 새로고침하고 사이드패널을 엽니다. 대상 AI 탭을 선택한 뒤 **매뉴얼 전송**을 누릅니다.
6. v4와 v5 확장프로그램의 AI 명령 자동 실행을 같은 AI 탭에서 동시에 켜지 마세요. 브릿지 포트는 분리되지만 두 확장프로그램이 같은 답변을 각각 실행할 수 있습니다.

서로 다른 Chrome/Edge 확장 ID를 추가 등록할 때는 아래와 같이 모두 지정합니다.

```powershell
python -B .\bridge\doctor_host.py --register --extra-id "Chrome의ID" --extra-id "Edge의ID"
```

실제 생성 작업에서는 Native Host 등록이나 사용자의 기존 브라우저 설정을 변경하지 않았습니다. 위 설치 단계는 사용자가 v5를 적용할 때 실행합니다.

## 주요 변경

- **탭·대화별 식별:** 확장 ID, 브라우저 탭 세션 ID, 대화 URL 해시를 결합한 owner로 작업·결과·첨부파일을 구분합니다.
- **작업 ID 유지:** SQLite에 요청, 상태, 결과를 저장합니다. 같은 ID·같은 내용의 재요청은 기존 작업을 조회하고, ID를 다른 내용/소유자로 재사용하면 거부합니다.
- **직렬 실행:** 하나의 확장프로그램에서 브라우저 배치를 순서대로 처리하고, Python 워커는 모든 로컬 작업을 한 실행 대기열에서 처리합니다. 첫 액션 실패 시 뒤따르는 액션을 중단합니다.
- **대상 탭 고정:** 브라우저 액션에 `tabId`가 없으면 명령을 보낸 AI 탭이 대상입니다. 다른 탭을 조작하려면 ID를 명시해야 합니다. 실행/결과 전달 중인 다른 AI 탭에는 보호 잠금을 적용합니다.
- **과거 명령 방지:** 새로 로드된 대화 기록은 자동 실행하지 않습니다. 사용자가 해당 대화에서 전송 버튼/Enter로 새 요청을 보내거나 수동 실행을 선택하면 자동 처리를 활성화합니다. 잘못된 JSON을 실행 가능한 다른 명령으로 임의 보정하지 않습니다.
- **결과 전달:** 원래 대화 URL을 확인하고 초안·기존 첨부가 있으면 보류합니다. 전송 버튼은 한 번만 클릭하고, 사용자 메시지에서 결과 ID를 확인합니다. 불확실한 전송은 자동 반복하지 않습니다.
- **안전한 워커 교체:** 실행/대기 작업이 있으면 교체와 정상 종료를 보류합니다. 교체된 이전 워커를 종료하기 전에 요청을 비우고, 자식 프로세스를 방치하지 않습니다.
- **인증:** Native Messaging을 통해 받은 토큰과 등록된 확장 Origin을 사용합니다. 워커는 별도의 내부 토큰을 요구합니다. 토큰은 AI 콘텐츠 스크립트에 전달하지 않습니다.
- **수정한 v4 오류:** 매뉴얼 함수 범위, 잘못된 원격 매뉴얼 URL 의존, ZIP의 PNG 오인, 잘린 JSON, 상태 전달, LKG 기준 경로, 포트 탐색 범위, 중복 파일명 등을 정리했습니다.

## ZIP 명령과 결과

### 일반 파일/폴더 보내기

`pack_zip`에 `paths`와 `zipName`을 지정하면 파일마다 서로 다른 ZIP 항목 경로를 생성합니다. 같은 이름의 파일을 여러 폴더에서 모아도 충돌하지 않습니다.

ZIP에는 `manifest.json`과 `files/`가 들어갑니다. manifest는 각 항목의 경로, 크기, SHA-256을 기록합니다. `.git`, `node_modules`, 실행 데이터 폴더 등은 제외하며 심볼릭 링크와 junction을 따라가지 않습니다.

### 큰 명령 묶음 보내기

명령 ZIP의 구조:

```text
commands.zip
├─ commands.json
└─ payload/
   └─ 001.txt
```

`commands.json` 형식:

```json
{
  "schema": "gnfl.commands/1",
  "actions": [
    {
      "action": "write_file",
      "path": "C:\\AI-agent\\v5\\example-output.txt",
      "contentEntry": "payload/001.txt",
      "contentSha256": "payload 파일의 실제 SHA-256"
    }
  ]
}
```

체크섬을 AI가 추측해 작성하지 않도록 생성 도구를 제공합니다.

```powershell
python -B .\tools\make_command_zip.py .\examples\read-only-spec.json .\my-commands.zip
```

도구는 ZIP 경로·크기·실제 SHA-256을 출력합니다. `write_file` 명령의 `contentFile`에 원본 파일 경로를 지정하면 payload를 넣고 `contentEntry`와 `contentSha256`을 자동 생성합니다. 상대 경로는 spec 파일 위치 기준입니다. 기존 ZIP은 덮어쓰지 않습니다.

AI는 실제 로컬 저장 경로와 체크섬을 확인한 뒤 `exec_zip` 액션에 `path`, `sha256`을 전달합니다. ZIP이 웹 채팅에 보인다는 이유만으로 로컬에 다운로드되었다고 가정하지 않습니다. 이번 버전은 웹 첨부를 임의 자동 다운로드/실행하지 않으며, 로컬에 저장된 명령 ZIP을 처리합니다.

- ZIP 전체 SHA-256, CRC, 항목 경로, 중복 이름, 크기, 압축 비율을 실행 전에 검사합니다.
- 모든 payload 참조와 체크섬을 검사한 후 첫 액션을 실행합니다.
- 내부 액션은 로컬 파일·PowerShell·캡처·ZIP 액션을 지원합니다. 중첩 `exec_zip`과 브라우저 액션은 거부합니다.
- 결과는 `results.json`과 생성된 파일/화면 아티팩트를 포함한 `command-results.zip`으로 반환합니다.
- ZIP 최대 24 MiB, 해제 크기 최대 128 MiB, 항목 최대 2,000개, 단일 입력 파일 최대 16 MiB, 배치 액션 최대 100개입니다. 파일이 지나치게 잘 압축되는 ZIP도 확장 비율 제한에 걸릴 수 있어 생성 도구는 ZIP_STORED를 사용합니다.
- 실패하면 그 뒤 액션을 중단합니다. 이미 완료한 파일 변경이나 외부 명령은 자동 롤백하지 않습니다.

### 첨부 전송

브릿지는 대형 Base64를 명령 응답에 통째로 싣지 않고 아티팩트 ID를 반환합니다. 확장은 192 KiB씩 읽고 전체 크기와 SHA-256을 재검사한 뒤 정확한 파일명과 MIME으로 `File`을 생성합니다.

첨부 미리보기와 업로드 종료를 확인하지 못하면 결과를 보관합니다. 다른 대화로 바뀌거나 초안을 작성 중이어도 보류합니다. 원래 대화로 돌아와 사이드패널에서 **결과 재전송**을 누르세요. 결과 ID가 이미 대화에 있으면 다시 보내지 않습니다.

큰 로컬 출력은 원문 `results.json`을 ZIP으로 저장합니다. 큰 브라우저 출력도 별도 ZIP을 생성합니다. 화면에 보내는 요약은 항상 문법적으로 유효한 JSON입니다. 매우 큰 브라우저 결과는 2 MiB 입력 제한 내에서 나누어 요청해야 합니다.

## 실행·복구의 경계

- 프로세스가 실행 중 죽거나 전원이 꺼지면 외부 명령이 어디까지 적용됐는지 완전히 알 수 없습니다. 그 작업을 `interrupted`로 남기고 자동 재실행하지 않습니다. 상태를 확인한 뒤 새로운 작업을 요청해야 합니다.
- 로컬 작업 전송이 끊겼다면 **마지막 JSON 실행**으로 같은 배치 ID를 다시 조회/이어갈 수 있습니다. 이미 완료된 응답을 의도적으로 다시 실행할 때만 반복 실행 확인을 사용합니다.
- 브라우저 클릭은 결과를 저장하기 직전에 서비스워커가 종료될 수 있으므로, 재시작 뒤 그런 클릭을 자동 재현하지 않습니다.
- 대기 중인 로컬 작업은 워커 재시작 후 이어집니다. 실행 중이던 작업은 interrupted 처리합니다.
- 탭 세션 식별은 `chrome.storage.session`을 사용합니다. 같은 탭의 새로고침/서비스워커 재시작은 지원하지만, 브라우저 전체 재시작·확장 리로드·탭 닫기 후에는 이전 탭 세션 결과를 새 탭에 자동 귀속하지 않습니다. 작업 원장과 파일은 디스크에 남습니다.
- 로컬 대기열은 Chrome/Edge가 공유하지만 두 브라우저의 CDP 세션은 각 브라우저가 관리합니다.
- 잠금 화면·권한 제한·각 AI 서비스의 업로드 제한·사이트 DOM 변경은 성공을 보장할 수 없습니다. 미확인 상태를 성공으로 표시하지 않고 원본 결과를 보관합니다.
- LKG는 워커 코드 백업입니다. Python 설치, 라이브러리, supervisor/runtime 자체의 손상까지 복구하는 전체 시스템 백업은 아닙니다.
- 브릿지는 해당 Windows 사용자 권한으로 명령을 실행합니다. 인증 토큰은 웹사이트의 직접 호출을 막는 장치이며 같은 사용자 권한의 악성 로컬 프로그램을 격리하는 OS 샌드박스는 아닙니다.

## 파일 구성

```text
v5/
├─ start_v5.ps1
├─ requirements.txt
├─ extension_v5/
│  ├─ manifest.json
│  ├─ background.js       # Chrome API, 브릿지 인증, UI 메시지
│  ├─ jobs.js             # 탭/대화 식별, 배치 원장, 실행 대기열
│  ├─ content.js          # AI 응답 감지, 검증된 첨부/결과 전송
│  ├─ manual.js
│  └─ sidepanel.html / sidepanel.js
├─ bridge/
│  ├─ doctor_host.py      # Native Host 등록과 시작/복구
│  ├─ supervisor.py       # 인증 프록시, 상태, 워커 교체
│  ├─ worker.py           # 로컬 액션과 ZIP 처리
│  ├─ runtime.py          # 비동기 HTTP 작업 API
│  ├─ protocol.py         # SQLite 작업 원장, 아티팩트, ZIP 검증
│  ├─ auth.py
│  ├─ capture_overlay.py
│  └─ lkg/worker.py
├─ tools/make_command_zip.py
├─ examples/
└─ tests/
```

실행 후 `bridge/data/jobs.sqlite3`, `bridge/data/artifacts/`, `bridge/data/capture-queue.json`, `bridge/data/auth.json`이 만들어집니다. 작업 기록과 파일은 자동 삭제하지 않습니다. 중복 실행 방지 원장을 보존하기 위해 실행 중 `data` 폴더를 삭제하면 안 됩니다. `auth.json`은 다른 사람에게 공유하지 마세요.

v5는 포트 **19074~19099**, Native Host **com.gnflhs.bridge_v5_doctor**를 사용합니다. 오버레이는 선택한 AI 탭으로 캡처를 보내고 성공 확인 후에만 대기열에서 지웁니다. 대상 탭을 먼저 선택해야 합니다.

## 검증

프로젝트 루트 `C:\AI-agent`에서:

```powershell
python -B -m unittest discover -s v5/tests -p "test_*.py" -v
node --test v5/tests/extension.test.mjs
```

테스트는 임시 디렉터리에서 실제 워커와 Supervisor HTTP 서버를 시작합니다. Native Host 레지스트리와 로그인된 AI 대화는 변경하지 않습니다. 확장 테스트는 Chrome API와 DOM을 모의 구현하여 대화 격리, 중복 실행, 서비스워커 재시작, ZIP 이름·체크섬·결과 형식 등을 확인합니다.

실제 로그인된 Gemini/ChatGPT/Claude에서의 화면 업로드와 전송은 설치 후 별도 확인이 필요합니다. 이 테스트 결과를 실제 세 사이트 전체 UI 테스트 통과로 해석하면 안 됩니다.
