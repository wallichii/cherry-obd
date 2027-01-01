#pragma once

// UDS(ISO 14229) + ISO-TP(ISO 15765-2) 最小定向客户端，用于车身/其他 ECU 的 DID 探查。
// 与 OBD 广播轮询（0x7DF）互不影响：这里按物理地址向指定 ECU 请求并只收它的响应。
//
// 串口命令（args 为 "uds " 之后的部分）：
//   <req_id>[@resp_id] <hex字节...>              发一条单帧请求，打印响应
//     例：uds 7e2 22 f1 90        读 0x7E2 的 DID 0xF190（响应自动收 0x7EA/0x712）
//         uds 7e2@7ea 22 f1 90    显式指定响应 ID
//   <req_id>[@resp_id] scan <did_lo> <did_hi> [步长]   批量 0x22 读 DID，只打印正响应
//     例：uds 7e2 scan f1 00 f1 3f
//
// 响应 ID 未显式给出时，同时接受 req+0x8（常见 0x7E2→0x7EA）与 req+0x10（0x706→0x716）。
// 多帧响应自动回 FlowControl(30 00 00) 并拼接 CF。
void udsSerialCommand(const char* args);
