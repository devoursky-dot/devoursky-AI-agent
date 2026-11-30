# GNFLHS 학교 AI 서버

이 폴더를 학교 PC에 둡니다. Python 3과 학교 PC의 Ollama 모델을 사용합니다.
텍스트 및 이미지 분석은 Python 표준 라이브러리로 연결합니다. 음성 전사를
사용하는 경우에만 기존 `faster-whisper` 패키지와 로컬 모델 폴더가 필요합니다.

1. `GNFLHS_SchoolAI.exe`를 열면 상태 창이 나오고, 서버와 트레이 아이콘이
   콘솔 없이 시작됩니다. 상태 창에서 로컬 AI 모델 준비와 외부 주소 응답을
   따로 확인할 수 있습니다. 창을 닫아도 서버는 계속 실행됩니다.
   첫 실행에서 `settings.json`이 생성됩니다. 이 PC의 확장프로그램은 기본 주소로 자동 접속합니다.
2. 로컬 확인 주소는 `http://127.0.0.1:18765`입니다. 학교 PC의 v2.61 브릿지는 이 주소로 연결합니다.
   다른 PC의 v2.61 브릿지는 `http://127.0.0.1:18765`로 연결합니다. 외부 포트 18765가 기존
   제어용 브릿지가 아니라 새 AI 서버의 LAN 주소와 포트로 전달되어야 합니다.
   HTTP로 수신할 때는 `host`를 학교 PC의 LAN IP로 지정하고 `allow_http`를
   true로 설정합니다. `allowed_clients`에 허용할 집 PC의 공인 IP 또는 승인된
   접속 대역을 지정합니다. HTTP는 분석 요청과 파일을 암호화하지 않습니다.
3. `chat_model`, `vision_model`에 Ollama에 설치된 모델 이름을 지정합니다.
   학교 PC에 설치된 모델만 준비 목록에 표시됩니다. 음성 전사가 필요하면
   기존 Whisper 캐시를 자동으로 찾습니다. 다른 경로를 쓰면
   `whisper_model_dir`에 학교 PC의 로컬 Whisper 모델 폴더를 입력합니다.
   Ollama가 부팅 계정에서 시작되지 않으면 `ollama_exe`와 `ollama_models`를
   해당 계정에서 접근 가능한 절대 경로로 설정합니다.
4. 학교 PC의 관리자 PowerShell에서 한 번 자동 시작을 등록합니다.

   ```powershell
   powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\register-autostart.ps1 -Pythonw "C:\경로\pythonw.exe"
   ```

   서버 태스크는 Windows가 부팅할 때 모델을 보유한 계정으로 실행되고, 트레이
   태스크는 로그인 시 실행됩니다. 학교 PC에서 재부팅 후 로그인하기 전에
   집 PC의 사이드 패널로 모델 응답을 확인합니다.

집 PC에서는 확장프로그램을 로드하면 학교 AI 주소를 자동으로 확인합니다.
로그는 `server.log`에 기록됩니다. 트레이 아이콘이 알림 영역에 안 보이면
Windows의 숨겨진 아이콘 목록을 확인합니다.

## API

- `GET /v1/health`는 준비된 모델과 작업 목록을 반환합니다.
- `POST /v1/files`는 입력 자료를 받아 파일 ID를 반환합니다.
- `POST /v1/jobs`는 정해진 AI 작업을 등록합니다.
- `GET /v1/jobs/{id}`는 상태와 텍스트 결과를 반환합니다.
- `GET /v1/files/{id}`는 저장하거나 첨부할 결과를 반환합니다.

입력은 합계 15 MiB까지 지원합니다. 텍스트 입력 파일은 파일당 최대 64 KiB입니다.
자료 및 완료된 결과는 최대 한 시간 동안 메모리에 보관합니다. 학교 서버의
파일 경로나 명령 실행 요청은 API에서 받지 않습니다.

