"""시간표 × 실내 미세먼지 분석 모델.

1) 측정값을 날짜별 일과표(교시·쉬는시간)에 맞춰 '시간 칸(slot)' 단위로 요약
2) 가법 모형 적합 (학급·날짜 수준 + 시간칸 효과 + 수업 중 효과 + 직후 쉬는시간 효과 + 다음 수업 효과)
   y = μ[학급,날짜] + α[시간칸] + β[현재 과목] + γ[직전 과목→쉬는시간] + δ[직전 과목→다음 교시]
   (관측 수가 적은 과목은 0 쪽으로 줄여 잡음에 휘둘리지 않게 함)
3) 날짜 수준 μ 를 외부(에어코리아) 농도에 회귀 → 내일·다음 주 예측에 외부 예보 반영
"""
from __future__ import annotations

import math
import re
from bisect import bisect_right
from collections import defaultdict
from datetime import date, datetime

from .store import DEFAULT_SUBJECT_PLACES
from .util import class_sort_key, hm_to_min, median

METRICS = ("pm1", "pm25", "pm10")
EVENT_KIND_LABEL = {"outdoor": "실외 행사", "away": "강당·이동 행사", "indoor": "교실 내 행사", "none": "수업 없음"}
EVENT_KIND_PLACE = {"outdoor": "outdoor", "away": "away", "indoor": "class", "none": "none"}
NO_CLASS = "(수업 없음)"

K_ALPHA = 2.0   # 시간칸 효과 축소 강도
K_SUBJ = 4.0    # 과목 효과 축소 강도
MIN_DAY_COVERAGE = 0.5


# ====================================================================== 일과표


def bell_for_date(cfg: dict, day: str) -> dict:
    name = (cfg.get("dayBell") or {}).get(day)
    presets = cfg.get("bellPresets") or {}
    if name and name in presets:
        return presets[name]
    return cfg.get("bell") or {}


def build_slots(bell: dict) -> list[dict]:
    periods = []
    for p in bell.get("periods") or []:
        try:
            s, e = hm_to_min(p["start"]), hm_to_min(p["end"])
        except (KeyError, ValueError):
            continue
        if e > s:
            periods.append((s, e))
    periods.sort()
    if not periods:
        return []
    try:
        day_start = hm_to_min(bell.get("dayStart") or "08:00")
    except ValueError:
        day_start = periods[0][0] - 30
    try:
        day_end = hm_to_min(bell.get("dayEnd") or "17:00")
    except ValueError:
        day_end = periods[-1][1] + 30
    slots = []
    if periods[0][0] > day_start:
        slots.append({"key": "B0", "kind": "morning", "start": day_start, "end": periods[0][0], "after": 0})
    for i, (s, e) in enumerate(periods, 1):
        slots.append({"key": f"P{i}", "kind": "period", "no": i, "start": s, "end": e})
        if i < len(periods):
            ns = periods[i][0]
            if ns > e:
                slots.append({"key": f"B{i}", "kind": "lunch" if ns - e >= 30 else "break",
                              "start": e, "end": ns, "after": i})
        elif day_end > e:
            slots.append({"key": f"B{i}", "kind": "after", "start": e, "end": day_end, "after": i})
    return slots


# ====================================================================== 날짜별 실제 시간표


def subject_place(cfg: dict, subject: str) -> str:
    if not subject:
        return "none"
    subj_cfg = (cfg.get("subjects") or {}).get(subject) or {}
    if subj_cfg.get("place"):
        return subj_cfg["place"]
    if subject in DEFAULT_SUBJECT_PLACES:
        return DEFAULT_SUBJECT_PLACES[subject]
    for k, v in DEFAULT_SUBJECT_PLACES.items():
        if subject.startswith(k) and len(subject) <= len(k) + 3:
            return v
    return "class"


def event_applies(ev: dict, cls: str) -> bool:
    targets = ev.get("classes") or ["*"]
    for t in targets:
        if t == "*" or t == cls:
            return True
        m = re.match(r"^(\d)\s*(?:학년|-\*|G)$", str(t))
        if m and cls.startswith(m.group(1) + "-"):
            return True
    return False


def effective_day(cfg: dict, cls: str, day: str, nperiods: int) -> list[dict]:
    try:
        wd = date.fromisoformat(day).isoweekday()
    except ValueError:
        wd = 0
    base = ((cfg.get("timetable") or {}).get(cls) or {}).get(str(wd)) or []
    out = []
    for p in range(1, nperiods + 1):
        subj = base[p - 1] if p - 1 < len(base) else ""
        out.append({"p": p, "subject": subj or "", "src": "base"})
    for ev in cfg.get("events") or []:
        if ev.get("date") != day or not event_applies(ev, cls):
            continue
        for p in ev.get("periods") or []:
            if 1 <= int(p) <= nperiods:
                out[int(p) - 1] = {"p": int(p), "subject": ev.get("name") or "행사", "src": "event",
                                   "eventKind": ev.get("kind") or "indoor", "eventId": ev.get("id")}
    for ov in cfg.get("overrides") or []:
        if ov.get("date") == day and ov.get("class") == cls:
            p = int(ov.get("period") or 0)
            if 1 <= p <= nperiods:
                out[p - 1] = {"p": p, "subject": ov.get("subject") or "", "src": "override",
                              "note": ov.get("note") or "", "ovId": ov.get("id")}
    for e in out:
        if e["src"] == "event":
            e["place"] = EVENT_KIND_PLACE.get(e.get("eventKind"), "class")
            e["key"] = "[행사] " + EVENT_KIND_LABEL.get(e.get("eventKind"), "행사")
        else:
            e["place"] = subject_place(cfg, e["subject"])
            e["key"] = e["subject"] or NO_CLASS
    return out


# ====================================================================== 요약


def _resample(pts: list[tuple], day_start: int, day_end: int) -> list[tuple]:
    """측정 간격이 10분보다 길면 5분 간격으로 선형 보간(쉬는시간 칸을 채우기 위해)."""
    inner = [p for p in pts if day_start - 90 <= p[0] <= day_end + 90]
    if len(inner) < 3:
        return pts
    gaps = [b[0] - a[0] for a, b in zip(inner, inner[1:]) if b[0] > a[0]]
    med = median(gaps) or 0
    if med <= 10:
        return pts
    max_gap = max(2.5 * med, 75)
    out = []
    for a, b in zip(inner, inner[1:]):
        out.append(a)
        gap = b[0] - a[0]
        if gap <= 5 or gap > max_gap:
            continue
        t = a[0] + 5
        while t < b[0] - 0.5:
            fr = (t - a[0]) / gap
            vals = []
            for k in range(1, 4):
                va, vb = a[k], b[k]
                vals.append(va + (vb - va) * fr if va is not None and vb is not None else None)
            out.append((t, *vals))
            t += 5
    out.append(inner[-1])
    return out


def summarize_class(cfg: dict, rows: list[tuple], slot_cache: dict) -> dict:
    """rows: [(ts, pm1, pm25, pm10)] → {day: {slotKey: {'n', 'mean':[..], 'max':[..], 'first':[..], 'last':[..]}}}"""
    by_day: dict[str, list] = defaultdict(list)
    for ts, a, b, c in rows:
        try:
            mins = int(ts[11:13]) * 60 + int(ts[14:16]) + int(ts[17:19] or 0) / 60
        except (ValueError, IndexError):
            continue
        by_day[ts[:10]].append((mins, a, b, c))
    out = {}
    for day, pts in by_day.items():
        bell = bell_for_date(cfg, day)
        bkey = id(bell)
        slots = slot_cache.get(bkey)
        if slots is None:
            slots = slot_cache[bkey] = build_slots(bell)
        if not slots:
            continue
        pts = _resample(pts, slots[0]["start"], slots[-1]["end"])
        starts = [s["start"] for s in slots]
        acc: dict[str, list] = {}
        for t, *vals in pts:
            i = bisect_right(starts, t) - 1
            if i < 0 or t >= slots[i]["end"]:
                continue
            acc.setdefault(slots[i]["key"], []).append(vals)
        day_out = {}
        for key, lst in acc.items():
            rec = {"n": len(lst), "mean": [], "max": [], "first": [], "last": []}
            for k in range(3):
                vs = [v[k] for v in lst if v[k] is not None]
                if vs:
                    rec["mean"].append(round(sum(vs) / len(vs), 2))
                    rec["max"].append(round(max(vs), 1))
                    rec["first"].append(round(vs[0], 1))
                    rec["last"].append(round(vs[-1], 1))
                else:
                    rec["mean"].append(None)
                    rec["max"].append(None)
                    rec["first"].append(None)
                    rec["last"].append(None)
            day_out[key] = rec
        out[day] = day_out
    return out


def compute_summaries(store, cfg: dict) -> dict:
    slot_cache: dict = {}
    res = {}
    for cls in store.class_list():
        res[cls] = summarize_class(cfg, store.class_rows(cls), slot_cache)
    return res


def outdoor_daily_means(store, days: list[str]) -> dict:
    """학교 시간(08~17시) 외부 평균 {day: {'pm25','pm10'}}"""
    if not days:
        return {}
    rng = store.outdoor_range(min(days), max(days))
    acc: dict[str, dict] = defaultdict(lambda: {"pm25": [], "pm10": []})
    for ts, v in rng.items():
        try:
            h = int(ts[11:13])
        except ValueError:
            continue
        if 9 <= h <= 17:  # 08~17시 구간의 끝 시각 기준
            for k in ("pm25", "pm10"):
                if v.get(k) is not None:
                    acc[ts[:10]][k].append(v[k])
    out = {}
    for d, kv in acc.items():
        rec = {k: (sum(vs) / len(vs) if len(vs) >= 4 else None) for k, vs in kv.items()}
        if rec["pm25"] is not None or rec["pm10"] is not None:
            out[d] = rec
    return out


# ====================================================================== 모형 적합


def prior_model() -> dict:
    """측정 데이터가 없을 때 쓰는 '일반적인 교실' 가정값 (화면에 '가정값'이라고 표시)."""
    return {
        "isPrior": True,
        "metrics": list(METRICS),
        "classLevel": {},
        "globalLevel": [10.0, 14.0, 28.0],
        "outdoorSlope": [0.25, 0.3, 0.25],
        "outdoorMean": [13.0, 18.0, 35.0],
        "outdoorR": [None, None, None],
        "alphaByKind": {"morning": [0.5, 1.0, 6.0], "period": [0.0, 0.0, -2.0], "break": [1.0, 2.0, 8.0],
                        "lunch": [1.5, 3.0, 14.0], "after": [2.0, 5.0, 25.0]},
        "alpha": {},
        "beta": {}, "aft": {}, "nxt": {},
        "placeEffects": {
            "cur": {"away": [-2.0, -3.0, -8.0], "outdoor": [-2.0, -3.0, -8.0], "none": [-2.0, -3.0, -10.0]},
            "aft": {"outdoor": [1.0, 4.0, 15.0], "away": [0.5, 1.0, 5.0]},
            "nxt": {"outdoor": [0.5, 2.0, 7.0]},
        },
        "tau": [40.0, 40.0, 30.0],
        "pm1Ratio": 0.72,
        "resid": [3.0, 4.0, 10.0],
        "counts": {},
    }


def fit(summaries: dict, cfg: dict, outdoor_daily: dict | None = None) -> dict:
    outdoor_daily = outdoor_daily or {}
    slot_cache: dict = {}
    recs = []           # (cd, slotKey, kind, cur, aft, nxt, ys(3), mid)
    cd_index: dict[tuple, int] = {}
    day_info = {}
    for cls, days in summaries.items():
        for day, slots_data in days.items():
            bell = bell_for_date(cfg, day)
            slots = slot_cache.get(id(bell))
            if slots is None:
                slots = slot_cache[id(bell)] = build_slots(bell)
            nper = sum(1 for s in slots if s["kind"] == "period")
            eff = effective_day(cfg, cls, day, nper)
            if not any(e["subject"] for e in eff):
                continue  # 주말·휴일
            covered = sum(1 for s in slots if s["key"] in slots_data)
            if not slots or covered < MIN_DAY_COVERAGE * len(slots):
                continue
            cd = cd_index.setdefault((cls, day), len(cd_index))
            day_info[cd] = (cls, day)
            for s in slots:
                rec = slots_data.get(s["key"])
                if not rec:
                    continue
                cur = aft = nxt = None
                if s["kind"] == "period":
                    e = eff[s["no"] - 1]
                    cur = e["key"]
                    if s["no"] >= 2:
                        nxt = eff[s["no"] - 2]["key"]
                elif s.get("after", 0) >= 1:
                    aft = eff[s["after"] - 1]["key"]
                recs.append((cd, s["key"], s["kind"], cur, aft, nxt, rec["mean"], (s["start"] + s["end"]) / 2))
    if not recs:
        m = prior_model()
        m["note"] = "분석할 측정 데이터가 아직 없어 일반적인 교실 가정값을 사용합니다."
        return m

    result = {"isPrior": False, "metrics": list(METRICS), "classLevel": {}, "globalLevel": [None] * 3,
              "outdoorSlope": [0.0] * 3, "outdoorMean": [None] * 3, "outdoorR": [None] * 3, "outdoorDays": 0,
              "alpha": {}, "alphaByKind": {}, "beta": {}, "aft": {}, "nxt": {}, "tau": [40.0] * 3,
              "resid": [None] * 3, "r2": [None] * 3, "counts": {}, "pm1Ratio": None}

    # 과목별 관측 수
    cnt_cur, cnt_aft, cnt_nxt, cnt_slot = defaultdict(int), defaultdict(int), defaultdict(int), defaultdict(int)
    for r in recs:
        if r[3]:
            cnt_cur[r[3]] += 1
        if r[4]:
            cnt_aft[r[4]] += 1
        if r[5]:
            cnt_nxt[r[5]] += 1
        cnt_slot[r[1]] += 1
    result["counts"] = {"cur": dict(cnt_cur), "aft": dict(cnt_aft), "nxt": dict(cnt_nxt), "slot": dict(cnt_slot),
                        "classDays": len(cd_index), "records": len(recs)}

    # PM1/PM2.5 비율
    ratios = [r[6][0] / r[6][1] for r in recs if r[6][0] is not None and r[6][1] and r[6][1] > 3]
    pr = median(ratios)
    result["pm1Ratio"] = round(min(0.98, max(0.5, pr)), 3) if pr else 0.75

    for k in range(3):
        R = [r for r in recs if r[6][k] is not None]
        if len(R) < 10:
            continue
        mu: dict[int, float] = {}
        tmp = defaultdict(list)
        for r in R:
            tmp[r[0]].append(r[6][k])
        for cd, vs in tmp.items():
            mu[cd] = sum(vs) / len(vs)
        alpha = defaultdict(float)
        beta = defaultdict(float)
        aft = defaultdict(float)
        nxt = defaultdict(float)
        for _it in range(30):
            acc = defaultdict(lambda: [0.0, 0])
            for r in R:
                v = r[6][k] - mu[r[0]] - (beta[r[3]] if r[3] else 0) - (aft[r[4]] if r[4] else 0) - (nxt[r[5]] if r[5] else 0)
                a = acc[r[1]]
                a[0] += v
                a[1] += 1
            for key, (sm, n) in acc.items():
                alpha[key] = sm / (n + K_ALPHA)
            for fam, idx, store_ in (("cur", 3, beta), ("aft", 4, aft), ("nxt", 5, nxt)):
                acc = defaultdict(lambda: [0.0, 0])
                for r in R:
                    s = r[idx]
                    if not s:
                        continue
                    v = r[6][k] - mu[r[0]] - alpha[r[1]]
                    if idx != 3 and r[3]:
                        v -= beta[r[3]]
                    if idx != 4 and r[4]:
                        v -= aft[r[4]]
                    if idx != 5 and r[5]:
                        v -= nxt[r[5]]
                    a = acc[s]
                    a[0] += v
                    a[1] += 1
                for s, (sm, n) in acc.items():
                    store_[s] = sm / (n + K_SUBJ)
            acc = defaultdict(lambda: [0.0, 0])
            for r in R:
                v = r[6][k] - alpha[r[1]] - (beta[r[3]] if r[3] else 0) - (aft[r[4]] if r[4] else 0) - (nxt[r[5]] if r[5] else 0)
                a = acc[r[0]]
                a[0] += v
                a[1] += 1
            for cd, (sm, n) in acc.items():
                mu[cd] = sm / n
        # 잔차·지속시간
        resid_by_cd = defaultdict(list)
        sse = 0.0
        ys = []
        for r in R:
            pred = mu[r[0]] + alpha[r[1]] + (beta[r[3]] if r[3] else 0) + (aft[r[4]] if r[4] else 0) + (nxt[r[5]] if r[5] else 0)
            e = r[6][k] - pred
            sse += e * e
            ys.append(r[6][k])
            resid_by_cd[r[0]].append((r[7], e))
        n = len(R)
        my = sum(ys) / n
        var_y = sum((y - my) ** 2 for y in ys) / n
        result["resid"][k] = round(math.sqrt(sse / n), 2)
        result["r2"][k] = round(1 - (sse / n) / var_y, 3) if var_y > 0 else None
        pairs, dts = [], []
        for lst in resid_by_cd.values():
            lst.sort()
            for (t1, e1), (t2, e2) in zip(lst, lst[1:]):
                if 0 < t2 - t1 <= 90:
                    pairs.append((e1, e2))
                    dts.append(t2 - t1)
        tau = 40.0
        if len(pairs) >= 20:
            m1 = sum(p[0] for p in pairs) / len(pairs)
            m2 = sum(p[1] for p in pairs) / len(pairs)
            sxy = sum((p[0] - m1) * (p[1] - m2) for p in pairs)
            sxx = sum((p[0] - m1) ** 2 for p in pairs)
            syy = sum((p[1] - m2) ** 2 for p in pairs)
            if sxx > 0 and syy > 0:
                rho = sxy / math.sqrt(sxx * syy)
                dt = sum(dts) / len(dts)
                if 0.03 < rho < 0.98:
                    tau = -dt / math.log(rho)
                elif rho >= 0.98:
                    tau = 180.0
                else:
                    tau = 10.0
        result["tau"][k] = round(min(180.0, max(10.0, tau)), 1)

        # 외부 농도와의 관계 (학급 내 날짜 변동으로 기울기 추정)
        okey = "pm25" if k in (0, 1) else "pm10"
        conv = (result["pm1Ratio"] if k == 0 else 1.0)
        by_cls = defaultdict(list)
        for cd, m in mu.items():
            cls, day = day_info[cd]
            o = (outdoor_daily.get(day) or {}).get(okey)
            by_cls[cls].append((m, o * conv if o is not None else None))
        sxy = sxx = 0.0
        xs_all, ys_all = [], []
        for cls, lst in by_cls.items():
            pts = [(o, m) for m, o in lst if o is not None]
            if len(pts) < 2:
                continue
            mo = sum(p[0] for p in pts) / len(pts)
            mm = sum(p[1] for p in pts) / len(pts)
            for o, m in pts:
                sxy += (o - mo) * (m - mm)
                sxx += (o - mo) ** 2
                xs_all.append(o - mo)
                ys_all.append(m - mm)
        slope = 0.0
        if len(xs_all) >= 6 and sxx > 1.0:
            slope = min(1.2, max(0.0, sxy / sxx))
            syy = sum(y * y for y in ys_all)
            result["outdoorR"][k] = round(sxy / math.sqrt(sxx * syy), 3) if syy > 0 else None
            result["outdoorDays"] = max(result["outdoorDays"], len(xs_all))
        result["outdoorSlope"][k] = round(slope, 3)
        o_all = [o for lst in by_cls.values() for _, o in lst if o is not None]
        o_mean = sum(o_all) / len(o_all) if o_all else None
        result["outdoorMean"][k] = round(o_mean, 2) if o_mean is not None else None
        for cls, lst in by_cls.items():
            vals = []
            for m, o in lst:
                if slope and o is not None:
                    vals.append(m - slope * o)
                elif slope and o_mean is not None:
                    vals.append(m - slope * o_mean)
                else:
                    vals.append(m)
            result["classLevel"].setdefault(cls, [None, None, None])[k] = round(sum(vals) / len(vals), 2)
        lv = [v[k] for v in result["classLevel"].values() if v[k] is not None]
        result["globalLevel"][k] = round(sum(lv) / len(lv), 2) if lv else None
        for key, v in alpha.items():
            result["alpha"].setdefault(key, [None, None, None])[k] = round(v, 2)
        for fam, d in (("beta", beta), ("aft", aft), ("nxt", nxt)):
            for s, v in d.items():
                result[fam].setdefault(s, [None, None, None])[k] = round(v, 2)
    # 종류별 평균 시간칸 효과(일과표가 다른 날 예측용)
    kind_of = {}
    for r in recs:
        kind_of[r[1]] = r[2]
    kacc = defaultdict(lambda: [[0.0, 0] for _ in range(3)])
    for key, vals in result["alpha"].items():
        for k in range(3):
            if vals[k] is not None:
                kacc[kind_of.get(key, "period")][k][0] += vals[k]
                kacc[kind_of.get(key, "period")][k][1] += 1
    result["alphaByKind"] = {kind: [round(s / n, 2) if n else None for s, n in arr] for kind, arr in kacc.items()}
    # 장소(교실/이동/실외)별 평균 효과 – 처음 보는 과목·행사 예측용
    place_of_key = {}
    for cls, days in summaries.items():
        for day in days:
            nper = len((bell_for_date(cfg, day) or {}).get("periods") or [])
            for e in effective_day(cfg, cls, day, nper):
                place_of_key.setdefault(e["key"], e["place"])
    pe = {}
    for fam, cnt in (("beta", cnt_cur), ("aft", cnt_aft), ("nxt", cnt_nxt)):
        famkey = {"beta": "cur"}.get(fam, fam)
        acc = defaultdict(lambda: [[0.0, 0.0] for _ in range(3)])
        for s, vals in result[fam].items():
            pl = place_of_key.get(s, "class")
            w = cnt.get(s, 0)
            for k in range(3):
                if vals[k] is not None and w:
                    acc[pl][k][0] += vals[k] * w
                    acc[pl][k][1] += w
        pe[famkey] = {pl: [round(sm / w, 2) if w else None for sm, w in arr] for pl, arr in acc.items()}
    result["placeEffects"] = pe
    return result


# ====================================================================== 분석 화면용 통계


def analysis_stats(summaries: dict, cfg: dict, model: dict) -> dict:
    slot_cache: dict = {}
    heat = defaultdict(lambda: defaultdict(lambda: [[0.0, 0] for _ in range(3)]))
    slot_raw = defaultdict(lambda: [[0.0, 0] for _ in range(3)])
    subj_raw = defaultdict(lambda: [[0.0, 0] for _ in range(3)])
    subj_place = {}
    coverage = defaultdict(list)
    weekday_period = defaultdict(lambda: [[0.0, 0] for _ in range(3)])
    slot_meta = {}
    for cls, days in summaries.items():
        for day, sd in days.items():
            bell = bell_for_date(cfg, day)
            slots = slot_cache.get(id(bell))
            if slots is None:
                slots = slot_cache[id(bell)] = build_slots(bell)
            nper = sum(1 for s in slots if s["kind"] == "period")
            eff = effective_day(cfg, cls, day, nper)
            if not any(e["subject"] for e in eff):
                continue
            coverage[cls].append(day)
            wd = date.fromisoformat(day).isoweekday()
            for s in slots:
                slot_meta.setdefault(s["key"], {"kind": s["kind"], "start": s["start"], "end": s["end"]})
                rec = sd.get(s["key"])
                if not rec:
                    continue
                for k in range(3):
                    v = rec["mean"][k]
                    if v is None:
                        continue
                    h = heat[cls][s["key"]][k]
                    h[0] += v
                    h[1] += 1
                    a = slot_raw[s["key"]][k]
                    a[0] += v
                    a[1] += 1
                    if s["kind"] == "period":
                        e = eff[s["no"] - 1]
                        b = subj_raw[e["key"]][k]
                        b[0] += v
                        b[1] += 1
                        subj_place[e["key"]] = e["place"]
                        w = weekday_period[f"{wd}-{s['no']}"][k]
                        w[0] += v
                        w[1] += 1

    def avg(arr):
        return [round(s / n, 1) if n else None for s, n in arr]

    return {
        "heat": {cls: {key: avg(v) for key, v in slots.items()} for cls, slots in heat.items()},
        "slotRaw": {key: avg(v) for key, v in slot_raw.items()},
        "slotMeta": slot_meta,
        "subjectRaw": {key: {"mean": avg(v), "n": v[1][1] or v[2][1] or v[0][1], "place": subj_place.get(key)}
                       for key, v in subj_raw.items()},
        "weekdayPeriod": {key: avg(v) for key, v in weekday_period.items()},
        "coverage": {cls: sorted(days) for cls, days in sorted(coverage.items(), key=lambda x: class_sort_key(x[0]))},
    }


_ = datetime
