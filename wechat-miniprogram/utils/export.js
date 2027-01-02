// 历史统计备份导出/导入：仅本小程序使用的自定义格式（.cob，JSON 文本），不与其他工具兼容
// 结构：{ format:'cherry-obd-backup', version:1, exportedAt, count, records:[原始整数记录...] }
const BACKUP_FORMAT = 'cherry-obd-backup'
const BACKUP_VERSION = 1
const BACKUP_EXT = 'cob'

// 记录字段白名单（与 ble.js 历史记录字段一致，保留原始整数单位，保证无损往返）
const REC_FIELDS = [
  'i', 'b', 'u', 'w', 'e', 'fl',
  's0', 's1', 'p0', 'p1', 'c0', 'w0', 'k0', 'k1', 'kd',
  't0', 't1', 'ta0', 'ta1', 'r0', 'r1', 'e0', 'e1', 'v0', 'v1',
  'soh', 'n', 'pr', 'ch', 'ck', 'dk', 'ca', 'cs'
]

function pad2(n) {
  return n < 10 ? '0' + n : String(n)
}

function fmtStamp(w) {
  const d = w ? new Date(w) : new Date()
  return (
    d.getFullYear() +
    pad2(d.getMonth() + 1) +
    pad2(d.getDate()) +
    '-' +
    pad2(d.getHours()) +
    pad2(d.getMinutes()) +
    pad2(d.getSeconds())
  )
}

function pickRecord(r) {
  const out = {}
  for (let i = 0; i < REC_FIELDS.length; i++) {
    const k = REC_FIELDS[i]
    if (r[k] !== undefined && r[k] !== null && isFinite(Number(r[k]))) {
      out[k] = Math.round(Number(r[k]))
    }
  }
  return out
}

// 生成自定义备份文本（纯 JSON）
function buildBackup(records) {
  const list = Array.isArray(records) ? records : []
  const out = []
  for (let i = 0; i < list.length; i++) {
    if (list[i]) out.push(pickRecord(list[i]))
  }
  return JSON.stringify({
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    app: 'cherry-obd-miniprogram',
    exportedAt: Date.now(),
    count: out.length,
    records: out
  })
}

function fileName() {
  return 'cherry-obd-backup-' + fmtStamp(Date.now()) + '.' + BACKUP_EXT
}

// 解析本小程序导出的 .cob 备份文本 → { records } 或 { error }
function parseBackup(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return { error: '内容为空' }
  }
  let data = null
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, '').trim())
  } catch (e) {
    return { error: '不是本小程序导出的备份文件（格式无法识别）' }
  }
  if (!data || data.format !== BACKUP_FORMAT) {
    return { error: '不是本小程序导出的备份文件' }
  }
  if (data.version !== BACKUP_VERSION) {
    return { error: '备份版本不支持：' + data.version }
  }
  if (!Array.isArray(data.records)) {
    return { error: '备份内容缺少记录列表' }
  }
  const records = []
  for (let idx = 0; idx < data.records.length; idx++) {
    const raw = data.records[idx]
    if (!raw || typeof raw !== 'object') {
      return { error: '第 ' + (idx + 1) + ' 条记录无效' }
    }
    const i = parseInt(raw.i, 10)
    if (!isFinite(i) || i <= 0) {
      return { error: '第 ' + (idx + 1) + ' 条记录序号无效' }
    }
    const rec = pickRecord(raw)
    rec.i = i
    rec.b = rec.b || 0
    rec.u = rec.u || 0
    rec.w = rec.w || 0
    rec.e = rec.e || 0
    rec.fl = rec.fl || 0
    records.push(rec)
  }
  return { records: records }
}

// 导出：写临时 .cob 文件并分享；任一环节不支持则复制备份文本到剪贴板
// resolve({ method: 'share' | 'clip', fileName })
function exportBackup(records) {
  return new Promise(function (resolve, reject) {
    if (!records || !records.length) {
      reject(new Error('暂无可导出的记录'))
      return
    }
    const text = buildBackup(records)
    const name = fileName()
    const path = (wx.env && wx.env.USER_DATA_PATH ? wx.env.USER_DATA_PATH : '') + '/' + name

    function toClip() {
      wx.setClipboardData({
        data: text,
        success: function () {
          resolve({ method: 'clip', fileName: name })
        },
        fail: function (err) {
          reject(new Error((err && err.errMsg) || '复制到剪贴板失败'))
        }
      })
    }

    let fsm = null
    try {
      fsm = wx.getFileSystemManager()
    } catch (e) {
      fsm = null
    }
    if (!fsm || !wx.env || !wx.env.USER_DATA_PATH) {
      toClip()
      return
    }
    fsm.writeFile({
      filePath: path,
      data: text,
      encoding: 'utf8',
      success: function () {
        if (typeof wx.shareFileMessage !== 'function') {
          toClip()
          return
        }
        wx.shareFileMessage({
          filePath: path,
          fileName: name,
          success: function () {
            resolve({ method: 'share', fileName: name })
          },
          fail: function () {
            // 用户取消或不支持分享 → 退回剪贴板
            toClip()
          }
        })
      },
      fail: function () {
        toClip()
      }
    })
  })
}

module.exports = {
  BACKUP_FORMAT: BACKUP_FORMAT,
  BACKUP_VERSION: BACKUP_VERSION,
  BACKUP_EXT: BACKUP_EXT,
  buildBackup: buildBackup,
  parseBackup: parseBackup,
  exportBackup: exportBackup
}
