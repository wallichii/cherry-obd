// 连接状态条 behavior：订阅 ble 事件、1s 倒计时刷新、点击跳设备页（非 tab 子页）
// 页面接入后只需保留 wxml 的 conn-bar 结构与自己的 applySnapshot，
// 生命周期（attached=onLoad、detached=onUnload、pageLifetimes.show/hide）
// 与页面自身的 onLoad/onUnload/onShow/onHide 并存互不冲突。
const ble = require('../utils/ble.js')
const view = require('../utils/bms-view.js')

module.exports = Behavior({
  lifetimes: {
    attached() {
      this._connClickable = true
      this._onState = () => this.refreshLink()
      this._onSnapshot = (snap) => {
        this.applySnapshot(snap)
        this.refreshLink()
      }
      this._onHello = () => this.refreshLink()
      ble.on('state', this._onState)
      ble.on('snapshot', this._onSnapshot)
      ble.on('hello', this._onHello)
    },
    detached() {
      this.stopTick()
      ble.off('state', this._onState)
      ble.off('snapshot', this._onSnapshot)
      ble.off('hello', this._onHello)
    }
  },

  pageLifetimes: {
    show() {
      this.applySnapshot(ble.getSnapshot())
      this.refreshLink()
      this.startTick()
    },
    hide() {
      this.stopTick()
    }
  },

  methods: {
    refreshLink() {
      const info = view.describeLink(ble.getState(), ble.getSnapshot(), Date.now())
      this._connClickable = info.clickable
      this.setData({
        dotClass: info.dotClass,
        connName: info.name,
        connMeta: info.meta,
        showBars: info.showBars
      })
    },

    startTick() {
      this.stopTick()
      this._timer = setInterval(() => this.refreshLink(), 1000)
    },

    stopTick() {
      if (this._timer) {
        clearInterval(this._timer)
        this._timer = null
      }
    },

    onConnBarTap() {
      if (this._connClickable) {
        wx.navigateTo({ url: '/pages/device/device' })
      }
    },

    // 默认空实现：页面覆写为 setData(view.formatSnapshot(snap))
    applySnapshot() {}
  }
})
