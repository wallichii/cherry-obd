#pragma once

// ===== TWAI(CAN) 引脚：SN65HVD230 TXD/RXD =====
#define PIN_TWAI_TX 17
#define PIN_TWAI_RX 18

// 小蚂蚁CAN总线速率，常见500k，如嗅探无数据可尝试250k
#define TWAI_BITRATE_KBPS 500

// ===== OBD2 协议参数 =====
#define OBD_REQUEST_ID 0x7DF   // 标准OBD广播请求
#define OBD_RESP_ID_MIN 0x7E8  // ECU响应ID范围
#define OBD_RESP_ID_MAX 0x7EF
#define OBD_RESPONSE_TIMEOUT_MS 300

// ===== 轮询周期与数据有效期 =====
#define OBD_POLL_INTERVAL_MS 200
// 超过该时间未刷新成功的PID值不再写入BLE快照（由小程序显示--/延迟）
#define OBD_VALUE_EXPIRE_MS 5000

// ===== 串口原始帧打印限流（帧/秒）=====
// 仅限制 [CAN] 原始帧打印，不影响OBD值输出、BMS解码和BLE转发
// 现场差分采集期提到 2000（总线实测约 360fps，等于不漏帧）；采集结束回 40 省带宽
// 抓稀疏诊断帧请用 `diag` 命令（只放行 0x700~0x7FF 且不受本限流约束），不要靠调大此值
#define SERIAL_RAW_MAX_FPS 40
// 串口波特率：全量原始帧约 18KB/s，115200(11.5KB/s) 会被打满导致 loop 卡在阻塞
// 写串口上、收不到命令行输入，采集期必须用 921600
#define SERIAL_BAUD 921600

// ===== 版本号（语义化 x.y.z）=====
// x：架构/协议不兼容变更；y：新增功能/命令/字段；z：问题修复与细节调整
// 固件版本
#define FW_VERSION_MAJOR 0
#define FW_VERSION_MINOR 6
#define FW_VERSION_PATCH 0
// 协议版本（hello 消息的 proto 字段），随 BLE 协议字段/命令变化独立递增
#define PROTO_VERSION_MAJOR 1
#define PROTO_VERSION_MINOR 4
#define PROTO_VERSION_PATCH 0

#define VERSION_STR_HELPER(x) #x
#define VERSION_STR(x) VERSION_STR_HELPER(x)
#define FW_VERSION VERSION_STR(FW_VERSION_MAJOR) "." VERSION_STR(FW_VERSION_MINOR) "." VERSION_STR(FW_VERSION_PATCH)
#define PROTO_VERSION VERSION_STR(PROTO_VERSION_MAJOR) "." VERSION_STR(PROTO_VERSION_MINOR) "." VERSION_STR(PROTO_VERSION_PATCH)

// ===== BLE 参数 =====
// 快照上报周期（毫秒）
#define BLE_SNAPSHOT_INTERVAL_MS 1000
// 嗅探默认/最大转发速率（帧/秒）
#define BLE_SNIFF_DEFAULT_RATE 20
#define BLE_SNIFF_MAX_RATE 100
// 嗅探过滤ID数量上限
#define BLE_SNIFF_MAX_IDS 8

// ===== BMS 数据参数（小蚂蚁 106 串电芯、28 路温度探头）=====
#define BMS_MAX_CELLS 106
#define BMS_MAX_TEMPS 28
// 单体电压/温度/总结数据有效期（毫秒）
#define BMS_VALUE_EXPIRE_MS 5000
// 明细每包数量（单包控制在约170字节内，兼容微信协商的 MTU 185）
#define BLE_BMS_CELL_CHUNK 28
#define BLE_BMS_TEMP_CHUNK 14

// ===== 统计记录（LittleFS 存于 spiffs 分区 0x160000 ≈ 1.375MB）=====
// 采样落盘周期：60s ≈ 12.8天滚动覆盖（18432条×64B，36个32KB分段文件）
#define STATS_INTERVAL_MS 60000
// 单次BLE同步最多回传记录数（200条×2包≈64KB，数秒完成）
#define STATS_SYNC_MAX 200

// ===== 运行日志（LittleFS 独立文件，与统计互不干扰）=====
#define LOG_FILE_SIZE 32768u  // 单文件32KB
#define LOG_FILE_COUNT 4u     // 4个循环覆盖 = 128KB上限（约30+天滚动）

// ===== 设备时间（APP连接后下发 epoch，熄火断电后丢失，重连重发）=====
// 早于此值（2020-01-01 UTC）视为时间未设置，记录 epoch 置0 由 APP 用锚点法兜底
#define TIME_VALID_EPOCH 1577836800UL
