const ble = require('./utils/ble.js')

App({
  onLaunch() {
    console.log('Cherry OBD 小程序启动')
  },
  onHide() {
    // 退到后台时停止扫描，节省电量
    ble.stopScan()
  },
  globalData: {}
})
