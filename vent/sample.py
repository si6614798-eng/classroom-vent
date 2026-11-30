"""예시(가상) 데이터 생성기 – 앱 사용법을 익히기 위한 것. 실제 학교 데이터가 아닙니다.

간단한 실내 물질수지 모형(외부 유입 + 학생 활동 발생 + 공기청정기·침착 제거 + 가끔 창문 환기)으로
학급별 5분 간격 PM1/PM2.5/PM10 값을 만듭니다.
"""
from __future__ import annotations

import math
import random
from datetime import date, datetime, timedelta

from .model import build_slots, effective_day
from .store import DEFAULT_BELL
from .util import hm_to_min

SAMPLE_CLASSES = [f"{g}-{c}" for g in (1, 2, 3) for c in (1, 2, 3, 4)]

SUBJECTS = {
    1: {"국어": 4, "수학": 4, "영어": 4, "통합사회": 3, "통합과학": 3, "한국사": 3, "과학탐구실험": 2, "체육": 2,
        "음악": 2, "정보": 2, "기술·가정": 2, "진로": 1},
    2: {"문학": 4, "수학Ⅰ": 4, "영어Ⅰ": 4, "생활과 윤리": 3, "화학Ⅰ": 3, "생명과학Ⅰ": 3, "체육": 2, "음악": 2,
        "정보": 2, "한문": 2, "진로": 1, "일본어": 1},
    3: {"독서": 4, "확률과 통계": 4, "영어독해와 작문": 4, "사회·문화": 3, "지구과학Ⅰ": 3, "언어와 매체": 3,
        "체육": 2, "미술": 2, "미적분": 3, "진로": 1, "물리학Ⅰ": 1},
}
# 교실 안에서 먼지를 더 일으키는 활동(가상)
INCLASS_EXTRA = {"창체": (1.5, 4.0, 18.0), "기술·가정": (1.0, 3.0, 14.0), "진로": (0.4, 1.2, 5.0)}


def make_timetable(rng: random.Random) -> dict:
    tt = {}
    for cls in SAMPLE_CLASSES:
        g = int(cls[0])
        pool = []
        for s, n in SUBJECTS[g].items():
            pool += [s] * n
        rng.shuffle(pool)
        grid = {str(d): [""] * 7 for d in range(1, 6)}
        fixed = {(3, 7): "창체", (5, 6): "창체", (5, 7): "창체"}
        for (d, p), s in fixed.items():
            grid[str(d)][p - 1] = s
        cells = [(d, p) for d in range(1, 6) for p in range(1, 8) if (d, p) not in fixed]
        # 같은 날 같은 과목이 몰리지 않도록 몇 번 섞어 봄
        best, best_score = None, 1e9
        for _ in range(60):
            rng.shuffle(pool)
            score = 0
            per_day = {}
            for (d, p), s in zip(cells, pool):
                per_day.setdefault((d, s), 0)
                per_day[(d, s)] += 1
            score = sum(v - 1 for v in per_day.values() if v > 1)
            if score < best_score:
                best, best_score = list(pool), score
            if score == 0:
                break
        for (d, p), s in zip(cells, best):
            grid[str(d)][p - 1] = s
        tt[cls] = grid
    return tt


def _weekdays(d0: date, d1: date):
    d = d0
    while d <= d1:
        if d.weekday() < 5:
            yield d
        d += timedelta(days=1)


def generate(cfg: dict, end_day: date, n_days: int = 20, seed: int = 7):
    """(timetable, events, overrides, measurements[(cls, dt, pm1, pm25, pm10)], outdoor[(dt, pm10, pm25)])"""
    rng = random.Random(seed)
    tt = make_timetable(rng)
    days = []
    d = end_day
    while len(days) < n_days:
        if d.weekday() < 5:
            days.append(d)
        d -= timedelta(days=1)
    days.sort()
    ev_day = days[len(days) // 2]
    events = [{"id": "sample-ev1", "date": ev_day.isoformat(), "periods": [5, 6, 7], "classes": ["1학년"],
               "name": "학년 체육대회", "kind": "outdoor", "sample": True}]
    sw_day = days[min(3, len(days) - 1)]
    wd = str(sw_day.isoweekday())
    a, b = tt["2-1"][wd][1], tt["2-1"][wd][4]
    overrides = [
        {"id": "sample-ov1", "date": sw_day.isoformat(), "class": "2-1", "period": 2, "subject": b,
         "type": "swap", "note": "교환수업(예시)", "pair": "sample-ov2", "sample": True},
        {"id": "sample-ov2", "date": sw_day.isoformat(), "class": "2-1", "period": 5, "subject": a,
         "type": "swap", "note": "교환수업(예시)", "pair": "sample-ov1", "sample": True},
    ]
    cfg2 = dict(cfg)
    cfg2["timetable"] = tt
    cfg2["events"] = events
    cfg2["overrides"] = overrides
    slots = build_slots(DEFAULT_BELL)
    t_start, t_end = hm_to_min("07:50"), hm_to_min("17:10")

    # 학급 특성
    cls_par = {c: {"f": rng.uniform(0.8, 1.3), "inf": rng.uniform(0.45, 0.85), "rem": rng.uniform(0.7, 1.3)}
               for c in SAMPLE_CLASSES}
    meas, outdoor = [], []
    for day in days:
        base25 = math.exp(rng.gauss(math.log(17), 0.5))
        ratio10 = rng.uniform(1.6, 2.2)
        # 외부 시간별
        out_h = {}
        ar = 0.0
        for h in range(0, 24):
            ar = 0.7 * ar + rng.gauss(0, 0.08)
            diurnal = 1 + 0.18 * math.cos((h - 9) / 24 * 2 * math.pi)
            pm25 = max(2.0, base25 * diurnal * (1 + ar))
            out_h[h] = (pm25 * ratio10, pm25)
        for h in range(1, 25):
            dt = datetime(day.year, day.month, day.day) + timedelta(hours=h)
            pm10, pm25 = out_h[h - 1]
            outdoor.append((dt, round(pm10, 1), round(pm25, 1)))
        for cls in SAMPLE_CLASSES:
            par = cls_par[cls]
            eff = effective_day(cfg2, cls, day.isoformat(), 7)
            # 오늘 창문을 연 쉬는 시간(습관적으로 무작위)
            vent_breaks = {s["key"] for s in slots if s["kind"] in ("break", "lunch") and rng.random() < 0.25}
            C = [None, None, None]
            ret_boost_until = -1
            out = []
            for m in range(t_start, t_end + 1):
                hr = min(23, m // 60)
                o10, o25 = out_h[hr]
                O = (o25 * 0.75, o25, o10)
                slot = next((s for s in slots if s["start"] <= m < s["end"]), None)
                occ, src = 0.0, (0.0, 0.0, 0.0)
                vent = 0.0
                if slot is None:
                    src = (0.0, 0.0, 0.0)
                elif slot["kind"] == "period":
                    e = eff[slot["no"] - 1]
                    if e["place"] == "class":
                        occ = 1
                        base = (1.5, 4.0, 18.0)
                        extra = INCLASS_EXTRA.get(e["subject"], (0, 0, 0))
                        src = tuple(base[i] + extra[i] for i in range(3))
                        if m <= ret_boost_until:
                            src = (src[0] + 2.0, src[1] + 6, src[2] + 30)
                else:
                    kind = slot["kind"]
                    src = {"morning": (1.5, 4.0, 22.0), "break": (2.5, 7.0, 40.0), "lunch": (3.0, 9.0, 50.0),
                           "after": (4.0, 14.0, 85.0)}[kind]
                    prev = eff[slot["after"] - 1] if slot.get("after", 0) >= 1 else None
                    if prev and prev["place"] == "outdoor":
                        src = (src[0] + 4, src[1] + 12, src[2] + 65)
                        ret_boost_until = slot["end"] + 20
                    if slot["key"] in vent_breaks:
                        vent = 6.0
                    if kind == "after" and m > slot["start"] + 25:
                        src = (0.5, 1.5, 6.0)
                lam_rem = par["rem"]
                for i in range(3):
                    rem = lam_rem * (1.3 if i == 2 else 1.0)
                    inf = par["inf"]
                    S = src[i] * par["f"] * (rem + inf)
                    if C[i] is None:
                        C[i] = (inf * O[i]) / (rem + inf)
                    dCdt = S - (rem + inf + vent) * C[i] + (inf + vent) * O[i]
                    C[i] = max(0.5, C[i] + dCdt / 60.0)
                if m % 5 == 0:
                    noise = [rng.gauss(0, 0.06) for _ in range(3)]
                    pm1 = C[0] * (1 + noise[0]) + rng.gauss(0, 0.4)
                    pm25 = max(pm1, C[1] * (1 + noise[1]) + rng.gauss(0, 0.6))
                    pm10 = max(pm25, C[2] * (1 + noise[2]) + rng.gauss(0, 1.5))
                    dt = datetime(day.year, day.month, day.day) + timedelta(minutes=m)
                    out.append((cls, dt, round(max(0, pm1)), round(max(0, pm25)), round(max(0, pm10))))
                _ = occ
            meas.extend(out)
    return tt, events, overrides, meas, outdoor
