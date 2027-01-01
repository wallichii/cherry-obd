#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""BMS 抓包分析：mux 轮播探查 + 工况差分 + 与定稿量相关性。

输入行格式（固件串口输出，docs/captures/esp_capture.py 或 debug/bms.html「差分录制」导出）：
    12.345 [CAN] id=0x450 dlc=8 data=8E 08 01 5B 35 25 00 00
调试台导出的 txt 若带分段标记，会自动按工况切段：
    # SEG 静置 0.000 900.000 12345

用法：
    ./esp_diff.py bms_ready_park.txt                          # mux 探查 + 候选值域
    ./esp_diff.py rec.txt --base 静置 --load 行驶              # 按 SEG 标记做工况差分
    ./esp_diff.py bms_drive.txt --win 静置=10:30 --win 行驶=37:47
    ./esp_diff.py bms_park2.txt bms_drive.txt --ids 318,151   # 跨文件差分
    ./esp_diff.py bms_charge.txt --corr --top 15              # 与定稿量相关性
"""
import argparse
import bisect
import collections
import os
import re
import sys

FRAME_RE = re.compile(
    r"(\d+(?:\.\d+)?)\s+\[CAN\]\s+id=0x([0-9A-Fa-f]+)\s+dlc=(\d+)\s+data=([0-9A-Fa-f ]+?)\s*$")
SEG_RE = re.compile(r"^#\s*SEG\s+(\S+)\s+([\d.]+)\s+([\d.]+)")

# 已定稿字段（docs/captures/README.md），差分与候选探查时降噪跳过
KNOWN = {
    "450": {0: "温度A÷2−40", 2: "总压BE", 3: "总压BE"},
    "403": {0: "整车状态", 3: "续航", 4: "续航", 6: "功率BE", 7: "功率BE"},
    "469": {1: "SOC", 4: "电池温度", 6: "充电标志"},
    "473": {1: "充电电流×0.1"},
}


def load(path):
    """返回 (frames, seg_marks)；frames=[(t, 'ID', [字节...])]"""
    frames, marks = [], []
    with open(path, "r", errors="replace") as f:
        for line in f:
            s = line.strip()
            if s.startswith("#"):
                m = SEG_RE.match(s)
                if m:
                    marks.append((m.group(1), float(m.group(2)), float(m.group(3))))
                continue
            m = FRAME_RE.search(line)
            if not m:
                continue
            frames.append((float(m.group(1)), m.group(2).upper(),
                           [int(x, 16) for x in m.group(4).split()]))
    return frames, marks


def build_segments(args):
    segs = []  # [(名称, frames)]
    if len(args.files) > 1 and args.win:
        sys.exit("--win 只能配合单个文件使用")
    for path in args.files:
        frames, marks = load(path)
        stem = os.path.splitext(os.path.basename(path))[0]
        if len(args.files) > 1:
            segs.append((stem, frames))
            continue
        if args.win:
            for spec in args.win:
                name, _, rng = spec.partition("=")
                lo, _, hi = rng.partition(":")
                a, b = float(lo), float(hi)
                segs.append((name, [f for f in frames if a <= f[0] <= b]))
        elif marks:
            buckets = collections.OrderedDict()
            for tag, a, b in marks:
                buckets.setdefault(tag, [])
                buckets[tag].extend(f for f in frames if a <= f[0] <= b)
            segs.extend(buckets.items())
        else:
            segs.append((stem, frames))
    return segs


def group(frames):
    per = collections.defaultdict(list)
    for t, tid, d in frames:
        per[tid].append((t, d))
    return per


def fmt_set(vals, limit=6):
    vals = sorted(vals)
    if len(vals) <= limit:
        return "[" + ",".join(str(v) for v in vals) + "]"
    return "[" + ",".join(str(v) for v in vals[:limit]) + ",..%d]" % len(vals)


# ===== 分段概览 =====
def overview(segs):
    print("== 分段概览 ==")
    for name, frames in segs:
        per = group(frames)
        dur = (frames[-1][0] - frames[0][0]) if frames else 0.0
        rate = ("%.0f/s" % (len(frames) / dur)) if dur > 0.5 else "-"
        print("  %-12s 帧%7d  时长%7.1fs  %6s  ID%3d  t=%.1f..%.1f"
              % (name, len(frames), dur, rate, len(per),
                 frames[0][0] if frames else 0, frames[-1][0] if frames else 0))


# ===== mux 轮播探查 =====
def mux_probe(segs, args):
    print("\n== mux 轮播探查（mux 字节取值≥3 视为轮播选择子）==")
    band_lo, band_hi = args.band
    for name, frames in segs:
        per = group(frames)
        hits = []
        misses = []
        for tid, fl in per.items():
            if args.ids and tid not in args.ids:
                continue
            if len(fl) < args.min_frames:
                continue
            span = fl[-1][0] - fl[0][0]
            hz = len(fl) / span if span > 1 else 0
            best = None
            for bi in (0, 1, 2):
                keys = set(d[bi] for _, d in fl if len(d) > bi)
                if len(keys) < 3:
                    continue
                slots = collections.defaultdict(list)
                for _, d in fl:
                    if len(d) > bi:
                        slots[d[bi]].append(d)
                good = []
                for off in range(bi + 1, 7):
                    allv, ok, per_slot = [], True, []
                    for slot in sorted(slots):
                        vs = [(d[off] << 8) | d[off + 1] for d in slots[slot] if len(d) > off + 1]
                        if not vs or not (band_lo <= min(vs) and max(vs) <= band_hi):
                            ok = False
                            break
                        allv += vs
                        per_slot.append((slot, min(vs), max(vs), len(vs)))
                    if ok:
                        good.append((off, per_slot, min(allv), max(allv)))
                cand = (bi, slots, good)
                if best is None or len(cand[2]) > len(best[2]):
                    best = cand   # 取命中带最多的字节当轮播选择子
            if best is None:
                continue   # 没有轮播特征的字节的 ID 不参与带内探查
            muxbi, slots, good = best
            keys = sorted(slots)
            desc = "n%d %.0f/s b%d=%s轮播%d槽" % (len(fl), hz, muxbi, fmt_set(set(keys), 12), len(keys))
            if good:
                for off, per_slot, lo, hi in good:
                    detail = " ".join("%02X:%d~%d" % (s, a, b) for s, a, b, _ in per_slot[:6])
                    more = "" if len(per_slot) <= 6 else " +%d槽" % (len(per_slot) - 6)
                    hits.append("  [%s] 0x%-5s %-26s b%d-%d=BE16 %d~%d ∈%d~%d 带 → %s%s"
                                % (name, tid, desc, off, off + 1, lo, hi, band_lo, band_hi, detail, more))
            else:
                misses.append("  [%s] 0x%-5s %-26s 无 2 字节 BE 落进 %d~%d" %
                              (name, tid, desc, band_lo, band_hi))
        for line in hits[:args.top_mux]:
            print(line)
        if len(hits) > args.top_mux:
            print("  .. 另有 %d 条带内候选，用 --ids 收窄" % (len(hits) - args.top_mux))
        if not hits:
            print("  [%s] 无轮播槽落进 %d~%d，换 --band 或确认该工况已采到" % (name, band_lo, band_hi))
        if args.all:
            for line in misses[:40]:
                print(line)
        elif misses:
            print("  [%s] 另有 %d 个轮播 ID 无带内候选（--all 展开）" % (name, len(misses)))


# ===== 工况差分 =====
def diff(segs, args, base, load_):
    bd = dict(segs)
    A, B = bd.get(base), bd.get(load_)
    if A is None or B is None:
        avail = ", ".join(n for n, _ in segs)
        sys.exit("找不到分段 %s / %s（可用：%s）" % (base, load_, avail))
    ga, gb = group(A), group(B)
    print("\n== 工况差分 base=%s load=%s（仅列值域有差异的字节，跳过定稿字段）==" % (base, load_))
    shown = 0
    for tid in sorted(set(ga) & set(gb)):
        if args.ids and tid not in args.ids:
            continue
        fa, fb = ga[tid], gb[tid]
        if len(fa) < 3 or len(fb) < 3:
            continue
        n = max(len(d) for _, d in fa + fb)
        skip = KNOWN.get(tid, {})
        rows = []
        for bi in range(n):
            if bi in skip:
                continue
            va = set(d[bi] for _, d in fa if len(d) > bi)
            vb = set(d[bi] for _, d in fb if len(d) > bi)
            if va == vb:
                continue
            single = len(va) == 1 and len(vb) == 1
            spread = len(vb) > len(va) * 2 + 1 or len(va) > len(vb) * 2 + 1
            disjoint = not (va & vb)
            if single or spread or disjoint:
                rows.append("    b%d: load%s  base%s" % (bi, fmt_set(vb), fmt_set(va)))
        if rows:
            shown += 1
            if shown > args.top_diff:
                continue
            print("  0x%-5s n=%d/%d" % (tid, len(fb), len(fa)))
            for r in rows[:8]:
                print(r)
    if not shown:
        print("  无差异字节")


# ===== 与定稿量相关性 =====
def ref_series(frames):
    out = collections.defaultdict(list)

    def add(name, t, v):
        out[name].append((t, v))

    for t, tid, d in frames:
        if tid == "450" and len(d) >= 4:
            add("总压0x450b2", t, (d[2] << 8) | d[3])
            add("温度0x450b0", t, d[0] / 2.0 - 40)
        elif tid == "403" and len(d) >= 8:
            add("功率0x403b6", t, (d[6] << 8) | d[7])
            add("续航0x403b3", t, ((d[3] & 0x0F) << 8) | d[4])
        elif tid == "469" and len(d) >= 7:
            add("SOC0x469b1", t, float(d[1]))
            add("温度0x469b4", t, float(d[4]))
        elif tid == "473" and len(d) >= 2:
            add("充电流0x473b1", t, d[1] / 10.0)
    return {k: v for k, v in out.items() if len(v) >= 8}


def pearson(xs, ys):
    n = len(xs)
    if n < 8:
        return 0.0
    mx, my = sum(xs) / n, sum(ys) / n
    sxy = sxx = syy = 0.0
    for x, y in zip(xs, ys):
        dx, dy = x - mx, y - my
        sxy += dx * dy
        sxx += dx * dx
        syy += dy * dy
    if sxx <= 1e-12 or syy <= 1e-12:
        return 0.0
    return sxy / ((sxx * syy) ** 0.5)


def correlate(segs, args):
    print("\n== 候选字节与定稿量相关性（|r|≥%.2f，n≥%d）==" % (args.min_r, args.min_n))
    for name, frames in segs:
        refs = ref_series(frames)
        live = []
        for k, tl in refs.items():
            ys = [v for _, v in tl]
            mx = sum(ys) / len(ys)
            if sum((y - mx) ** 2 for y in ys) < 1e-9:
                continue  # 全程恒定（如 SOC 恒 80），无相关性可言
            live.append((k, [t for t, _ in tl], ys))
        if not live:
            print("  [%s] 定稿量全程无变化，跳过" % name)
            continue
        per = group(frames)
        rows = []
        for tid, fl in sorted(per.items()):
            if args.ids and tid not in args.ids:
                continue
            if len(fl) < args.min_frames:
                continue
            step = max(1, len(fl) // 400)
            sample = fl[::step]
            for kind in ["b", "be", "le"]:
                width = 1 if kind == "b" else 2
                offs = range(8) if kind == "b" else range(0, 7)
                for off in offs:
                    if kind != "b" and off in KNOWN.get(tid, {}):
                        continue
                    cand = []
                    for t, d in sample:
                        if len(d) < off + width:
                            continue
                        v = d[off] if kind == "b" else (
                            (d[off] << 8) | d[off + 1] if kind == "be" else (d[off + 1] << 8) | d[off])
                        cand.append((t, float(v)))
                    if len(cand) < args.min_n:
                        continue
                    ct = [t for t, _ in cand]
                    cv = [v for _, v in cand]
                    for rname, rt, ry in live:
                        xs, ys = [], []
                        for t, v in zip(ct, cv):
                            i = bisect.bisect_left(rt, t)
                            best, bestv = None, None
                            for j in (i - 1, i):
                                if 0 <= j < len(rt):
                                    dt = abs(rt[j] - t)
                                    if dt <= args.tol and (best is None or dt < best):
                                        best, bestv = dt, ry[j]
                            if best is None:
                                continue
                            xs.append(v)
                            ys.append(bestv)
                        r = pearson(xs, ys)
                        if abs(r) >= args.min_r and len(xs) >= args.min_n:
                            rows.append((abs(r), r, len(xs), tid, kind, off, rname,
                                         min(cv), max(cv)))
        rows.sort(reverse=True)
        if not rows:
            print("  [%s] 无显著相关" % name)
            continue
        seen = set()
        print("  [%s]" % name)
        print("    候选            定稿量          r      n     候选值域")
        for _, r, n, tid, kind, off, rname, lo, hi in rows:
            key = (tid, kind, off, rname)
            if key in seen:
                continue
            seen.add(key)
            if len(seen) > args.top:
                print("    .. 其余 %d 条略" % (len(rows) - len(seen) + 1))
                break
            tag = "b%d" % off if kind == "b" else "b%d-%d %s" % (off, off + 1, kind.upper())
            print("    0x%-5s %-9s %-14s %+0.3f %5d  %g~%g" % (tid, tag, rname, r, n, lo, hi))


def main():
    ap = argparse.ArgumentParser(description="BMS 抓包差分 / mux 探查 / 定稿量相关性",
                                formatter_class=argparse.RawDescriptionHelpFormatter,
                                epilog=__doc__.split("用法：")[1])
    ap.add_argument("files", nargs="+", help="抓包 txt（固件 [CAN] 行格式）")
    ap.add_argument("--win", action="append", default=[], metavar="名=起:止",
                    help="单文件手工切段，可重复，如 --win 行驶=37:47")
    ap.add_argument("--base", help="差分基准段名")
    ap.add_argument("--load", help="差分对比段名")
    ap.add_argument("--ids", help="只分析这些 ID，逗号分隔，如 541,542,318")
    ap.add_argument("--band", default="3000:3600", metavar="lo:hi", help="2字节BE命中带，默认单体电压 3000:3600")
    ap.add_argument("--min-frames", type=int, default=20, dest="min_frames")
    ap.add_argument("--top-mux", type=int, default=25, dest="top_mux")
    ap.add_argument("--top-diff", type=int, default=20, dest="top_diff")
    ap.add_argument("--top", type=int, default=15, help="相关性最多列几行")
    ap.add_argument("--min-r", type=float, default=0.7, dest="min_r")
    ap.add_argument("--min-n", type=int, default=20, dest="min_n")
    ap.add_argument("--tol", type=float, default=0.6, help="定稿量时间对齐容差（秒）")
    ap.add_argument("--no-corr", action="store_true", dest="no_corr")
    ap.add_argument("--all", action="store_true", help="mux 探查同时列出非轮播 ID")
    args = ap.parse_args()

    lo, _, hi = args.band.partition(":")
    args.band = (float(lo), float(hi))
    raw_ids = args.ids
    args.ids = None
    if raw_ids:
        args.ids = set("%X" % int(x.strip(), 16) for x in raw_ids.split(",") if x.strip())

    segs = build_segments(args)
    overview(segs)
    mux_probe(segs, args)
    if args.base and args.load:
        diff(segs, args, args.base, args.load)
    elif len(segs) > 1:
        diff(segs, args, segs[0][0], segs[1][0])
    if not args.no_corr:
        correlate(segs, args)


if __name__ == "__main__":
    main()
