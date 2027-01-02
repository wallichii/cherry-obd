// Cherry OBD - ESP32 CAN/BLE 固件（BMS 数据采集）
// 硬件：SN65HVD230 接 OBD Pin6(CANH)/Pin14(CANL)，TXD=GPIO17 RXD=GPIO18
// 数据链路：CAN 帧路由 → 车型适配器解码 BMS → BLE 快照/历史统计
#include <Arduino.h>
#include "config.h"
#include "can_bus.h"
#include "frame_router.h"
#include "ble_service.h"
#include "device_identity.h"
#include "stats_store.h"
#include "log_store.h"

// ===== CAN 调试诊断（串口限频，状态变化才落盘）=====
static uint32_t kLastCanDiagMs = 0;
static int kLastCanState = -1;

// 每5s输出一行CAN控制器诊断（state/错误计数/接收统计），状态变化时写入运行日志
static void canDiagTick(uint32_t now) {
  if (kLastCanDiagMs != 0 && now - kLastCanDiagMs < 5000) {
    return;
  }
  kLastCanDiagMs = now;
  char diag[192];
  canBusFormatDiag(diag, sizeof(diag));
  CanBusStats cs;
  frameRouterGetCanStats(&cs);
  Serial.printf("[CAND] %s rx=%lu fps=%lu ids=%u\n", diag, (unsigned long)cs.totalFrames,
                (unsigned long)cs.fps, (unsigned)cs.uniqueIds);

  twai_status_info_t st;
  if (canBusGetStatusInfo(&st)) {
    int state = (int)st.state;
    if (state != kLastCanState) {
      if (kLastCanState != -1) {
        logStorePrintf("CAN", "state %s -> %s (%s)", canBusStateName(kLastCanState),
                       canBusStateName(state), diag);
      }
      kLastCanState = state;
    }
  }
}

void setup() {
  Serial.begin(SERIAL_BAUD);
  delay(500);
  Serial.println("Cherry OBD firmware starting...");

  frameRouterInit();
  // 统计存储（LittleFS）：挂载并恢复序号，需在BLE初始化前就绪（hello带boot字段）
  statsStoreInit();
  // 运行日志：复用统计存储的挂载，需在其后初始化
  logStoreInit();

  // CAN初始化，失败则重试3次（总线未就绪时常见）
  bool ok = false;
  for (int i = 0; i < 3 && !ok; i++) {
    ok = canBusInit();
    if (!ok) {
      Serial.printf("TWAI init failed, retry %d\n", i + 1);
      logStorePrintf("SYS", "TWAI init failed retry %d", i + 1);
      delay(500);
    }
  }
  Serial.println(ok ? "TWAI started,500kbps" : "TWAI init failed, check SN65HVD230 wiring");
  if (!ok) {
    logStorePrintf("SYS", "TWAI init failed, check wiring");
  } else {
    // 上电探测RX引脚电平：判断RXD悬空还是被外部拉低（总线持续显性）
    canBusProbeRxPin();
  }

  bleServiceInit();
  // 输出设备标识（MAC/设备名/固件版本），供本地绑定码工具读取
  deviceIdentityPrintLine();
  // 上电即打印一次CAN诊断（TWAI是否启动成功/发送错误码）
  canDiagTick(millis());
}

void loop() {
  uint32_t now = millis();

  // 统计采样：轮询累计CAN/BMS区间极值，到周期落盘
  statsStoreTick(now);
  // CAN控制器诊断输出（每5s一次；状态变化写入运行日志）
  canDiagTick(now);

  // 持续排空总线帧（BMS解码、串口打印、BLE嗅探）
  // 0.5.14: 批量提高到16，减少高负载实车总线下的 rxmiss 丢帧
  frameRouterPump(16);

  bleServiceLoop();
  deviceIdentityPollSerial();
}
