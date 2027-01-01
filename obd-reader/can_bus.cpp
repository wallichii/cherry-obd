#include <Arduino.h>
#include "can_bus.h"
#include "config.h"
#include "log_store.h"
#include <stdio.h>
#include <string.h>

// 最近一次发送返回码（调试诊断用）
static int s_lastTxErr = 0;

static twai_timing_config_t makeTimingConfig() {
  switch (TWAI_BITRATE_KBPS) {
    case 1000: { twai_timing_config_t c = TWAI_TIMING_CONFIG_1MBITS(); return c; }
    case 500:  { twai_timing_config_t c = TWAI_TIMING_CONFIG_500KBITS(); return c; }
    case 250:  { twai_timing_config_t c = TWAI_TIMING_CONFIG_250KBITS(); return c; }
    case 125:  { twai_timing_config_t c = TWAI_TIMING_CONFIG_125KBITS(); return c; }
    default:   { twai_timing_config_t c = TWAI_TIMING_CONFIG_500KBITS(); return c; }
  }
}

bool canBusInit() {
  twai_general_config_t g_config =
      TWAI_GENERAL_CONFIG_DEFAULT((gpio_num_t)PIN_TWAI_TX, (gpio_num_t)PIN_TWAI_RX, TWAI_MODE_NORMAL);
  twai_timing_config_t t_config = makeTimingConfig();
  twai_filter_config_t f_config = TWAI_FILTER_CONFIG_ACCEPT_ALL();

  if (twai_driver_install(&g_config, &t_config, &f_config) != ESP_OK) {
    return false;
  }
  if (twai_start() != ESP_OK) {
    twai_driver_uninstall();
    return false;
  }
  return true;
}

void canBusDeinit() {
  twai_stop();
  twai_driver_uninstall();
}

bool canSend(uint32_t id, const uint8_t* data, uint8_t len) {
  twai_message_t msg;
  memset(&msg, 0, sizeof(msg));
  msg.identifier = id;
  msg.data_length_code = len;
  if (id > 0x7FF) {
    msg.flags = TWAI_MSG_FLAG_EXTD;
  }
  memcpy(msg.data, data, len);
  esp_err_t err = twai_transmit(&msg, pdMS_TO_TICKS(100));
  s_lastTxErr = (int)err;
  return err == ESP_OK;
}

bool canReceive(twai_message_t* out, uint32_t timeoutMs) {
  return twai_receive(out, pdMS_TO_TICKS(timeoutMs)) == ESP_OK;
}

bool canBusGetStatusInfo(twai_status_info_t* out) {
  if (!out) {
    return false;
  }
  return twai_get_status_info(out) == ESP_OK;
}

const char* canBusModeName() {
  return "NORMAL";
}

const char* canBusStateName(int state) {
  switch ((twai_state_t)state) {
    case TWAI_STATE_STOPPED:    return "STOPPED";
    case TWAI_STATE_RUNNING:    return "RUNNING";
    case TWAI_STATE_BUS_OFF:    return "BUS_OFF";
    case TWAI_STATE_RECOVERING: return "RECOVERING";
    default:                    return "UNKNOWN";
  }
}

int canBusLastTxErr() {
  return s_lastTxErr;
}

size_t canBusFormatDiag(char* out, size_t size) {
  if (!out || size == 0) {
    return 0;
  }
  // RX引脚电平：正常空闲应为1（隐性）；持续为0表示总线被判为显性，控制器永远等不到总线空闲
  int rxLvl = gpio_get_level((gpio_num_t)PIN_TWAI_RX);
  twai_status_info_t st;
  if (twai_get_status_info(&st) != ESP_OK) {
    return (size_t)snprintf(out, size, "state=UNKNOWN tec=0 rec=0 txq=0 txfail=0 rxmiss=0 arblost=0 buserr=0 rxpin=%d lasterr=%d", rxLvl, s_lastTxErr);
  }
  return (size_t)snprintf(
      out, size,
      "state=%s tec=%lu rec=%lu txq=%lu txfail=%lu rxmiss=%lu arblost=%lu buserr=%lu rxpin=%d lasterr=%d",
      canBusStateName((int)st.state),
      (unsigned long)st.tx_error_counter, (unsigned long)st.rx_error_counter,
      (unsigned long)st.msgs_to_tx, (unsigned long)st.tx_failed_count,
      (unsigned long)st.rx_missed_count, (unsigned long)st.arb_lost_count,
      (unsigned long)st.bus_error_count, rxLvl, s_lastTxErr);
}

// 单脚电平探测：上拉/下拉各读一次，区分 悬空/驱动高/驱动低
// pull-up读到1且pull-down读到1 → 外部驱动高；两者都0 → 外部驱动低；上拉1下拉0 → 高阻悬空
static const char* probePinLevel(gpio_num_t pin) {
  gpio_set_direction(pin, GPIO_MODE_INPUT);
  gpio_set_pull_mode(pin, GPIO_PULLUP_ONLY);
  delay(2);
  int hi = gpio_get_level(pin);
  gpio_set_pull_mode(pin, GPIO_PULLDOWN_ONLY);
  delay(2);
  int lo = gpio_get_level(pin);
  gpio_set_pull_mode(pin, GPIO_FLOATING);
  if (hi == 1 && lo == 1) {
    return "driven-high";
  }
  if (hi == 0 && lo == 0) {
    return "driven-low";
  }
  return "floating";
}

void canBusProbeRxPin() {
  // 探测需先停TWAI，避免外设占用引脚导致读数失真；结束后恢复
  canBusDeinit();
  const char* txv = probePinLevel((gpio_num_t)PIN_TWAI_TX);
  // 先把模块TXD输入拉高（总线隐性），再测RXD输出，避免TXD悬空导致总线被驱动为显性
  gpio_set_direction((gpio_num_t)PIN_TWAI_TX, GPIO_MODE_OUTPUT);
  gpio_set_level((gpio_num_t)PIN_TWAI_TX, 1);
  delay(5);
  const char* rxv = probePinLevel((gpio_num_t)PIN_TWAI_RX);
  gpio_set_direction((gpio_num_t)PIN_TWAI_TX, GPIO_MODE_INPUT);
  gpio_set_pull_mode((gpio_num_t)PIN_TWAI_TX, GPIO_FLOATING);
  canBusInit();
  Serial.printf("[CAND] pinprobe tx(gpio%d)=%s rx(gpio%d)=%s\n", PIN_TWAI_TX, txv, PIN_TWAI_RX, rxv);
  logStorePrintf("CAN", "pinprobe tx(gpio%d)=%s rx(gpio%d)=%s", PIN_TWAI_TX, txv, PIN_TWAI_RX, rxv);
  if (strcmp(rxv, "floating") == 0) {
    if (strcmp(txv, "driven-high") == 0) {
      // 模块的输出（RXD）出现在了GPIO17上 → 两根线接反
      Serial.println("[CAND] hint: module RXD found on gpio17 -> TXD/RXD swapped");
      logStorePrintf("CAN", "pinprobe hint TXD/RXD swapped");
    } else {
      Serial.println("[CAND] hint: rx wire open or module unpowered");
      logStorePrintf("CAN", "pinprobe hint rx open or module unpowered");
    }
  } else if (strcmp(rxv, "driven-low") == 0) {
    // TXD已拉高但RXD仍读到显性：总线被持续驱动，检查CANH/CANL短接/接反
    Serial.println("[CAND] hint: bus held dominant, check CANH/CANL");
    logStorePrintf("CAN", "pinprobe hint bus dominant");
  }
}

bool canBusCheck() {
  twai_status_info_t status;
  if (twai_get_status_info(&status) != ESP_OK) {
    return false;
  }
  if (status.state == TWAI_STATE_BUS_OFF) {
    // 总线关闭：重建驱动恢复，但加退避避免持续故障时反复重建风暴
    // 连续失败越多间隔越长（2s → 10s），恢复成功清零
    static uint32_t s_lastRecoverMs = 0;
    static uint8_t s_recoverFails = 0;
    uint32_t now = millis();
    uint32_t interval = (s_recoverFails >= 5) ? 10000 : 2000;
    if (s_lastRecoverMs != 0 && now - s_lastRecoverMs < interval) {
      return false;
    }
    s_lastRecoverMs = now;
    canBusDeinit();
    if (canBusInit()) {
      s_recoverFails = 0;
      Serial.println("[CAN] bus-off recovery OK");
      logStorePrintf("CAN", "bus-off recovery OK");
      return true;
    }
    s_recoverFails++;
    Serial.printf("[CAN] bus-off recovery failed (%u)\n", (unsigned)s_recoverFails);
    logStorePrintf("CAN", "bus-off recovery failed (%u)", (unsigned)s_recoverFails);
    return false;
  }
  return status.state == TWAI_STATE_RUNNING;
}
