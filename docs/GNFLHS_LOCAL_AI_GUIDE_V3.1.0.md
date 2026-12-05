# GNFLHS Browser Agent v3.1.0 — 로컬 AI와 토큰 최적화 운영 매뉴얼

> 2026-12-05 기준. 이 문서는 공개용 운영 지침이며 개인 계정·인증 토큰·교내 비공개 정보는 포함하지 않습니다.

## 1. 목적
로컬 Ollama 모델로 반복·단순 작업을 먼저 수행하고, 필요한 핵심 결과만 ChatGPT/Codex에 전달하여 전송량과 유료 모델 토큰 사용을 절감한다. 로컬 모델 사용 자체가 ChatGPT 대화 토큰을 자동으로 줄이는 것은 아니다. 입력 로그와 응답을 요약해 전달해야 실제 절감된다.

## 2. 모델 선택
| 작업 | 권장 모델 | 비고 |
| --- | --- | --- |
| 텍스트 정리·분류·짧은 요약·간단한 JSON 검증 | `qwen2.5-coder:3b` | 빠른 응답 우선 |
| 코드 초안·오류 원인 추정·복잡한 문서 분석 | `qwen2.5-coder:7b` | 품질 우선, 결과 검증 필요 |
| 파일 변환·정형 데이터 필터링·해시 확인 | Python/PowerShell | AI 호출 불필요 |
| 최종 설계·보안 검토·고위험 판단 | ChatGPT/Codex + 사람의 검토 | 로컬 추론 결과를 맹신하지 않음 |

검증된 실행 환경 예시: Intel i7-14700K, RAM 약 64GB, GTX 1650 4GB VRAM. 실측 예시(문제 하나, 실행 조건에 의존): 3B 약 61.8 tokens/s, 7B 약 19.2 tokens/s. 속도 수치만으로 정확도를 판단하지 말 것.

## 3. API 호출
- Ollama: `http://127.0.0.1:11434/api/chat`
- 메인 브릿지: `http://127.0.0.1:18961`
- 보조 브릿지: `http://127.0.0.1:18962`
- 학교 AI 게이트웨이(로컬): `http://127.0.0.1:18765`
- 학교 AI 상태: `GET /v1/health`
- 작업 제출: `POST /v1/jobs`
- 작업 조회: `GET /v1/jobs/{jobId}` — 완료 판별은 `state === "done"`.

`127.0.0.1` 주소는 호출하는 PC 자신을 의미한다. **외부 원격 접속을 보장하지 않는다.** 공개 인터넷에 셸 실행 브릿지를 직접 노출하지 않는다.

## 4. 모델 직접 호출 예시
확장프로그램의 기존 `powershell` 명령에 사용할 수 있는 예시:

```json
{
  "actions": [
    {
      "action": "powershell",
      "cwd": "E:\\AI_Work",
      "timeout": 45,
      "command": "$body=@{model='qwen2.5-coder:3b';messages=@(@{role='user';content='다음 로그를 3줄로 요약하세요: 검사 정상'});stream=$false;options=@{num_predict=128}}|ConvertTo-Json -Depth 6; $r=Invoke-RestMethod 'http://127.0.0.1:11434/api/chat' -Method Post -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 35; Write-Output ('AI_RESPONSE='+$r.message.content)"
    }
  ]
}
```

위 예시의 `model`을 `qwen2.5-coder:7b`로 바꾸면 7B를 호출한다. 서버 기본 모델 설정을 바꾸지 않고 작업마다 모델을 선택할 수 있다.

## 5. 작업 라우팅 규칙
1. AI 없이 가능한 읽기·계산·파일검색은 정형 코드로 수행한다.
2. 단순 자연어 정리에는 3B, 복잡한 분석에는 7B를 사용한다.
3. 큰 로그·문서·스크린샷 원본은 필요 최소한으로 로컬 처리하고 **민감정보를 제외한 요약**을 전달한다.
4. 출력은 `OK | ERROR`, 핵심 요약, 필요한 오류 코드만 반환한다. 긴 원본 로그는 로컬에 보관한다.
5. 모델 출력이 실행 가능한 명령이라도 자동으로 신뢰하지 말고, 수정·삭제·전송 전 검증하고 사용자의 승인을 받는다.
6. 로컬 AI에 `num_predict` 제한을 적용하여 과도한 출력을 줄인다. 단순 작업은 128부터, 복잡한 작업은 512부터 조정한다.
7. 학생 개인정보, API 키, 비밀번호, 인증 토큰, 내부망 비공개 자료는 공개 GitHub와 외부 AI에 업로드하지 않는다.

## 6. GNFLHS 확장프로그램 사용
- `ping`: 브릿지 상태
- `list_tabs`: 접근 가능한 탭 목록
- `read_tab`: 지정 탭의 페이지 정보. `tabId`는 탭 변경 시 달라질 수 있으며 실제 반환 `url` 확인 필요
- `powershell`: 운영체제 작업. 읽기 전용 진단 우선, 변경 전에 백업

Chrome 보호 페이지와 웹사이트 접근 정책은 우회하지 않는다. `read_tab` 결과는 실제 탭 DOM이고, `Invoke-WebRequest`는 별도 HTTP 요청이므로 다를 수 있다. 사이트 차단 페이지를 정상 HTML로 오인하지 않는다.

## 7. 배포 및 동기화
- 본 GitHub 문서는 공개 배포용 복사본이다.
- 사용자의 로컬 원본 시스템 매뉴얼: `E:\\AI_Memory_Vault\\System_Manuals\\GNFLHS_AGENT_MANUAL.md`
- 웹앱 매뉴얼 화면은 Firestore `manuals/latest`를 조회한다. GitHub 문서를 수정해도 Firestore에는 자동 반영되지 않는다.
- 웹앱 정적 파일은 GitHub 저장소의 `portal/`에 두고 Firebase Hosting으로 별도 배포한다.
- 업데이트 후에는 배포된 페이지와 Firestore 반영 여부를 각각 확인한다.
