'use strict';

/* 观众端:加入房间,收到 offer 后建立 P2P 连接收流 */

const code = (location.pathname.split('/')[2] || '').toLowerCase();
el('#room-code').textContent = code || '——';

const video = el('#video');
const overlay = el('#overlay');
const ovEmoji = el('#ov-emoji');
const ovTitle = el('#ov-title');
const ovSub = el('#ov-sub');
const banner = el('#banner');
const joinModal = el('#join-modal');

let room = null;
let pc = null;
let hasStream = false;
let roomInfo = null;
let bannerTimer = 0;
let joinCreds = null; // { name, password },断线重入时复用
let rejoinAttempts = 0;

init();

async function init() {
  if (!code) return fatal('链接不正确', '请从邀请链接进入,或在首页输入房间码');
  try {
    roomInfo = await jfetch(`/api/rooms/${code}`);
  } catch {
    return fatal('房间不存在或已关闭', '和主播确认一下房间码,或让他重新发起共享');
  }
  el('#join-code-label').textContent = code;
  if (roomInfo.hasPassword) el('#pw-wrap').hidden = false;
  el('#name-input').value = localStorage.getItem('peek:name') || '';
  el('#name-input').focus();
}

function fatal(title, sub) {
  ovEmoji.textContent = '🫥';
  ovTitle.textContent = title;
  ovSub.textContent = sub;
  joinModal.hidden = true;
}

el('#btn-join').addEventListener('click', join);
el('#pw-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') join();
});
el('#name-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') el('#pw-wrap').hidden ? join() : el('#pw-input').focus();
});

async function join() {
  const btn = el('#btn-join');
  const status = el('#join-status');
  const name = el('#name-input').value.trim();
  const password = el('#pw-input').value;
  btn.disabled = true;
  status.textContent = '';
  try {
    const d = await jfetch(`/api/rooms/${code}/join`, {
      method: 'POST',
      body: { name, password },
    });
    joinCreds = { name, password };
    localStorage.setItem('peek:name', name);
    joinModal.hidden = true;
    connect(d.clientId);
  } catch (e) {
    status.textContent =
      e.message === 'bad-password'
        ? '密码不对,再试试'
        : e.message === 'room-full'
        ? '房间已满(最多 30 人)'
        : '加入失败:' + e.message;
    btn.disabled = false;
  }
}

function connect(clientId) {
  // 重入时复用同一个 Room 实例,聊天挂件等监听不会重复绑定
  if (!room) {
    room = new Room(code, clientId);
    room.connect();
    initChat(room, '#chat-list', '#chat-form', '#chat-input');

    room.on('_error', () => {
      if (room.es && room.es.readyState === EventSource.CLOSED) {
        // 致命断开(如房间内记录过期):静默重新加入
        if (rejoinAttempts < 5) {
          rejoinAttempts++;
          showBanner('连接断开,正在重新加入…', 0);
          setTimeout(rejoin, 3000);
        } else {
          fatal('连接已断开', '多次重试无效,请刷新页面重新加入');
        }
      } else {
        showBanner('⚠️ 网络连接中断,正在自动重连…', 0);
      }
    });
    room.on('roster', (m) => {
      rejoinAttempts = 0;
      el('#viewer-badge').textContent = `👤 ${Math.max(1, m.viewers.length)}`;
      el('#btn-ctl').hidden = !m.hostOnline;
      if (!m.hostOnline) ctlReset();
      if (!m.hostOnline && !hasStream) {
        showBanner('主播不在线,等他回来…', 0);
      } else if (!m.hostOnline) {
        showBanner('主播暂时离开,画面可能中断', 5000);
      } else if (hasStream) {
        banner.hidden = true;
      }
    });
    room.on('control-state', (m) => {
      if (m.grantedTo === room.clientId) {
        ctlGranted = true;
        ctlPending = false;
        btnCtl.textContent = '🎮 控制中(再点一次交还)';
        btnCtl.classList.add('ctl-active');
        btnCtl.disabled = false;
        stage.classList.add('ctl-capturing');
        stage.focus();
        ctlTimer = setInterval(ctlFlush, 33);
        toast('已获得控制权限:点击画面聚焦后可用键盘,Esc 退出键盘控制');
      } else if (ctlGranted || ctlPending) {
        const had = ctlGranted;
        ctlReset();
        if (had) toast('控制权限已被主播收回');
      }
      if (m.grantedTo && m.grantedTo !== room.clientId) {
        btnCtl.disabled = true;
        btnCtl.textContent = '🎮 他人控制中';
      }
    });
    room.on('control-denied', () => {
      ctlPending = false;
      btnCtl.disabled = false;
      btnCtl.textContent = '🎮 请求控制';
      toast('主播拒绝了控制请求');
    });
    room.on('host-online', () => {
      banner.hidden = true;
    });

    room.on('signal', onSignal);

    window.addEventListener('beforeunload', () => room.leave());
  } else {
    room.clientId = clientId;
    room.connect();
  }
  // ?relay=1 强制中继模式(网络过严时的诊断/兜底入口)
  if (/[?&]relay=1/.test(location.search)) {
    setTimeout(() => startRelayView(false), 1500);
  }
}

/** 用上次的凭证静默重新加入 */
async function rejoin() {
  try {
    const d = await jfetch(`/api/rooms/${code}/join`, {
      method: 'POST',
      body: { name: joinCreds ? joinCreds.name : '', password: joinCreds ? joinCreds.password : '' },
    });
    connect(d.clientId);
  } catch {
    // 房间没了等情况,交给 _error 的重试上限处理
  }
}

/** 收到的 ICE 若早于 remoteDescription 就先缓存 */
let earlyCandidates = [];

/** HTTPS 中继模式:P2P 打洞失败时的保底播放通道 */
let relayAbort = null;
let relayTimer = 0;

function startRelayView(auto) {
  if (relayAbort) return;
  showBanner(
    auto ? '🔄 网络无法直连,已自动切换到中继模式(延迟略高)' : '🛰️ 中继模式',
    5000
  );
  if (pc) {
    try {
      pc.close();
    } catch {}
    pc = null;
  }
  dcInput = null;
  hasStream = true;
  overlay.hidden = true;
  el('#live-pill').hidden = false;
  startRelayChase();
  showQuality(true);
  relayAbort = new AbortController();
  const signal = relayAbort.signal;

  (async () => {
    try {
      // 先拉流:响应头 X-Relay-Codecs 告知主播流的实际编码(有无音轨),
      // 主播未开播时该请求会挂起等待,天然充当"等待开播"
      const resp = await fetch(`/api/rooms/${code}/stream?client=${room.clientId}`, { signal });
      const codecs = resp.headers.get('X-Relay-Codecs') || 'vp8';
      const ms = new MediaSource();
      video.srcObject = null;
      video.src = URL.createObjectURL(ms);
      playVideo();
      await new Promise((r) => ms.addEventListener('sourceopen', r, { once: true }));
      let sb;
      try {
        sb = ms.addSourceBuffer(`video/webm; codecs="${codecs}"`);
      } catch {
        sb = ms.addSourceBuffer('video/webm');
      }
      sb.mode = 'sequence'; // 段切换时按顺序拼接,忽略时间戳跳变
      const queue = [];
      let busy = false;
      const pump = () => {
        if (busy || !queue.length || sb.updating) return;
        busy = true;
        try {
          sb.appendBuffer(queue.shift());
        } catch (e) {
          busy = false;
          // 缓冲区满:丢最旧的 5 秒再试
          try {
            if (sb.buffered.length) sb.remove(Math.max(0, sb.buffered.end(0) - 5), sb.buffered.end(0));
          } catch {}
        }
      };
      sb.addEventListener('updateend', () => {
        busy = false;
        pump();
      });
      const reader = resp.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        queue.push(value);
        pump();
      }
    } catch (e) {
      if (e.name !== 'AbortError') console.warn('relay stream error:', e);
      return;
    }
    teardown('直播已结束', '主播停止了共享或离开了房间');
  })();
}

async function onSignal({ from, data }) {
  if (!data) return;
  if (data.kind === 'offer') {
    await handleOffer(from, data.sdp);
  } else if (data.kind === 'candidate') {
    if (pc && pc.remoteDescription) {
      try {
        await pc.addIceCandidate(data.candidate);
      } catch (e) {
        console.warn('addIceCandidate:', e.message);
      }
    } else {
      earlyCandidates.push(data.candidate);
    }
  } else if (data.kind === 'share-stopped') {
    teardown('主播停止了共享', '等他重新开始,画面会自动出现');
  }
}

async function handleOffer(hostId, sdp) {
  // 中继激活时忽略 P2P offer(强制 ?relay=1 或自动降级后,新 offer 会把
  // MSE 画面替换成 P2P 流造成模式混流;teardown 清掉 relayAbort 后恢复)
  if (relayAbort) return;
  if (pc) {
    pc.close();
    pc = null;
  }
  earlyCandidates = [];
  dcInput = null;
  // P2P 兜底:8 秒内没建立起媒体流,自动降级中继
  clearTimeout(relayTimer);
  if (!relayAbort) {
    relayTimer = setTimeout(() => {
      if (!hasStream) startRelayView(true);
    }, 8000);
  }
  pc = new RTCPeerConnection(RTC_CONFIG);
  pc.onconnectionstatechange = () => {
    if (pc && pc.connectionState === 'failed' && !relayAbort) startRelayView(true);
  };
  // 控制输入 DataChannel(host 侧 offer 前创建):open 后输入走 DC(≈1 RTT)
  pc.ondatachannel = (e) => {
    dcInput = e.channel;
  };
  pc.onicecandidate = (e) => {
    if (e.candidate) room.send(hostId, { kind: 'candidate', candidate: candJson(e.candidate) });
  };
  pc.ontrack = (e) => {
    video.srcObject = e.streams[0] || new MediaStream(pc.getReceivers().map((r) => r.track));
    hasStream = true;
    overlay.hidden = true;
    el('#live-pill').hidden = false;
    banner.hidden = true;
    startP2pMeter();
    showQuality(true);
    playVideo();
  };
  await pc.setRemoteDescription(new RTCSessionDescription(sdp));
  for (const c of earlyCandidates.splice(0)) {
    try {
      await pc.addIceCandidate(c);
    } catch {}
  }
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  room.send(hostId, { kind: 'answer', sdp: pc.localDescription });
}

function teardown(title, sub) {
  clearTimeout(relayTimer);
  clearInterval(chaseTimer);
  clearInterval(meterTimer);
  if (relayAbort) {
    relayAbort.abort();
    relayAbort = null;
  }
  if (pc) {
    pc.close();
    pc = null;
  }
  dcInput = null;
  el('#mode-pill').hidden = true;
  el('#btn-quality').hidden = true;
  video.src = '';
  video.srcObject = null;
  hasStream = false;
  overlay.hidden = false;
  el('#live-pill').hidden = true;
  ovEmoji.textContent = '⏸️';
  ovTitle.textContent = title;
  ovSub.textContent = sub;
}

/** 自动播放策略:先试带声音,不行就静音播 + 提示取消静音 */
async function playVideo() {
  try {
    await video.play();
  } catch {
    video.muted = true;
    try {
      await video.play();
    } catch {}
    showBanner('🔇 浏览器已默认静音,点右上角 🔊 开启声音', 6000);
    el('#btn-mute').textContent = '🔇';
  }
}

function showBanner(text, ms) {
  banner.textContent = text;
  banner.hidden = false;
  clearTimeout(bannerTimer);
  if (ms) bannerTimer = setTimeout(() => (banner.hidden = true), ms);
}

/* ---- 远程控制(ToDesk 式):输入捕获 + 坐标映射 + 批量发送 ---- */

const stage = el('#stage');
const btnCtl = el('#btn-ctl');
let ctlGranted = false;
let ctlPending = false;
let ctlQueue = [];
let ctlTimer = 0;
let ctlLastMove = null;
let ctlPasteMode = false;
let ctlPasteTimer = 0;

function ctlReset() {
  ctlGranted = false;
  ctlPending = false;
  clearInterval(ctlTimer);
  ctlTimer = 0;
  ctlQueue = [];
  ctlLastMove = null;
  stage.classList.remove('ctl-capturing');
  if (document.activeElement === stage) stage.blur();
  btnCtl.textContent = '🎮 请求控制';
  btnCtl.disabled = false;
  btnCtl.classList.remove('ctl-active');
}

btnCtl.addEventListener('click', async () => {
  if (!room || btnCtl.hidden) return;
  if (ctlGranted) {
    // 控制中再点一次 = 主动交还
    ctlReset();
    try {
      await jfetch(`/api/rooms/${code}/control-revoke`, {
        method: 'POST',
        body: { from: room.clientId },
      });
    } catch {}
    return;
  }
  if (ctlPending) return;
  ctlPending = true;
  btnCtl.disabled = true;
  btnCtl.textContent = '⏳ 等待主播批准…';
  try {
    await jfetch(`/api/rooms/${code}/control-request`, {
      method: 'POST',
      body: { from: room.clientId },
    });
    setTimeout(() => {
      if (ctlPending && !ctlGranted) {
        ctlPending = false;
        btnCtl.disabled = false;
        btnCtl.textContent = '🎮 请求控制';
        toast('请求超时,主播可能没看到;可再试一次');
      }
    }, 20000);
  } catch (e) {
    ctlPending = false;
    btnCtl.disabled = false;
    btnCtl.textContent = '🎮 请求控制';
    toast('请求失败:' + e.message);
  }
});

/** 客户端坐标 → 流像素坐标(补偿 object-fit: contain 的 letterbox) */
function ctlMapEvent(e) {
  const rect = video.getBoundingClientRect();
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return null;
  const scale = Math.min(rect.width / vw, rect.height / vh);
  const offX = (rect.width - vw * scale) / 2;
  const offY = (rect.height - vh * scale) / 2;
  const x = Math.round((e.clientX - rect.left - offX) / scale);
  const y = Math.round((e.clientY - rect.top - offY) / scale);
  if (x < 0 || y < 0 || x >= vw || y >= vh) return null;
  return { x, y };
}

function ctlFlush() {
  if (ctlLastMove) {
    ctlQueue.push({ type: 'move', x: ctlLastMove.x, y: ctlLastMove.y });
    ctlLastMove = null;
  }
  if (!ctlQueue.length) return;
  const events = ctlQueue.splice(0, 64);
  const payload = {
    from: room.clientId,
    streamW: video.videoWidth,
    streamH: video.videoHeight,
    events,
  };
  // P2P DataChannel 优先(≈1 RTT);未连通或中继模式回落 POST 转发
  if (dcInput && dcInput.readyState === 'open') {
    try {
      dcInput.send(JSON.stringify(payload));
      return;
    } catch {}
  }
  jfetch(`/api/rooms/${code}/input`, { method: 'POST', body: payload }).catch(() => {});
}

stage.addEventListener('pointermove', (e) => {
  if (!ctlGranted) return;
  const p = ctlMapEvent(e);
  if (p) ctlLastMove = p;
});
stage.addEventListener('pointerdown', (e) => {
  if (!ctlGranted) return;
  e.preventDefault();
  stage.focus();
  const p = ctlMapEvent(e);
  if (p) ctlQueue.push({ type: 'down', button: e.button, x: p.x, y: p.y });
});
stage.addEventListener('pointerup', (e) => {
  if (!ctlGranted) return;
  const p = ctlMapEvent(e);
  if (p) ctlQueue.push({ type: 'up', button: e.button, x: p.x, y: p.y });
});
stage.addEventListener('wheel', (e) => {
  if (!ctlGranted) return;
  e.preventDefault();
  const p = ctlMapEvent(e);
  if (p)
    ctlQueue.push({
      type: 'wheel',
      dx: Math.round(e.deltaX),
      dy: Math.round(e.deltaY),
      x: p.x,
      y: p.y,
    });
}, { passive: false });
stage.addEventListener('contextmenu', (e) => {
  if (ctlGranted) e.preventDefault();
});
window.addEventListener('keydown', (e) => {
  if (!ctlGranted || document.activeElement !== stage) return;
  if (e.code === 'Escape') {
    stage.blur();
    return;
  }
  // Ctrl+V:本机剪贴板文本直传被控端(写入其剪贴板并自动粘贴)
  if ((e.ctrlKey || e.metaKey) && e.code === 'KeyV') {
    e.preventDefault();
    ctlPasteMode = true;
    clearTimeout(ctlPasteTimer);
    ctlPasteTimer = setTimeout(() => (ctlPasteMode = false), 800);
    navigator.clipboard
      .readText()
      .then((text) => {
        if (text) ctlQueue.push({ type: 'paste', text: String(text).slice(0, 32000) });
        else toast('剪贴板里没有文本');
      })
      .catch(() => toast('浏览器拒绝了剪贴板读取,请在权限提示里允许'));
    return;
  }
  e.preventDefault();
  ctlQueue.push({ type: 'keydown', code: e.code });
});
window.addEventListener('keyup', (e) => {
  if (!ctlGranted || document.activeElement !== stage) return;
  if (ctlPasteMode && (e.code === 'KeyV' || e.code.startsWith('Control') || e.code.startsWith('Meta')))
    return; // paste 直传已由被控端自行注入 Ctrl+V,丢弃孤儿 keyup
  e.preventDefault();
  ctlQueue.push({ type: 'keyup', code: e.code });
});

/* ---- 连接模式徽标 / 延迟表 / 画质切换 / 中继追帧 ---- */

const btnQuality = el('#btn-quality');
let dcInput = null;
let chaseTimer = 0;
let chaseStarted = false;
let meterTimer = 0;
const QORDER = ['low', 'medium', 'high'];
const QLABEL = { low: '低', medium: '中', high: '高' };
let quality = 'medium';

function updateMode(text) {
  const p = el('#mode-pill');
  p.textContent = text;
  p.hidden = false;
}

function showQuality(show) {
  btnQuality.hidden = !show;
  btnQuality.textContent = `🎨 画质:${QLABEL[quality]}`;
}

btnQuality.addEventListener('click', async () => {
  quality = QORDER[(QORDER.indexOf(quality) + 1) % QORDER.length];
  btnQuality.textContent = `🎨 画质:${QLABEL[quality]}`;
  try {
    await jfetch(`/api/rooms/${code}/quality`, {
      method: 'POST',
      body: { from: room.clientId, level: quality },
    });
  } catch {}
});

function startP2pMeter() {
  clearInterval(chaseTimer);
  clearInterval(meterTimer);
  updateMode('⚡ P2P 直连');
  meterTimer = setInterval(async () => {
    if (!pc || relayAbort) return;
    try {
      const stats = await pc.getStats();
      let rtt = null;
      stats.forEach((s) => {
        if (s.type === 'candidate-pair' && s.state === 'succeeded' && s.currentRoundTripTime != null)
          rtt = s.currentRoundTripTime;
      });
      if (rtt != null) updateMode(`⚡ P2P 直连 · 延迟≈${Math.round(rtt * 1000)}ms`);
    } catch {}
  }, 2000);
}

/** 中继追帧(dash.js live catch-up 模式):落后时 1.4x 追赶,回到目标恢复 1.0 */
function startRelayChase() {
  clearInterval(meterTimer);
  clearInterval(chaseTimer);
  chaseStarted = false;
  chaseTimer = setInterval(() => {
    if (!video.buffered.length) return;
    const edge = video.buffered.end(video.buffered.length - 1);
    const latency = edge - video.currentTime;
    if (latency > 1.5 && video.playbackRate < 1.4) video.playbackRate = 1.4;
    else if (latency < 0.7 && video.playbackRate > 1) video.playbackRate = 1;
    if (!chaseStarted && latency > 0.2) {
      // 首帧直接跳到 live edge 附近起播,不从 0 开始攒缓冲
      video.currentTime = Math.max(video.buffered.start(0), edge - 0.4);
      chaseStarted = true;
      playVideo();
    }
    updateMode(`🛰️ 中继 · 延迟≈${Math.max(0, latency).toFixed(1)}s`);
  }, 1000);
}

/* ---- 舞台控制 ---- */

el('#btn-mute').addEventListener('click', () => {
  video.muted = !video.muted;
  el('#btn-mute').textContent = video.muted ? '🔇' : '🔊';
});

el('#btn-pip').addEventListener('click', async () => {
  try {
    await video.requestPictureInPicture();
  } catch {
    toast('当前浏览器不支持画中画');
  }
});

el('#btn-fs').addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else el('#stage').requestFullscreen().catch(() => toast('无法进入全屏'));
});
