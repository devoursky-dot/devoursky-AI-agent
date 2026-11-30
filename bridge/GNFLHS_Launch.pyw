"""Console-free startup entry. Show startup exceptions instead of silently disappearing."""
import ctypes
from pathlib import Path
import runpy
import traceback

ROOT = Path(__file__).resolve().parent
try:
    runpy.run_path(str(ROOT / 'GNFLHS_Manager.pyw'), run_name='__main__')
except BaseException:
    detail = traceback.format_exc()
    try:
        (ROOT / 'manager_startup.log').write_text(detail, encoding='utf-8')
    except OSError:
        pass
    try:
        ctypes.windll.user32.MessageBoxW(
            None,
            'GNFLHS v2.61 관리자 시작에 실패했습니다.\n'
            'bridge\\manager_startup.log 파일을 확인하세요.\n\n'
            + detail[-900:],
            'GNFLHS v2.61 시작 오류', 0x10
        )
    except Exception:
        pass
