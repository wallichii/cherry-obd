#pragma once

#include <stdint.h>
#include "config.h"

// BMS 推送/采样按组标记的新鲜度（实测差分定稿字段见 docs/captures/）
// 真实解码只置已定稿的组，未定稿的组由 Mock 标记为新鲜供联调
enum BmsField {
  BF_SOC = 0,  // soc%             0x314 b4-5 BE ×0.01（两位小数真值；0x469 b1 是10%一档表显）
  BF_PACKV,    // pack_v(总压)      0x450 b2-3
  BF_BUSV,     // bus_v(母线)       待定
  BF_SUMV,     // sum_v(单体求和)   由 0x541~0x563 单体解码
  BF_CUR,      // cur(充电电流)     0x473 b1，仅充电时段
  BF_PWR,      // pwr(瞬时功率)     0x403 b6-7
  BF_PACKPWR,  // pack_pwr          待定
  BF_ENERGY,   // remain/total kWh  0x46A b2（剩余按 总电量×SOC 推导）
  BF_SOH,      // soh%              0x46A b3（车端标定量，全工况恒 100）
  BF_RANGE,    // range km          0x403 b3低4位+b4
  BF_TRIP,     // trip km           待定
  BF_CELL,     // 单体电压明细+汇总 0x541~0x558 + 0x561~0x563（106串）
  BF_TEMP,     // 温度明细+汇总     0x559~0x55C 逐字节−40（28路）
  BF_V12,      // v12 = 12V 电压    0x450 b0 ×0.1（充电13.5/上电14.2/未上电12.5V 三平台）
  BF_STATE,    // state 整车状态    0x403 b0 + 0x469 b6充电标志
  BF_SLEEP,    // sleep             待定
  BF_CONS,     // cons 瞬时电耗     (0x403驱动W + 12V×0x450 b1辅机W)/车速/10，车速<1按100km/h折算
  BF_COUNT
};

// BMS 指标与电芯/温度明细（数据模型，供适配器写入、BLE/统计读取）
struct BmsData {
  bool valid;
  uint32_t updatedMs;

  // 各字段组最近一次刷新的 millis（0=从未出现），配合 BMS_VALUE_EXPIRE_MS 判鲜
  uint32_t fieldMs[BF_COUNT];

  // 电池总览
  float soc;            // %
  float remainKwh;      // 剩余电量 kWh
  float totalKwh;       // 标称总电量 kWh
  float packV;          // 总压 V
  float busV;           // 母线电压 V
  float sumV;           // 单体求和 V
  float cur;            // 电流 A（负值放电）
  float powerKw;        // 实时功率 kW
  float packPowerKw;    // 电池组功率 kW
  float soh;            // 电池健康 %
  float rangeKm;        // 续航 km
  float consumption;    // 百公里电耗 kWh/100km
  bool hasConsumption;
  float tripKm;         // 本次里程 km
  float v12;            // 12V 电压 V

  // 单体与温度汇总
  int vmaxMv;           // 最高单体 mV
  int vminMv;           // 最低单体 mV
  int vdiffMv;          // 压差 mV
  float tmax;           // 最高温度 ℃
  float tmin;           // 最低温度 ℃
  float tavg;           // 平均温度 ℃
  uint16_t cellCount;   // 有效电芯数
  uint16_t cellTotal;   // 应装电芯数
  uint8_t tempProbes;   // 温度探头数

  // 状态
  char state[10];       // 上电状态，如 READY / CHARGING
  bool asleep;          // 是否休眠

  // 明细
  uint16_t cells[BMS_MAX_CELLS];  // 单体电压 mV，0 表示无效
  float temps[BMS_MAX_TEMPS];     // 温度 ℃，按探头下标对齐，0 表示无效
  uint8_t tempCount;              // 有效温度数量
};

void bmsDataInit();
// 在loop任务中周期调用；Mock开启时刷新模拟数据，否则委托当前适配器解码
void bmsDataTick(uint32_t now);
// 帧路由喂入CAN帧，转发给当前适配器缓存
void bmsDataOnFrame(uint32_t id, const uint8_t* data, uint8_t len);
// 开启/关闭Mock演示数据
void bmsDataSetMock(bool on);
// 读取当前BMS数据
const BmsData* bmsDataGet();
// 判断某字段组是否在有效期内
bool bmsFieldFresh(const BmsData* d, BmsField f, uint32_t now);
// 当前生效的适配器 id（串口 status 诊断用）
const char* bmsAdapterId();
// 当前适配器的字段来源标注 JSON 片段数组（nullptr 结尾；无标注返回 nullptr）
const char* const* bmsAdapterMeta();
