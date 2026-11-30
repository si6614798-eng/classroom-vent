#!/usr/bin/env python3
"""교실 환기 도우미 - 웹 서버

실행:  python server.py            (터널 포함: 외부 접속 주소 자동 생성)
       python server.py --no-tunnel (이 컴퓨터에서만 사용)
       python server.py --lan       (같은 학교 네트워크의 다른 PC에서도 접속 허용)
"""
from __future__ import annotations

import argparse
import copy
import gzip
import hashlib
import hmac
import io
import json
import mimetypes
import os
import re
import secrets
import socket
import sys
import threading
import time
import traceback
import urllib.parse
import uuid
import webbrowser
from datetime import date, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
if BASE_DIR not in sys.path:  # 휴대용(embeddable) 파이썬 대비
    sys.path.insert(0, BASE_DIR)

from vent import APP_NAME, APP_VERSION, model, sample, tabular, xlsx  # noqa: E402
from vent.outdoor import (FORECAST_REGIONS, SIDO_LIST, SIDO_TO_REGION, ApiError, OutdoorService,  # noqa: E402
                          latlon_to_grid)
from vent.store import Store  # noqa: E402
from vent.tunnel import TunnelManager  # noqa: E402
from vent.util import UserError, class_sort_key, norm_class, now_kst  # noqa: E402

STATIC_DIR = os.path.join(BASE_DIR, "static")
CTYPES = {".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".json": "application/json",
          ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".txt": "text/plain"}
MAX_UPLOAD = 60 * 1024 * 1024
TOKEN_TTL = 12 * 3600

for stream in (sys.stdout, sys.stderr):
    try:
        stream.reconfigure(errors="replace")
    except Exception:
        pass


# ====================================================================== 앱 상태
class App:
    def __init__(self, data_dir: str, port: int):
        self.store = Store(data_dir)
        self.outdoor = OutdoorService(self.store)
        self.tunnel = TunnelManager(port, BASE_DIR, self.store)
        self.port = port
        self.upload_dir = os.path.join(data_dir, "uploads")
        os.makedirs(self.upload_dir, exist_ok=True)
        self.tokens: dict[str, float] = {}
        self.fail: dict[str, list] = {}
        self._model_lock = threading.Lock()
        self._model_cache = None
        self._model_key = None
        self.lan = False

    # -------------------------------------------------------------- 모델 캐시
    def get_model(self) -> dict:
        key = (self.store.data_version, self.store.cfg_version)
        with self._model_lock:
            if self._model_key == key and self._model_cache is not None:
                return self._model_cache
            cfg = copy.deepcopy(self.store.cfg)
            summ = model.compute_summaries(self.store, cfg)
            days = sorted({d for v in summ.values() for d in v})
            od = model.outdoor_daily_means(self.store, days)
            m = model.fit(summ, cfg, od)
            stats = model.analysis_stats(summ, cfg, m) if summ else {}
            stats["outdoorDaily"] = od
            self._model_cache = {"model": m, "stats": stats, "key": list(key),
                                 "computedAt": now_kst().strftime("%Y-%m-%d %H:%M:%S")}
            self._model_key = key
            return self._model_cache

    # -------------------------------------------------------------- 인증
    def has_password(self) -> bool:
        return bool((self.store.cfg.get("auth") or {}).get("hash"))

    def set_password(self, pw: str):
        salt = secrets.token_hex(16)
        h = hashlib.pbkdf2_hmac("sha256", pw.encode("utf-8"), bytes.fromhex(salt), 200_000).hex()
        self.store.update_cfg(lambda c: c.__setitem__("auth", {"salt": salt, "hash": h}))
        self.tokens.clear()

    def check_password(self, pw: str) -> bool:
        a = self.store.cfg.get("auth") or {}
        if not a.get("hash"):
            return False
        h = hashlib.pbkdf2_hmac("sha256", pw.encode("utf-8"), bytes.fromhex(a["salt"]), 200_000).hex()
        return hmac.compare_digest(h, a["hash"])

    def new_token(self) -> str:
        t = secrets.token_urlsafe(24)
        now = time.time()
        self.tokens = {k: v for k, v in self.tokens.items() if v > now}
        self.tokens[t] = now + TOKEN_TTL
        return t

    def token_ok(self, t: str | None) -> bool:
        if not t:
            return False
        exp = self.tokens.get(t)
        return bool(exp and exp > time.time())


APP: App | None = None


# ====================================================================== 요청 처리
def _json_default(o):
    if isinstance(o, (datetime, date)):
        return o.isoformat()
    if isinstance(o, set):
        return sorted(o)
    raise TypeError(str(type(o)))


class Handler(BaseHTTPRequestHandler):
    server_version = "VentHelper/" + APP_VERSION
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # 콘솔을 조용하게
        pass

    # -------------------------------------------------------------- 공통
    @property
    def app(self) -> App:
        return APP

    def is_local(self) -> bool:
        ip = self.client_address[0]
        if ip not in ("127.0.0.1", "::1", "::ffff:127.0.0.1"):
            return False
        for h in ("Cf-Ray", "Cf-Connecting-Ip", "X-Forwarded-For", "Cf-Visitor"):
            if self.headers.get(h):
                return False
        # 주소창에 localhost 로 연 경우만 '이 PC'로 인정 (DNS 리바인딩 방지)
        host = (self.headers.get("Host") or "").strip().lower()
        name = host.split("]")[0] + "]" if host.startswith("[") else host.rsplit(":", 1)[0]
        return name in ("localhost", "127.0.0.1", "[::1]")

    def client_id(self) -> str:
        return self.headers.get("Cf-Connecting-Ip") or self.client_address[0]

    def can_edit(self) -> bool:
        return self.is_local() or self.app.token_ok(self.headers.get("X-Auth-Token"))

    def send_bytes(self, code: int, body: bytes, ctype: str, extra: dict | None = None, cache: str = "no-store"):
        gz = "gzip" in (self.headers.get("Accept-Encoding") or "") and len(body) > 1400 and (
            ctype.startswith("application/json") or ctype.startswith("text/") or "javascript" in ctype)
        if gz:
            body = gzip.compress(body, 5)
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        if gz:
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Vary", "Accept-Encoding")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_json(self, obj, code: int = 200):
        body = json.dumps(obj, ensure_ascii=False, default=_json_default, separators=(",", ":")).encode("utf-8")
        self.send_bytes(code, body, "application/json; charset=utf-8")

    def error_json(self, code: int, msg: str):
        self.send_json({"error": msg}, code)

    def _consume_body(self, limit: int) -> bytes:
        """요청 본문을 항상 끝까지 읽어 둠(연결 재사용 시 다음 요청이 꼬이지 않게)."""
        n = int(self.headers.get("Content-Length") or 0)
        if n > limit:
            self.close_connection = True
            raise UserError(f"파일이 너무 큽니다(최대 {limit // 1024 // 1024}MB).")
        return self.rfile.read(n) if n else b""

    def read_body(self, limit=2 * 1024 * 1024) -> bytes:
        return getattr(self, "_raw", b"")

    def read_json(self) -> dict:
        raw = self.read_body()
        if not raw:
            return {}
        try:
            return json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as e:
            raise UserError("요청 형식이 올바르지 않습니다.") from e

    # -------------------------------------------------------------- 라우팅
    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        try:
            u = urllib.parse.urlparse(self.path)
            q = {k: v[0] for k, v in urllib.parse.parse_qs(u.query).items()}
            path = u.path
            if path.startswith("/api/"):
                fn = GET_ROUTES.get(path)
                if fn is None:
                    m = re.match(r"^/api/template/([\w.-]+)$", path)
                    if m:
                        return send_template(self, m.group(1))
                    return self.error_json(404, "없는 주소입니다.")
                return fn(self, q)
            return self.serve_static(path)
        except UserError as e:
            self.error_json(400, str(e))
        except ApiError as e:
            self.error_json(502, str(e))
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            self.error_json(500, f"서버 오류: {e}")

    def do_POST(self):
        self._raw = b""
        try:
            path = urllib.parse.urlparse(self.path).path
            self._raw = self._consume_body(MAX_UPLOAD if path == "/api/upload" else 4 * 1024 * 1024)
            fn = POST_ROUTES.get(path)
            if fn is None:
                return self.error_json(404, "없는 주소입니다.")
            # 다른 사이트가 몰래 보내는 요청(CSRF) 차단: 이 앱 화면만 붙이는 머리글 확인
            if self.headers.get("X-Requested-With") != "vent":
                return self.error_json(403, "허용되지 않은 요청입니다. 화면을 새로고침한 뒤 다시 시도하세요.")
            open_routes = {"/api/login", "/api/logout"}
            if path not in open_routes and not self.can_edit():
                if not self.app.has_password():
                    return self.error_json(403, "편집 비밀번호가 아직 없습니다. 선생님 PC에서 [설정 → 편집 비밀번호]를 먼저 정해 주세요.")
                return self.error_json(401, "편집하려면 비밀번호로 로그인하세요.")
            return fn(self)
        except UserError as e:
            self.error_json(400, str(e))
        except ApiError as e:
            self.error_json(502, str(e))
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            self.error_json(500, f"서버 오류: {e}")

    def serve_static(self, path: str):
        if path in ("", "/"):
            path = "/index.html"
        rel = urllib.parse.unquote(path).lstrip("/")
        full = os.path.realpath(os.path.join(STATIC_DIR, rel))
        if not full.startswith(os.path.realpath(STATIC_DIR) + os.sep) or not os.path.isfile(full):
            if "." not in os.path.basename(rel):  # 새로고침 등: 앱 화면으로
                full = os.path.join(STATIC_DIR, "index.html")
            else:
                return self.error_json(404, "파일이 없습니다.")
        ext = os.path.splitext(full)[1].lower()
        ctype = CTYPES.get(ext) or mimetypes.guess_type(full)[0] or "application/octet-stream"
        if ctype.startswith("text/"):
            ctype += "; charset=utf-8"
        with open(full, "rb") as f:
            body = f.read()
        extra = {}
        if full.endswith(".html"):
            extra["Content-Security-Policy"] = ("default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; "
                                                "script-src 'self'; connect-src 'self'; frame-ancestors 'none'")
        self.send_bytes(200, body, ctype, extra, cache="no-cache")


# ====================================================================== GET 핸들러
def api_state(h: Handler, q):
    app = h.app
    now = now_kst()
    h.send_json({
        "app": {"name": APP_NAME, "version": APP_VERSION},
        "cfg": app.store.public_cfg(),
        "inventory": app.store.inventory(),
        "version": {"cfg": app.store.cfg_version, "data": app.store.data_version},
        "auth": {"canEdit": h.can_edit(), "isLocal": h.is_local(), "hasPassword": app.has_password()},
        "tunnel": app.tunnel.status(),
        "now": now.strftime("%Y-%m-%d %H:%M:%S"),
        "lists": {"sido": SIDO_LIST, "regions": FORECAST_REGIONS, "sidoRegion": SIDO_TO_REGION},
        "port": app.port, "lan": app.lan,
    })


def api_model(h: Handler, q):
    h.send_json(h.app.get_model())


def api_series(h: Handler, q):
    cls = norm_class(q.get("class") or "")
    day = q.get("date") or ""
    if not re.match(r"^\d{4}-\d{2}-\d{2}$", day):
        raise UserError("날짜 형식이 올바르지 않습니다.")
    rows = h.app.store.series(cls, day) if cls else []
    pts = []
    for ts, a, b, c in rows:
        mins = int(ts[11:13]) * 60 + int(ts[14:16]) + int(ts[17:19]) / 60
        pts.append([round(mins, 2), a, b, c])
    cfg = h.app.store.cfg
    bell = model.bell_for_date(cfg, day)
    slots = model.build_slots(bell)
    nper = sum(1 for s in slots if s["kind"] == "period")
    eff = model.effective_day(cfg, cls, day, nper) if cls else []
    od = h.app.store.outdoor_range(day, day)
    h.send_json({"class": cls, "date": day, "points": pts, "slots": slots, "eff": eff,
                 "outdoor": [{"time": k, **v} for k, v in sorted(od.items())]})


def api_compare(h: Handler, q):
    """한 날짜의 모든 학급 시간칸 평균 (학급 비교용)"""
    day = q.get("date") or ""
    if not re.match(r"^\d{4}-\d{2}-\d{2}$", day):
        raise UserError("날짜 형식이 올바르지 않습니다.")
    cfg = h.app.store.cfg
    cache: dict = {}
    out = {}
    for cls in h.app.store.class_list():
        rows = h.app.store.series(cls, day)
        if rows:
            out[cls] = model.summarize_class(cfg, rows, cache).get(day, {})
    h.send_json({"date": day, "classes": out})


def api_outdoor(h: Handler, q):
    h.send_json(h.app.outdoor.get(force=q.get("force") == "1" and h.can_edit()))


def api_outdoor_history(h: Handler, q):
    d0, d1 = q.get("from"), q.get("to")
    if not (d0 and d1):
        raise UserError("기간을 지정하세요.")
    od = h.app.store.outdoor_range(d0, d1)
    h.send_json({"hourly": [{"time": k, **v} for k, v in sorted(od.items())]})


def api_tunnel(h: Handler, q):
    h.send_json(h.app.tunnel.status())


def api_stations(h: Handler, q):
    sido = q.get("sido") or ""
    if sido not in SIDO_LIST:
        raise UserError("시도를 선택하세요.")
    h.send_json({"stations": h.app.outdoor.stations(sido)})


def api_export_timetable(h: Handler, q):
    cfg = h.app.store.cfg
    tt = cfg.get("timetable") or {}
    maxp = max((len(a) for d in tt.values() for a in d.values()), default=7)
    lines = [",".join(["학급"] + [f"{w}{p}" for w in "월화수목금" for p in range(1, maxp + 1)])]
    for cls in sorted(tt, key=class_sort_key):
        row = [cls]
        for wd in range(1, 6):
            arr = tt[cls].get(str(wd)) or []
            row += [(arr[p] if p < len(arr) else "") for p in range(maxp)]
        lines.append(",".join(_csv_cell(x) for x in row))
    body = ("﻿" + "\r\n".join(lines) + "\r\n").encode("utf-8")
    h.send_bytes(200, body, "text/csv; charset=utf-8",
                 {"Content-Disposition": _cd("기본시간표.csv")})


def api_export_config(h: Handler, q):
    cfg = h.app.store.public_cfg()
    body = json.dumps(cfg, ensure_ascii=False, indent=1).encode("utf-8")
    h.send_bytes(200, body, "application/json; charset=utf-8",
                 {"Content-Disposition": _cd(f"환기도우미_설정백업_{now_kst():%Y%m%d}.json")})


def _csv_cell(x) -> str:
    s = "" if x is None else str(x)
    if any(ch in s for ch in ',"\n\r'):
        s = '"' + s.replace('"', '""') + '"'
    return s


def _cd(name: str) -> str:
    return "attachment; filename=\"download\"; filename*=UTF-8''" + urllib.parse.quote(name)


TEMPLATES = {
    "air.csv": ("대기질_입력양식.csv", [["일시", "학급", "PM1", "PM2.5", "PM10"],
                                    ["2026-11-16 08:40", "1-1", 9, 14, 31],
                                    ["2026-11-16 08:45", "1-1", 10, 15, 35],
                                    ["2026-11-16 08:40", "1-2", 7, 11, 26]]),
    "timetable_long.csv": ("시간표_세로형_양식.csv", [["학급", "요일", "교시", "과목"], ["1-1", "월", 1, "국어"],
                                                ["1-1", "월", 2, "수학"], ["1-1", "월", 3, "체육"],
                                                ["1-2", "월", 1, "영어"]]),
    "timetable_wide.csv": ("시간표_가로형_양식.csv",
                           [["학급"] + [f"{w}{p}" for w in "월화수목금" for p in range(1, 8)],
                            ["1-1"] + ["국어", "수학", "영어", "체육", "통합사회", "통합과학", "한국사"] * 5,
                            ["1-2"] + ["수학", "영어", "국어", "통합과학", "체육", "음악", "진로"] * 5]),
}


def send_template(h: Handler, name: str):
    if name == "timetable_grid.xlsx":
        import tempfile
        rows = [["교시", "월", "화", "수", "목", "금"]] + [[f"{p}교시", "", "", "", "", ""] for p in range(1, 8)]
        rows[1][1:] = ["국어", "수학", "영어", "체육", "국어"]
        fd, tmp = tempfile.mkstemp(suffix=".xlsx")
        os.close(fd)
        try:
            xlsx.write_simple_xlsx(tmp, [("1-1", rows), ("1-2", [r[:] for r in rows])])
            with open(tmp, "rb") as f:
                body = f.read()
        finally:
            os.remove(tmp)
        return h.send_bytes(200, body, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                            {"Content-Disposition": _cd("시간표_격자형_양식.xlsx")})
    t = TEMPLATES.get(name)
    if not t:
        return h.error_json(404, "양식이 없습니다.")
    fname, rows = t
    body = ("﻿" + "\r\n".join(",".join(_csv_cell(c) for c in r) for r in rows) + "\r\n").encode("utf-8")
    h.send_bytes(200, body, "text/csv; charset=utf-8", {"Content-Disposition": _cd(fname)})


GET_ROUTES = {
    "/api/state": api_state,
    "/api/model": api_model,
    "/api/series": api_series,
    "/api/compare": api_compare,
    "/api/outdoor": api_outdoor,
    "/api/outdoor/history": api_outdoor_history,
    "/api/tunnel": api_tunnel,
    "/api/stations": api_stations,
    "/api/export/timetable": api_export_timetable,
    "/api/export/config": api_export_config,
}


# ====================================================================== POST 핸들러
def p_login(h: Handler):
    app = h.app
    cid = h.client_id()
    rec = app.fail.get(cid) or [0, 0.0]
    if rec[1] > time.time():
        raise UserError(f"잠시 후 다시 시도하세요({int(rec[1] - time.time()) + 1}초).")
    body = h.read_json()
    if not app.has_password():
        raise UserError("아직 편집 비밀번호가 없습니다. 선생님 PC에서 먼저 정해 주세요.")
    if app.check_password(str(body.get("password") or "")):
        app.fail.pop(cid, None)
        return h.send_json({"token": app.new_token(), "ttl": TOKEN_TTL})
    rec[0] += 1
    if rec[0] >= 5:
        rec[1] = time.time() + min(600, 30 * (2 ** (rec[0] - 5)))
    app.fail[cid] = rec
    raise UserError("비밀번호가 맞지 않습니다.")


def p_logout(h: Handler):
    t = h.headers.get("X-Auth-Token")
    h.app.tokens.pop(t, None)
    h.send_json({"ok": True})


def p_password(h: Handler):
    body = h.read_json()
    new = str(body.get("new") or "")
    if len(new) < 4:
        raise UserError("비밀번호는 4자 이상으로 정해 주세요.")
    if not h.is_local():
        if not h.app.check_password(str(body.get("old") or "")):
            raise UserError("현재 비밀번호가 맞지 않습니다.")
    h.app.set_password(new)
    h.send_json({"ok": True, "token": h.app.new_token()})


def _cleanup_uploads(app: App):
    now = time.time()
    for fn in os.listdir(app.upload_dir):
        p = os.path.join(app.upload_dir, fn)
        try:
            if now - os.path.getmtime(p) > 6 * 3600:
                os.remove(p)
        except OSError:
            pass


def _load_upload(app: App, upload_id: str):
    if not re.match(r"^[a-f0-9]{32}$", upload_id or ""):
        raise UserError("업로드 정보가 없습니다. 파일을 다시 올려 주세요.")
    for fn in os.listdir(app.upload_dir):
        if fn.startswith(upload_id + "__"):
            path = os.path.join(app.upload_dir, fn)
            name = fn.split("__", 1)[1]
            return path, name, tabular.read_table_file(path, name)
    raise UserError("업로드한 파일을 찾을 수 없습니다(시간이 오래 지났을 수 있음). 다시 올려 주세요.")


def p_upload(h: Handler):
    app = h.app
    _cleanup_uploads(app)
    name = urllib.parse.unquote(h.headers.get("X-Filename") or "upload.csv")
    name = re.sub(r'[\\/:*?"<>|]+', "_", os.path.basename(name))[:120] or "upload.csv"
    body = h.read_body()
    if not body:
        raise UserError("빈 파일입니다.")
    uid = uuid.uuid4().hex
    path = os.path.join(app.upload_dir, f"{uid}__{name}")
    with open(path, "wb") as f:
        f.write(body)
    sheets = tabular.read_table_file(path, name)
    sheets = [s for s in sheets if s["rows"]]
    if not sheets:
        raise UserError("파일에 데이터가 없습니다.")
    want = h.headers.get("X-Kind") or "auto"
    kind = tabular.detect_kind(sheets) if want == "auto" else want
    res = {"uploadId": uid, "filename": name, "kind": kind, "sheets": []}
    if kind == "timetable":
        res["timetable"] = tabular.parse_timetable(sheets, name)
        res["sheets"] = [{"name": s["name"], "rowCount": len(s["rows"])} for s in sheets]
    else:
        for i, s in enumerate(sheets):
            mp = tabular.guess_air_mapping(s, name)
            hi = mp.get("headerRow") or 0
            preview = [[_preview_cell(c) for c in r[:20]] for r in s["rows"][hi + 1: hi + 9]]
            sample_rows = []
            if mp["ok"]:
                for j, r in enumerate(tabular.iter_air_rows(s, mp)):
                    sample_rows.append([r[0], r[1].strftime("%Y-%m-%d %H:%M:%S"), r[2], r[3], r[4]])
                    if j >= 4:
                        break
            res["sheets"].append({"index": i, "name": s["name"], "rowCount": mp.get("rowCount") or len(s["rows"]),
                                  "mapping": mp, "preview": preview, "parsed": sample_rows})
    h.send_json(res)


def _preview_cell(c):
    if c is None:
        return ""
    if isinstance(c, float):
        return round(c, 4)
    s = str(c)
    return s[:40]


def p_import_air(h: Handler):
    app = h.app
    body = h.read_json()
    path, name, sheets = _load_upload(app, body.get("uploadId"))
    total = {"inserted": 0, "skipped": 0, "classes": set(), "from": None, "to": None, "sheets": 0}
    for spec in body.get("sheets") or []:
        if spec.get("skip"):
            continue
        idx = int(spec.get("index", 0))
        if idx >= len(sheets):
            continue
        sh = sheets[idx]
        mp = spec.get("mapping") or tabular.guess_air_mapping(sh, name)
        cls_override = (spec.get("classOverride") or "").strip() or None
        if not (mp.get("wide") or (mp.get("map") or {}).get("class") is not None or cls_override or mp.get("classHint")):
            raise UserError(f"'{sh['name']}' 시트의 학급을 정해 주세요.")
        aliases = app.store.cfg.get("classAliases") or {}

        def rows_iter():
            for cls, dt, a, b, c in tabular.iter_air_rows(sh, mp, cls_override):
                yield (aliases.get(cls, cls), dt, a, b, c)

        r = app.store.insert_measurements(rows_iter(), src="upload")
        total["inserted"] += r["inserted"]
        total["skipped"] += r["skipped"]
        total["classes"].update(r["classes"])
        total["sheets"] += 1
        for k, fn in (("from", min), ("to", max)):
            if r[k]:
                total[k] = r[k] if total[k] is None else fn(total[k], r[k])
    if total["inserted"] == 0:
        raise UserError("가져온 측정값이 없습니다. 열 지정(일시·PM 열)을 확인해 주세요.")
    total["classes"] = sorted(total["classes"], key=class_sort_key)
    _sync_classes(app)
    h.send_json(total)


def _sync_classes(app: App):
    """학급 목록 = 시간표의 학급 ∪ 측정 자료가 있는 학급"""
    def fn(c):
        known = set((c.get("timetable") or {}).keys()) | set(app.store.class_list())
        c["classes"] = sorted(known, key=class_sort_key)
    app.store.update_cfg(fn)


def p_timetable_save(h: Handler):
    body = h.read_json()
    tt = body.get("timetable")
    if not isinstance(tt, dict) or not tt:
        raise UserError("시간표가 비어 있습니다.")
    clean = {}
    for cls, days in tt.items():
        c = norm_class(cls)
        if not c or not isinstance(days, dict):
            continue
        clean[c] = {}
        for wd in range(1, 6):
            arr = days.get(str(wd)) or []
            clean[c][str(wd)] = [str(x or "").strip()[:30] for x in arr][:12]
    merge = bool(body.get("merge"))

    def fn(cfg):
        if cfg.pop("sampleTimetable", None):
            cfg["timetable"] = clean  # 예시 시간표는 통째로 교체
            return
        if merge:
            cur = cfg.get("timetable") or {}
            cur.update(clean)
            cfg["timetable"] = cur
        else:
            cfg["timetable"] = clean
    h.app.store.update_cfg(fn)
    _sync_classes(h.app)
    h.send_json({"ok": True, "classes": sorted(clean, key=class_sort_key)})


def p_timetable_cell(h: Handler):
    body = h.read_json()
    cls = norm_class(body.get("class"))
    wd = str(int(body.get("weekday")))
    p = int(body.get("period"))
    subj = str(body.get("subject") or "").strip()[:30]
    if not cls or wd not in "12345" or not (1 <= p <= 12):
        raise UserError("잘못된 칸입니다.")

    def fn(cfg):
        tt = cfg.setdefault("timetable", {})
        days = tt.setdefault(cls, {str(d): [] for d in range(1, 6)})
        arr = days.setdefault(wd, [])
        while len(arr) < p:
            arr.append("")
        arr[p - 1] = subj
    h.app.store.update_cfg(fn)
    _sync_classes(h.app)
    h.send_json({"ok": True})


def _effective_subject(cfg, cls, day, p):
    bell = model.bell_for_date(cfg, day)
    nper = sum(1 for s in model.build_slots(bell) if s["kind"] == "period")
    eff = model.effective_day(cfg, cls, day, max(nper, p))
    return eff[p - 1]


def p_override_swap(h: Handler):
    body = h.read_json()
    cls = norm_class(body.get("class"))
    a, b = body.get("a") or {}, body.get("b") or {}
    da, pa, db, pb = a.get("date"), int(a.get("period") or 0), b.get("date"), int(b.get("period") or 0)
    if not cls or not da or not db or pa < 1 or pb < 1 or (da == db and pa == pb):
        raise UserError("교환할 두 칸을 골라 주세요.")
    note = str(body.get("note") or "교환수업").strip()[:60]
    cfg = h.app.store.cfg
    ea, eb = _effective_subject(cfg, cls, da, pa), _effective_subject(cfg, cls, db, pb)
    if ea["src"] == "event" or eb["src"] == "event":
        raise UserError("행사가 잡힌 칸은 교환할 수 없습니다. 행사를 먼저 지우세요.")
    ida, idb = uuid.uuid4().hex[:12], uuid.uuid4().hex[:12]

    def fn(c):
        ovs = [o for o in c.get("overrides") or []
               if not (o.get("class") == cls and ((o.get("date") == da and int(o.get("period")) == pa) or
                                                   (o.get("date") == db and int(o.get("period")) == pb)))]
        ovs.append({"id": ida, "date": da, "class": cls, "period": pa, "subject": eb["subject"], "type": "swap",
                    "note": note, "pair": idb, "from": ea["subject"], "createdAt": now_kst().strftime("%Y-%m-%d %H:%M")})
        ovs.append({"id": idb, "date": db, "class": cls, "period": pb, "subject": ea["subject"], "type": "swap",
                    "note": note, "pair": ida, "from": eb["subject"], "createdAt": now_kst().strftime("%Y-%m-%d %H:%M")})
        c["overrides"] = ovs
    h.app.store.update_cfg(fn)
    h.send_json({"ok": True, "a": eb["subject"], "b": ea["subject"]})


def p_override_set(h: Handler):
    body = h.read_json()
    cls = norm_class(body.get("class"))
    day = body.get("date")
    p = int(body.get("period") or 0)
    subj = str(body.get("subject") or "").strip()[:30]
    if not cls or not day or p < 1:
        raise UserError("칸 정보가 올바르지 않습니다.")
    cfg = h.app.store.cfg
    before = _effective_subject(cfg, cls, day, p)
    note = str(body.get("note") or "수업 변경").strip()[:60]

    def fn(c):
        ovs = [o for o in c.get("overrides") or []
               if not (o.get("class") == cls and o.get("date") == day and int(o.get("period")) == p)]
        ovs.append({"id": uuid.uuid4().hex[:12], "date": day, "class": cls, "period": p, "subject": subj,
                    "type": "set", "note": note, "from": before["subject"],
                    "createdAt": now_kst().strftime("%Y-%m-%d %H:%M")})
        c["overrides"] = ovs
    h.app.store.update_cfg(fn)
    h.send_json({"ok": True})


def p_override_delete(h: Handler):
    body = h.read_json()
    ids = set(body.get("ids") or [])

    def fn(c):
        ovs = c.get("overrides") or []
        pairs = {o.get("pair") for o in ovs if o.get("id") in ids and o.get("pair")}
        c["overrides"] = [o for o in ovs if o.get("id") not in ids and o.get("id") not in pairs]
    h.app.store.update_cfg(fn)
    h.send_json({"ok": True})


def p_event_add(h: Handler):
    body = h.read_json()
    day = body.get("date")
    dates = body.get("dates") or ([day] if day else [])
    periods = sorted({int(p) for p in body.get("periods") or [] if 1 <= int(p) <= 12})
    classes = body.get("classes") or ["*"]
    name = str(body.get("name") or "").strip()[:40]
    kind = body.get("kind") if body.get("kind") in model.EVENT_KIND_LABEL else "indoor"
    if not dates or not periods or not name:
        raise UserError("날짜, 교시, 행사 이름을 모두 정해 주세요.")
    for d in dates:
        if not re.match(r"^\d{4}-\d{2}-\d{2}$", str(d)):
            raise UserError("날짜 형식이 올바르지 않습니다.")
    new = [{"id": uuid.uuid4().hex[:12], "date": d, "periods": periods, "classes": classes, "name": name,
            "kind": kind, "createdAt": now_kst().strftime("%Y-%m-%d %H:%M")} for d in dates]
    removed = 0

    def fn(c):
        nonlocal removed
        c.setdefault("events", []).extend(new)
        keep = []
        for o in c.get("overrides") or []:
            hit = o.get("date") in dates and int(o.get("period")) in periods and model.event_applies(
                {"classes": classes}, o.get("class"))
            if hit:
                removed += 1
            else:
                keep.append(o)
        c["overrides"] = keep
    h.app.store.update_cfg(fn)
    h.send_json({"ok": True, "removedOverrides": removed, "ids": [e["id"] for e in new]})


def p_event_delete(h: Handler):
    body = h.read_json()
    ids = set(body.get("ids") or [body.get("id")])
    h.app.store.update_cfg(lambda c: c.__setitem__("events", [e for e in c.get("events") or [] if e.get("id") not in ids]))
    h.send_json({"ok": True})


def p_daybell(h: Handler):
    body = h.read_json()
    day = body.get("date")
    preset = body.get("preset")
    if not re.match(r"^\d{4}-\d{2}-\d{2}$", str(day or "")):
        raise UserError("날짜 형식이 올바르지 않습니다.")

    def fn(c):
        db = c.setdefault("dayBell", {})
        if preset and preset in (c.get("bellPresets") or {}):
            db[day] = preset
        else:
            db.pop(day, None)
    h.app.store.update_cfg(fn)
    h.send_json({"ok": True})


ALLOWED_CFG = {"schoolName", "bell", "bellPresets", "subjects", "settings", "classAliases", "classes"}


def _validate_bell(b):
    if not isinstance(b, dict) or not isinstance(b.get("periods"), list) or not b["periods"]:
        raise UserError("일과표에 교시가 없습니다.")
    prev_end = -1
    for p in b["periods"]:
        try:
            s = int(p["start"][:2]) * 60 + int(p["start"][3:5])
            e = int(p["end"][:2]) * 60 + int(p["end"][3:5])
        except (KeyError, ValueError, TypeError) as ex:
            raise UserError("교시 시각 형식은 HH:MM 입니다.") from ex
        if e <= s or s < prev_end:
            raise UserError("교시 시각이 겹치거나 순서가 맞지 않습니다.")
        prev_end = e


def p_config(h: Handler):
    body = h.read_json()
    patch = body.get("patch") or {}
    bad = set(patch) - ALLOWED_CFG
    if bad:
        raise UserError("바꿀 수 없는 항목: " + ", ".join(sorted(bad)))
    if "bell" in patch:
        _validate_bell(patch["bell"])
    for b in (patch.get("bellPresets") or {}).values():
        _validate_bell(b)
    if "settings" in patch:
        loc = (patch["settings"] or {}).get("location")
        if loc and loc.get("lat") not in (None, "") and loc.get("lon") not in (None, ""):
            lat, lon = float(loc["lat"]), float(loc["lon"])
            if not (32 < lat < 39.5 and 124 < lon < 132):
                raise UserError("대한민국 범위의 위도·경도를 입력하세요.")
            loc["lat"], loc["lon"] = lat, lon
            loc["nx"], loc["ny"] = latlon_to_grid(lat, lon)
        elif loc is not None:
            loc.update({"lat": None, "lon": None, "nx": None, "ny": None})

    def fn(c):
        for k, v in patch.items():
            if k == "settings" and isinstance(v, dict):
                cur = c.setdefault("settings", {})
                for kk, vv in v.items():
                    if isinstance(vv, dict) and isinstance(cur.get(kk), dict):
                        cur[kk].update(vv)
                    else:
                        cur[kk] = vv
            else:
                c[k] = v
    h.app.store.update_cfg(fn)
    h.app.outdoor.clear()
    h.send_json({"ok": True, "cfg": h.app.store.public_cfg()})


def p_secrets(h: Handler):
    body = h.read_json()
    if ("tunnelToken" in body or "tunnelHost" in body) and not h.is_local():
        raise UserError("터널 설정은 선생님 PC에서만 바꿀 수 있습니다.")
    token = str(body.get("tunnelToken") or "").strip()
    if token and not re.match(r"^[A-Za-z0-9_\-=.+/]{40,}$", token):
        raise UserError("터널 토큰 형식이 올바르지 않습니다(Cloudflare 대시보드의 'eyJ...'로 시작하는 긴 값).")

    def fn(c):
        sec = c.setdefault("secrets", {})
        if "apiKey" in body:
            sec["apiKey"] = re.sub(r"\s+", "", str(body.get("apiKey") or ""))
        if "tunnelToken" in body:
            sec["tunnelToken"] = token
        if "tunnelHost" in body:
            sec["tunnelHost"] = str(body.get("tunnelHost") or "").strip()
    h.app.store.update_cfg(fn)
    h.app.outdoor.clear()
    h.send_json({"ok": True, "cfg": h.app.store.public_cfg()})


def p_outdoor_test(h: Handler):
    h.send_json(h.app.outdoor.test_connection())


def p_outdoor_sync(h: Handler):
    body = h.read_json()
    term = body.get("term") if body.get("term") in ("DAILY", "MONTH", "3MONTH") else "3MONTH"
    h.send_json(h.app.outdoor.sync_history(term))


def p_outdoor_upload(h: Handler):
    """에어코리아 '최종확정 측정자료' 등 외부 농도 파일(일시, PM10, PM2.5) 가져오기"""
    body = h.read_json()
    path, name, sheets = _load_upload(h.app, body.get("uploadId"))
    rows = []
    for sh in sheets:
        mp = tabular.guess_air_mapping(sh, name)
        mp["classHint"] = mp.get("classHint") or "외부"
        for _cls, dt, _a, b, c in tabular.iter_air_rows(sh, mp, "외부"):
            rows.append((dt, c, b))
    if not rows:
        raise UserError("외부 대기질 값을 찾지 못했습니다(일시·PM10·PM2.5 열 필요).")
    n = h.app.store.upsert_outdoor(rows, "upload")
    h.send_json({"stored": n})


def p_data_delete(h: Handler):
    body = h.read_json()
    n = h.app.store.delete_measurements(body.get("class") or None, body.get("from") or None, body.get("to") or None,
                                        body.get("src") or None)
    _sync_classes(h.app)
    h.send_json({"deleted": n})


def p_data_rename(h: Handler):
    body = h.read_json()
    old, new = str(body.get("old") or ""), norm_class(body.get("new") or "")
    if not old or not new:
        raise UserError("학급 이름을 확인하세요.")
    n = h.app.store.rename_class(old, new)

    def fn(c):
        if body.get("remember"):
            c.setdefault("classAliases", {})[old] = new
        c["classes"] = sorted({x for x in (c.get("classes") or []) if x != old} | {new}, key=class_sort_key)
    h.app.store.update_cfg(fn)
    h.send_json({"renamed": n})


def p_sample_load(h: Handler):
    app = h.app
    st = app.store
    today = now_kst().date()
    end = today - timedelta(days=1)
    while end.weekday() >= 5:
        end -= timedelta(days=1)
    tt, events, ovs, meas, outdoor = sample.generate(st.cfg, end, n_days=20)
    st.delete_measurements(src="sample")
    st.delete_outdoor("sample")
    st.insert_measurements(meas, src="sample")
    st.upsert_outdoor(outdoor, "sample")
    keep_tt = bool((st.cfg.get("timetable") or {})) and not st.cfg.get("sampleTimetable")

    def fn(c):
        c["events"] = [e for e in c.get("events") or [] if not e.get("sample")] + events
        c["overrides"] = [o for o in c.get("overrides") or [] if not o.get("sample")] + ovs
        if not keep_tt:
            c["timetable"] = tt
            c["sampleTimetable"] = True
    st.update_cfg(fn)
    _sync_classes(app)
    h.send_json({"ok": True, "rows": len(meas), "keptTimetable": keep_tt})


def p_sample_clear(h: Handler):
    app = h.app
    st = app.store
    n = st.delete_measurements(src="sample")
    st.delete_outdoor("sample")

    def fn(c):
        c["events"] = [e for e in c.get("events") or [] if not e.get("sample")]
        c["overrides"] = [o for o in c.get("overrides") or [] if not o.get("sample")]
        if c.get("sampleTimetable"):
            c["timetable"] = {}
            c.pop("sampleTimetable", None)
        known = set(st.class_list()) | set((c.get("timetable") or {}).keys())
        c["classes"] = sorted(known, key=class_sort_key)
    st.update_cfg(fn)
    h.send_json({"ok": True, "deleted": n})


def p_tunnel_restart(h: Handler):
    if not h.is_local():
        raise UserError("터널은 선생님 PC에서만 다시 시작할 수 있습니다.")
    h.app.tunnel.restart()
    h.send_json({"ok": True})


def p_timetable_mark_real(h: Handler):
    h.app.store.update_cfg(lambda c: c.pop("sampleTimetable", None))
    h.send_json({"ok": True})


POST_ROUTES = {
    "/api/login": p_login,
    "/api/logout": p_logout,
    "/api/password": p_password,
    "/api/upload": p_upload,
    "/api/import/air": p_import_air,
    "/api/import/outdoor": p_outdoor_upload,
    "/api/timetable": p_timetable_save,
    "/api/timetable/cell": p_timetable_cell,
    "/api/timetable/confirm": p_timetable_mark_real,
    "/api/override/swap": p_override_swap,
    "/api/override/set": p_override_set,
    "/api/override/delete": p_override_delete,
    "/api/event/add": p_event_add,
    "/api/event/delete": p_event_delete,
    "/api/daybell": p_daybell,
    "/api/config": p_config,
    "/api/secrets": p_secrets,
    "/api/outdoor/test": p_outdoor_test,
    "/api/outdoor/sync": p_outdoor_sync,
    "/api/data/delete": p_data_delete,
    "/api/data/rename": p_data_rename,
    "/api/sample/load": p_sample_load,
    "/api/sample/clear": p_sample_clear,
    "/api/tunnel/restart": p_tunnel_restart,
}


# ====================================================================== 실행
def _lan_ip() -> str | None:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except OSError:
        return None


def _bind(host: str, port: int) -> tuple[ThreadingHTTPServer, int]:
    last = None
    for p in range(port, port + 15):
        try:
            srv = ThreadingHTTPServer((host, p), Handler)
            srv.daemon_threads = True
            return srv, p
        except OSError as e:
            last = e
    raise SystemExit(f"사용할 수 있는 포트를 찾지 못했습니다: {last}")


def _background_refresh(app: App):
    """10분마다 외부 자료를 새로 받아 둠(외부 농도 기록이 쌓여 분석에 쓰임)."""
    while True:
        time.sleep(600)
        try:
            cfg = app.store.cfg
            if (cfg.get("secrets") or {}).get("apiKey") or ((cfg.get("settings") or {}).get("location") or {}).get("lat"):
                app.outdoor.get(force=True)
        except Exception:  # noqa: BLE001
            pass


def main():
    global APP
    ap = argparse.ArgumentParser(description=APP_NAME)
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--no-tunnel", action="store_true", help="외부 접속(Cloudflare 터널) 없이 실행")
    ap.add_argument("--lan", action="store_true", help="같은 네트워크의 다른 기기에서도 접속 허용")
    ap.add_argument("--no-browser", action="store_true")
    ap.add_argument("--data", default=os.path.join(BASE_DIR, "data"))
    args = ap.parse_args()

    host = "0.0.0.0" if args.lan else "127.0.0.1"
    srv, port = _bind(host, args.port)
    APP = App(args.data, port)
    APP.lan = args.lan
    local_url = f"http://localhost:{port}"
    print("=" * 64)
    print(f"  {APP_NAME} v{APP_VERSION}")
    print(f"  이 컴퓨터에서 열기:  {local_url}")
    if args.lan:
        ip = _lan_ip()
        if ip:
            print(f"  같은 네트워크에서:   http://{ip}:{port}")
    print("  끝내려면 이 창을 닫거나 Ctrl+C 를 누르세요.")
    print("=" * 64, flush=True)
    if not args.no_tunnel:
        print("  · 외부 접속용 Cloudflare 터널을 여는 중...", flush=True)
        APP.tunnel.start()
    threading.Thread(target=_background_refresh, args=(APP,), daemon=True).start()
    if not args.no_browser:
        threading.Timer(1.2, lambda: webbrowser.open(local_url)).start()
    try:
        srv.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        print("\n  종료하는 중...", flush=True)
        APP.tunnel.stop()
        srv.server_close()


if __name__ == "__main__":
    main()
