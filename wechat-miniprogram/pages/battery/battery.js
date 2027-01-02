const view = require('../../utils/bms-view.js')

// 连接状态条/订阅/倒计时由 behaviors/conn-bar.js 提供，
// 快照字段映射由 utils/bms-view.js 统一产出；本页为「明细」：分块展示实时明细（各块可收起/展开）
Page({
  behaviors: [require('../../behaviors/conn-bar.js')],

  data: {
    dotClass: 'dot',
    connName: '未连接',
    connMeta: '未连接 · 点击去连接',
    showBars: false,
    // 电池概况
    socText: '--',
    packVoltText: '--',
    packCurText: '--',
    bmsStatusText: 'BMS 数据未就绪',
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
    // 分块收起状态
    openInfo: true,
    openCells: true,
    openTemps: true,
    openCan: true,
    // 计算字段标识与公式（设备端 meta 下发）
    calc: {},
    formulas: {}
  },

  onLoad() {
    this.setData({
      cells: view.buildCells([], null, null),
      temps: view.buildTemps([])
    })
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

  onToggle(e) {
    const k = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.k) || ''
    const key = 'open' + k
    if (key in this.data) {
      this.setData({ [key]: !this.data[key] })
    }
  }
})
