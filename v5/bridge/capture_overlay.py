import ctypes, json, pathlib, threading, time, tkinter as tk, urllib.request
from ctypes import wintypes
from auth import credentials
import uuid

BASE_DIR = pathlib.Path(__file__).resolve().parent
STATE_PATH = BASE_DIR / "bridge_v5_state.json"
DEFAULT_PORT = 19074
MUTEX_NAME = "Global\\GNFLHS_Bridge_v5_Overlay"
_MUTEX_HANDLE = None

# Windows 시스템 프록시 우회
LOCAL_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

def ensure_single():
    k32 = ctypes.windll.kernel32
    k32.CreateMutexW.restype = ctypes.c_void_p
    k32.CreateMutexW.argtypes = [ctypes.c_void_p, ctypes.c_bool, ctypes.c_wchar_p]
    h = k32.CreateMutexW(None, True, MUTEX_NAME)
    return False if k32.GetLastError() == 183 else h

def get_bridge_url():
    try:
        if STATE_PATH.exists():
            st = json.loads(STATE_PATH.read_text(encoding="utf-8"))
            port = int(st.get("port") or DEFAULT_PORT)
            if 1024 <= port <= 65535:
                return f"http://127.0.0.1:{port}/jobs"
    except Exception:
        pass
    return f"http://127.0.0.1:{DEFAULT_PORT}/jobs"

def bridge_exec(actions, timeout=30):
    endpoint = get_bridge_url()
    job_id = 'overlay_' + uuid.uuid4().hex
    headers = {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + credentials()['token'], 'X-GNFL-Owner': 'local-overlay'}
    req = urllib.request.Request(endpoint, data=json.dumps({'jobId': job_id, 'actions': actions}).encode('utf-8'), headers=headers)
    with LOCAL_OPENER.open(req, timeout=5) as r:
        response = json.loads(r.read())
    deadline = time.monotonic() + timeout
    while response.get('state') in ('queued', 'running') and time.monotonic() < deadline:
        time.sleep(.25)
        req = urllib.request.Request(endpoint + '/' + job_id, headers=headers)
        with LOCAL_OPENER.open(req, timeout=5) as r:
            response = json.loads(r.read())
    if response.get('state') not in ('succeeded', 'failed', 'interrupted'):
        raise RuntimeError('Capture is queued; it will not be repeated automatically')
    return response.get('result') or {'ok': False}

def push_capture(monitor_idx=1):
    res = bridge_exec([{"action": "push_capture", "monitor": monitor_idx}], timeout=15)
    step = (res.get("results") or [{}])[0].get("result", {})
    if not res.get("ok") or not step.get("ok"):
        raise RuntimeError(step.get("error") or res.get("error") or "push_capture failed")
    return step

class CaptureOverlay:
    def __init__(self):
        self.root = tk.Tk()
        self.root.overrideredirect(True)
        self.root.attributes("-topmost", True)
        self.root.attributes("-alpha", 0.92)
        self.root.configure(bg="#0f172a")
        sw = self.root.winfo_screenwidth()
        self.root.geometry(f"+{(sw - 200)}+18")
        self.mon_idx = 1
        self.monitor_order = [1, 2, 0]
        self._busy = False
        self._dx = self._dy = 0

        frame = tk.Frame(self.root, bg="#1e293b", highlightbackground="#38bdf8", highlightthickness=1, padx=6, pady=4)
        frame.pack()

        self.drag = tk.Label(frame, text="⋮⋮", bg="#1e293b", fg="#94a3b8", cursor="fleur", font=("Segoe UI", 9, "bold"))
        self.drag.pack(side="left", padx=(0, 4))
        self.drag.bind("<Button-1>", self._start_drag)
        self.drag.bind("<B1-Motion>", self._on_drag)

        self.btn_cap = tk.Button(frame, text="📸 AI 캡처", bg="#2563eb", fg="white", relief="flat", font=("Segoe UI", 9, "bold"), padx=8, pady=2, cursor="hand2", command=self.trigger_capture)
        self.btn_cap.pack(side="left", padx=2)

        self.btn_mon = tk.Button(frame, text="M1", bg="#334155", fg="#e2e8f0", relief="flat", font=("Segoe UI", 8, "bold"), padx=5, pady=2, cursor="hand2", command=self.cycle_monitor)
        self.btn_mon.pack(side="left", padx=2)

        self.btn_x = tk.Button(frame, text="✕", bg="#1e293b", fg="#94a3b8", relief="flat", font=("Segoe UI", 8), padx=4, pady=2, cursor="hand2", command=self.root.destroy)
        self.btn_x.pack(side="left")

        threading.Thread(target=self._init_monitors, daemon=True).start()
        threading.Thread(target=self._hotkey_loop, daemon=True).start()

    def _init_monitors(self):
        try:
            res = bridge_exec([{"action": "list_monitors"}], timeout=5)
            mons = (res.get("results") or [{}])[0].get("result", {}).get("monitors") or []
            singles = [int(m["index"]) for m in mons if int(m.get("index", 0)) > 0]
            if singles:
                self.monitor_order = singles + ([0] if len(singles) > 1 else [])
                if self.mon_idx not in self.monitor_order:
                    self.mon_idx = self.monitor_order[0]
                    self.root.after(0, lambda: self.btn_mon.config(text="ALL" if self.mon_idx == 0 else f"M{self.mon_idx}"))
        except Exception:
            pass

    def _start_drag(self, e):
        self._dx, self._dy = e.x, e.y

    def _on_drag(self, e):
        x = self.root.winfo_x() + e.x - self._dx
        y = self.root.winfo_y() + e.y - self._dy
        self.root.geometry(f"+{x}+{y}")

    def cycle_monitor(self):
        order = self.monitor_order or [1, 0]
        cur = order.index(self.mon_idx) if self.mon_idx in order else 0
        self.mon_idx = order[(cur + 1) % len(order)]
        self.btn_mon.config(text="ALL" if self.mon_idx == 0 else f"M{self.mon_idx}")

    def trigger_capture(self):
        if self._busy:
            return
        self._busy = True
        self.btn_cap.config(text="전송중...", bg="#0284c7")
        # 캡처 직전 잠시 투명화하여 오버레이가 화면을 가리지 않게 함
        try:
            self.root.attributes("-alpha", 0.0)
            self.root.update_idletasks()
        except Exception:
            pass

        def work():
            try:
                time.sleep(0.06)
                push_capture(self.mon_idx)
                self.root.after(0, self._on_done, True)
            except Exception:
                self.root.after(0, self._on_done, False)

        threading.Thread(target=work, daemon=True).start()

    def _on_done(self, ok: bool):
        try:
            self.root.attributes("-alpha", 0.92)
            if ok:
                self.btn_cap.config(text="✓ 대기열 추가", bg="#16a34a")
            else:
                self.btn_cap.config(text="✕ 오류", bg="#dc2626")
            self.root.after(1200, self._reset_btn)
        except Exception:
            self._busy = False

    def _reset_btn(self):
        self._busy = False
        try:
            self.btn_cap.config(text="📸 AI 캡처", bg="#2563eb")
        except Exception:
            pass

    def _hotkey_loop(self):
        # 전역 단축키: Ctrl + Shift + 9
        user32 = ctypes.windll.user32
        MOD_CONTROL, MOD_SHIFT, VK_9 = 0x0002, 0x0004, 0x39
        if not user32.RegisterHotKey(None, 1, MOD_CONTROL | MOD_SHIFT, VK_9):
            return
        msg = wintypes.MSG()
        try:
            while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) != 0:
                if msg.message == 0x0312 and msg.wParam == 1:
                    self.root.after(0, self.trigger_capture)
        finally:
            user32.UnregisterHotKey(None, 1)

    def run(self):
        self.root.mainloop()

if __name__ == "__main__":
    _MUTEX_HANDLE = ensure_single()
    if _MUTEX_HANDLE is not False:
        CaptureOverlay().run()
