/* Cherry OBD 绑定码工具：连接串口读取设备标识，按固件同算法生成6位唯一绑定码 */
(function () {
  'use strict';

  var CS = window.CherrySerial;
  var $ = function (id) { return document.getElementById(id); };

  var connStatus = $('conn-status');
  var connText = $('conn-text');
  var btnConnect = $('btn-connect');
  var notice = $('notice');
  var bindCodeEl = $('bind-code');
  var bindHint = $('bind-hint');
  var metaName = $('meta-name');
  var metaMac = $('meta-mac');
  var metaFw = $('meta-fw');
  var btnReload = $('btn-reload');
  var btnCopy = $('btn-copy');
  var btnPrint = $('btn-print');
  var bindLog = $('bind-log');
  var bindLogHint = $('bind-log-hint');
  var labelCode = $('label-code');
  var labelName = $('label-name');
  var labelMac = $('label-mac');

  var ID_LINE_RE = /^\[ID\]\s+mac=([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})\s+name=(\S+)\s+fw=(\S+)/;
  var QUERY_TEXT = 'id\n';
  var QUERY_RETRY_MS = 500;
  var QUERY_MAX_TRIES = 12;

  var connection = null;
  var reader = new CS.LineReader();
  var queryTimer = null;
  var queryTries = 0;
  var deviceInfo = null;

  // 与固件 device_identity.h bindCodeFromMac 保持完全一致的64位混合算法
  var MASK64 = (1n << 64n) - 1n;
  function computeBindCodeFromMac(macStr) {
    var hex = String(macStr || '').replace(/[^0-9a-fA-F]/g, '');
    if (hex.length !== 12) return null;
    var v = BigInt('0x' + hex);
    var x = (v ^ 0x9E3779B97F4A7C15n) & MASK64;
    x = (x * 0xBF58476D1CE4E5B9n) & MASK64;
    x = (x ^ (x >> 30n)) & MASK64;
    x = (x * 0x94D049BB133111EBn) & MASK64;
    x = (x ^ (x >> 31n)) & MASK64;
    return String(x % 1000000n).padStart(6, '0');
  }

  function showNotice(msg) {
    notice.textContent = msg;
    notice.hidden = false;
  }

  function hideNotice() {
    notice.hidden = true;
  }

  function setConn(state, text) {
    connStatus.classList.toggle('online', state === 'online');
    connStatus.classList.toggle('busy', state === 'busy');
    connText.textContent = text;
    btnConnect.textContent = state === 'online' ? '断开串口' : '连接串口';
    btnConnect.disabled = state === 'busy' || !CS.isSupported();
  }

  function setButtons(enabled) {
    btnReload.disabled = !enabled || !connection;
    btnCopy.disabled = !enabled;
    btnPrint.disabled = !enabled;
  }

  function pushLog(text, isId) {
    if (bindLogHint && bindLogHint.parentNode) bindLogHint.parentNode.removeChild(bindLogHint);
    var line = document.createElement('div');
    line.className = 'log-line' + (isId ? ' id' : '');
    line.textContent = text;
    bindLog.appendChild(line);
    while (bindLog.children.length > 240) {
      bindLog.removeChild(bindLog.firstElementChild);
    }
    bindLog.scrollTop = bindLog.scrollHeight;
  }

  function resetInfo(hintText) {
    deviceInfo = null;
    bindCodeEl.textContent = '------';
    bindHint.textContent = hintText || '点击右上角「连接串口」读取适配器信息并生成绑定码';
    metaName.textContent = '--';
    metaMac.textContent = '--';
    metaFw.textContent = '--';
    labelCode.textContent = '------';
    labelName.textContent = '--';
    labelMac.textContent = '--';
    setButtons(false);
  }

  function applyInfo(info) {
    var code = computeBindCodeFromMac(info.mac);
    if (!code) {
      showNotice('MAC 地址格式无效：' + info.mac);
      return;
    }
    deviceInfo = {
      mac: info.mac.toUpperCase(),
      name: info.name,
      fw: info.fw,
      code: code
    };
    stopQuery();
    bindCodeEl.textContent = code;
    bindHint.textContent = '绑定码由该适配器 BLE MAC 唯一派生，请抄录到设备标签';
    metaName.textContent = deviceInfo.name;
    metaMac.textContent = deviceInfo.mac;
    metaFw.textContent = deviceInfo.fw;
    labelCode.textContent = code;
    labelName.textContent = deviceInfo.name;
    labelMac.textContent = deviceInfo.mac;
    setButtons(true);
    btnReload.disabled = !connection;
  }

  function handleLine(line) {
    if (!line) return;
    var m = ID_LINE_RE.exec(line);
    if (m) {
      pushLog(line, true);
      applyInfo({ mac: m[1], name: m[2], fw: m[3] });
      return;
    }
    pushLog(line, false);
  }

  function stopQuery() {
    if (queryTimer) {
      clearInterval(queryTimer);
      queryTimer = null;
    }
  }

  async function queryOnce() {
    if (!connection) return;
    try {
      await connection.write(QUERY_TEXT);
    } catch (e) {
      // 写入失败通常是串口已断开，由读取循环回调处理
    }
  }

  function startQuery() {
    stopQuery();
    queryTries = 0;
    queryOnce();
    queryTimer = setInterval(function () {
      queryTries++;
      if (queryTries >= QUERY_MAX_TRIES || !connection || deviceInfo) {
        stopQuery();
        if (!deviceInfo && connection) {
          bindHint.textContent = '未收到设备响应，请确认已烧录 0.3.0 及以上固件，然后点击「重新读取」';
        }
        return;
      }
      queryOnce();
    }, QUERY_RETRY_MS);
  }

  if (!CS.isSupported()) {
    btnConnect.textContent = '不支持串口';
    btnConnect.disabled = true;
    showNotice('当前浏览器不支持 Web Serial。请使用桌面版 Chrome / Edge，通过 http://localhost 访问（file:// 可能被限制）。');
  }

  btnConnect.addEventListener('click', async function () {
    if (connection) {
      stopQuery();
      setConn('busy', '断开中…');
      var cur = connection;
      connection = null;
      try { await cur.close(); } catch (e) { /* ignore */ }
      setConn('off', '未连接');
      resetInfo('串口已断开，重新连接后生成绑定码');
      return;
    }
    if (!CS.isSupported()) return;
    try {
      hideNotice();
      setConn('busy', '等待选择串口…');
      reader = new CS.LineReader();
      connection = await CS.openPort(
        function (text) {
          reader.push(text).forEach(handleLine);
        },
        function () {
          connection = null;
          stopQuery();
          setConn('off', '已断开');
          resetInfo('串口连接已断开，重新连接后生成绑定码');
        }
      );
      // 若刚打开时未收到上电日志，则主动发送 id 查询，最多重试若干次
      if (!deviceInfo) startQuery();
      setConn('online', '已连接 · 921600');
    } catch (err) {
      connection = null;
      stopQuery();
      setConn('off', '未连接');
      if (err && err.name === 'NotFoundError') return; // 用户取消选择
      showNotice('串口连接失败：' + (err && err.message ? err.message : err));
    }
  });

  btnReload.addEventListener('click', function () {
    if (!connection) return;
    hideNotice();
    startQuery();
  });

  btnCopy.addEventListener('click', async function () {
    if (!deviceInfo) return;
    try {
      await navigator.clipboard.writeText(deviceInfo.code);
      bindHint.textContent = '已复制绑定码 ' + deviceInfo.code;
    } catch (e) {
      bindHint.textContent = '复制失败，请手动抄录：' + deviceInfo.code;
    }
  });

  btnPrint.addEventListener('click', function () {
    if (!deviceInfo) return;
    window.print();
  });
})();
