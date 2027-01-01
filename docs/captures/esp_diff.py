import re, collections

pat = re.compile(r"(\d+\.\d+) \[CAN\] id=0x([0-9A-F]+) dlc=\d+ data=([0-9A-F ]+?)\s*$")
load = collections.defaultdict(list)   # 37-47s
base = collections.defaultdict(list)   # 10-30s & 60-85s
for line in open("/tmp/bms_drive.txt"):
    m = pat.search(line)
    if not m:
        continue
    t, tid, d = float(m.group(1)), m.group(2), [int(x, 16) for x in m.group(3).split()]
    if 37 <= t <= 47:
        load[tid].append(d)
    elif 10 <= t <= 30 or 60 <= t <= 85:
        base[tid].append(d)

print("ID     n载/n基   字节: 负载值域 vs 静置值域 (仅列有差异)")
for tid in sorted(set(load) | set(base)):
    L, B = load.get(tid, []), base.get(tid, [])
    if len(L) < 3 or len(B) < 3:
        continue
    n = max(len(d) for d in L + B)
    diffs = []
    for bi in range(n):
        lv = set(d[bi] for d in L if len(d) > bi)
        bv = set(d[bi] for d in B if len(d) > bi)
        if lv != bv and not (lv & bv and len(lv) == 1 and len(bv) == 1):
            # 值域不同，或单值不同
            diffs.append((bi, sorted(lv)[:6], sorted(bv)[:6]))
        elif len(lv) == 1 and len(bv) == 1 and lv != bv:
            diffs.append((bi, sorted(lv), sorted(bv)))
        elif len(lv) > len(bv) * 2 + 1:
            diffs.append((bi, sorted(lv)[:6], sorted(bv)[:6]))
    if diffs:
        for bi, lv, bv in diffs:
            fmt = lambda s: ("[" + ",".join("%d" % x for x in s) + "]") if len(s) <= 6 else "..6+"
            print("0x%-5s %4d/%4d  b%d: 载%s 静%s" % (tid, len(L), len(B), bi, fmt(lv), fmt(bv)))
