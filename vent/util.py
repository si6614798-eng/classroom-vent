"""공통 도우미: 시간 변환, 숫자/학급명 정규화, 날짜·시각 파싱."""
from __future__ import annotations

import math
import re
from datetime import date, datetime, timedelta, timezone

KST = timezone(timedelta(hours=9))
WEEKDAY_KO = ["월", "화", "수", "목", "금", "토", "일"]


class UserError(Exception):
    """사용자에게 그대로 보여 줄 수 있는 오류."""


def now_kst() -> datetime:
    """현재 한국 시각(시간대 정보 없는 naive datetime)."""
    return datetime.now(KST).replace(tzinfo=None)


def hm_to_min(s: str) -> int:
    s = str(s).strip()
    m = re.match(r"^(\d{1,2})\s*[:시]\s*(\d{1,2})", s)
    if not m:
        raise ValueError(f"시각 형식 오류: {s}")
    h, mi = int(m.group(1)), int(m.group(2))
    return h * 60 + mi


def min_to_hm(m: float) -> str:
    m = int(round(m))
    return f"{m // 60:02d}:{m % 60:02d}"


def to_float(v):
    """'12.5', '1,234', 12 → float. 빈칸·'-'·숫자 아님 → None."""
    if v is None:
        return None
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        f = float(v)
        return None if math.isnan(f) or math.isinf(f) else f
    s = str(v).strip().replace(",", "")
    if not s or s in {"-", "--", "N/A", "NA", "n/a", "null", "None", "nan", "NaN", "점검중", "통신장애"}:
        return None
    s = re.sub(r"(㎍/㎥|ug/m3|µg/m³|μg/m³|ug/m³)$", "", s, flags=re.I).strip()
    try:
        f = float(s)
    except ValueError:
        return None
    return None if math.isnan(f) or math.isinf(f) else f


# ---------------------------------------------------------------- 학급명
_CLASS_PATTERNS = [
    re.compile(r"^\s*(\d)\s*학년\s*(\d{1,2})\s*반\s*$"),
    re.compile(r"^\s*(\d)\s*[-_./·]\s*(\d{1,2})\s*(?:반)?\s*$"),
    re.compile(r"^\s*(\d)\s*학년\s*[-_ ]?\s*(\d{1,2})\s*$"),
]
_CLASS_SEARCH = [
    re.compile(r"(\d)\s*학년\s*(\d{1,2})\s*반"),
    re.compile(r"(?<!\d)(\d)\s*-\s*(\d{1,2})(?!\d)"),
]


def norm_class(s) -> str:
    """'1학년 1반', '1-01', '1_1' → '1-1'. 알아볼 수 없으면 앞뒤 공백만 정리."""
    if s is None:
        return ""
    if isinstance(s, float) and s.is_integer():
        s = int(s)
    t = str(s).strip()
    t = re.sub(r"\s+", " ", t)
    for p in _CLASS_PATTERNS:
        m = p.match(t)
        if m:
            return f"{int(m.group(1))}-{int(m.group(2))}"
    return t


def find_class_in_text(text) -> str | None:
    """'1학년 3반 시간표', '측정_1-3.csv' 처럼 글 속에 섞인 학급명을 찾아 '1-3'으로."""
    if not text:
        return None
    t = str(text)
    for p in _CLASS_SEARCH:
        m = p.search(t)
        if m:
            g, c = int(m.group(1)), int(m.group(2))
            if 1 <= g <= 6 and 1 <= c <= 30:
                return f"{g}-{c}"
    return None


def class_sort_key(c: str):
    m = re.match(r"^(\d+)-(\d+)$", c)
    if m:
        return (0, int(m.group(1)), int(m.group(2)), "")
    return (1, 0, 0, c)


# ---------------------------------------------------------------- 날짜·시각
EXCEL_EPOCH = datetime(1899, 12, 30)


def excel_serial_to_dt(v: float, date1904: bool = False) -> datetime:
    base = datetime(1904, 1, 1) if date1904 else EXCEL_EPOCH
    secs = round(v * 86400)
    return base + timedelta(seconds=secs)


_DT_RE = re.compile(
    r"^(?P<y>\d{4})\s*[-./년]\s*(?P<mo>\d{1,2})\s*[-./월]\s*(?P<d>\d{1,2})\s*[.일]?"
    r"(?:\s*\(?[월화수목금토일]\)?)?"
    r"(?:[ T]+(?P<ap1>오전|오후|AM|PM|am|pm)?\s*(?P<h>\d{1,2})\s*[:시]\s*(?P<mi>\d{1,2})"
    r"(?:\s*[:분]\s*(?P<s>\d{1,2}(?:\.\d+)?))?\s*초?\s*(?P<ap2>오전|오후|AM|PM|am|pm)?"
    r"\s*(?P<tz>Z|[+-]\d{2}:?\d{2})?)?\s*$"
)
_COMPACT_RE = re.compile(r"^(?P<y>\d{4})(?P<mo>\d{2})(?P<d>\d{2})(?:[ T]?(?P<h>\d{2})(?P<mi>\d{2})(?P<s>\d{2})?)?$")
_MDY_RE = re.compile(
    r"^(?P<mo>\d{1,2})/(?P<d>\d{1,2})/(?P<y>\d{4})(?:\s+(?P<h>\d{1,2}):(?P<mi>\d{2})(?::(?P<s>\d{2}))?\s*(?P<ap>AM|PM|am|pm)?)?$"
)
_TIME_RE = re.compile(
    r"^(?P<ap1>오전|오후|AM|PM|am|pm)?\s*(?P<h>\d{1,2})\s*[:시]\s*(?P<mi>\d{1,2})"
    r"(?:\s*[:분]\s*(?P<s>\d{1,2}(?:\.\d+)?))?\s*초?\s*(?P<ap2>오전|오후|AM|PM|am|pm)?$"
)


def _apply_ampm(h: int, ap: str | None) -> int:
    if not ap:
        return h
    ap = ap.upper()
    if ap in ("오후", "PM") and h < 12:
        return h + 12
    if ap in ("오전", "AM") and h == 12:
        return 0
    return h


def parse_datetime(v, date1904: bool = False) -> datetime | None:
    """여러 형식의 날짜·시각을 한국 시각 naive datetime 으로."""
    if v is None:
        return None
    if isinstance(v, datetime):
        if v.tzinfo:
            return v.astimezone(KST).replace(tzinfo=None)
        return v
    if isinstance(v, date):
        return datetime(v.year, v.month, v.day)
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        f = float(v)
        if 20000 < f < 80000:  # 엑셀 일련번호 (1954~2119년)
            return excel_serial_to_dt(f, date1904)
        if 1e12 < f < 1e14:  # epoch ms
            return datetime.fromtimestamp(f / 1000, KST).replace(tzinfo=None)
        if 1e9 < f < 1e11:  # epoch s
            return datetime.fromtimestamp(f, KST).replace(tzinfo=None)
        if 19000101 <= f <= 21001231 and float(f).is_integer():
            return parse_datetime(str(int(f)))
        return None
    s = _norm_korean_time(str(v).strip())
    if not s:
        return None
    f = to_float(s)
    if f is not None and re.fullmatch(r"\d+(\.\d+)?", s) and not re.fullmatch(r"\d{8}(\d{4,6})?", s):
        return parse_datetime(f, date1904)
    m = _DT_RE.match(s)
    if m:
        try:
            y, mo, d = int(m.group("y")), int(m.group("mo")), int(m.group("d"))
            if m.group("h") is None:
                return datetime(y, mo, d)
            h = _apply_ampm(int(m.group("h")), m.group("ap1") or m.group("ap2"))
            mi = int(m.group("mi"))
            sec = float(m.group("s")) if m.group("s") else 0.0
            extra_day = 0
            if h == 24:
                h, extra_day = 0, 1
            dt = datetime(y, mo, d, h, mi, int(sec)) + timedelta(days=extra_day)
            tz = m.group("tz")
            if tz:
                if tz == "Z":
                    off = timedelta(0)
                else:
                    sign = 1 if tz[0] == "+" else -1
                    hh, mm = int(tz[1:3]), int(tz[-2:])
                    off = sign * timedelta(hours=hh, minutes=mm)
                dt = (dt - off) + timedelta(hours=9)
            return dt
        except ValueError:
            return None
    m = _COMPACT_RE.match(s)
    if m:
        try:
            y, mo, d = int(m.group("y")), int(m.group("mo")), int(m.group("d"))
            if m.group("h") is None:
                return datetime(y, mo, d)
            return datetime(y, mo, d, int(m.group("h")), int(m.group("mi")), int(m.group("s") or 0))
        except ValueError:
            return None
    m = _MDY_RE.match(s)
    if m:
        try:
            y, mo, d = int(m.group("y")), int(m.group("mo")), int(m.group("d"))
            if m.group("h") is None:
                return datetime(y, mo, d)
            h = _apply_ampm(int(m.group("h")), m.group("ap"))
            return datetime(y, mo, d, h, int(m.group("mi")), int(m.group("s") or 0))
        except ValueError:
            return None
    return None


def _norm_korean_time(s: str) -> str:
    s = re.sub(r"(\d)\s*시\s*(?=\d)", r"\1:", s)
    s = re.sub(r"(\d)\s*시\s*$", r"\1:00", s)
    s = re.sub(r"(\d)\s*분\s*(?=\d)", r"\1:", s)
    s = re.sub(r"(\d)\s*분", r"\1", s)
    s = s.replace("초", "")
    return s.strip()


def parse_time_of_day(v) -> int | None:
    """'08:41', '오전 8:41:00', '8시 41분', 0.3618(엑셀 시각) → 하루 중 초."""
    if v is None:
        return None
    if isinstance(v, datetime):
        return v.hour * 3600 + v.minute * 60 + v.second
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        f = float(v)
        if 0 <= f < 1:
            return int(round(f * 86400))
        if 1 <= f <= 2400 and float(f).is_integer():  # 841 → 08:41
            h, mi = divmod(int(f), 100)
            if h < 24 and mi < 60:
                return h * 3600 + mi * 60
        return None
    s = _norm_korean_time(str(v).strip())
    if not s:
        return None
    m = _TIME_RE.match(s)
    if m:
        h = _apply_ampm(int(m.group("h")), m.group("ap1") or m.group("ap2"))
        mi = int(m.group("mi"))
        sec = int(float(m.group("s"))) if m.group("s") else 0
        if h <= 24 and mi < 60:
            return (h * 3600 + mi * 60 + sec) % 86400
        return None
    f = to_float(s)
    if f is not None:
        return parse_time_of_day(f)
    dt = parse_datetime(s)
    if dt:
        return dt.hour * 3600 + dt.minute * 60 + dt.second
    return None


def fmt_dt(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%d %H:%M:%S")


def daterange(d0: date, d1: date):
    d = d0
    while d <= d1:
        yield d
        d += timedelta(days=1)


def median(xs):
    xs = sorted(x for x in xs if x is not None)
    if not xs:
        return None
    n = len(xs)
    mid = n // 2
    return xs[mid] if n % 2 else (xs[mid - 1] + xs[mid]) / 2
