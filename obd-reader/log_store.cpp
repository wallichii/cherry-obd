#include "log_store.h"
#include <Arduino.h>
#include <LittleFS.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include "config.h"
#include "stats_store.h"

static bool s_ok = false;
static uint32_t s_fileIdx = 0;     // 当前写入文件序号
static uint32_t s_fileBytes = 0;   // 当前文件已写字节数
static time_t s_lastWrite[LOG_FILE_COUNT];  // 各文件最后写入时间（dump排序用）

static void makeLogPath(uint32_t idx, char* out, size_t size) {
  snprintf(out, size, "/log%04lu.log", (unsigned long)(idx % 10000));
}

void logStoreInit() {
  s_ok = false;
  // LittleFS 应已由 statsStoreInit 挂载；这里探测一个已知文件判断可用性
  //（不能重复 begin，会与 stats_store 的挂载冲突）
  uint32_t newestIdx = 0;
  time_t newestTime = 0;
  bool found = false;
  for (uint32_t i = 0; i < LOG_FILE_COUNT; i++) {
    char path[24];
    makeLogPath(i, path, sizeof(path));
    File f = LittleFS.open(path, "r");
    if (f) {
      s_lastWrite[i] = f.getLastWrite();
      f.close();
      if (!found || s_lastWrite[i] > newestTime) {
        newestIdx = i;
        newestTime = s_lastWrite[i];
        found = true;
      }
    } else {
      s_lastWrite[i] = 0;
    }
  }

  if (!found) {
    // 全新开始：从文件0写
    s_fileIdx = 0;
    s_fileBytes = 0;
    // 探测写权限（创建后删除，确认挂载可写）
    char probe[24];
    makeLogPath(0, probe, sizeof(probe));
    File f = LittleFS.open(probe, "a");
    if (!f) {
      Serial.println("[LOG] storage unavailable, log disabled");
      return;
    }
    s_fileBytes = f.size();
    f.close();
    s_ok = true;
    Serial.println("[LOG] log store ready (new)");
    return;
  }

  // 恢复到最近写入的文件继续追加
  s_fileIdx = newestIdx;
  char path[24];
  makeLogPath(s_fileIdx, path, sizeof(path));
  File f = LittleFS.open(path, "r");
  s_fileBytes = f ? f.size() : 0;
  if (f) {
    f.close();
  }
  s_ok = true;
  Serial.printf("[LOG] log store ready file=%lu bytes=%lu\n",
                (unsigned long)s_fileIdx, (unsigned long)s_fileBytes);
}

void logStorePrintf(const char* tag, const char* fmt, ...) {
  if (!s_ok) {
    return;
  }
  char line[192];
  uint32_t boot = statsStoreGetBootId();
  uint32_t nowS = millis() / 1000;
  int n = snprintf(line, sizeof(line), "b%lu +%06lu [%s] ",
                   (unsigned long)boot, (unsigned long)nowS, tag ? tag : "???");
  if (n < 0 || n >= (int)sizeof(line)) {
    return;
  }
  va_list ap;
  va_start(ap, fmt);
  int m = vsnprintf(line + n, sizeof(line) - n, fmt, ap);
  va_end(ap);
  if (m < 0) {
    return;
  }
  n += m;
  if (n >= (int)sizeof(line)) {
    n = (int)sizeof(line) - 1;  // 截断（保证结尾有换行）
  }
  line[n++] = '\n';

  // 写满轮转：循环覆盖最旧文件（按写入序 0→1→…→N-1→0）
  if (s_fileBytes >= LOG_FILE_SIZE) {
    s_fileIdx = (s_fileIdx + 1) % LOG_FILE_COUNT;
    char path[24];
    makeLogPath(s_fileIdx, path, sizeof(path));
    File f = LittleFS.open(path, "w");  // 截断覆盖
    if (!f) {
      Serial.println("[LOG] rotate open failed, log disabled");
      s_ok = false;
      return;
    }
    s_fileBytes = 0;
    f.close();
    s_lastWrite[s_fileIdx] = 0;
  }

  char path[24];
  makeLogPath(s_fileIdx, path, sizeof(path));
  File f = LittleFS.open(path, "a");
  if (!f) {
    Serial.println("[LOG] open failed, log disabled");
    s_ok = false;
    return;
  }
  size_t written = f.write((const uint8_t*)line, n);
  f.close();
  if (written == 0) {
    return;
  }
  s_fileBytes += written;
  s_lastWrite[s_fileIdx] = time(nullptr);
}

// 按最后写入时间升序输出4个文件（跨轮转保持时间序）
static void dumpOrdered(bool tailOnly, uint16_t lastN) {
  // 时间排序的文件下标
  uint32_t order[LOG_FILE_COUNT];
  for (uint32_t i = 0; i < LOG_FILE_COUNT; i++) {
    order[i] = i;
  }
  for (uint32_t i = 1; i < LOG_FILE_COUNT; i++) {
    uint32_t key = order[i];
    int32_t j = (int32_t)i - 1;
    while (j >= 0 && s_lastWrite[order[j]] > s_lastWrite[key]) {
      order[j + 1] = order[j];
      j--;
    }
    order[j + 1] = key;
  }
  // 空文件（lastWrite=0且无内容）排最前并在输出时自然跳过

  // 第一遍（仅tail模式）：统计总行数
  if (tailOnly) {
    uint32_t total = 0;
    for (uint32_t k = 0; k < LOG_FILE_COUNT; k++) {
      char path[24];
      makeLogPath(order[k], path, sizeof(path));
      File f = LittleFS.open(path, "r");
      if (!f) continue;
      while (f.available()) {
        if (f.read() == '\n') total++;
      }
      f.close();
    }
    uint32_t skip = (total > lastN) ? (total - lastN) : 0;
    Serial.println("--- LOG START ---");
    Serial.printf("[LOG] total=%lu, showing last %u\n",
                  (unsigned long)total, (unsigned)(total - skip));
    uint32_t seen = 0;
    for (uint32_t k = 0; k < LOG_FILE_COUNT; k++) {
      char path[24];
      makeLogPath(order[k], path, sizeof(path));
      File f = LittleFS.open(path, "r");
      if (!f) continue;
      while (f.available()) {
        String line = f.readStringUntil('\n');
        if (seen++ < skip) {
          continue;
        }
        Serial.println(line);
      }
      f.close();
    }
    Serial.println("--- LOG END ---");
    return;
  }

  Serial.println("--- LOG START ---");
  for (uint32_t k = 0; k < LOG_FILE_COUNT; k++) {
    char path[24];
    makeLogPath(order[k], path, sizeof(path));
    File f = LittleFS.open(path, "r");
    if (!f) continue;
    while (f.available()) {
      String line = f.readStringUntil('\n');
      Serial.println(line);
    }
    f.close();
  }
  Serial.println("--- LOG END ---");
}

void logStoreDump() {
  if (!s_ok) {
    Serial.println("[LOG] storage unavailable");
    return;
  }
  dumpOrdered(false, 0);
}

void logStoreDumpTail(uint16_t lastN) {
  if (!s_ok) {
    Serial.println("[LOG] storage unavailable");
    return;
  }
  if (lastN == 0) {
    logStoreDump();
    return;
  }
  dumpOrdered(true, lastN);
}

void logStoreClear() {
  if (!s_ok) {
    Serial.println("[LOG] storage unavailable");
    return;
  }
  for (uint32_t i = 0; i < LOG_FILE_COUNT; i++) {
    char path[24];
    makeLogPath(i, path, sizeof(path));
    LittleFS.remove(path);
    s_lastWrite[i] = 0;
  }
  s_fileIdx = 0;
  s_fileBytes = 0;
  Serial.println("[LOG] cleared");
}
