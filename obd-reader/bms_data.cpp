#include <Arduino.h>
#include <math.h>
#include <string.h>
#include "bms_data.h"
#include "bms_adapter.h"

// ===== BMS 数据门面：持有模型 + Mock 数据 + 适配器调度 =====
// 数据生成（各车型解码）由 BmsAdapter 实现；本文件不关心具体车型
extern const BmsAdapter kBmsAdapterCheryAnt;
extern const BmsAdapter kBmsAdapterGeneric;

static const BmsAdapter* const kAdapters[] = {
    &kBmsAdapterCheryAnt,
    &kBmsAdapterGeneric,
};

static const BmsAdapter* s_adapter = nullptr;
static BmsData s_data;
static bool s_mockOn = false;
static uint32_t s_mockStartMs = 0;
static uint32_t s_lastMockMs = 0;

const BmsAdapter* bmsAdapterGet(const char* id) {
  if (!id) {
    return nullptr;
  }
  for (size_t i = 0; i < sizeof(kAdapters) / sizeof(kAdapters[0]); i++) {
    if (strcmp(kAdapters[i]->id, id) == 0) {
      return kAdapters[i];
    }
  }
  return nullptr;
}

const BmsAdapter* bmsAdapterDefault() {
  return &kBmsAdapterCheryAnt;
}

static const BmsAdapter* resolveAdapter() {
  const BmsAdapter* a = bmsAdapterGet(BMS_ADAPTER_ID);
  return a ? a : bmsAdapterDefault();
}

void bmsDataInit() {
  memset(&s_data, 0, sizeof(s_data));
  s_data.valid = false;
  s_mockOn = false;
  s_mockStartMs = 0;
  s_lastMockMs = 0;
  s_adapter = resolveAdapter();
  if (s_adapter && s_adapter->init) {
    s_adapter->init();
  }
}

static void clearBmsData() {
  memset(&s_data, 0, sizeof(s_data));
  s_data.valid = false;
  s_data.updatedMs = 0;
  if (s_adapter && s_adapter->reset) {
    s_adapter->reset();
  }
}

void bmsDataOnFrame(uint32_t id, const uint8_t* data, uint8_t len) {
  if (s_mockOn || !data || len == 0) {
    return;
  }
  if (!s_adapter || !s_adapter->onFrame) {
    return;
  }
  if (!s_adapter->onFrame(id, data, len)) {
    return;
  }
  s_data.valid = true;
  s_data.updatedMs = millis();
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
  // 瞬时电耗：驻车时驱动功率 + 12V 辅机负载（8A 基准），与实车 0.2 口径一致
  s_data.hasConsumption = true;
  s_data.consumption = (fabsf(s_data.packV * s_data.cur) + 12.0f * 8.0f) / 1000.0f;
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
  } else if (s_adapter && s_adapter->decode) {
    s_adapter->decode(now, &s_data);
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

const char* bmsAdapterId() {
  return s_adapter ? s_adapter->id : "none";
}

const char* const* bmsAdapterMeta() {
  return (s_adapter && s_adapter->meta) ? s_adapter->meta : nullptr;
}
