"""Windowless school AI bootstrap."""
import contextlib
from pathlib import Path
import sys
import traceback

import server

HOME = Path(__file__).resolve().parent
if __name__ == "__main__":
    with (HOME / "server.log").open("a", encoding="utf-8") as output:
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            try:
                if not (HOME / "settings.json").exists():
                    sys.argv = [__file__, "--init"]
                    server.main()
                sys.argv = [__file__]
                server.main()
            except Exception:
                traceback.print_exc()
                sys.exit(1)
