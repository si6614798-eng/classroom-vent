"""외부 환경 데이터: 기상청 단기예보 + 에어코리아(한국환경공단) + (키가 없을 때) Open-Meteo 예측값."""
from __future__ import annotations

import json
import math
import re
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta

from .util import now_kst, to_float

KMA_BASE = "https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0"
AIR_BASE = "https://apis.data.go.kr/B552584/ArpltnInforInqireSvc"
OM_WEATHER = "https://api.open-meteo.com/v1/forecast"
OM_AIR = "https://air-quality-api.open-meteo.com/v1/air-quality"
UA = "ClassroomVentHelper/1.0 (+school air quality tool)"

SIDO_LIST = ["서울", "부산", "대구", "인천", "광주", "대전", "울산", "경기", "강원", "충북", "충남", "전북", "전남",
             "경북", "경남", "제주", "세종"]
FORECAST_REGIONS = ["서울", "인천", "경기북부", "경기남부", "영서", "영동", "대전", "세종", "충남", "충북", "광주",
                    "전북", "전남", "부산", "대구", "울산", "경북", "경남", "제주"]
SIDO_TO_REGION = {"서울": "서울", "인천": "인천", "경기": "경기남부", "강원": "영서", "대전": "대전", "세종": "세종",
                  "충남": "충남", "충북": "충북", "광주": "광주", "전북": "전북", "전남": "전남", "부산": "부산",
                  "대구": "대구", "울산": "울산", "경북": "경북", "경남": "경남", "제주": "제주"}

RESULT_CODES = {
    "01": "어플리케이션 오류", "02": "DB 오류", "03": "데이터 없음", "04": "HTTP 오류", "05": "서비스 연결 실패",
    "10": "잘못된 요청 값", "11": "필수 요청 값 없음", "12": "해당 오픈API가 없거나 폐기됨",
    "20": "서비스 접근 거부(활용신청 확인)", "21": "일시적으로 사용할 수 없는 인증키", "22": "하루 호출 한도 초과",
    "30": "등록되지 않은 인증키", "31": "기한이 지난 인증키", "32": "등록되지 않은 IP", "99": "기타 오류",
}
AUTH_MSGS = {
    "SERVICE_KEY_IS_NOT_REGISTERED_ERROR": "인증키가 등록되지 않았습니다. 발급 직후라면 1~2시간 뒤 다시 해 보고, 해당 API를 '활용신청' 했는지 확인하세요.",
    "SERVICE_ACCESS_DENIED_ERROR": "이 API에 대한 활용신청이 되어 있지 않습니다(공공데이터포털에서 활용신청 필요).",
    "LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS_ERROR": "오늘 호출 한도를 넘었습니다. 내일 다시 시도됩니다.",
    "DEADLINE_HAS_EXPIRED_ERROR": "인증키 사용 기간이 끝났습니다(공공데이터포털에서 연장 필요).",
    "UNREGISTERED_IP_ERROR": "등록되지 않은 IP입니다.",
    "TEMPORARILY_DISABLE_THE_SERVICEKEY_ERROR": "인증키가 일시적으로 사용 중지되었습니다.",
}

PTY_ULTRA = {"0": "none", "1": "rain", "2": "sleet", "3": "snow", "5": "drizzle", "6": "sleet", "7": "snow"}
PTY_VILAGE = {"0": "none", "1": "rain", "2": "sleet", "3": "snow", "4": "shower"}
PRECIP_LABEL = {"none": "없음", "rain": "비", "sleet": "비/눈", "snow": "눈", "shower": "소나기", "drizzle": "빗방울"}
SKY_LABEL = {"1": "맑음", "3": "구름많음", "4": "흐림"}


class ApiError(Exception):
    pass


# ====================================================================== 격자 변환


def latlon_to_grid(lat: float, lon: float) -> tuple[int, int]:
    """위경도 → 기상청 단기예보 격자(nx, ny). (기상청 LCC 투영 공식)"""
    RE, GRID, SLAT1, SLAT2, OLON, OLAT, XO, YO = 6371.00877, 5.0, 30.0, 60.0, 126.0, 38.0, 43, 136
    D = math.pi / 180.0
    re_ = RE / GRID
    slat1, slat2, olon, olat = SLAT1 * D, SLAT2 * D, OLON * D, OLAT * D
    sn = math.tan(math.pi * 0.25 + slat2 * 0.5) / math.tan(math.pi * 0.25 + slat1 * 0.5)
    sn = math.log(math.cos(slat1) / math.cos(slat2)) / math.log(sn)
    sf = math.tan(math.pi * 0.25 + slat1 * 0.5)
    sf = math.pow(sf, sn) * math.cos(slat1) / sn
    ro = math.tan(math.pi * 0.25 + olat * 0.5)
    ro = re_ * sf / math.pow(ro, sn)
    ra = math.tan(math.pi * 0.25 + lat * D * 0.5)
    ra = re_ * sf / math.pow(ra, sn)
    theta = lon * D - olon
    if theta > math.pi:
        theta -= 2.0 * math.pi
    if theta < -math.pi:
        theta += 2.0 * math.pi
    theta *= sn
    x = math.floor(ra * math.sin(theta) + XO + 0.5)
    y = math.floor(ro - ra * math.cos(theta) + YO + 0.5)
    return int(x), int(y)


# ====================================================================== HTTP


def _ssl_ctx():
    ctx = ssl.create_default_context()
    try:  # macOS python.org 설치본 등 인증서 없는 환경 대비
        import certifi  # type: ignore
        ctx.load_verify_locations(certifi.where())
    except Exception:
        pass
    return ctx


_SSL = _ssl_ctx()


def _build_url(base: str, params: dict, key: str | None = None) -> str:
    q = urllib.parse.urlencode({k: v for k, v in params.items() if v is not None})
    if key:
        k = key.strip()
        kq = k if "%" in k else urllib.parse.quote(k, safe="")
        q = f"serviceKey={kq}&{q}"
    return f"{base}?{q}"


def http_get(url: str, timeout: float = 15.0) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json, */*"})
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=_SSL) as r:
            return r.read()
    except urllib.error.URLError as e:
        reason = getattr(e, "reason", e)
        if isinstance(reason, ssl.SSLError) and url.startswith("https://apis.data.go.kr"):
            # 인증서 문제가 있는 PC: 공공데이터포털은 http 도 지원
            req2 = urllib.request.Request("http://" + url[len("https://"):], headers={"User-Agent": UA})
            with urllib.request.urlopen(req2, timeout=timeout) as r:
                return r.read()
        raise


def datagokr_json(url: str) -> dict:
    try:
        raw = http_get(url)
    except urllib.error.HTTPError as e:
        raise ApiError(f"서버 응답 오류(HTTP {e.code})") from e
    except urllib.error.URLError as e:
        raise ApiError(f"인터넷 연결 실패: {getattr(e, 'reason', e)}") from e
    except TimeoutError as e:
        raise ApiError("응답 시간 초과") from e
    text = raw.decode("utf-8", errors="replace").strip()
    if not text.startswith("{"):
        m = re.search(r"<returnAuthMsg>([^<]+)</returnAuthMsg>", text)
        if m:
            code = m.group(1).strip()
            raise ApiError(AUTH_MSGS.get(code, code))
        m = re.search(r"<resultCode>(\d+)</resultCode>", text)
        if m and m.group(1) != "00":
            raise ApiError(RESULT_CODES.get(m.group(1), "오류 " + m.group(1)))
        raise ApiError("예상하지 못한 응답: " + re.sub(r"\s+", " ", text[:120]))
    try:
        data = json.loads(text)
    except json.JSONDecodeError as e:
        raise ApiError("응답을 해석할 수 없습니다.") from e
    hdr = (data.get("response") or {}).get("header") or {}
    code = str(hdr.get("resultCode", "00"))
    if code not in ("00", "0"):
        if code == "03":
            raise ApiError("NO_DATA")
        raise ApiError(RESULT_CODES.get(code, hdr.get("resultMsg") or f"오류 {code}"))
    return data


def _items(data: dict) -> list:
    body = (data.get("response") or {}).get("body") or {}
    items = body.get("items")
    if isinstance(items, dict):
        items = items.get("item")
    if isinstance(items, dict):
        items = [items]
    return items or []


# ====================================================================== 기상청


def _pcp_amount(v) -> float | None:
    if v is None:
        return None
    s = str(v)
    if "없음" in s:
        return 0.0
    if "미만" in s:
        return 0.5
    nums = re.findall(r"\d+(?:\.\d+)?", s)
    if not nums:
        return to_float(s)
    return float(nums[0])


def kma_ncst(key: str, nx: int, ny: int) -> dict:
    now = now_kst()
    cands = []
    base = now.replace(minute=0, second=0, microsecond=0)
    if now.minute >= 10:
        cands.append(base)
    cands += [base - timedelta(hours=1), base - timedelta(hours=2)]
    last_err = None
    for b in cands:
        url = _build_url(f"{KMA_BASE}/getUltraSrtNcst",
                         {"pageNo": 1, "numOfRows": 100, "dataType": "JSON", "base_date": b.strftime("%Y%m%d"),
                          "base_time": b.strftime("%H00"), "nx": nx, "ny": ny}, key)
        try:
            items = _items(datagokr_json(url))
        except ApiError as e:
            if str(e) == "NO_DATA":
                last_err = e
                continue
            raise
        if not items:
            continue
        v = {it.get("category"): it.get("obsrValue") for it in items}
        pty = PTY_ULTRA.get(str(v.get("PTY", "0")).split(".")[0], "none")
        return {"time": b.strftime("%Y-%m-%d %H:%M"), "temp": to_float(v.get("T1H")),
                "humidity": to_float(v.get("REH")), "rain1h": to_float(v.get("RN1")), "precip": pty,
                "precipLabel": PRECIP_LABEL.get(pty, ""), "windSpeed": to_float(v.get("WSD")),
                "windDir": to_float(v.get("VEC"))}
    raise ApiError("현재 날씨 자료가 아직 없습니다." if last_err else "현재 날씨 자료를 받지 못했습니다.")


VILAGE_HOURS = [2, 5, 8, 11, 14, 17, 20, 23]


def _vilage_bases(now: datetime) -> list[datetime]:
    mins = now.hour * 60 + now.minute
    today = now.replace(minute=0, second=0, microsecond=0)
    avail = [h for h in VILAGE_HOURS if h * 60 + 10 <= mins]
    if avail:
        latest = today.replace(hour=avail[-1])
    else:
        latest = (today - timedelta(days=1)).replace(hour=23)
    bases = [latest]
    first_today = today.replace(hour=2)
    if latest != first_today and mins >= 2 * 60 + 10:
        bases.append(first_today)  # 오늘 아침 시간대(이미 지난 시각) 예보 보충
    return bases


def kma_vilage(key: str, nx: int, ny: int) -> dict:
    bases = _vilage_bases(now_kst())
    merged: dict[tuple, dict] = {}
    daily: dict[str, dict] = {}
    got = False
    errors = []
    for bi, b in enumerate(bases):
        url = _build_url(f"{KMA_BASE}/getVilageFcst",
                         {"pageNo": 1, "numOfRows": 1000, "dataType": "JSON", "base_date": b.strftime("%Y%m%d"),
                          "base_time": b.strftime("%H00"), "nx": nx, "ny": ny}, key)
        try:
            items = _items(datagokr_json(url))
        except ApiError as e:
            if bi == 0:
                errors.append(str(e))
            continue
        got = got or bool(items)
        for it in items:
            fd, ft, cat, val = it.get("fcstDate"), it.get("fcstTime"), it.get("category"), it.get("fcstValue")
            if not fd or not ft:
                continue
            day = f"{fd[:4]}-{fd[4:6]}-{fd[6:8]}"
            if cat in ("TMN", "TMX"):
                d = daily.setdefault(day, {"date": day})
                d.setdefault("tmin" if cat == "TMN" else "tmax", to_float(val))
                continue
            slot = merged.setdefault((day, ft), {})
            if bi == 0 or cat not in slot:  # 최신 발표 우선
                slot[cat] = val
    if not got:
        raise ApiError(errors[0] if errors else "단기예보 자료를 받지 못했습니다.")
    hourly = []
    for (day, ft), v in sorted(merged.items()):
        pty = PTY_VILAGE.get(str(v.get("PTY", "0")), "none")
        hourly.append({"time": f"{day} {ft[:2]}:{ft[2:]}", "temp": to_float(v.get("TMP")), "pop": to_float(v.get("POP")),
                       "precip": pty, "precipLabel": PRECIP_LABEL.get(pty, ""), "precipAmount": _pcp_amount(v.get("PCP")),
                       "sky": SKY_LABEL.get(str(v.get("SKY")), ""), "windSpeed": to_float(v.get("WSD")),
                       "windDir": to_float(v.get("VEC")), "humidity": to_float(v.get("REH"))})
    for h in hourly:  # 일 최저/최고가 없으면 시간별 값으로 보충
        d = daily.setdefault(h["time"][:10], {"date": h["time"][:10]})
        t = h["temp"]
        if t is not None:
            d["_min"] = min(d.get("_min", t), t)
            d["_max"] = max(d.get("_max", t), t)
    days = []
    for day in sorted(daily):
        d = daily[day]
        days.append({"date": day, "tmin": d.get("tmin", d.get("_min")), "tmax": d.get("tmax", d.get("_max"))})
    return {"hourly": hourly, "daily": days, "base": bases[0].strftime("%Y-%m-%d %H:%M")}


# ====================================================================== 에어코리아


def _air_dt(s: str) -> datetime | None:
    m = re.match(r"(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})", s or "")
    if not m:
        return None
    y, mo, d, h, mi = map(int, m.groups())
    extra = 0
    if h == 24:
        h, extra = 0, 1
    return datetime(y, mo, d, h, mi) + timedelta(days=extra)


def airkorea_station(key: str, station: str, term: str = "DAILY") -> list[dict]:
    rows = []
    pages = 1 if term == "DAILY" else (2 if term == "MONTH" else 3)
    for page in range(1, pages + 1):
        url = _build_url(f"{AIR_BASE}/getMsrstnAcctoRltmMesureDnsty",
                         {"returnType": "json", "numOfRows": 100 if term == "DAILY" else 1000, "pageNo": page,
                          "stationName": station, "dataTerm": term, "ver": "1.3"}, key)
        try:
            items = _items(datagokr_json(url))
        except ApiError as e:
            if str(e) == "NO_DATA" and rows:
                break
            if str(e) == "NO_DATA":
                raise ApiError(f"'{station}' 측정소 자료가 없습니다. 측정소 이름을 확인하세요.") from e
            raise
        for it in items:
            dt = _air_dt(it.get("dataTime"))
            if not dt:
                continue
            rows.append({"time": dt.strftime("%Y-%m-%d %H:%M"), "dt": dt,
                         "pm10": to_float(it.get("pm10Value")), "pm25": to_float(it.get("pm25Value")),
                         "grade10": to_float(it.get("pm10Grade1h") or it.get("pm10Grade")),
                         "grade25": to_float(it.get("pm25Grade1h") or it.get("pm25Grade")),
                         "flag10": it.get("pm10Flag"), "flag25": it.get("pm25Flag")})
        if len(items) < (100 if term == "DAILY" else 1000):
            break
    if not rows:
        raise ApiError(f"'{station}' 측정소 자료가 없습니다.")
    rows.sort(key=lambda r: r["dt"])
    return rows


def airkorea_stations_in(key: str, sido: str) -> list[str]:
    url = _build_url(f"{AIR_BASE}/getCtprvnRltmMesureDnsty",
                     {"returnType": "json", "numOfRows": 300, "pageNo": 1, "sidoName": sido, "ver": "1.0"}, key)
    items = _items(datagokr_json(url))
    return sorted({it.get("stationName") for it in items if it.get("stationName")})


def _parse_inform_grade(s: str) -> dict:
    out = {}
    for part in (s or "").split(","):
        if ":" in part:
            k, v = part.split(":", 1)
            out[k.strip()] = v.strip()
    return out


def airkorea_forecast(key: str, region: str) -> list[dict]:
    today = now_kst().date()
    url = _build_url(f"{AIR_BASE}/getMinuDustFrcstDspth",
                     {"returnType": "json", "numOfRows": 100, "pageNo": 1, "searchDate": today.isoformat()}, key)
    items = _items(datagokr_json(url))
    best: dict[tuple, dict] = {}
    for it in items:
        code = (it.get("informCode") or "").upper()
        target = it.get("informData") or ""
        if code not in ("PM10", "PM25") or not target:
            continue
        k = (code, target)
        if k not in best or (it.get("dataTime") or "") > (best[k].get("dataTime") or ""):
            best[k] = it
    by_day: dict[str, dict] = {}
    for (code, target), it in best.items():
        grades = _parse_inform_grade(it.get("informGrade"))
        g = grades.get(region) or (grades.get("경기남부") if region == "경기" else None)
        d = by_day.setdefault(target, {"date": target})
        d["pm10" if code == "PM10" else "pm25"] = g
        if code == "PM25" or "cause" not in d:
            d["cause"] = (it.get("informCause") or "").replace("○", "").strip()
            d["overall"] = (it.get("informOverall") or "").replace("○", "").strip()
            d["issued"] = it.get("dataTime")
    return [by_day[k] for k in sorted(by_day) if k >= today.isoformat()]


# ====================================================================== Open-Meteo (인증키 없을 때 임시 사용)

WMO_TEXT = {0: "맑음", 1: "대체로 맑음", 2: "구름 조금", 3: "흐림", 45: "안개", 48: "안개", 51: "이슬비", 53: "이슬비",
            55: "이슬비", 56: "어는 비", 57: "어는 비", 61: "비", 63: "비", 65: "강한 비", 66: "어는 비", 67: "어는 비",
            71: "눈", 73: "눈", 75: "많은 눈", 77: "싸락눈", 80: "소나기", 81: "소나기", 82: "강한 소나기", 85: "눈 소나기",
            86: "눈 소나기", 95: "뇌우", 96: "뇌우", 99: "뇌우"}


def _wmo_precip(code) -> str:
    try:
        c = int(code)
    except (TypeError, ValueError):
        return "none"
    if c in (51, 53, 55):
        return "drizzle"
    if c in (61, 63, 65, 66, 67):
        return "rain"
    if c in (71, 73, 75, 77, 85, 86):
        return "snow"
    if c in (80, 81, 82, 95, 96, 99):
        return "shower"
    return "none"


def _http_json(url: str) -> dict:
    try:
        return json.loads(http_get(url).decode("utf-8"))
    except urllib.error.URLError as e:
        raise ApiError(f"인터넷 연결 실패: {getattr(e, 'reason', e)}") from e
    except (json.JSONDecodeError, TimeoutError) as e:
        raise ApiError("응답을 해석할 수 없습니다.") from e


def openmeteo_weather(lat: float, lon: float) -> dict:
    url = _build_url(OM_WEATHER, {
        "latitude": lat, "longitude": lon, "timezone": "Asia/Seoul", "forecast_days": 3, "wind_speed_unit": "ms",
        "current": "temperature_2m,relative_humidity_2m,precipitation,weather_code,wind_speed_10m,wind_direction_10m",
        "hourly": "temperature_2m,relative_humidity_2m,precipitation_probability,precipitation,weather_code,wind_speed_10m,wind_direction_10m",
        "daily": "temperature_2m_max,temperature_2m_min"})
    d = _http_json(url)
    cur = d.get("current") or {}
    pc = _wmo_precip(cur.get("weather_code"))
    now = {"time": (cur.get("time") or "").replace("T", " "), "temp": cur.get("temperature_2m"),
           "humidity": cur.get("relative_humidity_2m"), "rain1h": cur.get("precipitation"), "precip": pc,
           "precipLabel": PRECIP_LABEL.get(pc, ""), "windSpeed": cur.get("wind_speed_10m"),
           "windDir": cur.get("wind_direction_10m"), "sky": WMO_TEXT.get(cur.get("weather_code"), "")}
    h = d.get("hourly") or {}
    hourly = []
    for i, t in enumerate(h.get("time") or []):
        def g(k):
            arr = h.get(k) or []
            return arr[i] if i < len(arr) else None
        p = _wmo_precip(g("weather_code"))
        hourly.append({"time": t.replace("T", " "), "temp": g("temperature_2m"), "pop": g("precipitation_probability"),
                       "precip": p, "precipLabel": PRECIP_LABEL.get(p, ""), "precipAmount": g("precipitation"),
                       "sky": WMO_TEXT.get(g("weather_code"), ""), "windSpeed": g("wind_speed_10m"),
                       "windDir": g("wind_direction_10m"), "humidity": g("relative_humidity_2m")})
    dd = d.get("daily") or {}
    daily = [{"date": t, "tmin": (dd.get("temperature_2m_min") or [None] * 9)[i],
              "tmax": (dd.get("temperature_2m_max") or [None] * 9)[i]} for i, t in enumerate(dd.get("time") or [])]
    return {"now": now, "hourly": hourly, "daily": daily}


def openmeteo_air(lat: float, lon: float) -> dict:
    url = _build_url(OM_AIR, {"latitude": lat, "longitude": lon, "timezone": "Asia/Seoul", "past_days": 1,
                              "forecast_days": 3, "current": "pm10,pm2_5", "hourly": "pm10,pm2_5"})
    d = _http_json(url)
    h = d.get("hourly") or {}
    hourly = []
    now = now_kst()
    for i, t in enumerate(h.get("time") or []):
        pm10 = (h.get("pm10") or [None])[i] if i < len(h.get("pm10") or []) else None
        pm25 = (h.get("pm2_5") or [None])[i] if i < len(h.get("pm2_5") or []) else None
        tt = t.replace("T", " ")
        kind = "model" if tt <= now.strftime("%Y-%m-%d %H:%M") else "forecast"
        hourly.append({"time": tt, "pm10": pm10, "pm25": pm25, "kind": kind})
    cur = d.get("current") or {}
    return {"now": {"time": (cur.get("time") or "").replace("T", " "), "pm10": cur.get("pm10"),
                    "pm25": cur.get("pm2_5")}, "hourly": hourly}


# ====================================================================== 통합 서비스


def grade_of(metric: str, v) -> int | None:
    if v is None:
        return None
    cuts = (15, 35, 75) if metric == "pm25" else (30, 80, 150)
    for i, c in enumerate(cuts):
        if v <= c:
            return i + 1
    return 4


class OutdoorService:
    TTL = 600          # 10분
    FORECAST_TTL = 3600

    def __init__(self, store):
        self.store = store
        self._cache: dict[str, tuple[float, object]] = {}
        self._lock = threading.Lock()
        self._fetch_lock = threading.Lock()

    def _cached(self, name, ttl, fn, force=False):
        with self._lock:
            hit = self._cache.get(name)
        if hit and not force and time.time() - hit[0] < ttl:
            return hit[1]
        val = fn()
        with self._lock:
            self._cache[name] = (time.time(), val)
        return val

    def clear(self):
        with self._lock:
            self._cache.clear()

    def get(self, force: bool = False) -> dict:
        with self._fetch_lock:
            return self._get(force)

    def _get(self, force):
        cfg = self.store.cfg
        st = cfg.get("settings") or {}
        key = (cfg.get("secrets") or {}).get("apiKey") or ""
        loc = st.get("location") or {}
        lat, lon = loc.get("lat"), loc.get("lon")
        nx, ny = loc.get("nx"), loc.get("ny")
        if (nx is None or ny is None) and lat is not None and lon is not None:
            nx, ny = latlon_to_grid(float(lat), float(lon))
        station = (st.get("station") or "").strip()
        region = st.get("forecastRegion") or SIDO_TO_REGION.get(st.get("sido") or "", "")
        out = {"fetchedAt": now_kst().strftime("%Y-%m-%d %H:%M"), "source": {}, "weather": None, "air": None,
               "errors": [], "notes": [], "config": {"hasKey": bool(key), "hasLocation": nx is not None,
                                                      "station": station, "region": region}}
        use_om = st.get("useOpenMeteo", True) and lat is not None and lon is not None

        # ---- 날씨
        weather = None
        if key and nx is not None:
            try:
                fc = self._cached(f"vil:{nx},{ny}", self.TTL * 3, lambda: kma_vilage(key, nx, ny), force)
                weather = {"now": None, "hourly": fc["hourly"], "daily": fc["daily"], "base": fc["base"]}
                out["source"]["weather"] = f"기상청 단기예보 (격자 {nx},{ny})"
            except ApiError as e:
                out["errors"].append(f"기상청 단기예보: {e}")
            try:
                now = self._cached(f"ncst:{nx},{ny}", self.TTL, lambda: kma_ncst(key, nx, ny), force)
                if weather is None:
                    weather = {"now": now, "hourly": [], "daily": []}
                    out["source"]["weather"] = f"기상청 초단기실황 (격자 {nx},{ny})"
                else:
                    weather["now"] = now
            except ApiError as e:
                out["errors"].append(f"기상청 초단기실황: {e}")
            if weather and weather.get("now") and weather.get("hourly"):
                hh = weather["now"]["time"][:13]
                for h in weather["hourly"]:
                    if h["time"][:13] >= hh:
                        weather["now"].setdefault("sky", h.get("sky"))
                        weather["now"].setdefault("pop", h.get("pop"))
                        break
        if weather is None and use_om:
            try:
                weather = self._cached(f"omw:{lat},{lon}", self.TTL, lambda: openmeteo_weather(lat, lon), force)
                out["source"]["weather"] = "Open-Meteo 예측(임시 · 기상청 키 등록 전)"
            except ApiError as e:
                out["errors"].append(f"Open-Meteo 날씨: {e}")
        out["weather"] = weather

        # ---- 대기질
        air = None
        if key and station:
            try:
                rows = self._cached(f"air:{station}", self.TTL, lambda: airkorea_station(key, station, "DAILY"), force)
                valid = [r for r in rows if r["pm10"] is not None or r["pm25"] is not None]
                last = valid[-1] if valid else rows[-1]
                air = {"station": station, "now": {k: last[k] for k in ("time", "pm10", "pm25", "grade10", "grade25",
                                                                        "flag10", "flag25")},
                       "hourly": [{"time": r["time"], "pm10": r["pm10"], "pm25": r["pm25"], "kind": "measured"}
                                  for r in rows],
                       "forecast": []}
                out["source"]["air"] = f"에어코리아 실측 ({station} 측정소)"
                self.store.upsert_outdoor(((r["dt"], r["pm10"], r["pm25"]) for r in rows), "airkorea", station)
            except ApiError as e:
                out["errors"].append(f"에어코리아 실시간: {e}")
            if region:
                try:
                    fc = self._cached(f"airfc:{region}", self.FORECAST_TTL, lambda: airkorea_forecast(key, region), force)
                    if air is None:
                        air = {"station": station, "now": None, "hourly": [], "forecast": fc}
                    else:
                        air["forecast"] = fc
                    out["source"]["airForecast"] = f"에어코리아 대기질 예보 ({region})"
                except ApiError as e:
                    out["errors"].append(f"에어코리아 예보: {e}")
        if use_om and (air is None or not air.get("hourly")):
            try:
                om = self._cached(f"oma:{lat},{lon}", self.TTL, lambda: openmeteo_air(lat, lon), force)
                if air is None:
                    air = {"station": "", "now": om["now"], "hourly": om["hourly"], "forecast": []}
                else:
                    air["now"] = air.get("now") or om["now"]
                    air["hourly"] = om["hourly"]
                out["source"]["air"] = "Open-Meteo CAMS 예측(임시 · 에어코리아 키·측정소 등록 전)"
                out["notes"].append("대기질 예측: Copernicus CAMS (Open-Meteo 제공) - 실측이 아닌 모델 값입니다.")
            except ApiError as e:
                out["errors"].append(f"Open-Meteo 대기질: {e}")
        elif use_om and air and air.get("hourly"):
            # 실측은 에어코리아, 앞으로의 시간별 추정은 CAMS 예측으로 보충
            try:
                om = self._cached(f"oma:{lat},{lon}", self.TTL, lambda: openmeteo_air(lat, lon), force)
                last_t = air["hourly"][-1]["time"]
                air["hourly"] += [h for h in om["hourly"] if h["time"] > last_t and h["kind"] == "forecast"]
                out["notes"].append("앞으로의 시간별 대기질은 CAMS 예측(Open-Meteo)으로 보충했습니다.")
            except ApiError:
                pass
        if air and air.get("now"):
            n = air["now"]
            n.setdefault("grade10", grade_of("pm10", n.get("pm10")))
            n.setdefault("grade25", grade_of("pm25", n.get("pm25")))
            if n.get("grade10") is None:
                n["grade10"] = grade_of("pm10", n.get("pm10"))
            if n.get("grade25") is None:
                n["grade25"] = grade_of("pm25", n.get("pm25"))
        out["air"] = air
        if not key:
            out["notes"].append("공공데이터포털 인증키를 [설정]에 넣으면 기상청·에어코리아 공식 자료로 바뀝니다.")
        if nx is None:
            out["notes"].append("[설정]에서 학교 위치(위도·경도)를 입력해야 날씨를 불러올 수 있습니다.")
        return out

    # ---------------------------------------------------------- 설정 화면용
    def test_connection(self) -> dict:
        cfg = self.store.cfg
        st = cfg.get("settings") or {}
        key = (cfg.get("secrets") or {}).get("apiKey") or ""
        loc = st.get("location") or {}
        res = {"kma": None, "air": None, "forecast": None}
        if not key:
            return {"error": "인증키가 없습니다."}
        nx, ny = loc.get("nx"), loc.get("ny")
        if nx is None and loc.get("lat") is not None:
            nx, ny = latlon_to_grid(float(loc["lat"]), float(loc["lon"]))
        if nx is not None:
            try:
                n = kma_ncst(key, nx, ny)
                res["kma"] = {"ok": True, "msg": f"기상청 연결 성공: 현재 {n.get('temp')}℃ (격자 {nx},{ny})"}
            except ApiError as e:
                res["kma"] = {"ok": False, "msg": f"기상청: {e}"}
        else:
            res["kma"] = {"ok": False, "msg": "학교 위치를 먼저 입력하세요."}
        station = (st.get("station") or "").strip()
        if station:
            try:
                rows = airkorea_station(key, station, "DAILY")
                last = rows[-1]
                res["air"] = {"ok": True, "msg": f"에어코리아 연결 성공: {station} PM2.5 {last['pm25']} ㎍/㎥ ({last['time']})"}
            except ApiError as e:
                res["air"] = {"ok": False, "msg": f"에어코리아: {e}"}
        else:
            res["air"] = {"ok": False, "msg": "측정소를 먼저 선택하세요."}
        region = st.get("forecastRegion") or SIDO_TO_REGION.get(st.get("sido") or "", "")
        if region:
            try:
                fc = airkorea_forecast(key, region)
                res["forecast"] = {"ok": True, "msg": f"대기질 예보 연결 성공 ({region}, {len(fc)}일)"}
            except ApiError as e:
                res["forecast"] = {"ok": False, "msg": f"대기질 예보: {e}"}
        self.clear()
        return res

    def stations(self, sido: str) -> list[str]:
        key = (self.store.cfg.get("secrets") or {}).get("apiKey") or ""
        if not key:
            raise ApiError("인증키를 먼저 저장하세요.")
        return self._cached(f"st:{sido}", 86400, lambda: airkorea_stations_in(key, sido))

    def sync_history(self, term: str = "3MONTH") -> dict:
        cfg = self.store.cfg
        key = (cfg.get("secrets") or {}).get("apiKey") or ""
        station = ((cfg.get("settings") or {}).get("station") or "").strip()
        if not key or not station:
            raise ApiError("인증키와 측정소를 먼저 설정하세요.")
        rows = airkorea_station(key, station, term)
        n = self.store.upsert_outdoor(((r["dt"], r["pm10"], r["pm25"]) for r in rows), "airkorea", station)
        return {"stored": n, "from": rows[0]["time"], "to": rows[-1]["time"], "station": station}
