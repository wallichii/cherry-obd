#pragma once

#include <stddef.h>
#include <stdint.h>
#include "driver/twai.h"

// 初始化TWAI(CAN)驱动并启动，失败返回false
bool canBusInit();

// 卸载驱动（用于总线恢复时重建）
void canBusDeinit();

// 发送一帧CAN数据，id超过0x7FF自动使用扩展帧
bool canSend(uint32_t id, const uint8_t* data, uint8_t len);

// 接收一帧，超时返回false
bool canReceive(twai_message_t* out, uint32_t timeoutMs);

// 检查总线状态，bus-off时自动恢复，返回false表示不可用
bool canBusCheck();

// 读取TWAI状态信息（错误计数/状态等），用于BLE CAN状态上报
bool canBusGetStatusInfo(twai_status_info_t* out);

// 当前TWAI工作模式名称（NORMAL / LISTEN_ONLY）
const char* canBusModeName();

// TWAI状态名（STOPPED / RUNNING / BUS_OFF / RECOVERING / UNKNOWN）
const char* canBusStateName(int state);

// 最近一次 twai_transmit 的返回码（ESP_OK=0，负值为 esp_err_t），调试诊断用
int canBusLastTxErr();

// 格式化一行CAN控制器诊断信息：state/tec/rec/txq/txok/txfail/rxmiss/arblost/buserr/lasterr
// 返回写入长度（不含结尾NUL），保证以NUL结尾
size_t canBusFormatDiag(char* out, size_t size);

// 上电引脚探测：TWAI停用时分别探测TX/RX两脚（悬空/驱动高/驱动低），判定接线与供电问题
void canBusProbeRxPin();
