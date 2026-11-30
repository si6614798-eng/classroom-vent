"""Cloudflare 터널 관리 (cloudflared 자동 내려받기 + 실행 + 주소 확인).

- 기본: Quick Tunnel  →  https://<무작위>.trycloudflare.com  (계정 불필요, 실행할 때마다 주소 바뀜)
- 선택: 고정 주소 터널 →  Cloudflare 대시보드에서 만든 터널 토큰으로 'cloudflared tunnel run --token'
"""
from __future__ import annotations

import collections
import os
import platform
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import threading
import time
import urllib.request

from .outdoor import _SSL, UA

URL_RE = re.compile(r"https://[a-z0-9-]+\.trycloudflare\.com")
GH = "https://github.com/cloudflare/cloudflared/releases/latest/download/"


def _asset_name() -> tuple[str, str]:
    sysname = platform.system().lower()
    mach = platform.machine().lower()
    if sysname == "windows":
        if mach in ("amd64", "x86_64", "arm64", "aarch64"):
            return "cloudflared-windows-amd64.exe", "exe"
        return "cloudflared-windows-386.exe", "exe"
    if sysname == "darwin":
        return ("cloudflared-darwin-arm64.tgz" if mach in ("arm64", "aarch64") else "cloudflared-darwin-amd64.tgz"), "tgz"
    if mach in ("aarch64", "arm64"):
        return "cloudflared-linux-arm64", "bin"
    if mach.startswith("arm"):
        return "cloudflared-linux-arm", "bin"
    if mach in ("i386", "i686", "x86"):
        return "cloudflared-linux-386", "bin"
    return "cloudflared-linux-amd64", "bin"


class TunnelManager:
    def __init__(self, port: int, base_dir: str, store):
        self.port = port
        self.base_dir = base_dir
        self.store = store
        self.runtime_dir = os.path.join(base_dir, "runtime")
        self.state = "off"
        self.url = None
        self.mode = None
        self.error = None
        self.started_at = None
        self.log = collections.deque(maxlen=80)
        self.proc: subprocess.Popen | None = None
        self._stop = threading.Event()
        self._thread = None
        self._lock = threading.Lock()
        self.download_pct = None

    # -------------------------------------------------------------- 상태
    def status(self) -> dict:
        return {"state": self.state, "url": self.url, "mode": self.mode, "error": self.error,
                "downloadPct": self.download_pct, "startedAt": self.started_at, "log": list(self.log)[-15:]}

    def _set(self, state, **kw):
        with self._lock:
            self.state = state
            for k, v in kw.items():
                setattr(self, k, v)

    def _log(self, line: str):
        line = line.rstrip()
        if line:
            self.log.append(line)

    # -------------------------------------------------------------- 실행 파일
    def find_binary(self) -> str | None:
        exe = "cloudflared.exe" if os.name == "nt" else "cloudflared"
        local = os.path.join(self.runtime_dir, exe)
        if os.path.exists(local):
            return local
        found = shutil.which("cloudflared")
        if found:
            return found
        if os.name == "nt":
            for p in (r"C:\Program Files (x86)\cloudflared\cloudflared.exe", r"C:\Program Files\cloudflared\cloudflared.exe"):
                if os.path.exists(p):
                    return p
        return None

    def download_binary(self) -> str:
        os.makedirs(self.runtime_dir, exist_ok=True)
        asset, kind = _asset_name()
        url = GH + asset
        exe = "cloudflared.exe" if os.name == "nt" else "cloudflared"
        dest = os.path.join(self.runtime_dir, exe)
        tmp = dest + ".download"
        self._set("downloading", download_pct=0)
        print(f"  · Cloudflare 터널 프로그램(cloudflared) 내려받는 중... ({asset})", flush=True)
        req = urllib.request.Request(url, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=60, context=_SSL) as r, open(tmp, "wb") as f:
            total = int(r.headers.get("Content-Length") or 0)
            got = 0
            last = -1
            while True:
                chunk = r.read(1 << 16)
                if not chunk:
                    break
                f.write(chunk)
                got += len(chunk)
                if total:
                    pct = int(got * 100 / total)
                    self.download_pct = pct
                    if pct // 10 != last // 10:
                        last = pct
                        print(f"    {pct}%", flush=True)
        if kind == "tgz":
            with tarfile.open(tmp, "r:gz") as t:
                member = next((m for m in t.getmembers() if os.path.basename(m.name) == "cloudflared"), None)
                if member is None:
                    raise RuntimeError("압축 파일에서 cloudflared를 찾지 못했습니다.")
                src = t.extractfile(member)
                with open(dest, "wb") as out:
                    shutil.copyfileobj(src, out)
            os.remove(tmp)
        else:
            os.replace(tmp, dest)
        if os.name != "nt":
            os.chmod(dest, os.stat(dest).st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
        self.download_pct = 100
        return dest

    # -------------------------------------------------------------- 시작/중지
    def start(self):
        if self._thread and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, name="tunnel", daemon=True)
        self._thread.start()

    def restart(self):
        self.stop()
        time.sleep(0.5)
        self.start()

    def stop(self):
        self._stop.set()
        p = self.proc
        if p and p.poll() is None:
            try:
                p.terminate()
                p.wait(timeout=5)
            except Exception:
                try:
                    p.kill()
                except Exception:
                    pass
        self._set("off", url=None)

    def _cmd(self, binary: str):
        sec = self.store.cfg.get("secrets") or {}
        token = (sec.get("tunnelToken") or "").strip()
        if token:
            self.mode = "token"
            return [binary, "tunnel", "--no-autoupdate", "run", "--token", token]
        self.mode = "quick"
        return [binary, "tunnel", "--no-autoupdate", "--url", f"http://127.0.0.1:{self.port}"]

    def _run(self):
        tries = 0
        while not self._stop.is_set():
            try:
                binary = self.find_binary() or self.download_binary()
            except Exception as e:  # noqa: BLE001
                self._set("error", error=f"cloudflared 내려받기 실패: {e}. 인터넷 연결(또는 학교 방화벽)을 확인하세요.")
                print("  ! " + self.error, flush=True)
                if self._stop.wait(60):
                    return
                continue
            cmd = self._cmd(binary)
            self._set("starting", error=None, url=None)
            kw = {}
            # (Windows) 같은 콘솔 창에 붙어 있으므로, 창을 닫으면 cloudflared 도 함께 꺼짐
            try:
                self.proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                             stdin=subprocess.DEVNULL, **kw)
            except OSError as e:
                self._set("error", error=f"cloudflared 실행 실패: {e}")
                if self._stop.wait(30):
                    return
                continue
            self.started_at = time.strftime("%Y-%m-%d %H:%M:%S")
            for raw in iter(self.proc.stdout.readline, b""):
                line = raw.decode("utf-8", errors="replace")
                self._log(line)
                if self.mode == "quick":
                    m = URL_RE.search(line)
                    if m and self.url != m.group(0):
                        self._set("connecting", url=m.group(0))
                if "Registered tunnel connection" in line or "Connection registered" in line:
                    if self.mode == "token":
                        host = ((self.store.cfg.get("secrets") or {}).get("tunnelHost") or "").strip()
                        url = host if host.startswith("http") else (f"https://{host}" if host else None)
                        self._set("connected", url=url)
                    elif self.url:
                        self._set("connected")
                    self._announce()
                if self._stop.is_set():
                    break
            code = self.proc.wait()
            if self._stop.is_set():
                return
            tries += 1
            last = " / ".join(list(self.log)[-3:])
            self._set("error", error=f"터널이 끊겼습니다(코드 {code}). 잠시 후 다시 연결합니다. {last[-200:]}", url=None)
            print("  ! 터널 연결이 끊겨 다시 시도합니다.", flush=True)
            if self._stop.wait(min(60, 5 * tries)):
                return

    def _announce(self):
        if not self.url or getattr(self, "_announced", None) == self.url:
            return
        self._announced = self.url
        bar = "=" * 64
        print(f"\n{bar}\n  외부 접속 주소 (휴대폰·다른 컴퓨터에서 열기):\n\n     {self.url}\n", flush=True)
        if self.mode == "quick":
            print("  ※ 이 주소는 프로그램을 다시 켤 때마다 바뀝니다. (화면 위쪽 '외부 접속' 버튼에서도 확인)", flush=True)
        print(bar + "\n", flush=True)
        try:
            with open(os.path.join(self.base_dir, "data", "외부접속주소.txt"), "w", encoding="utf-8") as f:
                f.write(self.url + "\n")
        except OSError:
            pass


_ = sys
