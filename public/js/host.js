'use strict';

/* 主播端:抓屏 + 对每个观众建立 P2P 连接 */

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

  /** HTTPS 中继推流:每段 4 秒,段首 init 分片自带编解码头+关键帧。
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
            videoBitsPerSecond: 1200000,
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
          rec.start(1000);
          await sleep(4000);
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
    for (const t of stream.getTracks()) pc.addTrack(t, stream);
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
