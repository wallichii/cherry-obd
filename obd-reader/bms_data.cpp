#include <Arduino.h>
#include <math.h>
#include <string.h>
#include "bms_data.h"

static BmsData s_data;
static bool s_mockOn = false;
static uint32_t s_mockStartMs = 0;
static uint32_t s_lastMockMs = 0;

// ===== 小蚂蚁定稿字段解码（多工况差分验证，原始抓包见 docs/captures/）=====
// 帧路由按ID缓存最近一帧，tick时统一解码并标记各字段组新鲜度
struct IdCache {
  uint32_t ms;
  uint8_t dlc;
  uint8_t data[8];
};
// 单体电压帧：0x541~0x558 共24帧→串0..95，0x561/0x562→串96..103，0x563前2窗口→串104..105
#define BMS_CELL_FRAME_COUNT 27
// 温度帧：0x559~0x55C 逐字节，值-40=℃，0xFF=该路无效
#define BMS_TEMP_FRAME_COUNT 4
// 单体电压合法带（超出视为无效值，如未装配位/FFFF）
#define BMS_CELL_MV_MIN 1000
#define BMS_CELL_MV_MAX 4500

static IdCache s_c450;  // b2-3=总压(1V)
static IdCache s_c403;  // b0=整车状态 b3低4位+b4=续航(0.1km) b6-7=瞬时功率(W)
static IdCache s_c469;  // b1=表显电量档位(10%一档) b6=充电标志(0x40=充电)
static IdCache s_c314;  // b4-5 BE=真实SOC，×0.01=%（两位小数，跨5段采集与续航比值恒定3.086）
static IdCache s_c473;  // b1=充电电流×0.1，仅充电时段发送
static IdCache s_c46A;  // b2=标称总电量(kWh) b3=SOH(%)，静置/行驶/充电三工况恒定
static IdCache s_cellFrames[BMS_CELL_FRAME_COUNT];
static IdCache s_tempFrames[BMS_TEMP_FRAME_COUNT];

// 帧槽号 → 单体起始串号；末槽(0x563)只有2个有效窗口
static uint8_t cellBaseIndex(uint8_t slot) {
  return (slot < 24) ? (uint8_t)(slot * 4) : (uint8_t)(96 + (slot - 24) * 4);
}

static uint8_t cellWindowCount(uint8_t slot) {
  return (slot == BMS_CELL_FRAME_COUNT - 1) ? 2 : 4;
}

static int cellFrameSlot(uint32_t id) {
  if (id >= 0x541 && id <= 0x558) {
    return (int)(id - 0x541);
  }
  if (id >= 0x561 && id <= 0x563) {
    return 24 + (int)(id - 0x561);
  }
  return -1;
}

static int tempFrameSlot(uint32_t id) {
  return (id >= 0x559 && id <= 0x55C) ? (int)(id - 0x559) : -1;
}

static void clearIdCache() {
  memset(&s_c450, 0, sizeof(s_c450));
  memset(&s_c403, 0, sizeof(s_c403));
  memset(&s_c469, 0, sizeof(s_c469));
  memset(&s_c314, 0, sizeof(s_c314));
  memset(&s_c473, 0, sizeof(s_c473));
  memset(&s_c46A, 0, sizeof(s_c46A));
  memset(s_cellFrames, 0, sizeof(s_cellFrames));
  memset(s_tempFrames, 0, sizeof(s_tempFrames));
}

void bmsDataInit() {
  memset(&s_data, 0, sizeof(s_data));
  s_data.valid = false;
  s_mockOn = false;
  s_mockStartMs = 0;
  s_lastMockMs = 0;
  clearIdCache();
}

static void clearBmsData() {
  memset(&s_data, 0, sizeof(s_data));
  s_data.valid = false;
  s_data.updatedMs = 0;
  clearIdCache();
}

void bmsDataOnFrame(uint32_t id, const uint8_t* data, uint8_t len) {
  if (s_mockOn || !data || len == 0) {
    return;
  }
  IdCache* c = nullptr;
  int slot = cellFrameSlot(id);
  if (slot >= 0) {
    c = &s_cellFrames[slot];
  } else if ((slot = tempFrameSlot(id)) >= 0) {
    c = &s_tempFrames[slot];
  } else {
    switch (id) {
      case 0x450: c = &s_c450; break;
      case 0x403: c = &s_c403; break;
      case 0x469: c = &s_c469; break;
      case 0x314: c = &s_c314; break;
      case 0x473: c = &s_c473; break;
      case 0x46A: c = &s_c46A; break;
      default: return;  // 其余ID（mux轮播/待定帧）不解码
    }
  }
  c->dlc = (len > 8) ? 8 : len;
  memcpy(c->data, data, c->dlc);
  c->ms = millis();
  s_data.valid = true;
  s_data.updatedMs = c->ms;
}

static bool srcFresh(const IdCache& c, uint32_t now) {
  return c.ms != 0 && (now - c.ms) < BMS_VALUE_EXPIRE_MS;
}

// 0x403 b0 整车状态映射；充电标志优先于停放态
static void updateState(uint32_t now) {
  bool charging = srcFresh(s_c469, now) && s_c469.dlc >= 7 && s_c469.data[6] == 0x40;
  if (charging) {
    strcpy(s_data.state, "CHARGING");
    s_data.fieldMs[BF_STATE] = s_c469.ms;
    return;
  }
  if (srcFresh(s_c403, now) && s_c403.dlc >= 1) {
    uint8_t v = s_c403.data[0];
    const char* name = (v == 0x0C) ? "PARK" : (v == 0x0D) ? "READY" : (v == 0x0B) ? "DRIVE" : nullptr;
    if (name) {
      strcpy(s_data.state, name);
    } else {
      snprintf(s_data.state, sizeof(s_data.state), "0x%02X", v);
    }
    s_data.fieldMs[BF_STATE] = s_c403.ms;
  }
}

// 温度明细：0x559~0x55C 逐字节 −40=℃，按探头下标对齐写入，0xFF 路置 0（APP 显示 --）
static void updateTemps(uint32_t now) {
  bool any = false;
  uint32_t newest = 0;
  uint8_t n = 0;
  uint8_t lastValid = 0;
  float tmax = 0.0f, tmin = 0.0f, tsum = 0.0f;
  for (uint8_t s = 0; s < BMS_TEMP_FRAME_COUNT; s++) {
    const IdCache& c = s_tempFrames[s];
    bool fresh = srcFresh(c, now);
    if (fresh) {
      any = true;
      if (c.ms > newest) {
        newest = c.ms;
      }
    }
    for (uint8_t b = 0; b < 8; b++) {
      uint8_t idx = (uint8_t)(s * 8 + b);
      if (idx >= BMS_MAX_TEMPS) {
        break;
      }
      float v = 0.0f;
      if (fresh && b < c.dlc && c.data[b] != 0xFF) {
        v = (float)c.data[b] - 40.0f;
        if (n == 0 || v > tmax) {
          tmax = v;
        }
        if (n == 0 || v < tmin) {
          tmin = v;
        }
        tsum += v;
        n++;
        lastValid = (uint8_t)(idx + 1);
      }
      s_data.temps[idx] = v;
    }
  }
  if (!any || n == 0) {
    s_data.tempCount = 0;
    s_data.tempProbes = 0;
    return;
  }
  s_data.tempCount = lastValid;
  s_data.tempProbes = BMS_MAX_TEMPS;
  s_data.tmax = tmax;
  s_data.tmin = tmin;
  s_data.tavg = tsum / n;
  s_data.fieldMs[BF_TEMP] = newest;
}

// 单体电压明细：27帧定长映射到106串，越界/超量程置0，汇总含单体求和
static void updateCells(uint32_t now) {
  bool any = false;
  uint32_t newest = 0;
  for (uint8_t s = 0; s < BMS_CELL_FRAME_COUNT; s++) {
    const IdCache& c = s_cellFrames[s];
    bool fresh = srcFresh(c, now);
    if (fresh) {
      any = true;
      if (c.ms > newest) {
        newest = c.ms;
      }
    }
    uint8_t base = cellBaseIndex(s);
    uint8_t win = cellWindowCount(s);
    for (uint8_t w = 0; w < win; w++) {
      uint8_t ci = (uint8_t)(base + w);
      if (ci >= BMS_MAX_CELLS) {
        break;
      }
      uint16_t mv = 0;
      uint8_t b = (uint8_t)(w * 2);
      if (fresh && c.dlc >= (uint8_t)(b + 2)) {
        uint16_t raw = (uint16_t)((c.data[b] << 8) | c.data[b + 1]);
        if (raw >= BMS_CELL_MV_MIN && raw <= BMS_CELL_MV_MAX) {
          mv = raw;
        }
      }
      s_data.cells[ci] = mv;
    }
  }
  if (!any) {
    s_data.cellCount = 0;
    return;
  }
  int vmax = 0, vmin = 0;
  uint32_t sumMv = 0;
  uint16_t n = 0;
  for (uint16_t i = 0; i < BMS_MAX_CELLS; i++) {
    uint16_t v = s_data.cells[i];
    if (v == 0) {
      continue;
    }
    if (n == 0 || (int)v > vmax) {
      vmax = v;
    }
    if (n == 0 || (int)v < vmin) {
      vmin = v;
    }
    sumMv += v;
    n++;
  }
  if (n == 0) {
    s_data.cellCount = 0;
    return;
  }
  s_data.cellCount = n;
  s_data.cellTotal = BMS_MAX_CELLS;
  s_data.vmaxMv = vmax;
  s_data.vminMv = vmin;
  s_data.vdiffMv = vmax - vmin;
  s_data.sumV = (float)sumMv / 1000.0f;
  s_data.fieldMs[BF_CELL] = newest;
  s_data.fieldMs[BF_SUMV] = newest;
}

static void updateDecodedBms(uint32_t now) {
  if (srcFresh(s_c450, now) && s_c450.dlc >= 4) {
    s_data.packV = (float)((s_c450.data[2] << 8) | s_c450.data[3]);
    s_data.fieldMs[BF_PACKV] = s_c450.ms;
    // 12V：实测平台 135=充电中13.5V / 142=上电DCDC 14.2V / 125~129=充电初期12.5V
    s_data.v12 = (float)s_c450.data[0] / 10.0f;
    s_data.fieldMs[BF_V12] = s_c450.ms;
  }
  if (srcFresh(s_c403, now) && s_c403.dlc >= 8) {
    const uint8_t* d = s_c403.data;
    // 续航需屏蔽 b3 高4位 mux 位
    s_data.rangeKm = (float)(((d[3] & 0x0F) << 8) | d[4]) / 10.0f;
    // 瞬时功率：口径为绝对值（功率方向位待定）
    s_data.powerKw = (float)((d[6] << 8) | d[7]) / 1000.0f;
    s_data.fieldMs[BF_RANGE] = s_c403.ms;
    s_data.fieldMs[BF_PWR] = s_c403.ms;
  }
  // 真实 SOC：0x314 b4-5 BE ×0.01（仪表 10 格档位取 0x469 b1，二者不同口径）
  if (srcFresh(s_c314, now) && s_c314.dlc >= 6) {
    s_data.soc = (float)((s_c314.data[4] << 8) | s_c314.data[5]) / 100.0f;
    s_data.fieldMs[BF_SOC] = s_c314.ms;
  }
  if (srcFresh(s_c473, now) && s_c473.dlc >= 2) {
    // 充电电流为正值；非充电时段 0x473 停发，该组自动过期
    s_data.cur = (float)s_c473.data[1] / 10.0f;
    s_data.fieldMs[BF_CUR] = s_c473.ms;
  }
  // 电池标称量：0x46A b2=总电量(kWh) b3=SOH(%)，三工况恒定
  if (srcFresh(s_c46A, now) && s_c46A.dlc >= 4) {
    s_data.totalKwh = (float)s_c46A.data[2];
    s_data.soh = (float)s_c46A.data[3];
    s_data.fieldMs[BF_ENERGY] = s_c46A.ms;
    s_data.fieldMs[BF_SOH] = s_c46A.ms;
    // 剩余电量无明文窗口，按 总电量×真实SOC 推导，与 totalKwh 同属 BF_ENERGY 组
    if (srcFresh(s_c314, now) && s_c314.dlc >= 6) {
      s_data.remainKwh = s_data.totalKwh * s_data.soc / 100.0f;
    }
  }
  updateCells(now);
  updateTemps(now);
  updateState(now);
}

// 生成接近截图数值的模拟BMS数据（106串单体、28路温度），按5Hz刷新
static void updateMockBms(uint32_t now) {
  if (!s_mockOn) {
    return;
  }
  if (s_lastMockMs != 0 && now - s_lastMockMs < 200) {
    return;
  }
  s_lastMockMs = now;
  float t = (now - s_mockStartMs) / 1000.0f;

  // 106串单体：基准约3296mV，最高3326mV（第8/11/13/30/31/32/33/36/37串），最低3278mV（第54串）
  const int base = 3296 + (int)(sinf(t * 0.2f) * 3.0f);
  uint32_t sumMv = 0;
  int vmax = 0;
  int vmin = 65535;
  for (int i = 0; i < BMS_MAX_CELLS; i++) {
    int mv = base + (int)(sinf(i * 0.87f + 0.5f) * 5.0f + sinf(i * 0.31f) * 4.0f);
    if (i == 7 || i == 10 || i == 12 || i == 29 || i == 30 || i == 31 || i == 32 || i == 35 || i == 36) {
      mv = 3326;
    } else if (i == 53) {
      mv = 3278;
    }
    if (mv < 3000) {
      mv = 3000;
    }
    s_data.cells[i] = (uint16_t)mv;
    sumMv += (uint32_t)mv;
    if (mv > vmax) {
      vmax = mv;
    }
    if (mv < vmin) {
      vmin = mv;
    }
  }
  s_data.cellCount = BMS_MAX_CELLS;
  s_data.cellTotal = BMS_MAX_CELLS;
  s_data.vmaxMv = vmax;
  s_data.vminMv = vmin;
  s_data.vdiffMv = vmax - vmin;

  // 28路温度探头：范围约7.0~8.0℃
  for (int i = 0; i < BMS_MAX_TEMPS; i++) {
    s_data.temps[i] = 7.7f + sinf(i * 0.9f + t * 0.15f) * 0.3f;
  }
  s_data.temps[0] = 8.0f;
  s_data.temps[1] = 7.0f;
  float tmax = s_data.temps[0];
  float tmin = s_data.temps[0];
  float tsum = 0.0f;
  for (int i = 0; i < BMS_MAX_TEMPS; i++) {
    float v = s_data.temps[i];
    tsum += v;
    if (v > tmax) {
      tmax = v;
    }
    if (v < tmin) {
      tmin = v;
    }
  }
  s_data.tempCount = BMS_MAX_TEMPS;
  s_data.tempProbes = BMS_MAX_TEMPS;
  s_data.tmax = tmax;
  s_data.tmin = tmin;
  s_data.tavg = tsum / BMS_MAX_TEMPS;

  // 总览：与截图结构一致
  float sumV = sumMv / 1000.0f;
  s_data.sumV = sumV;
  s_data.packV = sumV - 0.36f;
  s_data.busV = s_data.packV - 0.30f;
  s_data.cur = -0.40f + sinf(t * 0.5f) * 0.30f;
  s_data.powerKw = fabsf(s_data.packV * s_data.cur) / 1000.0f;
  s_data.packPowerKw = 20.1f;
  s_data.soc = 85.85f + sinf(t * 0.05f) * 0.08f;
  s_data.totalKwh = 30.6f;
  s_data.remainKwh = s_data.totalKwh * s_data.soc / 100.0f;
  s_data.soh = 98.0f;
  s_data.rangeKm = 274.1f + sinf(t * 0.08f) * 0.8f;
  s_data.hasConsumption = false;
  s_data.consumption = 0.0f;
  s_data.tripKm = 0.0f;
  s_data.v12 = 13.5f + sinf(t * 0.4f) * 0.08f;
  strcpy(s_data.state, "READY");
  s_data.asleep = false;

  s_data.valid = true;
  s_data.updatedMs = now;
  // Mock 视为全字段组新鲜，保持小程序联调时旧推送行为不变
  for (int i = 0; i < BF_COUNT; i++) {
    s_data.fieldMs[i] = now;
  }
}

void bmsDataTick(uint32_t now) {
  if (s_mockOn) {
    updateMockBms(now);
  } else {
    updateDecodedBms(now);
  }
}

bool bmsFieldFresh(const BmsData* d, BmsField f, uint32_t now) {
  if (!d || f >= BF_COUNT) {
    return false;
  }
  uint32_t ms = d->fieldMs[f];
  return ms != 0 && (now - ms) < BMS_VALUE_EXPIRE_MS;
}

void bmsDataSetMock(bool on) {
  s_mockOn = on;
  if (on) {
    s_mockStartMs = millis();
    s_lastMockMs = 0;
  } else {
    clearBmsData();
  }
}

const BmsData* bmsDataGet() {
  return &s_data;
}
