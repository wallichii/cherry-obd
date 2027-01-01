#include <Arduino.h>
#include <string.h>
#include "uds_client.h"
#include "can_bus.h"
#include "ble_service.h"
#include "log_store.h"

#define UDS_MAX_LEN 256       // 响应拼接上限（0x7E3 的状态记录类 DID 是多帧，64 会被截断）
#define UDS_SCAN_MAX 64       // 单次 scan 最多试多少个 DID，避免久占主循环
#define UDS_SCAN_TIMEOUT 250  // 单个 DID 等待响应（ms）
#define UDS_SCAN_GIVEUP 6     // 连续无响应多少个即判定该 req_id 不对

static uint32_t s_reqId;
static uint32_t s_respA;   // req+0x8，常见物理寻址偏移（0x7E2→0x7EA）
static uint32_t s_respB;   // req+0x10，小蚂蚁实测 0x706→0x716
static bool s_respFixed;   // 显式指定过响应 ID 时只认那一个

static bool idMatch(uint32_t id) {
  return id == s_respA || (!s_respFixed && id == s_respB);
}

static const char* nrcName(uint8_t nrc) {
  switch (nrc) {
    case 0x10: return "通用拒绝";
    case 0x11: return "服务不支持";
    case 0x12: return "子功能不支持";
    case 0x13: return "长度错误";
    case 0x21: return "忙-请重试";
    case 0x22: return "条件不满足";
    case 0x31: return "请求越界(DID不存在)";
    case 0x33: return "需安全访问";
    case 0x7E: return "当前会话不支持子功能";
    case 0x7F: return "当前会话不支持该服务";
    default: return nullptr;
  }
}

// 读一个 hex 数（可带 0x 前缀），*end 返回结束位置；失败返回 false
static bool readHex(const char* s, const char** end, uint32_t* out) {
  while (*s == ' ' || *s == '\t') s++;
  if (s[0] == '0' && (s[1] == 'x' || s[1] == 'X')) s += 2;
  uint32_t v = 0;
  uint8_t digits = 0;
  while (digits < 8) {
    uint8_t d;
    if (*s >= '0' && *s <= '9') d = (uint8_t)(*s - '0');
    else if (*s >= 'a' && *s <= 'f') d = (uint8_t)(*s - 'a' + 10);
    else if (*s >= 'A' && *s <= 'F') d = (uint8_t)(*s - 'A' + 10);
    else break;
    v = (v << 4) | d;
    s++;
    digits++;
  }
  if (digits == 0) return false;
  *out = v;
  *end = s;
  return true;
}

// 发一条 ISO-TP 单帧请求（载荷 ≤7 字节），并打印发出的帧
static bool sendRequest(const uint8_t* payload, uint8_t len, bool quiet) {
  if (len == 0 || len > 7) {
    Serial.printf("[UDS] 请求字节数 %u 非法（1~7）\n", (unsigned)len);
    return false;
  }
  uint8_t frame[8] = {0};
  frame[0] = len;  // 单帧 PCI 高半字节=0
  memcpy(frame + 1, payload, len);
  if (!canSend(s_reqId, frame, 8)) {
    Serial.printf("[UDS] 发送失败 txErr=%d（总线不可用？先跑 can 看状态）\n", canBusLastTxErr());
    return false;
  }
  if (!quiet) {
    Serial.printf("[UDS] tx 0x%03X:", (unsigned)s_reqId);
    for (uint8_t i = 0; i < 8; i++) Serial.printf(" %02X", frame[i]);
    Serial.println();
  }
  return true;
}

// 等一条 ISO-TP 响应：单帧直接收，首帧自动回 FlowControl 并拼连续帧。
// 返回收到的字节数，0 表示无响应；*cut 返回是否被 UDS_MAX_LEN 截断。
static uint8_t waitResponse(uint8_t* buf, uint8_t cap, uint32_t timeoutMs, bool* cut) {
  uint32_t start = millis();
  twai_message_t m;
  uint16_t total = 0;
  uint8_t got = 0;
  uint8_t seq = 0;
  bool multi = false;
  if (cut) *cut = false;

  while ((int32_t)(millis() - start) < (int32_t)timeoutMs) {
    if (!canReceive(&m, 5)) {
      bleServiceLoop();  // 等待期间照常喂 BLE，避免心跳/通知停滞
      continue;
    }
    if (m.self || m.data_length_code == 0 || !idMatch(m.identifier)) continue;
    uint8_t pci = m.data[0] >> 4;

    if (pci == 0) {  // 单帧
      uint8_t n = m.data[0] & 0x0F;
      if (n == 0 || n > m.data_length_code - 1) continue;
      if (n > cap) n = cap;
      memcpy(buf, m.data + 1, n);
      return n;
    }
    if (pci == 1) {  // 首帧 → 回 CTS(30 00 00)
      total = (uint16_t)(((m.data[0] & 0x0F) << 8) | m.data[1]);
      uint8_t fc[8] = {0x30, 0x00, 0x00, 0, 0, 0, 0, 0};
      canSend(s_reqId, fc, 8);
      multi = true;
      got = m.data_length_code - 2;
      if (got > cap) {
        got = cap;
        if (cut) *cut = true;
      }
      memcpy(buf, m.data + 2, got);
      seq = 1;
      start = millis();
      continue;
    }
    if (pci == 2 && multi) {  // 连续帧，按序号拼
      if ((m.data[0] & 0x0F) != (seq & 0x0F)) continue;
      for (uint8_t i = 1; i < m.data_length_code && got < cap; i++) {
        buf[got++] = m.data[i];
      }
      seq++;
      if (got >= total) return got;
      start = millis();
    }
  }
  if (got && cut) *cut = true;
  return got;
}

static void printResponse(const uint8_t* buf, uint8_t n, bool cut) {
  if (n == 0) {
    Serial.printf("[UDS] 无响应（0x%03X/0x%03X 没等到，req_id 可能不对或需先开会话）\n",
                  (unsigned)s_respA, (unsigned)s_respB);
    return;
  }
  Serial.print("[UDS] rx");
  for (uint8_t i = 0; i < n; i++) Serial.printf(" %02X", buf[i]);
  if (cut) Serial.print(" …截断");
  char ascii[UDS_MAX_LEN + 1];
  uint8_t an = 0;
  for (uint8_t i = 0; i < n; i++) {
    ascii[an++] = (buf[i] >= 0x20 && buf[i] < 0x7F) ? (char)buf[i] : '.';
  }
  ascii[an] = '\0';
  Serial.printf("  |%s|\n", ascii);
  if (n >= 3 && buf[0] == 0x7F) {
    const char* name = nrcName(buf[2]);
    Serial.printf("[UDS] 负响应 svc=0x%02X NRC=0x%02X %s\n", buf[1], buf[2],
                  name ? name : "（见 ISO 14229 附录）");
  }
}

// scan <did_lo> <did_hi> [步长]：批量 0x22 读 DID，只打印正响应
static void runScan(const char* p) {
  const char* end = nullptr;
  uint32_t lo = 0, hi = 0, step = 1;
  if (!readHex(p, &end, &lo) || !readHex(end, &p, &hi)) {
    Serial.println("[UDS] DID 区间无效，用法：uds <req_id> scan <did_lo> <did_hi> [步长]");
    return;
  }
  if (!readHex(p, &end, &step) || step == 0) step = 1;
  if (lo > 0xFFFF || hi > 0xFFFF || hi < lo) {
    Serial.println("[UDS] DID 区间应为 2 字节 hex 且上界≥下界，例：uds 7e2 scan f100 f1ff");
    return;
  }
  if (hi - lo + 1 > UDS_SCAN_MAX) {
    hi = lo + UDS_SCAN_MAX - 1;
    Serial.printf("[UDS] 区间超 %d 个，截到 0x%04X~0x%04X\n", UDS_SCAN_MAX, (unsigned)lo,
                  (unsigned)hi);
  }

  uint32_t tries = 0, hits = 0, silence = 0;
  for (uint32_t did = lo; did <= hi; did += step, tries++) {
    uint8_t req[3] = {0x22, (uint8_t)(did >> 8), (uint8_t)(did & 0xFF)};
    if (!sendRequest(req, 3, true)) return;
    uint8_t resp[UDS_MAX_LEN];
    bool cut = false;
    uint8_t n = waitResponse(resp, sizeof(resp), UDS_SCAN_TIMEOUT, &cut);
    if (n == 0) {
      if (++silence >= UDS_SCAN_GIVEUP) {
        Serial.printf("[UDS] 连续 %u 个 DID 无响应，判定 0x%03X 不该物理寻址（或未开会话），停止\n",
                      (unsigned)silence, (unsigned)s_reqId);
        return;
      }
      continue;
    }
    silence = 0;
    if (resp[0] == 0x62) {  // ReadDataByIdentifier 正响应
      hits++;
      Serial.printf("[UDS] 命中 DID=0x%04X 值:", (unsigned)did);
      for (uint8_t i = 1; i < n; i++) Serial.printf(" %02X", resp[i]);
      Serial.print(cut ? " …截断" : "");
      Serial.println();
      logStorePrintf("UDS", "scan 命中 req=0x%03X DID=0x%04X len=%u", (unsigned)s_reqId,
                     (unsigned)did, (unsigned)n);
    } else if (n >= 3 && resp[0] == 0x7F && resp[2] != 0x31) {
      // 0x31=该 DID 不存在属正常；其它 NRC（如需安全访问/换会话）要提示
      printResponse(resp, n, cut);
    }
    if ((tries % 16) == 15) {
      Serial.printf("[UDS] scan 进度 0x%04X（已试 %u，命中 %u）\n", (unsigned)did,
                    (unsigned)(tries + 1), (unsigned)hits);
    }
  }
  Serial.printf("[UDS] scan 结束：试了 %u 个 DID，命中 %u 个\n", (unsigned)tries, (unsigned)hits);
}

void udsSerialCommand(const char* args) {
  while (*args == ' ') args++;

  // 第一段：<req_id> 或 <req_id>@<resp_id>
  char idTok[20];
  uint8_t tl = 0;
  while (args[tl] && args[tl] != ' ' && args[tl] != '@' && tl < sizeof(idTok) - 1) {
    idTok[tl] = args[tl];
    tl++;
  }
  idTok[tl] = '\0';

  const char* te = nullptr;
  uint32_t reqId = 0;
  if (!readHex(idTok, &te, &reqId) || reqId > 0x7FF) {
    Serial.println("[UDS] 用法：uds <req_id>[@resp_id] <hex字节...>");
    Serial.println("[UDS]   例：uds 7e2 22 f1 90 ／ uds 7e2 scan f100 f1ff");
    return;
  }
  const char* rest = args + tl;
  s_reqId = reqId;
  s_respA = reqId + 0x8;
  s_respB = reqId + 0x10;
  s_respFixed = false;
  if (*rest == '@') {
    const char* re = nullptr;
    uint32_t rid = 0;
    if (readHex(rest + 1, &re, &rid) && rid <= 0x7FF) {
      s_respA = rid;
      s_respB = rid;
      s_respFixed = true;
      rest = re;
    } else {
      Serial.println("[UDS] @resp_id 无效（应为 0x7xx），忽略");
    }
  }

  while (*rest == ' ') rest++;
  if (strncmp(rest, "scan", 4) == 0) {
    runScan(rest + 4);
    return;
  }

  // 请求载荷：一串 hex 字节
  uint8_t payload[7];
  uint8_t n = 0;
  const char* p = rest;
  const char* end = nullptr;
  while (n < sizeof(payload)) {
    uint32_t v = 0;
    if (!readHex(p, &end, &v)) break;
    payload[n++] = (uint8_t)(v & 0xFF);
    p = end;
  }
  if (n == 0) {
    Serial.println("[UDS] 缺少请求字节，例：uds 7e2 22 f1 90");
    return;
  }
  if (!sendRequest(payload, n, false)) return;

  uint8_t resp[UDS_MAX_LEN];
  bool cut = false;
  uint8_t rn = waitResponse(resp, sizeof(resp), 600, &cut);
  printResponse(resp, rn, cut);
}
