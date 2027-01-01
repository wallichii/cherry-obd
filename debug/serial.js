/* Cherry OBD 本机调试台 - Web Serial 与固件输出解析公共封装 */
(function (global) {
  'use strict';

  var BAUD_RATE = 115200;

  function isSupported() {
    return typeof navigator !== 'undefined' && 'serial' in navigator;
  }

  // 按行切分串口文本流
  function LineReader() {
    this.buffer = '';
  }
  LineReader.prototype.push = function (text) {
    this.buffer += text;
    var lines = [];
    var idx;
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      var line = this.buffer.slice(0, idx);
      if (line.charAt(line.length - 1) === '\r') line = line.slice(0, -1);
      lines.push(line);
      this.buffer = this.buffer.slice(idx + 1);
    }
    // 防止异常长行把缓冲撑爆
    if (this.buffer.length > 4096) this.buffer = '';
    return lines;
  };

  async function openPort(onText, onDisconnect) {
    if (!isSupported()) {
      throw new Error('当前浏览器不支持 Web Serial，请使用桌面版 Chrome / Edge，并通过 http://localhost 访问本页');
    }
    var port = await navigator.serial.requestPort();
    await port.open({ baudRate: BAUD_RATE });

    var decoder = new TextDecoderStream();
    var readableClosed = port.readable.pipeTo(decoder.writable);
    var reader = decoder.readable.getReader();
    var writer = port.writable.getWriter();
    var encoder = new TextEncoder();
    var closedByUser = false;

    (async function () {
      try {
        for (;;) {
          var r = await reader.read();
          if (r.done) break;
          if (r.value) onText(r.value);
        }
      } catch (err) {
        // 设备拔出或读取中断
      } finally {
        try { reader.releaseLock(); } catch (e) { /* ignore */ }
        try { await readableClosed; } catch (e) { /* ignore */ }
        try { writer.releaseLock(); } catch (e) { /* ignore */ }
        try { await port.close(); } catch (e) { /* ignore */ }
        if (!closedByUser && onDisconnect) onDisconnect();
      }
    })();

    return {
      port: port,
      write: async function (text) {
        await writer.write(encoder.encode(text));
      },
      close: async function () {
        closedByUser = true;
        try { await reader.cancel(); } catch (e) { /* ignore */ }
        try { writer.releaseLock(); } catch (e) { /* ignore */ }
      }
    };
  }

  // 固件原始帧输出：[CAN] id=0x1A4 dlc=8 data=01 02 03 04 05 06 07 08
  function parseCanLine(line) {
    var m = /^\[CAN\]\s+id=0x([0-9A-Fa-f]+)\s+dlc=(\d+)\s+data=(.*)$/.exec(line);
    if (!m) return null;
    var id = m[1].toUpperCase();
    var dlc = parseInt(m[2], 10);
    var raw = m[3].trim();
    var data = raw === '' ? [] : raw.split(/\s+/).map(function (b) { return b.toUpperCase(); });
    return { id: id, dlc: dlc, data: data };
  }

  // 固件 OBD 工程值输出：转速: 1234.5 rpm / 车速: 32 km/h / 冷却液温度: 85 ℃ ...
  var METRIC_KEYS = {
    '转速': 'rpm',
    '车速': 'speed',
    '冷却液温度': 'coolant',
    '控制模块电压': 'voltage',
    '燃油液位': 'fuel'
  };

  function parseObdLine(line) {
    var m = /^(转速|车速|冷却液温度|控制模块电压|燃油液位):\s*([+-]?\d+(?:\.\d+)?)\s*(.*)$/.exec(line);
    if (!m) return null;
    return {
      key: METRIC_KEYS[m[1]],
      label: m[1],
      value: parseFloat(m[2]),
      unit: m[3].trim()
    };
  }

  // PID 无响应：PID 0x0C(转速) 无响应
  function parseMissLine(line) {
    var m = /^PID\s+0x([0-9A-Fa-f]{2})\(([^)]*)\)\s*无响应/.exec(line);
    if (!m) return null;
    return { pid: m[1].toUpperCase(), name: m[2] };
  }

  // 过滤输入："0x3A4, 3B2" -> Set(['3A4','3B2'])
  function parseIdFilter(text) {
    var set = {};
    String(text || '').split(/[\s,;，；]+/).forEach(function (tok) {
      var t = tok.trim().replace(/^0x/i, '');
      if (/^[0-9A-Fa-f]{1,8}$/.test(t)) set[t.toUpperCase()] = true;
    });
    return set;
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function pad3(n) {
    return String(n).padStart(3, '0');
  }

  function formatTime(d) {
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()) + '.' + pad3(d.getMilliseconds());
  }

  function formatDateTime(d) {
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' +
      pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()) + '.' + pad3(d.getMilliseconds());
  }

  global.CherrySerial = {
    BAUD_RATE: BAUD_RATE,
    isSupported: isSupported,
    LineReader: LineReader,
    openPort: openPort,
    parseCanLine: parseCanLine,
    parseObdLine: parseObdLine,
    parseMissLine: parseMissLine,
    parseIdFilter: parseIdFilter,
    formatTime: formatTime,
    formatDateTime: formatDateTime
  };
})(typeof window !== 'undefined' ? window : globalThis);
