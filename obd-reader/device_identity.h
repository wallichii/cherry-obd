#pragma once

#include <stdint.h>
#include <stddef.h>

// 由6字节BLE MAC派生6位绑定码（0~999999）
// 注意：算法必须与本地工具 debug/bind.js 的 computeBindCodeFromMac 保持一致
static inline uint32_t bindCodeFromMac(const uint8_t mac[6]) {
  uint64_t v = 0;
  for (int i = 0; i < 6; i++) {
    v = (v << 8) | mac[i];
  }
  // splitmix64 混合，避免相邻MAC生成有规律的码
  uint64_t x = v ^ 0x9E3779B97F4A7C15ULL;
  x *= 0xBF58476D1CE4E5B9ULL;
  x ^= x >> 30;
  x *= 0x94D049BB133111EBULL;
  x ^= x >> 31;
  return (uint32_t)(x % 1000000ULL);
}

// 读取BLE MAC（6字节）
void deviceIdentityGetBleMac(uint8_t mac[6]);

// 生成设备名 CherryOBD-XXXX（MAC后2字节hex）
void deviceIdentityGetName(char* out, size_t size);

// 读取当前设备的6位绑定码
uint32_t deviceIdentityGetBindCode();

// 串口输出设备标识行：[ID] mac=AA:BB:CC:DD:EE:FF name=CherryOBD-XXXX fw=x.y.z
void deviceIdentityPrintLine();

// 轮询串口输入，收到 "id" 行时重新输出设备标识（供本地工具查询）
void deviceIdentityPollSerial();
