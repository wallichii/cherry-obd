// 历史统计 CSV 导出：生成 CSV → 写临时文件 → 分享文件（失败退回剪贴板）
const TIME_VALID_EPOCH = 1577836800

function pad2(n) {
  return n < 10 ? '0' + n : String(n)
}

// 毫秒时间戳 → 'YYYY-MM-DD HH:MM:SS'；无效返回空
function formatTs(w) {
  if (!w || w < TIME_VALID_EPOCH * 1000) return ''
  const d = new Date(w)
  return (
    d.getFullYear() +
    '-' +
    pad2(d.getMonth() + 1) +
    '-' +
    pad2(d.getDate()) +
    ' ' +
    pad2(d.getHours()) +
    ':' +
    pad2(d.getMinutes()) +
    ':' +
    pad2(d.getSeconds())
  )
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

const HEADER = [
  '序号', '开机计数', '上电运行秒', '记录时间', 'epoch',
  'CAN累计帧', '帧率峰值', '平均帧率', '唯一ID数', 'REC', 'TEC', '扩展帧',
  '标志', 'SOC最小%', 'SOC最大%', '总压最小V', '总压最大V',
  '单体最低mV', '单体最高mV', '最低温度℃', '最高温度℃', '电芯数',
  '车速峰值km/h', '转速峰值rpm', '模块电压最低V'
].join(',')

// 生成 CSV（带 BOM，CRLF 换行，Excel 直接打开中文不乱码）
function buildStatsCsv(records) {
  const lines = [HEADER]
  for (let i = 0; i < records.length; i++) {
    const r = records[i]
    const fl = r.fl || 0
    // BMS 字段（fl bit0）与 OBD 字段（fl bit2... bit1）按标志填充，无效留空
    const bms = fl & 1
    const obd = fl & 2
    lines.push(
      [
        r.i,
        r.b,
        r.u,
        formatTs(r.w),
        r.e || '',
        r.ct,
        r.cf,
        r.ca,
        r.ci,
        r.cr,
        r.ce,
        r.cx,
        '0x' + (fl.toString(16).toUpperCase().length < 2 ? '0' : '') + fl.toString(16).toUpperCase(),
        bms ? r.s0 : '',
        bms ? r.s1 : '',
        bms ? (r.p0 / 100).toFixed(2) : '',
        bms ? (r.p1 / 100).toFixed(2) : '',
        bms ? r.k0 : '',
        bms ? r.k1 : '',
        bms ? (r.t0 / 10).toFixed(1) : '',
        bms ? (r.t1 / 10).toFixed(1) : '',
        bms ? r.n : '',
        obd ? r.o0 : '',
        obd ? r.o1 : '',
        obd ? (r.o2 / 1000).toFixed(3) : ''
      ].join(',')
    )
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n'
}

function fileName() {
  return 'cherry-obd-stats-' + fmtStamp(Date.now()) + '.csv'
}

// ===== CSV 解析（导入恢复用，与 buildStatsCsv 严格互逆）=====

function num(v) {
  const n = parseFloat(v)
  return isFinite(n) ? n : null
}

// 解析导出的 CSV 文本 → { records } 或 { error }
function parseStatsCsv(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return { error: '内容为空' }
  }
  const clean = text.replace(/^\uFEFF/, '').trim()
  const lines = clean.split(/\r?\n/).filter(function (l) {
    return l.length > 0
  })
  if (lines.length < 2) {
    return { error: 'CSV 内容不完整（缺少数据行）' }
  }
  if (lines[0].split(',')[0] !== '序号') {
    return { error: '表头不匹配，不是本小程序导出的 CSV' }
  }
  const records = []
  for (let li = 1; li < lines.length; li++) {
    const c = lines[li].split(',')
    if (c.length < 25) {
      return { error: '第 ' + li + ' 行列数不完整' }
    }
    const i = parseInt(c[0], 10)
    if (!isFinite(i) || i <= 0) {
      return { error: '第 ' + li + ' 行序号无效' }
    }
    const fl = parseInt(c[12], 16) || 0
    // 时间列 'YYYY-MM-DD HH:MM' → iOS 兼容的斜杠格式
    let w = 0
    if (c[3]) {
      const t = Date.parse(c[3].replace(/-/g, '/'))
      if (isFinite(t)) w = t
    }
    const rec = {
      i: i,
      b: parseInt(c[1], 10) || 0,
      u: parseInt(c[2], 10) || 0,
      w: w,
      e: parseInt(c[4], 10) || 0,
      fl: fl,
      ct: parseInt(c[5], 10) || 0,
      cf: parseInt(c[6], 10) || 0,
      ca: parseInt(c[7], 10) || 0,
      ci: parseInt(c[8], 10) || 0,
      cr: parseInt(c[9], 10) || 0,
      ce: parseInt(c[10], 10) || 0,
      cx: parseInt(c[11], 10) || 0
    }
    // BMS/OBD 数值列：无效位对应列为空，解析为 0（页面按 fl 决定显示）
    if (fl & 1) {
      rec.s0 = num(c[13]) || 0
      rec.s1 = num(c[14]) || 0
      rec.p0 = Math.round((num(c[15]) || 0) * 100)
      rec.p1 = Math.round((num(c[16]) || 0) * 100)
      rec.k0 = Math.round(num(c[17]) || 0)
      rec.k1 = Math.round(num(c[18]) || 0)
      rec.t0 = Math.round((num(c[19]) || 0) * 10)
      rec.t1 = Math.round((num(c[20]) || 0) * 10)
      rec.n = Math.round(num(c[21]) || 0)
    }
    if (fl & 2) {
      rec.o0 = Math.round(num(c[22]) || 0)
      rec.o1 = Math.round(num(c[23]) || 0)
      rec.o2 = Math.round((num(c[24]) || 0) * 1000)
    }
    records.push(rec)
  }
  return { records: records }
}

// 导出：写临时文件并分享；任一环节不支持则复制到剪贴板
// resolve({ method: 'share' | 'clip', fileName })
function exportStats(records) {
  return new Promise(function (resolve, reject) {
    if (!records || !records.length) {
      reject(new Error('暂无可导出的记录'))
      return
    }
    const csv = buildStatsCsv(records)
    const name = fileName()
    const path = (wx.env && wx.env.USER_DATA_PATH ? wx.env.USER_DATA_PATH : '') + '/' + name

    function toClip() {
      wx.setClipboardData({
        data: csv,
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
      data: csv,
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
  buildStatsCsv: buildStatsCsv,
  parseStatsCsv: parseStatsCsv,
  exportStats: exportStats,
  formatTs: formatTs
}
