/* Cherry OBD 本机调试台 - 固件运行日志拉取/过滤/导出
 * 固件命令：log（全部）/ log N（最近N行）/ log clear（清空）
 * 行格式：b<boot> +<uptime秒> [TAG] 消息，跨开机按 boot+秒排序 */
(function () {
  'use strict';

  var CS = window.CherrySerial;
  var conn = null;
  var capturing = false;
  var captured = [];        // 本次拉取捕获的日志行（不含标记行）
  var logText = '';         // 拉取结果全文（下载用）
  var activeTag = '';

  var elStatus = document.getElementById('conn-text');
  var elStatusWrap = document.getElementById('conn-status');
  var elNotice = document.getElementById('notice');
  var elBody = document.getElementById('log-body');
  var elEmpty = document.getElementById('empty-hint');
  var elCapture = document.getElementById('capture-state');
  var chkScroll = document.getElementById('chk-scroll');

  function showNotice(text) {
    elNotice.textContent = text;
    elNotice.hidden = false;
    window.clearTimeout(showNotice._t);
    showNotice._t = window.setTimeout(function () {
      elNotice.hidden = true;
    }, 5000);
  }

  function setConnected(ok, text) {
    elStatusWrap.classList.toggle('connected', ok);
    elStatus.textContent = text;
    document.getElementById('btn-connect').textContent = ok ? '断开' : '连接串口';
  }

  function scrollDown() {
    if (chkScroll.checked) elBody.scrollTop = elBody.scrollHeight;
  }

  // 日志行样式：TAG 着色
  function tagOf(line) {
    var m = /\[(BLE|CAN|SYS|MOCK)\]/.exec(line);
    return m ? m[1] : '';
  }

  function matchesFilter(line) {
    if (!activeTag) return true;
    return tagOf(line) === activeTag;
  }

  var viewLines = [];  // 当前视图中的行（受过滤影响）

  function renderLine(line) {
    if (elEmpty && elEmpty.parentNode) {
      elEmpty.parentNode.removeChild(elEmpty);
      elEmpty = null;
    }
    var div = document.createElement('div');
    div.className = 'log-line tag-' + (tagOf(line) || 'plain');
    div.textContent = line;
    if (!matchesFilter(line)) div.hidden = true;
    viewLines.push({ el: div, tag: tagOf(line) });
    elBody.appendChild(div);
    // 视图行数上限，防止长时间运行撑爆DOM
    if (viewLines.length > 5000) {
      var old = viewLines.shift();
      if (old.el.parentNode) old.el.parentNode.removeChild(old.el);
    }
    scrollDown();
  }

  function refreshFilter() {
    viewLines.forEach(function (it) {
      it.el.hidden = !(activeTag === '' || it.tag === activeTag);
    });
  }

  function updateStats() {
    var boots = {};
    var first = null;
    var last = null;
    captured.forEach(function (line) {
      var m = /^b(\d+) \+(\d+)/.exec(line);
      if (!m) return;
      boots[m[1]] = true;
      var sec = parseInt(m[2], 10);
      if (first === null || sec < first) first = sec;
      if (last === null || sec > last) last = sec;
    });
    document.getElementById('stat-lines').textContent = String(captured.length);
    document.getElementById('stat-boots').textContent = String(Object.keys(boots).length);
    document.getElementById('stat-first').textContent = first === null ? '--' : '+' + first + 's';
    document.getElementById('stat-last').textContent = last === null ? '--' : '+' + last + 's';
  }

  function isLogMarker(line) {
    return line === '--- LOG START ---' || line === '--- LOG END ---' ||
      /^\[LOG\]/.test(line);
  }

  function finishCapture() {
    capturing = false;
    logText = captured.join('\n') + (captured.length ? '\n' : '');
    elCapture.textContent = '已捕获 ' + captured.length + ' 行';
    updateStats();
  }

  function onLine(line) {
    if (capturing) {
      if (line === '--- LOG END ---') {
        finishCapture();
        return;
      }
      if (!isLogMarker(line)) captured.push(line);
    }
    renderLine(line);
  }

  function onText(text) {
    reader.push(text).forEach(onLine);
  }

  var reader = new CS.LineReader();

  async function pull(cmd) {
    if (!conn) {
      showNotice('请先连接串口');
      return;
    }
    captured = [];
    capturing = true;
    elCapture.textContent = '拉取中…';
    try {
      await conn.write(cmd + '\r');
    } catch (e) {
      capturing = false;
      elCapture.textContent = '拉取失败';
      showNotice('写入串口失败：' + e.message);
      return;
    }
    // 超时兜底（设备无响应时不至于一直转圈）
    window.clearTimeout(pull._t);
    pull._t = window.setTimeout(function () {
      if (capturing) {
        finishCapture();
        showNotice('拉取超时：设备未返回 LOG END（可能固件版本过低无日志功能）');
      }
    }, 30000);
  }

  document.getElementById('btn-pull-all').addEventListener('click', function () {
    pull('log');
  });
  document.getElementById('btn-pull-100').addEventListener('click', function () {
    pull('log 100');
  });
  document.getElementById('btn-pull-1000').addEventListener('click', function () {
    pull('log 1000');
  });

  document.getElementById('btn-download').addEventListener('click', function () {
    if (!logText) {
      showNotice('还没有拉取到日志');
      return;
    }
    var d = new Date();
    var name = 'cherry-obd-log-' + d.getFullYear() +
      String(d.getMonth() + 1).padStart(2, '0') +
      String(d.getDate()).padStart(2, '0') + '-' +
      String(d.getHours()).padStart(2, '0') +
      String(d.getMinutes()).padStart(2, '0') + '.txt';
    var blob = new Blob([logText], { type: 'text/plain;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    URL.revokeObjectURL(a.href);
  });

  document.getElementById('btn-clear-dev').addEventListener('click', function () {
    if (!conn) {
      showNotice('请先连接串口');
      return;
    }
    if (!window.confirm('确认清空设备上的全部固化日志？此操作不可恢复。')) return;
    conn.write('log clear\r').catch(function (e) {
      showNotice('写入失败：' + e.message);
    });
  });

  document.getElementById('btn-clear-view').addEventListener('click', function () {
    viewLines.forEach(function (it) {
      if (it.el.parentNode) it.el.parentNode.removeChild(it.el);
    });
    viewLines = [];
  });

  document.getElementById('tag-tabs').addEventListener('click', function (e) {
    var btn = e.target.closest('.tab');
    if (!btn) return;
    document.querySelectorAll('#tag-tabs .tab').forEach(function (t) {
      t.classList.remove('active');
    });
    btn.classList.add('active');
    activeTag = btn.getAttribute('data-tag') || '';
    refreshFilter();
  });

  document.getElementById('btn-connect').addEventListener('click', async function () {
    if (conn) {
      try { await conn.close(); } catch (e) { /* ignore */ }
      conn = null;
      setConnected(false, '未连接');
      return;
    }
    try {
      conn = await CS.openPort(onText, function () {
        conn = null;
        setConnected(false, '设备断开');
      });
      setConnected(true, '已连接 ' + CS.BAUD_RATE);
      // 连接后自动拉取一次最近100行
      pull('log 100');
    } catch (e) {
      showNotice(e.message);
    }
  });
})();
