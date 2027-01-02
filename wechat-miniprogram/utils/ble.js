// Cherry OBD BLE 连接管理
// 职责：适配器初始化/扫描/连接/特征订阅/命令分片写入/断线退避重连/消息分发
// 单例模块，页面通过 on/off 订阅事件，通过 getState/getSnapshot 读取最新状态

const protocol = require('./protocol.js')

const STORAGE_KEY = 'cherry_obd_last_device'
const SCAN_TIMEOUT_MS = 10000
const WRITE_CHUNK_SIZE = 20
// 断线重连退避：1s / 2s / 4s 共3次
const RECONNECT_DELAYS = [1000, 2000, 4000]
// 配对鉴权重试：等待用户在系统弹窗输入6位绑定码
const PAIR_RETRY_ATTEMPTS = 8
const PAIR_RETRY_DELAY_MS = 1000
// 历史统计同步：本地缓存上限、单次回传上限、超时收尾
const HIST_STORAGE_KEY = 'cherry_obd_stats'
const HIST_SEQ_KEY = 'cherry_obd_stats_seq'
// 历史记录 flags 的 Mock 演示标记（与固件 writeRecord 一致），一律不落库
const FL_MOCK = protocol.FL.MOCK
const HIST_MAX_RECORDS = 500
const HIST_SYNC_MAX = 200
const HIST_TIMEOUT_MS = 15000

// ===== 模块状态 =====
// idle | scanning | connecting | connected | reconnecting
let state = 'idle'
let adapterReady = false
let adapterAvailable = false
let scanning = false
let manualDisconnect = false
let reconnectAttempt = 0
let reconnectTimer = null
let scanTimer = null
let devicesEmitTimer = null

let deviceId = null
let deviceName = ''
let deviceFallbackName = ''
let serviceId = ''
let cmdCharId = ''
let dataCharId = ''
let statusCharId = ''
let connOpen = false

let lastDevice = null
let hello = null
let snapshot = null

// 历史统计同步状态与本地缓存
let histSync = null    // { expect, got, partial, nextSeq, lastContig, timer }
let histFrom = 0       // 本次请求的起始序号（hh到达时用于建同步上下文）
let statsCache = []    // 已同步记录（按序号升序，上限 HIST_MAX_RECORDS 条）
let currentBoot = null // 当前连接固件的开机计数（hello.boot）
let snapshotAnchor = null // 最近一帧m的时间锚点 { up: 设备运行ms, wall: 本机毫秒 }

// 扫描结果（deviceId -> { deviceId, name, rssi }）
let scannedMap = {}

const listeners = {}
let globalListenersReady = false

// ===== 事件总线 =====
function on(event, fn) {
  if (!listeners[event]) listeners[event] = []
  if (listeners[event].indexOf(fn) < 0) listeners[event].push(fn)
}

function off(event, fn) {
  const arr = listeners[event]
  if (!arr) return
  const idx = arr.indexOf(fn)
  if (idx >= 0) arr.splice(idx, 1)
}

function emit(event, payload) {
  const arr = listeners[event]
  if (!arr || !arr.length) return
  arr.slice().forEach(function (fn) {
    try {
      fn(payload)
    } catch (e) {
      console.error('[ble] listener error', event, e)
    }
  })
}

function setState(next) {
  state = next
  emit('state', getState())
}

// ===== 基础工具 =====
function promisify(fn) {
  return function (options) {
    return new Promise(function (resolve, reject) {
      fn(Object.assign({}, options || {}, {
        success: resolve,
        fail: reject
      }))
    })
  }
}

function mapError(err) {
  const code = err && err.errCode
  switch (code) {
    case 10000: return '未初始化蓝牙适配器'
    case 10001: return '当前蓝牙不可用，请检查手机蓝牙'
    case 10002: return '未找到指定设备'
    case 10003: return '连接失败'
    case 10004: return '未找到指定服务'
    case 10005: return '未找到指定特征值'
    case 10006: return '当前连接已断开'
    case 10007: return '当前特征值不支持此操作'
    case 10008: return '系统异常'
    case 10009: return '系统版本过低，不支持低功耗蓝牙'
    case 10012: return '连接超时'
    case 10013: return '设备标识无效'
    default: return (err && (err.message || err.errMsg)) || '蓝牙操作失败'
  }
}

function sleep(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms)
  })
}

function encodeUtf8(str) {
  const out = []
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    if (code < 0x80) {
      out.push(code)
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f))
    } else {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
    }
  }
  return new Uint8Array(out)
}

function decodeUtf8(buffer) {
  const bytes = new Uint8Array(buffer)
  let out = ''
  let i = 0
  while (i < bytes.length) {
    const b0 = bytes[i++]
    if (b0 < 0x80) {
      out += String.fromCharCode(b0)
    } else if (b0 >= 0xc0 && b0 < 0xe0 && i < bytes.length) {
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (bytes[i++] & 0x3f))
    } else if (b0 >= 0xe0 && b0 < 0xf0 && i + 1 < bytes.length) {
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f))
    } else {
      out += '\ufffd'
    }
  }
  return out
}

function loadLastDevice() {
  try {
    const saved = wx.getStorageSync(STORAGE_KEY)
    if (saved && saved.deviceId) {
      lastDevice = { deviceId: saved.deviceId, name: saved.name || '' }
    }
  } catch (e) {
    lastDevice = null
  }
}

function saveLastDevice() {
  if (!lastDevice) return
  try {
    wx.setStorageSync(STORAGE_KEY, lastDevice)
  } catch (e) {
    // 存储失败忽略
  }
}

loadLastDevice()

// ===== 历史统计：本地持久化 =====
function loadStats() {
  try {
    const v = wx.getStorageSync(HIST_STORAGE_KEY)
    const list = Array.isArray(v) ? v : []
    // 一次性清理存量 Mock 记录（早期联调时同步进来的 mock 1 数据）
    statsCache = list.filter(function (r) { return r && !(r.fl & FL_MOCK) })
    if (statsCache.length !== list.length) persistStats()
  } catch (e) {
    statsCache = []
  }
}

function loadStatsSeq() {
  try {
    const v = wx.getStorageSync(HIST_SEQ_KEY)
    return typeof v === 'number' && v >= 0 ? v : 0
  } catch (e) {
    return 0
  }
}

function saveStatsSeq(seq) {
  try {
    wx.setStorageSync(HIST_SEQ_KEY, seq)
  } catch (e) {
    // 存储失败忽略
  }
}

function persistStats() {
  try {
    wx.setStorageSync(HIST_STORAGE_KEY, statsCache)
  } catch (e) {
    // 存储失败忽略
  }
}

loadStats()

// 排序+去重+截断到上限（同步可能重复/跨多次追加）
function finalizeStats() {
  statsCache.sort(function (a, b) { return a.i - b.i })
  const out = []
  for (let i = 0; i < statsCache.length; i++) {
    if (i > 0 && statsCache[i].i === statsCache[i - 1].i) {
      out[out.length - 1] = statsCache[i]
      continue
    }
    out.push(statsCache[i])
  }
  if (out.length > HIST_MAX_RECORDS) {
    out.splice(0, out.length - HIST_MAX_RECORDS)
  }
  statsCache = out
}

// 记录墙钟时间：优先用固件记录的绝对时间 epoch（APP下发过才有），
// 否则退回锚点法（仅当前上电、且记录uptime在锚点之前时可估算）
function histWallTime(rec) {
  if (rec.e && rec.e >= protocol.TIME_VALID_EPOCH) return rec.e * 1000
  if (!snapshotAnchor || currentBoot === null || rec.b !== currentBoot) return 0
  const recUpMs = rec.u * 1000
  if (recUpMs > snapshotAnchor.up) return 0
  return snapshotAnchor.wall - (snapshotAnchor.up - recUpMs)
}

// 连接后自动请求设备端存储的统计记录（增量：从本机已同步序号之后开始）
function requestHistory() {
  if (state !== 'connected' || histSync) return
  histFrom = loadStatsSeq()
  writeCommand(protocol.buildHistCmd(histFrom, HIST_SYNC_MAX)).catch(function (err) {
    emit('error', { action: 'hist', message: mapError(err) })
  })
}

function onHistHeader(msg) {
  if (histSync) finishHistSync(true) // 上次未收完（断连/超时），先收尾
  const expect = typeof msg.n === 'number' && msg.n > 0 ? Math.floor(msg.n) : 0
  if (expect === 0) {
    emit('stats', { count: statsCache.length, added: 0 })
    return
  }
  histSync = {
    expect: expect,
    got: 0,
    added: 0,
    partial: null,
    partialGroups: 0, // 已收到的组位图：bit0=g0 bit1=g1
    // from>0 时设备保证 seq 连续等于 from+1；from=0 时以首条记录序号为起点
    nextSeq: histFrom > 0 ? histFrom + 1 : null,
    lastContig: null,
    timer: setTimeout(function () { finishHistSync(true) }, HIST_TIMEOUT_MS)
  }
}

function onHistRecord(msg) {
  if (!histSync) return
  const p = histSync.partial
  if (msg.g === 0) {
    // g0=元数据（序号/开机/运行秒/epoch/flags），作为本条记录合并起点
    histSync.partial = Object.assign({ i: msg.i, b: msg.b, u: msg.u, e: msg.e }, msg.d || {})
    histSync.partialGroups = 1
    return
  }
  // g1/g2 必须紧跟同序号的 g0，且 g1 必须已收到，否则视为丢包丢弃（缺口由下次同步补齐）
  if (!p || p.i !== msg.i) {
    histSync.partial = null
    histSync.partialGroups = 0
    return
  }
  if (msg.g === 1) {
    if (!(histSync.partialGroups & 1)) {
      histSync.partial = null
      histSync.partialGroups = 0
      return
    }
    Object.assign(p, msg.d || {})
    histSync.partialGroups |= 2
    return
  }
  if (msg.g !== 2) return
  if (!(histSync.partialGroups & 2)) {
    histSync.partial = null
    histSync.partialGroups = 0
    return
  }
  const rec = Object.assign(p, msg.d || {})
  histSync.partial = null
  histSync.partialGroups = 0
  if (histSync.nextSeq === null) {
    histSync.nextSeq = rec.i
  } else if (histSync.got === 0 && rec.i > histSync.nextSeq) {
    // 本次同步的第一条就超前：设备端更旧的记录已轮转删除，以首条为新起点
    histSync.nextSeq = rec.i
  }
  if (rec.i === histSync.nextSeq) {
    histSync.nextSeq = rec.i + 1
    histSync.lastContig = rec.i // 连续水位：只推进到最后一条无缺口的记录
  }
  rec.w = histWallTime(rec)
  // Mock 记录不入缓存，但连续水位照常推进（设备端不会重发）
  if (!(rec.fl & FL_MOCK)) {
    statsCache.push(rec)
    histSync.added++
  }
  histSync.got++
  if (histSync.got >= histSync.expect) finishHistSync(false)
}

function finishHistSync(timeout) {
  if (!histSync) return
  clearTimeout(histSync.timer)
  const added = histSync.added
  const lastContig = histSync.lastContig
  histSync = null
  finalizeStats()
  if (lastContig != null) saveStatsSeq(lastContig)
  persistStats()
  emit('stats', { count: statsCache.length, added: added, timeout: !!timeout })
}

// 导入外部备份恢复记录（换机/清缓存后用 .cob 备份回填）
// records: parseBackup 的结果；合并去重后持久化，水位只前进不后退
// resolve 语义：返回 { added, total }
function importStats(records) {
  const before = statsCache.length
  if (Array.isArray(records)) {
    for (let i = 0; i < records.length; i++) {
      const r = records[i]
      if (r && typeof r.i === 'number' && r.i > 0 && !(r.fl & FL_MOCK)) {
        statsCache.push(r)
      }
    }
  }
  finalizeStats()
  // 合并集内从最小序号开始的最大连续序号（导出的通常是连续段）
  let contig = 0
  if (statsCache.length) {
    let expect = statsCache[0].i
    contig = expect - 1
    for (let i = 0; i < statsCache.length; i++) {
      if (statsCache[i].i === expect) {
        contig = expect
        expect++
      } else if (statsCache[i].i > expect) {
        break
      }
    }
  }
  if (contig > loadStatsSeq()) saveStatsSeq(contig)
  persistStats()
  const added = Math.max(0, statsCache.length - before)
  emit('stats', { count: statsCache.length, added: added, imported: true })
  return { added: added, total: statsCache.length }
}

// ===== 适配器与全局监听 =====
function onAdapterStateChange(res) {
  adapterAvailable = !!(res && res.available)
  if (!adapterAvailable) {
    if (scanning) stopScanInternal()
    if (state === 'scanning') setState('idle')
  }
  emit('state', getState())
}

function onConnectionStateChange(res) {
  if (!res || res.deviceId !== deviceId) return
  if (res.connected) return
  connOpen = false
  // 仅处理已建立连接后的意外断开；连接过程中的失败由 connect() 捕获
  if (state !== 'connected' || manualDisconnect) return
  snapshot = null
  emit('snapshot', null)
  finishHistSync(true)
  scheduleReconnect()
}

function onCharacteristicValueChange(res) {
  if (!res || res.deviceId !== deviceId || !res.value) return
  const text = decodeUtf8(res.value)
  const msg = protocol.parseMessage(text)
  if (msg) handleMessage(msg)
}

function registerGlobalListeners() {
  if (globalListenersReady) return
  globalListenersReady = true
  wx.onBluetoothAdapterStateChange(onAdapterStateChange)
  wx.onBLEConnectionStateChange(onConnectionStateChange)
  wx.onBLECharacteristicValueChange(onCharacteristicValueChange)
}

async function ensureAdapter() {
  if (adapterReady) return
  const open = promisify(wx.openBluetoothAdapter)
  try {
    await open()
  } catch (err) {
    // 已初始化时 open 可能报错，读取状态确认是否可用
    let current = null
    try {
      current = await promisify(wx.getBluetoothAdapterState)()
    } catch (e) {
      current = null
    }
    if (!current || !current.available) {
      throw err
    }
  }
  adapterReady = true
  registerGlobalListeners()
  try {
    const st = await promisify(wx.getBluetoothAdapterState)()
    adapterAvailable = !!(st && st.available)
  } catch (e) {
    adapterAvailable = true
  }
}

// ===== 扫描 =====
function emitDevices() {
  const list = Object.keys(scannedMap).map(function (key) {
    return scannedMap[key]
  })
  emit('devices', list)
}

function scheduleEmitDevices() {
  if (devicesEmitTimer) return
  devicesEmitTimer = setTimeout(function () {
    devicesEmitTimer = null
    emitDevices()
  }, 200)
}

function onDeviceFound(res) {
  if (!scanning) return
  const list = (res && res.devices) || []
  let changed = false
  list.forEach(function (dev) {
    if (!dev || !dev.deviceId) return
    const name = dev.localName || dev.name || ''
    // 仅保留 CherryOBD-xxxx 设备
    if (name.indexOf(protocol.DEVICE_PREFIX) !== 0) return
    const rssi = typeof dev.RSSI === 'number' ? dev.RSSI : -127
    const prev = scannedMap[dev.deviceId]
    if (!prev) {
      scannedMap[dev.deviceId] = { deviceId: dev.deviceId, name: name, rssi: rssi }
      changed = true
    } else {
      if (rssi !== prev.rssi) {
        prev.rssi = rssi
        changed = true
      }
      if (!prev.name && name) {
        prev.name = name
        changed = true
      }
    }
  })
  if (changed) scheduleEmitDevices()
}

function stopScanInternal() {
  if (scanTimer) {
    clearTimeout(scanTimer)
    scanTimer = null
  }
  const wasScanning = scanning
  scanning = false
  wx.offBluetoothDeviceFound && wx.offBluetoothDeviceFound()
  if (wasScanning) {
    try {
      wx.stopBluetoothDevicesDiscovery({ fail: function () {} })
    } catch (e) {
      // 忽略停止失败
    }
  }
}

async function startScan() {
  try {
    await ensureAdapter()
    stopScanInternal()
    scannedMap = {}
    emit('devices', [])
    wx.onBluetoothDeviceFound(onDeviceFound)
    scanning = true
    try {
      // 优先按服务 UUID 过滤
      await promisify(wx.startBluetoothDevicesDiscovery)({
        services: [protocol.SERVICE_UUID],
        allowDuplicatesKey: true,
        powerLevel: 'high'
      })
    } catch (err) {
      // 部分机型不支持服务过滤，降级为全量扫描（本地按名称前缀过滤）
      await promisify(wx.startBluetoothDevicesDiscovery)({
        allowDuplicatesKey: true,
        powerLevel: 'high'
      })
    }
    if (state !== 'connected') {
      setState('scanning')
    } else {
      emit('state', getState())
    }
    scanTimer = setTimeout(function () {
      scanTimer = null
      stopScan()
    }, SCAN_TIMEOUT_MS)
  } catch (err) {
    scanning = false
    emit('error', { action: 'scan', message: mapError(err) })
    emit('state', getState())
  }
}

function stopScan() {
  if (!scanning && !scanTimer) return
  stopScanInternal()
  if (state === 'scanning') {
    setState('idle')
  } else {
    emit('state', getState())
  }
}

// ===== 连接与特征订阅 =====
async function writeCommand(text) {
  if (!deviceId || !serviceId || !cmdCharId) {
    throw new Error('设备未连接')
  }
  // 末尾追加换行，固件按换行丢弃失败残留的分片，便于重试同步
  const bytes = encodeUtf8(text + '\n')
  for (let offset = 0; offset < bytes.length; offset += WRITE_CHUNK_SIZE) {
    const chunk = bytes.slice(offset, offset + WRITE_CHUNK_SIZE)
    await promisify(wx.writeBLECharacteristicValue)({
      deviceId: deviceId,
      serviceId: serviceId,
      characteristicId: cmdCharId,
      value: chunk.buffer,
      writeType: 'write'
    })
  }
}

// 执行需要配对鉴权的BLE操作：首次失败通常表示系统正在弹出配对框，
// 等待用户输入标签上的6位绑定码后重试
async function waitAuth(id, fn, failText) {
  for (let attempt = 0; attempt < PAIR_RETRY_ATTEMPTS; attempt++) {
    try {
      return await fn()
    } catch (err) {
      if (attempt === 0) {
        emit('pairing', { deviceId: id })
      }
      if (!connOpen || deviceId !== id) {
        throw new Error('配对失败或连接已断开，请重新连接并输入标签上的 6 位绑定码')
      }
      await sleep(PAIR_RETRY_DELAY_MS)
    }
  }
  throw new Error(failText + '失败：请确认已输入标签上的 6 位绑定码后重试')
}

function resetLink() {
  deviceId = null
  deviceName = ''
  deviceFallbackName = ''
  serviceId = ''
  cmdCharId = ''
  dataCharId = ''
  statusCharId = ''
  connOpen = false
  hello = null
  snapshot = null
}

async function connectAndSetup(id) {
  await promisify(wx.createBLEConnection)({ deviceId: id, timeout: 10000 })
  connOpen = true
  deviceId = id

  // 协商 MTU（iOS 自动协商，失败可忽略；命令分片写入兜底）
  try {
    await promisify(wx.setBLEMTU)({ deviceId: id, mtu: 512 })
  } catch (e) {
    // 忽略
  }

  const svcRes = await promisify(wx.getBLEDeviceServices)({ deviceId: id })
  const services = (svcRes && svcRes.services) || []
  let svc = null
  for (let i = 0; i < services.length; i++) {
    if (String(services[i].uuid).toLowerCase() === protocol.SERVICE_UUID) {
      svc = services[i]
      break
    }
  }
  if (!svc) throw new Error('未找到 Cherry OBD 服务')
  serviceId = svc.uuid

  const chrRes = await promisify(wx.getBLEDeviceCharacteristics)({
    deviceId: id,
    serviceId: serviceId
  })
  const chars = (chrRes && chrRes.characteristics) || []
  function findChar(uuid) {
    for (let i = 0; i < chars.length; i++) {
      if (String(chars[i].uuid).toLowerCase() === uuid) return chars[i]
    }
    return null
  }
  const cmdChar = findChar(protocol.CMD_UUID)
  const dataChar = findChar(protocol.DATA_UUID)
  const statusChar = findChar(protocol.STATUS_UUID)
  if (!cmdChar || !dataChar || !statusChar) throw new Error('设备特征不完整')
  cmdCharId = cmdChar.uuid
  dataCharId = dataChar.uuid
  statusCharId = statusChar.uuid

  // 订阅 Data（快照/原始帧/ack）通知
  await waitAuth(id, () => promisify(wx.notifyBLECharacteristicValueChange)({
    deviceId: id,
    serviceId: serviceId,
    characteristicId: dataCharId,
    state: true
  }), '启用数据通知')

  // 读取 Status 获取 hello（值通过通知回调到达）；
  // 该特征要求配对鉴权，未配对时手机系统会弹出配对框要求输入标签上的6位绑定码
  await waitAuth(id, () => promisify(wx.readBLECharacteristicValue)({
    deviceId: id,
    serviceId: serviceId,
    characteristicId: statusCharId
  }), '配对鉴权')

  // 订阅 Status（hello）通知
  await waitAuth(id, () => promisify(wx.notifyBLECharacteristicValueChange)({
    deviceId: id,
    serviceId: serviceId,
    characteristicId: statusCharId,
    state: true
  }), '启用状态通知')

  // 开启 BMS 推送（Cmd 特征要求已鉴权配对）
  await waitAuth(id, () => writeCommand(protocol.CMD_SUB), '配对鉴权')

  lastDevice = {
    deviceId: id,
    name: deviceName || deviceFallbackName || (lastDevice && lastDevice.deviceId === id ? lastDevice.name : '') || 'CherryOBD'
  }
  saveLastDevice()
  reconnectAttempt = 0
  setState('connected')

  // 下发本机时间（设备熄火断电后丢失，重连必发；固件记录据此写 epoch）
  try {
    await writeCommand(protocol.buildTimeCmd(Date.now() / 1000))
  } catch (err) {
    emit('error', { action: 'time', message: mapError(err) })
  }

  // 自动同步设备端存储的统计记录（首次全量，之后增量）
  requestHistory()
}

async function connect(id, fallbackName) {
  if (!id) return
  try {
    await ensureAdapter()
    manualDisconnect = false
    reconnectAttempt = 0
    clearReconnectTimer()
    stopScanInternal()
    if (state === 'scanning') emit('state', getState())

    deviceFallbackName = fallbackName || (lastDevice && lastDevice.deviceId === id ? lastDevice.name : '') || ''
    deviceName = deviceFallbackName
    deviceId = id
    setState('connecting')
    try {
      await connectAndSetup(id)
    } catch (err) {
      if (connOpen) {
        try {
          await promisify(wx.closeBLEConnection)({ deviceId: id })
        } catch (e) {
          // 忽略关闭失败
        }
      }
      resetLink()
      setState('idle')
      emit('error', { action: 'connect', message: mapError(err) })
    }
  } catch (err) {
    setState('idle')
    emit('error', { action: 'connect', message: mapError(err) })
  }
}

async function disconnect() {
  manualDisconnect = true
  clearReconnectTimer()
  reconnectAttempt = 0
  const id = deviceId
  resetLink()
  setState('idle')
  if (id) {
    try {
      await promisify(wx.closeBLEConnection)({ deviceId: id })
    } catch (e) {
      // 忽略关闭失败
    }
  }
}

// ===== 断线重连 =====
function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
}

function scheduleReconnect() {
  if (manualDisconnect || !deviceId) return
  if (reconnectAttempt >= RECONNECT_DELAYS.length) {
    onReconnectFailed()
    return
  }
  const delay = RECONNECT_DELAYS[reconnectAttempt]
  reconnectAttempt++
  setState('reconnecting')
  clearReconnectTimer()
  reconnectTimer = setTimeout(async function () {
    reconnectTimer = null
    if (manualDisconnect || !deviceId) return
    const id = deviceId
    connOpen = false
    // 清理旧连接句柄后重建
    try {
      await promisify(wx.closeBLEConnection)({ deviceId: id })
    } catch (e) {
      // 忽略
    }
    try {
      await connectAndSetup(id)
    } catch (err) {
      emit('error', { action: 'reconnect', message: mapError(err) })
      scheduleReconnect()
    }
  }, delay)
}

function onReconnectFailed() {
  const id = deviceId
  resetLink()
  setState('idle')
  emit('reconnect_failed')
  wx.showToast({ title: '连接断开，重连失败', icon: 'none' })
  if (id) {
    try {
      wx.closeBLEConnection({ deviceId: id, fail: function () {} })
    } catch (e) {
      // 忽略
    }
  }
  setTimeout(function () {
    wx.switchTab({
      url: '/pages/device/device',
      fail: function () {}
    })
  }, 600)
}

// ===== 消息处理 =====
function handleMessage(msg) {
  if (msg.t === 'hello') {
    hello = msg
    if (!protocol.isProtocolCompatible(msg)) {
      emit('error', {
        action: 'hello',
        message: '固件协议版本不兼容（设备 ' + (msg.proto || '未知') + '，需 ' + protocol.PROTO_VERSION + ' 主版本）'
      })
    }
    if (msg.name) {
      deviceName = msg.name
      if (deviceId) {
        lastDevice = { deviceId: deviceId, name: msg.name }
        saveLastDevice()
      }
    }
    currentBoot = typeof msg.boot === 'number' ? msg.boot : null
    emit('hello', hello)
    emit('state', getState())
  } else if (msg.t === 'm') {
    snapshotAnchor = { up: typeof msg.ms === 'number' ? msg.ms : 0, wall: Date.now() }
    snapshot = protocol.applySnapshot(snapshot, msg, Date.now())
    emit('snapshot', snapshot)
  } else if (msg.t === 'bs' || msg.t === 'c' || msg.t === 'tp' || msg.t === 'can') {
    // 明细先到、汇总m最后到，统一在m时刷新页面
    snapshot = protocol.applySnapshot(snapshot, msg, Date.now())
  } else if (msg.t === 'meta') {
    // 字段来源标注（直接采集/计算+公式）：合并进快照；已有数据时立即刷新标识，
    // 尚无数据时等首个 m 快照一起触发，避免误报“数据延迟”
    const hadData = !!(snapshot && snapshot.recvAt)
    snapshot = protocol.applySnapshot(snapshot, msg, Date.now())
    if (hadData) emit('snapshot', snapshot)
  } else if (msg.t === 'hh') {
    onHistHeader(msg)
  } else if (msg.t === 'h') {
    onHistRecord(msg)
  } else if (msg.t === 'hd') {
    finishHistSync(false)
  } else if (msg.t === 'f') {
    emit('frame', msg)
  } else if (msg.t === 'ack') {
    emit('ack', msg)
  }
}

// ===== 对外状态与命令 =====
function getState() {
  return {
    state: state,
    deviceId: deviceId,
    deviceName: deviceName || deviceFallbackName,
    hello: hello,
    scanning: scanning,
    adapterAvailable: adapterAvailable,
    lastDevice: lastDevice
  }
}

function getSnapshot() {
  return snapshot
}

// 已同步的历史统计记录（按序号升序，最多500条）
function getStats() {
  return statsCache
}

function isAdapterAvailable() {
  return adapterAvailable
}

// 发送订阅命令（重连后可手动补发）
async function sendSub() {
  try {
    await writeCommand(protocol.CMD_SUB)
    return true
  } catch (err) {
    emit('error', { action: 'sub', message: mapError(err) })
    return false
  }
}

// 嗅探开关（调试用）
async function setSniff(on, ids, rate) {
  try {
    await writeCommand(protocol.buildSniffCmd(on, ids, rate))
    return true
  } catch (err) {
    emit('error', { action: 'sniff', message: mapError(err) })
    return false
  }
}

module.exports = {
  on: on,
  off: off,
  startScan: startScan,
  stopScan: stopScan,
  connect: connect,
  disconnect: disconnect,
  getState: getState,
  getSnapshot: getSnapshot,
  getStats: getStats,
  importStats: importStats,
  isAdapterAvailable: isAdapterAvailable,
  sendSub: sendSub,
  setSniff: setSniff
}
