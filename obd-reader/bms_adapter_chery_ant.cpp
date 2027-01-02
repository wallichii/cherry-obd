#include <Arduino.h>
#include <stdio.h>
#include <string.h>
#include "bms_adapter.h"

// ===== 奇瑞小蚂蚁定稿字段解码适配器（多工况差分验证，原始抓包见 docs/captures/）=====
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

static IdCache s_c450;  // b0=12V电压(0.1V) b1=12V/辅机电流(A) b2-3=总压(1V)
static IdCache s_c403;  // b0=整车状态 b3低4位+b4=续航(0.1km) b6-7=瞬时功率(W)
static IdCache s_c300;  // b0-1=车速(0.1km/h)，4路轮速取第一路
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

static void antClearCache() {
  memset(&s_c450, 0, sizeof(s_c450));
  memset(&s_c403, 0, sizeof(s_c403));
  memset(&s_c300, 0, sizeof(s_c300));
  memset(&s_c469, 0, sizeof(s_c469));
  memset(&s_c314, 0, sizeof(s_c314));
  memset(&s_c473, 0, sizeof(s_c473));
  memset(&s_c46A, 0, sizeof(s_c46A));
  memset(s_cellFrames, 0, sizeof(s_cellFrames));
  memset(s_tempFrames, 0, sizeof(s_tempFrames));
}

static void antInit() {
  antClearCache();
}

static void antReset() {
  antClearCache();
}

static bool antOnFrame(uint32_t id, const uint8_t* data, uint8_t len) {
  if (!data || len == 0) {
    return false;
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
      case 0x300: c = &s_c300; break;
      case 0x469: c = &s_c469; break;
      case 0x314: c = &s_c314; break;
      case 0x473: c = &s_c473; break;
      case 0x46A: c = &s_c46A; break;
      default: return false;  // 其余ID（mux轮播/待定帧）不解码
    }
  }
  c->dlc = (len > 8) ? 8 : len;
  memcpy(c->data, data, c->dlc);
  c->ms = millis();
  return true;
}

static bool srcFresh(const IdCache& c, uint32_t now) {
  return c.ms != 0 && (now - c.ms) < BMS_VALUE_EXPIRE_MS;
}

// 0x403 b0 整车状态映射；充电标志优先于停放态
static void updateState(uint32_t now, BmsData* out) {
  bool charging = srcFresh(s_c469, now) && s_c469.dlc >= 7 && s_c469.data[6] == 0x40;
  if (charging) {
    strcpy(out->state, "CHARGING");
    out->fieldMs[BF_STATE] = s_c469.ms;
    return;
  }
  if (srcFresh(s_c403, now) && s_c403.dlc >= 1) {
    uint8_t v = s_c403.data[0];
    const char* name = (v == 0x0C) ? "PARK" : (v == 0x0D) ? "READY" : (v == 0x0B) ? "DRIVE" : nullptr;
    if (name) {
      strcpy(out->state, name);
    } else {
      snprintf(out->state, sizeof(out->state), "0x%02X", v);
    }
    out->fieldMs[BF_STATE] = s_c403.ms;
  }
}

// 温度明细：0x559~0x55C 逐字节 −40=℃，按探头下标对齐写入，0xFF 路置 0（APP 显示 --）
static void updateTemps(uint32_t now, BmsData* out) {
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
      out->temps[idx] = v;
    }
  }
  if (!any || n == 0) {
    out->tempCount = 0;
    out->tempProbes = 0;
    return;
  }
  out->tempCount = lastValid;
  out->tempProbes = BMS_MAX_TEMPS;
  out->tmax = tmax;
  out->tmin = tmin;
  out->tavg = tsum / n;
  out->fieldMs[BF_TEMP] = newest;
}

// 单体电压明细：27帧定长映射到106串，越界/超量程置0，汇总含单体求和
static void updateCells(uint32_t now, BmsData* out) {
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
      out->cells[ci] = mv;
    }
  }
  if (!any) {
    out->cellCount = 0;
    return;
  }
  int vmax = 0, vmin = 0;
  uint32_t sumMv = 0;
  uint16_t n = 0;
  for (uint16_t i = 0; i < BMS_MAX_CELLS; i++) {
    uint16_t v = out->cells[i];
    if (v == 0) {
      continue;
    }
    if (n == 0 || (int)v > vmax) {
      vmax = (int)v;
    }
    if (n == 0 || (int)v < vmin) {
      vmin = (int)v;
    }
    sumMv += v;
    n++;
  }
  if (n == 0) {
    out->cellCount = 0;
    return;
  }
  out->cellCount = n;
  out->cellTotal = BMS_MAX_CELLS;
  out->vmaxMv = vmax;
  out->vminMv = vmin;
  out->vdiffMv = vmax - vmin;
  out->sumV = (float)sumMv / 1000.0f;
  out->fieldMs[BF_CELL] = newest;
  out->fieldMs[BF_SUMV] = newest;
}

static void antDecode(uint32_t now, BmsData* out) {
  if (!out) {
    return;
  }
  bool fresh450 = srcFresh(s_c450, now) && s_c450.dlc >= 4;
  bool fresh403 = srcFresh(s_c403, now) && s_c403.dlc >= 8;
  bool fresh300 = srcFresh(s_c300, now) && s_c300.dlc >= 2;
  if (fresh450) {
    out->packV = (float)((s_c450.data[2] << 8) | s_c450.data[3]);
    out->fieldMs[BF_PACKV] = s_c450.ms;
    // 12V：实测平台 135=充电中13.5V / 142=上电DCDC 14.2V / 125~129=充电初期12.5V
    out->v12 = (float)s_c450.data[0] / 10.0f;
    out->fieldMs[BF_V12] = s_c450.ms;
  }
  if (fresh403) {
    const uint8_t* d = s_c403.data;
    // 续航需屏蔽 b3 高4位 mux 位
    out->rangeKm = (float)(((d[3] & 0x0F) << 8) | d[4]) / 10.0f;
    // 瞬时功率：口径为绝对值（功率方向位待定）
    out->powerKw = (float)((d[6] << 8) | d[7]) / 1000.0f;
    out->fieldMs[BF_RANGE] = s_c403.ms;
    out->fieldMs[BF_PWR] = s_c403.ms;
  }
  // 瞬时电耗(kWh/100km) = (驱动功率 + 辅机功率) / 车速 / 10
  // 辅机功率按 12V 标称 × 0x450 b1 负载电流（开近光 18A→216W，与原车停车显示 0.2 吻合）；
  // 车速<1km/h 时按 100km/h 等效折算（即直接显示总功率 kW 数值），避免除零
  if (fresh450 && fresh403 && fresh300) {
    float driveW = (float)((s_c403.data[6] << 8) | s_c403.data[7]);
    float auxW = 12.0f * (float)s_c450.data[1];
    float speed = (float)((s_c300.data[0] << 8) | s_c300.data[1]) / 10.0f;
    float totalW = driveW + auxW;
    out->consumption = (speed >= 1.0f) ? (totalW / speed / 10.0f) : (totalW / 1000.0f);
    out->hasConsumption = true;
    uint32_t newest = s_c450.ms;
    if (s_c403.ms > newest) {
      newest = s_c403.ms;
    }
    if (s_c300.ms > newest) {
      newest = s_c300.ms;
    }
    out->fieldMs[BF_CONS] = newest;
  }
  // 真实 SOC：0x314 b4-5 BE ×0.01（仪表 10 格档位取 0x469 b1，二者不同口径）
  if (srcFresh(s_c314, now) && s_c314.dlc >= 6) {
    out->soc = (float)((s_c314.data[4] << 8) | s_c314.data[5]) / 100.0f;
    out->fieldMs[BF_SOC] = s_c314.ms;
  }
  if (srcFresh(s_c473, now) && s_c473.dlc >= 2) {
    // 充电电流为正值；非充电时段 0x473 停发，该组自动过期
    out->cur = (float)s_c473.data[1] / 10.0f;
    out->fieldMs[BF_CUR] = s_c473.ms;
  }
  // 电池标称量：0x46A b2=总电量(kWh) b3=SOH(%)，三工况恒定
  if (srcFresh(s_c46A, now) && s_c46A.dlc >= 4) {
    out->totalKwh = (float)s_c46A.data[2];
    out->soh = (float)s_c46A.data[3];
    out->fieldMs[BF_ENERGY] = s_c46A.ms;
    out->fieldMs[BF_SOH] = s_c46A.ms;
    // 剩余电量无明文窗口，按 总电量×真实SOC 推导，与 totalKwh 同属 BF_ENERGY 组
    if (srcFresh(s_c314, now) && s_c314.dlc >= 6) {
      out->remainKwh = out->totalKwh * out->soc / 100.0f;
    }
  }
  updateCells(now, out);
  updateTemps(now, out);
  updateState(now, out);
}

// ===== 字段来源标注（协议 2.1 meta）：r=直接采集，c:公式=计算而得 =====
// 按组分包，每段 <180B（兼容 MTU 185）；公式口径与 antDecode 保持一致
static const char kAntMeta0[] =
    "{\"t\":\"meta\",\"d\":{"
    "\"soc\":\"r\",\"total\":\"r\",\"pack_v\":\"r\",\"cur\":\"r\",\"pwr\":\"r\","
    "\"remain\":\"c:总电量×SOC/100\",\"sum_v\":\"c:Σ单体电压/1000\"}}";
static const char kAntMeta1[] =
    "{\"t\":\"meta\",\"d\":{"
    "\"soh\":\"r\",\"range\":\"r\","
    "\"vmax\":\"c:max(单体电压)\",\"vmin\":\"c:min(单体电压)\",\"vdiff\":\"c:vmax-vmin\"}}";
static const char kAntMeta2[] =
    "{\"t\":\"meta\",\"d\":{"
    "\"tmax\":\"c:max(温度探头)\",\"tmin\":\"c:min(温度探头)\","
    "\"tavg\":\"c:Σ有效温度/有效路数\"}}";
static const char kAntMeta3[] =
    "{\"t\":\"meta\",\"d\":{"
    "\"cells\":\"c:有效单体数\",\"cells_total\":\"c:配置总串数106\","
    "\"probes\":\"c:配置探头数28\",\"v12\":\"r\"}}";
static const char kAntMeta4[] =
    "{\"t\":\"meta\",\"d\":{"
    "\"state\":\"c:0x403b0+0x469b6映射\","
    "\"cons\":\"c:(驱动W+12×0x450b1)/车速/10；停=总kW\"}}";
static const char* const kAntMeta[] = {
    kAntMeta0, kAntMeta1, kAntMeta2, kAntMeta3, kAntMeta4, nullptr};

// 注册小蚂蚁适配器（config.h 中 BMS_ADAPTER_ID = "chery-ant"）
extern const BmsAdapter kBmsAdapterCheryAnt;
extern const BmsAdapter kBmsAdapterCheryAnt = {
    "chery-ant",
    "奇瑞小蚂蚁（106串/28路）",
    antInit,
    antReset,
    antOnFrame,
    antDecode,
    kAntMeta,
};
