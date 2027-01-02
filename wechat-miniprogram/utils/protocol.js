// Cherry OBD BLE 协议常量与消息处理（协议 2.2：仅 BMS 数据 + 字段来源标注 + 能量积分）
// 固件 GATT 服务：a1b20001-c3d4-4e5f-8a6b-7c8d9e0f1a2b
// Cmd(写) / Data(通知) / Status(读+通知) 仅第一段末位不同

const SERVICE_UUID = 'a1b20001-c3d4-4e5f-8a6b-7c8d9e0f1a2b'
const CMD_UUID = 'a1b20002-c3d4-4e5f-8a6b-7c8d9e0f1a2b'
const DATA_UUID = 'a1b20003-c3d4-4e5f-8a6b-7c8d9e0f1a2b'
const STATUS_UUID = 'a1b20004-c3d4-4e5f-8a6b-7c8d9e0f1a2b'

// 设备名前缀：CherryOBD-XXXX（MAC后4位）
const DEVICE_PREFIX = 'CherryOBD-'

// 协议版本（语义化 x.y.z）：x 不兼容变更，y 新增字段/命令，z 修复
// 与固件 config.h 的 PROTO_VERSION 保持一致；仅要求主版本 x 相同
const PROTO_VERSION = '2.2.0'
const PROTO_VERSION_MAJOR = 2

// 时间有效性下限（2020-01-01 UTC），早于此视为设备时间未设置
const TIME_VALID_EPOCH = 1577836800

// 历史记录 flags 位定义（与固件 stats_store.cpp writeRecord 一致）
// bit0=BMS有效 bit1=本周期有CAN帧 bit2=MOCK
const FL = {
  BMS: 1,
  CAN: 2,
  MOCK: 4
}

// BMS 汇总数值字段（单位：SOC/SOH %，电量 kWh，电压 V，电流 A，功率 kW，续航/里程 km，
// 单体电压 mV，温度 ℃）
const BMS_NUM_KEYS = [
  'soc', 'remain', 'total', 'pack_v', 'bus_v', 'sum_v', 'cur', 'pwr', 'pack_pwr',
  'soh', 'range', 'trip', 'vmax', 'vmin', 'vdiff', 'tmax', 'tmin', 'tavg',
  'cells', 'cells_total', 'probes', 'v12', 'cons', 'sleep'
]
// CAN 状态数值字段：fps 帧/s，total 总帧数，ids 唯一ID数，rec/tec 错误计数，ext 扩展帧数，
// last 最后一帧距今毫秒（-1 表示未收到过），uptime 运行秒数
const CAN_NUM_KEYS = ['fps', 'total', 'ids', 'rec', 'tec', 'ext', 'last', 'uptime']

// 订阅命令：开启 BMS 推送（协议 2.0 起仅 BMS）
const CMD_SUB = '{"c":"sub","bms":1}'

// 历史统计同步命令：from=本机已同步到的序号（0=全量），n=单次最多回传条数
// 设备回传 {"t":"hh",...} 头 + n条 {"t":"h",...}（g0/g1/g2三包）+ {"t":"hd"} 结束
function buildHistCmd(from, n) {
  return JSON.stringify({
    c: 'hist',
    from: from || 0,
    n: n || 200
  })
}

// 下发本机时间：设备熄火断电后时间丢失，每次上电重连需重发
function buildTimeCmd(epoch) {
  return JSON.stringify({
    c: 'time',
    epoch: Math.floor(epoch || Date.now() / 1000)
  })
}

// 嗅探命令（调试用）：on 开关，ids 过滤列表，rate 每秒最多转发帧数
function buildSniffCmd(on, ids, rate) {
  return JSON.stringify({
    c: 'sniff',
    on: on ? 1 : 0,
    ids: ids || [],
    rate: rate || 20
  })
}

// 解析文本消息，非法JSON返回null
function parseMessage(raw) {
  if (!raw) return null
  try {
    const msg = JSON.parse(raw)
    if (!msg || typeof msg !== 'object') return null
    return msg
  } catch (e) {
    return null
  }
}

// 校验 hello 中的协议版本（x.y.z字符串）：主版本一致即兼容
function isProtocolCompatible(msg) {
  if (!msg || typeof msg.proto !== 'string') return false
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(msg.proto)
  return !!m && parseInt(m[1], 10) === PROTO_VERSION_MAJOR
}

function isNum(v) {
  return typeof v === 'number' && isFinite(v)
}

function pickNums(raw, keys) {
  const out = {}
  if (!raw || typeof raw !== 'object') return out
  keys.forEach(function (key) {
    if (isNum(raw[key])) out[key] = raw[key]
  })
  return out
}

function parseBms(raw) {
  if (!raw || typeof raw !== 'object') return null
  const out = pickNums(raw, BMS_NUM_KEYS)
  if (typeof raw.state === 'string') out.state = raw.state
  return Object.keys(out).length ? out : null
}

function parseCan(raw) {
  if (!raw || typeof raw !== 'object') return null
  const out = pickNums(raw, CAN_NUM_KEYS)
  if (typeof raw.mode === 'string') out.mode = raw.mode
  if (typeof raw.state === 'string') out.state = raw.state
  return Object.keys(out).length ? out : null
}

// 字段来源标注：{t:'meta',d:{key:'r'|'c:公式'}} → {key:{calc:bool, formula}}
// r=直接采集，c:后为设备端给出的计算公式（中文文本，APP 仅展示）
function parseMeta(raw) {
  const out = {}
  const d = raw && raw.d
  if (!d || typeof d !== 'object') return out
  Object.keys(d).forEach(function (key) {
    const v = d[key]
    if (typeof v !== 'string') return
    if (v === 'r') {
      out[key] = { calc: false, formula: '' }
    } else if (v.indexOf('c:') === 0) {
      out[key] = { calc: true, formula: v.slice(2) }
    }
  })
  return out
}

function emptySnapshot() {
  return { bms: null, cells: [], temps: [], can: null, meta: {}, ms: 0, recvAt: 0 }
}

// 合并消息到快照：
// m  -> 1Hz 心跳（ms 为设备运行毫秒，兼容旧格式中直接携带的 bms）
// bs -> BMS 汇总分组（g=0/1/2，按 g 合并，g=0 或 clear 重置）
// c  -> 单体电压分片 {t:'c', o:起始编号, v:[...mV]}，v为空表示清空
// tp -> 温度分片 {t:'tp', o:起始探头号, v:[...℃]}，v为空表示清空
// can-> CAN状态 {t:'can', ...}
function applySnapshot(prev, msg, recvAt) {
  const base = prev
    ? Object.assign({}, prev, {
        cells: prev.cells || [],
        temps: prev.temps || [],
        bms: prev.bms || null,
        can: prev.can || null,
        meta: prev.meta || {}
      })
    : emptySnapshot()
  if (!msg || typeof msg !== 'object') return base

  if (msg.t === 'm') {
    // 兼容旧格式：m 中直接携带 bms
    if (Object.prototype.hasOwnProperty.call(msg, 'bms')) {
      base.bms = parseBms(msg.bms)
    }
    base.ms = isNum(msg.ms) ? msg.ms : 0
    base.recvAt = recvAt
    return base
  }

  if (msg.t === 'bs') {
    if (msg.clear) {
      base.bms = null
    } else if (msg.d && typeof msg.d === 'object') {
      const partial = parseBms(msg.d) || {}
      const cur = msg.g === 0 || !base.bms ? {} : base.bms
      const merged = Object.assign({}, cur, partial)
      base.bms = Object.keys(merged).length ? merged : null
    }
    base.recvAt = recvAt
    return base
  }

  if (msg.t === 'c') {
    if (!Array.isArray(msg.v) || msg.v.length === 0) {
      base.cells = []
    } else {
      const cells = (base.cells || []).slice()
      const offset = isNum(msg.o) && msg.o >= 0 ? Math.floor(msg.o) : 0
      msg.v.forEach(function (v, i) {
        cells[offset + i] = isNum(v) && v > 0 ? v : 0
      })
      base.cells = cells
    }
    base.recvAt = recvAt
    return base
  }

  if (msg.t === 'tp') {
    if (!Array.isArray(msg.v) || msg.v.length === 0) {
      base.temps = []
    } else {
      const temps = (base.temps || []).slice()
      const offset = isNum(msg.o) && msg.o >= 0 ? Math.floor(msg.o) : 0
      msg.v.forEach(function (v, i) {
        temps[offset + i] = isNum(v) ? v : null
      })
      base.temps = temps
    }
    base.recvAt = recvAt
    return base
  }

  if (msg.t === 'can') {
    base.can = parseCan(msg)
    base.recvAt = recvAt
    return base
  }

  if (msg.t === 'meta') {
    base.meta = Object.assign({}, base.meta || {}, parseMeta(msg))
    return base
  }

  return base
}

module.exports = {
  SERVICE_UUID: SERVICE_UUID,
  CMD_UUID: CMD_UUID,
  DATA_UUID: DATA_UUID,
  STATUS_UUID: STATUS_UUID,
  DEVICE_PREFIX: DEVICE_PREFIX,
  PROTO_VERSION: PROTO_VERSION,
  PROTO_VERSION_MAJOR: PROTO_VERSION_MAJOR,
  FL: FL,
  BMS_NUM_KEYS: BMS_NUM_KEYS,
  CAN_NUM_KEYS: CAN_NUM_KEYS,
  CMD_SUB: CMD_SUB,
  TIME_VALID_EPOCH: TIME_VALID_EPOCH,
  buildSniffCmd: buildSniffCmd,
  buildHistCmd: buildHistCmd,
  buildTimeCmd: buildTimeCmd,
  parseMessage: parseMessage,
  parseMeta: parseMeta,
  isProtocolCompatible: isProtocolCompatible,
  applySnapshot: applySnapshot
}
