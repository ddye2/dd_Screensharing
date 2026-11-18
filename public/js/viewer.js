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
      if (!m.hostOnline && !hasStream) {
        showBanner('主播不在线,等他回来…', 0);
      } else if (!m.hostOnline) {
        showBanner('主播暂时离开,画面可能中断', 5000);
      } else if (hasStream) {
        banner.hidden = true;
      }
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
  showBanner(auto ? '🔄 网络无法直连,已自动切换到中继模式(延迟略高)' : '🛰️ 中继模式', 5000);
  if (pc) {
    try {
      pc.close();
    } catch {}
    pc = null;
  }
  hasStream = true;
  overlay.hidden = true;
  el('#live-pill').hidden = false;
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
  if (pc) {
    pc.close();
    pc = null;
  }
  earlyCandidates = [];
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
  pc.onicecandidate = (e) => {
    if (e.candidate) room.send(hostId, { kind: 'candidate', candidate: candJson(e.candidate) });
  };
  pc.ontrack = (e) => {
    video.srcObject = e.streams[0] || new MediaStream(pc.getReceivers().map((r) => r.track));
    hasStream = true;
    overlay.hidden = true;
    el('#live-pill').hidden = false;
    banner.hidden = true;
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
  if (relayAbort) {
    relayAbort.abort();
    relayAbort = null;
  }
  if (pc) {
    pc.close();
    pc = null;
  }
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
