'use strict';

/**
 * Peek — P2P 私密屏幕共享
 * 零依赖 Node 服务器:静态页面 + 房间管理 + SSE/POST 信令。
 * 架构参考 Piik (https://github.com/TNTcraftHIM/Piik, MIT)。
 *
 * 信令刻意不用 WebSocket(部署在 HTTPS 反代后面时 WS 升级不一定被透传),
 * 改用 SSE 下行 + POST 上行,纯 HTTP,在任何代理下都稳定。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');

const MAX_ROOMS = 500; // 防滥建
const MAX_VIEWERS = 30; // P2P 星型拓扑下主播上行是瓶颈,不宜太多
const MAX_BODY = 64 * 1024; // SDP + ICE 体积很小,64KB 足够
const MAX_EVENTS = 500; // SSE 断线重连时回放的事件数上限
const CLIENT_TOMBSTONE_MS = 60 * 1000; // 断线客户端保留时长(允许刷新/闪断恢复)
const ROOM_TTL_EMPTY_MS = 5 * 60 * 1000; // 无人房间保留时长

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

/** code -> room */
const rooms = new Map();

function id(n) {
  return crypto.randomBytes(n || 12).toString('hex');
}

function genCode() {
  // 去掉易混淆字符(0/o/1/l/i)的 6 位房间码
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  let s = '';
  for (let i = 0; i < 6; i++) s += abc[crypto.randomInt(abc.length)];
  return s;
}

function aliveClients(room) {
  return [...room.clients.values()].filter((c) => c.res && !c.res.destroyed);
}

function rosterEvent(room) {
  const host = [...room.clients.values()].find((c) => c.role === 'host');
  return {
    type: 'roster',
    hostOnline: !!(host && host.res && !host.res.destroyed),
    viewers: aliveClients(room)
      .filter((c) => c.role === 'viewer')
      .map((c) => ({ id: c.id, name: c.name })),
  };
}

function frame(seq, obj) {
  return `id: ${seq}\ndata: ${JSON.stringify(obj)}\n\n`;
}

/** 广播:写入事件历史(断线可回放)+ 推给所有在线客户端 */
function broadcast(room, obj) {
  const seq = ++room.seq;
  const ev = { seq, ...obj };
  room.events.push(ev);
  if (room.events.length > MAX_EVENTS) {
    room.events.splice(0, room.events.length - MAX_EVENTS);
  }
  room.lastActivity = Date.now();
  const f = frame(seq, ev);
  for (const c of aliveClients(room)) c.res.write(f);
}

/** 定向信令:只发给目标客户端,不进历史(内容是即时性的,回放无意义) */
function sendTo(room, toId, obj) {
  const seq = ++room.seq;
  const c = room.clients.get(toId);
  if (c && c.res && !c.res.destroyed) {
    c.res.write(frame(seq, obj));
    return true;
  }
  return false;
}

function readRaw(req, limit) {
  const max = limit || 3 * 1024 * 1024; // 单个媒体分片上限 3MB
  return new Promise((resolve, reject) => {
    const parts = [];
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > max) {
        reject(new Error('payload-too-large'));
        req.destroy();
      } else {
        parts.push(c);
      }
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > MAX_BODY) {
        reject(new Error('payload-too-large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(buf ? JSON.parse(buf) : {});
      } catch (e) {
        reject(new Error('bad-json'));
      }
    });
    req.on('error', reject);
  });
}

/** SSE 接入:回放历史 + 实时推送;断线时留墓碑,短时间内可重连 */
function attachEvents(req, res, room, url) {
  const clientId = url.searchParams.get('client') || '';
  const token = url.searchParams.get('token') || '';
  let client = room.clients.get(clientId);

  // 主播兜底:客户端记录被 GC 后,凭 hostToken 仍可接管(房间尚在时)
  if (!client && token && token === room.hostToken) {
    client = { id: clientId, role: 'host', name: '主播', res: null, deadAt: 0 };
    room.clients.set(clientId, client);
  }

  if (!client) {
    res.writeHead(404, JSON_HEADERS);
    res.end(JSON.stringify({ error: 'no-such-client' }));
    return;
  }
  if (client.role === 'host' && token !== room.hostToken) {
    res.writeHead(403, JSON_HEADERS);
    res.end(JSON.stringify({ error: 'bad-token' }));
    return;
  }

  // 同一客户端重连:踢掉旧连接
  if (client.res && !client.res.destroyed) {
    try {
      client.res.end();
    } catch {}
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 2000\n\n');
  client.res = res;
  client.deadAt = 0;
  room.lastActivity = Date.now();

  // 回放错过的事件(EventSource 自动重连会带 Last-Event-ID)
  const since = Number(url.searchParams.get('since') || req.headers['last-event-id'] || 0) || 0;
  for (const ev of room.events) {
    if (ev.seq > since) res.write(frame(ev.seq, ev));
  }

  broadcast(room, rosterEvent(room));
  if (client.role === 'host') broadcast(room, { type: 'host-online' });

  res.on('error', () => {});
  res.on('close', () => {
    if (client.res !== res) return; // 已被新连接取代
    client.res = null;
    client.deadAt = Date.now();
    if (client.role === 'host') {
      // 主播断线:收回控制权(审批随人走,无持久授权)
      if (room.control.grantedTo) {
        room.control.grantedTo = null;
        broadcast(room, { type: 'control-state', grantedTo: null });
      }
      broadcast(room, { type: 'host-offline' });
    } else {
      broadcast(room, { type: 'peer-leave', viewerId: client.id, name: client.name });
    }
    broadcast(room, rosterEvent(room));
  });
}

async function handleApi(req, res, url) {
  const send = (code, obj) => {
    res.writeHead(code, JSON_HEADERS);
    res.end(JSON.stringify(obj));
  };
  const p = url.pathname;

  // POST /api/rooms — 主播建房
  if (req.method === 'POST' && p === '/api/rooms') {
    const body = await readJson(req);
    if (rooms.size >= MAX_ROOMS) return send(429, { error: 'too-many-rooms' });
    let code;
    do {
      code = genCode();
    } while (rooms.has(code));
    const hostId = 'host-' + id(6);
    const room = {
      code,
      password: body.password ? String(body.password).slice(0, 64) : null,
      hostToken: id(16),
      createdAt: Date.now(),
      lastActivity: Date.now(),
      seq: 0,
      events: [],
      control: { grantedTo: null, requester: null },
      clients: new Map([
        // deadAt 同时充当"最后存活时间":从未接入 SSE 的客户端也会被 GC
        [hostId, { id: hostId, role: 'host', name: '主播', res: null, deadAt: Date.now() }],
      ]),
    };
    rooms.set(code, room);
    return send(200, { code, hostToken: room.hostToken, clientId: hostId });
  }

  const m = p.match(/^\/api\/rooms\/([a-z0-9]+)(\/[a-z-]+)?$/);
  if (!m) return send(404, { error: 'not-found' });
  const room = rooms.get(m[1]);
  const sub = m[2] || '';

  // GET /api/rooms/:code — 加入前的房间信息
  if (req.method === 'GET' && !sub) {
    if (!room) return send(404, { error: 'no-such-room' });
    const r = rosterEvent(room);
    return send(200, {
      ok: true,
      code: room.code,
      hasPassword: !!room.password,
      hostOnline: r.hostOnline,
      viewers: r.viewers.length,
    });
  }

  if (!room) return send(404, { error: 'no-such-room' });

  // GET /api/rooms/:code/events — SSE
  if (req.method === 'GET' && sub === '/events') {
    return attachEvents(req, res, room, url);
  }

  // ---- HTTPS 中继(P2P 打洞失败时的保底通道)----
  // 主播按段推流:每段以 init 分片开始(含编解码头+关键帧),观众从段首接入即可正常解码
  const relay = () =>
    (room.relay ||= {
      init: null,
      chunks: [],
      clients: new Set(),
      pending: new Set(),
      seg: 0,
      live: false,
      codecs: 'vp8',
    });

  const relayStartClient = (res2) => {
    const r = room.relay;
    res2.writeHead(200, {
      'Content-Type': 'video/webm',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
      'X-Relay-Codecs': r.codecs || 'vp8',
    });
    if (r.init) res2.write(r.init);
    for (const c of r.chunks) res2.write(c);
    r.clients.add(res2);
    r.pending.delete(res2);
  };

  // POST /api/rooms/:code/push — 主播推一个媒体分片(二进制 body)
  if (req.method === 'POST' && sub === '/push') {
    if (url.searchParams.get('token') !== room.hostToken) {
      return send(403, { error: 'bad-token' });
    }
    const buf = await readRaw(req);
    const r = relay();
    const seg = Number(url.searchParams.get('seg') || 0);
    if (seg !== r.seg) {
      r.seg = seg;
      r.chunks = [];
    }
    if (url.searchParams.get('init') === '1') {
      r.init = buf;
      // ac=1 表示流里含音频轨(opus),观众端据此建匹配的 SourceBuffer
      r.codecs = url.searchParams.get('ac') === '1' ? 'vp8, opus' : 'vp8';
      r.live = true;
      for (const res2 of [...r.pending]) {
        try {
          relayStartClient(res2);
        } catch {}
      }
    } else {
      r.chunks.push(buf);
    }
    r.live = true;
    // 缓存上限:只保留当前段(段长约 4s),超限丢最旧
    let cached = r.init ? r.init.length : 0;
    for (const c of r.chunks) cached += c.length;
    while (r.chunks.length && cached > 8 * 1024 * 1024) cached -= r.chunks.shift().length;
    for (const res2 of r.clients) {
      try {
        res2.write(buf);
      } catch {}
    }
    return send(200, { ok: true });
  }

  // GET /api/rooms/:code/stream — 观众拉流(流式响应,从当前段首开始回放再续实时)
  if (req.method === 'GET' && sub === '/stream') {
    const clientId = url.searchParams.get('client') || '';
    if (!room.clients.has(clientId)) return send(404, { error: 'no-such-client' });
    const r = relay();
    if (r.live) {
      relayStartClient(res);
    } else {
      r.pending.add(res); // 主播还没开播:等 init 到达时再发响应头(此时才知道有无音轨)
    }
    res.on('close', () => {
      r.clients.delete(res);
      r.pending.delete(res);
    });
    return;
  }

  // POST /api/rooms/:code/relay-stop — 主播停止推流,结束所有拉流连接
  if (req.method === 'POST' && sub === '/relay-stop') {
    if (url.searchParams.get('token') !== room.hostToken) {
      return send(403, { error: 'bad-token' });
    }
    const r = room.relay;
    if (r) {
      for (const res2 of [...r.clients, ...r.pending]) {
        try {
          res2.end();
        } catch {}
      }
    }
    room.relay = { init: null, chunks: [], clients: new Set(), pending: new Set(), seg: 0, live: false, codecs: 'vp8' };
    return send(200, { ok: true });
  }

  // POST /api/rooms/:code/join — 观众加入
  if (req.method === 'POST' && sub === '/join') {
    const body = await readJson(req);
    if (room.password && String(body.password || '') !== room.password) {
      return send(403, { error: 'bad-password' });
    }
    if (aliveClients(room).filter((c) => c.role === 'viewer').length >= MAX_VIEWERS) {
      return send(403, { error: 'room-full' });
    }
    const name =
      String(body.name || '').trim().slice(0, 12) ||
      '观众' + Math.floor(1000 + Math.random() * 9000);
    const viewerId = 'v-' + id(6);
    room.clients.set(viewerId, {
      id: viewerId,
      role: 'viewer',
      name,
      res: null,
      deadAt: Date.now(),
    });
    broadcast(room, { type: 'peer-join', viewerId, name });
    broadcast(room, rosterEvent(room));
    return send(200, { clientId: viewerId, name });
  }

  // POST /api/rooms/:code/signal — WebRTC 信令中转
  if (req.method === 'POST' && sub === '/signal') {
    const body = await readJson(req);
    const from = room.clients.get(String(body.from || ''));
    if (!from) return send(404, { error: 'no-such-client' });
    const ok = sendTo(room, String(body.to || ''), {
      type: 'signal',
      from: from.id,
      to: String(body.to || ''),
      data: body.data,
    });
    return send(200, { ok });
  }

  // POST /api/rooms/:code/chat — 聊天
  if (req.method === 'POST' && sub === '/chat') {
    const body = await readJson(req);
    const from = room.clients.get(String(body.from || ''));
    if (!from) return send(404, { error: 'no-such-client' });
    const text = String(body.text || '').trim().slice(0, 500);
    if (!text) return send(400, { error: 'empty' });
    const t = Date.now();
    if (t - (from.lastChat || 0) < 250) return send(429, { error: 'too-fast' });
    from.lastChat = t;
    broadcast(room, { type: 'chat', name: from.name, text, ts: t });
    return send(200, { ok: true });
  }

  // ---- 远程控制:审批 + 输入中继 ----

  // POST /api/rooms/:code/control-request — 观众请求控制
  if (req.method === 'POST' && sub === '/control-request') {
    const body = await readJson(req);
    const from = room.clients.get(String(body.from || ''));
    if (!from || from.role !== 'viewer') return send(403, { error: 'not-viewer' });
    const host = [...room.clients.values()].find((c) => c.role === 'host');
    if (!host || !host.res || host.res.destroyed) return send(503, { error: 'host-offline' });
    room.control.requester = from.id;
    sendTo(room, host.id, { type: 'control-request', viewerId: from.id, name: from.name });
    return send(200, { ok: true });
  }

  // POST /api/rooms/:code/control-grant — 主播批准
  if (req.method === 'POST' && sub === '/control-grant') {
    const body = await readJson(req);
    const host = room.clients.get(String(body.from || ''));
    if (!host || host.role !== 'host') return send(403, { error: 'not-host' });
    const viewer = room.clients.get(String(body.viewerId || ''));
    if (!viewer || viewer.role !== 'viewer') return send(404, { error: 'no-such-viewer' });
    room.control.grantedTo = viewer.id;
    room.control.requester = null;
    broadcast(room, { type: 'control-state', grantedTo: viewer.id, name: viewer.name });
    return send(200, { ok: true });
  }

  // POST /api/rooms/:code/control-deny — 主播拒绝
  if (req.method === 'POST' && sub === '/control-deny') {
    const body = await readJson(req);
    const host = room.clients.get(String(body.from || ''));
    if (!host || host.role !== 'host') return send(403, { error: 'not-host' });
    room.control.requester = null;
    const viewer = room.clients.get(String(body.viewerId || ''));
    if (viewer) sendTo(room, viewer.id, { type: 'control-denied' });
    return send(200, { ok: true });
  }

  // POST /api/rooms/:code/control-revoke — 主播或控制端自己断开
  if (req.method === 'POST' && sub === '/control-revoke') {
    const body = await readJson(req);
    const from = room.clients.get(String(body.from || ''));
    if (!from) return send(404, { error: 'no-such-client' });
    const isHost = from.role === 'host';
    const isHolder = from.id === room.control.grantedTo;
    if (!isHost && !isHolder) return send(403, { error: 'not-allowed' });
    if (room.control.grantedTo) {
      room.control.grantedTo = null;
      broadcast(room, { type: 'control-state', grantedTo: null });
    }
    room.control.requester = null;
    return send(200, { ok: true });
  }

  // POST /api/rooms/:code/input — 控制端输入批量转发(仅被授权者,限速)
  if (req.method === 'POST' && sub === '/input') {
    const body = await readJson(req);
    const from = room.clients.get(String(body.from || ''));
    if (!from || from.role !== 'viewer') return send(403, { error: 'not-viewer' });
    if (room.control.grantedTo !== from.id) return send(403, { error: 'not-granted' });
    // 限速:每客户端每秒最多 40 批
    const t = Date.now();
    if (t - (from.inputWin || 0) >= 1000) {
      from.inputWin = t;
      from.inputCount = 0;
    }
    from.inputCount = (from.inputCount || 0) + 1;
    if (from.inputCount > 40) return send(429, { error: 'too-fast' });
    const events = Array.isArray(body.events) ? body.events.slice(0, 64) : [];
    if (!events.length) return send(200, { ok: true });
    const host = [...room.clients.values()].find((c) => c.role === 'host');
    if (!host) return send(503, { error: 'host-offline' });
    sendTo(room, host.id, {
      type: 'input',
      events,
      streamW: Number(body.streamW) || 0,
      streamH: Number(body.streamH) || 0,
    });
    return send(200, { ok: true });
  }

  // POST /api/rooms/:code/quality — 观众切换画质(转发给主播应用)
  if (req.method === 'POST' && sub === '/quality') {
    const body = await readJson(req);
    const from = room.clients.get(String(body.from || ''));
    if (!from || from.role !== 'viewer') return send(403, { error: 'not-viewer' });
    const level = ['low', 'medium', 'high'].includes(body.level) ? body.level : 'medium';
    const host = [...room.clients.values()].find((c) => c.role === 'host');
    if (!host) return send(503, { error: 'host-offline' });
    sendTo(room, host.id, { type: 'quality', level });
    return send(200, { ok: true });
  }

  // POST /api/rooms/:code/leave — 主动离开
  if (req.method === 'POST' && sub === '/leave') {
    const body = await readJson(req);
    const from = room.clients.get(String(body.from || ''));
    if (from) {
      // 先解除引用再 end,避免广播时对已结束的响应写入
      const r = from.res;
      from.res = null;
      if (r && !r.destroyed) {
        try {
          r.end();
        } catch {}
      }
      room.clients.delete(from.id);
      // 离开者是当前控制者 → 收回控制权
      if (room.control.grantedTo === from.id) {
        room.control.grantedTo = null;
        broadcast(room, { type: 'control-state', grantedTo: null });
      }
      if (from.role === 'host') {
        broadcast(room, { type: 'host-offline' });
      } else {
        broadcast(room, { type: 'peer-leave', viewerId: from.id, name: from.name });
      }
      broadcast(room, rosterEvent(room));
    }
    return send(200, { ok: true });
  }

  return send(404, { error: 'not-found' });
}

function serveStatic(req, res, url) {
  let p;
  try {
    p = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400);
    res.end('bad request');
    return;
  }
  if (p === '/') p = '/index.html';
  else if (p.startsWith('/h/')) p = '/host.html';
  else if (p.startsWith('/v/')) p = '/view.html';

  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (!file.startsWith(PUBLIC_DIR + path.sep) && file !== PUBLIC_DIR) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else if (req.method === 'GET' || req.method === 'HEAD') {
      serveStatic(req, res, url);
    } else {
      res.writeHead(405, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'method-not-allowed' }));
    }
  } catch (e) {
    if (!res.headersSent) {
      res.writeHead(500, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'internal', message: String(e.message || e) }));
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Peek server listening on http://${HOST}:${PORT}`);
});

// SSE 保活注释帧,防止代理掐空闲连接
setInterval(() => {
  for (const room of rooms.values()) {
    for (const c of aliveClients(room)) c.res.write(':ka\n\n');
  }
}, 15000).unref();

// 房间与墓碑回收
setInterval(() => {
  const t = Date.now();
  for (const [code, room] of rooms) {
    for (const [cid, c] of room.clients) {
      if (!c.res && c.deadAt && t - c.deadAt > CLIENT_TOMBSTONE_MS) {
        room.clients.delete(cid);
        // 被回收的客户端是当前控制者 → 收回控制权
        if (room.control.grantedTo === cid) {
          room.control.grantedTo = null;
          broadcast(room, { type: 'control-state', grantedTo: null });
        }
      }
    }
    if (room.clients.size === 0 && t - room.lastActivity > ROOM_TTL_EMPTY_MS) {
      rooms.delete(code);
    }
  }
}, 30000).unref();
