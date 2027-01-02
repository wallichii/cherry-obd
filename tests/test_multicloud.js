const fs = require('fs')
const path = require('path')
const ROOT = path.join(__dirname, '..', 'wechat-miniprogram')
const oss = require(path.join(ROOT, 'utils/oss.js'))
const expect = JSON.parse(fs.readFileSync(path.join(__dirname, 'multicloud_expect.json'), 'utf8'))

function assert(cond, label) {
  if (!cond) { console.log('FAIL:', label); process.exitCode = 1 } else { console.log('PASS:', label) }
}
const D = new Date(Date.UTC(2026, 0, 30, 12, 0, 0)) // 20260130T120000Z
const T = new Date(1769774400 * 1000)                 // COS q-sign 固定时间戳

// ===== SHA256（python hashlib 对照）=====
const shaCases = expect.sha256
for (const text of Object.keys(shaCases)) {
  const got = oss._hex(oss._sha256(oss._utf8(text)))
  assert(got === shaCases[text], 'SHA256 "' + text.slice(0, 12) + '" 与 hashlib 一致')
}

// ===== V1：OSS 经典示例（回归）+ BOS 前缀 =====
const sts = oss._buildStringToSign('PUT', 'eJ91Y0uQaZ6i0SjBxPv26g==', 'text/html',
  'Thu, 17 Nov 2005 18:49:58 GMT', null, '/oss-example/nelson')
assert(oss._signV1Raw('OtxrzxIsfpFjA7SwPzILwy8Bw21TLhquhpcDYKQ', sts) === expect.v1_oss, 'V1 OSS 签名与 python hmac 一致')
const v1cfg = { provider: 'aliyun', endpoint: 'oss-cn-hangzhou.aliyuncs.com', bucket: 'ob', ak: 'AK', sk: 'SK' }
const h1 = oss._signV1(v1cfg, { method: 'PUT', date: D, objectKey: 'k/a.csv', contentType: 'text/csv' })
assert(h1.Authorization.indexOf('OSS AK:') === 0 && h1.Date === D.toUTCString(), '阿里云 Authorization 前缀 OSS')
const h1b = oss._signV1(Object.assign({}, v1cfg, { provider: 'baidu' }), { method: 'PUT', date: D, objectKey: 'k/a.csv', contentType: 'text/csv' })
assert(h1b.Authorization.indexOf('BOS AK:') === 0, '百度云 Authorization 前缀 BOS')

// ===== AWS V4（python 独立实现对照）=====
const s3cfg = { provider: 's3', endpoint: 's3.us-east-1.amazonaws.com', bucket: 'my-bkt', ak: 'AK', sk: 'SK', region: 'us-east-1', pathStyle: false }
const a = oss._signV4(s3cfg, { method: 'PUT', date: D, objectKey: 'cherry-obs/stats/dev/a.csv', contentType: 'text/csv;charset=utf-8', body: 'hello,world\n' })
assert(a.Authorization === expect.s3_put.Authorization, 'V4 S3 PUT Authorization 逐字节一致')
assert(a['x-amz-date'] === expect.s3_put['x-amz-date'] && a['x-amz-content-sha256'] === expect.s3_put['x-amz-content-sha256'], 'V4 S3 PUT x-amz 头一致')

const miniocfg = { provider: 's3', endpoint: 'minio.local:9000', bucket: 'b1', ak: 'AK', sk: 'SK', region: 'us-east-1', pathStyle: true }
const b = oss._signV4(miniocfg, { method: 'GET', date: D, objectKey: '', query: [['prefix', 'cherry-obs/stats/'], ['max-keys', '20']] })
assert(b.Authorization === expect.s3_list.Authorization, 'V4 MinIO path-style list Authorization 一致')

const obscfg = { provider: 'huawei', endpoint: 'obs.cn-north-4.myhuaweicloud.com', bucket: 'hb', ak: 'AK', sk: 'SK', region: 'cn-north-4' }
const c = oss._signV4(obscfg, { method: 'PUT', date: D, objectKey: 'k/x.csv', contentType: 'text/csv;charset=utf-8', body: 'col1,col2\n1,2\n' })
assert(c.Authorization === expect.obs_put.Authorization, 'V4 华为 OBS PUT Authorization 一致')

// ===== 腾讯 COS q-sign（python 独立实现对照）=====
const coscfg = { provider: 'tencent', endpoint: 'cos.ap-guangzhou.myqcloud.com', bucket: 'tb', ak: 'AK', sk: 'SK' }
const q = oss._signQSign(coscfg, { method: 'PUT', date: T, objectKey: 'cherry-obs/stats/dev/a.csv', contentType: 'text/csv;charset=utf-8' })
assert(q.Authorization === expect.cos_put.Authorization, 'COS q-sign Authorization 逐字节一致')

// ===== URL 构造 =====
assert(oss._requestUrl(s3cfg, 'a/b.csv') === 'https://my-bkt.s3.us-east-1.amazonaws.com/a/b.csv', 'virtual-hosted URL')
assert(oss._requestUrl(miniocfg, 'a/b.csv') === 'https://minio.local:9000/b1/a/b.csv', 'path-style URL')
const cosurl = oss._requestUrl(coscfg, 'a b/c.csv')
assert(cosurl === 'https://tb.cos.ap-guangzhou.myqcloud.com/a%20b/c.csv', 'COS URL 特殊字符编码: ' + cosurl)
const qurl = oss._requestUrl(miniocfg, '', [['prefix', 'cherry-obs/'], ['max-keys', '20']])
assert(qurl === 'https://minio.local:9000/b1/?prefix=cherry-obs%2F&max-keys=20', 'list URL query: ' + qurl)

// ===== 配置兼容 =====
global.wx = {
  _s: {},
  getStorageSync(k) { return this._s[k] === undefined ? '' : this._s[k] },
  setStorageSync(k, v) { this._s[k] = v },
  removeStorageSync(k) { delete this._s[k] }
}
// 旧配置（无 provider/region/pathStyle 字段）→ 默认 aliyun
global.wx._s['cherry_oss_config'] = { enabled: true, endpoint: 'oss-cn-hangzhou.aliyuncs.com', bucket: 'b', ak: 'a', sk: 's', prefix: 'p' }
const legacy = oss.getConfig()
assert(legacy.provider === 'aliyun' && legacy.region === '' && legacy.pathStyle === false, '旧配置兼容默认 aliyun')
oss.saveConfig({ provider: 's3', endpoint: 'https://minio.local:9000/', bucket: 'b1', ak: 'a', sk: 's', region: ' us-east-1 ', pathStyle: true, prefix: '' })
const nc = oss.getConfig()
assert(nc.provider === 's3' && nc.endpoint === 'minio.local:9000' && nc.region === 'us-east-1' && nc.pathStyle === true && nc.prefix === 'cherry-obs/stats', 's3 配置保存规范化')
assert(Object.keys(oss.PROVIDERS).length === 5, '5个provider: ' + Object.keys(oss.PROVIDERS).join(','))
console.log(process.exitCode ? 'TEST FAILED' : 'ALL MULTICLOUD TESTS PASSED')
