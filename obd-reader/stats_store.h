#pragma once

#include <stdint.h>
#include "config.h"

// 固定64字节统计记录：周期采样（BMS汇总极值+标志）落盘到LittleFS
// 自然对齐布局，sizeof 恒为64（见 static_assert）；协议 2.0 起仅保留 BMS 数据
struct StatsRecord {
  uint32_t seq;        // 全局递增序号（仅实际写入时递增，记录间连续）
  uint32_t uptimeS;    // 记录时的运行秒数
  uint16_t bootId;     // 开机计数（跨重启区分时间段）
  uint16_t flags;      // bit0=BMS有效 bit1=本周期有CAN帧 bit2=MOCK
  uint16_t socMin;     // 周期SOC最小值 0.01%
  uint16_t socMax;     // 周期SOC最大值 0.01%
  uint16_t packVMin;   // 总压最小值 0.01V
  uint16_t packVMax;   // 总压最大值 0.01V
  int16_t curMax;      // 周期充电电流最大值 0.1A
  uint16_t pwrMax;     // 周期功率最大值 0.01kW
  uint16_t cellMin;    // 单体最低 mV
  uint16_t cellMax;    // 单体最高 mV
  uint16_t vdiffMax;   // 周期最大压差 mV
  int16_t tempMin;     // 温度最低 0.1℃
  int16_t tempMax;     // 温度最高 0.1℃
  int16_t tempAvgMin;  // 平均温度最低 0.1℃
  int16_t tempAvgMax;  // 平均温度最高 0.1℃
  uint16_t rangeMin;   // 续航最小 0.1km
  uint16_t rangeMax;   // 续航最大 0.1km
  uint16_t remainMin;  // 剩余电量最小 0.1kWh
  uint16_t remainMax;  // 剩余电量最大 0.1kWh
  uint8_t v12Min;      // 12V最低 0.1V
  uint8_t v12Max;      // 12V最高 0.1V
  uint8_t soh;         // SOH %
  uint8_t cellCount;   // 有效电芯数
  uint8_t probeCount;  // 温度探头数
  uint8_t flags2;      // bit0=周期内充电中
  uint32_t epoch;      // 记录时的绝对时间秒（APP下发过才有效，否则0）
  // 周期能量积分（协议 2.2 起；旧记录此8字节为0）
  uint16_t chgKwh;     // 本周期充电能量积分 0.001kWh（总压×充电电流×dt）
  uint16_t drvKwh;     // 本周期驱动能量积分 0.001kWh（0x403功率×dt）
  uint16_t chgAh;      // 本周期充电安时积分 0.01Ah（充电电流×dt）
  uint16_t chgSec;     // 本周期充电秒数 0..60
};
static_assert(sizeof(StatsRecord) == 64, "StatsRecord must be 64 bytes");

// 挂载LittleFS、恢复序号/文件游标、读取开机计数；失败时静默降级（不落盘）
void statsStoreInit();

// 每个loop调用：轮询CAN/BMS累计区间极值，到周期写入一条记录
void statsStoreTick(uint32_t now);

// 当前开机计数（hello消息的 boot 字段）
uint16_t statsStoreGetBootId();

// 开始同步：返回将回传的记录数n、设备总记录数total、设备最新序号last
// 语义：回传 seq>fromSeq 的记录中最后 maxCount 条（旧→新顺序）
bool statsStoreBeginSync(uint32_t fromSeq, uint16_t maxCount, uint16_t* outSendCount,
                         uint32_t* outTotal, uint32_t* outLastSeq);

// 取下一条待同步记录并前进；无更多记录返回false
bool statsStoreSyncNext(StatsRecord* out);

// 取消同步（断开时调用）
void statsStoreSyncCancel();
