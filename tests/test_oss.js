const path = require('path')
const ROOT = path.join(__dirname, '..', 'wechat-miniprogram')
const oss = require(path.join(ROOT, 'utils/oss.js'))

function hex(bytes) { return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('') }
function assert(cond, label) {
  if (!cond) { console.log('FAIL:', label); process.exitCode = 1 } else { console.log('PASS:', label) }
}

// 1) SHA1 标准向量
assert(hex(oss._sha1(oss._utf8('abc'))) === 'a9993e364706816aba3e25717850c26c9cd0d89d', 'SHA1("abc") RFC3174向量')
assert(hex(oss._sha1(oss._utf8(''))) === 'da39a3ee5e6b4b0d3255bfef95601890afd80709', 'SHA1("")向量')

// 2) HMAC-SHA1 RFC2202 向量
const k1 = new Uint8Array(20).fill(0x0b)
assert(hex(oss._hmacSha1(k1, oss._utf8('Hi There'))) === 'b617318655057264e28bc0b6fb378c8ef146be00', 'HMAC-SHA1 RFC2202 case1')
assert(hex(oss._hmacSha1(oss._utf8('Jefe'), oss._utf8('what do ya want for nothing?'))) === 'effcdf6ae5eb2fa2d27416d5f184df9c259a7c79', 'HMAC-SHA1 RFC2202 case2（python hmac对照）')

// 3) Base64
assert(oss._base64(oss._utf8('foobar')) === 'Zm9vYmFy', 'Base64 foobar')
assert(oss._base64(new Uint8Array([0, 1, 2, 3, 253, 254, 255])) === 'AAECA/3+/w==', 'Base64 边界字节（python对照）')

// 4) OSS V1 签名官方文档示例（PUT /oss-example/nelson）
const sts = oss._buildStringToSign('PUT', 'eJ91Y0uQaZ6i0SjBxPv26g==', 'text/html',
  'Thu, 17 Nov 2005 18:49:58 GMT', null, '/oss-example/nelson')
assert(sts === 'PUT\neJ91Y0uQaZ6i0SjBxPv26g==\ntext/html\nThu, 17 Nov 2005 18:49:58 GMT\n/oss-example/nelson',
  'StringToSign 拼接符合 OSS V1 规范（无x-oss头时date与resource单换行）')
const sig = oss._signV1Raw('OtxrzxIsfpFjA7SwPzILwy8Bw21TLhquhpcDYKQ', sts)
console.log('  OSS doc signature =', sig)
assert(sig === 'usMdpITNuPwBrGaxTeuQDyVljDs=', 'OSS 示例签名与 python hmac 逐字节一致')

// 5) 配置读写与对象键
global.wx = {
  _s: {},
  getStorageSync(k) { return this._s[k] === undefined ? '' : this._s[k] },
  setStorageSync(k, v) { this._s[k] = v },
  removeStorageSync(k) { delete this._s[k] }
}
oss.saveConfig({ enabled: true, endpoint: 'https://oss-cn-hangzhou.aliyuncs.com/', bucket: 'my-bkt', ak: ' LTAI ', sk: 'secret', prefix: '' })
const cfg = oss.getConfig()
assert(cfg.enabled === true && cfg.endpoint === 'oss-cn-hangzhou.aliyuncs.com' && cfg.ak === 'LTAI' && cfg.prefix === 'cherry-obs/stats', '配置保存/读取/去空白/默认前缀')
assert(oss.isConfigured(cfg) && !oss.isConfigured({ endpoint: '', bucket: 'b', ak: 'a', sk: 's' }), 'isConfigured 校验')
const key = oss.buildObjectKey('CherryOBD-4DF9', 'backup-20260130.cob', cfg)
assert(key === 'cherry-obs/stats/CherryOBD-4DF9/backup-20260130.cob', '对象键前缀/设备名/文件名')
const keyBad = oss.buildObjectKey('坏/名*设备', 'f.cob', cfg)
assert(keyBad === 'cherry-obs/stats/device/f.cob', '设备名非法字符过滤后为空回退 device')
console.log(process.exitCode ? 'TEST FAILED' : 'ALL OSS TESTS PASSED')
