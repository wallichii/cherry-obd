#include <Arduino.h>
#include <BLE.h>
#include <string.h>
#include <stdlib.h>
#include <stdio.h>
#include <time.h>
#include <sys/time.h>
#include "config.h"
#include <math.h>
#include "ble_service.h"
#include "device_identity.h"
#include "frame_router.h"
#include "can_bus.h"
#include "bms_data.h"
#include "stats_store.h"
#include "log_store.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"

// ===== GATT UUID（a1b20001~0004，仅第一段末位不同）=====
static const BLEUUID kServiceUuid("a1b20001-c3d4-4e5f-8a6b-7c8d9e0f1a2b");
static const BLEUUID kCmdUuid("a1b20002-c3d4-4e5f-8a6b-7c8d9e0f1a2b");
static const BLEUUID kDataUuid("a1b20003-c3d4-4e5f-8a6b-7c8d9e0f1a2b");
static const BLEUUID kStatusUuid("a1b20004-c3d4-4e5f-8a6b-7c8d9e0f1a2b");

static const uint16_t kCmdMaxLen = 160;
// 单条通知长度上限（需小于协商MTU-3，实际按 s_peerMtu 在postNotify里校验）
// 256 足够（协议上限约182B），比512节省任务栈
static const uint16_t kNotifyMaxLen = 256;
static const uint8_t kCmdQueueLen = 4;
static const uint8_t kNotifyQueueLen = 32;  // 16→32：容纳快照+历史+嗅探并发突发

struct CmdMsg {
  uint16_t len;
  char data[kCmdMaxLen];
};

struct NotifyMsg {
  uint16_t len;
  uint8_t target;  // 0=Data特征 1=Status特征（hello）
  char data[kNotifyMaxLen];
};

static BLECharacteristic s_dataChr;
static BLECharacteristic s_statusChr;
static QueueHandle_t s_cmdQueue = nullptr;
static QueueHandle_t s_notifyQueue = nullptr;
static volatile bool s_connected = false;
// 仅在收到经过配对鉴权的Cmd写入后置位，断开即复位
static volatile bool s_authorized = false;
// 断开复位请求：onDisconnect回调置位、loop消费（快速重连也不残留旧会话状态）
static volatile bool s_disconnectReq = false;

// 对端协商MTU：通知分包上限 = MTU-3；<190时明细消息发不出（postNotify丢弃+告警）
static volatile uint16_t s_peerMtu = 23;
static bool s_mtuWarned = false;

// ===== BLE回调 → loop 的事件标志 =====
// NimBLE 回调运行在 nimble_host 任务（栈很小）：回调里禁止日志落盘/大局部变量/
// 阻塞IO，只写标志位，由 loop 任务统一打印日志和处理后续动作
static volatile bool s_evtConnect = false;
static uint8_t s_evtConnFlags = 0;  // bit0 enc bit1 auth bit2 bond
static volatile bool s_evtMtuChanged = false;
static volatile bool s_evtDisconnect = false;
static volatile uint8_t s_evtDiscReason = 0;
static volatile uint8_t s_evtPair = 0;      // 1=OK 2=FAILED 3=passkey requested
static volatile uint8_t s_evtSubStatus = 0; // 0=无 1=订阅 2=取消订阅
static volatile uint8_t s_evtSubData = 0;
static volatile bool s_evtHelloReq = false;
static volatile bool s_evtAdvRestart = false;

// 订阅状态与嗅探开关（命令由loop任务处理）
static bool s_subObd = false;
static bool s_subBms = false;
static bool s_sniffOn = false;
static uint32_t s_lastSnapshotMs = 0;

// 状态特征值：hello消息，连接后notify且Read返回
static char s_helloMsg[112];

// ===== 历史统计同步状态（APP发 hist 命令后逐条回传）=====
static bool s_histActive = false;
static uint16_t s_histRemain = 0;
static bool s_histHasRec = false;
static bool s_histSentG0 = false;
static StatsRecord s_histRec;

// ===== 命令分片重组（APP按20字节分片写入时累积到完整JSON对象）=====
static char s_cmdBuf[kCmdMaxLen];
static uint16_t s_cmdLen = 0;
static int8_t s_cmdDepth = 0;
static bool s_cmdInString = false;
static bool s_cmdEscape = false;

// ===== 车辆快照值 =====
static bool s_rpmValid = false;
static float s_rpm = 0.0f;
static uint32_t s_rpmMs = 0;

static bool s_spdValid = false;
static uint8_t s_spd = 0;
static uint32_t s_spdMs = 0;

static bool s_coolValid = false;
static int s_cool = 0;
static uint32_t s_coolMs = 0;

static bool s_voltValid = false;
static float s_volt = 0.0f;
static uint32_t s_voltMs = 0;

// Mock演示模式状态（无CAN时生成模拟OBD数据）
static bool s_mockOn = false;
static uint32_t s_mockStartMs = 0;
static uint32_t s_lastMockMs = 0;
// 诊断计数（串口 status 命令查询）
static uint32_t s_snapshotQueued = 0;
static uint32_t s_notifySkipped = 0;
static uint32_t s_notifyFailed = 0;
static uint32_t s_notifyDropped = 0;  // 超MTU/队列满被丢弃

// ===== 轻量JSON读取（命令格式扁平固定，避免引入JSON库占用RAM）=====

// 定位 "key" 后的值首字符，找不到返回nullptr
static const char* jsonValueStart(const char* json, const char* key) {
  char pat[24];
  size_t klen = strlen(key);
  if (klen + 3 > sizeof(pat)) {
    return nullptr;
  }
  pat[0] = '"';
  memcpy(pat + 1, key, klen);
  pat[klen + 1] = '"';
  pat[klen + 2] = '\0';
  const char* p = strstr(json, pat);
  if (!p) {
    return nullptr;
  }
  p += klen + 2;
  while (*p == ' ' || *p == '\t') {
    p++;
  }
  if (*p != ':') {
    return nullptr;
  }
  p++;
  while (*p == ' ' || *p == '\t') {
    p++;
  }
  return p;
}

static bool jsonGetString(const char* json, const char* key, char* out, size_t outSize) {
  const char* p = jsonValueStart(json, key);
  if (!p || *p != '"') {
    return false;
  }
  p++;
  size_t n = 0;
  while (*p && *p != '"') {
    if (n + 1 < outSize) {
      out[n++] = *p;
    }
    p++;
  }
  if (*p != '"') {
    return false;
  }
  out[n] = '\0';
  return true;
}

static bool jsonGetInt(const char* json, const char* key, long* out) {
  const char* p = jsonValueStart(json, key);
  if (!p) {
    return false;
  }
  if (*p != '-' && (*p < '0' || *p > '9')) {
    return false;
  }
  char* end = nullptr;
  long long v = strtoll(p, &end, 10);  // 64位解析防2038年long溢出
  if (end == p) {
    return false;
  }
  if (v > LONG_MAX) {
    v = LONG_MAX;
  } else if (v < LONG_MIN) {
    v = LONG_MIN;
  }
  *out = (long)v;
  return true;
}

// 解析 "ids":["1A4","2A0"]（也兼容不带引号或0x前缀的写法）
static uint8_t jsonGetIdArray(const char* json, const char* key, uint32_t* ids, uint8_t maxCount) {
  const char* p = jsonValueStart(json, key);
  if (!p || *p != '[') {
    return 0;
  }
  p++;
  uint8_t count = 0;
  while (*p && *p != ']' && count < maxCount) {
    while (*p == ' ' || *p == '\t' || *p == ',' || *p == '"') {
      p++;
    }
    if (*p == ']' || *p == '\0') {
      break;
    }
    char tok[12];
    size_t n = 0;
    while (*p && *p != '"' && *p != ',' && *p != ']' && *p != ' ' && n + 1 < sizeof(tok)) {
      tok[n++] = *p++;
    }
    tok[n] = '\0';
    if (n > 0) {
      char* end = nullptr;
      unsigned long v = strtoul(tok, &end, 16);
      if (end != tok) {
        ids[count++] = (uint32_t)v;
      }
    }
    while (*p && *p != ',' && *p != ']') {
      p++;
    }
    if (*p == ',') {
      p++;
    }
  }
  return count;
}

// ===== 通知队列 =====

// 入队一条通知（超对端MTU或队列满则丢弃，绝不阻塞调用方）
static bool postNotifyTo(uint8_t target, const char* data, size_t len) {
  if (!s_notifyQueue || len == 0 || len > kNotifyMaxLen) {
    return false;
  }
  size_t limit = (s_peerMtu > 3) ? (size_t)(s_peerMtu - 3) : 20;
  if (len > limit) {
    // 超MTU的通知会被协议栈截断/拒绝：丢弃明细并告警一次（APP端表现为数据延迟提示）
    s_notifyDropped++;
    if (!s_mtuWarned) {
      s_mtuWarned = true;
      Serial.printf("[BLE] peer MTU %u too small (msg %u bytes), detail messages dropped\n",
                    (unsigned)s_peerMtu, (unsigned)len);
      logStorePrintf("BLE", "MTU %u too small, msg %u dropped", (unsigned)s_peerMtu, (unsigned)len);
      char err[64];
      int n = snprintf(err, sizeof(err), "{\"t\":\"err\",\"c\":\"mtu\",\"need\":%u,\"got\":%u}",
                       (unsigned)(len + 3), (unsigned)s_peerMtu);
      if (n > 0 && (size_t)n <= limit) {
        NotifyMsg m;
        m.target = target;
        m.len = (uint16_t)n;
        memcpy(m.data, err, (size_t)n);
        xQueueSend(s_notifyQueue, &m, 0);
      }
    }
    return false;
  }
  NotifyMsg msg;
  msg.target = target;
  msg.len = (uint16_t)len;
  memcpy(msg.data, data, len);
  if (xQueueSend(s_notifyQueue, &msg, 0) != pdTRUE) {
    s_notifyDropped++;
    return false;
  }
  return true;
}

static bool postNotify(const char* data, size_t len) {
  return postNotifyTo(0, data, len);
}

// Status特征通知（hello等）：与Data共用发送任务，保证notify只有一个调用上下文
static bool postNotifyStatus(const char* data, size_t len) {
  return postNotifyTo(1, data, len);
}

// 在蓝牙回调任务中把写入字节重组为完整JSON命令并投入命令队列
static void feedCommandBytes(const uint8_t* data, size_t len) {
  for (size_t i = 0; i < len; i++) {
    char ch = (char)data[i];

    if (ch == '\r' || ch == '\n') {
      // 换行用于终止/丢弃未完成的分片，便于APP失败重试时重新同步
      s_cmdLen = 0;
      continue;
    }

    if (s_cmdLen > 0 && ch == '{') {
      // 命令均为单层JSON且不含字符串内的'{'，遇到起始符说明上次写入残留了半截命令，
      // 直接丢弃重来，保证APP失败重试能重新同步
      s_cmdLen = 0;
      s_cmdDepth = 0;
      s_cmdInString = false;
      s_cmdEscape = false;
    }

    if (s_cmdLen == 0) {
      // 丢弃JSON起始符之前的空白/噪声
      if (ch != '{') {
        continue;
      }
      s_cmdDepth = 0;
      s_cmdInString = false;
      s_cmdEscape = false;
    }
    if (s_cmdLen >= kCmdMaxLen - 1) {
      // 超长命令直接丢弃
      s_cmdLen = 0;
      return;
    }
    s_cmdBuf[s_cmdLen++] = ch;

    if (s_cmdInString) {
      if (s_cmdEscape) {
        s_cmdEscape = false;
      } else if (ch == '\\') {
        s_cmdEscape = true;
      } else if (ch == '"') {
        s_cmdInString = false;
      }
    } else {
      if (ch == '"') {
        s_cmdInString = true;
      } else if (ch == '{') {
        s_cmdDepth++;
      } else if (ch == '}') {
        s_cmdDepth--;
        if (s_cmdDepth == 0) {
          s_cmdBuf[s_cmdLen] = '\0';
          if (s_cmdQueue) {
            // 静态scratch避免在NimBLE回调任务栈上分配164B
            static CmdMsg s_cmdTx;
            s_cmdTx.len = s_cmdLen;
            memcpy(s_cmdTx.data, s_cmdBuf, s_cmdLen + 1);
            xQueueSend(s_cmdQueue, &s_cmdTx, 0);
          }
          s_cmdLen = 0;
        }
      }
    }
  }
}

// 通知发送任务：全固件唯一的notify调用上下文（Data/Status共用，避免跨任务并发）
static void notifyTask(void* arg) {
  (void)arg;
  NotifyMsg msg;
  for (;;) {
    if (xQueueReceive(s_notifyQueue, &msg, portMAX_DELAY) != pdTRUE) {
      continue;
    }
    BLECharacteristic& chr = msg.target ? s_statusChr : s_dataChr;
    if (!chr || chr.getSubscribedCount() == 0) {
      s_notifySkipped++;
      continue;
    }
    BTStatus st = chr.notify((const uint8_t*)msg.data, msg.len);
    if (!st) {
      s_notifyFailed++;
      Serial.printf("[BLE] notify failed: %s\n", st.toString());
    }
  }
}

// ===== 快照组装 =====

static bool fieldFresh(bool valid, uint32_t updatedMs, uint32_t now) {
  return valid && (now - updatedMs) < OBD_VALUE_EXPIRE_MS;
}

static bool bmsFresh(const BmsData* d, uint32_t now) {
  return d && d->valid && (now - d->updatedMs) < BMS_VALUE_EXPIRE_MS;
}

static void buildSnapshot(char* out, size_t size) {
  uint32_t now = millis();
  int n = snprintf(out, size, "{\"t\":\"m\",\"ms\":%lu", (unsigned long)now);
  if (s_subObd) {
    n += snprintf(out + n, size - n, ",\"obd\":{");
    bool first = true;
    if (fieldFresh(s_rpmValid, s_rpmMs, now)) {
      n += snprintf(out + n, size - n, "%s\"rpm\":%.1f", first ? "" : ",", s_rpm);
      first = false;
    }
    if (fieldFresh(s_spdValid, s_spdMs, now)) {
      n += snprintf(out + n, size - n, "%s\"spd\":%u", first ? "" : ",", (unsigned)s_spd);
      first = false;
    }
    if (fieldFresh(s_coolValid, s_coolMs, now)) {
      n += snprintf(out + n, size - n, "%s\"cool\":%d", first ? "" : ",", s_cool);
      first = false;
    }
    if (fieldFresh(s_voltValid, s_voltMs, now)) {
      n += snprintf(out + n, size - n, "%s\"volt\":%.2f", first ? "" : ",", s_volt);
      first = false;
    }
    n += snprintf(out + n, size - n, "}");
  }
  snprintf(out + n, size - n, "}");
}

static const char* twaiStateName(twai_state_t st) {
  switch (st) {
    case TWAI_STATE_RUNNING: return "RUNNING";
    case TWAI_STATE_BUS_OFF: return "BUS_OFF";
    case TWAI_STATE_RECOVERING: return "RECOVERING";
    case TWAI_STATE_STOPPED: return "STOPPED";
    default: return "UNKNOWN";
  }
}

// CAN状态消息：模式/状态/帧率/总帧数/唯一ID数/错误计数/扩展帧/最后帧时间/运行时间
static void buildCanStatus(char* out, size_t size) {
  CanBusStats stats;
  frameRouterGetCanStats(&stats);
  twai_status_info_t info;
  bool hasInfo = canBusGetStatusInfo(&info);
  long lastAge = stats.hasFrame ? (long)stats.lastFrameAgeMs : -1;
  snprintf(out, size,
           "{\"t\":\"can\",\"mode\":\"%s\",\"state\":\"%s\",\"fps\":%lu,\"total\":%lu,"
           "\"ids\":%u,\"rec\":%lu,\"tec\":%lu,\"ext\":%lu,\"last\":%ld,\"uptime\":%lu}",
           canBusModeName(), hasInfo ? twaiStateName(info.state) : "UNKNOWN",
           (unsigned long)stats.fps, (unsigned long)stats.totalFrames, (unsigned)stats.uniqueIds,
           (unsigned long)(hasInfo ? info.rx_error_counter : 0),
           (unsigned long)(hasInfo ? info.tx_error_counter : 0), (unsigned long)stats.extFrames,
           lastAge, (unsigned long)(millis() / 1000));
}

// 28路温度明细按探头偏移分片（o=起始探头号，无效路下发 null；无有效数据时发空数组让APP清空）
static void buildTemps(char* out, size_t size, bool fresh, const BmsData* d, uint8_t offset,
                       uint8_t count) {
  int n = snprintf(out, size, "{\"t\":\"tp\",\"o\":%u,\"v\":[", (unsigned)offset);
  if (fresh && d && d->tempCount > 0) {
    uint8_t end = (uint8_t)(offset + count);
    if (end > d->tempCount) {
      end = d->tempCount;
    }
    for (uint8_t i = offset; i < end; i++) {
      if (d->temps[i] == 0.0f) {
        n += snprintf(out + n, size - n, "%snull", i == offset ? "" : ",");
      } else {
        n += snprintf(out + n, size - n, "%s%.1f", i == offset ? "" : ",", d->temps[i]);
      }
    }
  }
  snprintf(out + n, size - n, "]}");
}

// 106串单体电压按偏移分片（o=起始编号，从0开始）
static void buildCellChunk(char* out, size_t size, bool fresh, const BmsData* d, uint16_t offset,
                           uint16_t count) {
  int n = snprintf(out, size, "{\"t\":\"c\",\"o\":%u,\"v\":[", (unsigned)offset);
  if (fresh && d) {
    for (uint16_t i = 0; i < count && offset + i < BMS_MAX_CELLS; i++) {
      n += snprintf(out + n, size - n, "%s%u", i == 0 ? "" : ",", (unsigned)d->cells[offset + i]);
    }
  }
  snprintf(out + n, size - n, "]}");
}

// BMS汇总拆成3组小消息（单包控制在MTU 185以内），APP按g=0..2合并
// 只推送本周期新鲜的字段组（真实解码仅覆盖定稿字段，缺省键APP侧显示--；Mock全新鲜）
static void sendBmsSummary(const BmsData* d, uint32_t now) {
  char buf[kNotifyMaxLen];
  if (!bmsFresh(d, now)) {
    static const char kClear[] = "{\"t\":\"bs\",\"clear\":1}";
    postNotify(kClear, sizeof(kClear) - 1);
    return;
  }
#define BMS_Fresh(f) bmsFieldFresh(d, (f), now)
#define BMS_ADD(fmt, ...)                                         \
  do {                                                            \
    n += snprintf(buf + n, sizeof(buf) - n, "%s" fmt,             \
                  first ? "" : ",", __VA_ARGS__);                 \
    first = false;                                                \
  } while (0)

  int n;
  bool first;
  // g0：电量/电压/电流/功率
  n = snprintf(buf, sizeof(buf), "{\"t\":\"bs\",\"g\":0,\"d\":{");
  first = true;
  if (BMS_Fresh(BF_SOC)) BMS_ADD("\"soc\":%.2f", d->soc);
  if (BMS_Fresh(BF_ENERGY)) {
    BMS_ADD("\"remain\":%.2f", d->remainKwh);
    BMS_ADD("\"total\":%.2f", d->totalKwh);
  }
  if (BMS_Fresh(BF_PACKV)) BMS_ADD("\"pack_v\":%.2f", d->packV);
  if (BMS_Fresh(BF_BUSV)) BMS_ADD("\"bus_v\":%.2f", d->busV);
  if (BMS_Fresh(BF_SUMV)) BMS_ADD("\"sum_v\":%.2f", d->sumV);
  if (BMS_Fresh(BF_CUR)) BMS_ADD("\"cur\":%.2f", d->cur);
  if (BMS_Fresh(BF_PWR)) BMS_ADD("\"pwr\":%.2f", d->powerKw);
  if (BMS_Fresh(BF_PACKPWR)) BMS_ADD("\"pack_pwr\":%.2f", d->packPowerKw);
  if (!first) {
    snprintf(buf + n, sizeof(buf) - n, "}}");
    postNotify(buf, strlen(buf));
  }
  // g1：健康/续航/里程/单体汇总/温度汇总
  n = snprintf(buf, sizeof(buf), "{\"t\":\"bs\",\"g\":1,\"d\":{");
  first = true;
  if (BMS_Fresh(BF_SOH)) BMS_ADD("\"soh\":%.1f", d->soh);
  if (BMS_Fresh(BF_RANGE)) BMS_ADD("\"range\":%.1f", d->rangeKm);
  if (BMS_Fresh(BF_TRIP)) BMS_ADD("\"trip\":%.1f", d->tripKm);
  if (BMS_Fresh(BF_CELL)) {
    BMS_ADD("\"vmax\":%d", d->vmaxMv);
    BMS_ADD("\"vmin\":%d", d->vminMv);
    BMS_ADD("\"vdiff\":%d", d->vdiffMv);
  }
  if (BMS_Fresh(BF_TEMP)) {
    BMS_ADD("\"tmax\":%.1f", d->tmax);
    BMS_ADD("\"tmin\":%.1f", d->tmin);
    BMS_ADD("\"tavg\":%.1f", d->tavg);
  }
  if (!first) {
    snprintf(buf + n, sizeof(buf) - n, "}}");
    postNotify(buf, strlen(buf));
  }
  // g2：数量/12V/状态/百公里电耗
  n = snprintf(buf, sizeof(buf), "{\"t\":\"bs\",\"g\":2,\"d\":{");
  first = true;
  if (BMS_Fresh(BF_CELL)) {
    BMS_ADD("\"cells\":%u", (unsigned)d->cellCount);
    BMS_ADD("\"cells_total\":%u", (unsigned)d->cellTotal);
  }
  if (BMS_Fresh(BF_TEMP)) BMS_ADD("\"probes\":%u", (unsigned)d->tempProbes);
  if (BMS_Fresh(BF_V12)) BMS_ADD("\"v12\":%.2f", d->v12);
  if (BMS_Fresh(BF_STATE)) BMS_ADD("\"state\":\"%s\"", d->state);
  if (BMS_Fresh(BF_SLEEP)) BMS_ADD("\"sleep\":%d", d->asleep ? 1 : 0);
  if (BMS_Fresh(BF_CONS) && d->hasConsumption) BMS_ADD("\"cons\":%.1f", d->consumption);
  if (!first) {
    snprintf(buf + n, sizeof(buf) - n, "}}");
    postNotify(buf, strlen(buf));
  }
#undef BMS_Fresh
#undef BMS_ADD
}

// ===== 历史统计同步（g0=元数据+CAN，g1=BMS+OBD，单包均<182B兼容MTU 185）=====

static void buildHistG0(const StatsRecord& r, char* out, size_t size) {
  snprintf(out, size,
           "{\"t\":\"h\",\"i\":%lu,\"b\":%u,\"u\":%lu,\"e\":%lu,\"g\":0,\"d\":{\"fl\":%u,"
           "\"ct\":%lu,\"cf\":%u,\"ca\":%u,\"ci\":%u,\"cr\":%u,\"ce\":%u,\"cx\":%u}}",
           (unsigned long)r.seq, (unsigned)r.bootId, (unsigned long)r.uptimeS,
           (unsigned long)r.epoch, (unsigned)r.flags, (unsigned long)r.canTotal,
           (unsigned)r.canFpsMax, (unsigned)r.canFpsAvg, (unsigned)r.canIds, (unsigned)r.canRec,
           (unsigned)r.canTec, (unsigned)r.canExt);
}

static void buildHistG1(const StatsRecord& r, char* out, size_t size) {
  snprintf(out, size,
           "{\"t\":\"h\",\"i\":%lu,\"g\":1,\"d\":{\"s0\":%u,\"s1\":%u,\"p0\":%u,\"p1\":%u,"
           "\"k0\":%u,\"k1\":%u,\"t0\":%d,\"t1\":%d,\"n\":%u,\"o0\":%u,\"o1\":%u,\"o2\":%u,\"o3\":%d}}",
           (unsigned long)r.seq, (unsigned)r.socMin, (unsigned)r.socMax, (unsigned)r.packVMin,
           (unsigned)r.packVMax, (unsigned)r.cellMin, (unsigned)r.cellMax, (int)r.tempMin,
           (int)r.tempMax, (unsigned)r.cellCount, (unsigned)r.obdSpdMax, (unsigned)r.obdRpmMax,
           (unsigned)r.obdVoltMin, (int)r.obdCoolMax);
}

// 每个loop推进一条记录的回传（g0、g1分两次投递，队列满时下个loop重试）
static void pumpHistSync() {
  if (!s_histActive) {
    return;
  }
  char buf[kNotifyMaxLen];
  if (s_histHasRec) {
    if (!s_histSentG0) {
      buildHistG0(s_histRec, buf, sizeof(buf));
      if (postNotify(buf, strlen(buf))) {
        s_histSentG0 = true;
      }
    } else {
      buildHistG1(s_histRec, buf, sizeof(buf));
      if (postNotify(buf, strlen(buf))) {
        s_histHasRec = false;
        s_histRemain--;
      }
    }
  }
  if (!s_histHasRec) {
    if (s_histRemain == 0 || !statsStoreSyncNext(&s_histRec)) {
      s_histActive = false;
      statsStoreSyncCancel();  // 正常完成也关文件句柄（remain==0短路时SyncNext不会被调用）
      static const char kDone[] = "{\"t\":\"hd\"}";
      postNotify(kDone, sizeof(kDone) - 1);
      Serial.println("[BLE] hist sync done");
      logStorePrintf("BLE", "hist sync done");
    } else {
      s_histHasRec = true;
      s_histSentG0 = false;
    }
  }
}

// ===== 命令处理（loop任务）=====

static void handleCommand(const char* json) {
  char cmd[12];
  if (!jsonGetString(json, "c", cmd, sizeof(cmd))) {
    return;
  }

  if (strcmp(cmd, "sub") == 0) {
    long obd = 0;
    long bms = 0;
    jsonGetInt(json, "obd", &obd);
    jsonGetInt(json, "bms", &bms);
    s_subObd = (obd != 0);
    s_subBms = (bms != 0);
    Serial.printf("[BLE] cmd sub obd=%d bms=%d\n", s_subObd ? 1 : 0, s_subBms ? 1 : 0);
    logStorePrintf("BLE", "sub obd=%d bms=%d", s_subObd ? 1 : 0, s_subBms ? 1 : 0);
    // 订阅后立即补发一帧快照
    s_lastSnapshotMs = millis() - BLE_SNAPSHOT_INTERVAL_MS;
    static const char kAck[] = "{\"t\":\"ack\",\"c\":\"sub\"}";
    postNotify(kAck, sizeof(kAck) - 1);
  } else if (strcmp(cmd, "sniff") == 0) {
    long on = 0;
    jsonGetInt(json, "on", &on);
    bool enabled = (on != 0);
    if (enabled) {
      uint32_t ids[BLE_SNIFF_MAX_IDS];
      uint8_t count = jsonGetIdArray(json, "ids", ids, BLE_SNIFF_MAX_IDS);
      long rate = BLE_SNIFF_DEFAULT_RATE;
      if (!jsonGetInt(json, "rate", &rate)) {
        rate = BLE_SNIFF_DEFAULT_RATE;
      }
      if (rate < 1) {
        rate = 1;
      }
      if (rate > BLE_SNIFF_MAX_RATE) {
        rate = BLE_SNIFF_MAX_RATE;
      }
      s_sniffOn = true;
      frameRouterSetSniff(true, ids, count, (uint16_t)rate);
      logStorePrintf("BLE", "sniff on ids=%u rate=%lu", (unsigned)count, (unsigned long)rate);
    } else {
      s_sniffOn = false;
      frameRouterSetSniff(false, nullptr, 0, 0);
      logStorePrintf("BLE", "sniff off");
    }
    static const char kAck[] = "{\"t\":\"ack\",\"c\":\"sniff\"}";
    postNotify(kAck, sizeof(kAck) - 1);
  } else if (strcmp(cmd, "hist") == 0) {
    // 回传设备端存储的统计记录：from=已同步到的序号（0=全量），n=本次最多条数
    long from = 0;
    long n = STATS_SYNC_MAX;
    jsonGetInt(json, "from", &from);
    if (!jsonGetInt(json, "n", &n)) {
      n = STATS_SYNC_MAX;
    }
    if (n < 1) {
      n = 1;
    }
    if (n > STATS_SYNC_MAX) {
      n = STATS_SYNC_MAX;
    }
    uint16_t send = 0;
    uint32_t total = 0;
    uint32_t last = 0;
    statsStoreBeginSync((uint32_t)from, (uint16_t)n, &send, &total, &last);
    s_histRemain = send;
    s_histHasRec = false;
    s_histSentG0 = false;
    s_histActive = (send > 0);
    char buf[kNotifyMaxLen];
    snprintf(buf, sizeof(buf), "{\"t\":\"hh\",\"n\":%u,\"tot\":%lu,\"last\":%lu}",
             (unsigned)send, (unsigned long)total, (unsigned long)last);
    postNotify(buf, strlen(buf));
    if (send == 0) {
      static const char kDone[] = "{\"t\":\"hd\"}";
      postNotify(kDone, sizeof(kDone) - 1);
    }
    Serial.printf("[BLE] hist from=%ld send=%u tot=%lu last=%lu\n", from, (unsigned)send,
                  (unsigned long)total, (unsigned long)last);
    logStorePrintf("BLE", "hist sync start from=%ld send=%u tot=%lu", from, (unsigned)send,
                   (unsigned long)total);
  } else if (strcmp(cmd, "time") == 0) {
    // APP下发本机时间：断电即丢失，每次上电重连后重发；记录写入时取 time() 作 epoch
    long epoch = 0;
    if (jsonGetInt(json, "epoch", &epoch) && (unsigned long)epoch >= TIME_VALID_EPOCH) {
      struct timeval tv;
      tv.tv_sec = (time_t)epoch;
      tv.tv_usec = 0;
      settimeofday(&tv, nullptr);
      Serial.printf("[BLE] time set %ld\n", epoch);
      logStorePrintf("BLE", "time set epoch=%ld", epoch);
      static const char kAck[] = "{\"t\":\"ack\",\"c\":\"time\"}";
      postNotify(kAck, sizeof(kAck) - 1);
    }
  }
}

// ===== 对外接口 =====

static bool s_bleReady = false;
static bool s_queuesDone = false;
static uint32_t s_lastInitMs = 0;
static uint8_t s_initAttempts = 0;

void bleServiceInit() {
  s_lastInitMs = millis();
  if (s_initAttempts < 255) {
    s_initAttempts++;
  }
  char devName[24];
  deviceIdentityGetName(devName, sizeof(devName));
  snprintf(s_helloMsg, sizeof(s_helloMsg),
           "{\"t\":\"hello\",\"proto\":\"%s\",\"fw\":\"%s\",\"name\":\"%s\",\"boot\":%u}",
           PROTO_VERSION, FW_VERSION, devName, (unsigned)statsStoreGetBootId());

  if (!s_queuesDone) {
    s_cmdQueue = xQueueCreate(kCmdQueueLen, sizeof(CmdMsg));
    s_notifyQueue = xQueueCreate(kNotifyQueueLen, sizeof(NotifyMsg));
    s_queuesDone = true;
  }

  BTStatus st = BLE.begin(String(devName));
  if (!st) {
    Serial.printf("[BLE] init failed: %s\n", st.toString());
    return;
  }
  BLE.setMTU(512);

  // 配对鉴权：绑定码作为LE Secure Connections静态Passkey（标签6位码），
  // 首次连接由手机系统弹窗输入，配对成功后绑定保存LTK，后续重连自动加密无需再输码
  BLESecurity sec = BLE.getSecurity();
  sec.setIOCapability(BLEIOCapability::DisplayOnly);
  sec.setStaticPassKey(deviceIdentityGetBindCode());
  sec.setAuthenticationMode(true, true, true);  // bonding + MITM + Secure Connections
  sec.setForceAuthentication(true);
  sec.onPassKeyDisplay([](const BLEConnInfo& conn, uint32_t passKey) {
    (void)conn;
    (void)passKey;
    // 不在串口打印绑定码本身，配对码印在设备标签上；仅置标志由loop打印
    s_evtPair = 3;
  });
  sec.onAuthenticationComplete([](const BLEConnInfo& conn, bool success) {
    (void)conn;
    if (!success) {
      s_authorized = false;
    }
    s_evtPair = success ? 1 : 2;
  });
  Serial.printf("[BLE] stack=%s name=%s mtu=%u security=LESC+passkey\n",
                BLE.getStackName(), devName, (unsigned)BLE.getMTU());

  BLEServer server = BLE.createServer();
  if (!server) {
    Serial.println("[BLE] createServer failed");
    return;
  }

  server.onConnect([](BLEServer& srv, const BLEConnInfo& conn) {
    (void)srv;
    s_connected = true;
    s_authorized = false;
    // 记录初始MTU（后续协商结果由onMtuChanged更新）
    uint16_t mtu = conn.getMTU();
    s_peerMtu = (mtu >= 23) ? mtu : 23;
    s_evtConnFlags = (conn.isEncrypted() ? 1 : 0) | (conn.isAuthenticated() ? 2 : 0) |
                     (conn.isBonded() ? 4 : 0);
    s_mtuWarned = false;
    s_evtConnect = true;
    s_evtHelloReq = true;  // 若已订阅状态通知由loop立即补发hello
  });
  server.onMtuChanged([](BLEServer& srv, const BLEConnInfo& conn, uint16_t mtu) {
    (void)srv;
    (void)conn;
    if (mtu >= 23) {
      s_peerMtu = mtu;
    }
    s_evtMtuChanged = true;
  });
  server.onDisconnect([](BLEServer& srv, const BLEConnInfo& conn, uint8_t reason) {
    (void)srv;
    (void)conn;
    s_connected = false;
    s_authorized = false;
    // 置复位请求，由loop消费：复位订阅/嗅探/同步、清重组缓冲与命令队列
    // （不能在本回调直接改loop侧状态，且快速重连时loop也可能看不到false）
    s_disconnectReq = true;
    s_evtDiscReason = reason;
    s_evtDisconnect = true;
    s_evtAdvRestart = true;  // 广播重启也交给loop（回调里不做BLE API/IO）
  });

  BLEService svc = server.createService(kServiceUuid);
  if (!svc) {
    Serial.println("[BLE] createService failed");
    return;
  }

  // Cmd：写（带/不带响应）；Data：通知；Status：可读+通知
  // 命令写入与状态读取要求经过 MITM 鉴权的配对加密链路
  BLECharacteristic cmdChr = svc.createCharacteristic(
      kCmdUuid, BLEProperty::Write | BLEProperty::WriteNR, BLEPermission::WriteAuthenticated);
  s_dataChr = svc.createCharacteristic(kDataUuid, BLEProperty::Notify, BLEPermission::None);
  s_statusChr = svc.createCharacteristic(
      kStatusUuid, BLEProperty::Read | BLEProperty::Notify, BLEPermission::ReadAuthenticated);
  if (!cmdChr || !s_dataChr || !s_statusChr) {
    Serial.println("[BLE] createCharacteristic failed");
    return;
  }

  // Read 状态特征始终返回hello
  s_statusChr.setValue((const uint8_t*)s_helloMsg, strlen(s_helloMsg));

  // 客户端订阅状态通知后请求推送hello（实际发送由loop经notifyTask完成）
  s_statusChr.onSubscribe([](BLECharacteristic& chr, const BLEConnInfo& conn, uint16_t subValue) {
    (void)conn;
    (void)chr;
    s_evtSubStatus = (subValue != 0) ? 1 : 2;
    if (subValue != 0) {
      s_evtHelloReq = true;
    }
  });

  // 数据通知订阅状态日志（调试Mock/快照下发）
  s_dataChr.onSubscribe([](BLECharacteristic& chr, const BLEConnInfo& conn, uint16_t subValue) {
    (void)chr;
    (void)conn;
    s_evtSubData = (subValue != 0) ? 1 : 2;
  });

  // 客户端写入命令：仅在蓝牙回调中拷贝字节入队，实际解析在loop任务
  cmdChr.onWrite([](BLECharacteristic& chr, const BLEConnInfo& conn) {
    (void)conn;
    // 该特征要求 WriteAuthenticated，能写入说明已通过绑定码配对鉴权
    s_authorized = true;
    size_t len = 0;
    const uint8_t* data = chr.getValue(&len);
    if (data && len > 0) {
      feedCommandBytes(data, len);
    }
  });

  BTStatus srvStatus = server.start();
  if (!srvStatus) {
    Serial.printf("[BLE] server start failed: %s\n", srvStatus.toString());
    return;
  }

  BLEAdvertising adv = BLE.getAdvertising();
  adv.addServiceUUID(kServiceUuid);
  BTStatus advStatus = adv.start();
  if (!advStatus) {
    Serial.printf("[BLE] advertising start failed: %s\n", advStatus.toString());
    return;
  }
  Serial.println("[BLE] advertising started");

  xTaskCreate(notifyTask, "ble_notify", 4096, nullptr, 2, nullptr);
  s_bleReady = true;
  logStorePrintf("BLE", "init ok stack=%s", BLE.getStackName());
}

// 生成变化的模拟OBD值（5Hz刷新，快照仍按1Hz下发）
static void updateMockValues(uint32_t now) {
  if (!s_mockOn) {
    return;
  }
  if (s_lastMockMs != 0 && now - s_lastMockMs < 200) {
    return;
  }
  s_lastMockMs = now;
  float t = (now - s_mockStartMs) / 1000.0f;
  float rpm = 1200.0f + sinf(t * 0.9f) * 450.0f + sinf(t * 2.7f) * 60.0f;
  if (rpm < 0.0f) {
    rpm = 0.0f;
  }
  int spd = (int)(38.0f + sinf(t * 0.35f) * 22.0f + sinf(t * 0.9f) * 4.0f);
  if (spd < 0) {
    spd = 0;
  }
  int cool = (int)(42.0f + sinf(t * 0.12f) * 4.0f);
  float volt = 13.15f + sinf(t * 0.5f) * 0.22f;
  bleServiceSetRpm(rpm);
  bleServiceSetSpeed((uint8_t)spd);
  bleServiceSetCoolant(cool);
  bleServiceSetVoltage(volt);
}

// 处理BLE回调置位的事件（在loop任务里做日志/文件/发送，避免压垮nimble_host栈）
static void processBleEvents() {
  if (s_evtConnect) {
    s_evtConnect = false;
    uint8_t f = s_evtConnFlags;
    Serial.printf("[BLE] connected mtu=%u encrypted=%d authenticated=%d bonded=%d\n",
                  (unsigned)s_peerMtu, (f & 1) ? 1 : 0, (f & 2) ? 1 : 0, (f & 4) ? 1 : 0);
    logStorePrintf("BLE", "connected mtu=%u enc=%d auth=%d bond=%d",
                   (unsigned)s_peerMtu, (f & 1) ? 1 : 0, (f & 2) ? 1 : 0, (f & 4) ? 1 : 0);
    if (s_peerMtu < 190) {
      Serial.printf("[BLE] WARN: MTU %u < 190, snapshot/history messages will be dropped\n",
                    (unsigned)s_peerMtu);
    }
  }
  if (s_evtMtuChanged) {
    s_evtMtuChanged = false;
    Serial.printf("[BLE] mtu changed to %u\n", (unsigned)s_peerMtu);
    logStorePrintf("BLE", "mtu=%u", (unsigned)s_peerMtu);
  }
  if (s_evtPair) {
    uint8_t p = s_evtPair;
    s_evtPair = 0;
    if (p == 1) {
      Serial.println("[BLE] pairing OK");
      logStorePrintf("BLE", "pairing OK");
    } else if (p == 2) {
      Serial.println("[BLE] pairing FAILED");
      logStorePrintf("BLE", "pairing FAILED");
    } else if (p == 3) {
      Serial.println("[BLE] pairing passkey requested (label code)");
    }
  }
  if (s_evtSubStatus) {
    uint8_t v = s_evtSubStatus;
    s_evtSubStatus = 0;
    Serial.printf("[BLE] status notify %s\n", v == 1 ? "subscribed" : "unsubscribed");
  }
  if (s_evtSubData) {
    uint8_t v = s_evtSubData;
    s_evtSubData = 0;
    Serial.printf("[BLE] data notify %s\n", v == 1 ? "subscribed" : "unsubscribed");
  }
  if (s_evtHelloReq) {
    s_evtHelloReq = false;
    if (s_statusChr && s_statusChr.getSubscribedCount() > 0) {
      postNotifyStatus(s_helloMsg, strlen(s_helloMsg));
    }
  }
  if (s_evtDisconnect) {
    s_evtDisconnect = false;
    Serial.printf("[BLE] disconnected reason=0x%02X\n", (unsigned)s_evtDiscReason);
    logStorePrintf("BLE", "disconnected reason=0x%02X", (unsigned)s_evtDiscReason);
  }
  if (s_evtAdvRestart) {
    s_evtAdvRestart = false;
    if (s_bleReady && !s_connected) {
      BLE.startAdvertising();
    }
  }
}

void bleServiceLoop() {
  processBleEvents();

  // BLE初始化失败自动重试（间隔5s、最多10次；期间CAN/统计照常工作）
  if (!s_bleReady) {
    if (s_initAttempts < 10 && millis() - s_lastInitMs >= 5000) {
      Serial.println("[BLE] retry init...");
      logStorePrintf("BLE", "init retry #%u", (unsigned)(s_initAttempts + 1));
      bleServiceInit();
    }
  }

  updateMockValues(millis());
  bmsDataTick(millis());

  // 1. 消费APP命令
  CmdMsg cmd;
  while (s_cmdQueue && xQueueReceive(s_cmdQueue, &cmd, 0) == pdTRUE) {
    handleCommand(cmd.data);
  }

  // 2. 消费断开复位请求：即使快速重连也不让旧会话状态残留到新会话
  if (s_disconnectReq) {
    s_disconnectReq = false;
    s_subObd = false;
    s_subBms = false;
    s_sniffOn = false;
    frameRouterSetSniff(false, nullptr, 0, 0);
    if (s_histActive) {
      statsStoreSyncCancel();
    }
    s_histActive = false;
    s_histRemain = 0;
    s_histHasRec = false;
    s_histSentG0 = false;
    // 清命令重组缓冲与队列，避免上一会话残留命令在新会话被执行
    s_cmdLen = 0;
    s_cmdDepth = 0;
    s_cmdInString = false;
    s_cmdEscape = false;
    if (s_cmdQueue) {
      xQueueReset(s_cmdQueue);
    }
    Serial.println("[BLE] session state reset");
  }
  if (!s_connected) {
    return;
  }

  // 未通过配对鉴权不允许推送任何车辆数据
  if (!s_authorized) {
    return;
  }

  // 3. 历史统计同步（与1Hz快照并行推进）
  pumpHistSync();

  // 4. 1Hz车辆快照
  if (!(s_subObd || s_subBms)) {
    return;
  }
  if (!s_dataChr || s_dataChr.getSubscribedCount() == 0) {
    return;
  }
  uint32_t now = millis();
  if (now - s_lastSnapshotMs < BLE_SNAPSHOT_INTERVAL_MS) {
    return;
  }
  s_lastSnapshotMs = now;
  char buf[kNotifyMaxLen];

  // 1) 先发明细（CAN状态、温度、106串单体分片），最后发m汇总，
  //    这样APP收到m时本周期明细已全部就位，一次刷新页面
  buildCanStatus(buf, sizeof(buf));
  postNotify(buf, strlen(buf));

  if (s_subBms) {
    const BmsData* d = bmsDataGet();
    bool fresh = bmsFresh(d, now);
    // 明细同样按字段组判鲜：温度28路、单体106串均按偏移分片下发
    bool tempOk = fresh && bmsFieldFresh(d, BF_TEMP, now);
    bool cellOk = fresh && bmsFieldFresh(d, BF_CELL, now);
    if (tempOk) {
      for (uint8_t offset = 0; offset < d->tempCount; offset += BLE_BMS_TEMP_CHUNK) {
        uint8_t count = (uint8_t)(d->tempCount - offset);
        if (count > BLE_BMS_TEMP_CHUNK) {
          count = BLE_BMS_TEMP_CHUNK;
        }
        buildTemps(buf, sizeof(buf), true, d, offset, count);
        postNotify(buf, strlen(buf));
      }
    } else {
      buildTemps(buf, sizeof(buf), false, d, 0, 0);
      postNotify(buf, strlen(buf));
    }
    if (cellOk) {
      for (uint16_t offset = 0; offset < BMS_MAX_CELLS; offset += BLE_BMS_CELL_CHUNK) {
        uint16_t count = (uint16_t)(BMS_MAX_CELLS - offset);
        if (count > BLE_BMS_CELL_CHUNK) {
          count = BLE_BMS_CELL_CHUNK;
        }
        buildCellChunk(buf, sizeof(buf), true, d, offset, count);
        postNotify(buf, strlen(buf));
      }
    } else {
      buildCellChunk(buf, sizeof(buf), false, d, 0, 0);
      postNotify(buf, strlen(buf));
    }
    sendBmsSummary(d, now);
  }

  // 2) 最后发汇总快照
  buildSnapshot(buf, sizeof(buf));
  if (s_mockOn) {
    Serial.printf("[MOCK] %s\n", buf);
  }
  if (postNotify(buf, strlen(buf))) {
    s_snapshotQueued++;
  }
}

void bleServicePrintStatus() {
  Serial.printf("[STAT] connected=%d authorized=%d subObd=%d subBms=%d dataSubs=%u "
                "mock=%d mtu=%u snapshotQueued=%lu notifySkipped=%lu notifyFailed=%lu "
                "notifyDropped=%lu\n",
                s_connected ? 1 : 0, s_authorized ? 1 : 0, s_subObd ? 1 : 0, s_subBms ? 1 : 0,
                s_dataChr ? (unsigned)s_dataChr.getSubscribedCount() : 0u, s_mockOn ? 1 : 0,
                (unsigned)s_peerMtu, (unsigned long)s_snapshotQueued,
                (unsigned long)s_notifySkipped, (unsigned long)s_notifyFailed,
                (unsigned long)s_notifyDropped);
  Serial.printf("[STAT] rpm=%.1f spd=%u cool=%d volt=%.2f\n", s_rpm, (unsigned)s_spd, s_cool,
                s_volt);
}

bool bleServiceGetObd(ObdValues* out) {
  if (!out) {
    return false;
  }
  uint32_t now = millis();
  out->rpmOk = fieldFresh(s_rpmValid, s_rpmMs, now);
  out->rpm = s_rpm;
  out->spdOk = fieldFresh(s_spdValid, s_spdMs, now);
  out->spd = s_spd;
  out->coolOk = fieldFresh(s_coolValid, s_coolMs, now);
  out->cool = s_cool;
  out->voltOk = fieldFresh(s_voltValid, s_voltMs, now);
  out->volt = s_volt;
  return out->rpmOk || out->spdOk || out->coolOk || out->voltOk;
}

void bleServiceSetRpm(float rpm) {
  s_rpm = rpm;
  s_rpmValid = true;
  s_rpmMs = millis();
}

void bleServiceSetSpeed(uint8_t kmh) {
  s_spd = kmh;
  s_spdValid = true;
  s_spdMs = millis();
}

void bleServiceSetCoolant(int coolant) {
  s_cool = coolant;
  s_coolValid = true;
  s_coolMs = millis();
}

void bleServiceSetVoltage(float volt) {
  s_volt = volt;
  s_voltValid = true;
  s_voltMs = millis();
}

void bleServiceSetMock(bool on) {
  s_mockOn = on;
  bmsDataSetMock(on);
  if (on) {
    s_mockStartMs = millis();
    s_lastMockMs = 0;
    Serial.println("[MOCK] on");
    logStorePrintf("MOCK", "on");
  } else {
    // 关闭后让模拟字段失效，避免残留假数据
    s_rpmValid = false;
    s_spdValid = false;
    s_coolValid = false;
    s_voltValid = false;
    Serial.println("[MOCK] off");
    logStorePrintf("MOCK", "off");
  }
}

bool bleServiceMockEnabled() {
  return s_mockOn;
}

void bleServiceSendFrame(uint32_t id, const uint8_t* data, uint8_t len) {
  if (!s_connected || !s_authorized || !s_sniffOn) {
    return;
  }
  if (!s_dataChr || s_dataChr.getSubscribedCount() == 0) {
    return;
  }
  // 嗅探让路：队列剩余容量不足时丢嗅探帧，保留容量给快照/历史
  if (!s_notifyQueue || uxQueueSpacesAvailable(s_notifyQueue) < 8) {
    return;
  }
  char buf[kNotifyMaxLen];
  int n = snprintf(buf, sizeof(buf), "{\"t\":\"f\",\"id\":\"%lX\",\"d\":\"", (unsigned long)id);
  if (n < 0 || (size_t)n >= sizeof(buf)) {
    return;
  }
  size_t pos = (size_t)n;
  for (uint8_t i = 0; i < len && i < 8; i++) {
    if (pos + 4 >= sizeof(buf)) {
      return;
    }
    if (i > 0) {
      buf[pos++] = ' ';
    }
    static const char kHex[] = "0123456789ABCDEF";
    buf[pos++] = kHex[(data[i] >> 4) & 0x0F];
    buf[pos++] = kHex[data[i] & 0x0F];
  }
  if (pos + 2 >= sizeof(buf)) {
    return;
  }
  buf[pos++] = '"';
  buf[pos++] = '}';
  buf[pos] = '\0';
  postNotify(buf, pos);
}

void bleServiceClearBonds() {
  if (!BLE.isInitialized()) {
    Serial.println("[BLE] clear bonds skipped: BLE not initialized");
    return;
  }
  BLESecurity sec = BLE.getSecurity();
  BTStatus st = sec.deleteAllBonds();
  Serial.printf("[BLE] clear bonds: %s (请在手机蓝牙设置中忽略该设备后重新连接)\n",
                st ? "OK" : st.toString());
}
