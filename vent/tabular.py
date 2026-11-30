"""표 형식 파일(CSV/엑셀/HTML형 .xls) 읽기 + 대기질·시간표 형식 자동 인식."""
from __future__ import annotations

import csv
import io
import os
import re
from datetime import datetime
from html.parser import HTMLParser

from . import xlsx
from .util import (UserError, class_sort_key, find_class_in_text, norm_class, parse_datetime,
                   parse_time_of_day, to_float)

# ====================================================================== 파일 읽기


def _decode(raw: bytes) -> str:
    if raw.startswith(b"\xef\xbb\xbf"):
        return raw[3:].decode("utf-8", errors="replace")
    if raw.startswith(b"\xff\xfe") or raw.startswith(b"\xfe\xff"):
        return raw.decode("utf-16", errors="replace")
    for enc in ("utf-8", "cp949"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("latin-1")


def read_csv_text(text: str) -> list[list[str]]:
    sample = text[:8192]
    delim = ","
    try:
        delim = csv.Sniffer().sniff(sample, delimiters=",\t;|").delimiter
    except csv.Error:
        if sample.count("\t") > sample.count(","):
            delim = "\t"
    rows = []
    for row in csv.reader(io.StringIO(text), delimiter=delim):
        rows.append([c.strip() for c in row])
    while rows and not any(rows[-1]):
        rows.pop()
    return rows


class _HtmlTableParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.tables: list[list[list[str]]] = []
        self._row = None
        self._cell = None
        self._colspan = 1
        self._depth = 0

    def handle_starttag(self, tag, attrs):
        if tag == "table":
            self.tables.append([])
            self._depth += 1
        elif tag == "tr" and self.tables:
            self._row = []
        elif tag in ("td", "th") and self._row is not None:
            self._cell = []
            span = dict(attrs).get("colspan") or "1"
            self._colspan = int(span) if str(span).isdigit() else 1
        elif tag == "br" and self._cell is not None:
            self._cell.append("\n")

    def handle_endtag(self, tag):
        if tag in ("td", "th") and self._row is not None and self._cell is not None:
            text = re.sub(r"[ \t\r\f\v]+", " ", "".join(self._cell)).strip()
            self._row.append(text)
            for _ in range(max(0, self._colspan - 1)):
                self._row.append("")
            self._cell = None
        elif tag == "tr" and self._row is not None and self.tables:
            self.tables[-1].append(self._row)
            self._row = None

    def handle_data(self, data):
        if self._cell is not None:
            self._cell.append(data)


def read_table_file(path: str, filename: str) -> list[dict]:
    """파일 → [{'name', 'rows'}]. 지원: .xlsx/.xlsm, .csv/.txt/.tsv, HTML·텍스트형 .xls"""
    stem = os.path.splitext(os.path.basename(filename))[0]
    with open(path, "rb") as f:
        head = f.read(8)
    ext = os.path.splitext(filename)[1].lower()
    if head.startswith(b"PK"):
        return xlsx.read_workbook(path)
    if head.startswith(b"\xd0\xcf\x11\xe0"):
        raise UserError("구형 엑셀(.xls) 파일은 바로 읽을 수 없습니다. 엑셀에서 [다른 이름으로 저장] → "
                        "'Excel 통합 문서(.xlsx)' 또는 'CSV UTF-8'로 저장한 뒤 다시 올려 주세요.")
    with open(path, "rb") as f:
        raw = f.read()
    text = _decode(raw)
    if re.search(r"<\s*table", text[:200000], re.I):
        p = _HtmlTableParser()
        p.feed(text)
        sheets = [{"name": f"{stem}" + (f"_{i + 1}" if len(p.tables) > 1 else ""), "rows": t}
                  for i, t in enumerate(p.tables) if t]
        if sheets:
            return sheets
    if ext in (".xlsx", ".xlsm"):
        raise UserError("엑셀 파일 형식이 올바르지 않습니다.")
    return [{"name": stem, "rows": read_csv_text(text)}]


# ====================================================================== 공통


def _norm_header(h) -> str:
    if h is None:
        return ""
    s = str(h).strip().lower()
    s = re.sub(r"\(.*?\)|\[.*?\]", "", s)
    s = s.replace("㎍/㎥", "").replace("µg/m³", "").replace("ug/m3", "").replace("μg/m³", "")
    s = re.sub(r"[\s_]+", "", s)
    return s


def _cell_str(v) -> str:
    if v is None:
        return ""
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v).strip()


def _nonempty(row) -> int:
    return sum(1 for c in row if c not in (None, ""))


# ====================================================================== 대기질 데이터

RE_PM1 = re.compile(r"(?:pm\s*[-_]?\s*1(?:\.0)?(?![\d.]))|(?:pm1\.0)|극초미세", re.I)
RE_PM25 = re.compile(r"(?:pm\s*[-_]?\s*2[._,]?5)|초미세", re.I)
RE_PM10 = re.compile(r"(?:pm\s*[-_]?\s*10(?!\d))", re.I)
DT_KEYS = ("일시", "측정일시", "측정시각", "측정시간", "기록시간", "기록일시", "datetime", "timestamp", "일자시간",
           "날짜시간", "date&time", "date/time", "datetime(kst)", "time(kst)", "측정일자시간", "수집일시", "수집시간",
           "등록일시")
DATE_KEYS = ("날짜", "일자", "date", "측정일", "측정일자", "day")
TIME_KEYS = ("시간", "시각", "time", "시분", "측정시")
CLASS_KEYS = ("학급", "반", "교실", "학급명", "반명", "교실명", "장소", "위치", "측정장소", "설치장소", "측정위치",
              "측정기", "측정기명", "기기", "기기명", "장치", "장치명", "디바이스", "device", "devicename", "class",
              "classroom", "room", "sensor", "sensorname", "location", "place", "측정소", "이름", "name", "단말기")


CLASS_SUBSTR = ("학급", "교실", "장소", "위치", "측정기", "장치", "기기", "device", "class", "room", "sensor",
                "location", "단말")


def _metric_of(h: str):
    n = _norm_header(h)
    if not n:
        return None
    if "극초미세" in n:
        return "pm1"
    if RE_PM25.search(n):
        return "pm25"
    if RE_PM10.search(n):
        return "pm10"
    if RE_PM1.search(n):
        return "pm1"
    if "미세먼지" in n and "초미세" not in n:
        return "pm10"
    return None


def _role_of(h: str):
    n = _norm_header(h)
    if not n:
        return None
    if n in DT_KEYS or any(k in n for k in ("일시", "datetime", "timestamp")):
        return "datetime"
    if n in DATE_KEYS:
        return "date"
    if n in TIME_KEYS:
        return "time"
    if n in CLASS_KEYS or any(k in n for k in CLASS_SUBSTR):
        return "class"
    return None


def _find_header_row(rows, limit=40):
    best, best_score = None, 0
    for i, row in enumerate(rows[:limit]):
        score = 0
        for c in row:
            if c in (None, ""):
                continue
            if _metric_of(c):
                score += 2
            elif _role_of(c):
                score += 1
        if score > best_score:
            best, best_score = i, score
    return best if best_score >= 2 else None


def guess_air_mapping(sheet: dict, filename: str = "") -> dict:
    rows = sheet["rows"]
    out = {"headerRow": None, "columns": [], "map": {}, "wide": [], "classHint": None, "ok": False,
           "rowCount": 0, "issues": []}
    hi = _find_header_row(rows)
    if hi is None:
        out["issues"].append("머리글(일시, PM2.5 등)을 찾지 못했습니다.")
        return out
    header = [_cell_str(c) for c in rows[hi]]
    out["headerRow"] = hi
    out["columns"] = header
    out["rowCount"] = max(0, len(rows) - hi - 1)
    data = [r for r in rows[hi + 1: hi + 201] if _nonempty(r)]
    mp: dict[str, int] = {}
    metric_cols: dict[str, list[int]] = {"pm1": [], "pm25": [], "pm10": []}
    for j, h in enumerate(header):
        m = _metric_of(h)
        if m:
            metric_cols[m].append(j)
            continue
        r = _role_of(h)
        if r and r not in mp:
            mp[r] = j

    def col_vals(j):
        return [r[j] if j < len(r) else None for r in data]

    # 날짜+시간이 한 열(datetime)로 되어 있는지 확인
    if "datetime" not in mp:
        for cand in ("date", "time"):
            j = mp.get(cand)
            if j is None:
                continue
            vals = col_vals(j)
            ok = sum(1 for v in vals if (dt := parse_datetime(v)) and (dt.hour or dt.minute))
            if vals and ok >= 0.6 * len(vals):
                mp["datetime"] = j
                mp.pop(cand, None)
                break
    if "datetime" not in mp and "date" not in mp:
        # 머리글이 없거나 특이한 경우: 값이 날짜시각인 첫 열
        for j in range(len(header)):
            vals = col_vals(j)
            if vals and sum(1 for v in vals if parse_datetime(v)) >= 0.7 * len(vals):
                mp["datetime"] = j
                break
    # 학급별로 열이 나뉜 '가로형' (예: '1-1 PM2.5', '1-2 PM2.5')
    wide = []
    if "class" not in mp and any(len(c) > 1 for c in metric_cols.values()):
        for m, cols in metric_cols.items():
            for j in cols:
                cls = find_class_in_text(header[j])
                if not cls:
                    rest = re.sub(r"(?i)pm\s*[-_]?\s*(2[._,]?5|10|1(\.0)?)|극초미세먼지|초미세먼지|미세먼지|[()\[\]]|㎍/㎥|ug/m3",
                                  "", header[j]).strip(" _-·")
                    cls = norm_class(rest) if rest else None
                wide.append({"class": cls, "metric": m, "col": j})
        # 모든 지표 열에 서로 다른 학급 이름이 붙어 있을 때만 '가로형'으로 인정
        if not all(w["class"] for w in wide) or len({w["class"] for w in wide}) < 2:
            wide = []
    out["wide"] = wide
    if "class" not in mp and not wide:
        # 머리글이 애매해도 값이 '학급 이름'처럼 생긴 열(글자, 종류 2~80개)을 찾음
        used = set(mp.values()) | {j for c in metric_cols.values() for j in c}
        for j in range(len(header)):
            if j in used:
                continue
            vals = [_cell_str(r[j]) for r in data if j < len(r) and _cell_str(r[j])]
            if len(vals) < 5:
                continue
            if sum(1 for v in vals if to_float(v) is None and parse_datetime(v) is None) < 0.9 * len(vals):
                continue
            if 2 <= len(set(vals)) <= 80:
                mp["class"] = j
                break
    for m, cols in metric_cols.items():
        if cols and not wide:
            mp[m] = cols[0]
    out["map"] = mp
    if not wide and "class" not in mp:
        out["classHint"] = find_class_in_text(sheet.get("name")) or find_class_in_text(filename)
    has_metric = bool(wide) or any(k in mp for k in ("pm1", "pm25", "pm10"))
    has_time = "datetime" in mp or "date" in mp
    has_class = bool(wide) or "class" in mp or bool(out["classHint"])
    if not has_metric:
        out["issues"].append("PM1/PM2.5/PM10 열을 찾지 못했습니다.")
    if not has_time:
        out["issues"].append("측정 일시 열을 찾지 못했습니다.")
    if has_time and "datetime" not in mp and "time" not in mp:
        out["issues"].append("시각(시:분) 정보가 없습니다. 날짜만 있으면 시간대별 분석이 안 됩니다.")
    if not has_class:
        out["issues"].append("학급 열이 없습니다. 이 파일이 어느 학급 자료인지 골라 주세요.")
    out["needsClass"] = not has_class
    out["ok"] = has_metric and has_time and has_class
    return out


def iter_air_rows(sheet: dict, mapping: dict, class_override: str | None = None):
    """(학급, datetime, pm1, pm25, pm10) 생성. mapping 은 guess_air_mapping 결과(수정 가능)."""
    rows = sheet["rows"]
    hi = mapping.get("headerRow") or 0
    mp = mapping.get("map") or {}
    wide = mapping.get("wide") or []
    cls_fixed = norm_class(class_override) if class_override else None

    def get(row, j):
        if j is None or j < 0 or j >= len(row):
            return None
        return row[j]

    for row in rows[hi + 1:]:
        if not row or not _nonempty(row):
            continue
        dt = None
        if mp.get("datetime") is not None:
            dt = parse_datetime(get(row, mp["datetime"]))
            if dt and mp.get("time") is not None and dt.hour == 0 and dt.minute == 0:
                tsec = parse_time_of_day(get(row, mp["time"]))
                if tsec is not None:
                    dt = dt.replace(hour=tsec // 3600, minute=(tsec % 3600) // 60, second=tsec % 60)
        elif mp.get("date") is not None:
            d = parse_datetime(get(row, mp["date"]))
            if d is not None:
                tsec = parse_time_of_day(get(row, mp["time"])) if mp.get("time") is not None else 0
                if tsec is not None:
                    dt = d.replace(hour=tsec // 3600, minute=(tsec % 3600) // 60, second=tsec % 60)
        if dt is None:
            continue
        if wide:
            per: dict[str, dict] = {}
            for w in wide:
                per.setdefault(w["class"], {})[w["metric"]] = to_float(get(row, w["col"]))
            for cls, vals in per.items():
                yield (cls, dt, vals.get("pm1"), vals.get("pm25"), vals.get("pm10"))
        else:
            if cls_fixed:
                cls = cls_fixed
            elif mp.get("class") is not None:
                cls = norm_class(get(row, mp["class"]))
            else:
                cls = norm_class(mapping.get("classHint") or "")
            if not cls:
                continue
            yield (cls, dt,
                   to_float(get(row, mp.get("pm1"))),
                   to_float(get(row, mp.get("pm25"))),
                   to_float(get(row, mp.get("pm10"))))


# ====================================================================== 시간표

WD_TOKENS = {"월": 1, "화": 2, "수": 3, "목": 4, "금": 5, "토": 6,
             "mon": 1, "tue": 2, "wed": 3, "thu": 4, "fri": 5, "sat": 6}
RE_WD = re.compile(r"^\s*(월|화|수|목|금|토)(?:요일)?\s*$|^\s*(mon|tue|wed|thu|fri|sat)[a-z]*\.?\s*$", re.I)
RE_WD_PERIOD = re.compile(r"^\s*(월|화|수|목|금|토)(?:요일)?\s*[-_ /.]?\s*(\d{1,2})\s*(?:교시)?\s*$")
RE_PERIOD = re.compile(r"^\s*(\d{1,2})\s*(?:교시|period)?\s*$|^\s*제?\s*(\d{1,2})\s*교시", re.I)


def _wd_of(v):
    s = _cell_str(v)
    m = RE_WD.match(s)
    if not m:
        return None
    tok = (m.group(1) or m.group(2) or "").lower()[:3]
    return WD_TOKENS.get(tok) or WD_TOKENS.get(tok[:1])


def _period_of(v):
    if isinstance(v, (int, float)) and not isinstance(v, bool) and float(v).is_integer():
        p = int(v)
        return p if 0 <= p <= 12 else None
    s = _cell_str(v)
    m = RE_PERIOD.match(s)
    if m:
        p = int(m.group(1) or m.group(2))
        return p if 0 <= p <= 12 else None
    return None


def clean_subject(v) -> str:
    """'국어\n(김철수)', '국어(김)', ' 수학 A ' → '국어', '국어', '수학 A'"""
    s = _cell_str(v)
    if not s:
        return ""
    s = s.replace("\r", "\n")
    first = next((ln.strip() for ln in s.split("\n") if ln.strip()), "")
    first = re.sub(r"\s*[(\[{].*?[)\]}]\s*", " ", first).strip()
    first = re.sub(r"\s+", " ", first)
    if first in ("-", "--", "x", "X", "없음", "공강"):
        return ""
    return first[:30]


def _parse_long(rows):
    hi = None
    cols = {}
    for i, row in enumerate(rows[:30]):
        names = [_norm_header(c) for c in row]
        c_cls = next((j for j, n in enumerate(names) if n in ("학급", "반", "학급명", "class", "반명", "학년반")), None)
        c_wd = next((j for j, n in enumerate(names) if n in ("요일", "day", "weekday")), None)
        c_p = next((j for j, n in enumerate(names) if n in ("교시", "period", "차시")), None)
        c_s = next((j for j, n in enumerate(names) if n in ("과목", "과목명", "subject", "수업", "교과", "교과목")), None)
        if None not in (c_cls, c_wd, c_p, c_s):
            hi, cols = i, {"cls": c_cls, "wd": c_wd, "p": c_p, "s": c_s}
            break
    if hi is None:
        return None
    tt: dict[str, dict[int, dict[int, str]]] = {}
    for row in rows[hi + 1:]:
        def g(k):
            j = cols[k]
            return row[j] if j < len(row) else None
        cls = norm_class(g("cls"))
        wd = _wd_of(g("wd"))
        if wd is None:
            v = to_float(g("wd"))
            wd = int(v) if v and 1 <= v <= 6 else None
        p = _period_of(g("p"))
        s = clean_subject(g("s"))
        if not cls or not wd or not p:
            continue
        tt.setdefault(cls, {}).setdefault(wd, {})[p] = s
    return tt


def _parse_wide_rows(rows):
    for i, row in enumerate(rows[:30]):
        hits = []
        for j, c in enumerate(row):
            m = RE_WD_PERIOD.match(_cell_str(c))
            if m:
                hits.append((j, WD_TOKENS[m.group(1)], int(m.group(2))))
        if len(hits) >= 10:
            first_col = min(h[0] for h in hits)
            # 학급 열: 첫 지표 열 왼쪽에서 '학급/반' 머리글 우선, 없으면 바로 왼쪽 열
            names = [_norm_header(c) for c in row[:first_col]]
            c_cls = next((j for j, n in enumerate(names) if n in ("학급", "반", "학급명", "class", "학년반")), None)
            if c_cls is None:
                c_cls = first_col - 1 if first_col > 0 else None
            tt = {}
            for r in rows[i + 1:]:
                if c_cls is None or c_cls >= len(r):
                    continue
                cls = norm_class(r[c_cls])
                if not cls:
                    continue
                for j, wd, p in hits:
                    s = clean_subject(r[j] if j < len(r) else None)
                    tt.setdefault(cls, {}).setdefault(wd, {})[p] = s
            return tt
    return None


def _parse_grids(sheet, filename):
    rows = sheet["rows"]
    tt = {}
    i = 0
    n = len(rows)
    found_any = False
    while i < n:
        row = rows[i]
        wd_cols = [(j, _wd_of(c)) for j, c in enumerate(row)]
        wd_cols = [(j, w) for j, w in wd_cols if w]
        if len(wd_cols) >= 4:
            found_any = True
            first = min(j for j, _ in wd_cols)
            # 학급명 찾기: 머리글 행 왼쪽 → 위쪽 3행 → 시트명 → 파일명
            label = None
            for j in range(first):
                label = find_class_in_text(row[j])
                if label:
                    break
            if not label:
                for k in range(max(0, i - 3), i):
                    for c in rows[k]:
                        label = find_class_in_text(c)
                        if label:
                            break
                    if label:
                        break
            if not label:
                label = find_class_in_text(sheet.get("name")) or find_class_in_text(filename)
            if not label:
                nm = str(sheet.get("name") or "").strip()
                label = norm_class(nm) if nm and not re.match(r"(?i)^(sheet|시트)\s*\d*$", nm) else None
            if not label:
                label = f"학급{len(tt) + 1}"
            grid: dict[int, dict[int, str]] = {}
            order = 0
            k = i + 1
            while k < n:
                r = rows[k]
                if not _nonempty(r):
                    if order > 0:
                        break
                    k += 1
                    continue
                if len([1 for c in r if _wd_of(c)]) >= 4:
                    break
                p = None
                for j in range(min(first, len(r))):
                    p = _period_of(r[j])
                    if p is not None:
                        break
                cells = [clean_subject(r[j] if j < len(r) else None) for j, _ in wd_cols]
                if p is None:
                    # 교시 표시가 없으면 순서대로(단, 점심·조회 같은 줄은 건너뜀)
                    joined = "".join(_cell_str(c) for c in r[:first])
                    if re.search(r"점심|조회|종례|청소|휴식|쉬는", joined) or not any(cells):
                        k += 1
                        continue
                    order += 1
                    p = order
                else:
                    order = p
                if p == 0:
                    k += 1
                    continue
                for (j, wd), s in zip(wd_cols, cells):
                    grid.setdefault(wd, {})[p] = s
                k += 1
            if grid:
                base = label
                if label in tt:
                    label = f"{base}({len(tt) + 1})"
                tt[label] = grid
            i = k
            continue
        i += 1
    return tt if found_any else None


def parse_timetable(sheets: list[dict], filename: str = "") -> dict:
    """여러 형식의 시간표를 {학급: {요일(1~5): [1교시, 2교시, ...]}} 으로."""
    merged: dict[str, dict[int, dict[int, str]]] = {}
    fmt_used = set()
    for sh in sheets:
        rows = sh["rows"]
        if not rows:
            continue
        for fmt, fn in (("long", lambda: _parse_long(rows)),
                        ("wide", lambda: _parse_wide_rows(rows)),
                        ("grid", lambda: _parse_grids(sh, filename))):
            res = fn()
            if res:
                fmt_used.add(fmt)
                for cls, days in res.items():
                    for wd, ps in days.items():
                        merged.setdefault(cls, {}).setdefault(wd, {}).update(ps)
                break
    if not merged:
        raise UserError("시간표 형식을 알아보지 못했습니다. [양식 내려받기]의 시간표 양식(세로형/가로형/격자형) 중 하나로 맞춰 주세요.")
    max_p = max((p for days in merged.values() for ps in days.values() for p in ps), default=0)
    out = {}
    for cls in sorted(merged, key=class_sort_key):
        days = merged[cls]
        out[cls] = {}
        for wd in range(1, 6):
            ps = days.get(wd, {})
            out[cls][str(wd)] = [ps.get(p, "") for p in range(1, max_p + 1)]
    subjects = sorted({s for d in out.values() for arr in d.values() for s in arr if s})
    return {"timetable": out, "maxPeriod": max_p, "formats": sorted(fmt_used), "subjects": subjects}


def detect_kind(sheets: list[dict]) -> str:
    """'air' | 'timetable' | 'unknown'"""
    air_score = tt_score = 0
    for sh in sheets[:5]:
        for row in sh["rows"][:40]:
            for c in row:
                if c in (None, ""):
                    continue
                if _metric_of(c):
                    air_score += 2
                if _wd_of(c) or RE_WD_PERIOD.match(_cell_str(c)):
                    tt_score += 1
                n = _norm_header(c)
                if n in ("교시", "과목", "요일"):
                    tt_score += 2
    if air_score == 0 and tt_score == 0:
        return "unknown"
    return "air" if air_score >= tt_score else "timetable"


_ = datetime  # (형식 힌트용)
