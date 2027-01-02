// BMS 展示层：连接状态文案 + 数据模型 → 页面展示 key
// 取值/回退/单位换算/样式 class 单源在此，页面只负责 setData，新增数据页零复制

const protocol = require('./protocol.js')
const model = require('./bms-model.js')

const CELL_TOTAL = model.CELL_TOTAL
const TEMP_TOTAL = model.TEMP_TOTAL

// 历史记录 flags 数据组标志位（与固件/协议层一致）
const FL = protocol.FL

// 整车状态中文文案（固件适配器产出的 state）
// CHARGING 来自充电标志，未命中的原样透出（如 0x2C 这类未定稿值）
const STATE_LABELS = {
  CHARGING: '充电中',
  PARK: '停放',
  READY: '就绪',
  DRIVE: '行驶'
}

function stateLabel(state) {
  return STATE_LABELS[state] || (typeof state === 'string' && state ? state : '--')
}

function num(v) {
  return typeof v === 'number' && isFinite(v)
}

function fixed(v, digits, fallback) {
  return num(v) ? v.toFixed(digits) : (fallback || '--')
}

function round(v) {
  return num(v) ? String(Math.round(v)) : '--'
}

function pad2(n) {
  return n < 10 ? '0' + n : String(n)
}

// 按 RSSI 给出信号强度文案
function signalLevel(rssi) {
  if (rssi >= -60) return '信号强'
  if (rssi >= -80) return '信号中'
  return '信号弱'
}

// 根据连接状态与快照接收时间生成顶部状态条展示信息
// link: ble.getState() 返回值；snapshot: ble.getSnapshot()；now: 当前毫秒时间戳
function describeLink(link, snapshot, now) {
  const state = link && link.state ? link.state : 'idle'
  const last = link && link.lastDevice ? link.lastDevice : null
  const fallbackName = (link && link.deviceName) || (last && last.name) || 'CherryOBD'
  const result = {
    dotClass: 'dot',
    name: (last && last.name) || '未连接',
    meta: '未连接 · 点击去连接',
    showBars: false,
    clickable: true
  }

  if (state === 'connected') {
    result.name = (link && (link.deviceName || link.deviceId)) || 'CherryOBD'
    result.showBars = true
    result.clickable = false
    if (!snapshot) {
      result.dotClass = 'dot dot-green'
      result.meta = '已连接 · 等待数据…'
    } else {
      const age = Math.max(0, Math.floor((now - snapshot.recvAt) / 1000))
      if (age > 5) {
        // 超过5秒未收到快照：提示数据延迟
        result.meta = '数据延迟 · ' + age + 's 前更新'
      } else {
        result.dotClass = 'dot dot-green'
        result.meta = '已连接 · ' + age + 's 前更新'
      }
    }
  } else if (state === 'reconnecting') {
    result.name = fallbackName
    result.dotClass = 'dot dot-amber'
    result.meta = '连接断开，正在重连…'
    result.clickable = false
  } else if (state === 'connecting') {
    result.name = fallbackName
    result.dotClass = 'dot dot-amber'
    result.meta = '连接中 · ' + fallbackName + '…'
    result.clickable = false
  }

  return result
}

// 记录时间相对文案（w=0表示无法估算墙钟时间）
function relTime(w) {
  if (!w) return '--'
  const diff = Math.max(0, Date.now() - w)
  if (diff < 60000) return Math.floor(diff / 1000) + '秒前'
  if (diff < 3600000) return Math.floor(diff / 60000) + '分钟前'
  if (diff < 86400000) return Math.floor(diff / 3600000) + '小时前'
  const d = new Date(w)
  return (d.getMonth() + 1) + '/' + d.getDate()
}

function fmtUptime(sec) {
  if (!num(sec) || sec < 0) return '--'
  sec = Math.floor(sec)
  if (sec < 60) return sec + 's'
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  if (h > 0) return h + 'h' + pad2(m) + 'm'
  return m + 'm' + pad2(s) + 's'
}

// 生成 106 串单体电压展示项（无效=0 显示 --，最高红、最低黄）
function buildCells(cells, vmax, vmin) {
  const list = []
  const maxMv = num(vmax) ? Math.round(vmax) : null
  const minMv = num(vmin) ? Math.round(vmin) : null
  for (let i = 0; i < CELL_TOTAL; i++) {
    const raw = Array.isArray(cells) && num(cells[i]) ? cells[i] : 0
    const valid = raw > 0
    const mv = valid ? Math.round(raw) : 0
    let cls = 'cell-item'
    if (!valid) {
      cls += ' invalid'
    } else if (maxMv !== null && mv === maxMv) {
      cls += ' max'
    } else if (minMv !== null && mv === minMv) {
      cls += ' min'
    }
    list.push({
      id: i,
      no: pad2(i + 1),
      text: valid ? String(mv) : '--',
      cls: cls
    })
  }
  return list
}

// 生成 28 路温度探头展示项
function buildTemps(temps) {
  const list = []
  for (let i = 0; i < TEMP_TOTAL; i++) {
    const raw = Array.isArray(temps) && num(temps[i]) ? temps[i] : null
    list.push({
      id: i,
      no: pad2(i + 1),
      text: raw === null ? '--' : raw.toFixed(1),
      valid: raw !== null
    })
  }
  return list
}

// 快照 → 页面展示字段全集（vehicle 总览 / battery 分析两页共用）
function formatSnapshot(snap) {
  const m = model.buildModel(snap)
  const stateText = stateLabel(m.state)
  const hasSoc = m.hasSoc
  const soc = m.soc || 0
  // 满电 100% 不显示小数（100.00 → 100），其余保留两位小数
  const socText = hasSoc ? (m.socFull ? '100' : soc.toFixed(2)) : '--'
  // 水涨船高：水位高度即 SOC%，充电时液面叠加波浪
  const waterPct = m.socFull ? 100 : soc
  const socWaterStyle = hasSoc ? 'height:' + waterPct + '%;' : 'height:0%;'
  const socWaveStyle = hasSoc ? 'bottom:' + waterPct + '%;' : 'bottom:0%;'
  // 电量分档配色：<20% 红 / 20%~50% 琥珀 / >=50% 绿
  const socLevelClass = m.socLevel === 'low' ? 'soc-low' : m.socLevel === 'mid' ? 'soc-mid' : ''
  const cellCountText = m.cellCount !== null && m.cellTotal !== null
    ? Math.round(m.cellCount) + '/' + Math.round(m.cellTotal)
    : '--'
  // 计算字段标识与公式：来源标注由设备端 meta 消息下发，APP 只负责展示；
  // tempDiff 为小程序侧派生量，设备端不广播，公式本地给出
  const meta = (snap && snap.meta) || {}
  const calc = {}
  const formulas = {}
  function mark(key, hasValue, fallbackFormula) {
    const info = meta[key]
    const isCalc = (info && info.calc) || !!fallbackFormula
    if (!hasValue || !isCalc) return
    calc[key] = true
    formulas[key] = (info && info.formula) || fallbackFormula || ''
  }
  mark('remain', m.remain !== null)
  mark('sum_v', m.sumV !== null)
  mark('vmax', m.vmax !== null)
  mark('vmin', m.vmin !== null)
  mark('vdiff', m.vdiff !== null)
  mark('tmax', m.tmax !== null)
  mark('tmin', m.tmin !== null)
  mark('tavg', m.tavg !== null)
  mark('tempDiff', m.tempDiff !== null, '最高温度 - 最低温度')
  mark('cells', m.cellCount !== null)
  if (calc.cells && meta.cells_total && meta.cells_total.formula) {
    formulas.cells = (formulas.cells ? formulas.cells + '；' : '') + meta.cells_total.formula
  }
  mark('probes', m.probes !== null)
  mark('state', !!m.state)
  mark('cons', m.cons !== null)

  return {
    // 整车状态
    readyText: stateText,
    stateText: stateText,
    charging: m.charging,
    onWater: m.onWater,
    socLevelClass: socLevelClass,
    socHasWater: hasSoc && soc > 0,
    readyPillClass: m.charging ? 'pill pill-charging' : m.ready ? 'pill pill-green' : 'pill',
    readyDotClass: m.ready ? 'dot dot-green' : 'dot',
    // BMS 汇总
    socText: socText,
    socWaterStyle: socWaterStyle,
    socWaveStyle: socWaveStyle,
    packVoltText: fixed(m.packV, 2),
    packCurText: fixed(m.cur, 2),
    packPowerText: fixed(m.pwr, 2),
    bmsPowerText: fixed(m.pwr, 2),
    bmsPackPowerText: fixed(m.packPwr, 1),
    bmsTempText: fixed(m.tmax, 1),
    bmsRemainText: fixed(m.remain, 1),
    bmsTotalText: fixed(m.total, 1),
    bmsBusVoltText: fixed(m.busV, 2),
    bmsSumVoltText: fixed(m.sumV, 2),
    bmsV12Text: fixed(m.v12, 1),
    rangeText: fixed(m.range, 1),
    sohText: round(m.soh),
    tripText: fixed(m.trip, 1),
    consText: fixed(m.cons, 1),
    sleepText: num(m.sleep) ? (m.sleep ? '休眠' : '不睡') : '--',
    bmsStatusText: m.online
      ? 'BMS 数据在线 · ' + stateText
      : 'BMS 数据未就绪（待协议解析）',
    bmsStatusDot: m.online ? 'dot dot-green' : 'dot',
    // 单体与温度
    cellMaxText: round(m.vmax),
    cellMinText: round(m.vmin),
    cellDiffText: round(m.vdiff),
    cellCountText: cellCountText,
    cells: buildCells(m.cells, m.vmax, m.vmin),
    tempMaxText: fixed(m.tmax, 1),
    tempMinText: fixed(m.tmin, 1),
    tempAvgText: fixed(m.tavg, 1),
    tempDiffText: fixed(m.tempDiff, 1),
    probeCountText: round(m.probes),
    temps: buildTemps(m.temps),
    // CAN 状态
    canModeText: m.can.mode || '--',
    canStateText: m.can.state || '--',
    canFpsText: round(m.can.fps),
    canTotalText: round(m.can.total),
    canIdsText: round(m.can.ids),
    canErrText: m.can.rec !== null && m.can.tec !== null
      ? Math.round(m.can.rec) + '/' + Math.round(m.can.tec)
      : '--',
    canExtText: round(m.can.ext),
    canLastText: m.can.last !== null && m.can.last >= 0 ? String(Math.round(m.can.last)) : '--',
    canUptimeText: fmtUptime(m.can.uptime),
    // 计算字段标识（true 时展示“算”标签）与公式（点击标签弹窗展示）
    calc: calc,
    formulas: formulas
  }
}

// 历史记录 → 历史卡片展示字段（数值缩放与文案在此）
function formatHistory(records) {
  const s = model.summarizeHistory(records)
  const hasBms = s.bmsCount > 0
  const hasEnergy = s.energyCount > 0
  function range(a, b, scale, digits) {
    if (a === null || b === null) return '--'
    return (a / scale).toFixed(digits) + '~' + (b / scale).toFixed(digits)
  }
  function fmtClock(w) {
    if (!num(w) || w <= 0) return '--'
    const d = new Date(w)
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes())
  }
  // 压差-SOC 趋势条：宽度按各箱平均压差相对最大值归一
  let maxAvg = 0
  for (let i = 0; i < s.vdiffSoc.length; i++) {
    if (s.vdiffSoc[i].avg > maxAvg) maxAvg = s.vdiffSoc[i].avg
  }
  const vdiffSoc = s.vdiffSoc.map(function (b) {
    return {
      label: b.label + '%',
      count: b.count,
      avgText: b.avg.toFixed(1),
      maxText: String(Math.round(b.max)),
      width: maxAvg > 0 ? Math.max(4, Math.round((b.avg / maxAvg) * 100)) : 0
    }
  })
  // 充电会话报告（最多展示最近 5 次）
  const chargeSessions = s.chargeSessions.slice(0, 5).map(function (x, idx) {
    const hasSoc = x.socStart !== null && x.socEnd !== null
    const hasTemp = x.tempMinC !== null && x.tempMaxC !== null
    return {
      key: x.endSeq ? String(x.endSeq) : String(idx),
      timeText: fmtClock(x.endW || x.startW),
      durationText: fmtUptime(x.durationSec),
      socText: hasSoc ? x.socStart.toFixed(1) + '→' + x.socEnd.toFixed(1) + '%' : '--',
      kwhText: x.kwh !== null ? x.kwh.toFixed(2) + ' kWh' : '--',
      curText: x.peakCurA !== null ? x.peakCurA.toFixed(1) + ' A' : '--',
      pwrText: x.peakPowerKw !== null ? x.peakPowerKw.toFixed(1) + ' kW' : '--',
      tempText: hasTemp ? x.tempMinC.toFixed(1) + '~' + x.tempMaxC.toFixed(1) + '℃' : '--'
    }
  })
  return {
    histCount: s.count ? String(s.count) : '--',
    histLastTime: relTime(s.lastWall),
    histSoc: range(s.socMin, s.socMax, 100, 2),
    histPackV: range(s.packVMin, s.packVMax, 100, 2),
    histCell: hasBms ? range(s.cellMin, s.cellMax, 1, 0) : '--',
    histTemp: range(s.tempMin, s.tempMax, 10, 1),
    histCur: s.curMax !== null ? (s.curMax / 10).toFixed(1) : '--',
    histCharging: hasBms ? s.chargeCount + '/' + s.bmsCount : '--',
    // 能量积分（协议 2.2）
    histChgKwh: hasEnergy ? (s.chgKwhRaw / 1000).toFixed(2) : '--',
    histDrvKwh: hasEnergy ? (s.drvKwhRaw / 1000).toFixed(2) : '--',
    histChgAh: hasEnergy ? (s.chgAhRaw / 100).toFixed(1) : '--',
    histChgTime: hasEnergy ? fmtUptime(s.chgSec) : '--',
    // 压差-SOC 趋势
    vdiffSoc: vdiffSoc,
    // 充电会话报告
    histChargeSessionCount: String(s.chargeSessions.length),
    chargeSessions: chargeSessions
  }
}

module.exports = {
  CELL_TOTAL: CELL_TOTAL,
  TEMP_TOTAL: TEMP_TOTAL,
  FL: FL,
  num: num,
  fixed: fixed,
  pad2: pad2,
  stateLabel: stateLabel,
  signalLevel: signalLevel,
  describeLink: describeLink,
  relTime: relTime,
  fmtUptime: fmtUptime,
  buildCells: buildCells,
  buildTemps: buildTemps,
  formatSnapshot: formatSnapshot,
  formatHistory: formatHistory
}
