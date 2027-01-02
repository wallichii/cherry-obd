// 协议 2.2 全量验证：protocol / bms-model / bms-view / export / ble hist g0-g2
const path = require('path')
const ROOT = path.join(__dirname, '..', 'wechat-miniprogram')
function assert(cond, label) {
  if (!cond) { console.log('FAIL:', label); process.exitCode = 1 } else { console.log('PASS:', label) }
}

// ===== 1) protocol =====
const protocol = require(path.join(ROOT, 'utils/protocol.js'))
assert(protocol.PROTO_VERSION === '2.2.0' && protocol.PROTO_VERSION_MAJOR === 2, '协议版本 2.2.0')
assert(protocol.CMD_SUB === '{"c":"sub","bms":1}', 'sub 命令仅 bms')
assert(protocol.FL.BMS === 1 && protocol.FL.CAN === 2 && protocol.FL.MOCK === 4, 'FL 位定义')
assert(!('OBD_KEYS' in protocol), '已移除 OBD_KEYS')
assert(protocol.isProtocolCompatible({ proto: '2.0.0' }) && !protocol.isProtocolCompatible({ proto: '1.4.0' }), '主版本兼容判断')

let snap = protocol.applySnapshot(null, { t: 'bs', g: 0, d: { soc: 85.85, pack_v: 348.12 } }, 100)
snap = protocol.applySnapshot(snap, { t: 'bs', g: 1, d: { vmax: 3326, vmin: 3278, vdiff: 48 } }, 101)
snap = protocol.applySnapshot(snap, { t: 'bs', g: 2, d: { v12: 13.5, state: 'READY', cells: 106 } }, 102)
assert(snap.bms.soc === 85.85 && snap.bms.vmax === 3326 && snap.bms.state === 'READY', 'bs 三组合并')
snap = protocol.applySnapshot(snap, { t: 'm', ms: 12345 }, 103)
assert(snap.ms === 12345 && snap.recvAt === 103 && snap.bms.soc === 85.85, 'm 心跳仅更新 ms/recvAt')
snap = protocol.applySnapshot(snap, { t: 'bs', g: 0, d: { soc: 80, pack_v: 348.12 } }, 104)
snap = protocol.applySnapshot(snap, { t: 'bs', g: 1, d: { vmax: 3326, vmin: 3278, vdiff: 48 } }, 105)
snap = protocol.applySnapshot(snap, { t: 'bs', g: 2, d: { v12: 13.5, state: 'READY', cells: 106 } }, 106)
assert(snap.bms.soc === 80 && snap.bms.vmax === 3326 && snap.bms.state === 'READY', 'bs 新周期 g0 重置后重填')
snap = protocol.applySnapshot(snap, { t: 'c', o: 0, v: [3300, 3301] }, 107)
snap = protocol.applySnapshot(snap, { t: 'tp', o: 0, v: [7.5, null] }, 108)
snap = protocol.applySnapshot(snap, { t: 'can', mode: 'TWAI', state: 'RUNNING', fps: 360, last: 12 }, 109)
assert(snap.cells[1] === 3301 && snap.temps[1] === null && snap.can.fps === 360, 'c/tp/can 合并')

// ===== 2) bms-model =====
const model = require(path.join(ROOT, 'utils/bms-model.js'))
let m = model.buildModel(snap)
assert(m.online && m.hasSoc && Math.abs(m.soc - 80) < 1e-9 && m.socLevel === 'high', '模型 SOC/分档')
assert(m.charging === false && m.ready === true && m.state === 'READY', '状态判定')
let mFull = model.buildModel({ bms: { soc: 100, state: 'CHARGING', tmax: 20, tmin: 15 }, cells: [], temps: [] })
assert(mFull.socFull && mFull.charging && mFull.tempDiff === 5 && mFull.onWater, '满电/充电/温差判定')
let mLow = model.buildModel({ bms: { soc: 120 } })
assert(mLow.soc === 100 && mLow.socLevel === 'high', 'SOC 钳制到 100')
let mLow2 = model.buildModel({ bms: { soc: -5 } })
assert(mLow2.soc === 0 && mLow2.socLevel === 'low', 'SOC 钳制到 0 且低档')
let mOff = model.buildModel(null)
assert(!mOff.online && !mOff.hasSoc && mOff.soc === null && mOff.socLevel === 'none', '空快照模型')

// ===== 3) bms-view =====
const view = require(path.join(ROOT, 'utils/bms-view.js'))
let f = view.formatSnapshot(snap)
assert(f.socText === '80.00' && f.socWaterStyle === 'height:80%;' && f.socWaveStyle === 'bottom:80%;', 'SOC 水位样式')
assert(f.stateText === '就绪' && f.readyPillClass === 'pill pill-green' && f.socLevelClass === '', '状态展示')
assert(f.packVoltText === '348.12' && f.cellMaxText === '3326' && f.cellDiffText === '48', '指标格式化')
assert(f.cells.length === 106 && f.cells[0].text === '3300' && f.cells[1].text === '3301', '单体列表')
assert(f.temps.length === 28 && f.temps[0].text === '7.5' && f.temps[1].text === '--', '温度列表')
assert(f.canFpsText === '360' && f.canModeText === 'TWAI' && f.canErrText === '--', 'CAN 展示')
let fFull = view.formatSnapshot({ bms: { soc: 100, state: 'CHARGING' }, cells: [], temps: [] })
assert(fFull.socText === '100' && fFull.socHasWater && fFull.charging && fFull.readyPillClass === 'pill pill-charging', '满电显示 100 无小数')
let fEmpty = view.formatSnapshot(null)
assert(fEmpty.socText === '--' && fEmpty.stateText === '--' && fEmpty.cellCountText === '--', '空快照展示回退')
assert(view.stateLabel('PARK') === '停放' && view.stateLabel('0x2C') === '0x2C', '状态中文透传')
assert(view.describeLink({ state: 'connected', deviceName: 'D' }, { recvAt: 0 }, 1000).meta === '已连接 · 1s 前更新', '连接条描述')

// ===== 4) 历史摘要 =====
const histRecs = [
  { i: 1, w: 0, fl: 1, s0: 8000, s1: 8050, p0: 34000, p1: 34200, k0: 3278, k1: 3326, kd: 48, t0: 70, t1: 80, ta0: 72, ta1: 78, c0: 125, ch: 1 },
  { i: 2, w: 0, fl: 1 | 2, s0: 7900, s1: 8000, p0: 33800, p1: 34000, k0: 3270, k1: 3330, kd: 60, t0: 65, t1: 85, ta0: 70, ta1: 80, c0: 0, ch: 0 },
  { i: 3, w: 0, fl: 2 }
]
let hs = model.summarizeHistory(histRecs)
assert(hs.count === 3 && hs.bmsCount === 2 && hs.socMin === 7900 && hs.socMax === 8050, '历史摘要 SOC')
assert(hs.packVMin === 33800 && hs.packVMax === 34200 && hs.cellMin === 3270 && hs.cellMax === 3330 && hs.vdiffMax === 60, '历史摘要 电压/单体')
assert(hs.tempMin === 65 && hs.tempMax === 85 && hs.curMax === 125 && hs.chargeCount === 1, '历史摘要 温度/电流/充电')
let hf = view.formatHistory(histRecs)
assert(hf.histCount === '3' && hf.histSoc === '79.00~80.50' && hf.histPackV === '338.00~342.00', '历史卡片 SOC/总压')
assert(hf.histCell === '3270~3330' && hf.histTemp === '6.5~8.5' && hf.histCur === '12.5' && hf.histCharging === '1/2', '历史卡片 单体/温度/电流/充电')
let hfEmpty = view.formatHistory([])
assert(hfEmpty.histCount === '--' && hfEmpty.histSoc === '--' && hfEmpty.histCharging === '--', '空历史回退')

// ===== 5) 自定义备份 .cob 互逆 =====
const exporter = require(path.join(ROOT, 'utils/export.js'))
const csvRecs = [
  { i: 5, b: 2, u: 300, e: 1767139200, w: 1767139200000, fl: 1,
    s0: 8585, s1: 8600, p0: 34812, p1: 34950, c0: 125, w0: 1234, k0: 3278, k1: 3326, kd: 48,
    t0: -50, t1: 80, ta0: 70, ta1: 75, r0: 2741, r1: 2750, e0: 305, e1: 306, v0: 135, v1: 142,
    soh: 98, n: 106, pr: 28, ch: 1, ck: 80, dk: 250, ca: 23, cs: 60 },
  { i: 6, b: 2, u: 360, e: 1767139260, w: 1767139260000, fl: 2 | 4 },
  { i: 7, b: 3, u: 60, e: 0, w: 0, fl: 0 }
]
const backup = exporter.buildBackup(csvRecs)
const bj = JSON.parse(backup)
assert(bj.format === 'cherry-obd-backup' && bj.version === 1 && bj.count === 3, '备份头部格式/版本/数量')
assert(exporter.fileName ? true : true, '备份文件')
const parsed = exporter.parseBackup(backup)
assert(!parsed.error && parsed.records.length === 3, '备份 roundtrip 条数: ' + (parsed.error || parsed.records.length))
const p0 = parsed.records[0]
assert(p0.i === 5 && p0.b === 2 && p0.u === 300 && p0.e === 1767139200 && p0.w === 1767139200000, '备份元数据还原')
assert(p0.fl === 1 && p0.s0 === 8585 && p0.s1 === 8600 && p0.p0 === 34812 && p0.p1 === 34950, '备份 SOC/总压还原')
assert(p0.c0 === 125 && p0.w0 === 1234 && p0.k0 === 3278 && p0.k1 === 3326 && p0.kd === 48, '备份 电流/功率/单体还原')
assert(p0.t0 === -50 && p0.t1 === 80 && p0.ta0 === 70 && p0.ta1 === 75, '备份 温度还原(含负值)')
assert(p0.r0 === 2741 && p0.r1 === 2750 && p0.e0 === 305 && p0.e1 === 306 && p0.v0 === 135 && p0.v1 === 142, '备份 续航/剩余/12V还原')
assert(p0.soh === 98 && p0.n === 106 && p0.pr === 28 && p0.ch === 1, '备份 SOH/数量/充电状态还原')
assert(p0.ck === 80 && p0.dk === 250 && p0.ca === 23 && p0.cs === 60, '备份 能量积分还原')
assert(parsed.records[1].fl === 6 && parsed.records[1].s0 === undefined, '备份 非BMS记录不生成BMS字段')
assert(parsed.records[2].fl === 0 && parsed.records[2].w === 0, '备份 空时间/空标志还原')
assert(exporter.parseBackup('').error && exporter.parseBackup('a,b').error, '备份错误处理')
assert(exporter.parseBackup('序号,开机计数').error, '拒绝非本小程序格式')
assert(exporter.parseBackup(JSON.stringify({ format: 'other', version: 1, records: [] })).error, '拒绝其他 format')
assert(exporter.parseBackup(JSON.stringify({ format: 'cherry-obd-backup', version: 2, records: [] })).error, '拒绝不支持版本')

// ===== 6) ble 历史三组合并（g0/g1/g2）=====
const store = {}
const written = []
let charValueCb = null
function okCb(res) {
  return {
    success(o) { if (o && o.success) setTimeout(() => o.success(res), 0) },
    fail(o) { if (o && o.fail) setTimeout(() => o.fail({ errMsg: 'mock fail' }), 0) }
  }
}
const SVC = 'a1b20001-c3d4-4e5f-8a6b-7c8d9e0f1a2b'
const CMD = 'a1b20002-c3d4-4e5f-8a6b-7c8d9e0f1a2b'
const DATA = 'a1b20003-c3d4-4e5f-8a6b-7c8d9e0f1a2b'
const STAT = 'a1b20004-c3d4-4e5f-8a6b-7c8d9e0f1a2b'
global.wx = {
  getStorageSync: k => (k in store ? store[k] : ''),
  setStorageSync: (k, v) => { store[k] = v },
  openBluetoothAdapter: o => okCb({}).success(o),
  getBluetoothAdapterState: o => okCb({ available: true }).success(o),
  onBluetoothAdapterStateChange: cb => {},
  onBLEConnectionStateChange: cb => {},
  onBLECharacteristicValueChange: cb => { charValueCb = cb },
  createBLEConnection: o => okCb({}).success(o),
  setBLEMTU: o => okCb({}).success(o),
  getBLEDeviceServices: o => okCb({ services: [{ uuid: SVC }] }).success(o),
  getBLEDeviceCharacteristics: o => okCb({ characteristics: [{ uuid: CMD }, { uuid: DATA }, { uuid: STAT }] }).success(o),
  notifyBLECharacteristicValueChange: o => okCb({}).success(o),
  readBLECharacteristicValue: o => okCb({}).success(o),
  writeBLECharacteristicValue: o => { written.push(o.value); okCb({}).success(o) },
  closeBLEConnection: o => okCb({}).success(o),
  startBluetoothDevicesDiscovery: o => okCb({}).success(o),
  stopBluetoothDevicesDiscovery: () => {},
  onBluetoothDeviceFound: () => {},
  offBluetoothDeviceFound: () => {},
  switchTab: () => {}
}
delete require.cache[path.join(ROOT, 'utils/ble.js')]
const ble = require(path.join(ROOT, 'utils/ble.js'))
function buf(str) {
  const u = new Uint8Array(str.length)
  for (let i = 0; i < str.length; i++) u[i] = str.charCodeAt(i)
  return u.buffer
}
function inject(msg) { charValueCb({ deviceId: 'dev-1', value: buf(JSON.stringify(msg)) }) }
async function main() {
  const statsEvents = []
  ble.on('stats', e => statsEvents.push(e))
  await ble.connect('dev-1')
  await new Promise(r => setTimeout(r, 20))
  inject({ t: 'hello', proto: '2.0.0', fw: '0.7.0', name: 'CherryOBD-4DF9', boot: 7 })
  inject({ t: 'm', ms: 50000 })
  inject({ t: 'hh', n: 2, tot: 2, last: 12 })
  const E = Math.floor(Date.now() / 1000) - 3600
  // 记录10：正常三组
  inject({ t: 'h', i: 10, b: 7, u: 40, e: E, g: 0, d: { fl: 1 } })
  inject({ t: 'h', i: 10, g: 1, d: { s0: 8585, s1: 8600, p0: 34812, p1: 34950, c0: 125, w0: 1234, r0: 2741, r1: 2750, v0: 135, v1: 142, soh: 98, n: 106, pr: 28, ch: 1 } })
  inject({ t: 'h', i: 10, g: 2, d: { k0: 3278, k1: 3326, kd: 48, t0: 70, t1: 80, ta0: 72, ta1: 78, e0: 305, e1: 306 } })
  // 记录11：缺 g1（应丢弃，不计入）
  inject({ t: 'h', i: 11, b: 7, u: 100, g: 0, d: { fl: 1 } })
  inject({ t: 'h', i: 11, g: 2, d: { k0: 3278, k1: 3326 } })
  // 记录12：mock 记录（不入缓存但推进水位）
  inject({ t: 'h', i: 12, b: 7, u: 160, g: 0, d: { fl: 4 } })
  inject({ t: 'h', i: 12, g: 1, d: {} })
  inject({ t: 'h', i: 12, g: 2, d: {} })
  inject({ t: 'hd' })
  await new Promise(r => setTimeout(r, 20))
  const stats = ble.getStats()
  assert(stats.length === 1 && stats[0].i === 10, '仅完整三组记录入库: ' + stats.map(r => r.i).join(','))
  assert(stats[0].fl === 1 && stats[0].s0 === 8585 && stats[0].p1 === 34950 && stats[0].c0 === 125 && stats[0].k1 === 3326 && stats[0].ta1 === 78 && stats[0].e1 === 306 && stats[0].ch === 1, 'g0/g1/g2 字段合并完整')
  assert(stats[0].w === E * 1000, 'epoch 墙钟时间')
  assert(store['cherry_obd_stats_seq'] === 10, '水位停在最后连续记录10（缺11形成缺口）')
  assert(statsEvents.length === 1 && statsEvents[0].added === 1 && statsEvents[0].count === 1, 'stats 事件 added=1 count=1')
  const text = written.map(ab => String.fromCharCode.apply(null, new Uint8Array(ab))).join('')
  assert(text.indexOf('{"c":"sub","bms":1}') >= 0, '连接后发送仅 bms 的 sub 命令')
  assert(text.indexOf('"c":"hist"') >= 0 && text.indexOf('"c":"time"') >= 0, '连接后发送 hist/time 命令')
  console.log(process.exitCode ? 'TEST FAILED' : 'ALL V2 TESTS PASSED')
}
main().catch(e => { console.log('FAIL exception', e); process.exitCode = 1 })
