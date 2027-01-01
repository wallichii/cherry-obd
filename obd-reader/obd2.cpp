#include <Arduino.h>
#include "obd2.h"
#include "can_bus.h"
#include "config.h"
#include "frame_router.h"

// 当前等待中的OBD请求状态（单线程使用：仅在loop任务内读写）
static struct {
  bool waiting;
  bool done;
  uint8_t pid;
  uint8_t len;
  uint8_t value[4];
  uint32_t startMs;
} s_obd = {false, false, 0, 0, {0}, 0};

void obd2OnFrame(const twai_message_t& msg) {
  if (!s_obd.waiting || s_obd.done) {
    return;
  }
  // 仅处理ECU响应范围内的标准数据帧（排除扩展帧与远程帧RTR）
  if (msg.identifier < OBD_RESP_ID_MIN || msg.identifier > OBD_RESP_ID_MAX) {
    return;
  }
  if (msg.flags & (TWAI_MSG_FLAG_EXTD | TWAI_MSG_FLAG_RTR)) {
    return;
  }
  // 单帧PCI：高4位为0，低4位为负载长度
  uint8_t pci = msg.data[0];
  if ((pci & 0xF0) != 0x00) {
    // 多帧(ISO-TP)响应暂不处理，等待后续DTC功能再扩展
    return;
  }
  uint8_t payloadLen = pci & 0x0F;
  if (payloadLen < 3) {
    return;
  }
  // 帧内实际数据必须装下声称的PCI+负载，防止异常DLC读越界
  if (msg.data_length_code < (uint8_t)(1 + payloadLen)) {
    return;
  }
  // 正响应：41 PID value...
  if (msg.data[1] != 0x41 || msg.data[2] != s_obd.pid) {
    return;
  }
  uint8_t valueLen = payloadLen - 2;
  if (valueLen > 4) {
    valueLen = 4;
  }
  for (uint8_t i = 0; i < valueLen; i++) {
    s_obd.value[i] = msg.data[3 + i];
  }
  s_obd.len = valueLen;
  s_obd.done = true;
}

bool obd2Start(uint8_t pid) {
  if (s_obd.waiting) {
    return false;
  }
  // 单帧请求：02 01 PID 00 00 00 00 00（PCI=2，Mode 01，PID）
  uint8_t req[8] = {0x02, 0x01, pid, 0x00, 0x00, 0x00, 0x00, 0x00};
  s_obd.pid = pid;
  s_obd.done = false;
  s_obd.len = 0;
  if (!canSend(OBD_REQUEST_ID, req, 8)) {
    return false;
  }
  s_obd.startMs = millis();
  s_obd.waiting = true;
  return true;
}

int obd2Poll(uint8_t* resp, uint8_t* respLen) {
  if (!s_obd.waiting) {
    return 2;
  }
  // 非阻塞排空总线：统计/串口打印/嗅探/OBD匹配都照常分发
  frameRouterPump(0);
  if (s_obd.done) {
    s_obd.waiting = false;
    for (uint8_t i = 0; i < s_obd.len; i++) {
      resp[i] = s_obd.value[i];
    }
    *respLen = s_obd.len;
    return 1;
  }
  if (millis() - s_obd.startMs >= OBD_RESPONSE_TIMEOUT_MS) {
    s_obd.waiting = false;
    return 2;
  }
  return 0;
}

bool obd2Active() {
  return s_obd.waiting;
}
