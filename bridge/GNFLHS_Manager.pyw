# GNFLHS Browser Agent v2.61 portable manager
# No installation, no autostart. Requires the Python 3 installation already used by the bridge.
import ctypes
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tkinter as tk
from tkinter import messagebox, ttk
import urllib.request

BRIDGE = Path(__file__).resolve().parent
ROOT = BRIDGE.parent
EXTENSION = ROOT / 'extension'
VAULT = Path(r'E:\AI_Memory_Vault') if Path('E:/').exists() else (ROOT / 'vault' if (ROOT / 'vault').is_dir() else BRIDGE / 'vault')
LOG = Path(r'E:\AI_Work\logs') if Path('E:/').exists() else (BRIDGE / 'logs')
PID_FILE = BRIDGE / 'bridge_pids.json'
SERVICES = (('Main bridge', 'local_bridge.py', 18961), ('Companion', 'v261_service.py', 18962))
NO_WINDOW = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
APP_VERSION = (ROOT / 'VERSION').read_text(encoding='utf-8').strip() if (ROOT / 'VERSION').is_file() else '2.7.1'


def python_exe():
    # Use windowless interpreter for all bridge services.
    exe = Path(sys.executable)
    if exe.name.lower() == 'pythonw.exe':
        return str(exe)
    silent = exe.with_name('pythonw.exe')
    if silent.is_file():
        return str(silent)
    raise RuntimeError('pythonw.exe를 찾을 수 없습니다. Python 설치를 확인하세요.')


def health(port):
    try:
        request = urllib.request.Request('http://127.0.0.1:%d/health' % port)
        if str(BRIDGE) not in sys.path:
            sys.path.insert(0, str(BRIDGE))
        from auth_store import load_or_create_token
        header = 'X-Bridge-Token' if port == 18961 else 'X-Agent-Token'
        request.add_header(header, load_or_create_token())
        with urllib.request.urlopen(request, timeout=1.5) as response:
            data = json.load(response)
            return (data.get('ok') is True and bool(data.get('version'))
                    and (port == 18961 or data.get('port') == port))
    except Exception:
        return False


def main_mode():
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open('http://127.0.0.1:18961/bridge-status', timeout=1) as response:
            state = json.load(response)
        if state.get('service') == 'gnflhs-local-bridge' and bool(state.get('version')):
            return state.get('mode')
    except (OSError, ValueError):
        pass
    return None


def port_used(port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.25)
        return s.connect_ex(('127.0.0.1', port)) == 0


def process_table():
    """Get Windows process command lines with no visible console window."""
    if os.name != 'nt':
        return []
    ps = ('Get-CimInstance Win32_Process | '
          'Where-Object { $_.CommandLine -and $_.Name -in '
          "@('python.exe','pythonw.exe','cmd.exe') } | "
          'Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress')
    try:
        r = subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', ps],
                           text=True, capture_output=True, timeout=8,
                           creationflags=NO_WINDOW)
        if r.returncode or not r.stdout.strip():
            return []
        value = json.loads(r.stdout)
        return [value] if isinstance(value, dict) else (value or [])
    except Exception:
        return []


def matched_processes():
    """Find only processes mentioning this precise v2.61 folder and the known bridge scripts."""
    root = str(ROOT.resolve()).lower()
    scripts = {str((BRIDGE / item).resolve()).lower(): item for _, item, _ in SERVICES}
    found = []
    for row in process_table():
        cmd = str(row.get("CommandLine") or "").lower()
        name = str(row.get('Name') or '').lower()
        pid = int(row.get('ProcessId') or 0)
        if not pid or pid == os.getpid():
            continue
        if name in ('python.exe', 'pythonw.exe'):
            for full, script in scripts.items():
                if full in cmd:
                    found.append((pid, script))
                    break
        elif name == 'cmd.exe' and root in cmd and (
                'start_v261' in cmd or 'local_bridge.py' in cmd or 'v261_service.py' in cmd):
            # Legacy v2.61 launch wrappers only; never end unrelated cmd windows.
            found.append((pid, 'legacy cmd'))
    return found


def port_owners():
    """The listening port pins a child even when Python was run by relative path."""
    if os.name != 'nt':
        return {}
    command = ("Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | "
               "Where-Object { $_.LocalPort -in @(18961,18962) } | "
               "Select-Object LocalPort,OwningProcess | ConvertTo-Json -Compress")
    try:
        r = subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', command],
                           text=True, capture_output=True, timeout=7, creationflags=NO_WINDOW)
        if r.returncode or not r.stdout.strip():
            return {}
        value = json.loads(r.stdout)
        rows = [value] if isinstance(value, dict) else value
        return {int(x['LocalPort']): int(x['OwningProcess']) for x in rows}
    except Exception:
        return {}


def verified_bridge_processes():
    """Match service name AND listening port; never kill a PID based on ID alone."""
    processes = {int(p.get('ProcessId') or 0): p for p in process_table()}
    result = set(matched_processes())
    for name, script, port in SERVICES:
        pid = port_owners().get(port)
        if not pid or pid == os.getpid():
            continue
        proc = processes.get(pid, {})
        cmd = str(proc.get('CommandLine') or '').lower()
        exe = str(proc.get('Name') or '').lower()
        if exe in ('python.exe', 'pythonw.exe') and script.lower() in cmd:
            result.add((pid, script))
    return sorted(result)


def write_pid_file(records):
    """A hint for recovery, not an authority for terminating any PID."""
    try:
        PID_FILE.write_text(json.dumps(records, ensure_ascii=False, indent=2), encoding='utf-8')
    except OSError:
        pass


def read_pid_file():
    try:
        data = json.loads(PID_FILE.read_text(encoding='utf-8'))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


class Manager(tk.Tk):
    def __init__(self):
        super().__init__()
        self.title(f'devoursky-AI-agent v{APP_VERSION} · 관리자')
        self.geometry('590x405')
        self.minsize(565, 385)
        self.configure(bg='#f3f6fb')
        self.status_main = tk.StringVar(value='확인 중')
        self.status_comp = tk.StringVar(value='확인 중')
        self.info = tk.StringVar(value='브릿지는 수동으로 켜고 끕니다. Windows 자동 실행 없음.')
        self.build_ui()
        self.register_chrome()
        self.after(150, self.refresh)
        self.after(2500, self.periodic)

    def build_ui(self):
        frame = ttk.Frame(self, padding=20)
        frame.pack(fill='both', expand=True)
        ttk.Label(frame, text=f'devoursky-AI-agent v{APP_VERSION}', font=('Malgun Gothic', 17, 'bold')).pack(anchor='w')
        ttk.Label(frame, text='PC 브릿지 · 추가 서비스 · Chrome 확장프로그램 관리', font=('Malgun Gothic', 10)).pack(anchor='w', pady=(2, 20))
        grid = ttk.Frame(frame)
        grid.pack(fill='x')
        ttk.Label(grid, text='메인 브릿지 (18961)', font=('Malgun Gothic', 10, 'bold')).grid(row=0, column=0, sticky='w', padx=(0,15), pady=5)
        ttk.Label(grid, textvariable=self.status_main).grid(row=0, column=1, sticky='w', pady=5)
        ttk.Label(grid, text='추가 기능 서비스 (18962)', font=('Malgun Gothic', 10, 'bold')).grid(row=1, column=0, sticky='w', padx=(0,15), pady=5)
        ttk.Label(grid, textvariable=self.status_comp).grid(row=1, column=1, sticky='w', pady=5)
        actions = ttk.Frame(frame)
        actions.pack(fill='x', pady=(18, 10))
        ttk.Button(actions, text='브릿지 모두 시작', command=self.start_all).pack(side='left', padx=(0,8))
        ttk.Button(actions, text='브릿지 모두 종료', command=self.stop_all).pack(side='left', padx=(0,8))
        ttk.Button(actions, text='상태 새로고침', command=self.refresh).pack(side='left')
        ttk.Separator(frame).pack(fill='x', pady=15)
        ttk.Label(frame, text='Chrome 확장프로그램 (최초 한 번 등록)', font=('Malgun Gothic', 10,'bold')).pack(anchor='w', pady=(0,8))
        controls = ttk.Frame(frame)
        controls.pack(fill='x')
        ttk.Button(controls, text='등록 화면 열기', command=self.chrome_setup).pack(side='left', padx=(0,8))
        ttk.Button(controls, text='확장프로그램 폴더 열기', command=self.extension_folder).pack(side='left', padx=(0,8))
        ttk.Button(controls, text='폴더 경로 복사', command=self.copy_path).pack(side='left')
        ttk.Label(frame, text='Chrome 정책상 일반 프로필에 자동 강제 설치는 지원하지 않습니다.', foreground='#6b7280').pack(anchor='w', pady=(10,0))
        ttk.Label(frame, textvariable=self.info, wraplength=540, foreground='#0f4866').pack(anchor='w', pady=(20,0))

    def periodic(self):
        self.refresh()
        self.after(3500, self.periodic)

    def refresh(self):
        for i, (_, script, port) in enumerate(SERVICES):
            label = self.status_main if i == 0 else self.status_comp
            mode = main_mode() if port == 18961 else None
            if mode == 'school_ai_only':
                label.set('▲ 실행 중 · 학교 AI 전용 · PC 제어 인증 필요')
            elif health(port):
                label.set(f'● 실행 중 · v{APP_VERSION}')
            elif mode == 'full':
                label.set('▲ 실행 중 · 현재 Windows 계정 인증 실패')
            elif port_used(port):
                label.set('▲ 포트 응답 확인 불가 · 인증/프로세스 확인')
            else:
                label.set('○ 중지됨')

    def start_all(self):
        self.register_chrome()
        if not BRIDGE.is_dir() or not EXTENSION.is_dir():
            messagebox.showerror('소스 누락', 'bridge 또는 extension 폴더가 없습니다.')
            return
        cfg_vault = None
        try:
            sc = BRIDGE / 'storage_config.json'
            if sc.is_file():
                cfg_vault = json.loads(sc.read_text(encoding='utf-8')).get('vaultDir')
        except Exception:
            cfg_vault = None
        vault_dir = Path(cfg_vault) if cfg_vault else (Path(r'E:\AI_Memory_Vault') if Path('E:/').exists() else (ROOT / 'vault' if (ROOT / 'vault').is_dir() else BRIDGE / 'vault'))
        vault_dir.mkdir(parents=True, exist_ok=True)
        LOG.mkdir(parents=True, exist_ok=True)
        env = os.environ.copy()
        env['GNFLHS_VAULT_DIR'] = str(vault_dir)
        started = []
        records = read_pid_file()
        for title, script, port in SERVICES:
            if health(port):
                continue
            if port == 18961 and main_mode() == 'school_ai_only':
                messagebox.showwarning('학교 AI 전용으로 실행 중',
                    'PC 제어를 사용하려면 학교 AI 전용 메인 브릿지를 종료하고 '
                    '일반 Windows 계정에서 관리자 앱의 브릿지 모두 시작을 누르세요.')
                continue
            if port_used(port):
                messagebox.showwarning('포트 충돌', '%s: %d 포트가 사용 중이나 인증된 상태 조회에 실패했습니다. 다른 프로세스는 종료하지 않습니다.' % (title, port))
                continue
            source = BRIDGE / script
            if not source.is_file():
                messagebox.showerror('소스 누락', str(source))
                continue
            out = open(LOG / (script + '.log'), 'a', encoding='utf-8')
            try:
                # CREATE_NO_WINDOW means no extra terminal windows.
                child = subprocess.Popen([python_exe(), '-B', str(source)], cwd=str(BRIDGE), env=env,
                                         stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT,
                                         creationflags=NO_WINDOW, close_fds=True)
                records[script] = child.pid
                started.append(title)
            except Exception as exc:
                messagebox.showerror('실행 실패', '%s\n%s' % (title, exc))
            finally:
                out.close()
        write_pid_file(records)
        self.info.set('시작 요청: '+(', '.join(started) if started else '새로 시작한 서비스 없음')+' · 로그: logs 폴더')
        self.after(800, self.refresh)
        if started:
            self.after(1100, lambda: self.check_new_children(started, attempts=15))

    def check_new_children(self, started, attempts):
        failed = []
        if 'Main bridge' in started and main_mode() != 'school_ai_only' and not health(18961):
            failed.append('메인 브릿지 (18961)')
        if 'Companion' in started and not health(18962):
            failed.append('추가 서비스 (18962)')
        if failed and attempts > 1:
            self.after(1000, lambda: self.check_new_children(started, attempts - 1))
        elif failed:
            self.info.set('시작 실패: ' + ', '.join(failed) + ' · logs 폴더 확인')
            messagebox.showerror('브릿지 시작 실패',
                ', '.join(failed) + '\n서비스 시작에 실패했습니다.\n'
                'bridge\\logs 폴더의 .log 파일을 확인하세요.')

    def stop_all(self):
        if not messagebox.askyesno('브릿지 종료', f'devoursky-AI-agent v{APP_VERSION} 브릿지와 추가 기능 서비스만 종료합니다. 계속할까요?'):
            return
        # Never trust PIDs alone: Windows reuses IDs. Check script command line each time.
        terminated, failed = [], []
        for pid, script in verified_bridge_processes():
            try:
                result = subprocess.run(['taskkill.exe', '/PID', str(pid), '/F'],
                                        capture_output=True, timeout=8, creationflags=NO_WINDOW)
                if result.returncode == 0:
                    terminated.append('%s PID %d' % (script, pid))
                else:
                    failed.append('%s PID %d' % (script, pid))
            except Exception:
                failed.append('%s PID %d' % (script, pid))
        # Do not retain stale PID identities; next start obtains fresh PIDs.
        write_pid_file({})
        self.info.set('종료: ' + (', '.join(terminated) if terminated else '확인된 v2.61 프로세스 없음')
                      + (' / 종료 실패: '+', '.join(failed) if failed else ''))
        self.after(650, self.refresh)

    def register_chrome(self):
        try:
            from native_bridge import register
            register(EXTENSION, sys.executable)
            self.info.set('Chrome 자동 연결이 등록되었습니다.')
        except (OSError, ValueError) as exc:
            self.info.set(f'Chrome 자동 연결 등록 실패: {exc}')

    def chrome_setup(self):
        # Chrome unpacked extension installation requires an explicit human gesture.
        import webbrowser
        webbrowser.open('chrome://extensions')
        self.extension_folder()
        messagebox.showinfo('확장프로그램 등록',
            'Chrome의 chrome://extensions에서 개발자 모드를 켠 다음\n'
            '「압축해제된 확장 프로그램을 로드합니다」를 누르고\n'
            '열린 extension 폴더를 선택하세요.\n\n'
            '최초 등록 이후에는 Chrome이 설치 상태를 기억합니다.')

    def extension_folder(self):
        if not EXTENSION.is_dir():
            messagebox.showerror('경로 오류', 'extension 폴더가 없습니다.'); return
        os.startfile(str(EXTENSION))

    def copy_path(self):
        self.clipboard_clear()
        self.clipboard_append(str(EXTENSION))
        self.info.set('확장프로그램 경로를 복사했습니다.')


if __name__ == '__main__':
    if os.name != 'nt':
        raise SystemExit('Windows only')
    Manager().mainloop()
