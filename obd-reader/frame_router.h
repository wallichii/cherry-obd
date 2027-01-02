#pragma once

#include <stdint.h>
#include "driver/twai.h"

// 初始化帧路由（复位串口打印限流与嗅探状态）
void frameRouterInit();

// 从TWAI接收队列取帧并分发：
// 1) BMS车型适配器解码缓存 2) 串口原始帧限流打印 3) BLE嗅探过滤/限流转发
// waitMs>0 时若队列为空最多等待 waitMs 毫秒后再返回
void frameRouterPump(uint32_t waitMs);

// 配置BLE嗅探转发
// on: 开关；ids/count: 仅转发这些CAN ID（count=0表示不过滤）；maxRate: 每秒最多转发帧数
void frameRouterSetSniff(bool on, const uint32_t* ids, uint8_t count, uint16_t maxRate);

// 诊断段串口抓取开关：开=只打印 0x700~0x7FF 且绕过限流，关=恢复常规限流打印
void frameRouterSetDiagDump(bool on);
// 运行时调整串口原始帧打印限流（0=关闭，>=1000=不限流）
void frameRouterSetRawFps(uint16_t fps);
uint16_t frameRouterGetRawFps();

// CAN 总线接收统计（供 BLE 状态上报）
struct CanBusStats {
  uint32_t fps;            // 最近1秒接收帧率
  uint32_t totalFrames;    // 上电以来接收总帧数
  uint16_t uniqueIds;      // 见过的不同CAN ID数量
  uint32_t extFrames;      // 扩展帧数量
  bool hasFrame;           // 是否收到过帧
  uint32_t lastFrameAgeMs; // 距离最后一帧的毫秒数（hasFrame=false时无效）
};

// 获取CAN统计，内部按需刷新帧率窗口
void frameRouterGetCanStats(CanBusStats* out);
