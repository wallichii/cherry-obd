// BMS 数据模型层（纯数据，无文案/样式）
// 职责：快照 → 归一化数值模型 + 派生判定；历史记录 → 数值统计摘要
// 展示层 bms-view.js 只消费本模块输出做文案与样式映射

const protocol = require('./protocol.js')

const CELL_TOTAL = 106
const TEMP_TOTAL = 28

function num(v) {
  return typeof v === 'number' && isFinite(v)
}

function n(v) {
  return num(v) ? v : null
}

// 快照 → 归一化 BMS 数值模型
// 缺省字段一律为 null（页面/展示层据此显示 --），SOC 已钳制到 0~100
function buildModel(snap) {
  const bms = (snap && snap.bms) || {}
  const can = (snap && snap.can) || {}
  const cells = (snap && snap.cells) || []
  const temps = (snap && snap.temps) || []
  const online = Object.keys(bms).length > 0

  const stateRaw = typeof bms.state === 'string' ? bms.state : ''
  const charging = stateRaw === 'CHARGING'
  const ready = stateRaw === 'READY'

  const hasSoc = num(bms.soc)
  const soc = hasSoc ? Math.max(0, Math.min(100, bms.soc)) : null
  const socFull = hasSoc && soc >= 99.995
  // 分档：<20% 低 / 20%~50% 中 / >=50% 高；水位淹没读数阈值 65%
  const socLevel = !hasSoc ? 'none' : soc < 20 ? 'low' : soc < 50 ? 'mid' : 'high'
  const onWater = hasSoc && soc >= 65

  const tmax = n(bms.tmax)
  const tmin = n(bms.tmin)
  const tempDiff = tmax !== null && tmin !== null ? tmax - tmin : null

  return {
    online: online,
    hasSoc: hasSoc,
    soc: soc,
    socFull: socFull,
    socLevel: socLevel,
    onWater: onWater,
    state: stateRaw,
    charging: charging,
    ready: ready,
    // 电池总览
    packV: n(bms.pack_v),
    cur: n(bms.cur),
    pwr: n(bms.pwr),
    packPwr: n(bms.pack_pwr),
    v12: n(bms.v12),
    range: n(bms.range),
    soh: n(bms.soh),
    remain: n(bms.remain),
    total: n(bms.total),
    sumV: n(bms.sum_v),
    busV: n(bms.bus_v),
    trip: n(bms.trip),
    cons: n(bms.cons),
    sleep: n(bms.sleep),
    // 单体与温度汇总
    vmax: n(bms.vmax),
    vmin: n(bms.vmin),
    vdiff: n(bms.vdiff),
    tmax: tmax,
    tmin: tmin,
    tavg: n(bms.tavg),
    tempDiff: tempDiff,
    cellCount: n(bms.cells),
    cellTotal: n(bms.cells_total),
    probes: n(bms.probes),
    cells: cells,
    temps: temps,
    // CAN 链路状态
    can: {
      mode: typeof can.mode === 'string' ? can.mode : '',
      state: typeof can.state === 'string' ? can.state : '',
      fps: n(can.fps),
      total: n(can.total),
      ids: n(can.ids),
      rec: n(can.rec),
      tec: n(can.tec),
      ext: n(can.ext),
      last: n(can.last),
      uptime: n(can.uptime)
    }
  }
}

// 历史记录 → 数值统计摘要（单位与记录原始整数一致，展示层负责缩放与文案）
// 记录字段：s0/s1 0.01%，p0/p1 0.01V，c0 0.1A，w0 0.01kW，k0/k1/kd mV，
// t0/t1/ta0/ta1 0.1℃，r0/r1 0.1km，e0/e1 0.1kWh，v0/v1 0.1V，ch bit0=充电中；
// 协议 2.2 新增能量积分：ck 0.001kWh（充电）、dk 0.001kWh（驱动）、ca 0.01Ah、cs 充电秒
function summarizeHistory(records) {
  const list = Array.isArray(records) ? records : []
  const sum = {
    count: list.length,
    bmsCount: 0,
    lastWall: 0,
    socMin: null,
    socMax: null,
    packVMin: null,
    packVMax: null,
    cellMin: null,
    cellMax: null,
    vdiffMax: null,
    tempMin: null,
    tempMax: null,
    curMax: null,
    chargeCount: 0,
    // 能量积分累计（原始整数单位）
    chgKwhRaw: 0,
    drvKwhRaw: 0,
    chgAhRaw: 0,
    chgSec: 0,
    energyCount: 0,
    // 充电会话（按连续充电记录自动切分，旧→新，最后倒序）
    chargeSessions: [],
    // 压差-SOC 分箱（10 个 10% 区间，仅保留有样本的箱）
    vdiffSoc: []
  }
  function mergeMin(key, v) {
    if (!num(v)) return
    if (sum[key] === null || v < sum[key]) sum[key] = v
  }
  function mergeMax(key, v) {
    if (!num(v)) return
    if (sum[key] === null || v > sum[key]) sum[key] = v
  }
  for (let i = 0; i < list.length; i++) {
    const r = list[i]
    if (!r) continue
    if (r.w) sum.lastWall = r.w
    const fl = r.fl || 0
    if (!(fl & protocol.FL.BMS)) continue
    sum.bmsCount++
    mergeMin('socMin', r.s0)
    mergeMax('socMax', r.s1)
    mergeMin('packVMin', r.p0)
    mergeMax('packVMax', r.p1)
    mergeMin('cellMin', r.k0)
    mergeMax('cellMax', r.k1)
    mergeMax('vdiffMax', r.kd)
    mergeMin('tempMin', r.t0)
    mergeMax('tempMax', r.t1)
    mergeMax('curMax', r.c0)
    if (r.ch & 1) sum.chargeCount++
    if (num(r.ck) || num(r.dk) || num(r.ca) || num(r.cs)) {
      sum.energyCount++
      if (num(r.ck)) sum.chgKwhRaw += r.ck
      if (num(r.dk)) sum.drvKwhRaw += r.dk
      if (num(r.ca)) sum.chgAhRaw += r.ca
      if (num(r.cs)) sum.chgSec += r.cs
    }
  }

  // ===== 压差-SOC 分箱 =====
  const buckets = []
  for (let i = 0; i < 10; i++) {
    buckets.push({ lo: i * 10, hi: i * 10 + 10, count: 0, sum: 0, max: null })
  }
  for (let i = 0; i < list.length; i++) {
    const r = list[i]
    if (!r || !(r.fl & protocol.FL.BMS)) continue
    if (!num(r.s0) || !num(r.s1) || !num(r.kd)) continue
    const mid = (r.s0 + r.s1) / 2 / 100
    const idx = Math.max(0, Math.min(9, Math.floor(mid / 10)))
    const b = buckets[idx]
    b.count++
    b.sum += r.kd
    if (b.max === null || r.kd > b.max) b.max = r.kd
  }
  for (let i = 0; i < buckets.length; i++) {
    const b = buckets[i]
    if (!b.count) continue
    sum.vdiffSoc.push({
      label: b.lo + '-' + b.hi,
      count: b.count,
      avg: b.sum / b.count,
      max: b.max
    })
  }

  // ===== 充电会话切分 =====
  function isCharging(r) {
    return !!(r.ch & 1) || (num(r.cs) && r.cs > 0)
  }
  function contiguous(prev, cur) {
    if (num(prev.w) && num(cur.w) && prev.w > 0 && cur.w > 0) {
      const gap = cur.w - prev.w
      return gap >= 0 && gap <= 180000 // 允许最多跨 2 条记录的时间缺口
    }
    return num(prev.i) && num(cur.i) && cur.i > prev.i && cur.i - prev.i <= 2
  }
  function finishSession(recs) {
    const first = recs[0]
    const last = recs[recs.length - 1]
    let ck = 0
    let ca = 0
    let cs = 0
    let hasCk = false
    let hasCs = false
    let peakCur = null
    let peakPwr = null
    let tempMin = null
    let tempMax = null
    for (let i = 0; i < recs.length; i++) {
      const r = recs[i]
      if (num(r.ck)) {
        ck += r.ck
        hasCk = true
      }
      if (num(r.ca)) ca += r.ca
      if (num(r.cs)) {
        cs += r.cs
        hasCs = true
      }
      if (num(r.c0) && (peakCur === null || r.c0 > peakCur)) peakCur = r.c0
      if (num(r.p1) && num(r.c0)) {
        // 0.01V × 0.1A → kW：p1*c0/1e6
        const kw = (r.p1 * r.c0) / 1000000
        if (peakPwr === null || kw > peakPwr) peakPwr = kw
      }
      if (num(r.t0) && (tempMin === null || r.t0 < tempMin)) tempMin = r.t0
      if (num(r.t1) && (tempMax === null || r.t1 > tempMax)) tempMax = r.t1
    }
    const socStart = num(first.s0) ? first.s0 / 100 : null
    const socEnd = num(last.s1) ? last.s1 / 100 : null
    const remainStart = num(first.e0) ? first.e0 / 10 : null
    const remainEnd = num(last.e1) ? last.e1 / 10 : null
    const deltaRemain =
      remainStart !== null && remainEnd !== null ? Math.max(0, remainEnd - remainStart) : null
    // 优先用能量积分；旧记录无 ck 时退回剩余电量差
    const kwh = hasCk && ck > 0 ? ck / 1000 : deltaRemain
    return {
      count: recs.length,
      startW: first.w || 0,
      endW: last.w || 0,
      startSeq: num(first.i) ? first.i : 0,
      endSeq: num(last.i) ? last.i : 0,
      socStart: socStart,
      socEnd: socEnd,
      remainStart: remainStart,
      remainEnd: remainEnd,
      kwh: kwh,
      ah: ca / 100,
      durationSec: hasCs ? cs : recs.length * 60,
      peakCurA: peakCur !== null ? peakCur / 10 : null,
      peakPowerKw: peakPwr,
      tempMinC: tempMin !== null ? tempMin / 10 : null,
      tempMaxC: tempMax !== null ? tempMax / 10 : null
    }
  }
  let curRecs = null
  for (let i = 0; i < list.length; i++) {
    const r = list[i]
    if (!r) continue
    if (!isCharging(r)) {
      if (curRecs) {
        sum.chargeSessions.push(finishSession(curRecs))
        curRecs = null
      }
      continue
    }
    if (curRecs && !contiguous(curRecs[curRecs.length - 1], r)) {
      sum.chargeSessions.push(finishSession(curRecs))
      curRecs = null
    }
    if (!curRecs) curRecs = []
    curRecs.push(r)
  }
  if (curRecs) sum.chargeSessions.push(finishSession(curRecs))
  sum.chargeSessions.reverse() // 最新会话在前

  return sum
}

module.exports = {
  CELL_TOTAL: CELL_TOTAL,
  TEMP_TOTAL: TEMP_TOTAL,
  num: num,
  buildModel: buildModel,
  summarizeHistory: summarizeHistory
}
