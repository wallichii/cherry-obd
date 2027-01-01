/* Cherry OBD 查看台：连接 ESP32 串口，实时展示 OBD 工程值与日志 */
(function () {
  'use strict';

  var CS = window.CherrySerial;
  var $ = function (id) { return document.getElementById(id); };

  var connStatus = $('conn-status');
  var connText = $('conn-text');
  var btnConnect = $('btn-connect');
  var notice = $('notice');
  var logBody = $('log-body');
  var emptyHint = $('empty-hint');
  var logTabs = $('log-tabs');
  var chkScroll = $('chk-scroll');
  var btnPause = $('btn-pause');
  var btnClear = $('btn-clear');
  var statCan = $('stat-can');
  var statMiss = $('stat-miss');
  var statUptime = $('stat-uptime');

  var MAX_LOGS = 1500;
  var MAX_DOM_LINES = 1000;
  var STALE_MS = 6000;

  var metrics = {};
  Array.prototype.forEach.call(document.querySelectorAll('.metric'), function (el) {
    metrics[el.getAttribute('data-metric')] = {
      el: el,
      valueEl: el.querySelector('.m-value'),
      ts: 0,
      lastValue: null
    };
  });

  var connection = null;
  var reader = new CS.LineReader();
  var logs = [];
  var filter = 'all';
  var paused = false;
  var canCount = 0;
  var missCount = 0;
  var connectedAt = 0;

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

  if (!CS.isSupported()) {
    btnConnect.textContent = '不支持串口';
    btnConnect.disabled = true;
    showNotice('当前浏览器不支持 Web Serial。请使用桌面版 Chrome / Edge，通过 http://localhost 访问（file:// 可能被限制）。');
  }

  function removeHint() {
    if (emptyHint && emptyHint.parentNode) emptyHint.parentNode.removeChild(emptyHint);
  }

  function makeLogNode(entry) {
    var div = document.createElement('div');
    div.className = 'log-line ' + (entry.type === 'miss' ? 'miss' : entry.type);
    var ts = document.createElement('span');
    ts.className = 'ts';
    ts.textContent = CS.formatTime(entry.ts);
    div.appendChild(ts);
    div.appendChild(document.createTextNode(entry.text));
    return div;
  }

  function pruneLogDom() {
    while (logBody.children.length > MAX_DOM_LINES) {
      logBody.removeChild(logBody.firstElementChild);
    }
  }

  function scrollToBottomIfNeeded() {
    if (chkScroll.checked) logBody.scrollTop = logBody.scrollHeight;
  }

  function rebuildLog() {
    logBody.innerHTML = '';
    var list = logs.filter(function (e) {
      return filter === 'all' || e.type === filter || (filter === 'sys' && e.type === 'miss');
    });
    var frag = document.createDocumentFragment();
    list.slice(-MAX_DOM_LINES).forEach(function (e) { frag.appendChild(makeLogNode(e)); });
    logBody.appendChild(frag);
    if (!list.length) {
      var hint = document.createElement('div');
      hint.className = 'empty-hint';
      hint.textContent = '当前分类暂无日志';
      logBody.appendChild(hint);
    }
    scrollToBottomIfNeeded();
  }

  function pushLog(type, text) {
    var entry = { ts: new Date(), type: type, text: text };
    logs.push(entry);
    if (logs.length > MAX_LOGS) logs.shift();
    removeHint();
    if (paused) return;
    if (filter !== 'all' && filter !== type) return;
    logBody.appendChild(makeLogNode(entry));
    pruneLogDom();
    scrollToBottomIfNeeded();
  }

  function updateMetric(obd) {
    var m = metrics[obd.key];
    if (!m) return;
    m.ts = Date.now();
    if (m.lastValue === null || m.lastValue !== obd.value) {
      m.lastValue = obd.value;
      m.valueEl.textContent = String(obd.value);
    }
    m.el.classList.remove('stale');
    m.el.classList.add('live');
  }

  function handleLine(line) {
    if (!line) return;
    var can = CS.parseCanLine(line);
    if (can) {
      canCount++;
      statCan.textContent = String(canCount);
      pushLog('can', '[CAN] id=0x' + can.id + ' dlc=' + can.dlc + ' data=' + can.data.join(' '));
      return;
    }
    var miss = CS.parseMissLine(line);
    if (miss) {
      missCount++;
      statMiss.textContent = String(missCount);
      pushLog('sys', line);
      return;
    }
    var obd = CS.parseObdLine(line);
    if (obd) {
      updateMetric(obd);
      pushLog('obd', line);
      return;
    }
    pushLog('sys', line);
  }

  // 定期刷新卡片陈旧状态与运行时长
  setInterval(function () {
    var now = Date.now();
    Object.keys(metrics).forEach(function (k) {
      var m = metrics[k];
      if (m.ts && now - m.ts > STALE_MS) {
        m.el.classList.add('stale');
        m.el.classList.remove('live');
      }
    });
    if (connectedAt) {
      var s = Math.floor((now - connectedAt) / 1000);
      statUptime.textContent =
        String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
    }
  }, 500);

  btnConnect.addEventListener('click', async function () {
    if (connection) {
      setConn('busy', '断开中…');
      var cur = connection;
      connection = null;
      connectedAt = 0;
      try { await cur.close(); } catch (e) { /* ignore */ }
      setConn('off', '未连接');
      pushLog('sys', '串口已断开');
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
          connectedAt = 0;
          setConn('off', '已断开');
          pushLog('sys', '串口连接已断开');
        }
      );
      connectedAt = Date.now();
      setConn('online', '已连接 · 115200');
      pushLog('sys', '串口已连接，等待固件输出…');
    } catch (err) {
      connection = null;
      connectedAt = 0;
      setConn('off', '未连接');
      if (err && err.name === 'NotFoundError') return; // 用户取消选择
      showNotice('串口连接失败：' + (err && err.message ? err.message : err));
    }
  });

  logTabs.addEventListener('click', function (ev) {
    var btn = ev.target.closest('.tab');
    if (!btn) return;
    Array.prototype.forEach.call(logTabs.querySelectorAll('.tab'), function (t) {
      t.classList.toggle('active', t === btn);
    });
    filter = btn.getAttribute('data-filter');
    rebuildLog();
  });

  btnPause.addEventListener('click', function () {
    paused = !paused;
    btnPause.textContent = paused ? '继续' : '暂停';
    btnPause.classList.toggle('active', paused);
    if (!paused) rebuildLog();
  });

  btnClear.addEventListener('click', function () {
    logs = [];
    logBody.innerHTML = '';
    canCount = 0;
    missCount = 0;
    statCan.textContent = '0';
    statMiss.textContent = '0';
  });
})();
