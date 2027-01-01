// 展示层格式化：连接状态描述 + 快照字段统一映射（vehicle/battery 共用）
// 页面字段的取值/回退/单位换算单源在此，页面只负责 setData，新增数据页零复制

const CELL_TOTAL = 106
const TEMP_TOTAL = 28

// 历史记录 flags 数据组标志位（固件 writeRecord 同步定义）
const FL = {
  BMS: 1,
  OBD: 2,
  CAN: 4,
  MOCK: 8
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

// 快照 → 页面展示字段全集（vehicle/battery 两页共用）
// 同义 key 双产出以兼容两页既有 wxml：packPowerText=bmsPowerText、
// bmsTempText=tempMaxText、readyText=stateText
function formatSnapshot(snap) {
  const fields = (snap && snap.fields) || {}
  const bms = (snap && snap.bms) || {}
  const can = (snap && snap.can) || {}
  const cells = (snap && snap.cells) || []
  const temps = (snap && snap.temps) || []

  const bmsOnline = Object.keys(bms).length > 0
  const stateText = typeof bms.state === 'string' && bms.state ? bms.state : '--'
  const ready = stateText === 'READY'
  const hasSoc = num(bms.soc)
  const soc = hasSoc ? Math.max(0, Math.min(100, bms.soc)) : 0
  const deg = (soc * 3.6).toFixed(1)
  const ringStyle = hasSoc
    ? 'background: conic-gradient(var(--green) 0deg, var(--green) ' +
      deg +
      'deg, #e8efeb ' +
      deg +
      'deg);'
    : ''
  const cellText = num(bms.cells) && num(bms.cells_total)
    ? Math.round(bms.cells) + '/' + Math.round(bms.cells_total)
    : '--'
  const tempDiff = num(bms.tmax) && num(bms.tmin) ? (bms.tmax - bms.tmin).toFixed(1) : '--'

  return {
    // OBD 字段
    speedText: round(fields.spd),
    rpmText: round(fields.rpm),
    coolText: round(fields.cool),
    voltText: fixed(fields.volt, 1),
    // 整车状态
    readyText: stateText,
    stateText: stateText,
    readyPillClass: ready ? 'pill pill-green' : 'pill',
    readyDotClass: ready ? 'dot dot-green' : 'dot',
    // BMS 汇总
    socText: fixed(bms.soc, 1),
    socRingStyle: ringStyle,
    packVoltText: fixed(bms.pack_v, 2),
    packCurText: fixed(bms.cur, 2),
    packPowerText: fixed(bms.pwr, 2),
    bmsPowerText: fixed(bms.pwr, 2),
    bmsPackPowerText: fixed(bms.pack_pwr, 1),
    bmsTempText: fixed(bms.tmax, 1),
    bmsRemainText: fixed(bms.remain, 1),
    bmsTotalText: fixed(bms.total, 1),
    bmsBusVoltText: fixed(bms.bus_v, 2),
    bmsSumVoltText: fixed(bms.sum_v, 2),
    bmsV12Text: fixed(bms.v12, 1),
    rangeText: fixed(bms.range, 1),
    sohText: round(bms.soh),
    tripText: fixed(bms.trip, 1),
    consText: fixed(bms.cons, 1),
    sleepText: num(bms.sleep) ? (bms.sleep ? '休眠' : '不睡') : '--',
    bmsStatusText: bmsOnline
      ? 'BMS 数据在线 · ' + stateText
      : 'BMS 数据未就绪（待协议解析）',
    bmsStatusDot: bmsOnline ? 'dot dot-green' : 'dot',
    // 单体与温度
    cellMaxText: round(bms.vmax),
    cellMinText: round(bms.vmin),
    cellDiffText: round(bms.vdiff),
    cellCountText: cellText,
    cells: buildCells(cells, bms.vmax, bms.vmin),
    tempMaxText: fixed(bms.tmax, 1),
    tempMinText: fixed(bms.tmin, 1),
    tempAvgText: fixed(bms.tavg, 1),
    tempDiffText: tempDiff,
    probeCountText: round(bms.probes),
    temps: buildTemps(temps),
    // CAN 状态
    canModeText: typeof can.mode === 'string' ? can.mode : '--',
    canStateText: typeof can.state === 'string' ? can.state : '--',
    canFpsText: round(can.fps),
    canTotalText: round(can.total),
    canIdsText: round(can.ids),
    canErrText: num(can.rec) && num(can.tec)
      ? Math.round(can.rec) + '/' + Math.round(can.tec)
      : '--',
    canExtText: round(can.ext),
    canLastText: num(can.last) && can.last >= 0 ? String(Math.round(can.last)) : '--',
    canUptimeText: fmtUptime(can.uptime)
  }
}

module.exports = {
  CELL_TOTAL: CELL_TOTAL,
  TEMP_TOTAL: TEMP_TOTAL,
  FL: FL,
  num: num,
  fixed: fixed,
  pad2: pad2,
  signalLevel: signalLevel,
  describeLink: describeLink,
  relTime: relTime,
  fmtUptime: fmtUptime,
  buildCells: buildCells,
  buildTemps: buildTemps,
  formatSnapshot: formatSnapshot
}
