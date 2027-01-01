#include <Arduino.h>
#include <LittleFS.h>
#include <Preferences.h>
#include <string.h>
#include <time.h>
#include "stats_store.h"
#include "frame_router.h"
#include "can_bus.h"
#include "bms_data.h"
#include "ble_service.h"
#include "log_store.h"

// 分段文件布局：每文件512条×64B=32KB，最多36个≈1.13MB（分区1.375MB留元数据余量）
#define REC_SIZE 64
#define RECS_PER_FILE 512
#define STATS_MAX_FILES 36
#define DAT_FMT "/st%04lu.dat"
#define DAT_NAME_LEN 10  // "st0000.dat"

static bool s_ready = false;
static uint16_t s_bootId = 0;
static uint32_t s_nextSeq = 1;
static uint32_t s_fileIdx = 0;    // 当前写入文件序号
static uint32_t s_fileRecs = 0;   // 当前文件已写记录数（用于撕裂写覆盖恢复）
static uint32_t s_totalRecs = 0;
static uint32_t s_lastWriteMs = 0;
static uint32_t s_lastCanTotal = 0;

// ===== 常驻文件索引表（init/rotate/append 维护，同步零IO）=====
struct FileEntry {
  uint32_t idx;
  uint16_t recs;
};
static FileEntry s_index[STATS_MAX_FILES + 4];
static uint8_t s_indexN = 0;

// ===== 区间累计器（每loop轮询，到周期取极值落盘后复位）=====
static uint16_t s_fpsMax = 0;
static bool s_accBms = false;
// BMS各字段组独立累计（真实解码仅定稿组新鲜，未采到的组记录里保持0）
static bool s_accSoc = false, s_accPackV = false, s_accCell = false, s_accTemp = false;
static uint8_t s_accSocMin = 0, s_accSocMax = 0;
static uint16_t s_accPackVMin = 0, s_accPackVMax = 0;
static uint16_t s_accCellMin = 0, s_accCellMax = 0, s_accCellCount = 0;
static int16_t s_accTempMin = 0, s_accTempMax = 0;
static bool s_obdSeenRpm = false, s_obdSeenSpd = false, s_obdSeenCool = false, s_obdSeenVolt = false;
static uint16_t s_accRpmMax = 0, s_accSpdMax = 0, s_accVoltMin = 0;
static int8_t s_accCoolMax = 0;

static void resetAcc() {
  s_fpsMax = 0;
  s_accBms = false;
  s_accSoc = s_accPackV = s_accCell = s_accTemp = false;
  s_obdSeenRpm = s_obdSeenSpd = s_obdSeenCool = s_obdSeenVolt = false;
}

// ===== 文件辅助 =====

static void makePath(uint32_t idx, char* out, size_t size) {
  snprintf(out, size, DAT_FMT, (unsigned long)idx);
}

// 列出 stNNNN.dat 文件序号（升序），返回数量
static int scanFiles(uint32_t* out, int max) {
  int n = 0;
  File root = LittleFS.open("/");
  if (!root) {
    return 0;
  }
  File e = root.openNextFile();
  while (e && n < max) {
    const char* nm = e.name();
    const char* base = strrchr(nm, '/');
    base = base ? base + 1 : nm;
    if (strlen(base) == DAT_NAME_LEN && strncmp(base, "st", 2) == 0 &&
        strcmp(base + 6, ".dat") == 0) {
      uint32_t idx = 0;
      bool digits = true;
      for (int k = 2; k < 6; k++) {
        if (base[k] < '0' || base[k] > '9') {
          digits = false;
          break;
        }
        idx = idx * 10 + (uint32_t)(base[k] - '0');
      }
      if (digits) {
        // 插入排序保持升序
        int j = n;
        while (j > 0 && out[j - 1] > idx) {
          out[j] = out[j - 1];
          j--;
        }
        out[j] = idx;
        n++;
      }
    }
    e = root.openNextFile();
  }
  root.close();
  return n;
}

static bool readRecordAt(const char* path, uint32_t recIdx, StatsRecord* out) {
  File f = LittleFS.open(path, "r");
  if (!f) {
    return false;
  }
  bool ok = f.seek(recIdx * REC_SIZE, SeekSet) && f.read((uint8_t*)out, REC_SIZE) == REC_SIZE;
  f.close();
  return ok;
}

// ===== 同步迭代器 =====

struct HistSync {
  bool active;
  uint32_t fileIdx[STATS_MAX_FILES + 4];
  uint16_t fileRecs[STATS_MAX_FILES + 4];
  uint8_t fileCount;
  uint8_t curFile;
  uint32_t curRec;    // 当前文件内已读到的记录下标
  uint32_t fileBase;  // 当前文件首记录的全局下标
  uint16_t sendRem;
  File f;
};
static HistSync s_sync;

void statsStoreSyncCancel() {
  if (s_sync.f) {
    s_sync.f.close();
  }
  s_sync.active = false;
  s_sync.sendRem = 0;
}

// ===== 写入与轮转 =====

static void rotate() {
  if (s_sync.active) {
    // 最旧文件可能即将被删，取消本次同步（APP超时后会重试）
    statsStoreSyncCancel();
  }
  // 达到文件上限时删除最旧文件，同步维护索引表与总量
  if (s_indexN >= STATS_MAX_FILES) {
    char path[24];
    makePath(s_index[0].idx, path, sizeof(path));
    if (LittleFS.remove(path)) {
      s_totalRecs -= s_index[0].recs;
      for (uint8_t i = 1; i < s_indexN; i++) {
        s_index[i - 1] = s_index[i];
      }
      s_indexN--;
    } else {
      Serial.println("[STATS] rotate: remove oldest failed");
    }
  }
  s_fileIdx++;
  s_fileRecs = 0;
  s_index[s_indexN].idx = s_fileIdx;
  s_index[s_indexN].recs = 0;
  s_indexN++;
}

static bool appendRecord(const StatsRecord* r) {
  if (s_fileRecs >= RECS_PER_FILE) {
    rotate();
  }
  char path[24];
  makePath(s_fileIdx, path, sizeof(path));
  File f = LittleFS.open(path, "r+");
  if (!f) {
    f = LittleFS.open(path, "w");
  }
  if (!f) {
    Serial.println("[STATS] open for write failed");
    return false;
  }
  // 定位到第s_fileRecs条：覆盖可能的撕裂尾部，保证64字节对齐
  bool ok = f.seek(s_fileRecs * REC_SIZE, SeekSet) && f.write((const uint8_t*)r, REC_SIZE) == REC_SIZE;
  f.close();
  if (ok) {
    s_fileRecs++;
    s_totalRecs++;
    // 同步索引表当前文件记录数
    if (s_indexN > 0 && s_index[s_indexN - 1].idx == s_fileIdx) {
      s_index[s_indexN - 1].recs = (uint16_t)s_fileRecs;
    }
  }
  return ok;
}

// ===== 周期落盘 =====

static void writeRecord(uint32_t now, const CanBusStats& cs) {
  uint32_t elapsedMs = now - s_lastWriteMs;
  uint32_t delta = cs.totalFrames - s_lastCanTotal;

  StatsRecord r;
  memset(&r, 0, sizeof(r));
  r.seq = s_nextSeq;
  r.uptimeS = now / 1000;
  r.bootId = s_bootId;
  // APP下发过时间才有绝对时间戳（断电丢失，重连重发）
  time_t nowT = time(nullptr);
  r.epoch = (nowT >= (time_t)TIME_VALID_EPOCH) ? (uint32_t)nowT : 0;
  r.canTotal = cs.totalFrames;
  r.canFpsMax = s_fpsMax;
  r.canFpsAvg =
      (elapsedMs >= 1000 && delta > 0)
          ? (uint16_t)((delta * 1000 / elapsedMs > 65535) ? 65535 : delta * 1000 / elapsedMs)
          : 0;
  r.canIds = cs.uniqueIds;
  r.canExt = cs.extFrames;
  twai_status_info_t info;
  if (canBusGetStatusInfo(&info)) {
    r.canRec = (uint16_t)info.rx_error_counter;
    r.canTec = (uint16_t)info.tx_error_counter;
  }
  if (delta > 0) {
    r.flags |= 4;
  }
  // MOCK演示数据标记（bit3），APP/导出可据此区分真假数据
  if (bleServiceMockEnabled()) {
    r.flags |= 8;
  }
  if (s_accBms) {
    r.flags |= 1;
    if (s_accSoc) {
      r.socMin = s_accSocMin;
      r.socMax = s_accSocMax;
    }
    if (s_accPackV) {
      r.packVMin = s_accPackVMin;
      r.packVMax = s_accPackVMax;
    }
    if (s_accCell) {
      r.cellMin = s_accCellMin;
      r.cellMax = s_accCellMax;
      r.cellCount = s_accCellCount;
    }
    if (s_accTemp) {
      r.tempMin = s_accTempMin;
      r.tempMax = s_accTempMax;
    }
  }
  if (s_obdSeenRpm || s_obdSeenSpd || s_obdSeenCool || s_obdSeenVolt) {
    r.flags |= 2;
    r.obdRpmMax = s_obdSeenRpm ? s_accRpmMax : 0;
    r.obdSpdMax = s_obdSeenSpd ? s_accSpdMax : 0;
    r.obdCoolMax = s_obdSeenCool ? s_accCoolMax : 0;
    r.obdVoltMin = s_obdSeenVolt ? s_accVoltMin : 0;
  }

  s_lastWriteMs = now;
  s_lastCanTotal = cs.totalFrames;
  resetAcc();

  // 整个周期无任何真实数据（停车/无总线，仅mock标记不算）不占存储
  if ((r.flags & 0x7) == 0) {
    return;
  }
  if (appendRecord(&r)) {
    s_nextSeq++;
    Serial.printf("[STATS] rec seq=%lu flags=0x%X total=%lu\n", (unsigned long)r.seq,
                  (unsigned)r.flags, (unsigned long)s_totalRecs);
  }
}

// ===== 对外接口 =====

void statsStoreInit() {
  // 不自动格式化：挂载失败时最多格式化3次（NVS计数），避免损坏时静默清空全部历史
  bool mounted = LittleFS.begin(false);
  bool formattedNow = false;
  Preferences prefs;
  bool prefsOk = prefs.begin("cherry", false);
  if (!mounted) {
    uint32_t fmtCount = prefsOk ? prefs.getUInt("fsfmt", 0) : 0;
    if (fmtCount < 3) {
      Serial.println("[STATS] mount failed, formatting filesystem (history will be wiped)");
      LittleFS.format();
      mounted = LittleFS.begin(false);
      if (mounted && prefsOk) {
        prefs.putUInt("fsfmt", fmtCount + 1);
        formattedNow = true;
      }
    }
  }
  if (!mounted) {
    Serial.println("[STATS] LittleFS unavailable, storage disabled");
    logStorePrintf("SYS", "storage disabled (mount+format failed)");
    s_ready = false;
    if (prefsOk) {
      prefs.end();
    }
    return;
  }

  if (prefsOk) {
    s_bootId = (uint16_t)(prefs.getUInt("boot", 0) + 1);
    prefs.putUInt("boot", s_bootId);
    prefs.putUInt("fsfmt", 0);  // 挂载成功清零格式化计数
    prefs.end();
  } else {
    Serial.println("[STATS] NVS open failed, bootId=0");
    s_bootId = 0;
  }

  // 扫描构建常驻文件索引表：后续轮转/统计/同步均零IO
  uint32_t idx[STATS_MAX_FILES + 4];
  int n = scanFiles(idx, STATS_MAX_FILES + 4);
  s_indexN = 0;
  s_totalRecs = 0;
  for (int i = 0; i < n; i++) {
    char path[24];
    makePath(idx[i], path, sizeof(path));
    File f = LittleFS.open(path, "r");
    uint32_t recs = f ? f.size() / REC_SIZE : 0;
    if (f) {
      f.close();
    }
    if (s_indexN < STATS_MAX_FILES + 4) {
      s_index[s_indexN].idx = idx[i];
      s_index[s_indexN].recs = (uint16_t)recs;
      s_indexN++;
    }
    s_totalRecs += recs;
  }
  // 异常存量超上限：裁掉最旧
  while (s_indexN > STATS_MAX_FILES) {
    char path[24];
    makePath(s_index[0].idx, path, sizeof(path));
    if (!LittleFS.remove(path)) {
      break;
    }
    s_totalRecs -= s_index[0].recs;
    for (uint8_t i = 1; i < s_indexN; i++) {
      s_index[i - 1] = s_index[i];
    }
    s_indexN--;
  }

  if (s_indexN > 0) {
    s_fileIdx = s_index[s_indexN - 1].idx;
    s_fileRecs = s_index[s_indexN - 1].recs;
    // 恢复序号：读当前文件最后一条完整记录
    char path[24];
    makePath(s_fileIdx, path, sizeof(path));
    StatsRecord last;
    if (s_fileRecs > 0 && readRecordAt(path, s_fileRecs - 1, &last) && last.seq > 0) {
      s_nextSeq = last.seq + 1;
    }
  } else {
    s_fileIdx = 0;
    s_fileRecs = 0;
    s_nextSeq = 1;
  }

  uint32_t now = millis();
  s_lastWriteMs = now;
  s_lastCanTotal = 0;
  resetAcc();
  s_ready = true;
  Serial.printf("[STATS] mounted boot=%u files=%d recs=%lu nextSeq=%lu interval=%u ms\n",
                s_bootId, (int)s_indexN, (unsigned long)s_totalRecs, (unsigned long)s_nextSeq,
                (unsigned)STATS_INTERVAL_MS);
  logStorePrintf("SYS", "storage mounted boot=%u files=%d recs=%lu%s",
                 s_bootId, (int)s_indexN, (unsigned long)s_totalRecs,
                 formattedNow ? " [FORMATTED history wiped]" : "");
}

uint16_t statsStoreGetBootId() {
  return s_bootId;
}

void statsStoreTick(uint32_t now) {
  if (!s_ready) {
    return;
  }

  // CAN：窗口帧率峰值（frameRouterGetCanStats 内部按1s窗口刷新）
  CanBusStats cs;
  frameRouterGetCanStats(&cs);
  if (cs.fps > s_fpsMax) {
    s_fpsMax = (uint16_t)((cs.fps > 65535) ? 65535 : cs.fps);
  }

  // BMS：区间极值（按字段组独立累计）
  const BmsData* d = bmsDataGet();
  if (d && d->valid && (now - d->updatedMs) < BMS_VALUE_EXPIRE_MS) {
    if (bmsFieldFresh(d, BF_SOC, now)) {
      uint8_t v = (uint8_t)((d->soc < 0) ? 0 : (d->soc > 100 ? 100 : d->soc + 0.5f));
      if (!s_accSoc) {
        s_accSocMin = s_accSocMax = v;
        s_accSoc = true;
      } else {
        if (v < s_accSocMin) s_accSocMin = v;
        if (v > s_accSocMax) s_accSocMax = v;
      }
      s_accBms = true;
    }
    if (bmsFieldFresh(d, BF_PACKV, now)) {
      uint16_t v = (uint16_t)(d->packV * 100.0f + 0.5f);
      if (!s_accPackV) {
        s_accPackVMin = s_accPackVMax = v;
        s_accPackV = true;
      } else {
        if (v < s_accPackVMin) s_accPackVMin = v;
        if (v > s_accPackVMax) s_accPackVMax = v;
      }
      s_accBms = true;
    }
    if (bmsFieldFresh(d, BF_CELL, now)) {
      if (!s_accCell) {
        s_accCellMin = s_accCellMax = d->vminMv;
        s_accCell = true;
      } else {
        if (d->vminMv < s_accCellMin) s_accCellMin = d->vminMv;
        if (d->vmaxMv > s_accCellMax) s_accCellMax = d->vmaxMv;
      }
      s_accCellCount = d->cellCount;
      s_accBms = true;
    }
    if (bmsFieldFresh(d, BF_TEMP, now)) {
      int16_t tMin = (int16_t)(d->tmin * 10.0f);
      int16_t tMax = (int16_t)(d->tmax * 10.0f);
      if (!s_accTemp) {
        s_accTempMin = tMin;
        s_accTempMax = tMax;
        s_accTemp = true;
      } else {
        if (tMin < s_accTempMin) s_accTempMin = tMin;
        if (tMax > s_accTempMax) s_accTempMax = tMax;
      }
      s_accBms = true;
    }
  }

  // OBD：区间极值
  ObdValues ov;
  if (bleServiceGetObd(&ov)) {
    if (ov.rpmOk) {
      uint16_t v = (uint16_t)(ov.rpm + 0.5f);
      if (!s_obdSeenRpm || v > s_accRpmMax) s_accRpmMax = v;
      s_obdSeenRpm = true;
    }
    if (ov.spdOk) {
      if (!s_obdSeenSpd || ov.spd > s_accSpdMax) s_accSpdMax = ov.spd;
      s_obdSeenSpd = true;
    }
    if (ov.coolOk) {
      if (!s_obdSeenCool || ov.cool > s_accCoolMax) s_accCoolMax = (int8_t)ov.cool;
      s_obdSeenCool = true;
    }
    if (ov.voltOk) {
      uint16_t v = (uint16_t)(ov.volt * 1000.0f + 0.5f);
      if (!s_obdSeenVolt || v < s_accVoltMin) s_accVoltMin = v;
      s_obdSeenVolt = true;
    }
  }

  if (now - s_lastWriteMs >= STATS_INTERVAL_MS) {
    writeRecord(now, cs);
  }
}

bool statsStoreBeginSync(uint32_t fromSeq, uint16_t maxCount, uint16_t* outSendCount,
                         uint32_t* outTotal, uint32_t* outLastSeq) {
  if (outSendCount) *outSendCount = 0;
  statsStoreSyncCancel();
  if (!s_ready) {
    if (outTotal) *outTotal = 0;
    if (outLastSeq) *outLastSeq = 0;
    return false;
  }

  // 用常驻索引表定位（无文件系统扫描，仅读最旧文件首条记录取基准序号）
  int n = s_indexN;
  uint32_t total = s_totalRecs;
  if (outTotal) *outTotal = total;
  if (outLastSeq) *outLastSeq = (s_nextSeq > 0) ? s_nextSeq - 1 : 0;
  if (n == 0 || total == 0) {
    return true;
  }

  // 最旧文件第一条记录的序号：记录间序号连续，全局下标 = seq - firstSeq
  StatsRecord first;
  char path0[24];
  makePath(s_index[0].idx, path0, sizeof(path0));
  if (!readRecordAt(path0, 0, &first)) {
    return true;
  }
  uint32_t firstSeq = first.seq;

  uint32_t indexFrom = (fromSeq >= firstSeq) ? (fromSeq - firstSeq + 1) : 0;
  if (indexFrom > total) {
    indexFrom = total;
  }
  uint32_t newCount = total - indexFrom;
  uint32_t skip = indexFrom;
  uint16_t send = (uint16_t)((newCount > maxCount) ? maxCount : newCount);
  if (newCount > maxCount) {
    // 超出上限时只发最新的 maxCount 条（旧→新顺序）
    skip += (newCount - maxCount);
  }

  // 定位 skip 到具体文件（索引表）
  uint32_t base = 0;
  int fi = 0;
  while (fi < n && skip >= base + s_index[fi].recs) {
    base += s_index[fi].recs;
    fi++;
  }
  if (fi >= n || send == 0) {
    return true;
  }

  memset(&s_sync, 0, sizeof(s_sync));
  s_sync.fileCount = (uint8_t)n;
  for (int i = 0; i < n; i++) {
    s_sync.fileIdx[i] = s_index[i].idx;
    s_sync.fileRecs[i] = s_index[i].recs;
  }
  s_sync.curFile = (uint8_t)fi;
  s_sync.curRec = skip - base;
  s_sync.fileBase = base;
  s_sync.sendRem = send;
  s_sync.active = true;
  if (outSendCount) {
    *outSendCount = send;
  }
  return true;
}

bool statsStoreSyncNext(StatsRecord* out) {
  if (!s_sync.active || s_sync.sendRem == 0 || !out) {
    return false;
  }
  for (;;) {
    if (!s_sync.f) {
      char path[24];
      makePath(s_sync.fileIdx[s_sync.curFile], path, sizeof(path));
      s_sync.f = LittleFS.open(path, "r");
      if (!s_sync.f) {
        statsStoreSyncCancel();
        return false;
      }
    }
    if (s_sync.curRec >= s_sync.fileRecs[s_sync.curFile]) {
      // 当前文件读完，切下一个
      uint32_t nextBase = s_sync.fileBase + s_sync.fileRecs[s_sync.curFile];
      s_sync.f.close();
      s_sync.curFile++;
      s_sync.curRec = 0;
      s_sync.fileBase = nextBase;
      if (s_sync.curFile >= s_sync.fileCount) {
        statsStoreSyncCancel();
        return false;
      }
      continue;
    }
    if (!s_sync.f.seek(s_sync.curRec * REC_SIZE, SeekSet) ||
        s_sync.f.read((uint8_t*)out, REC_SIZE) != REC_SIZE) {
      statsStoreSyncCancel();
      return false;
    }
    s_sync.curRec++;
    s_sync.sendRem--;
    return true;
  }
}
