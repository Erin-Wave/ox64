"""ox64.app/tf 터널 켜 두기 — 이 PC 의 TradFi 화면(127.0.0.1:8734)을 Cloudflare 로 잇는 cloudflared 를 창 없이 띄우고, 죽으면 다시 띄운다.

- 터널 `ox64-tf`(Workers VPC 전용 — 공개 주소 없음). 밖에서 이 터널로 들어오는 길은 Worker `ox64-tf` 의 VPC 바인딩 하나뿐이고, 그 바인딩은
  127.0.0.1:8734(tweb, 읽기 전용 화면)만 가리킨다. 자세한 구조는 CLAUDE.md §11.
- 실행: pythonw tf\\tunnel.py  — 로그인하면 HKCU Run `ox64TfTunnel` 이 이걸 부른다. 이미 떠 있으면 바로 끝난다(이름 있는 뮤텍스).
- 토큰: %USERPROFILE%\\.cloudflared\\ox64-tf.token (비밀 — 레포에 넣지 말 것). cloudflared: %LOCALAPPDATA%\\cloudflared\\cloudflared.exe (2025.7.0 이상).
- 로그: %LOCALAPPDATA%\\cloudflared\\ox64-tf.log (켤 때 5MB 넘으면 비움).
"""
from __future__ import annotations

import ctypes
import os
import subprocess
import sys
import time
from pathlib import Path

HOME = Path(os.environ.get("USERPROFILE", str(Path.home())))
LOCAL = Path(os.environ.get("LOCALAPPDATA", str(HOME / "AppData" / "Local")))
EXE = LOCAL / "cloudflared" / "cloudflared.exe"
TOKEN = HOME / ".cloudflared" / "ox64-tf.token"
LOG = LOCAL / "cloudflared" / "ox64-tf.log"
LOG_MAX = 5 * 1024 * 1024
CREATE_NO_WINDOW = 0x08000000


def single_instance() -> bool:
    """이미 다른 tunnel.py 가 돌고 있으면 False. 핸들은 프로세스가 끝날 때까지 쥐고 있는다."""
    k32 = ctypes.windll.kernel32
    k32.CreateMutexW(None, False, "Local\\ox64-tf-tunnel")
    return k32.GetLastError() != 183  # ERROR_ALREADY_EXISTS


def main() -> int:
    if not single_instance():
        return 0
    if not EXE.exists() or not TOKEN.exists():
        LOG.parent.mkdir(parents=True, exist_ok=True)
        with LOG.open("a", encoding="utf-8") as f:
            f.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} tunnel.py: cloudflared({EXE.exists()}) 또는 토큰({TOKEN.exists()}) 없음 — 끝냄\n")
        return 1
    try:
        if LOG.stat().st_size > LOG_MAX:
            LOG.write_text("", encoding="utf-8")
    except OSError:
        pass
    # VPC 는 QUIC(바깥 UDP 7844)만 된다 — auto 로 두면 막혔을 때 http2 로 조용히 붙어 '연결됨'인데 /tf 만 안 되는 상태가 된다.
    args = [str(EXE), "tunnel", "--no-autoupdate", "--protocol", "quic", "--loglevel", "info", "--logfile", str(LOG),
            "run", "--token-file", str(TOKEN)]
    wait = 5
    while True:
        started = time.monotonic()
        try:
            p = subprocess.Popen(args, creationflags=CREATE_NO_WINDOW, stdin=subprocess.DEVNULL,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            p.wait()
        except OSError:
            pass
        # 오래 돌다 죽었으면 바로, 켜자마자 죽기를 되풀이하면 점점 늦게(최대 1분) 다시 띄운다.
        wait = 5 if time.monotonic() - started > 300 else min(60, wait * 2)
        time.sleep(wait)


if __name__ == "__main__":
    sys.exit(main())
