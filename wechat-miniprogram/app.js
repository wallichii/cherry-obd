const ble = require('./utils/ble.js')
const oss = require('./utils/oss.js')
const exporter = require('./utils/export.js')

let uploading = false

App({
  onLaunch() {
    console.log('Cherry OBD 小程序启动')
    // 统计同步完成后自动上传备份（配置了自动上传且云存储已配置时）
    ble.on('stats', () => {
      const cfg = oss.getConfig()
      if (!cfg.enabled || !oss.isConfigured(cfg) || uploading) return
      const records = ble.getStats()
      if (!records.length) return
      uploading = true
      const deviceName = (ble.getState() && ble.getState().deviceName) || 'device'
      const name = 'cherry-obd-backup-' + Date.now() + '-' + records.length + '条.' + exporter.BACKUP_EXT
      const key = oss.buildObjectKey(deviceName, name, cfg)
      oss
        .uploadBackup(exporter.buildBackup(records), key)
        .then(function () {
          uploading = false
        })
        .catch(function () {
          uploading = false
        })
    })
  },
  onHide() {
    // 退到后台时停止扫描，节省电量
    ble.stopScan()
  },
  globalData: {}
})
