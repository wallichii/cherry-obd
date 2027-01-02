const ble = require('../../utils/ble.js')
const protocol = require('../../utils/protocol.js')
const oss = require('../../utils/oss.js')
const exporter = require('../../utils/export.js')

const PROFILE_KEY = 'cherry_profile'

// 「我的」tab：头像昵称卡片、设备入口、云存储配置入口、备份导出/导入/上传
Page({
  behaviors: [require('../../behaviors/conn-bar.js')],

  data: {
    dotClass: 'dot',
    connName: '未连接',
    connMeta: '未连接 · 点击去连接',
    showBars: false,
    protoVersion: protocol.PROTO_VERSION,
    ossMsg: '',
    // 本机头像昵称
    avatarUrl: '',
    nickname: ''
  },

  onLoad() {
    try {
      const p = wx.getStorageSync(PROFILE_KEY)
      if (p && typeof p === 'object') {
        this.setData({
          avatarUrl: p.avatarUrl || '',
          nickname: p.nickname || ''
        })
      }
    } catch (e) {}
  },

  onHide() {
    this.persistProfile(this.data.avatarUrl, this.data.nickname)
  },

  persistProfile(avatarUrl, nickname) {
    try {
      wx.setStorageSync(PROFILE_KEY, {
        avatarUrl: avatarUrl || '',
        nickname: nickname || ''
      })
    } catch (e) {}
  },

  onChooseAvatar(e) {
    const temp = e && e.detail && e.detail.avatarUrl
    if (!temp) return
    const self = this
    function fallback() {
      self.setData({ avatarUrl: temp })
      self.persistProfile(temp, self.data.nickname)
    }
    try {
      const fsm = wx.getFileSystemManager()
      if (!fsm || !wx.env || !wx.env.USER_DATA_PATH) {
        fallback()
        return
      }
      const m = /\.(png|jpe?g|webp)$/i.exec(temp)
      const ext = m ? m[0] : '.png'
      const dest = wx.env.USER_DATA_PATH + '/avatar-' + Date.now() + ext
      const old = this.data.avatarUrl
      if (old && old.indexOf(wx.env.USER_DATA_PATH) === 0 && old !== dest) {
        try {
          fsm.unlink({ filePath: old })
        } catch (e) {}
      }
      fsm.saveFile({
        tempFilePath: temp,
        filePath: dest,
        success: function (res) {
          const saved = (res && res.savedFilePath) || dest
          self.setData({ avatarUrl: saved })
          self.persistProfile(saved, self.data.nickname)
        },
        fail: fallback
      })
    } catch (err) {
      fallback()
    }
  },

  onNicknameInput(e) {
    this.setData({ nickname: (e && e.detail && e.detail.value) || '' })
  },

  onNicknameBlur(e) {
    const nickname = (e && e.detail && e.detail.value) || this.data.nickname
    this.setData({ nickname: nickname })
    this.persistProfile(this.data.avatarUrl, nickname)
  },

  onDeviceTap() {
    wx.navigateTo({ url: '/pages/device/device' })
  },

  onConfigTap() {
    wx.navigateTo({ url: '/pages/settings/settings' })
  },

  // ===== 备份导出 / 导入 / 上传（自定义 .cob，仅本小程序） =====

  uploadRecords(reason) {
    const records = ble.getStats()
    if (!records.length) {
      this.setData({ ossMsg: '暂无可上传的记录' })
      return
    }
    const cfg = oss.getConfig()
    if (!oss.isConfigured(cfg)) {
      this.setData({ ossMsg: '云存储未配置，请先进入「云存储配置」完成设置' })
      return
    }
    if (this._uploading) return
    this._uploading = true
    this.setData({ ossMsg: (reason || '上传') + '中…' })
    const text = exporter.buildBackup(records)
    const deviceName = (ble.getState() && ble.getState().deviceName) || 'device'
    const name = 'cherry-obd-backup-' + Date.now() + '-' + records.length + '条.' + exporter.BACKUP_EXT
    const key = oss.buildObjectKey(deviceName, name, cfg)
    const self = this
    oss
      .uploadBackup(text, key)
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

  onExportBackup() {
    const self = this
    exporter
      .exportBackup(ble.getStats())
      .then(function (r) {
        self.setData({
          ossMsg: r.method === 'share' ? '已发送备份文件，请在聊天中保存' : '已复制备份内容到剪贴板'
        })
      })
      .catch(function (e) {
        self.setData({ ossMsg: '导出失败：' + (e && e.message ? e.message : e) })
      })
  },

  onImport() {
    const self = this
    wx.showActionSheet({
      itemList: ['从聊天文件选择备份', '从剪贴板粘贴备份', '从 OSS 下载最近备份'],
      success: function (res) {
        if (res.tapIndex === 0) self.importFromFile()
        else if (res.tapIndex === 1) self.importFromClip()
        else self.importFromOss()
      }
    })
  },

  doImport(text) {
    const parsed = exporter.parseBackup(text)
    if (parsed.error) {
      this.setData({ ossMsg: '导入失败：' + parsed.error })
      return
    }
    const r = ble.importStats(parsed.records)
    this.setData({
      ossMsg: '导入完成：新增 ' + r.added + ' 条，现有 ' + r.total + ' 条'
    })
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
        if (err && err.errMsg && err.errMsg.indexOf('cancel') >= 0) return
        self.setData({ ossMsg: '选择文件失败' })
      }
    })
  },

  importFromOss() {
    const self = this
    const cfg = oss.getConfig()
    if (!oss.isConfigured(cfg)) {
      this.setData({ ossMsg: '云存储未配置，请先进入「云存储配置」完成设置' })
      return
    }
    this.setData({ ossMsg: '正在列出云存储对象…' })
    oss
      .listObjects(20)
      .then(function (list) {
        const backups = (list || []).filter(function (x) {
          return /\.cob$/i.test(x.key)
        })
        if (!backups.length) {
          self.setData({ ossMsg: '云存储前缀下没有可下载的备份（.cob）' })
          return
        }
        self.setData({ ossMsg: '正在下载 ' + backups[0].key + '…' })
        return oss.downloadBackup(backups[0].key).then(function (text) {
          self.doImport(text)
        })
      })
      .catch(function (e) {
        self.setData({ ossMsg: '云存储下载失败：' + (e && e.message ? e.message : e) })
      })
  }
})
