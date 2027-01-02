const ble = require('../../utils/ble.js')
const view = require('../../utils/bms-view.js')

// 连接状态条/订阅/倒计时由 behaviors/conn-bar.js 提供，
// 快照字段映射由 utils/bms-view.js 统一产出；本页为「总览」：实时概览 + 统计性报告
Page({
  behaviors: [require('../../behaviors/conn-bar.js')],

  data: {
    dotClass: 'dot',
    connName: '未连接',
    connMeta: '未连接 · 点击去连接',
    showBars: false,
    // 电池状态
    stateText: '--',
    readyPillClass: 'pill',
    readyDotClass: 'dot',
    charging: false,
    onWater: false,
    socLevelClass: '',
    // SOC 水位环
    socText: '--',
    socHasWater: false,
    socWaterStyle: '',
    socWaveStyle: '',
    // 关键指标
    packVoltText: '--',
    packCurText: '--',
    packPowerText: '--',
    bmsV12Text: '--',
    // 快捷指标
    rangeText: '--',
    sohText: '--',
    bmsRemainText: '--',
    bmsTotalText: '--',
    // 报告切换栏：stats/vdiff/sessions
    reportTab: 'stats',
    // 统计报告（设备端存储，连接后自动同步）
    histCount: '--',
    histLastTime: '--',
    histSoc: '--',
    histPackV: '--',
    histCell: '--',
    histTemp: '--',
    histCur: '--',
    histCharging: '--',
    histChgKwh: '--',
    histDrvKwh: '--',
    histChgAh: '--',
    histChgTime: '--',
    vdiffSoc: [],
    histChargeSessionCount: '0',
    chargeSessions: [],
    // 计算字段标识与公式（设备端 meta 下发）
    calc: {},
    formulas: {}
  },

  onLoad() {
    this._onStats = () => {
      this.refreshHistory()
    }
    ble.on('stats', this._onStats)
  },

  onUnload() {
    ble.off('stats', this._onStats)
  },

  applySnapshot(snap) {
    this.setData(view.formatSnapshot(snap))
  },

  onCalcTap(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {}
    wx.showModal({
      title: (ds.label ? ds.label + ' · ' : '') + '计算值',
      content: ds.formula ? '计算公式：' + ds.formula : '由设备端计算得出',
      showCancel: false,
      confirmText: '知道了'
    })
  },

  onReportTab(e) {
    const tab = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.tab) || 'stats'
    if (tab !== this.data.reportTab) {
      this.setData({ reportTab: tab })
    }
  },

  // 报告区左右滑动切换：左滑下一项，右滑上一项
  onReportTouchStart(e) {
    const t = e && e.touches && e.touches[0]
    if (!t) return
    this._reportTouch = {
      x: t.clientX,
      y: t.clientY,
      time: Date.now()
    }
  },

  onReportTouchEnd(e) {
    const start = this._reportTouch
    this._reportTouch = null
    if (!start) return
    const t = e && e.changedTouches && e.changedTouches[0]
    if (!t) return
    const dx = t.clientX - start.x
    const dy = t.clientY - start.y
    if (Date.now() - start.time > 800) return
    if (Math.abs(dx) < 50) return
    if (Math.abs(dx) <= Math.abs(dy) * 1.2) return
    const tabs = ['stats', 'vdiff', 'sessions']
    const idx = tabs.indexOf(this.data.reportTab)
    if (idx < 0) return
    const next = dx < 0 ? idx + 1 : idx - 1
    if (next >= 0 && next < tabs.length && tabs[next] !== this.data.reportTab) {
      this.setData({ reportTab: tabs[next] })
    }
  },

  onReportTouchCancel() {
    this._reportTouch = null
  },

  refreshHistory() {
    this.setData(view.formatHistory(ble.getStats()))
  }
})
