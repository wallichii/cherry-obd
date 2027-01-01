#pragma once

#include <stdint.h>

// 初始化BLE GATT服务、命令解析与通知发送任务
void bleServiceInit();

// 主循环调用：消费APP命令队列、发送1Hz车辆快照
void bleServiceLoop();

// 更新车辆快照值（仅有效且未过期的字段会写入快照）
void bleServiceSetRpm(float rpm);
void bleServiceSetSpeed(uint8_t kmh);
void bleServiceSetCoolant(int coolant);
void bleServiceSetVoltage(float volt);

// 嗅探转发：把一帧CAN原始数据以 {"t":"f",...} 通知给APP（由帧路由限流后调用）
void bleServiceSendFrame(uint32_t id, const uint8_t* data, uint8_t len);

// 清除固件侧所有BLE绑定（串口命令 unpair 调用），清除后需在手机蓝牙设置忽略设备重新配对
void bleServiceClearBonds();

// Mock演示模式（串口命令 mock 1/0 控制）：跳过CAN轮询，由固件生成模拟OBD快照用于联调界面
void bleServiceSetMock(bool on);
bool bleServiceMockEnabled();

// 打印当前BLE连接/订阅/通知诊断状态（串口命令 status 调用）
void bleServicePrintStatus();

// OBD快照值读取（供统计采样）：各字段附带独立有效标志
struct ObdValues {
  bool rpmOk;
  float rpm;
  bool spdOk;
  uint8_t spd;
  bool coolOk;
  int cool;
  bool voltOk;
  float volt;
};
bool bleServiceGetObd(ObdValues* out);
