"""저장소: 측정값(SQLite) + 설정·시간표(JSON)."""
from __future__ import annotations

import copy
import json
import os
import sqlite3
import threading
import time
from datetime import datetime

from .util import class_sort_key, fmt_dt

DEFAULT_BELL = {
    "dayStart": "08:00",
    "dayEnd": "16:50",
    "periods": [
        {"start": "08:40", "end": "09:30"},
        {"start": "09:40", "end": "10:30"},
        {"start": "10:40", "end": "11:30"},
        {"start": "11:40", "end": "12:30"},
        {"start": "13:30", "end": "14:20"},
        {"start": "14:30", "end": "15:20"},
        {"start": "15:30", "end": "16:20"},
    ],
}

# 교실을 비우는 과목(이동수업/실외) 기본값 – 설정 화면에서 바꿀 수 있음
DEFAULT_SUBJECT_PLACES = {
    "체육": "outdoor", "스포츠": "outdoor", "스포츠 생활": "outdoor", "운동과 건강": "outdoor",
    "음악": "away", "미술": "away", "정보": "away", "과학탐구실험": "away", "과학실험": "away",
}

DEFAULT_CONFIG = {
    "schemaVersion": 1,
    "schoolName": "",
    "classes": [],
    "classAliases": {},
    "bell": DEFAULT_BELL,
    "bellPresets": {
        "단축수업(40분)": {
            "dayStart": "08:00", "dayEnd": "15:10",
            "periods": [
                {"start": "08:40", "end": "09:20"}, {"start": "09:30", "end": "10:10"},
                {"start": "10:20", "end": "11:00"}, {"start": "11:10", "end": "11:50"},
                {"start": "12:50", "end": "13:30"}, {"start": "13:40", "end": "14:20"},
                {"start": "14:30", "end": "15:10"},
            ],
        }
    },
    "dayBell": {},
    "timetable": {},
    "overrides": [],
    "events": [],
    "subjects": {},
    "settings": {
        "thresholds": {"pm1": 25, "pm25": 35, "pm10": 75},
        "weights": {"pm1": 0.5, "pm25": 1.0, "pm10": 1.0},
        "ventPerDay": 3,
        "ach": 6.0,
        "breakVentMin": 10,
        "lunchVentMin": 20,
        "morningVentMin": 10,
        "awayVent": True,
        "minVentPerDay": 3,
        "coldTemp": 0,
        "hotTemp": 33,
        "windStrong": 9,
        "location": {"lat": None, "lon": None, "nx": None, "ny": None, "label": ""},
        "station": "",
        "sido": "",
        "forecastRegion": "",
        "useOpenMeteo": True,
    },
    "secrets": {"apiKey": "", "tunnelToken": "", "tunnelHost": ""},
    "auth": {"salt": "", "hash": ""},
}

AIR_SRC_PRIORITY = {"airkorea": 3, "upload": 2, "openmeteo": 1, "sample": 0}


def _deep_merge(base: dict, extra: dict) -> dict:
    out = copy.deepcopy(base)
    for k, v in (extra or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict) and k not in ("timetable", "subjects", "dayBell",
                                                                              "bellPresets", "classAliases"):
            out[k] = _deep_merge(out[k], v)
        else:
            out[k] = copy.deepcopy(v)
    return out


class Store:
    def __init__(self, data_dir: str):
        self.data_dir = data_dir
        os.makedirs(data_dir, exist_ok=True)
        self.cfg_path = os.path.join(data_dir, "config.json")
        self.db_path = os.path.join(data_dir, "airdata.db")
        self._lock = threading.RLock()
        self.cfg = self._load_cfg()
        self.cfg_version = int(time.time())
        self.data_version = int(time.time())
        self._con = sqlite3.connect(self.db_path, timeout=30, check_same_thread=False)
        self._con.execute("PRAGMA journal_mode=WAL")
        self._con.execute("PRAGMA synchronous=NORMAL")
        self._init_db()

    # ------------------------------------------------------------ config
    def _load_cfg(self) -> dict:
        if os.path.exists(self.cfg_path):
            try:
                with open(self.cfg_path, "r", encoding="utf-8") as f:
                    raw = json.load(f)
                return _deep_merge(DEFAULT_CONFIG, raw)
            except (OSError, json.JSONDecodeError):
                bad = self.cfg_path + f".broken-{int(time.time())}"
                try:
                    os.replace(self.cfg_path, bad)
                except OSError:
                    pass
        return copy.deepcopy(DEFAULT_CONFIG)

    def save_cfg(self):
        with self._lock:
            tmp = self.cfg_path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(self.cfg, f, ensure_ascii=False, indent=1)
            os.replace(tmp, self.cfg_path)
            self.cfg_version += 1

    def update_cfg(self, fn):
        """fn(cfg) 로 설정을 바꾸고 저장."""
        with self._lock:
            fn(self.cfg)
            self.save_cfg()

    def public_cfg(self) -> dict:
        with self._lock:
            c = copy.deepcopy(self.cfg)
        sec = c.pop("secrets", {})
        c.pop("auth", None)
        c["hasApiKey"] = bool(sec.get("apiKey"))
        c["hasTunnelToken"] = bool(sec.get("tunnelToken"))
        c["tunnelHost"] = sec.get("tunnelHost") or ""
        return c

    # ------------------------------------------------------------ DB
    def _conn(self) -> sqlite3.Connection:
        return self._con

    def _init_db(self):
        con = self._conn()
        con.executescript(
            """
            CREATE TABLE IF NOT EXISTS measurements (
                cls TEXT NOT NULL, ts TEXT NOT NULL,
                pm1 REAL, pm25 REAL, pm10 REAL, src TEXT DEFAULT 'upload',
                PRIMARY KEY (cls, ts)
            ) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS outdoor_hourly (
                ts TEXT NOT NULL, src TEXT NOT NULL,
                pm10 REAL, pm25 REAL, station TEXT,
                PRIMARY KEY (ts, src)
            ) WITHOUT ROWID;
            """
        )
        con.commit()

    def insert_measurements(self, rows, src="upload") -> dict:
        """rows: iterable of (cls, datetime, pm1, pm25, pm10). 같은 학급·시각은 덮어씀."""
        con = self._con
        n = 0
        skipped = 0
        classes = set()
        tmin = tmax = None
        batch = []

        def flush():
            con.executemany(
                "INSERT INTO measurements(cls, ts, pm1, pm25, pm10, src) VALUES (?,?,?,?,?,?) "
                "ON CONFLICT(cls, ts) DO UPDATE SET pm1=excluded.pm1, pm25=excluded.pm25, pm10=excluded.pm10, src=excluded.src",
                batch)
            batch.clear()

        with self._lock:
            for cls, dt, pm1, pm25, pm10 in rows:
                vals = []
                for v in (pm1, pm25, pm10):
                    vals.append(v if (v is not None and 0 <= v <= 2000) else None)
                if all(v is None for v in vals):
                    skipped += 1
                    continue
                ts = fmt_dt(dt)
                batch.append((cls, ts, vals[0], vals[1], vals[2], src))
                classes.add(cls)
                tmin = ts if tmin is None or ts < tmin else tmin
                tmax = ts if tmax is None or ts > tmax else tmax
                n += 1
                if len(batch) >= 5000:
                    flush()
            if batch:
                flush()
            con.commit()
            self.data_version += 1
        return {"inserted": n, "skipped": skipped, "classes": sorted(classes, key=class_sort_key),
                "from": tmin, "to": tmax}

    def delete_measurements(self, cls=None, d_from=None, d_to=None, src=None) -> int:
        q = "DELETE FROM measurements WHERE 1=1"
        args = []
        if cls:
            q += " AND cls=?"
            args.append(cls)
        if d_from:
            q += " AND ts>=?"
            args.append(d_from + " 00:00:00")
        if d_to:
            q += " AND ts<=?"
            args.append(d_to + " 23:59:59")
        if src:
            q += " AND src=?"
            args.append(src)
        with self._lock:
            con = self._conn()
            cur = con.execute(q, args)
            con.commit()
            self.data_version += 1
            return cur.rowcount

    def rename_class(self, old: str, new: str) -> int:
        with self._lock:
            con = self._conn()
            # 충돌 시 새 이름 쪽 값을 유지
            con.execute("DELETE FROM measurements WHERE cls=? AND ts IN (SELECT ts FROM measurements WHERE cls=?)",
                        (old, new))
            cur = con.execute("UPDATE measurements SET cls=? WHERE cls=?", (new, old))
            con.commit()
            self.data_version += 1
            return cur.rowcount

    def inventory(self) -> dict:
        with self._lock:
            return self._inventory()

    def _inventory(self) -> dict:
        con = self._conn()
        out = []
        for cls, n, t0, t1, ndays, src in con.execute(
                "SELECT cls, COUNT(*), MIN(ts), MAX(ts), COUNT(DISTINCT substr(ts,1,10)), "
                "GROUP_CONCAT(DISTINCT src) FROM measurements GROUP BY cls"):
            out.append({"class": cls, "rows": n, "from": t0, "to": t1, "days": ndays, "src": src})
        out.sort(key=lambda r: class_sort_key(r["class"]))
        o = con.execute("SELECT COUNT(*), MIN(ts), MAX(ts), GROUP_CONCAT(DISTINCT src) FROM outdoor_hourly").fetchone()
        return {"classes": out, "outdoor": {"rows": o[0], "from": o[1], "to": o[2], "src": o[3]}}

    def dates_with_data(self) -> list[str]:
        with self._lock:
            return [r[0] for r in self._conn().execute("SELECT DISTINCT substr(ts,1,10) FROM measurements ORDER BY 1")]

    def class_rows(self, cls: str) -> list[tuple]:
        with self._lock:
            return self._conn().execute("SELECT ts, pm1, pm25, pm10 FROM measurements WHERE cls=? ORDER BY ts",
                                        (cls,)).fetchall()

    def class_list(self) -> list[str]:
        with self._lock:
            rows = self._conn().execute("SELECT DISTINCT cls FROM measurements").fetchall()
        return sorted((r[0] for r in rows), key=class_sort_key)

    def series(self, cls: str, day: str) -> list[tuple]:
        with self._lock:
            return self._conn().execute(
                "SELECT ts, pm1, pm25, pm10 FROM measurements WHERE cls=? AND ts>=? AND ts<=? ORDER BY ts",
                (cls, day + " 00:00:00", day + " 23:59:59")).fetchall()

    # ------------------------------------------------------------ 외부 대기질(시간별)
    def upsert_outdoor(self, rows, src: str, station: str = "") -> int:
        """rows: iterable of (datetime(구간 끝 시각), pm10, pm25)"""
        n = 0
        with self._lock:
            con = self._conn()
            for dt, pm10, pm25 in rows:
                if pm10 is None and pm25 is None:
                    continue
                ts = dt.strftime("%Y-%m-%d %H:00")
                con.execute("INSERT INTO outdoor_hourly(ts, src, pm10, pm25, station) VALUES (?,?,?,?,?) "
                            "ON CONFLICT(ts, src) DO UPDATE SET pm10=excluded.pm10, pm25=excluded.pm25, station=excluded.station",
                            (ts, src, pm10, pm25, station))
                n += 1
            con.commit()
            self.data_version += 1
        return n

    def delete_outdoor(self, src: str) -> int:
        with self._lock:
            con = self._conn()
            cur = con.execute("DELETE FROM outdoor_hourly WHERE src=?", (src,))
            con.commit()
            self.data_version += 1
            return cur.rowcount

    def outdoor_range(self, d_from: str, d_to: str) -> dict:
        """{'YYYY-MM-DD HH:00': {'pm10','pm25','src'}} – 출처 우선순위 적용."""
        with self._lock:
            rows = self._conn().execute(
                "SELECT ts, src, pm10, pm25 FROM outdoor_hourly WHERE ts>=? AND ts<=? ORDER BY ts",
                (d_from + " 00:00", d_to + " 24:00")).fetchall()
        best: dict[str, dict] = {}
        for ts, src, pm10, pm25 in rows:
            cur = best.get(ts)
            if cur is None or AIR_SRC_PRIORITY.get(src, 0) > AIR_SRC_PRIORITY.get(cur["src"], 0):
                best[ts] = {"pm10": pm10, "pm25": pm25, "src": src}
        return best


_ = datetime
