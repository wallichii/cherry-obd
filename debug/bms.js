/* Cherry OBD BMS 嗅探页：监听原始 CAN 帧，按 ID 过滤、统计、导出 */
(function () {
  'use strict';

  var CS = window.CherrySerial;
  var $ = function (id) { return document.getElementById(id); };

  var connStatus = $('conn-status');
  var connText = $('conn-text');
  var btnConnect = $('btn-connect');
  var notice = $('notice');
  var filterInput = $('filter-input');
  var filterMode = $('filter-mode');
  var chkScroll = $('chk-scroll');
  var btnPause = $('btn-pause');
  var btnClear = $('btn-clear');
  var btnExport = $('btn-export');
  var framesBody = $('frames-body');
  var framesHint = $('frames-hint');
  var decodeBody = $('decode-body');
  var idstatsBody = $('idstats-body');
  var idstatsHint = $('idstats-hint');
  var statTotal = $('stat-total');
  var statShown = $('stat-shown');
  var statFps = $('stat-fps');
  var statIds = $('stat-ids');

  var MAX_FRAMES = 50000;
  var MAX_ROWS = 800;

  var connection = null;
  var reader = new CS.LineReader();
  var filterTokens = {};      // { '3A4': true, ... }
  var mode = 'all';
  var paused = false;
  var allFrames = [];         // { time: Date, id, dlc, data }
  var totalFrames = 0;
  var shownFrames = 0;
  var globalRecent = [];
  var stats = {};             // id -> { count, lastData, lastTs, recent, row }
  var statDirty = [];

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

  function removeHint(el) {
    if (el && el.parentNode) el.parentNode.removeChild(el);
  }

  function matches(id) {
    if (mode === 'all') return true;
    if (mode === 'only') return !!filterTokens[id];
    return !filterTokens[id];
  }

  function makeFrameRow(f) {
    var row = document.createElement('div');
    row.className = 'frame-row';

    var t = document.createElement('span');
    t.className = 'f-time';
    t.textContent = CS.formatTime(f.time);

    var id = document.createElement('span');
    id.className = 'f-id';
    id.textContent = '0x' + f.id;

    var dlc = document.createElement('span');
    dlc.className = 'f-dlc';
    dlc.textContent = String(f.dlc);

    var data = document.createElement('span');
    data.className = 'f-data';
    data.textContent = f.data.join(' ');

    row.appendChild(t);
    row.appendChild(id);
    row.appendChild(dlc);
    row.appendChild(data);
    return row;
  }

  function appendFrameRow(f) {
    removeHint(framesHint);
    framesBody.appendChild(makeFrameRow(f));
    while (framesBody.children.length > MAX_ROWS) {
      framesBody.removeChild(framesBody.firstElementChild);
    }
    if (chkScroll.checked) framesBody.scrollTop = framesBody.scrollHeight;
  }

  function rebuildFrames() {
    framesBody.innerHTML = '';
    var last = allFrames.filter(function (f) { return matches(f.id); });
    var frag = document.createDocumentFragment();
    last.slice(-MAX_ROWS).forEach(function (f) { frag.appendChild(makeFrameRow(f)); });
    framesBody.appendChild(frag);
    if (chkScroll.checked) framesBody.scrollTop = framesBody.scrollHeight;
  }

  function rebuildShownCount() {
    shownFrames = allFrames.filter(function (f) { return matches(f.id); }).length;
    statShown.textContent = String(shownFrames);
  }

  function applyFilter() {
    filterTokens = CS.parseIdFilter(filterInput.value);
    mode = filterMode.value;
    rebuildFrames();
    rebuildShownCount();
  }

  function ensureStatRow(id) {
    var st = stats[id];
    if (st.row) return st;
    removeHint(idstatsHint);

    var row = document.createElement('div');
    row.className = 'idstat-row';

    var sId = document.createElement('span');
    sId.className = 's-id';
    sId.textContent = '0x' + id;

    var sCount = document.createElement('span');
    sCount.className = 's-count';
    sCount.textContent = '0';

    var sHz = document.createElement('span');
    sHz.className = 's-hz';
    sHz.textContent = '0';

    var sData = document.createElement('span');
    sData.className = 's-data';
    sData.textContent = '';

    row.appendChild(sId);
    row.appendChild(sCount);
    row.appendChild(sHz);
    row.appendChild(sData);
    row.title = '只看 0x' + id;
    row.addEventListener('click', function () {
      filterInput.value = '0x' + id;
      filterMode.value = 'only';
      applyFilter();
    });
    idstatsBody.appendChild(row);

    st.row = row;
    st.els = { count: sCount, hz: sHz, data: sData };
    return st;
  }

  function markStatDirty(id) {
    var st = stats[id];
    if (!st.dirty) {
      st.dirty = true;
      statDirty.push(id);
    }
  }

  function flushStats() {
    for (var i = 0; i < statDirty.length; i++) {
      var id = statDirty[i];
      var st = stats[id];
      st.dirty = false;
      if (!st.els) continue;
      st.els.count.textContent = String(st.count);
      st.els.hz.textContent = String(st.recent.length);
      st.els.data.textContent = st.lastData.join(' ');
    }
    statDirty.length = 0;
  }

  var rafPending = false;

  // ===== 定稿字段解码面板（表驱动，与固件 bms_data.cpp 一致）=====
  function hex2(v) {
    if (isNaN(v)) return '--';
    var s = (v & 0xff).toString(16).toUpperCase();
    return s.length < 2 ? '0' + s : s;
  }

  function byteAt(st, i) {
    if (!st || !st.lastData || i >= st.lastData.length) return NaN;
    return parseInt(st.lastData[i], 16);
  }

  var STATE403 = { 12: '停放', 13: 'READY', 11: '行驶' };

  var DECODE_TABLE = [
    { id: '450', name: '总压', unit: 'V', need: 4, calc: function (st) { return (byteAt(st, 2) << 8) | byteAt(st, 3); } },
    { id: '450', name: '温度A(÷2−40)', unit: '℃', need: 1, fix: 1, calc: function (st) { return byteAt(st, 0) / 2 - 40; } },
    { id: '403', name: '整车状态', unit: '', need: 1, text: true, calc: function (st) { var v = byteAt(st, 0); return STATE403[v] || ('0x' + hex2(v)); } },
    { id: '403', name: '续航', unit: 'km', need: 5, fix: 1, calc: function (st) { return (((byteAt(st, 3) & 0x0f) << 8) | byteAt(st, 4)) / 10; } },
    { id: '403', name: '瞬时功率', unit: 'kW', need: 8, fix: 2, calc: function (st) { return ((byteAt(st, 6) << 8) | byteAt(st, 7)) / 1000; } },
    { id: '469', name: 'SOC', unit: '%', need: 2, calc: function (st) { return byteAt(st, 1); } },
    { id: '469', name: '电池温度', unit: '℃', need: 5, calc: function (st) { return byteAt(st, 4); } },
    { id: '469', name: '充电标志', unit: '', need: 7, text: true, calc: function (st) { return byteAt(st, 6) === 0x40 ? '充电中' : hex2(byteAt(st, 6)); } },
    { id: '473', name: '充电电流', unit: 'A', need: 2, fix: 1, calc: function (st) { return byteAt(st, 1) / 10; } },
    { id: '392', name: '状态机 b0/b1', unit: '', need: 2, text: true, calc: function (st) { return hex2(byteAt(st, 0)) + ' ' + hex2(byteAt(st, 1)); } }
  ];

  var decodeEls = [];

  function buildDecodeRows() {
    DECODE_TABLE.forEach(function (row) {
      var item = document.createElement('div');
      item.className = 'decode-item';
      var name = document.createElement('span');
      name.className = 'd-name';
      name.textContent = row.name + ' · 0x' + row.id;
      var val = document.createElement('span');
      val.className = 'd-val';
      val.textContent = '--';
      var meta = document.createElement('span');
      meta.className = 'd-meta';
      meta.textContent = '无数据';
      item.appendChild(name);
      item.appendChild(val);
      item.appendChild(meta);
      decodeBody.appendChild(item);
      decodeEls.push({ def: row, item: item, val: val, meta: meta });
    });
  }

  function refreshDecode(now) {
    for (var i = 0; i < decodeEls.length; i++) {
      var e = decodeEls[i];
      var st = stats[e.def.id];
      var hasData = st && st.count > 0 && st.lastData.length >= e.def.need;
      if (!hasData) {
        e.val.textContent = '--';
        e.meta.textContent = '无数据';
        e.item.classList.remove('stale');
        e.item.classList.remove('active');
        continue;
      }
      var v = e.def.calc(st);
      if (isNaN(v) && !e.def.text) {
        e.val.textContent = '--';
      } else {
        e.val.textContent = e.def.text ? v : (e.def.fix !== undefined ? v.toFixed(e.def.fix) : String(v));
        if (e.def.unit) e.val.textContent += ' ' + e.def.unit;
      }
      var age = Math.round((now - st.lastTs) / 1000);
      var stale = age > 5;
      e.meta.textContent = '0x' + st.lastData.slice(0, e.def.need).join(' ') + ' · ' + age + 's前';
      e.item.classList.toggle('stale', stale);
      e.item.classList.toggle('active', !stale && e.def.id === '473');
    }
  }

  // ===== 差分录制：同一会话按工况分段，导出固件串口原格式 txt =====
  var recPanel = $('rec-tag').closest('.panel');
  var recHint = $('rec-hint');
  var recTag = $('rec-tag');
  var recName = $('rec-name');
  var btnRec = $('btn-rec');
  var btnRecExport = $('btn-rec-export');
  var btnRecClear = $('btn-rec-clear');
  var recDur = $('rec-dur');
  var recFramesEl = $('rec-frames');
  var recSegEl = $('rec-seg');
  var recFpsEl = $('rec-fps');
  var recLog = $('rec-log');

  var REC_MAX_LINES = 600000;   // 总线实测约 220~260 帧/s，够录 ~40min
  var recOn = false;
  var recStartMs = 0;
  var recEndMs = 0;
  var recLines = [];
  var recDropped = 0;
  var recSegments = [];        // { tag, t0, t1, n, els }
  var recRecent = [];

  function recRel(now) {
    return ((now || Date.now()) - recStartMs) / 1000;
  }

  // 段名：填了会话名以它为准（可逐个动作命名），否则用工况下拉
  function curRecTag() {
    var n = recName.value.trim();
    return n ? n.slice(0, 12) : recTag.value;
  }

  function maybeReseg() {
    if (!recOn) return;
    var tag = curRecTag();
    var cur = recSegments.length ? recSegments[recSegments.length - 1] : null;
    if (cur && cur.tag === tag) return;
    openSegment(tag);
  }

  function recDuration() {
    if (recOn) return recRel();
    return recEndMs ? (recEndMs - recStartMs) / 1000 : 0;
  }

  function segEls(seg) {
    if (seg.els) return seg.els;
    removeHint(recHint);
    var row = document.createElement('div');
    row.className = 'seg-row';
    var tag = document.createElement('span');
    tag.className = 'sg-tag';
    tag.textContent = seg.tag;
    var win = document.createElement('span');
    win.className = 'sg-win';
    var n = document.createElement('span');
    n.className = 'sg-n';
    var hz = document.createElement('span');
    hz.className = 'sg-hz';
    var note = document.createElement('span');
    note.className = 'sg-note';
    row.appendChild(tag);
    row.appendChild(win);
    row.appendChild(n);
    row.appendChild(hz);
    row.appendChild(note);
    row.title = '点击清空 ID 过滤（回到全部帧）';
    row.addEventListener('click', function () {
      filterInput.value = '';
      filterMode.value = 'all';
      applyFilter();
    });
    recLog.appendChild(row);
    seg.els = { row: row, win: win, n: n, hz: hz, note: note };
    return seg.els;
  }

  function openSegment(tag) {
    var t = recRel();
    var cur = recSegments.length ? recSegments[recSegments.length - 1] : null;
    if (cur) {
      cur.t1 = t;
      var ce = segEls(cur);
      ce.row.classList.remove('live');
      ce.win.textContent = cur.t0.toFixed(1) + ' → ' + cur.t1.toFixed(1) + ' s';
      if (cur.n === 0) ce.note.textContent = '该段无帧，检查串口';
      else ce.note.textContent = '';
    }
    var seg = { tag: tag, t0: t, t1: t, n: 0, els: null };
    recSegments.push(seg);
    var e = segEls(seg);
    e.row.classList.add('live');
    e.note.textContent = '录制中';
    recRecent.length = 0;
  }

  function recCapture(frame, now) {
    var seg = recSegments.length ? recSegments[recSegments.length - 1] : null;
    if (!seg) return;
    if (recLines.length >= REC_MAX_LINES) {
      recDropped++;
      return;
    }
    var t = recRel(now);
    recLines.push(t.toFixed(3) + ' [CAN] id=0x' + frame.id + ' dlc=' + frame.dlc + ' data=' + frame.data.join(' '));
    seg.n++;
    seg.t1 = t;
    recRecent.push(now);
  }

  function refreshRec(now) {
    while (recRecent.length && now - recRecent[0] > 1000) recRecent.shift();
    recDur.textContent = recDuration().toFixed(1) + ' s';
    recFramesEl.textContent = String(recLines.length) + (recDropped ? ' (+' + recDropped + '丢弃)' : '');
    recFpsEl.textContent = recRecent.length + ' /s';
    var seg = recSegments.length ? recSegments[recSegments.length - 1] : null;
    if (!seg) {
      recSegEl.textContent = '—';
      return;
    }
    recSegEl.textContent = seg.tag + ' ' + seg.n + '帧';
    var e = segEls(seg);
    e.win.textContent = seg.t0.toFixed(1) + ' → ' + seg.t1.toFixed(1) + ' s';
    e.n.textContent = String(seg.n);
    var dur = seg.t1 - seg.t0;
    e.hz.textContent = dur > 0.5 ? (seg.n / dur).toFixed(1) : '0.0';
  }

  function recStamp() {
    var d = new Date();
    var p = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) +
      '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }

  function exportRec() {
    if (!recLines.length) return;
    var first = recSegments.length ? recSegments[0].tag : 'session';
    var raw = recName.value.trim() || (first + '-' + recStamp());
    var safe = raw.replace(/[^\w\u4e00-\u9fa5.-]+/g, '_');
    var lines = ['# cherry-obd BMS 差分录制', '# session: ' + raw];
    recSegments.forEach(function (s) {
      lines.push('# SEG ' + s.tag + ' ' + s.t0.toFixed(3) + ' ' + s.t1.toFixed(3) + ' ' + s.n);
    });
    if (recDropped) lines.push('# dropped ' + recDropped + ' 帧（超过上限 ' + REC_MAX_LINES + '）');
    var blob = new Blob([lines.join('\n') + '\n' + recLines.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'bms_' + safe + '.txt';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }

  function clearRec() {
    recLines = [];
    recDropped = 0;
    recRecent.length = 0;
    recSegments.forEach(function (s) {
      if (s.els && s.els.row.parentNode) s.els.row.parentNode.removeChild(s.els.row);
    });
    recSegments = [];
    recEndMs = 0;
    recDur.textContent = '0.0 s';
    recFramesEl.textContent = '0';
    recFpsEl.textContent = '0 /s';
    recSegEl.textContent = '—';
    btnRecExport.disabled = true;
    recLog.innerHTML = '';
    recHint = document.createElement('div');
    recHint.className = 'empty-hint small';
    recHint.textContent = '录制已清空。';
    recLog.appendChild(recHint);
  }

  function scheduleFlush() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(function () {
      rafPending = false;
      flushStats();
      statTotal.textContent = String(totalFrames);
      statShown.textContent = String(shownFrames);
      var now = Date.now();
      while (globalRecent.length && now - globalRecent[0] > 1000) globalRecent.shift();
      statFps.textContent = globalRecent.length + ' /s';
      statIds.textContent = String(Object.keys(stats).length);
      refreshDecode(now);
      refreshRec(now);
    });
  }

  function onCanFrame(frame) {
    var nowDate = new Date();
    var now = nowDate.getTime();
    frame.time = nowDate;

    totalFrames++;
    allFrames.push(frame);
    if (allFrames.length > MAX_FRAMES) allFrames.shift();

    if (recOn) recCapture(frame, now);

    var st = stats[frame.id];
    if (!st) st = stats[frame.id] = { count: 0, lastData: [], lastTs: 0, recent: [], dirty: false, row: null, els: null };
    ensureStatRow(frame.id);
    st.count++;
    st.lastData = frame.data;
    st.lastTs = now;
    st.recent.push(now);
    while (st.recent.length && now - st.recent[0] > 1000) st.recent.shift();
    markStatDirty(frame.id);

    globalRecent.push(now);

    if (matches(frame.id)) {
      shownFrames++;
      if (!paused) appendFrameRow(frame);
    }
    scheduleFlush();
  }

  function handleLine(line) {
    if (!line) return;
    var can = CS.parseCanLine(line);
    if (can) onCanFrame(can);
  }

  function clearAll() {
    allFrames = [];
    totalFrames = 0;
    shownFrames = 0;
    globalRecent = [];
    stats = {};
    statDirty.length = 0;
    framesBody.innerHTML = '';
    idstatsBody.innerHTML = '';
    idstatsHint = document.createElement('div');
    idstatsHint.className = 'empty-hint small';
    idstatsHint.textContent = '暂无数据';
    idstatsBody.appendChild(idstatsHint);
    statTotal.textContent = '0';
    statShown.textContent = '0';
    statFps.textContent = '0 /s';
    statIds.textContent = '0';
  }

  function exportCsv() {
    var list = allFrames.filter(function (f) { return matches(f.id); });
    var rows = ['time,id,dlc,data'];
    list.forEach(function (f) {
      rows.push(CS.formatDateTime(f.time) + ',0x' + f.id + ',' + f.dlc + ',"' + f.data.join(' ') + '"');
    });
    var blob = new Blob([rows.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    var d = new Date();
    var stamp = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') +
      '-' + String(d.getHours()).padStart(2, '0') + String(d.getMinutes()).padStart(2, '0') + String(d.getSeconds()).padStart(2, '0');
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'bms-frames-' + stamp + '.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }

  btnConnect.addEventListener('click', async function () {
    if (connection) {
      setConn('busy', '断开中…');
      var cur = connection;
      connection = null;
      try { await cur.close(); } catch (e) { /* ignore */ }
      setConn('off', '未连接');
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
          setConn('off', '已断开');
        }
      );
      setConn('online', '已连接 · 921600');
    } catch (err) {
      connection = null;
      setConn('off', '未连接');
      if (err && err.name === 'NotFoundError') return;
      showNotice('串口连接失败：' + (err && err.message ? err.message : err));
    }
  });

  buildDecodeRows();
  $('rec-cap').textContent = String(REC_MAX_LINES);

  filterInput.addEventListener('input', applyFilter);
  filterMode.addEventListener('change', applyFilter);

  btnPause.addEventListener('click', function () {
    paused = !paused;
    btnPause.textContent = paused ? '继续' : '暂停';
    btnPause.classList.toggle('active', paused);
    if (!paused) rebuildFrames();
  });

  btnClear.addEventListener('click', clearAll);
  btnExport.addEventListener('click', exportCsv);

  var recTicker = 0;
  btnRec.addEventListener('click', function () {
    if (!recOn) {
      recOn = true;
      recStartMs = Date.now();
      recEndMs = 0;
      recLines = [];
      recDropped = 0;
      recSegments.forEach(function (s) {
        if (s.els && s.els.row.parentNode) s.els.row.parentNode.removeChild(s.els.row);
      });
      recSegments = [];
      removeHint(recHint);
      openSegment(curRecTag());
      btnRec.textContent = '停止录制';
      btnRec.classList.add('active');
      recPanel.classList.add('recording');
      recTicker = setInterval(scheduleFlush, 500);
      return;
    }
    var seg = recSegments.length ? recSegments[recSegments.length - 1] : null;
    if (seg) {
      seg.t1 = recRel();
      seg.els.row.classList.remove('live');
      seg.els.note.textContent = '已停止';
      seg.els.win.textContent = seg.t0.toFixed(1) + ' → ' + seg.t1.toFixed(1) + ' s';
    }
    recOn = false;
    recEndMs = Date.now();
    clearInterval(recTicker);
    btnRec.textContent = '开始录制';
    btnRec.classList.remove('active');
    recPanel.classList.remove('recording');
    btnRecExport.disabled = recLines.length === 0;
    refreshRec(recEndMs);
    if (!recLines.length) showNotice('本次录制没有收到任何 [CAN] 帧：确认串口已连接、固件在输出原始帧。');
  });

  recTag.addEventListener('change', maybeReseg);
  recName.addEventListener('change', maybeReseg);   // 录制中改会话名 = 切一段（逐项动作命名）

  btnRecExport.addEventListener('click', exportRec);
  btnRecClear.addEventListener('click', function () {
    clearRec();
    if (recOn) {
      recStartMs = Date.now();
      openSegment(curRecTag());
    }
  });
})();
