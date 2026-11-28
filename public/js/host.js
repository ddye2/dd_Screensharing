'use strict';

/* 主播端:抓屏 + 对每个观众建立 P2P 连接 + 远程控制转发 */

const AGENT_URL = 'http://127.0.0.1:8765/inject';

// 画质档位:P2P = 发送端 maxBitrate;中继 = 推流录制码率
const QUALITY_MAX = { low: 1500000, medium: 4000000, high: 10000000 };
const QUALITY_RELAY = { low: 1000000, medium: 3000000, high: 6000000 };

const code = (location.pathname.split('/')[2] || '').toLowerCase();
el('#room-code').textContent = code || '——';

const creds = JSON.parse(sessionStorage.getItem(`peek:host:${code}`) || 'null');

const overlay = el('#overlay');
const ovEmoji = el('#ov-emoji');
const ovTitle = el('#ov-title');
const ovSub = el('#ov-sub');
const btnShare = el('#btn-share');
const hostStatus = el('#host-status');

if (!code || !creds) {
  ovEmoji.textContent = '🔒';
  ovTitle.textContent = '主播凭证缺失';
  ovSub.textContent = '这一页需要从首页「发起共享」进入。请回到首页创建房间。';
  btnShare.hidden = true;
} else {
  init();
}

function init() {
  const room = new Room(code, creds.clientId, creds.hostToken);
  /** viewerId -> RTCPeerConnection */
  const pcs = new Map();
  let stream = null;
  let sharing = false;
  let qualityLevel = 'medium';
  let relayBitrate = QUALITY_RELAY.medium;
  /** 当前在线观众(以服务器 roster 为唯一事实源) */
  let viewersOnline = [];

  room.connect();
  initChat(room, '#chat-list', '#chat-form', '#chat-input');

  room.on('_error', () => {
    if (room.es && room.es.readyState === EventSource.CLOSED) {
      setHint('❌ 连接已断开:请刷新本页;若房间已过期,请回首页重新发起共享', true);
    } else {
      setHint('⚠️ 网络连接中断,正在自动重连…');
    }
  });
  room.on('roster', async (m) => {
    setHint('');
    viewersOnline = m.viewers;
    el('#viewer-count').textContent = m.viewers.length;
    const list = el('#viewer-list');
    const empty = el('#viewer-empty');
    if (m.viewers.length === 0) {
      if (!empty) {
        list.innerHTML = '<li class="muted-line" id="viewer-empty">还没有人加入,把邀请链接发给朋友吧</li>';
      }
    } else {
      list.innerHTML = '';
      for (const v of m.viewers) {
        const li = document.createElement('li');
        li.textContent = `👤 ${v.name}`;
        list.appendChild(li);
      }
    }

    // 清理已离开观众的连接(断线换 id 重入时,旧连接不会自己消失)
    for (const [vid, pc] of pcs) {
      if (!viewersOnline.some((v) => v.id === vid)) {
        pc.close();
        pcs.delete(vid);
      }
    }
    // 对还没有连接的在线观众补发 offer。
    // 观众的 SSE 接入必然触发一次 roster,此时定向信令不会丢;
    // 也覆盖"观众先进入、主播后开始共享"的顺序。
    if (sharing && stream) {
      for (const v of viewersOnline) await offerTo(v.id);
    }
  });

  // 观众进来的提示;连接交给上面的 roster 逻辑
  room.on('peer-join', (m) => {
    setHint(`👋 ${m.name} 进入了房间`);
  });

  room.on('peer-leave', (m) => {
    const pc = pcs.get(m.viewerId);
    if (pc) {
      pc.close();
      pcs.delete(m.viewerId);
    }
  });

  // ---- 远程控制:审批 + 输入转发到本机 agent ----
  let ctlReqId = null;
  let agentFails = 0;
  let agentHintAt = 0;

  room.on('control-request', (m) => {
    ctlReqId = m.viewerId;
    el('#ctl-req-name').textContent = m.name || '观众';
    el('#ctl-modal').hidden = false;
    // 审批前先确认本机注入服务是否在线,避免"批了也控制不了"
    const st = el('#ctl-agent-status');
    st.className = 'agent-status';
    st.textContent = '本机控制服务:检查中…';
    fetch(AGENT_URL.replace('/inject', '/health'), { signal: AbortSignal.timeout(800) })
      .then((r) => r.json())
      .then(() => {
        st.className = 'agent-status ok';
        st.textContent = '本机控制服务:● 运行中';
      })
      .catch(() => {
        st.className = 'agent-status bad';
        st.textContent = '本机控制服务:○ 未启动(请先运行 peek/agent/start-agent.bat)';
      });
  });

  room.on('control-state', (m) => {
    ctlGrantedId = m.grantedTo || null;
    el('#ctl-pill').hidden = !m.grantedTo;
    el('#ctl-name').textContent = m.name || '观众';
  });

  // SSE('input')与 DataChannel 共用:解析并转发到本机 agent
  // 安全校验:server 端校验只覆盖 POST 路径,DC 直达必须由主播端二次校验
  // (观众被收回控制权后其 DC 可能仍开着,恶意客户端可无视收回指令继续发送)
  let ctlGrantedId = null;

  function handleInputPayload(raw, viewerId) {
    if (viewerId && viewerId !== ctlGrantedId) return;
    let m;
    try {
      m = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      return;
    }
    if (!m || !Array.isArray(m.events) || !m.events.length) return;
    fetch(AGENT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: m.events, streamW: m.streamW, streamH: m.streamH }),
      signal: AbortSignal.timeout(1000),
    })
      .then(() => {
        agentFails = 0;
      })
      .catch(() => {
        agentFails++;
        if (agentFails >= 3 && Date.now() - agentHintAt > 10000) {
          agentHintAt = Date.now();
          setHint('⚠️ 本机控制服务未启动:在被控电脑上运行 peek/agent/start-agent.bat', true);
        }
      });
  }

  room.on('input', (m) => handleInputPayload(m));

  // 观众画质切换:P2P 调发送端码率;中继重启推流录制器
  room.on('quality', (m) => {
    qualityLevel = QUALITY_MAX[m.level] ? m.level : 'medium';
    relayBitrate = QUALITY_RELAY[qualityLevel];
    for (const [, c] of pcs) {
      for (const sender of c.getSenders()) {
        if (sender.track && sender.track.kind === 'video') {
          const p = sender.getParameters();
          if (!p.encodings || !p.encodings.length) p.encodings = [{}];
          p.encodings[0].maxBitrate = QUALITY_MAX[qualityLevel];
          sender.setParameters(p).catch(() => {});
        }
      }
    }
    if (relayStopper && stream) {
      relayStopper();
      relayStopper = startRelay();
    }
    setHint('🎨 画质已切换:' + qualityLevel);
  });

  el('#btn-ctl-allow').addEventListener('click', async () => {
    el('#ctl-modal').hidden = true;
    try {
      await jfetch(`/api/rooms/${code}/control-grant`, {
        method: 'POST',
        body: { from: creds.clientId, viewerId: ctlReqId },
      });
      setHint('🎮 已允许远程控制,对方现在可以操作你的电脑;随时点「断开」收回');
    } catch (e) {
      toast('批准失败:' + e.message);
    }
  });

  el('#btn-ctl-deny').addEventListener('click', () => {
    el('#ctl-modal').hidden = true;
    jfetch(`/api/rooms/${code}/control-deny`, {
      method: 'POST',
      body: { from: creds.clientId, viewerId: ctlReqId },
    }).catch(() => {});
  });

  el('#btn-ctl-cut').addEventListener('click', () => {
    jfetch(`/api/rooms/${code}/control-revoke`, {
      method: 'POST',
      body: { from: creds.clientId },
    }).catch(() => {});
    setHint('已断开远程控制');
  });

  room.on('signal', (m) => onSignal(m));

  async function onSignal({ from, data }) {
    if (!data) return;
    if (data.kind === 'answer') {
      const pc = pcs.get(from);
      if (pc && pc.signalingState !== 'stable') {
        await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
      }
    } else if (data.kind === 'candidate') {
      const pc = pcs.get(from);
      if (pc) {
        try {
          await pc.addIceCandidate(data.candidate);
        } catch (e) {
          console.warn('addIceCandidate:', e.message);
        }
      }
    }
  }

  /** HTTPS 中继推流:每段 2 秒,段首 init 分片自带编解码头+关键帧。
   *  服务器把它原样转发给 P2P 打洞失败、降级为中继模式的观众。 */
  let relayStopper = null;

  function startRelay() {
    let stopped = false;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    // 按实际音轨选编码:纯视频流若声明 opus,观众端 MSE 会因缺轨而 append 失败
    const hasAudio = stream.getAudioTracks().length > 0;
    const mime =
      hasAudio && MediaRecorder.isTypeSupported('video/webm;codecs=vp8,opus')
        ? 'video/webm;codecs=vp8,opus'
        : MediaRecorder.isTypeSupported('video/webm;codecs=vp8')
        ? 'video/webm;codecs=vp8'
        : 'video/webm';
    (async () => {
      let seg = 0;
      while (!stopped) {
        seg++;
        let rec;
        try {
          rec = new MediaRecorder(stream, {
            mimeType: mime,
            videoBitsPerSecond: relayBitrate,
            audioBitsPerSecond: 64000,
          });
        } catch (e) {
          console.warn('MediaRecorder unavailable:', e.message);
          return;
        }
        let first = true;
        rec.ondataavailable = async (e) => {
          if (stopped || !e.data || !e.data.size) return;
          const init = first;
          first = false;
          try {
            await fetch(
              `/api/rooms/${code}/push?token=${creds.hostToken}&seg=${seg}&init=${init ? 1 : 0}&ac=${hasAudio ? 1 : 0}`,
              { method: 'POST', body: e.data }
            );
          } catch {}
        };
        try {
          rec.start(250);
          await sleep(2000);
          rec.stop();
          await sleep(150); // 等最后一个分片派发完
        } catch {
          return;
        }
      }
    })();
    return () => {
      stopped = true;
    };
  }

  async function offerTo(viewerId) {
    if (pcs.has(viewerId)) return; // 已有连接
    const pc = new RTCPeerConnection(RTC_CONFIG);
    pcs.set(viewerId, pc);
    // 输入事件 DataChannel(≈1 RTT,替代 HTTP 转发;未连通时观众回落 POST)
    const dc = pc.createDataChannel('input', { ordered: true });
    dc.onmessage = (e) => handleInputPayload(e.data, viewerId);
    for (const t of stream.getTracks()) {
      const sender = pc.addTrack(t, stream);
      // 提高视频码率上限(浏览器默认自适应偏保守,1080p/2K 会提前降质);
      // 上限不是保底,带宽不足时编码器仍会自动下调
      if (t.kind === 'video') {
        const p = sender.getParameters();
        if (!p.encodings || !p.encodings.length) p.encodings = [{}];
        p.encodings[0].maxBitrate = QUALITY_MAX[qualityLevel];
        sender.setParameters(p).catch(() => {});
      }
    }
    pc.onicecandidate = (e) => {
      if (e.candidate) room.send(viewerId, { kind: 'candidate', candidate: candJson(e.candidate) });
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') setHint('✅ 已有观众连上,画面正在直连传输');
      if (pc.connectionState === 'failed') {
        setHint('⚠️ 有观众的网络无法建立直连(严格 NAT),对方可能看不到画面', true);
      }
    };
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    room.send(viewerId, { kind: 'offer', sdp: pc.localDescription });
  }

  async function startShare() {
    let s;
    try {
      s = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 30 },
        audio: true, // 标签页/系统声音(浏览器支持时)
      });
    } catch {
      setHint('未选择共享内容,可以再试一次');
      return;
    }
    stream = s;
    sharing = true;
    el('#preview').srcObject = s;
    relayStopper = startRelay();
    overlay.hidden = true;
    el('#live-pill').hidden = false;
    el('#btn-stop').hidden = false;
    s.getVideoTracks()[0].addEventListener('ended', stopShare);
    // 给所有在线观众发 offer(pcs 为空不代表没人:观众可能早已在房间里等着)
    for (const v of viewersOnline) await offerTo(v.id);
  }

  function stopShare() {
    if (!stream) return;
    if (relayStopper) {
      relayStopper();
      relayStopper = null;
      fetch(`/api/rooms/${code}/relay-stop?token=${creds.hostToken}`, { method: 'POST' }).catch(() => {});
    }
    // 停止共享的同时收回远程控制权
    jfetch(`/api/rooms/${code}/control-revoke`, {
      method: 'POST',
      body: { from: creds.clientId },
    }).catch(() => {});
    for (const [vid, pc] of pcs) {
      room.send(vid, { kind: 'share-stopped' });
      pc.close();
    }
    pcs.clear();
    for (const t of stream.getTracks()) t.stop();
    stream = null;
    sharing = false;
    el('#preview').srcObject = null;
    overlay.hidden = false;
    el('#live-pill').hidden = true;
    el('#btn-stop').hidden = true;
    ovEmoji.textContent = '🎬';
    ovTitle.textContent = '共享已停止';
    ovSub.textContent = '可以重新选择共享内容,观众会自动重新连接';
    setHint('');
  }

  btnShare.addEventListener('click', startShare);
  el('#btn-stop').addEventListener('click', stopShare);

  el('#btn-copy').addEventListener('click', async () => {
    const link = `${location.origin}/v/${code}`;
    (await copyText(link)) ? toast('邀请链接已复制,发给朋友吧 🎉') : toast(link);
  });

  window.addEventListener('beforeunload', () => room.leave());
}

function setHint(text, isErr) {
  hostStatus.textContent = text || '';
  hostStatus.classList.toggle('err', !!isErr);
}
