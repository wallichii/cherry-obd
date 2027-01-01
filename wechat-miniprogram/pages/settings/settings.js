const oss = require('../../utils/oss.js')

const PROVIDER_HINTS = {
  aliyun: 'oss-cn-hangzhou.aliyuncs.com',
  tencent: 'cos.ap-guangzhou.myqcloud.com',
  huawei: 'obs.cn-north-4.myhuaweicloud.com',
  baidu: 'bos.bj.bcebos.com',
  s3: 's3.us-east-1.amazonaws.com 或 MinIO 地址'
}

Page({
  data: {
    cfg: oss.getConfig(),
    providerLabels: [],
    providerIndex: 0,
    endpointHint: PROVIDER_HINTS.aliyun,
    regionHint: 'S3/华为云需要，如 us-east-1 / cn-north-4',
    msg: ''
  },

  onLoad() {
    const keys = Object.keys(oss.PROVIDERS)
    const cfg = oss.getConfig()
    const idx = Math.max(0, keys.indexOf(cfg.provider))
    this.setData({
      providerLabels: keys.map(function (k) {
        return oss.PROVIDERS[k].label
      }),
      providerIndex: idx,
      endpointHint: PROVIDER_HINTS[cfg.provider] || PROVIDER_HINTS.aliyun
    })
  },

  onProvider(e) {
    const keys = Object.keys(oss.PROVIDERS)
    const idx = Number(e.detail.value)
    const key = keys[idx]
    this.setData({
      providerIndex: idx,
      'cfg.provider': key,
      endpointHint: PROVIDER_HINTS[key] || PROVIDER_HINTS.aliyun
    })
  },

  onInput(e) {
    const k = e.currentTarget.dataset.k
    this.setData({ ['cfg.' + k]: e.detail.value })
  },

  onEnabled(e) {
    this.setData({ 'cfg.enabled': !!e.detail.value })
  },

  onPathStyle(e) {
    this.setData({ 'cfg.pathStyle': !!e.detail.value })
  },

  onSave() {
    const cfg = this.data.cfg
    oss.saveConfig(cfg)
    const done = oss.getConfig()
    const label = (oss.PROVIDERS[done.provider] || {}).label || ''
    this.setData({
      cfg: done,
      msg: oss.isConfigured(done)
        ? '已保存（' + label + '）' + (done.enabled ? ' · 自动上传已开启' : '')
        : '已保存，但 Endpoint/Bucket/AK/SK 未填齐，暂不能上传'
    })
  },

  onClear() {
    oss.clearConfig()
    const cfg = oss.getConfig()
    const keys = Object.keys(oss.PROVIDERS)
    this.setData({
      cfg: cfg,
      providerIndex: Math.max(0, keys.indexOf(cfg.provider)),
      msg: '配置已清除'
    })
  }
})
