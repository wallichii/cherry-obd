#include <Arduino.h>
#include <string.h>
#include "bms_adapter.h"

// ===== 通用车型适配器模板 =====
// 新车型/新电池版本接入步骤：
// 1. 复制本文件为 bms_adapter_<车型>.cpp，实现缓存与解码逻辑
// 2. 在 antOnFrame/antDecode 位置填入该车型 CAN ID 与字节偏移（依据 docs/captures/ 差分定稿）
// 3. 文件末尾导出 BmsAdapter 常量并加入 bmsAdapterGet 注册表（见 bms_data.cpp）
// 4. config.h 改 BMS_ADAPTER_ID 并重新编译
// 未实现前：全部字段保持无效，BLE 快照按缺省显示 --，不影响固件其余功能

static void genericInit() {
  // 新车型：在此复位帧缓存
}

static void genericReset() {
  // 新车型：在此清空帧缓存
}

static bool genericOnFrame(uint32_t id, const uint8_t* data, uint8_t len) {
  // 新车型：按 CAN ID 缓存原始帧，命中本车型 BMS 帧返回 true
  (void)id;
  (void)data;
  (void)len;
  return false;
}

static void genericDecode(uint32_t now, BmsData* out) {
  // 新车型：把缓存帧解码到 out 并写 out->fieldMs[BF_*]
  (void)now;
  (void)out;
}

extern const BmsAdapter kBmsAdapterGeneric;
extern const BmsAdapter kBmsAdapterGeneric = {
    "generic",
    "通用车型模板（未实现）",
    genericInit,
    genericReset,
    genericOnFrame,
    genericDecode,
    nullptr,  // 新车型在此填字段来源标注（协议 2.1 meta，格式见 bms_adapter.h）
};
