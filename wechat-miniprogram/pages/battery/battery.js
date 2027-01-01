const ble = require('../../utils/ble.js')
const format = require('../../utils/format.js')
const oss = require('../../utils/oss.js')
const exporter = require('../../utils/export.js')

// 连接状态条/订阅/倒计时由 behaviors/conn-bar.js 提供，
// 快照字段映射由 utils/format.js 统一产出；本页保留历史统计与导出/导入/OSS 逻辑
Page({
  behaviors: [require('../../behaviors/conn-bar.js')],
  data: {
    dotClass: 'dot',
    connName: '未连接',
    connMeta: '未连接 · 点击去连接',
    showBars: false,
    // 电池概况
    socText: '--',
    socHasWater: false,
    socWaterStyle: '',
    socWaveStyle: '',
    onWater: false,
    socLevelClass: '',
    charging: false,
    packVoltText: '--',
    packCurText: '--',
    bmsStatusText: 'BMS 数据未就绪（待协议解析）',
    bmsStatusDot: 'dot',
    // 电池信息
    bmsRemainText: '--',
    bmsTotalText: '--',
    bmsBusVoltText: '--',
    bmsSumVoltText: '--',
    bmsPowerText: '--',
    bmsPackPowerText: '--',
    rangeText: '--',
    sohText: '--',
    bmsV12Text: '--',
    tripText: '--',
    consText: '--',
    stateText: '--',
    sleepText: '--',
    // 单体汇总与明细
    cellMaxText: '--',
    cellMinText: '--',
    cellDiffText: '--',
    cellCountText: '--',
    cells: [],
    // 温度汇总与明细
    tempMaxText: '--',
    tempMinText: '--',
    tempDiffText: '--',
    tempAvgText: '--',
    probeCountText: '--',
    temps: [],
    // CAN 状态
    canModeText: '--',
    canStateText: '--',
    canFpsText: '--',
    canTotalText: '--',
    canIdsText: '--',
    canErrText: '--',
    canExtText: '--',
    canLastText: '--',
    canUptimeText: '--',
    // 历史统计（设备端存储，连接后自动同步）
    histCount: '--',
    histLastTime: '--',
    histCanTotal: '--',
    histFps: '--',
    histSoc: '--',
    histCell: '--',
    histTemp: '--',
    histSpd: '--',
    // 导出/上传状态提示
    ossMsg: ''
  },

  onLoad() {
    this._onStats = () => {
      this.refreshHistory()
      this.autoUpload()
    }
    ble.on('stats', this._onStats)
    this.setData({
      cells: format.buildCells([], null, null),
      temps: format.buildTemps([])
    })
  },

  onUnload() {
    ble.off('stats', this._onStats)
  },

  applySnapshot(snap) {
    this.setData(format.formatSnapshot(snap))
  },

  refreshHistory() {
    const list = ble.getStats()
    const last = list.length ? list[list.length - 1] : null
    // 按字段回溯最近一条带该标志的记录（如最后60s停车无BMS数据时仍显示上一条有效值）
    let bmsRec = null
    let obdRec = null
    let canRec = null
    for (let i = list.length - 1; i >= 0; i--) {
      const fl = list[i].fl || 0
      if (!bmsRec && (fl & format.FL.BMS)) bmsRec = list[i]
      if (!obdRec && (fl & format.FL.OBD)) obdRec = list[i]
      if (!canRec && (fl & format.FL.CAN)) canRec = list[i]
      if (bmsRec && obdRec && canRec) break
    }
    this.setData({
      histCount: list.length ? String(list.length) : '--',
      histLastTime: last ? format.relTime(last.w) : '--',
      histCanTotal: canRec ? String(canRec.ct) : '--',
      histFps: canRec ? String(canRec.ca) : '--',
      histSoc: (bmsRec && bmsRec.s1) ? bmsRec.s0 + '~' + bmsRec.s1 : '--',
      histCell: (bmsRec && bmsRec.k1) ? bmsRec.k0 + '~' + bmsRec.k1 : '--',
      histTemp: bmsRec ? (bmsRec.t1 / 10).toFixed(1) : '--',
      histSpd: obdRec ? String(obdRec.o0) : '--'
    })
  },

  // ===== 导出 / OSS 上传 =====

  // 配置了自动上传时，统计同步完成后自动传一份
  autoUpload() {
    const cfg = oss.getConfig()
    if (!cfg.enabled || !oss.isConfigured(cfg) || this._uploading) return
    this.uploadRecords('自动上传')
  },

  uploadRecords(reason) {
    const records = ble.getStats()
    if (!records.length) {
      this.setData({ ossMsg: '暂无可上传的记录' })
      return
    }
    const cfg = oss.getConfig()
    if (!oss.isConfigured(cfg)) {
      this.setData({ ossMsg: 'OSS 未配置，点击「配置」先完成设置' })
      return
    }
    if (this._uploading) {
      return
    }
    this._uploading = true
    this.setData({ ossMsg: (reason || '上传') + '中…' })
    const csv = exporter.buildStatsCsv(records)
    const deviceName = (ble.getState() && ble.getState().deviceName) || 'device'
    const name = 'cherry-obd-stats-' + Date.now() + '-' + records.length + '条.csv'
    const key = oss.buildObjectKey(deviceName, name, cfg)
    const self = this
    oss
      .uploadCsv(csv, key)
      .then(function (r) {
        self._uploading = false
        self.setData({ ossMsg: '已上传 ' + r.objectKey })
      })
      .catch(function (e) {
        self._uploading = false
        self.setData({ ossMsg: '上传失败：' + (e && e.message ? e.message : e) })
      })
  },

  onUploadOss() {
    this.uploadRecords('上传')
  },

  // ===== 导入恢复（聊天文件 / 剪贴板 / OSS 下载）=====

  onImport() {
    const self = this
    wx.showActionSheet({
      itemList: ['从聊天文件选择 CSV', '从剪贴板粘贴 CSV', '从 OSS 下载最近上传'],
      success: function (res) {
        if (res.tapIndex === 0) self.importFromFile()
        else if (res.tapIndex === 1) self.importFromClip()
        else self.importFromOss()
      }
    })
  },

  doImport(text) {
    const parsed = exporter.parseStatsCsv(text)
    if (parsed.error) {
      this.setData({ ossMsg: '导入失败：' + parsed.error })
      return
    }
    const r = ble.importStats(parsed.records)
    this.setData({
      ossMsg: '导入完成：新增 ' + r.added + ' 条，现有 ' + r.total + ' 条'
    })
    this.refreshHistory()
  },

  importFromClip() {
    const self = this
    wx.getClipboardData({
      success: function (res) {
        self.doImport(res.data)
      },
      fail: function () {
        self.setData({ ossMsg: '读取剪贴板失败' })
      }
    })
  },

  importFromFile() {
    const self = this
    wx.chooseMessageFile({
      type: 'file',
      count: 1,
      extension: ['csv'],
      success: function (res) {
        const file = res.tempFiles && res.tempFiles[0]
        if (!file) return
        wx.getFileSystemManager().readFile({
          filePath: file.path,
          encoding: 'utf8',
          success: function (r) {
            self.doImport(r.data)
          },
          fail: function () {
            self.setData({ ossMsg: '读取文件失败' })
          }
        })
      },
      fail: function (err) {
        // 用户取消不提示
        if (err && err.errMsg && err.errMsg.indexOf('cancel') >= 0) return
        self.setData({ ossMsg: '选择文件失败' })
      }
    })
  },

  importFromOss() {
    const self = this
    const cfg = oss.getConfig()
    if (!oss.isConfigured(cfg)) {
      this.setData({ ossMsg: 'OSS 未配置，点击「配置」先完成设置' })
      return
    }
    this.setData({ ossMsg: '正在列出 OSS 对象…' })
    oss
      .listObjects(20)
      .then(function (list) {
        if (!list.length) {
          self.setData({ ossMsg: 'OSS 前缀下没有可下载的 CSV' })
          return
        }
        self.setData({ ossMsg: '正在下载 ' + list[0].key + '…' })
        return oss.downloadCsv(list[0].key).then(function (csv) {
          self.doImport(csv)
        })
      })
      .catch(function (e) {
        self.setData({ ossMsg: 'OSS 下载失败：' + (e && e.message ? e.message : e) })
      })
  },

  onExportCsv() {
    const self = this
    exporter
      .exportStats(ble.getStats())
      .then(function (r) {
        self.setData({
          ossMsg: r.method === 'share' ? '已发送文件，请在聊天中保存' : '已复制 CSV 到剪贴板'
        })
      })
      .catch(function (e) {
        self.setData({ ossMsg: '导出失败：' + (e && e.message ? e.message : e) })
      })
  },

  onOssSettings() {
    wx.navigateTo({ url: '/pages/settings/settings' })
  }
})
