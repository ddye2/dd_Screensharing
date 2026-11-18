'use strict';

/* 共享工具:fetch 封装、SSE 信令客户端、聊天挂件、toast */

async function jfetch(url, opts = {}) {
  const r = await fetch(url, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  let d = {};
  try {
    d = await r.json();
  } catch {}
  if (!r.ok) {
    throw Object.assign(new Error(d.error || `HTTP ${r.status}`), {
      status: r.status,
      data: d,
    });
  }
  return d;
}

function el(sel) {
  return document.querySelector(sel);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function toast(text) {
  let t = document.querySelector('.toast');
  if (!t) {
    t = document.createElement('div');
    t.className = 'toast';
    document.body.appendChild(t);
  }
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove('show'), 2200);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // http 环境降级
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {}
    ta.remove();
    return ok;
  }
}

const RTC_CONFIG = {
  iceServers: [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun.qq.com:3478', 'stun:stun.miwifi.com:3478'] },
    // 公共 TURN 中继(metered.ca 免费):直连打洞失败时的兜底,
    // TCP/TLS 变体可穿透只放行网页端口的严格网络
    {
      urls: [
        'turn:openrelay.metered.ca:80',
        'turn:openrelay.metered.ca:443?transport=tcp',
        'turns:openrelay.metered.ca:443',
      ],
      username: 'openrelayproject',
      credential: 'openrelayproject',
    },
  ],
};

/** 房间信令客户端:SSE 下行 + POST 上行;主播需带 token */
class Room {
  constructor(code, clientId, hostToken) {
    this.code = code;
    this.clientId = clientId;
    this.hostToken = hostToken || '';
    this.handlers = new Map();
    this.es = null;
  }

  on(type, fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, []);
    this.handlers.get(type).push(fn);
  }

  emit(msg) {
    for (const fn of this.handlers.get(msg.type) || []) fn(msg);
  }

  connect() {
    let url = `/api/rooms/${this.code}/events?client=${encodeURIComponent(this.clientId)}`;
    if (this.hostToken) url += `&token=${encodeURIComponent(this.hostToken)}`;
    this.es = new EventSource(url);
    this.es.onmessage = (e) => {
      try {
        this.emit(JSON.parse(e.data));
      } catch {}
    };
    this.es.onerror = () => this.emit({ type: '_error' });
    return this.es;
  }

  close() {
    if (this.es) this.es.close();
  }

  /** 定向信令(offer/answer/candidate) */
  send(to, data) {
    return jfetch(`/api/rooms/${this.code}/signal`, {
      method: 'POST',
      body: { from: this.clientId, to, data },
    }).catch((e) => console.warn('signal send failed:', e.message));
  }

  chat(text) {
    return jfetch(`/api/rooms/${this.code}/chat`, {
      method: 'POST',
      body: { from: this.clientId, text },
    });
  }

  leave() {
    try {
      navigator.sendBeacon(
        `/api/rooms/${this.code}/leave`,
        JSON.stringify({ from: this.clientId })
      );
    } catch {}
  }
}

/** 聊天挂件:两个房间页共用 */
function initChat(room, listSel, formSel, inputSel) {
  const list = el(listSel);
  const form = el(formSel);
  const input = el(inputSel);

  const empty = document.createElement('li');
  empty.className = 'chat-empty';
  empty.textContent = '还没有消息,打个招呼吧 👋';
  list.appendChild(empty);

  room.on('chat', (m) => {
    if (empty.parentNode) empty.remove();
    const li = document.createElement('li');
    li.className = 'chat-msg';
    li.innerHTML = `<span class="chat-name"></span><span class="chat-text"></span>`;
    li.querySelector('.chat-name').textContent = m.name;
    li.querySelector('.chat-text').textContent = m.text;
    list.appendChild(li);
    list.scrollTop = list.scrollHeight;
    while (list.children.length > 200) list.removeChild(list.firstChild);
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    try {
      await room.chat(text);
    } catch {
      toast('发送失败,稍后再试');
    }
  });
}

/** ICE candidate 序列化(SDP 用的 JSON 形态) */
function candJson(c) {
  if (c && typeof c.toJSON === 'function') return c.toJSON();
  return c;
}
