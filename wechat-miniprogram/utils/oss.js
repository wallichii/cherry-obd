// 对象存储直传（无后端）：阿里云 OSS / 腾讯云 COS / 华为云 OBS / 百度云 BOS / S3 兼容协议
// 小程序无 crypto 模块，SHA1/SHA256/HMAC/Base64 为纯 JS 实现（仅本模块内部使用）
// 配置存本机 storage；AK/SK 明文存在前端——仅限个人使用，建议用子账号且只授目标权限
//
// 签名体系：
//   aliyun  -> OSS V1    Authorization: OSS  AK:base64(hmac-sha1)
//   baidu   -> BOS V1    Authorization: BOS  AK:base64(hmac-sha1)（StringToSign 与 V1 同构）
//   tencent -> COS q-sign（q-sign-algorithm=sha1）
//   huawei  -> OBS 走 S3 兼容 API，AWS V4 签名
//   s3      -> AWS Signature V4（AWS/MinIO/R2/B2 等兼容端点）

const CONFIG_KEY = 'cherry_oss_config'
const DEFAULT_PREFIX = 'cherry-obs/stats'

// provider 定义：签名方式 / URL 风格 / 默认 region
const PROVIDERS = {
  aliyun: { label: '阿里云 OSS', sig: 'v1', authPrefix: 'OSS', style: 'virtual' },
  tencent: { label: '腾讯云 COS', sig: 'qsign', style: 'virtual' },
  huawei: { label: '华为云 OBS', sig: 'v4', service: 'obs', style: 'virtual', defaultRegion: 'cn-north-4' },
  baidu: { label: '百度云 BOS', sig: 'v1', authPrefix: 'BOS', style: 'virtual' },
  s3: { label: 'S3 兼容（AWS/MinIO/R2）', sig: 'v4', service: 's3', style: 'auto', defaultRegion: 'us-east-1' }
}

// ===== 基础编码 =====

function utf8Bytes(str) {
  const out = []
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    if (code < 0x80) {
      out.push(code)
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f))
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(++i)
      const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00)
      out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f))
    } else {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
    }
  }
  return new Uint8Array(out)
}

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function base64Encode(bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0
    out += B64_CHARS[b0 >> 2]
    out += B64_CHARS[((b0 & 3) << 4) | (b1 >> 4)]
    out += i + 1 < bytes.length ? B64_CHARS[((b1 & 15) << 2) | (b2 >> 6)] : '='
    out += i + 2 < bytes.length ? B64_CHARS[b2 & 63] : '='
  }
  return out
}

function hexEncode(bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out
}

function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length)
  out.set(a)
  out.set(b, a.length)
  return out
}

// ===== SHA1 / HMAC-SHA1（RFC 3174 / RFC 2202）=====

function sha1(bytes) {
  const len = bytes.length
  const total = Math.ceil((len + 9) / 64) * 64
  const buf = new Uint8Array(total)
  buf.set(bytes)
  buf[len] = 0x80
  const dv = new DataView(buf.buffer)
  dv.setUint32(total - 8, Math.floor((len * 8) / 4294967296))
  dv.setUint32(total - 4, (len * 8) >>> 0)

  let h0 = 0x67452301
  let h1 = 0xefcdab89
  let h2 = 0x98badcfe
  let h3 = 0x10325476
  let h4 = 0xc3d2e1f0
  const w = new Int32Array(80)

  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getInt32(off + i * 4)
    for (let i = 16; i < 80; i++) {
      const n = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]
      w[i] = (n << 1) | (n >>> 31)
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4
    for (let i = 0; i < 80; i++) {
      let f, k
      if (i < 20) {
        f = (b & c) | (~b & d)
        k = 0x5a827999
      } else if (i < 40) {
        f = b ^ c ^ d
        k = 0x6ed9eba1
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d)
        k = 0x8f1bbcdc
      } else {
        f = b ^ c ^ d
        k = 0xca62c1d6
      }
      const t = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) | 0
      e = d
      d = c
      c = (b << 30) | (b >>> 2)
      b = a
      a = t
    }
    h0 = (h0 + a) | 0
    h1 = (h1 + b) | 0
    h2 = (h2 + c) | 0
    h3 = (h3 + d) | 0
    h4 = (h4 + e) | 0
  }

  const out = new Uint8Array(20)
  const odv = new DataView(out.buffer)
  odv.setUint32(0, h0)
  odv.setUint32(4, h1)
  odv.setUint32(8, h2)
  odv.setUint32(12, h3)
  odv.setUint32(16, h4)
  return out
}

function hmacSha1(keyBytes, msgBytes) {
  let k = keyBytes
  if (k.length > 64) k = sha1(k)
  const pad = new Uint8Array(64)
  pad.set(k)
  const inner = new Uint8Array(64)
  const outer = new Uint8Array(64)
  for (let i = 0; i < 64; i++) {
    inner[i] = pad[i] ^ 0x36
    outer[i] = pad[i] ^ 0x5c
  }
  return sha1(concatBytes(outer, sha1(concatBytes(inner, msgBytes))))
}

// ===== SHA256 / HMAC-SHA256（FIPS 180-4，供 AWS V4）=====

const K256 = new Int32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
])

function rotr32(x, n) {
  return (x >>> n) | (x << (32 - n))
}

function sha256(bytes) {
  const len = bytes.length
  const total = Math.ceil((len + 9) / 64) * 64
  const buf = new Uint8Array(total)
  buf.set(bytes)
  buf[len] = 0x80
  const dv = new DataView(buf.buffer)
  dv.setUint32(total - 8, Math.floor((len * 8) / 4294967296))
  dv.setUint32(total - 4, (len * 8) >>> 0)

  const h = new Int32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
  ])
  const w = new Int32Array(64)

  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getInt32(off + i * 4)
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15]
      const y = w[i - 2]
      const s0 = rotr32(x, 7) ^ rotr32(x, 18) ^ (x >>> 3)
      const s1 = rotr32(y, 17) ^ rotr32(y, 19) ^ (y >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0
    }
    let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7]
    for (let i = 0; i < 64; i++) {
      const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)
      const ch = (e & f) ^ (~e & g)
      const t1 = (hh + S1 + ch + K256[i] + w[i]) | 0
      const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const t2 = (S0 + maj) | 0
      hh = g
      g = f
      f = e
      e = (d + t1) | 0
      d = c
      c = b
      b = a
      a = (t1 + t2) | 0
    }
    h[0] = (h[0] + a) | 0
    h[1] = (h[1] + b) | 0
    h[2] = (h[2] + c) | 0
    h[3] = (h[3] + d) | 0
    h[4] = (h[4] + e) | 0
    h[5] = (h[5] + f) | 0
    h[6] = (h[6] + g) | 0
    h[7] = (h[7] + hh) | 0
  }

  const out = new Uint8Array(32)
  const odv = new DataView(out.buffer)
  for (let i = 0; i < 8; i++) odv.setUint32(i * 4, h[i])
  return out
}

function hmacSha256(keyBytes, msgBytes) {
  let k = keyBytes
  if (k.length > 64) k = sha256(k)
  const pad = new Uint8Array(64)
  pad.set(k)
  const inner = new Uint8Array(64)
  const outer = new Uint8Array(64)
  for (let i = 0; i < 64; i++) {
    inner[i] = pad[i] ^ 0x36
    outer[i] = pad[i] ^ 0x5c
  }
  return sha256(concatBytes(outer, sha256(concatBytes(inner, msgBytes))))
}

// ===== 通用工具 =====

// RFC3986 编码（AWS V4 要求 !'()* 原样保留）
function rfc3986(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, function (c) {
    return '%' + c.charCodeAt(0).toString(16).toUpperCase()
  })
}

function pad2(n) {
  return n < 10 ? '0' + n : String(n)
}

// Date → { amz: '20260130T120000Z', day: '20260130', unix: '1738219200;1738305600' }
function timeParts(d) {
  return {
    amz:
      d.getUTCFullYear() +
      pad2(d.getUTCMonth() + 1) +
      pad2(d.getUTCDate()) +
      'T' +
      pad2(d.getUTCHours()) +
      pad2(d.getUTCMinutes()) +
      pad2(d.getUTCSeconds()) +
      'Z',
    day: d.getUTCFullYear() + pad2(d.getUTCMonth() + 1) + pad2(d.getUTCDate())
  }
}

function providerDef(cfg) {
  return PROVIDERS[cfg.provider] || PROVIDERS.aliyun
}

// virtual-hosted: https://bucket.endpoint/key ; path-style: https://endpoint/bucket/key
function isPathStyle(cfg) {
  const def = providerDef(cfg)
  if (def.style === 'auto') return !!cfg.pathStyle
  return def.style === 'path'
}

function endpointHost(cfg) {
  return cfg.endpoint.replace(/^https?:\/\//, '').replace(/\/+$/, '')
}

function requestUrl(cfg, objectKey, queryPairs) {
  const ep = endpointHost(cfg)
  const path = isPathStyle(cfg)
    ? '/' + cfg.bucket + (objectKey ? '/' + objectKey : '/')
    : objectKey
      ? '/' + objectKey
      : '/'
  let url = (isPathStyle(cfg) ? 'https://' + ep : 'https://' + cfg.bucket + '.' + ep) + path
    .split('/')
    .map(function (seg, idx) {
      return idx === 0 ? '' : rfc3986(seg)
    })
    .join('/')
  if (queryPairs && queryPairs.length) {
    const qs = queryPairs
      .map(function (p) {
        return rfc3986(p[0]) + '=' + rfc3986(p[1])
      })
      .join('&')
    url += '?' + qs
  }
  return url
}

// canonical URI（路径部分，bucket 视风格决定）与 host
// 路径按 / 分段做 RFC3986 编码（段内编码、斜杠保留，V4/q-sign 规范）
function encodePath(key) {
  return String(key)
    .split('/')
    .map(rfc3986)
    .join('/')
}

function uriParts(cfg, objectKey) {
  const ep = endpointHost(cfg)
  if (isPathStyle(cfg)) {
    return {
      canonicalUri: '/' + cfg.bucket + (objectKey ? '/' + encodePath(objectKey) : '/'),
      host: ep
    }
  }
  return {
    canonicalUri: objectKey ? '/' + encodePath(objectKey) : '/',
    host: cfg.bucket + '.' + ep
  }
}

// V1（阿里 OSS / 百度 BOS）
// StringToSign = VERB\nContent-MD5\nContent-Type\nDate\nCanonicalizedOSSHeaders\nCanonicalizedResource
function buildStringToSign(verb, contentMd5, contentType, date, ossHeaders, resource) {
  let headerPart = ''
  const keys = Object.keys(ossHeaders || {}).sort()
  for (let i = 0; i < keys.length; i++) {
    headerPart += keys[i].toLowerCase() + ':' + String(ossHeaders[keys[i]]).trim() + '\n'
  }
  return verb + '\n' + (contentMd5 || '') + '\n' + (contentType || '') + '\n' + date + '\n' + headerPart + resource
}

function signV1(cfg, spec) {
  const def = providerDef(cfg)
  const date = spec.date.toUTCString()
  // V1 的 CanonicalizedResource 恒为 /bucket/key（与 URL 风格无关）
  const resource = '/' + cfg.bucket + (spec.objectKey ? '/' + spec.objectKey : '/')
  const sts = buildStringToSign(spec.method, '', spec.contentType || '', date, spec.ossHeaders || null, resource)
  const sig = base64Encode(hmacSha1(utf8Bytes(cfg.sk), utf8Bytes(sts)))
  const headers = { Authorization: def.authPrefix + ' ' + cfg.ak + ':' + sig, Date: date }
  if (spec.contentType) headers['Content-Type'] = spec.contentType
  return headers
}

// AWS Signature V4（华为 OBS / S3 兼容）
function signV4(cfg, spec) {
  const def = providerDef(cfg)
  const region = cfg.region || def.defaultRegion || 'us-east-1'
  const service = def.service || 's3'
  const t = timeParts(spec.date)
  const amzDate = t.amz
  const dateStamp = t.day
  const uri = uriParts(cfg, spec.objectKey)
  const payload = spec.body ? utf8Bytes(spec.body) : new Uint8Array(0)
  const payloadHash = hexEncode(sha256(payload))

  // canonical query（排序 + RFC3986）
  const queryPairs = (spec.query || []).slice().sort(function (a, b) {
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0
  })
  const canonicalQuery = queryPairs
    .map(function (p) {
      return rfc3986(p[0]) + '=' + rfc3986(p[1])
    })
    .join('&')

  // canonical headers（按名排序：content-type, host, x-amz-content-sha256, x-amz-date）
  const headerMap = {}
  if (spec.contentType) headerMap['content-type'] = spec.contentType
  headerMap['host'] = uri.host
  headerMap['x-amz-content-sha256'] = payloadHash
  headerMap['x-amz-date'] = amzDate
  const headerNames = Object.keys(headerMap).sort()
  const canonicalHeaders = headerNames
    .map(function (n) {
      return n + ':' + String(headerMap[n]).trim() + '\n'
    })
    .join('')
  const signedHeaders = headerNames.join(';')

  const canonicalRequest =
    spec.method + '\n' + uri.canonicalUri + '\n' + canonicalQuery + '\n' + canonicalHeaders + '\n' + signedHeaders + '\n' + payloadHash
  const scope = dateStamp + '/' + region + '/' + service + '/aws4_request'
  const stringToSign =
    'AWS4-HMAC-SHA256\n' + amzDate + '\n' + scope + '\n' + hexEncode(sha256(utf8Bytes(canonicalRequest)))

  // 派生签名密钥：kDate→kRegion→kService→kSigning
  let key = hmacSha256(utf8Bytes('AWS4' + cfg.sk), utf8Bytes(dateStamp))
  key = hmacSha256(key, utf8Bytes(region))
  key = hmacSha256(key, utf8Bytes(service))
  key = hmacSha256(key, utf8Bytes('aws4_request'))
  const signature = hexEncode(hmacSha256(key, utf8Bytes(stringToSign)))

  const headers = {
    Authorization:
      'AWS4-HMAC-SHA256 Credential=' + cfg.ak + '/' + scope + ', SignedHeaders=' + signedHeaders + ', Signature=' + signature,
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash
  }
  if (spec.contentType) headers['Content-Type'] = spec.contentType
  return headers
}

// 腾讯云 COS q-sign（sha1）
// SignKey=hex(HMAC-SHA1(SK,KeyTime)); HttpString=method\npath\nquery\nheaders\n;
// StringToSign=hex(SHA1(HttpString)); Signature=hex(HMAC-SHA1(SignKey,StringToSign))
function signQSign(cfg, spec) {
  const now = Math.floor(spec.date.getTime() / 1000)
  const keyTime = now + ';' + (now + 3600)
  const signKey = hexEncode(hmacSha1(utf8Bytes(cfg.sk), utf8Bytes(keyTime)))
  const uri = uriParts(cfg, spec.objectKey)

  const queryPairs = (spec.query || []).slice().sort(function (a, b) {
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0
  })
  const queryString = queryPairs
    .map(function (p) {
      return rfc3986(p[0]) + '=' + rfc3986(p[1])
    })
    .join('&')

  // 参与签名的 header 按名排序
  const headerMap = {}
  if (spec.contentType) headerMap['content-type'] = spec.contentType
  headerMap['host'] = uri.host
  const headerNames = Object.keys(headerMap).sort()
  const canonicalHeaders = headerNames
    .map(function (n) {
      return n + ':' + String(headerMap[n]).trim() + '\n'
    })
    .join('')

  const httpString = spec.method + '\n' + uri.canonicalUri + '\n' + queryString + '\n' + canonicalHeaders + '\n'
  const stringToSign = hexEncode(sha1(utf8Bytes(httpString)))
  const signature = hexEncode(hmacSha1(utf8Bytes(signKey), utf8Bytes(stringToSign)))

  const headers = {
    Authorization:
      'q-sign-algorithm=sha1&q-ak=' +
      cfg.ak +
      '&q-sign-time=' +
      keyTime +
      '&q-signature=' +
      signature +
      '&q-header-list=' +
      headerNames.map(rfc3986).join('&') +
      '&q-url-param-list=' +
      queryPairs.map(function (p) {
        return rfc3986(p[0])
      }).join('&')
  }
  if (spec.contentType) headers['Content-Type'] = spec.contentType
  return headers
}

// 按 provider 分发签名
function signRequest(cfg, spec) {
  const def = providerDef(cfg)
  if (def.sig === 'v1') return signV1(cfg, spec)
  if (def.sig === 'qsign') return signQSign(cfg, spec)
  return signV4(cfg, spec)
}

// ===== 配置 =====

function defaultConfig() {
  return {
    provider: 'aliyun',
    enabled: false,
    endpoint: '',
    bucket: '',
    ak: '',
    sk: '',
    region: '',
    pathStyle: false,
    prefix: DEFAULT_PREFIX
  }
}

function getConfig() {
  try {
    const v = wx.getStorageSync(CONFIG_KEY)
    if (v && typeof v === 'object') {
      const d = defaultConfig()
      d.enabled = !!v.enabled
      d.endpoint = v.endpoint || ''
      d.bucket = v.bucket || ''
      d.ak = v.ak || ''
      d.sk = v.sk || ''
      d.region = v.region || ''
      d.pathStyle = !!v.pathStyle
      d.prefix = v.prefix || DEFAULT_PREFIX
      d.provider = PROVIDERS[v.provider] ? v.provider : 'aliyun'
      return d
    }
  } catch (e) {
    // 忽略
  }
  return defaultConfig()
}

function saveConfig(cfg) {
  const d = defaultConfig()
  d.enabled = !!cfg.enabled
  d.endpoint = (cfg.endpoint || '')
    .trim()
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '')
  d.bucket = (cfg.bucket || '').trim()
  d.ak = (cfg.ak || '').trim()
  d.sk = (cfg.sk || '').trim()
  d.region = (cfg.region || '').trim()
  d.pathStyle = !!cfg.pathStyle
  d.prefix = (cfg.prefix || '').trim() || DEFAULT_PREFIX
  d.provider = PROVIDERS[cfg.provider] ? cfg.provider : 'aliyun'
  wx.setStorageSync(CONFIG_KEY, d)
}

function clearConfig() {
  try {
    wx.removeStorageSync(CONFIG_KEY)
  } catch (e) {
    // 忽略
  }
}

function isConfigured(cfg) {
  const c = cfg || getConfig()
  return !!(c.endpoint && c.bucket && c.ak && c.sk)
}

// 对象键：{prefix}/{设备名}/{文件名}
function buildObjectKey(deviceName, fileName, cfg) {
  const c = cfg || getConfig()
  const prefix = (c.prefix || DEFAULT_PREFIX).replace(/^\/+|\/+$/g, '')
  let safeName = String(deviceName || '').replace(/[^\w-]/g, '')
  if (!safeName) safeName = 'device'
  return prefix + '/' + safeName + '/' + fileName
}

function errMsgOf(res) {
  const body = typeof res.data === 'string' ? res.data : JSON.stringify(res.data || {})
  const m = /<Message>([^<]*)<\/Message>/.exec(body) || /<message>([^<]*)<\/message>/.exec(body)
  return 'HTTP ' + res.statusCode + (m ? ': ' + m[1] : '')
}

// ===== 上传 / 列表 / 下载 =====

// PUT 上传自定义备份文本（.cob），resolve({ objectKey })
function uploadBackup(content, objectKey) {
  return new Promise(function (resolve, reject) {
    const cfg = getConfig()
    if (!isConfigured(cfg)) {
      reject(new Error('OSS 未配置'))
      return
    }
    const date = new Date()
    const contentType = 'application/json;charset=utf-8'
    const headers = signRequest(cfg, {
      method: 'PUT',
      date: date,
      objectKey: objectKey,
      contentType: contentType,
      body: content
    })
    wx.request({
      url: requestUrl(cfg, objectKey),
      method: 'PUT',
      header: headers,
      data: content,
      success: function (res) {
        if (res.statusCode === 200) resolve({ objectKey: objectKey })
        else reject(new Error(errMsgOf(res)))
      },
      fail: function (err) {
        reject(new Error((err && err.errMsg) || '网络请求失败'))
      }
    })
  })
}

// 列出前缀下对象，resolve([{ key, lastModified }])（新→旧）
function listObjects(limit) {
  return new Promise(function (resolve, reject) {
    const cfg = getConfig()
    if (!isConfigured(cfg)) {
      reject(new Error('OSS 未配置'))
      return
    }
    const date = new Date()
    const prefix = (cfg.prefix || DEFAULT_PREFIX).replace(/^\/+|\/+$/g, '') + '/'
    const query = [
      ['prefix', prefix],
      ['max-keys', String(limit || 20)]
    ]
    const headers = signRequest(cfg, { method: 'GET', date: date, objectKey: '', query: query })
    wx.request({
      url: requestUrl(cfg, '', query),
      method: 'GET',
      header: headers,
      success: function (res) {
        if (res.statusCode !== 200) {
          reject(new Error(errMsgOf(res)))
          return
        }
        const xml = typeof res.data === 'string' ? res.data : ''
        const out = []
        const re = /<Contents>([\s\S]*?)<\/Contents>/g
        let m
        while ((m = re.exec(xml)) !== null) {
          const key = /<Key>([^<]*)<\/Key>/.exec(m[1])
          const lm = /<LastModified>([^<]*)<\/LastModified>/.exec(m[1])
          if (key) out.push({ key: key[1], lastModified: lm ? lm[1] : '' })
        }
        out.sort(function (a, b) {
          return a.lastModified < b.lastModified ? 1 : -1
        })
        resolve(out)
      },
      fail: function (err) {
        reject(new Error((err && err.errMsg) || '网络请求失败'))
      }
    })
  })
}

function utf8Decode(bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]
    if (b < 0x80) {
      out += String.fromCharCode(b)
    } else if (b < 0xe0) {
      out += String.fromCharCode(((b & 0x1f) << 6) | (bytes[++i] & 0x3f))
    } else if (b < 0xf0) {
      out += String.fromCharCode(((b & 0x0f) << 12) | ((bytes[++i] & 0x3f) << 6) | (bytes[++i] & 0x3f))
    } else {
      const cp = ((b & 0x07) << 18) | ((bytes[++i] & 0x3f) << 12) | ((bytes[++i] & 0x3f) << 6) | (bytes[++i] & 0x3f)
      const adj = cp - 0x10000
      out += String.fromCharCode(0xd800 + (adj >> 10), 0xdc00 + (adj & 0x3ff))
    }
  }
  return out
}

// 下载对象文本（自定义备份 .cob）
function downloadBackup(objectKey) {
  return new Promise(function (resolve, reject) {
    const cfg = getConfig()
    if (!isConfigured(cfg)) {
      reject(new Error('OSS 未配置'))
      return
    }
    const date = new Date()
    const headers = signRequest(cfg, { method: 'GET', date: date, objectKey: objectKey })
    wx.request({
      url: requestUrl(cfg, objectKey),
      method: 'GET',
      header: headers,
      responseType: 'text',
      success: function (res) {
        if (res.statusCode !== 200) {
          reject(new Error(errMsgOf(res)))
          return
        }
        if (typeof res.data === 'string') {
          resolve(res.data)
        } else if (res.data && res.data.byteLength !== undefined) {
          resolve(utf8Decode(new Uint8Array(res.data)))
        } else {
          reject(new Error('返回内容为空'))
        }
      },
      fail: function (err) {
        reject(new Error((err && err.errMsg) || '网络请求失败'))
      }
    })
  })
}

module.exports = {
  PROVIDERS: PROVIDERS,
  getConfig: getConfig,
  saveConfig: saveConfig,
  clearConfig: clearConfig,
  isConfigured: isConfigured,
  buildObjectKey: buildObjectKey,
  uploadBackup: uploadBackup,
  listObjects: listObjects,
  downloadBackup: downloadBackup,
  // 导出给测试用
  _sha1: sha1,
  _sha256: sha256,
  _hmacSha1: hmacSha1,
  _hmacSha256: hmacSha256,
  _base64: base64Encode,
  _hex: hexEncode,
  _utf8: utf8Bytes,
  _buildStringToSign: buildStringToSign,
  _signV1: signV1,
  _signV1Raw: function (sk, stringToSign) {
    return base64Encode(hmacSha1(utf8Bytes(sk), utf8Bytes(stringToSign)))
  },
  _signV4: signV4,
  _signQSign: signQSign,
  _requestUrl: requestUrl
}
