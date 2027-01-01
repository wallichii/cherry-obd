#pragma once

#include <stdint.h>
#include "config.h"

// 固定64字节统计记录：周期采样（CAN链路+BMS汇总+OBD）落盘到LittleFS
// 自然对齐布局，sizeof 恒为64（见 static_assert）
struct StatsRecord {
  uint32_t seq;        // 全局递增序号（仅实际写入时递增，记录间连续）
  uint32_t uptimeS;    // 记录时的运行秒数
  uint16_t bootId;     // 开机计数（跨重启区分时间段）
  uint16_t flags;      // bit0=BMS有效 bit1=OBD有效 bit2=本周期有CAN帧
  uint32_t canTotal;   // 上电以来累计接收帧数
  uint16_t canFpsMax;  // 周期内观察到的最大帧率
  uint16_t canFpsAvg;  // 周期平均帧率
  uint16_t canIds;     // 见过的唯一CAN ID数
  uint16_t canExt;     // 扩展帧数量
  uint16_t canRec;     // TWAI接收错误计数
  uint16_t canTec;     // TWAI发送错误计数
  uint8_t socMin;      // 周期SOC最小值 %
  uint8_t socMax;      // 周期SOC最大值 %
  int8_t obdCoolMax;   // 周期冷却液温度最大值 ℃
  uint16_t packVMin;   // 总压最小值 0.01V
  uint16_t packVMax;   // 总压最大值 0.01V
  uint16_t cellMin;    // 单体最低 mV
  uint16_t cellMax;    // 单体最高 mV
  int16_t tempMin;     // 温度最低 0.1℃
  int16_t tempMax;     // 温度最高 0.1℃
  uint16_t cellCount;  // 有效电芯数
  uint16_t obdSpdMax;  // 周期车速最大值 km/h
  uint16_t obdRpmMax;  // 周期转速最大值 rpm
  uint16_t obdVoltMin; // 控制模块电压最小值 0.001V
  uint32_t epoch;      // 记录时的绝对时间秒（APP下发过才有效，否则0）
  uint8_t reserved[8];
};
static_assert(sizeof(StatsRecord) == 64, "StatsRecord must be 64 bytes");

// 挂载LittleFS、恢复序号/文件游标、读取开机计数；失败时静默降级（不落盘）
void statsStoreInit();

// 每个loop调用：轮询CAN/BMS/OBD累计区间极值，到周期写入一条记录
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
