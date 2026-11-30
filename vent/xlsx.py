"""최소한의 .xlsx 읽기 도구 (외부 라이브러리 없이 zip + XML 직접 해석).

- 공유 문자열(윗주 rPh 제외), 인라인 문자열, 숫자, 논리값 처리
- 날짜 서식(한국어 엑셀의 동아시아 날짜 서식 포함)을 'YYYY-MM-DD HH:MM:SS' 문자열로 변환
- 병합된 셀은 왼쪽 위 값으로 채움(시간표 2시간 연강 등)
"""
from __future__ import annotations

import posixpath
import re
import zipfile
import xml.etree.ElementTree as ET
from datetime import timedelta

from .util import excel_serial_to_dt

NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
NS_R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
NS_PR = "{http://schemas.openxmlformats.org/package/2006/relationships}"

# 기본 제공 날짜/시간 서식 번호(14~22: 표준, 27~36·50~58: 동아시아 날짜, 45~47: 시간)
BUILTIN_DATE_IDS = set(range(14, 23)) | set(range(27, 37)) | set(range(45, 48)) | set(range(50, 59))
BUILTIN_TIME_ONLY = {18, 19, 20, 21, 45, 46, 47}
MAX_ROWS = 400_000
MAX_COLS = 300


def _col_index(ref: str) -> int:
    n = 0
    for ch in ref:
        if "A" <= ch <= "Z":
            n = n * 26 + (ord(ch) - 64)
        elif "a" <= ch <= "z":
            n = n * 26 + (ord(ch) - 96)
        else:
            break
    return n - 1


def _row_index(ref: str) -> int:
    m = re.search(r"(\d+)$", ref)
    return int(m.group(1)) - 1 if m else -1


def _is_date_format(code: str) -> tuple[bool, bool]:
    """(날짜/시간 서식인가, 시간만 있는 서식인가)"""
    if not code:
        return False, False
    c = re.sub(r'"[^"]*"', "", code)          # 따옴표 글자 제거
    c = re.sub(r"\\.", "", c)                 # 이스케이프 문자 제거
    elapsed = bool(re.search(r"\[(h+|m+|s+)\]", c, re.I))
    c = re.sub(r"\[[^\]]*\]", "", c)          # [Red], [$-412] 등 제거
    c = c.split(";")[0]
    if re.search(r"[0#?]", c) and not re.search(r"[ymdhs]", c, re.I):
        return False, False
    has_date = bool(re.search(r"[yd]", c, re.I)) or bool(re.search(r"(?<![hs:])m{3,}", c, re.I))
    has_time = bool(re.search(r"[hs]", c, re.I)) or elapsed
    if not (has_date or has_time):
        if re.search(r"m", c, re.I) and not re.search(r"[0#]", c):
            return True, False
        return False, False
    return True, (has_time and not has_date)


def _read_xml(zf: zipfile.ZipFile, name: str):
    try:
        with zf.open(name) as f:
            return ET.parse(f).getroot()
    except KeyError:
        return None


def _shared_strings(zf: zipfile.ZipFile) -> list[str]:
    root = _read_xml(zf, "xl/sharedStrings.xml")
    if root is None:
        return []
    out = []
    for si in root.findall(NS + "si"):
        parts = []
        for child in si:
            if child.tag == NS + "t":
                parts.append(child.text or "")
            elif child.tag == NS + "r":
                t = child.find(NS + "t")
                if t is not None:
                    parts.append(t.text or "")
            # rPh(윗주), phoneticPr 는 건너뜀
        out.append("".join(parts))
    return out


def _date_styles(zf: zipfile.ZipFile) -> tuple[set[int], set[int]]:
    root = _read_xml(zf, "xl/styles.xml")
    if root is None:
        return set(), set()
    custom = {}
    nf = root.find(NS + "numFmts")
    if nf is not None:
        for f in nf.findall(NS + "numFmt"):
            try:
                custom[int(f.get("numFmtId"))] = f.get("formatCode") or ""
            except (TypeError, ValueError):
                pass
    date_idx, time_only_idx = set(), set()
    xfs = root.find(NS + "cellXfs")
    if xfs is not None:
        for i, xf in enumerate(xfs.findall(NS + "xf")):
            try:
                fid = int(xf.get("numFmtId") or 0)
            except ValueError:
                fid = 0
            if fid in custom:
                is_d, t_only = _is_date_format(custom[fid])
            else:
                is_d, t_only = fid in BUILTIN_DATE_IDS, fid in BUILTIN_TIME_ONLY
            if is_d:
                date_idx.add(i)
                if t_only:
                    time_only_idx.add(i)
    return date_idx, time_only_idx


def _sheet_list(zf: zipfile.ZipFile):
    wb = _read_xml(zf, "xl/workbook.xml")
    if wb is None:
        raise ValueError("엑셀 통합 문서 구조(workbook.xml)를 찾을 수 없습니다.")
    date1904 = False
    pr = wb.find(NS + "workbookPr")
    if pr is not None and (pr.get("date1904") in ("1", "true")):
        date1904 = True
    rels = {}
    rr = _read_xml(zf, "xl/_rels/workbook.xml.rels")
    if rr is not None:
        for r in rr.findall(NS_PR + "Relationship"):
            rels[r.get("Id")] = r.get("Target") or ""
    sheets = []
    node = wb.find(NS + "sheets")
    for i, s in enumerate(node.findall(NS + "sheet") if node is not None else []):
        rid = s.get(NS_R + "id")
        target = rels.get(rid, f"worksheets/sheet{i + 1}.xml")
        if target.startswith("/"):
            path = target.lstrip("/")
        else:
            path = posixpath.normpath(posixpath.join("xl", target))
        sheets.append((s.get("name") or f"Sheet{i + 1}", path))
    return sheets, date1904


def _fmt_date_value(num: float, date1904: bool, time_only: bool):
    if time_only or (0 <= num < 1):
        secs = int(round((num % 1) * 86400)) % 86400
        return f"{secs // 3600:02d}:{(secs % 3600) // 60:02d}:{secs % 60:02d}"
    try:
        dt = excel_serial_to_dt(num, date1904)
    except (OverflowError, ValueError):
        return num
    if dt.hour == 0 and dt.minute == 0 and dt.second == 0 and float(num).is_integer():
        return dt.strftime("%Y-%m-%d")
    return dt.strftime("%Y-%m-%d %H:%M:%S")


def _read_sheet(zf, path, shared, date_idx, time_idx, date1904):
    rows: list[list] = []
    merges: list[str] = []
    try:
        f = zf.open(path)
    except KeyError:
        return rows
    with f:
        for _ev, elem in ET.iterparse(f, events=("end",)):
            tag = elem.tag
            if tag == NS + "row":
                r_attr = elem.get("r")
                r_idx = int(r_attr) - 1 if r_attr and r_attr.isdigit() else len(rows)
                if r_idx >= MAX_ROWS:
                    elem.clear()
                    break
                gap = r_idx - len(rows)
                if gap > 0:
                    rows.extend([] for _ in range(min(gap, 1000)))
                    if gap > 1000:  # 비정상적으로 큰 빈 구간은 압축
                        r_idx = len(rows)
                cells: dict[int, object] = {}
                seq = 0
                for c in elem.findall(NS + "c"):
                    ref = c.get("r")
                    col = _col_index(ref) if ref else seq
                    seq = col + 1
                    if col >= MAX_COLS:
                        continue
                    t = c.get("t", "n")
                    try:
                        s = int(c.get("s", "0"))
                    except ValueError:
                        s = 0
                    v = c.find(NS + "v")
                    vt = v.text if v is not None else None
                    if t == "s":
                        try:
                            val = shared[int(vt)] if vt is not None else ""
                        except (ValueError, IndexError):
                            val = ""
                    elif t == "inlineStr":
                        is_ = c.find(NS + "is")
                        val = "".join((x.text or "") for x in is_.iter(NS + "t")) if is_ is not None else ""
                    elif t == "b":
                        val = vt == "1"
                    elif t in ("str", "e"):
                        val = vt or ""
                    elif t == "d":  # ISO 날짜 문자열
                        val = (vt or "").replace("T", " ")
                    else:
                        if vt is None or vt == "":
                            val = None
                        else:
                            try:
                                num = float(vt)
                            except ValueError:
                                val = vt
                            else:
                                if s in date_idx:
                                    val = _fmt_date_value(num, date1904, s in time_idx)
                                else:
                                    val = int(num) if num.is_integer() and abs(num) < 1e15 else num
                    cells[col] = val
                if cells:
                    width = max(cells) + 1
                    row = [None] * width
                    for k, val in cells.items():
                        row[k] = val
                else:
                    row = []
                if r_idx < len(rows):
                    rows[r_idx] = row
                else:
                    rows.append(row)
                elem.clear()
            elif tag == NS + "mergeCell":
                ref = elem.get("ref")
                if ref:
                    merges.append(ref)
    # 병합 셀 채우기
    for ref in merges:
        if ":" not in ref:
            continue
        a, b = ref.split(":", 1)
        r0, c0, r1, c1 = _row_index(a), _col_index(a), _row_index(b), _col_index(b)
        if r0 < 0 or r1 < r0 or c1 < c0 or (r1 - r0 + 1) * (c1 - c0 + 1) > 5000:
            continue
        if r0 >= len(rows) or c0 >= len(rows[r0]):
            continue
        val = rows[r0][c0]
        if val is None or val == "":
            continue
        for r in range(r0, min(r1, len(rows) - 1) + 1):
            row = rows[r]
            if len(row) <= c1:
                row.extend([None] * (c1 + 1 - len(row)))
            for c in range(c0, c1 + 1):
                if row[c] is None or row[c] == "":
                    row[c] = val
    return rows


def read_workbook(path) -> list[dict]:
    """[{'name': 시트명, 'rows': [[셀, ...], ...]}, ...]"""
    try:
        zf = zipfile.ZipFile(path)
    except zipfile.BadZipFile as e:
        raise ValueError("엑셀(.xlsx) 파일을 열 수 없습니다. 파일이 손상되었거나 암호가 걸려 있을 수 있습니다.") from e
    with zf:
        shared = _shared_strings(zf)
        date_idx, time_idx = _date_styles(zf)
        sheets, date1904 = _sheet_list(zf)
        out = []
        for name, p in sheets:
            rows = _read_sheet(zf, p, shared, date_idx, time_idx, date1904)
            # 끝쪽 빈 행 제거
            while rows and not any(x not in (None, "") for x in rows[-1]):
                rows.pop()
            out.append({"name": name, "rows": rows})
        return out


# ---------------------------------------------------------------- 쓰기(양식 파일용, 아주 단순한 xlsx)
def _esc(s: str) -> str:
    return (s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
             .replace('"', "&quot;"))


def _col_name(i: int) -> str:
    s = ""
    i += 1
    while i:
        i, r = divmod(i - 1, 26)
        s = chr(65 + r) + s
    return s


def write_simple_xlsx(path, sheets: list[tuple[str, list[list]]]):
    """문자열/숫자만 담은 간단한 xlsx 생성 (양식 다운로드용)."""
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml",
                   '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                   '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                   '<Default Extension="xml" ContentType="application/xml"/>'
                   '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
                   + "".join(f'<Override PartName="/xl/worksheets/sheet{i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' for i in range(len(sheets)))
                   + '</Types>')
        z.writestr("_rels/.rels",
                   '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
                   '</Relationships>')
        z.writestr("xl/workbook.xml",
                   '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
                   'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'
                   + "".join(f'<sheet name="{_esc(n)}" sheetId="{i + 1}" r:id="rId{i + 1}"/>' for i, (n, _) in enumerate(sheets))
                   + '</sheets></workbook>')
        z.writestr("xl/_rels/workbook.xml.rels",
                   '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   + "".join(f'<Relationship Id="rId{i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{i + 1}.xml"/>' for i in range(len(sheets)))
                   + '</Relationships>')
        for i, (_n, rows) in enumerate(sheets):
            parts = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                     '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>']
            for r, row in enumerate(rows):
                parts.append(f'<row r="{r + 1}">')
                for c, val in enumerate(row):
                    if val is None or val == "":
                        continue
                    ref = f"{_col_name(c)}{r + 1}"
                    if isinstance(val, (int, float)) and not isinstance(val, bool):
                        parts.append(f'<c r="{ref}"><v>{val}</v></c>')
                    else:
                        parts.append(f'<c r="{ref}" t="inlineStr"><is><t xml:space="preserve">{_esc(str(val))}</t></is></c>')
                parts.append("</row>")
            parts.append("</sheetData></worksheet>")
            z.writestr(f"xl/worksheets/sheet{i + 1}.xml", "".join(parts))


_ = timedelta  # (호환용)
