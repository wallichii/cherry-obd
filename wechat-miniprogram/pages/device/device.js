const ble = require('../../utils/ble.js')
const format = require('../../utils/format.js')

function getPlatformLabel() {
  try {
    const info = wx.getDeviceInfo ? wx.getDeviceInfo() : wx.getSystemInfoSync()
    const p = info && info.platform
    if (p === 'ios') return 'iOS'
    if (p === 'android') return 'Android'
    if (p === 'devtools') return '开发者工具'
    return p || ''
  } catch (e) {
    return ''
  }
}

Page({
  data: {
    adapterAvailable: false,
    platformLabel: '',
    scanning: false,
    linkState: 'idle',
    btHint: '点击刷新扫描',
    devices: []
  },

  onLoad() {
    this.scanned = []
    this._pairing = false
    this._onState = () => this.syncState()
    this._onDevices = (list) => {
      this.scanned = list || []
      this.syncDevices()
    }
    this._onError = (err) => {
      if (err && err.message) {
        wx.showToast({ title: err.message, icon: 'none', duration: 2500 })
      }
    }
    this._onPairing = () => {
      this._pairing = true
      this.syncState()
    }
    ble.on('state', this._onState)
    ble.on('devices', this._onDevices)
    ble.on('error', this._onError)
    ble.on('pairing', this._onPairing)
    this.setData({ platformLabel: getPlatformLabel() })
  },

  onShow() {
    this.syncState()
    const st = ble.getState()
    // 进入页面自动扫描；正在连接/已连接/重连时不扫描
    if (st.state !== 'connected' && st.state !== 'connecting' && st.state !== 'reconnecting') {
      ble.startScan()
    }
  },

  onHide() {
    ble.stopScan()
  },

  onUnload() {
    ble.off('state', this._onState)
    ble.off('devices', this._onDevices)
    ble.off('error', this._onError)
    ble.off('pairing', this._onPairing)
    ble.stopScan()
  },

  syncState() {
    const st = ble.getState()
    if (st.state !== 'connecting') {
      this._pairing = false
    }
    let btHint = '等待发现设备'
    if (!st.adapterAvailable) {
      btHint = '请打开手机蓝牙'
    } else if (st.state === 'connecting') {
      btHint = this._pairing ? '等待配对 · 请输入 6 位绑定码' : '正在连接设备…'
    } else if (st.state === 'connected') {
      btHint = '已连接适配器'
    } else if (st.state === 'reconnecting') {
      btHint = '正在重连…'
    } else if (!st.scanning) {
      btHint = '点击刷新扫描'
    }
    this.setData({
      adapterAvailable: st.adapterAvailable,
      scanning: st.scanning,
      linkState: st.state,
      btHint: btHint
    })
    this.syncDevices()
  },

  syncDevices() {
    const st = ble.getState()
    const list = (this.scanned || []).slice()
    const hasDevice = (id) => list.some((d) => d.deviceId === id)

    // 已连接设备不在扫描结果中时补一个条目，便于断开
    if (st.state === 'connected' && st.deviceId && !hasDevice(st.deviceId)) {
      list.unshift({
        deviceId: st.deviceId,
        name: st.deviceName || 'CherryOBD',
        rssi: null
      })
    }
    // 上次连接的设备不在扫描结果中时也保留在列表顶部，支持回连
    if (st.lastDevice && st.lastDevice.deviceId && !hasDevice(st.lastDevice.deviceId)) {
      list.unshift({
        deviceId: st.lastDevice.deviceId,
        name: st.lastDevice.name || 'CherryOBD',
        rssi: null
      })
    }

    const lastId = st.lastDevice ? st.lastDevice.deviceId : ''
    list.sort((a, b) => {
      const la = a.deviceId === lastId ? 1 : 0
      const lb = b.deviceId === lastId ? 1 : 0
      if (la !== lb) return lb - la
      return (b.rssi === null ? -127 : b.rssi) - (a.rssi === null ? -127 : a.rssi)
    })

    const devices = list.map((d) => {
      const connected = st.state === 'connected' && st.deviceId === d.deviceId
      const connecting = (st.state === 'connecting' || st.state === 'reconnecting') && st.deviceId === d.deviceId
      let metaText = ''
      if (connected) {
        metaText = '已连接'
      } else if (d.rssi === null || d.rssi === undefined) {
        metaText = '上次设备 · 未在扫描结果中'
      } else {
        metaText = format.signalLevel(d.rssi) + ' · ' + d.rssi + ' dBm'
      }
      return {
        deviceId: d.deviceId,
        name: d.name,
        isLast: d.deviceId === lastId,
        connected: connected,
        connecting: connecting,
        connectText: st.state === 'reconnecting' ? '重连中…' : '连接中…',
        metaText: metaText,
        primary: d.deviceId === lastId
      }
    })
    this.setData({ devices: devices })
  },

  onRefreshTap() {
    ble.startScan()
  },

  onConnectTap(e) {
    const id = e.currentTarget.dataset.id
    const st = ble.getState()
    if (st.state === 'connected' && st.deviceId === id) {
      ble.disconnect()
      return
    }
    if (st.state === 'connecting' || st.state === 'reconnecting') return
    this._pairing = false
    const item = this.data.devices.find((d) => d.deviceId === id)
    ble.connect(id, item ? item.name : '')
  }
})
