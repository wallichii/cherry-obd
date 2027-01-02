#pragma once

#include <stdint.h>
#include "bms_data.h"

// ===== 车型/版本适配器接口 =====
// 每款车型（或同一车型的不同电池版本）实现一个 BmsAdapter：
// - init/reset：复位本适配器的帧缓存
// - onFrame：缓存本车型 BMS 相关 CAN 帧（由帧路由逐帧调用），返回是否为本车型 BMS 帧
// - decode：在 tick 时把缓存帧解码到 BmsData（含字段组新鲜度 fieldMs）
// 适配器只负责"生成数据"，不关心 BLE 展示/落盘格式（展示与数据分离）
struct BmsAdapter {
  const char* id;    // 配置标识（config.h 的 BMS_ADAPTER_ID 对应）
  const char* name;  // 人类可读名称（串口状态输出用）
  void (*init)();
  void (*reset)();
  bool (*onFrame)(uint32_t id, const uint8_t* data, uint8_t len);
  void (*decode)(uint32_t now, BmsData* out);
  // 字段来源标注（协议 2.1 meta 消息）：nullptr 结尾的 JSON 片段数组，每段 <180B；
  // 每段形如 {"t":"meta","d":{"key":"r"|"c:公式"}}，由适配器按本车型公式给出
  const char* const* meta;
};

// 按 id 查适配器，未注册返回 nullptr
const BmsAdapter* bmsAdapterGet(const char* id);

// 默认适配器（编译期 BMS_ADAPTER_ID 未命中时的兜底）
const BmsAdapter* bmsAdapterDefault();
