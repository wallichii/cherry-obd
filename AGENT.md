# AGENT.md — AI 开发代理指南

本文件供 AI 编码代理快速理解 Cherry OBD 仓库并安全地修改代码。人类开发者也可参考。**改动前先读本文件的「不变量」与「常见任务」两节。**

## 1. 项目定位

奇瑞小蚂蚁（纯电）BMS 数据链路：**SN65HVD230 → ESP32(TWAI/CAN) → BLE GATT → 微信小程序**。固件目标最终量产到 ESP32-WROOM（520KB RAM），当前开发板为 ESP32-S3。**非量产阶段、无后端**：所有数据本地闭环，云能力仅为小程序直传对象存储。全链路仅保留 BMS 数据（协议 2.0 起已移除 OBD2 PID 轮询与 OBD 字段）。

三端职责：
- **固件 `obd-reader/`**：CAN 采集、BMS 车型适配器解码（数据生成）、统计/日志落盘、BLE 服务与鉴权（展示/传输）
- **小程序 `wechat-miniprogram/`**：连接管理、数据层 `bms-model.js`（数值模型/分析）+ 展示层 `bms-view.js`（文案/样式）、历史同步、导入导出、OSS 直传
- **调试台 `debug/`**：Web Serial 串口工具（查看台/嗅探/绑定码/日志），纯静态页

## 2. 构建与验证命令

```bash
# —— 固件编译（必须带环境变量，本机 arduino-cli 数据目录如下）——
export ARDUINO_DIRECTORIES_DATA=/Users/van_lock/.local/share/arduino15 \
  ARDUINO_DIRECTORIES_DOWNLOADS=/Users/van_lock/.local/share/arduino15/staging \
  ARDUINO_DIRECTORIES_USER=/Users/van_lock/.local/share/Arduino
arduino-cli compile --fqbn esp32:esp32:esp32s3 ./obd-reader
# 成功基线参考：Flash ≈ 700KB、静态 RAM ≈ 30KB（core 4.0.0 自带 libraries/BLE）

# 烧录（需板子进入下载模式：按住 BOOT 短按 RST；端口名会变化）
arduino-cli upload -p /dev/cu.usbmodemXXXX --fqbn esp32:esp32:esp32s3 ./obd-reader

# —— 小程序 JS ——
# 语法检查（无 node，用 bun）
bun build --target=browser --outdir=/tmp/chk <file.js>
# 测试（已入库，见 §8）
bun tests/run.js        # 运行 tests/ 下全部 test_*.js
bun tests/test_v2.js    # 运行单个测试
```

无 lint/pre-commit/CI。**每次改固件必须编译通过后再汇报；改小程序 JS 必须过语法检查 + 相关测试。**

## 3. 文件地图

### 固件 `obd-reader/`

| 文件 | 职责 | 修改频率高的位置 |
|---|---|---|
| `config.h` | 全部常量、版本宏（`FW_VERSION_*`/`PROTO_VERSION_*`）、车型适配器选择（`BMS_ADAPTER_ID`）、采样/超时/分包参数 | 切换车型/调周期/升版本 |
| `obd-reader.ino` | setup/loop：CAN 帧路由泵、BLE 服务、统计采样、CAN 诊断 | 加主循环任务 |
| `can_bus.h/.cpp` | TWAI 驱动安装/收发、bus-off 退避恢复（2s→10s） | 引脚/波特率在 config.h |
| `frame_router.h/.cpp` | 所有收到的 CAN 帧统一入口 `frameRouterPump/Frame`：BMS 适配器缓存（`bmsDataOnFrame`）→ 串口打印（默认 40帧/s 限流，`raw <fps>` 运行时调整、`diag` 放行 0x700~0x7FF 诊断帧）→ sniff 转发 → 统计计数（fps/总帧/唯一ID/REC/TEC） | 加帧级过滤/统计 |
| `uds_client.h/.cpp` | 串口 `uds` 命令：按物理地址发 UDS 请求，ISO-TP 单帧/多帧（自动回 FlowControl），支持 `scan` 批量读 DID；等待期间自行 `canReceive` 并顺带 `bleServiceLoop()` | 加服务/DID 扫描策略 |
| `ble_service.h/.cpp` | GATT 服务、LESC 配对（绑定码 passkey）、命令队列（FreeRTOS）、JSON 收发、1Hz 心跳/BMS 快照、hist 三组同步泵、MTU 校验、notify 发送任务 | **协议改动主战场** |
| `stats_store.h/.cpp` | 64B 统计记录（BMS 极值）、LittleFS 分段轮转、常驻文件索引表、撕裂写恢复、NVS bootId、`BeginSync/SyncNext` 同步游标 | 记录布局/采样逻辑 |
| `log_store.h/.cpp` | 事件日志 4×32KB 循环、`logStorePrintf`、串口 dump/clear | 加日志点 |
| `bms_data.h/.cpp` | **数据门面**：`BmsData` 结构（106 串/28 温）+ `fieldMs[BF_*]` 判鲜、Mock 生成、适配器注册表与调度（`bmsDataOnFrame/Tick` 转发当前适配器） | 加车型注册、Mock 调整 |
| `bms_adapter.h` | **车型适配器接口**：`BmsAdapter{id,name,init,reset,onFrame,decode}`，`bmsAdapterGet/Default` | 接口契约 |
| `bms_adapter_chery_ant.cpp` | 小蚂蚁定稿字段解码：0x450 总压+12V(b0×0.1)+辅机电流(b1)、0x300 车速(b0-1×0.1，用于电耗)、0x403 整车状态/续航/瞬时功率、0x314 真实SOC(b4-5×0.01 两位小数)、0x469 充电标志(b6=0x40)、0x473 充电电流、0x46A 总电量/SOH(b3)、0x541~0x558+0x561~0x563 单体电压（106 串）、0x559~0x55C 温度（28 路 −40）；`decode` 计算瞬时电耗 `(驱动W + 12×0x450b1)/车速/10`（停车按总kW）；`meta` 标注直接/计算字段与公式 | 字段依据 `docs/captures/README.md` |
| `bms_adapter_generic.cpp` | 新车型适配器空模板（全字段无效） | 新车型接入复制起点 |
| `device_identity.h/.cpp` | MAC→设备名/6位绑定码（`bindCodeFromMac`，splitmix 混合）、串口单行命令（id/unpair/mock/status/log/can/diag/uds/raw） | 加串口命令 |

### 小程序 `wechat-miniprogram/`

| 文件 | 职责 |
|---|---|
| `utils/ble.js` | BLE 单例：扫描过滤（`CherryOBD` 前缀）、连接/MTU/订阅、鉴权等待重试、断线退避重连（1/2/4s×3）、命令写入（20B 分片+`\n`）、快照解析、**历史同步状态机**（g0/g1/g2 合并、水位/缺口/超时/续传）、本地持久化、事件总线 |
| `utils/protocol.js` | UUID 常量、命令构造（`buildHistCmd/buildTimeCmd/...`）、消息解析（`applySnapshot` 合并 m/bs/c/tp/can）、`FL` 标志位、`PROTO_VERSION` 与兼容判断 |
| `utils/bms-model.js` | **数据层（纯数据无文案）**：`buildModel(snap)` 输出归一化数值模型（SOC 钳制/分档、充电与状态判定、单体/温度/CAN）；`summarizeHistory(records)` 输出历史摘要（极值、能量积分汇总、压差-SOC 10 档分箱、充电会话切分） |
| `utils/bms-view.js` | **展示层**：`formatSnapshot(snap)` 调 bms-model 产出展示 key（SOC 水位/波浪样式、分档 class、状态中文 `stateLabel`、满电无小数、计算字段 `calc/formulas`）；`formatHistory(records)` 历史/压差/充电会话展示字段；`describeLink/relTime/fmtUptime/buildCells/buildTemps/FL/signalLevel` |
| `utils/oss.js` | 5 家云签名分发（aliyun/baidu=V1、tencent=q-sign、huawei/s3=V4）+ 纯 JS SHA1/SHA256/HMAC + 配置 + 上传/列表/下载 |
| `utils/export.js` | 自定义备份 `.cob` 生成/解析（JSON：format/version/records 原始整数，仅本小程序使用，无损往返） |
| `behaviors/conn-bar.js` | 连接状态条 behavior：订阅 ble 事件、1s 倒计时、跳设备页；页面只写 `applySnapshot` |
| `pages/vehicle` | **总览 tab**：实时概览（SOC 水位环/状态/关键指标）+ 4 列快捷指标 + 吸顶报告切换栏（统计报告/压差-SOC/充电会话，白底胶囊轨道+图标，支持点击与左右滑动切换，内容切换带淡入动画；压差/会话无数据时卡片 `empty-fill` 撑满剩余高度）；导入导出已移至我的页 |
| `pages/battery` | **明细 tab**：分块展示（电池信息、106 串单体电压、28 路温度、CAN 状态），不做瀑布流；每个分块标题可点击收起/展开（`openInfo/openCells/openTemps/openCan`） |
| `pages/mine` | **我的 tab**：顶部头像昵称卡片（`chooseAvatar` + `input type=nickname`，本机 storage `cherry_profile` 保存、头像存 `USER_DATA_PATH`）；5 行同款菜单：设备、云存储配置、导出备份（`.cob 自定义格式 · 仅本小程序可读`）、导入备份（仅支持 `.cob`）、上传云端；卡片下方底部协议说明；自动上传逻辑在 `app.js` 监听 stats 事件触发 |
| `pages/device` | 子页：扫描列表、连接/断开、配对提示（按钮统一 68rpx 高/26rpx 字） |
| `pages/settings` | 子页：云存储配置表单（provider/endpoint/bucket/ak/sk/region/pathStyle/prefix/自动上传）；保存/清除按钮统一 68rpx 高/26rpx 字 |

### 调试台 `debug/`
`index.html`（实时 CAN 原始帧 + 系统日志）、`bms.html`（嗅探统计 + 定稿字段解码面板）、`bind.html`（绑定码/标签打印）、`log.html`（日志拉取/过滤/下载）；公共 `serial.js`（`CherrySerial.openPort(onText, onDisconnect)` → `{write, close}`）、`style.css`。

## 4. BLE 协议规范（协议版本 2.2.0）

### GATT

- Service `a1b20001-c3d4-4e5f-8a6b-7c8d9e0f1a2b`
- Cmd `a1b20002-…` Write/WriteNR，权限 **WriteAuthenticated**（配对后可写）
- Data `a1b20003-…` Notify，权限需授权后才有数据
- Status `a1b20004-…` Read+Notify，权限 **ReadAuthenticated**
- 设备名 `CherryOBD-XXXX`（BLE MAC 后 4 位 hex）；绑定码 = `bindCodeFromMac(mac)` 6 位十进制，同时是 LESC 静态 Passkey

### 消息方向：设备 → 小程序（Data/Status 特征，JSON 文本）

| `t` | 内容 | 说明 |
|---|---|---|
| `hello` | `{proto,fw,name,boot}` | Status 特征，连接/订阅后推送；`proto` 为 `x.y.z` 字符串 |
| `m` | `{ms}` | 1Hz 心跳快照（仅设备运行毫秒，小程序用作刷新触发与墙钟锚点），**每周期最后发** |
| `bs` | BMS 汇总分 3 组 `{t:"bs",g:0/1/2,d:{...}}` | g0 电量/电压/电流/功率（soc,remain,total,pack_v,bus_v,sum_v,cur,pwr,pack_pwr）；g1 健康/续航/里程/单体与温度汇总（soh,range,trip,vmax,vmin,vdiff,tmax,tmin,tavg）；g2 数量/12V/状态/电耗（cells,cells_total,probes,v12,state,sleep,cons）；每周期只推新鲜字段组（缺省键小程序显示--）；过期时发 `{t:"bs",clear:1}` 清空 |
| `c` | 单体分片 `{t:"c",o:偏移,v:[...]}` | 28 节/包，106 节共 4 包（`BLE_BMS_CELL_CHUNK`） |
| `tp` | 温度分片 `{t:"tp",o:偏移,v:[...]}` | 14 路/包，28 路共 2 包（`BLE_BMS_TEMP_CHUNK`），v 按探头号对齐，`null`=无效 |
| `can` | `{mode,state,fps,total,ids,rec,tec,ext,last,uptime}` | CAN 状态，1Hz |
| `meta` | `{d:{key:"r"\|"c:公式"}}` | 字段来源标注（协议 2.1）：`r`=直接采集，`c:公式`=计算字段及公式；订阅后由当前车型适配器 `BmsAdapter.meta` 分 5 段（每段 <180B）下发，小程序合并进 `snapshot.meta`，计算字段显示「算」标签，点击弹窗展示公式 |
| `f` | `{id,d}` | sniff 原始帧（需命令开启，限流） |
| `ack` | `{c}` | 命令回执 |
| `err` | `{c,...}` | 错误（如 `mtu`） |
| `hh` | `{n,tot,last}` | 历史同步头 |
| `h` | `{t:"h",i,b,u,e,g,d}` | 历史记录分 3 组：g0 元数据 `{fl}`；g1 `{s0,s1,p0,p1,c0,w0,r0,r1,v0,v1,soh,n,pr,ch}`；g2 `{k0,k1,kd,t0,t1,ta0,ta1,e0,e1}`。**g0→g1→g2 必须同序号按序合并**，缺组丢弃 |
| `hd` | `{}` | 历史同步结束 |

### 消息方向：小程序 → 设备（Cmd 特征，JSON + `\n`）

| 命令 | 示例 | 说明 |
|---|---|---|
| `sub` | `{"c":"sub","bms":1}` | 开启 BMS 快照推送（鉴权后） |
| `sniff` | `{"c":"sniff","on":1,"ids":["1A4"],"rate":20}` | 原始帧转发，ids 空=全部，rate≤100 |
| `hist` | `{"c":"hist","from":N,"n":200}` | 拉历史；from=本地水位，n≤200 |
| `time` | `{"c":"time","epoch":<秒>}` | 下发绝对时间（每次连接必发，断电丢失） |

### 分包与 MTU

- 所有通知按 **MTU-3** 校验（`postNotify` 丢弃超限并告警+`err`）；构造按 MTU 185 设计（单包 <182B）
- 协议版本兼容：主版本 `x` 相同即兼容（`isProtocolCompatible`）
- **演进规则**：加字段/命令 → `PROTO_VERSION_MINOR+1`；破坏性变更 → `MAJOR+1`；固件版本同步 `z` 或 `y` 递增（当前 0.7.x）

## 5. 统计记录与日志格式

**StatsRecord（64B，`static_assert` 锁定布局，协议 2.2 仅 BMS 极值+能量积分）**：
`seq(4) uptimeS(4) bootId(2) flags(2) socMin/Max(2+2,0.01%) packVMin/Max(2+2,0.01V) curMax(2,0.1A) pwrMax(2,0.01kW) cellMin/Max(2+2,mV) vdiffMax(2,mV) tempMin/Max(2+2,0.1℃) tempAvgMin/Max(2+2,0.1℃) rangeMin/Max(2+2,0.1km) remainMin/Max(2+2,0.1kWh) v12Min/Max(1+1,0.1V) soh(1,%) cellCount(1) probeCount(1) flags2(1) epoch(4) chgKwh(2,0.001kWh) drvKwh(2,0.001kWh) chgAh(2,0.01Ah) chgSec(2,s)`
- 能量积分：周期内按 `dt`（clamp ≤2s）累计；充电 `chgKwh += packV×cur×dt/3.6e9`、`chgAh += cur×dt/3.6e6`（仅 state=CHARGING 且 PACKV 新鲜，充电期间沿用最近有效 cur，因 0x473 帧间隔可达 30s+）；驱动 `drvKwh += powerKw×dt/3.6e6`（PWR 新鲜且非充电）；旧记录这 8 字节为 0（复用原 reserved）
- `flags`：bit0=BMS 有效、bit1=本周期有 CAN 帧、bit2=MOCK 数据；`flags2`：bit0=周期内充电中（小程序 `protocol.FL` 同步定义，**两处必须一致**）
- 采样 60s/条，36 文件×512 条轮转 ≈12.8 天；epoch=0 表示时间未设置（APP 用锚点法估算）
- 同步语义：回传 `seq>from` 的最后 n 条（旧→新）；设备端删除最旧文件时 APP 按首条超前自愈

**运行日志**：`b<bootId> +<uptime秒> [TAG] 消息`，TAG ∈ BLE/CAN/SYS/MOCK；4×32KB 循环覆盖；串口 `log`/`log N`/`log clear`；**只记低频事件，勿把 CAN 帧写日志**（会几分钟写满）。

## 6. 不变量（改动时严禁破坏）

1. **串口原始输出格式不变**：`[CAN] id=0x%lX dlc=%u data=XX …` 等——debug 台正则依赖（`serial.js` 的 parse 函数）。
2. **notify 只在 notifyTask 一个上下文调用**（`NotifyMsg.target` 区分 Data/Status）；任何新通知必须走 `postNotify/postNotifyStatus`，禁止在回调里直接 `notify()`。
3. **数据流收敛 loop 单任务**：跨任务只经 FreeRTOS 队列拷贝 + `volatile bool`；BLE 回调里只置标志/入队，不碰共享结构。
4. **固件禁用 `String` 与大动态分配**（量产 WROOM 520KB）；JSON 用静态缓冲 + `snprintf`；分包长度 < `MTU-3`。
5. **StatsRecord 布局与 64B 断言**：改字段需同步小程序解析（g0/g1/g2 消息与 `export.js` 记录字段白名单），并考虑旧记录兼容（reserved 空间可复用）。
6. **`flags` 位定义**固件 `stats_store.cpp` 与小程序 `protocol.FL` 双处同步。
7. **各页字段只经 `bms-view.formatSnapshot`**：取值/派生判定在 `bms-model.buildModel`（纯数据），文案/样式在 `bms-view`；禁止在 vehicle/battery 页面里直接写取值/回退逻辑；新增展示 key 加到 bms-view 并同步 wxml。
8. **连接条/生命周期用 `behaviors/conn-bar.js`**，页面不得复制订阅/倒计时代码。
9. **配置项**：小程序 OSS 配置若加字段，需同步 `oss.js` 的 `defaultConfig/getConfig/saveConfig` 三处白名单（已知易漏点，改完自查）。
10. **自定义备份 `.cob`**：`export.js` 的 `REC_FIELDS` 白名单 + `buildBackup`/`parseBackup` 互逆，仅本小程序使用，不做外部兼容；加记录字段需同步 `REC_FIELDS`（原始整数单位直接存取，不做缩放）；`parseBackup` 必须校验 `format:'cherry-obd-backup'` 与 `version:1`。
11. **小程序 SOC 展示口径**：`socText` 两位小数、满电（≥99.995）显示 `100` 不带小数；水位高度=SOC%；分档配色（≥50% 绿 / 20%~50% 琥珀 / <20% 红）只在 `app.wxss` 的 `.soc-ring` 变量与 `.soc-low/.soc-mid` 定义，wxml 只挂 `socLevelClass`；百分号固定中性色不跟档位；波浪 SVG 颜色需与三档水体色同步（app.wxss 内六处 data URI）。
12. **车型适配器边界**：车型解码只写在 `bms_adapter_*.cpp`（生成数据）；`bms_data.cpp` 只做门面/Mock/判鲜；`ble_service.cpp` 只做协议展示/传输，不得写入任何车型 CAN ID 或偏移；字段来源标注（协议 2.1 `meta`，含公式里的帧/字节）同样放在适配器的 `meta` 字段，`ble_service.cpp` 只转发 `bmsAdapterMeta()`。

## 7. 常见任务操作指南

**接入新车型/新电池版本（适配器模式）**：
1. 复制 `bms_adapter_generic.cpp` 为 `bms_adapter_<车型>.cpp`，实现 `onFrame`（按 CAN ID 缓存帧）与 `decode`（填 `BmsData` 字段并写 `fieldMs[BF_*]`）
2. 在 `bms_data.cpp` 的 `kAdapters[]` 注册表加入该适配器常量
3. `config.h` 改 `BMS_ADAPTER_ID`（对应适配器 `id`）并重新编译
4. 小程序端若新车型字段口径不同，在 `bms-model.js` 做派生适配（展示层不动）；串口 `status` 可查当前适配器 id

**加一条 BLE 消息（协议 2.2.0）**：
1. 固件 `ble_service.cpp` 构造 + `postNotify`（新消息先算长度）
2. 小程序 `protocol.js` 解析、`ble.js` 的 handleMessage 分发（现为 if 链，注意 else-if 无 default，漏改会静默丢弃）
3. `bms-model.js`/`bms-view.js`/页面接入；`PROTO_VERSION_MINOR+1`；兼容判断确认

**加一个页面/第三个数据页**：
`app.json` 注册（tab 为 vehicle(总览)/battery(明细)/mine(我的)，图标在 `assets/tab/`：81×81 PNG，未选中 #96a6a0 / 选中 #0a7a45；device/settings 为 navigateTo 子页）→ 页面 `behaviors: [connBar]` → `applySnapshot` 调 `bms-view.formatSnapshot` → 用 `kv-grid` 等 app.wxss 共享样式。

**改协议分包/历史记录**：先算最坏长度（g0≈75B、g1≈166B、g2≈153B，上限 182），再改 `buildHistG0/G1/G2` 与小程序 `ble.js` 的 hist 状态机（g0/g1/g2 按序合并、缺组丢弃、水位推进规则）。

**加一家云厂商**：`oss.js` 的 `PROVIDERS` 表 + `signRequest` 分发 + 新签名函数（用 Python `hmac/hashlib` 写对照测试交叉验证！）+ `settings.js` 的 `PROVIDER_HINTS` + 可能的 `settings.wxml`（pathStyle 条件）。

**BMS 协议解码（总览 + 106 串单体 + 28 路温度 + 12V/辅机电流/车速/瞬时电耗/SOC/SOH 均已定稿接入）**：小蚂蚁适配器 `bms_adapter_chery_ant.cpp` 按 ID 缓存帧、`decode` 统一解码并标 `BF_*` 字段组；`bms_data.cpp` 门面转发；BLE 推送与统计采样均按组判鲜。加新字段：适配器 `onFrame` 缓存 case → `decode` 填字段并标组 → 小程序 `protocol.js` BMS_NUM_KEYS / `bms-model.js` 接入即可自动展示。关键口径（详见 `docs/captures/README.md`）：SOC 唯一连续口径是 `0x314` b4-5（×0.01，两位小数），`0x469` b1 只是仪表 10% 档位不可当电量；12V = `0x450` b0 ×0.1（`0x520` b0 是锯齿计数，已否定）；`0x450` b1 = 12V/辅机负载电流（A，开近光 18A、AC 21A 等）；`0x300` b0-1 ×0.1 = 车速（适配器内部用于电耗，未上屏）；瞬时电耗 `cons = (0x403 驱动功率W + 12×0x450b1) / 车速 / 10`（车速 <1km/h 按总功率/1000 折算，显示总 kW 数值）；SOH = `0x46A` b3 车端标定常量；充电状态由 `0x469` b6==0x40 判定（优先级高于 `0x403` b0）。离线复核结论（未接入，候选公式）：母线电压 = `0x411` b0-1 ×0.05V、驱动/回馈电流 = `0x411` b2-3 ×0.1−1024A；电池组功率无直报需 V×I 推导；本次/小计里程无广播（`0x452` b3-4 仅总里程 1km、`0x453` 是时钟）、平均电耗无直报、休眠状态无样本；已否定 `0x403` b2 / `0x318` b3-4（速度/转速类，非能耗/电流）。

## 8. 测试

测试脚本已入库在 `tests/`，用 `bun tests/run.js` 一键运行全部（每个 `test_*.js` 独立进程）。编写要点：mock `global.wx` 必须在 require 目标模块**之前**注入（`ble.js` 顶层会读 storage）；页面测试用 `global.Page = d => { global.__lastPage = d; return d }` 捕获定义；behavior 测试需 `global.Behavior = d => d` 并手动混入 methods（微信框架会混入，页面同名方法优先）；脚本用 `__dirname` 定位 `../wechat-miniprogram`，不要写死绝对路径。

| 脚本 | 覆盖 |
|---|---|
| `tests/test_v2.js` | 协议 2.2：protocol 合并、bms-model 模型/历史摘要/会话/压差分箱、bms-view 展示、自定义备份互逆与格式校验、BLE 历史 g0/g1/g2 合并 |
| `tests/test_oss.js` | SHA1/HMAC-SHA1/Base64 向量、OSS V1 签名示例、配置读写与对象键 |
| `tests/test_multicloud.js` + `multicloud_expect.json` | SHA256/V4/q-sign 与 Python `hmac/hashlib` 逐字节对照、URL 构造、配置兼容 |

固件无单元测试，**编译通过是最低门槛**；行为验证靠真机（mock 模式 `mock 1` 无需接车即可联调全链路）。

## 9. 已知遗留与坑

- **review 遗留（未修）**：固件 `snprintf` 累加无 clamp（当前值域不可达）、`millis()` 49.7 天回绕（车上靠断电覆盖）、StatsRecord 无版本字段；小程序 `cell-stat` 样式两页仍重复、`settings` 表单 schema 未做、`ble.js` 历史状态机与 storage 适配未拆分；旧 CSV/旧协议测试已废弃，测试已入库 `tests/`
- **设备端日志/统计的时钟**：epoch 仅在 APP 连接下发后有效；分析用 `bootId+uptime` 对时
- **车上存在内部诊断会话**（`0x7E2`→`0x7EA` 读 VIN、`0x706`→`0x716` 短 DID）：我们主动向 706/716 发 UDS 无响应，只能被动嗅探（串口 `diag` 命令放行 0x700~0x7FF 免限流）
- **串口命令解析**在 `device_identity.cpp`，单行缓冲 64 字节；`uds` 等待响应时会直接 `canReceive`，这段时间原始帧统计/sniff 会短暂停流
- **烧录端口名会变**（每次 USB 枚举），`usbmodem` 后缀不固定
- 小程序无 crypto、无后端：签名全靠 `oss.js` 纯 JS 实现；`wx.setStorageSync` 明文（决策：靠子账号最小权限兜底）
- `debug/` 页面需 `localhost`（Web Serial 安全上下文），且不能与 Arduino 串口监视器同时占用端口
- **隐私与认证弱点**：`docs/captures/README.md` 早期提交曾含真实 VIN/电池序列号（当前文件已脱敏，git 历史仍可查，介意需重写历史）；BLE 绑定码由公开 MAC 经公开算法派生，只能算设备配对门槛，不能当高强度密钥
- **仓库密钥扫描**：当前跟踪文件未发现 AppSecret、代码上传私钥或真实云 AK/SK（测试中均为假值）；AppID 属公开标识，不是密钥

## 10. 语言与风格

- **所有代码注释、文档、提交说明用中文**（关键协议术语保留英文）
- 固件：错误路径"打印 + 降级"而非崩溃；日志前缀 `[TAG]`；版本宏在 `config.h`
- 小程序：无 TypeScript、无构建；CommonJS `require`；样式用 `app.wxss` CSS 变量（`--green/--line/--faint` 等）
- 未要求时**不要 git commit**；不主动创建文档文件（本文件与 README 除外）

## 11. 安全准则（提交前自查）

1. **禁止入库的敏感信息**：微信 AppSecret、小程序代码上传私钥、云厂商真实 AK/SK（阿里云 OSS / 腾讯 COS / 华为 OBS / 百度 BOS / S3）、临时凭证/STS Token、数据库密码、真实 VIN/车牌/电池序列号/手机号等个人数据；需要示例时用 `AK`/`SK`/`LTAI ` 等假值或 `******` 脱敏。
2. **公开标识与密钥区分**：AppID、设备名 `CherryOBD-XXXX`、公开端点属于可公开标识；AppSecret、上传密钥、云 AK/SK 才是密钥。前端 JS/WXML 会被反编译，**任何密钥都不得写进小程序前端**。
3. **云存储最小权限**：小程序内用户填写的 AK/SK 仅存本机 storage（明文），必须使用子账号并只授予目标 Bucket 的写入/列表/读取权限，禁止主账号 AK；Bucket 保持私有读写，不开启公共读/公共写；有条件时改用 STS 临时凭证；不要把真实密钥截图/贴到 issue/文档。
4. **泄露处置**：一旦发现密钥进入仓库或聊天记录，**先立即在云厂商/微信公众平台轮换或重置**，再清理代码；git 历史不会因删除当前文件而消失，必要时用 `git filter-repo` 等重写历史并通知协作者重新克隆。
5. **设备/BLE 认证边界**：当前 6 位绑定码由 MAC 经公开算法派生并作为 LESC 静态 Passkey，属于弱配对门槛，不能防住知道 MAC 的近距离攻击者；如需更强安全，改为每台设备随机 Passkey（NVS/产线写入并印标签）或增加应用层鉴权/配对窗口，且不要在日志/文档中暴露真实设备 MAC 与绑定码。
6. **抓包与日志隐私**：`docs/captures/`、串口日志、截图可能包含 VIN、电池包序列号、件号、MAC 等；入库前脱敏，debug 页面与日志拉取只在本机使用，不提交真实采集原始文件中的敏感字段。
7. **仓库卫生**：`.gitignore` 已忽略 `project.private.config.json`、`.env*`、`*.pem/*.key/*.p12/*.pfx/*.jks/*.keystore`；新增本地配置/密钥文件前先确认忽略规则；提交前用 `git diff --cached` 与关键词扫描自查。
8. **小程序合规**：只申请必要权限（蓝牙/定位说明与隐私协议一致）；云存储域名加入 request 合法域名；不采集与业务无关的用户信息；备份 `.cob` 仅本小程序使用，不对外兼容。
