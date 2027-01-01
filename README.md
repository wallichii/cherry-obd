# Cherry OBD

奇瑞小蚂蚁（纯电）车辆数据读取与展示系统：ESP32 接入车辆 OBD-II CAN 总线，通过 BLE 将车辆信息、电池数据与历史统计无线传输到微信小程序展示。

```mermaid
flowchart LR
    subgraph 车辆
        OBD[OBD-II 口<br/>Pin6 CANH / Pin14 CANL]
    end
    subgraph ESP32 固件 obd-reader
        TR[SN65HVD230<br/>GPIO17/18 500kbps]
        FW[固件 0.6.x<br/>OBD轮询 · BMS统计 · 帧路由<br/>历史存储 LittleFS · 日志固化]
        BLE[BLE GATT<br/>LESC配对鉴权]
    end
    subgraph 微信小程序
        APP[车辆 / 电池 / 设备页<br/>历史同步 · 导出导入 · OSS上传]
    end
    subgraph 本地
        DBG[Web Serial 调试台<br/>查看台 · BMS嗅探 · 绑定码 · 日志]
    end
    OBD --> TR --> FW --> BLE --> APP
    FW -->|USB 串口| DBG
    APP -.BLE.-> FW
```

## 功能特性

**车辆信息（OBD-II 标准 PID）**
- 转速、车速、冷却液温度、控制模块电压、燃油液位（200ms 轮询，5 秒未刷新自动过期显示 `--`）

**电池信息（BMS，106 串电芯 / 28 路温度）**
- 已解码（小蚂蚁私有 CAN 定稿字段）：总压与 12V 低压（`0x450`）、真实 SOC（`0x314` b4-5，两位小数）、
  续航/瞬时功率/整车状态（`0x403`）、充电标志与表显档位（`0x469` b6 充电 → `CHARGING`）、充电电流（`0x473`）、
  标称总电量与 SOH（`0x46A`，SOH 为车端标定量 100%），剩余电量按 总电量×SOC 推导，
  以及 106 串单体电压（`0x541~0x558`+`0x561~0x563`）、28 路温度探头（`0x559~0x55C`，值−40=℃）与单体求和；
  依据与原始抓包见 `docs/captures/`
- 待定字段显示 `--`：母线电压、电池组功率、放电电流、本次里程、百公里电耗、休眠状态（mux 轮播帧留待后续工况差分）；0x392 状态机仅调试台可见
- 小程序电量卡片：水涨船高水位环（水位高度=SOC%），充电中叠加双层波浪并显示「充电中」标签，电量按 ≥50% 绿 / 20%~50% 琥珀 / <20% 红分档配色，满电显示 `100%` 不带小数
- 无定稿数据可用 Mock 演示（串口 `mock 1`）；小程序历史统计自动过滤 Mock 标记记录

**CAN 状态**
- TWAI 模式/状态、实时帧率、总帧数、见过的 ID 数、REC/TEC 错误计数、最后帧时间、运行时长（真实采集）

**连接与安全**
- 设备名 `CherryOBD-XXXX`（MAC 后 4 位），6 位绑定码按 MAC 派生（印在适配器标签）
- LE Secure Connections + MITM 静态 Passkey 配对：首次连接手机弹窗输入绑定码，之后自动加密重连
- 未配对连接无法读写任何特征；`sub/sniff/hist` 等命令仅授权会话可用

**历史统计**
- 设备端 60s 采样聚合记录（64B/条），LittleFS 存储约 12.8 天滚动（18432 条）
- 连接后自动同步到小程序本地（500 条工作副本），缺口自愈、断线续传
- CSV 导出/导入（聊天文件 / 剪贴板 / 云端三来源）、阿里云 OSS / 腾讯 COS / 华为 OBS / 百度 BOS / S3 兼容协议直传（可自动上传）

**运行日志**
- 事件级日志固化 Flash（4×32KB 循环，约 30+ 天滚动），串口 `log` 命令或调试台「日志」页拉取分析

## 硬件连接

| SN65HVD230 | 连接 | 说明 |
|---|---|---|
| 1 脚 D / TXD | ESP32 **GPIO17** | 固件 `PIN_TWAI_TX` |
| 4 脚 R / RXD | ESP32 **GPIO18** | 固件 `PIN_TWAI_RX` |
| 3 脚 VCC | **3V3** | 严禁接 5V |
| 2 脚 GND | ESP32 GND | 共地 |
| 8 脚 Rs | **GND** | 高速模式（500kbps） |
| 7 脚 CANH | OBD **Pin 6** | |
| 6 脚 CANL | OBD **Pin 14** | |

- 总线速率 500kbps（`config.h` 的 `TWAI_BITRATE_KBPS`）
- 车辆需上电到 ACC/ON 才有报文；单节点（未接车）时 OBD 请求无 ACK 属正常
- 接反 CANH/CANL 的现象：串口无任何 `[CAN]` 帧

## 目录结构

```
cherry-obd/
├── obd-reader/            ESP32 固件（Arduino-ESP32 core 4.0.0）
│   ├── obd-reader.ino     主循环：OBD 轮询状态机、mock、串口命令
│   ├── config.h           全部常量与版本宏（x.y.z）
│   ├── can_bus.*          TWAI 驱动、bus-off 退避恢复
│   ├── obd2.*             OBD2 Mode01 非阻塞请求/匹配
│   ├── frame_router.*     CAN 帧统一路由：OBD匹配/BMS解码/串口限流/sniff/统计
│   ├── ble_service.*      BLE GATT：配对鉴权、命令队列、快照、历史同步、MTU
│   ├── stats_store.*      统计记录存储（64B 结构、轮转、断电恢复）
│   ├── log_store.*        运行日志固化（4×32KB 循环覆盖）
│   ├── bms_data.*         BMS 定稿字段解码（0x450/0x403/0x469/0x314/0x473/0x46A）与 Mock
│   └── device_identity.*  MAC 派生设备名/绑定码、串口 id/unpair/log 命令
├── wechat-miniprogram/    微信小程序（原生，无构建）
│   ├── behaviors/conn-bar.js   连接状态条 behavior（页面复用）
│   ├── utils/ble.js       BLE 状态机、扫描/连接/重连、快照、历史同步
│   ├── utils/protocol.js  GATT UUID、命令构造、消息解析、协议版本
│   ├── utils/format.js    快照字段统一映射（两页共用）
│   ├── utils/oss.js       多云直传签名（纯 JS crypto）
│   ├── utils/export.js    CSV 生成/解析
│   └── pages/             vehicle / battery / device / settings
├── debug/                 Web Serial 本机调试台（Chrome/Edge + localhost）
│   ├── index.html         查看台：实时 OBD/CAN 输出
│   ├── bms.html           BMS 嗅探：帧统计、原始帧与定稿字段解码面板
│   ├── bind.html          绑定码读取与标签打印
│   └── log.html           运行日志拉取/过滤/导出
└── docs/                设计稿、芯片手册与 BMS 抓包归档（captures/）
```

## 快速开始

### 1. 编译烧录固件

依赖：`arduino-cli` + `esp32:esp32` board（core 4.0.0）。

```bash
export ARDUINO_DIRECTORIES_DATA=~/.local/share/arduino15 \
  ARDUINO_DIRECTORIES_DOWNLOADS=~/.local/share/arduino15/staging \
  ARDUINO_DIRECTORIES_USER=~/.local/share/Arduino

# 编译
arduino-cli compile --fqbn esp32:esp32:esp32s3 ./obd-reader

# 烧录（板子进入下载模式：按住 BOOT 短按 RST）
arduino-cli upload -p /dev/cu.usbmodemXXXX --fqbn esp32:esp32:esp32s3 ./obd-reader
```

串口命令（921600）：`id` 设备标识 · `status` 运行状态 · `mock 0/1` 模拟数据 · `unpair` 解除绑定 · `log` / `log N` / `log clear` 日志 · `can` CAN 控制器状态 · `diag` 只放行 0x700~0x7FF 诊断帧（不受限流约束）· `raw <fps>` 运行时改原始帧限流（0=关）· `uds` 定向 UDS 诊断（读其他 ECU 的 DID，如 `uds 708 scan f180 f1bf`）。

### 2. 运行小程序

微信开发者工具导入 `wechat-miniprogram/`（AppID `wx31a6902917f68673`），手机预览需在公众平台配置 BLE 相关域名/权限。首次连接在系统弹窗输入适配器标签上的 6 位绑定码。

### 3. 本地调试台

```bash
cd debug && python3 -m http.server 8000
```

桌面版 Chrome/Edge 打开 `http://localhost:8000`（Web Serial 需 localhost 安全上下文），连接 ESP32 的 USB 串口。连接前请关闭 Arduino 串口监视器。

## 数据流与协议

详细协议规范（GATT UUID、JSON 消息表、命令、分包规则、版本演进）见 **[AGENT.md](AGENT.md)**。

## 开发与测试

```bash
# 固件编译（见上）
# 小程序 JS 语法检查
bun build --target=browser --outdir=/tmp/chk wechat-miniprogram/utils/ble.js

# 单元/集成测试（bun 运行，测试脚本见 AGENT.md「测试」一节）
bun /tmp/test_refactor.js   # 字段映射 + behavior + 页面接入
bun /tmp/test_hist.js       # BLE 历史同步状态机
bun /tmp/test_multicloud.js # 多云签名与 Python 标准库交叉验证
```

代码约定（详见 AGENT.md）：中文注释；固件禁用 `String`/大静态缓冲（目标量产 ESP32-WROOM 520KB）；数据流收敛在 loop 单任务，跨任务只经 FreeRTOS 队列；小程序字段映射统一在 `utils/format.js`，连接条复用 `behaviors/conn-bar.js`。

## 版本记录

| 版本 | 内容 |
|---|---|
| 固件 0.6.0 / 小程序 | BMS 字段补全：真实 SOC 改源 `0x314`（两位小数）、12V 改源 `0x450` b0、SOH/总电量 `0x46A`、充电状态 `0x469` b6 → `CHARGING`；串口新增 `diag`/`raw`、`uds` 响应上限 256；小程序电量卡片改为水涨船高水位环（充电动画、分档配色、满电无小数、状态中文文案） |
| 固件 0.5.16 | 串口 `uds` 定向诊断（ISO-TP 单帧/多帧、DID 批量扫描），用于车身域状态与未知 DID 探查 |
| 固件 0.5.15 | BMS 定稿字段解码（0x450/0x403/0x469/0x473），BLE 推送与统计按字段组判鲜；CAN/OBD 串口诊断（`can` 命令、引脚探测、状态变化落盘）；串口原始帧恢复 40fps 限流；抓包归档 `docs/captures/` |
| 固件 0.5.7 / 协议 1.3.0 | 运行日志固化、OBD 非阻塞状态机、MTU 自适应、断开会话复位、历史索引表、bus-off 退避、BLE init 重试、notify 单上下文 |
| 固件 0.5.x / 协议 1.1~1.2 | BMS/单体/温度/CAN 状态消息、统计存储与自动同步、epoch 时间下发 |
| 固件 0.4.0 | LESC 配对鉴权、绑定码 passkey、特征权限收紧 |
| 固件 0.3.0 | MAC 派生设备名/绑定码、串口 `id` 查询、绑定码工具 |
| 固件 0.2.x | BLE GATT 服务、1Hz 快照、sniff 嗅探、OBD 轮询修复 |

版本规则：固件 `x.y.z`（x 架构/不兼容、y 功能、z 修复），当前 0.6.x；协议版本独立演进（hello 的 `proto` 字段）。

## 已知限制

- BMS 仅接入定稿字段：放电电流、百公里电耗、母线电压等仍留待多工况差分解码（方法与抓包见 `docs/captures/`，流程见 AGENT.md「常见修改任务」）
- 历史统计在设备端约 12.8 天滚动；更早数据需提前导出 CSV/OSS
- 小程序本地缓存 500 条，清微信缓存后可从设备重新全量同步
- OSS 的 AK/SK 明文存于本机 storage（无后端约束下的取舍），建议子账号最小权限
- 单元测试脚本为开发会话产物（`/tmp/test_*.js`），未入库，重建方式见 AGENT.md
