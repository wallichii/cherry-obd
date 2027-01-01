#pragma once

#include <stdint.h>
#include "driver/twai.h"

// 帧路由分发入口：收到CAN帧时匹配等待中的OBD响应（loop任务内调用）
void obd2OnFrame(const twai_message_t& msg);

// OBD2 轮询状态机（非阻塞）：loop 每轮调用 obd2Poll，绝不阻塞主循环
// 用法：obd2Start(pid) 发请求 → 每轮 obd2Poll() → 返回 0等待中 / 1完成 / 2超时

// 发送 Mode01 请求并进入等待；已有请求在途或发送失败返回 false
bool obd2Start(uint8_t pid);

// 推进等待：内部非阻塞排空CAN帧（帧经帧路由分发）
// 返回 0=等待中 1=完成(resp写入) 2=超时/未在等待
int obd2Poll(uint8_t* resp, uint8_t* respLen);

// 是否有请求在途
bool obd2Active();
