const format = require('../../utils/format.js')

// 连接状态条/订阅/倒计时由 behaviors/conn-bar.js 提供，
// 快照字段映射由 utils/format.js 统一产出，本页只做 setData
Page({
  behaviors: [require('../../behaviors/conn-bar.js')],

  data: {
    dotClass: 'dot',
    connName: '未连接',
    connMeta: '未连接 · 点击去连接',
    showBars: false,
    // 整车状态
    readyText: '--',
    readyPillClass: 'pill',
    readyDotClass: 'dot',
    charging: false,
    onWater: false,
    socLevelClass: '',
    // OBD2 字段
    speedText: '--',
    rpmText: '--',
    coolText: '--',
    voltText: '--',
    // BMS 字段
    socText: '--',
    socHasWater: false,
    socWaterStyle: '',
    socWaveStyle: '',
    packVoltText: '--',
    packCurText: '--',
    packPowerText: '--',
    bmsTempText: '--',
    cellMaxText: '--',
    cellMinText: '--',
    cellDiffText: '--',
    bmsRemainText: '--',
    bmsTotalText: '--',
    bmsBusVoltText: '--',
    bmsSumVoltText: '--',
    bmsV12Text: '--',
    bmsPackPowerText: '--',
    rangeText: '--',
    sohText: '--',
    cellCountText: '--',
    probeCountText: '--',
    tempMaxText: '--',
    tempMinText: '--',
    tempAvgText: '--',
    tripText: '--',
    consText: '--',
    sleepText: '--'
  },

  applySnapshot(snap) {
    this.setData(format.formatSnapshot(snap))
  }
})
