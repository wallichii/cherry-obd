// Cherry OBD - ESP32 CAN/OBD2 读取 + BLE 固件
// 硬件：SN65HVD230 接 OBD Pin6(CANH)/Pin14(CANL)，TXD=GPIO17 RXD=GPIO18
#include <Arduino.h>
#include "config.h"
#include "can_bus.h"
#include "obd2.h"
#include "frame_router.h"
#include "ble_service.h"
#include "device_identity.h"
#include "stats_store.h"
#include "log_store.h"

struct ObdPidDef {
  uint8_t pid;
  const char* name;
};

// 常用OBD2标准PID（后续小蚂蚁BMS私有协议另行解析）
static const ObdPidDef kPidTable[] = {
    {0x0C, "转速"},
    {0x0D, "车速"},
    {0x05, "冷却液温度"},
    {0x42, "控制模块电压"},
    {0x2F, "燃油液位"},
};

static uint8_t kPidIndex = 0;
static uint8_t kCurIdx = 0;  // 正在等待响应的PID下标（start时记录）
static uint32_t kLastPollMs = 0;
static uint32_t kLastBusWarnMs = 0;

// ===== CAN/OBD 调试诊断（串口限频，状态变化才落盘）=====
static uint32_t kLastCanDiagMs = 0;
static uint32_t kLastObdDbgMs = 0;
static int kLastCanState = -1;
static bool s_obdTxFailLogged = false;

// 每5s输出一行CAN控制器诊断（state/错误计数/发送失败/接收统计），状态变化时写入运行日志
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

// OBD 发送失败/等响应超时的串口诊断（2s限频，避免刷屏）
static void obdDiagPrint(const char* what, uint8_t pid) {
  uint32_t now = millis();
  if (kLastObdDbgMs != 0 && now - kLastObdDbgMs < 2000) {
    return;
  }
  kLastObdDbgMs = now;
  char diag[192];
  canBusFormatDiag(diag, sizeof(diag));
  Serial.printf("[OBDD] %s pid=0x%02X err=%d %s\n", what, pid, canBusLastTxErr(), diag);
}

// 发送失败/恢复只在状态切换时落盘一次
static void obdTxStateLog(bool ok, uint8_t pid) {
  if (ok == !s_obdTxFailLogged) {
    return;
  }
  if (ok) {
    s_obdTxFailLogged = false;
    logStorePrintf("CAN", "obd tx recovered");
    return;
  }
  s_obdTxFailLogged = true;
  char diag[192];
  canBusFormatDiag(diag, sizeof(diag));
  logStorePrintf("CAN", "obd tx fail pid=0x%02X err=%d %s", pid, canBusLastTxErr(), diag);
}

// 把PID原始字节换算成工程值输出（串口格式保持不变），并更新BLE快照
static void printPidValue(uint8_t pid, const uint8_t* v, uint8_t len) {
  switch (pid) {
    case 0x0C:  // 转速：((A*256)+B)/4 rpm
      if (len >= 2) {
        double rpm = ((v[0] << 8) | v[1]) / 4.0;
        Serial.printf("转速: %.1f rpm\n", rpm);
        bleServiceSetRpm((float)rpm);
      }
      break;
    case 0x0D:  // 车速：A km/h
      if (len >= 1) {
        Serial.printf("车速: %u km/h\n", v[0]);
        bleServiceSetSpeed(v[0]);
      }
      break;
    case 0x05:  // 冷却液温度：A-40 ℃
      if (len >= 1) {
        Serial.printf("冷却液温度: %d ℃\n", v[0] - 40);
        bleServiceSetCoolant(v[0] - 40);
      }
      break;
    case 0x42:  // 控制模块电压：((A*256)+B)/1000 V
      if (len >= 2) {
        double volt = ((v[0] << 8) | v[1]) / 1000.0;
        Serial.printf("控制模块电压: %.3f V\n", volt);
        bleServiceSetVoltage((float)volt);
      }
      break;
    case 0x2F:  // 燃油液位：A*100/255 %
      if (len >= 1) Serial.printf("燃油液位: %.1f %%\n", v[0] * 100.0 / 255.0);
      break;
    default:
      break;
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

  // 统计采样：轮询累计CAN/BMS/OBD区间极值，到周期落盘
  statsStoreTick(now);
  // CAN控制器诊断输出（每5s一次；状态变化写入运行日志）
  canDiagTick(now);

  if (!bleServiceMockEnabled()) {
    if (obd2Active()) {
      // 非阻塞推进等待：内部排空总线帧，loop不会被300ms超时卡住
      uint8_t resp[4] = {0};
      uint8_t respLen = 0;
      int r = obd2Poll(resp, &respLen);
      if (r == 1) {
        printPidValue(kPidTable[kCurIdx].pid, resp, respLen);
      } else if (r == 2) {
        Serial.printf("PID 0x%02X(%s) 无响应\n", kPidTable[kCurIdx].pid, kPidTable[kCurIdx].name);
        obdDiagPrint("timeout", kPidTable[kCurIdx].pid);
      }
    } else if (now - kLastPollMs >= OBD_POLL_INTERVAL_MS) {
      kLastPollMs = now;
      if (!canBusCheck()) {
        // 保留原有提示语，限制为最多1秒一次避免刷屏
        if (now - kLastBusWarnMs >= 1000) {
          kLastBusWarnMs = now;
          Serial.println("CAN bus unavailable, waiting recovery...");
        }
      } else {
        kCurIdx = kPidIndex;
        kPidIndex = (kPidIndex + 1) % (sizeof(kPidTable) / sizeof(kPidTable[0]));
        if (!obd2Start(kPidTable[kCurIdx].pid)) {
          Serial.printf("PID 0x%02X(%s) 无响应\n", kPidTable[kCurIdx].pid, kPidTable[kCurIdx].name);
          obdDiagPrint("tx fail", kPidTable[kCurIdx].pid);
          obdTxStateLog(false, kPidTable[kCurIdx].pid);
        } else {
          obdTxStateLog(true, kPidTable[kCurIdx].pid);
        }
      }
    } else {
      // 轮询间隔内持续排空总线帧（被动帧打印、BLE嗅探）
      // 0.5.14: 批量提高到16，减少高负载实车总线下的 rxmiss 丢帧
      frameRouterPump(16);
    }
  } else {
    frameRouterPump(16);
  }

  bleServiceLoop();
  deviceIdentityPollSerial();
}
