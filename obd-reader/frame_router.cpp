#include <Arduino.h>
#include "frame_router.h"
#include "config.h"
#include "can_bus.h"
#include "obd2.h"
#include "ble_service.h"
#include "bms_data.h"

static uint32_t s_lastPrintMs = 0;

// ===== CAN 接收统计 =====
static uint8_t s_idSeen[256];  // 11位标准ID位图（2048位）
static uint16_t s_uniqueIds = 0;
static uint32_t s_extUnique[32];
static uint8_t s_extUniqueCount = 0;
static uint32_t s_totalFrames = 0;
static uint32_t s_extFrames = 0;
static uint32_t s_lastFrameMs = 0;
static bool s_hasFrame = false;
static uint32_t s_rateWindowStart = 0;
static uint32_t s_rateCount = 0;
static uint32_t s_rateFps = 0;

static bool s_sniffOn = false;
// 诊断段抓取：只放行 0x700~0x7FF 并绕过限流，用于被动嗅探稀疏的 ISO-TP 诊断帧
static bool s_diagDump = false;
static uint32_t s_sniffIds[BLE_SNIFF_MAX_IDS];
static uint8_t s_sniffIdCount = 0;
static uint32_t s_sniffIntervalMs = 1000 / BLE_SNIFF_DEFAULT_RATE;
static uint32_t s_lastSniffMs = 0;

static bool sniffIdMatch(uint32_t id) {
  if (s_sniffIdCount == 0) {
    return true;
  }
  for (uint8_t i = 0; i < s_sniffIdCount; i++) {
    if (s_sniffIds[i] == id) {
      return true;
    }
  }
  return false;
}

// 串口原始帧打印限流（运行时可调：串口命令 raw <fps>，0=关闭打印，>=1000=不限流）
static uint16_t s_rawFps = SERIAL_RAW_MAX_FPS;

void frameRouterSetRawFps(uint16_t fps) {
  s_rawFps = fps;
  Serial.printf("[RAW] 串口原始帧限流 = %u fps（0=关闭，>=1000=不限流）\n", (unsigned)s_rawFps);
}

uint16_t frameRouterGetRawFps() { return s_rawFps; }

static void printFrameLimited(const twai_message_t& msg) {
  uint32_t kMinIntervalMs = (s_rawFps > 0 && s_rawFps < 1000) ? (1000 / s_rawFps) : 0;
  if (s_rawFps == 0) {
    return;
  }
  if (s_diagDump) {
    // 诊断抓取模式：非诊断段一律不打，诊断段全量打印，带宽几乎为零且一帧不漏
    if (msg.identifier < 0x700 || msg.identifier > 0x7FF) {
      return;
    }
  } else {
    uint32_t now = millis();
    if (kMinIntervalMs && (now - s_lastPrintMs < kMinIntervalMs)) {
      return;
    }
    s_lastPrintMs = now;
  }
  Serial.printf("[CAN] id=0x%lX dlc=%u data=", (unsigned long)msg.identifier, msg.data_length_code);
  for (uint8_t i = 0; i < msg.data_length_code; i++) {
    Serial.printf("%02X ", msg.data[i]);
  }
  Serial.println();
}

static void markUniqueId(uint32_t id, bool ext) {
  if (!ext && id <= 0x7FF) {
    uint16_t idx = (uint16_t)id;
    uint8_t mask = (uint8_t)(1u << (idx & 7));
    if (!(s_idSeen[idx >> 3] & mask)) {
      s_idSeen[idx >> 3] |= mask;
      s_uniqueIds++;
    }
    return;
  }
  for (uint8_t i = 0; i < s_extUniqueCount; i++) {
    if (s_extUnique[i] == id) {
      return;
    }
  }
  if (s_extUniqueCount < 32) {
    s_extUnique[s_extUniqueCount++] = id;
    s_uniqueIds++;
  }
}

static void recordFrameStats(const twai_message_t& msg) {
  uint32_t now = millis();
  bool ext = (msg.flags & TWAI_MSG_FLAG_EXTD) != 0;
  s_totalFrames++;
  s_hasFrame = true;
  s_lastFrameMs = now;
  s_rateCount++;
  if (ext) {
    s_extFrames++;
  }
  markUniqueId(msg.identifier, ext);
}

static void dispatchFrame(const twai_message_t& msg) {
  recordFrameStats(msg);

  // OBD响应匹配必须每帧都看到，不受打印/嗅探限流影响
  obd2OnFrame(msg);

  // BMS定稿字段解码（内部按ID过滤，Mock模式下跳过）
  bmsDataOnFrame(msg.identifier, msg.data, msg.data_length_code);

  printFrameLimited(msg);

  if (s_sniffOn && sniffIdMatch(msg.identifier)) {
    uint32_t now = millis();
    if (now - s_lastSniffMs >= s_sniffIntervalMs) {
      s_lastSniffMs = now;
      bleServiceSendFrame(msg.identifier, msg.data, msg.data_length_code);
    }
  }
}

void frameRouterInit() {
  s_lastPrintMs = 0;
  s_sniffOn = false;
  s_diagDump = false;
  s_rawFps = SERIAL_RAW_MAX_FPS;
  s_sniffIdCount = 0;
  s_lastSniffMs = 0;

  memset(s_idSeen, 0, sizeof(s_idSeen));
  s_uniqueIds = 0;
  s_extUniqueCount = 0;
  s_totalFrames = 0;
  s_extFrames = 0;
  s_lastFrameMs = 0;
  s_hasFrame = false;
  s_rateWindowStart = millis();
  s_rateCount = 0;
  s_rateFps = 0;
}

void frameRouterGetCanStats(CanBusStats* out) {
  if (!out) {
    return;
  }
  uint32_t now = millis();
  uint32_t elapsed = now - s_rateWindowStart;
  if (elapsed >= 1000) {
    s_rateFps = (uint32_t)((uint64_t)s_rateCount * 1000 / elapsed);
    s_rateCount = 0;
    s_rateWindowStart = now;
  }
  out->fps = s_rateFps;
  out->totalFrames = s_totalFrames;
  out->uniqueIds = s_uniqueIds;
  out->extFrames = s_extFrames;
  out->hasFrame = s_hasFrame;
  out->lastFrameAgeMs = s_hasFrame ? (now - s_lastFrameMs) : 0;
}

void frameRouterPump(uint32_t waitMs) {
  twai_message_t msg;
  bool first = true;
  for (;;) {
    uint32_t wait = first ? waitMs : 0;
    if (!canReceive(&msg, wait)) {
      break;
    }
    first = false;
    dispatchFrame(msg);
  }
}

void frameRouterSetDiagDump(bool on) {
  s_diagDump = on;
  Serial.printf("[DIAG] 诊断段抓取 %s（仅 0x700~0x7FF，绕过限流；再发 diag 关闭）\n",
                on ? "已开启" : "已关闭");
}

void frameRouterSetSniff(bool on, const uint32_t* ids, uint8_t count, uint16_t maxRate) {
  s_sniffOn = on;
  if (!on) {
    s_sniffIdCount = 0;
    return;
  }

  if (count > BLE_SNIFF_MAX_IDS) {
    count = BLE_SNIFF_MAX_IDS;
  }
  if (ids && count > 0) {
    for (uint8_t i = 0; i < count; i++) {
      s_sniffIds[i] = ids[i];
    }
    s_sniffIdCount = count;
  } else {
    s_sniffIdCount = 0;
  }

  if (maxRate < 1) {
    maxRate = 1;
  }
  if (maxRate > BLE_SNIFF_MAX_RATE) {
    maxRate = BLE_SNIFF_MAX_RATE;
  }
  s_sniffIntervalMs = 1000 / maxRate;
  // 允许首帧立即转发
  s_lastSniffMs = millis() - s_sniffIntervalMs;
}
