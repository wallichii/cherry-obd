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
// BMS 各字段组独立累计（真实解码仅定稿组新鲜，未采到的组记录里保持0）
struct BmsAcc {
  bool soc, packV, cur, pwr, cell, temp, range, energy, v12, state;
  uint16_t socMin, socMax;
  uint16_t packVMin, packVMax;
  int16_t curMax;
  uint16_t pwrMax;
  uint16_t cellMin, cellMax, vdiffMax, cellCount;
  int16_t tempMin, tempMax, tempAvgMin, tempAvgMax;
  uint16_t rangeMin, rangeMax;
  uint16_t remainMin, remainMax;
  uint8_t v12Min, v12Max;
  uint8_t soh, probeCount;
  bool charging;
  // 周期能量积分（按 dt 累加）
  float chgKwh, drvKwh, chgAh;
  uint32_t chgMs;
};
static BmsAcc s_acc;
static uint32_t s_lastAccMs = 0;  // 上次积分/累计时刻，用于 dt

static bool bmsAccAny() {
  return s_acc.soc || s_acc.packV || s_acc.cur || s_acc.pwr || s_acc.cell || s_acc.temp ||
         s_acc.range || s_acc.energy || s_acc.v12 || s_acc.state;
}

static void resetAcc() {
  memset(&s_acc, 0, sizeof(s_acc));
}

// 首次采到某组时初始化极值，之后按需更新
template <typename T>
static void accMinMax(bool& seen, T& lo, T& hi, T v) {
  if (!seen) {
    lo = hi = v;
    seen = true;
    return;
  }
  if (v < lo) lo = v;
  if (v > hi) hi = v;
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

static uint16_t clampU16(float v) {
  if (v <= 0.0f) return 0;
  if (v >= 65535.0f) return 65535;
  return (uint16_t)v;
}

static void writeRecord(uint32_t now, const CanBusStats& cs) {
  uint32_t delta = cs.totalFrames - s_lastCanTotal;

  StatsRecord r;
  memset(&r, 0, sizeof(r));
  r.seq = s_nextSeq;
  r.uptimeS = now / 1000;
  r.bootId = s_bootId;
  // APP下发过时间才有绝对时间戳（断电丢失，重连重发）
  time_t nowT = time(nullptr);
  r.epoch = (nowT >= (time_t)TIME_VALID_EPOCH) ? (uint32_t)nowT : 0;
  if (delta > 0) {
    r.flags |= 2;
  }
  // MOCK演示数据标记（bit2），APP/导出可据此区分真假数据
  if (bleServiceMockEnabled()) {
    r.flags |= 4;
  }
  if (bmsAccAny()) {
    r.flags |= 1;
    r.socMin = s_acc.socMin;
    r.socMax = s_acc.socMax;
    r.packVMin = s_acc.packVMin;
    r.packVMax = s_acc.packVMax;
    r.curMax = s_acc.curMax;
    r.pwrMax = s_acc.pwrMax;
    r.cellMin = s_acc.cellMin;
    r.cellMax = s_acc.cellMax;
    r.vdiffMax = s_acc.vdiffMax;
    r.cellCount = s_acc.cellCount;
    r.tempMin = s_acc.tempMin;
    r.tempMax = s_acc.tempMax;
    r.tempAvgMin = s_acc.tempAvgMin;
    r.tempAvgMax = s_acc.tempAvgMax;
    r.rangeMin = s_acc.rangeMin;
    r.rangeMax = s_acc.rangeMax;
    r.remainMin = s_acc.remainMin;
    r.remainMax = s_acc.remainMax;
    r.v12Min = s_acc.v12Min;
    r.v12Max = s_acc.v12Max;
    r.soh = s_acc.soh;
    r.probeCount = s_acc.probeCount;
    r.chgKwh = clampU16(s_acc.chgKwh * 1000.0f + 0.5f);
    r.drvKwh = clampU16(s_acc.drvKwh * 1000.0f + 0.5f);
    r.chgAh = clampU16(s_acc.chgAh * 100.0f + 0.5f);
    uint32_t sec = s_acc.chgMs / 1000;
    r.chgSec = (uint16_t)(sec > 60 ? 60 : sec);
    if (s_acc.charging || s_acc.chgMs > 0) {
      r.flags2 |= 1;
    }
  }

  s_lastWriteMs = now;
  s_lastCanTotal = cs.totalFrames;
  resetAcc();

  // 整个周期无任何真实数据（无BMS/无CAN且非mock）不占存储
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
  s_lastAccMs = now;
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

  // CAN：本周期是否收到帧（帧率统计仍由 BLE can 消息实时上报）
  CanBusStats cs;
  frameRouterGetCanStats(&cs);

  // 积分步长：限制单次 dt，避免阻塞/卡顿后一次性补出巨额能量
  uint32_t dt = now - s_lastAccMs;
  s_lastAccMs = now;
  if (dt > 2000) {
    dt = 2000;
  }

  // BMS：区间极值（按字段组独立累计）
  const BmsData* d = bmsDataGet();
  if (d && d->valid && (now - d->updatedMs) < BMS_VALUE_EXPIRE_MS) {
    if (bmsFieldFresh(d, BF_SOC, now)) {
      float soc = (d->soc < 0) ? 0 : (d->soc > 100 ? 100 : d->soc);
      accMinMax(s_acc.soc, s_acc.socMin, s_acc.socMax, (uint16_t)(soc * 100.0f + 0.5f));
    }
    if (bmsFieldFresh(d, BF_PACKV, now)) {
      accMinMax(s_acc.packV, s_acc.packVMin, s_acc.packVMax, (uint16_t)(d->packV * 100.0f + 0.5f));
    }
    if (bmsFieldFresh(d, BF_CUR, now)) {
      int16_t v = (int16_t)(d->cur * 10.0f + (d->cur >= 0 ? 0.5f : -0.5f));
      if (!s_acc.cur || v > s_acc.curMax) {
        s_acc.curMax = v;
        s_acc.cur = true;
      }
    }
    if (bmsFieldFresh(d, BF_PWR, now)) {
      uint16_t v = (uint16_t)(d->powerKw * 100.0f + 0.5f);
      if (!s_acc.pwr || v > s_acc.pwrMax) {
        s_acc.pwrMax = v;
        s_acc.pwr = true;
      }
    }
    if (bmsFieldFresh(d, BF_CELL, now)) {
      uint16_t vmin = (uint16_t)d->vminMv;
      uint16_t vmax = (uint16_t)d->vmaxMv;
      uint16_t vdiff = (uint16_t)d->vdiffMv;
      if (!s_acc.cell) {
        s_acc.cellMin = vmin;
        s_acc.cellMax = vmax;
        s_acc.vdiffMax = vdiff;
        s_acc.cell = true;
      } else {
        if (vmin < s_acc.cellMin) s_acc.cellMin = vmin;
        if (vmax > s_acc.cellMax) s_acc.cellMax = vmax;
        if (vdiff > s_acc.vdiffMax) s_acc.vdiffMax = vdiff;
      }
      s_acc.cellCount = (uint8_t)d->cellCount;
    }
    if (bmsFieldFresh(d, BF_TEMP, now)) {
      int16_t tMin = (int16_t)(d->tmin * 10.0f);
      int16_t tMax = (int16_t)(d->tmax * 10.0f);
      int16_t tAvg = (int16_t)(d->tavg * 10.0f);
      if (!s_acc.temp) {
        s_acc.tempMin = tMin;
        s_acc.tempMax = tMax;
        s_acc.tempAvgMin = tAvg;
        s_acc.tempAvgMax = tAvg;
        s_acc.temp = true;
      } else {
        if (tMin < s_acc.tempMin) s_acc.tempMin = tMin;
        if (tMax > s_acc.tempMax) s_acc.tempMax = tMax;
        if (tAvg < s_acc.tempAvgMin) s_acc.tempAvgMin = tAvg;
        if (tAvg > s_acc.tempAvgMax) s_acc.tempAvgMax = tAvg;
      }
      s_acc.probeCount = d->tempProbes;
    }
    if (bmsFieldFresh(d, BF_RANGE, now)) {
      accMinMax(s_acc.range, s_acc.rangeMin, s_acc.rangeMax, (uint16_t)(d->rangeKm * 10.0f + 0.5f));
    }
    if (bmsFieldFresh(d, BF_ENERGY, now)) {
      accMinMax(s_acc.energy, s_acc.remainMin, s_acc.remainMax,
                (uint16_t)(d->remainKwh * 10.0f + 0.5f));
    }
    if (bmsFieldFresh(d, BF_SOH, now)) {
      s_acc.soh = (uint8_t)(d->soh + 0.5f);
    }
    if (bmsFieldFresh(d, BF_V12, now)) {
      accMinMax(s_acc.v12, s_acc.v12Min, s_acc.v12Max, (uint8_t)(d->v12 * 10.0f + 0.5f));
    }
    if (bmsFieldFresh(d, BF_STATE, now)) {
      s_acc.state = true;
      if (strcmp(d->state, "CHARGING") == 0) {
        s_acc.charging = true;
      }
    }
    // 能量积分：充电能量/安时 = 总压×充电电流×dt；驱动能量 = 0x403 功率×dt
    bool chargingNow = bmsFieldFresh(d, BF_STATE, now) && strcmp(d->state, "CHARGING") == 0;
    if (chargingNow && dt > 0) {
      s_acc.chgMs += dt;
      // 0x473 充电电流帧间隔较长（实测可达 30s+），充电期间沿用最近一次有效电流，避免判鲜窗口造成漏积分
      if (bmsFieldFresh(d, BF_PACKV, now) && d->cur > 0) {
        float w = d->packV * d->cur;
        s_acc.chgKwh += w * (float)dt / 3.6e9f;  // W·ms → kWh
        s_acc.chgAh += d->cur * (float)dt / 3.6e6f;  // A·ms → Ah
      }
    }
    if (!chargingNow && dt > 0 && bmsFieldFresh(d, BF_PWR, now) && d->powerKw > 0) {
      s_acc.drvKwh += d->powerKw * (float)dt / 3.6e6f;  // kW·ms → kWh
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
