#pragma once

#include <stdint.h>
#include <stddef.h>

// 事件级运行日志固化到LittleFS（与统计存储同一挂载，互不干扰的独立文件）
// 限额轮转：LOG_FILE_COUNT 个 × LOG_FILE_SIZE 字节循环覆盖，写满约128KB滚动
// 行格式：b<bootId> +<uptimeS秒> [TAG] 消息   （按 bootId+uptime 可与统计记录对时）
// 只记低频关键事件（连接/配对/同步/恢复/挂载等），高频数据（CAN帧/PID轮询）不落盘

// 初始化：需在 statsStoreInit() 挂载成功后调用；挂载不可用则静默禁用
void logStoreInit();

// 写一条日志（内部截断到160字节、自动轮转；存储不可用时静默返回，绝不阻塞）
// tag 如 "BLE" / "CAN" / "SYS" / "MOCK"
void logStorePrintf(const char* tag, const char* fmt, ...);

// 串口导出全部日志（lastN=0），带 START/END 标记便于抓取
void logStoreDump();

// 串口导出最近 lastN 行
void logStoreDumpTail(uint16_t lastN);

// 清空全部日志文件
void logStoreClear();
