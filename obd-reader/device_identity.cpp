#include "device_identity.h"
#include <Arduino.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "esp_mac.h"
#include "config.h"
#include "ble_service.h"
#include "can_bus.h"
#include "frame_router.h"
#include "log_store.h"
#include "uds_client.h"

static char s_cmdLine[64];
static uint8_t s_cmdLen = 0;

void deviceIdentityGetBleMac(uint8_t mac[6]) {
  if (esp_read_mac(mac, ESP_MAC_BT) != ESP_OK) {
    // 兜底：退化读取基础MAC
    if (esp_read_mac(mac, ESP_MAC_BASE) != ESP_OK) {
      memset(mac, 0, 6);
    }
  }
}

void deviceIdentityGetName(char* out, size_t size) {
  uint8_t mac[6];
  deviceIdentityGetBleMac(mac);
  snprintf(out, size, "CherryOBD-%02X%02X", mac[4], mac[5]);
}

uint32_t deviceIdentityGetBindCode() {
  uint8_t mac[6];
  deviceIdentityGetBleMac(mac);
  return bindCodeFromMac(mac);
}

void deviceIdentityPrintLine() {
  uint8_t mac[6];
  deviceIdentityGetBleMac(mac);
  char name[24];
  snprintf(name, sizeof(name), "CherryOBD-%02X%02X", mac[4], mac[5]);
  Serial.printf("[ID] mac=%02X:%02X:%02X:%02X:%02X:%02X name=%s fw=%s\n",
                mac[0], mac[1], mac[2], mac[3], mac[4], mac[5], name, FW_VERSION);
}

void deviceIdentityPollSerial() {
  while (Serial.available() > 0) {
    int ch = Serial.read();
    if (ch < 0) {
      break;
    }
    if (ch == '\r' || ch == '\n') {
      if (s_cmdLen > 0) {
        s_cmdLine[s_cmdLen] = '\0';
        bool isId = (s_cmdLen == 2 &&
                     (s_cmdLine[0] == 'i' || s_cmdLine[0] == 'I') &&
                     (s_cmdLine[1] == 'd' || s_cmdLine[1] == 'D'));
        bool isUnpair = (s_cmdLen == 6 && strncmp(s_cmdLine, "unpair", 6) == 0);
        bool isMockOn = (s_cmdLen == 6 && strncmp(s_cmdLine, "mock 1", 6) == 0);
        bool isMockOff = (s_cmdLen == 6 && strncmp(s_cmdLine, "mock 0", 6) == 0);
        bool isStatus = (s_cmdLen == 6 && strncmp(s_cmdLine, "status", 6) == 0);
        // 日志命令：log=全部、log N=最近N行、log clear=清空
        bool isLog = (s_cmdLen == 3 && strncmp(s_cmdLine, "log", 3) == 0);
        bool isLogClear = (s_cmdLen == 9 && strncmp(s_cmdLine, "log clear", 9) == 0);
        bool isLogN = (s_cmdLen > 4 && strncmp(s_cmdLine, "log ", 4) == 0);
        bool isCan = (s_cmdLen == 3 && strncmp(s_cmdLine, "can", 3) == 0);
        bool isDiag = (s_cmdLen == 4 && strncmp(s_cmdLine, "diag", 4) == 0);
        bool isUds = (s_cmdLen > 4 && strncmp(s_cmdLine, "uds ", 4) == 0);
        bool isRaw = (s_cmdLen >= 3 && strncmp(s_cmdLine, "raw", 3) == 0);
        if (isId) {
          deviceIdentityPrintLine();
        } else if (isUnpair) {
          bleServiceClearBonds();
        } else if (isMockOn) {
          bleServiceSetMock(true);
        } else if (isMockOff) {
          bleServiceSetMock(false);
        } else if (isStatus) {
          bleServicePrintStatus();
        } else if (isLogClear) {
          logStoreClear();
        } else if (isLogN) {
          long n = strtol(s_cmdLine + 4, nullptr, 10);
          if (n <= 0) {
            n = 50;
          }
          if (n > 1000) {
            n = 1000;
          }
          logStoreDumpTail((uint16_t)n);
        } else if (isLog) {
          logStoreDump();
        } else if (isCan) {
          // 串口诊断命令 can：输出TWAI控制器状态与接收统计
          char diag[192];
          canBusFormatDiag(diag, sizeof(diag));
          CanBusStats cs;
          frameRouterGetCanStats(&cs);
          Serial.printf("[CAND] %s rx=%lu fps=%lu ids=%u\n", diag, (unsigned long)cs.totalFrames,
                        (unsigned long)cs.fps, (unsigned)cs.uniqueIds);
        } else if (isDiag) {
          // 被动嗅探诊断段：开/关 0x700~0x7FF 的免限流串口打印
          static bool diagOn = false;
          diagOn = !diagOn;
          frameRouterSetDiagDump(diagOn);
        } else if (isRaw) {
          // 运行时调整串口原始帧打印限流：raw=查询，raw <fps>=设置（0=关闭，>=1000=不限流）
          const char* a = s_cmdLine + 3;
          while (*a == ' ') a++;
          if (*a == '\0') {
            Serial.printf("[RAW] 当前串口原始帧限流 = %u fps\n", (unsigned)frameRouterGetRawFps());
          } else {
            frameRouterSetRawFps((uint16_t)strtol(a, nullptr, 10));
          }
        } else if (isUds) {
          // 定向 UDS 诊断：按物理地址读指定 ECU 的 DID（车身状态探查），等待期间自行收帧
          udsSerialCommand(s_cmdLine + 4);
        }
        s_cmdLen = 0;
      }
      continue;
    }
    if (s_cmdLen < sizeof(s_cmdLine) - 1) {
      s_cmdLine[s_cmdLen++] = (char)ch;
    } else {
      // 超长行丢弃
      s_cmdLen = 0;
    }
  }
}
