# AGENT.md — AI 开发代理指南

本文件供 AI 编码代理快速理解 Cherry OBD 仓库并安全地修改代码。人类开发者也可参考。**改动前先读本文件的「不变量」与「常见任务」两节。**

## 1. 项目定位

奇瑞小蚂蚁（纯电）车辆数据链路：**SN65HVD230 → ESP32(TWAI/CAN) → BLE GATT → 微信小程序**。固件目标最终量产到 ESP32-WROOM（520KB RAM），当前开发板为 ESP32-S3。**非量产阶段、无后端**：所有数据本地闭环，云能力仅为小程序直传对象存储。

三端职责：
- **固件 `obd-reader/`**：CAN 采集、OBD 轮询、BMS 定稿字段解码、统计/日志落盘、BLE 服务与鉴权
- **小程序 `wechat-miniprogram/`**：连接管理、数据展示、历史同步、导入导出、OSS 直传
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
# 测试（见 §8；测试脚本是会话产物，位于 /tmp，可能需要重建）
bun /tmp/test_<name>.js
```

无 lint/pre-commit/CI。**每次改固件必须编译通过后再汇报；改小程序 JS 必须过语法检查 + 相关测试。**

## 3. 文件地图

### 固件 `obd-reader/`

| 文件 | 职责 | 修改频率高的位置 |
|---|---|---|
| `config.h` | 全部常量、版本宏（`FW_VERSION_*`/`PROTO_VERSION_*`）、采样/超时/分包参数 | 加 PID/调周期/升版本 |
| `obd-reader.ino` | setup/loop：OBD 轮询状态机接入、mock、串口命令分发 | 加轮询逻辑 |
| `can_bus.h/.cpp` | TWAI 驱动安装/收发、bus-off 退避恢复（2s→10s） | 引脚/波特率在 config.h |
| `obd2.h/.cpp` | OBD2 Mode01 **非阻塞**状态机：`obd2Start/obd2Poll/obd2Active`；`obd2OnFrame` 由帧路由回调做响应匹配 | 加 PID 解析在 ino 的 `printPidValue` |
| `frame_router.h/.cpp` | 所有收到的 CAN 帧统一入口 `frameRouterPump/Frame`：OBD 匹配 → BMS 解码（`bmsDataOnFrame`）→ 串口打印（默认 40帧/s 限流，`raw <fps>` 运行时调整、`diag` 放行 0x700~0x7FF 诊断帧）→ sniff 转发 → 统计计数（fps/总帧/唯一ID/REC/TEC） | 加帧级过滤/统计 |
| `uds_client.h/.cpp` | 串口 `uds` 命令：按物理地址发 UDS 请求，ISO-TP 单帧/多帧（自动回 FlowControl），支持 `scan` 批量读 DID；等待期间自行 `canReceive` 并顺带 `bleServiceLoop()` | 加服务/DID 扫描策略 |
| `ble_service.h/.cpp` | GATT 服务、LESC 配对（绑定码 passkey）、命令队列（FreeRTOS）、JSON 收发、1Hz 快照、hist 同步泵、MTU 校验、notify 发送任务 | **协议改动主战场** |
| `stats_store.h/.cpp` | 64B 统计记录、LittleFS 分段轮转、常驻文件索引表、撕裂写恢复、NVS bootId、`BeginSync/SyncNext` 同步游标 | 记录布局/采样逻辑 |
| `log_store.h/.cpp` | 事件日志 4×32KB 循环、`logStorePrintf`、串口 dump/clear | 加日志点 |
| `bms_data.h/.cpp` | `BmsData` 结构（106 串/28 温）；定稿字段解码：0x450 总压+12V(b0×0.1)、0x403 整车状态/续航/瞬时功率、0x314 真实SOC(b4-5×0.01 两位小数)、0x469 充电标志(b6=0x40)/表显档位、0x473 充电电流、0x46A 总电量/SOH(b3)、0x541~0x558+0x561~0x563 单体电压（106 串）、0x559~0x55C 温度（28 路 −40），按 `fieldMs[BF_*]` 字段组判鲜；Mock 生成兜底 | 字段依据 `docs/captures/README.md` |
| `device_identity.h/.cpp` | MAC→设备名/6位绑定码（`bindCodeFromMac`，splitmix 混合）、串口单行命令（id/unpair/mock/status/log/can/diag/uds/raw） | 加串口命令 |

### 小程序 `wechat-miniprogram/`

| 文件 | 职责 |
|---|---|
| `utils/ble.js` | BLE 单例：扫描过滤（`CherryOBD` 前缀）、连接/MTU/订阅、鉴权等待重试、断线退避重连（1/2/4s×3）、命令写入（20B 分片+`\n`）、快照解析、**历史同步状态机**（水位/缺口/超时/续传）、本地持久化、事件总线 |
| `utils/protocol.js` | UUID 常量、命令构造（`buildSubCmd/buildHistCmd/...`）、消息解析（`applySnapshot` 合并 m/bs/c/tp/can）、`PROTO_VERSION` 与兼容判断 |
| `utils/format.js` | **字段映射单源**：`formatSnapshot(snap)` 产出两页全部展示 key（含 SOC 水位/波浪样式、分档 class、充电标志、状态中文 `stateLabel`、满电无小数）；`describeLink/relTime/fmtUptime/buildCells/buildTemps/FL` |
| `utils/oss.js` | 5 家云签名分发（aliyun/baidu=V1、tencent=q-sign、huawei/s3=V4）+ 纯 JS SHA1/SHA256/HMAC + 配置 + 上传/列表/下载 |
| `utils/export.js` | CSV 生成/解析（25 列、单位缩放、与导出互逆） |
| `behaviors/conn-bar.js` | 连接状态条 behavior：订阅 ble 事件、1s 倒计时、跳设备页；页面只写 `applySnapshot` |
| `pages/vehicle|battery` | 数据页：`behaviors: [connBar]` + `applySnapshot` 调 `format.formatSnapshot`；电量卡片为水涨船高水位环（充电叠加双层波浪、三档配色见 app.wxss `.soc-ring`）；battery 另含历史卡片与导出/导入/OSS 按钮 |
| `pages/device` | 扫描列表、连接/断开、配对提示 |
| `pages/settings` | OSS 配置表单（provider/endpoint/bucket/ak/sk/region/pathStyle/prefix/自动上传） |

### 调试台 `debug/`
`index.html`（实时 OBD/CAN）、`bms.html`（嗅探统计 + 定稿字段解码面板）、`bind.html`（绑定码/标签打印）、`log.html`（日志拉取/过滤/下载）；公共 `serial.js`（`CherrySerial.openPort(onText, onDisconnect)` → `{write, close}`）、`style.css`。

## 4. BLE 协议规范（协议版本 1.4.0）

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
| `m` | `{ms, obd:{rpm,spd,cool,volt}}` | 1Hz 快照，仅含 5s 内有效值，**每周期最后发** |
| `bs` | BMS 汇总分 3 组 `{t:"bs",g:0/1/2,d:{...}}` | g0 电量/电压/电流/功率（soc,remain,total,pack_v,bus_v,sum_v,cur,pwr,pack_pwr）；g1 健康/续航/里程/单体与温度汇总（soh,range,trip,vmax,vmin,vdiff,tmax,tmin,tavg）；g2 数量/12V/状态/电耗（cells,cells_total,probes,v12,state,sleep,cons）；每周期只推新鲜字段组（缺省键小程序显示--）；过期时发 `{t:"bs",clear:1}` 清空 |
| `c` | 单体分片 `{t:"c",o:偏移,v:[...]}` | 28 节/包，106 节共 4 包（`BLE_BMS_CELL_CHUNK`） |
| `tp` | 温度分片 `{t:"tp",o:偏移,v:[...]}` | 14 路/包，28 路共 2 包（`BLE_BMS_TEMP_CHUNK`），v 按探头号对齐，`null`=无效 |
| `can` | `{mode,state,fps,total,ids,rec,tec,ext,last,uptime}` | CAN 状态，1Hz |
| `f` | `{id,d}` | sniff 原始帧（需命令开启，限流） |
| `ack` | `{c}` | 命令回执 |
| `err` | `{c,...}` | 错误（如 `mtu`） |
| `hh` | `{n,tot,last}` | 历史同步头 |
| `h` | `{t:"h",i,b,u,e,fl,...}` + 分组 `g0/g1` | 历史记录（g0 元数据+CAN，g1 BMS+OBD），**g0/g1 必须配对合并** |
| `hd` | `{}` | 历史同步结束 |

### 消息方向：小程序 → 设备（Cmd 特征，JSON + `\n`）

| 命令 | 示例 | 说明 |
|---|---|---|
| `sub` | `{"c":"sub","obd":1,"bms":1}` | 开启快照推送（鉴权后） |
| `sniff` | `{"c":"sniff","on":1,"ids":["1A4"],"rate":20}` | 原始帧转发，ids 空=全部，rate≤100 |
| `hist` | `{"c":"hist","from":N,"n":200}` | 拉历史；from=本地水位，n≤200 |
| `time` | `{"c":"time","epoch":<秒>}` | 下发绝对时间（每次连接必发，断电丢失） |

### 分包与 MTU

- 所有通知按 **MTU-3** 校验（`postNotify` 丢弃超限并告警+`err`）；构造按 MTU 185 设计（单包 <182B）
- 协议版本兼容：主版本 `x` 相同即兼容（`isProtocolCompatible`）
- **演进规则**：加字段/命令 → `PROTO_VERSION_MINOR+1`；破坏性变更 → `MAJOR+1`；固件版本同步 `z` 或 `y` 递增（当前 0.6.x）

## 5. 统计记录与日志格式

**StatsRecord（64B，`static_assert` 锁定布局）**：
`seq(4) uptimeS(4) bootId(2) flags(2) canTotal(4) canFpsMax/Avg(2+2) canIds(2) canExt(2) canRec(2) canTec(2) socMin/Max(1+1) obdCoolMax(1) packVMin/Max(2+2) cellMin/Max(2+2) tempMin/Max(2+2) cellCount(2) obdSpdMax(2) obdRpmMax(2) obdVoltMin(2) epoch(4) reserved(8)`
- `flags`：bit0=BMS 有效、bit1=OBD 有效、bit2=本周期有 CAN 帧、bit3=MOCK 数据（小程序 `format.FL` 同步定义，**两处必须一致**）
- 采样 60s/条，36 文件×512 条轮转 ≈12.8 天；epoch=0 表示时间未设置（APP 用锚点法估算）
- 同步语义：回传 `seq>from` 的最后 n 条（旧→新）；设备端删除最旧文件时 APP 按首条超前自愈

**运行日志**：`b<bootId> +<uptime秒> [TAG] 消息`，TAG ∈ BLE/CAN/SYS/MOCK；4×32KB 循环覆盖；串口 `log`/`log N`/`log clear`；**只记低频事件，勿把 CAN 帧/PID 轮询写日志**（会几分钟写满）。

## 6. 不变量（改动时严禁破坏）

1. **串口原始输出格式不变**：`[CAN] id=0x%lX dlc=%u data=XX …`、`转速: %.1f rpm`、`PID 0x%02X(%s) 无响应` 等——debug 台正则依赖（`serial.js` 的 parse 函数）。
2. **notify 只在 notifyTask 一个上下文调用**（`NotifyMsg.target` 区分 Data/Status）；任何新通知必须走 `postNotify/postNotifyStatus`，禁止在回调里直接 `notify()`。
3. **数据流收敛 loop 单任务**：跨任务只经 FreeRTOS 队列拷贝 + `volatile bool`；BLE 回调里只置标志/入队，不碰共享结构。
4. **固件禁用 `String` 与大动态分配**（量产 WROOM 520KB）；JSON 用静态缓冲 + `snprintf`；分包长度 < `MTU-3`。
5. **StatsRecord 布局与 64B 断言**：改字段需同步小程序解析（g0/g1/h 消息与 CSV），并考虑旧记录兼容（reserved 空间可复用）。
6. **`flags` 位定义**固件 `stats_store.cpp` 与小程序 `format.FL` 双处同步。
7. **两页字段只经 `format.formatSnapshot`**：禁止在 vehicle/battery 页面里直接写取值/回退逻辑；新增展示 key 加到 format 并同步 wxml。
8. **连接条/生命周期用 `behaviors/conn-bar.js`**，页面不得复制订阅/倒计时代码。
9. **配置项**：小程序 OSS 配置若加字段，需同步 `oss.js` 的 `defaultConfig/getConfig/saveConfig` 三处白名单（已知易漏点，改完自查）。
10. **CSV 25 列**：`export.js` 的表头/生成/解析三处 + battery 汇总，加字段需全同步；缩放单位（×100/×10/×1000）勿错。
11. **小程序 SOC 展示口径**：`socText` 两位小数、满电（≥99.995）显示 `100` 不带小数；水位高度=SOC%；分档配色（≥50% 绿 / 20%~50% 琥珀 / <20% 红）只在 `app.wxss` 的 `.soc-ring` 变量与 `.soc-low/.soc-mid` 定义，wxml 只挂 `socLevelClass`；百分号固定中性色不跟档位；波浪 SVG 颜色需与三档水体色同步（app.wxss 内六处 data URI）。

## 7. 常见任务操作指南

**加一个 OBD PID**：
1. `obd-reader.ino` 的 `kPidTable` 加条目 + `printPidValue` 加换算分支（同步 `bleServiceSetXxx`）
2. `ble_service.h/.cpp` 加 setter 字段（注意 `OBD_VALUE_EXPIRE_MS` 过期标志）
3. `ble_service.cpp` 的 `buildSnapshot` 加 JSON 字段（注意总长 <182B）
4. 小程序：`format.formatSnapshot` 加 key + 页面 wxml 加卡片

**加一条 BLE 消息（协议 1.4.0）**：
1. 固件 `ble_service.cpp` 构造 + `postNotify`（新消息先算长度）
2. 小程序 `protocol.js` 解析、`ble.js` 的 handleMessage 分发（现为 if 链，注意 else-if 无 default，漏改会静默丢弃）
3. `format.js`/页面接入；`PROTO_VERSION_MINOR+1`；兼容判断确认

**加一个页面/第三个数据页**：
`app.json` 注册（tab 需纯文字，无图标资源）→ 页面 `behaviors: [connBar]` → `applySnapshot` 调 `format.formatSnapshot` → 用 `kv-grid` 等 app.wxss 共享样式。

**改协议分包/历史记录**：先算最坏长度（g0≈153B、g1=160B 上限 182），再改 `buildHistG0/G1` 与小程序 `ble.js` 的 hist 状态机（g0/g1 配对、水位推进规则）。

**加一家云厂商**：`oss.js` 的 `PROVIDERS` 表 + `signRequest` 分发 + 新签名函数（用 Python `hmac/hashlib` 写对照测试交叉验证！）+ `settings.js` 的 `PROVIDER_HINTS` + 可能的 `settings.wxml`（pathStyle 条件）。

**BMS 协议解码（总览 + 106 串单体 + 28 路温度 + 12V/SOC/SOH 均已定稿接入）**：`bms_data.cpp` 按 ID 缓存帧、tick 统一解码并标 `BF_*` 字段组；BLE 推送与统计采样均按组判鲜。加新字段：`bmsDataOnFrame` 缓存 case → `updateDecodedBms` 填字段并标组 → 小程序/format 已有 key 即自动展示，无需动 ble 协议。关键口径（详见 `docs/captures/README.md`）：SOC 唯一连续口径是 `0x314` b4-5（×0.01，两位小数），`0x469` b1 只是仪表 10% 档位不可当电量；12V = `0x450` b0 ×0.1（`0x520` b0 是锯齿计数，已否定）；SOH = `0x46A` b3 车端标定常量；充电状态由 `0x469` b6==0x40 判定（优先级高于 `0x403` b0）。剩余待定（0x403 b2 能耗、0x318 电流、0x450 b4-5 递增量、0x400/0x46x mux）沿用多工况差分法：`docs/captures/` 存有原始抓包与 `esp_capture.py`/`esp_diff.py` 可复用。

## 8. 测试

测试脚本为开发会话产物，位于 `/tmp/test_*.js`（**不在仓库内，重开会话可能丢失**）。重建要点：mock `global.wx` 必须在 require 目标模块**之前**注入（`ble.js` 顶层会读 storage）；页面测试用 `global.Page = d => { global.__lastPage = d; return d }` 捕获定义；behavior 测试需 `global.Behavior = d => d` 并手动混入 methods（微信框架会混入，页面同名方法优先）。

| 脚本 | 覆盖 |
|---|---|
| `test_refactor.js` | formatSnapshot 全集/同义 key、conn-bar 生命周期、两页接入、重复代码断言 |
| `test_hist.js` | BLE 历史同步状态机（首次全量/增量/缺口/断开收尾/轮转自愈） |
| `test_histcard.js` | 电池页历史卡片按字段回溯 |
| `test_import.js` | CSV 导出↔解析互逆、合并/水位 |
| `test_oss.js` / `test_multicloud.js` | V1 签名示例、SHA256/V4/q-sign 与 Python `hmac/hashlib` 逐字节对照、URL 构造、配置兼容 |

固件无单元测试，**编译通过是最低门槛**；行为验证靠真机（mock 模式 `mock 1` 无需接车即可联调全链路）。

## 9. 已知遗留与坑

- **review 遗留（未修）**：固件 `snprintf` 累加无 clamp（当前值域不可达）、`millis()` 49.7 天回绕（车上靠断电覆盖）、StatsRecord 无版本字段；小程序 `cell-stat` 样式两页仍重复、`pad2/num/fixed` 有副本、测试未入库、`settings` 表单 schema 未做、`ble.js` 876 行未拆分（路由表/history 状态机/storage 适配是既定方向）
- **设备端日志/统计的时钟**：epoch 仅在 APP 连接下发后有效；分析用 `bootId+uptime` 对时
- **车上存在内部诊断会话**（`0x7E2`→`0x7EA` 读 VIN、`0x706`→`0x716` 短 DID）：我们主动向 706/716 发 UDS 无响应，只能被动嗅探（串口 `diag` 命令放行 0x700~0x7FF 免限流）
- **串口命令解析**在 `device_identity.cpp`，单行缓冲 64 字节；`uds` 等待响应时会直接 `canReceive`，这段时间原始帧统计/sniff 会短暂停流
- **烧录端口名会变**（每次 USB 枚举），`usbmodem` 后缀不固定
- 小程序无 crypto、无后端：签名全靠 `oss.js` 纯 JS 实现；`wx.setStorageSync` 明文（决策：靠子账号最小权限兜底）
- `debug/` 页面需 `localhost`（Web Serial 安全上下文），且不能与 Arduino 串口监视器同时占用端口

## 10. 语言与风格

- **所有代码注释、文档、提交说明用中文**（关键协议术语保留英文）
- 固件：错误路径"打印 + 降级"而非崩溃；日志前缀 `[TAG]`；版本宏在 `config.h`
- 小程序：无 TypeScript、无构建；CommonJS `require`；样式用 `app.wxss` CSS 变量（`--green/--line/--faint` 等）
- 未要求时**不要 git commit**；不主动创建文档文件（本文件与 README 除外）
