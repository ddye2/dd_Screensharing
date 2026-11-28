'use strict';

/* Peek 冒烟测试:验证静态页、建房/加入/信令/聊天/离开/密码/token 校验。
   用法:先起服务器(PORT=3100 node server.js),再 BASE=http://127.0.0.1:3100 node test/smoke.js */

const http = require('http');
const { URL } = require('url');

const BASE = process.env.BASE || 'http://127.0.0.1:3100';

let passed = 0;
let failed = 0;

function ok(name, cond, extra) {
  if (cond) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${extra ? ' — ' + extra : ''}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 收集一个 SSE 连接收到的所有 data 事件 */
function sse(path) {
  return new Promise((resolve, reject) => {
    const req = http.get(new URL(path, BASE), (res) => {
      const msgs = [];
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const line = block.split('\n').find((l) => l.startsWith('data: '));
          if (line) {
            try {
              msgs.push(JSON.parse(line.slice(6)));
            } catch {}
          }
        }
      });
      res.on('error', () => {});
      resolve({ msgs, close: () => req.destroy() });
    });
    req.on('error', reject);
  });
}

const post = (path, body) =>
  fetch(BASE + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

(async () => {
  console.log('Peek 冒烟测试 →', BASE);

  // 1. 静态页
  let r = await fetch(BASE + '/');
  ok('GET / 返回首页', r.status === 200 && (await r.text()).includes('Peek'));

  // 2. 建房
  r = await post('/api/rooms', {});
  const room = await r.json();
  ok(
    'POST /api/rooms 建房(6 位码 + host client)',
    r.status === 200 && /^[a-z0-9]{6}$/.test(room.code) && room.clientId.startsWith('host-')
  );

  // 3. 房间信息
  r = await fetch(`${BASE}/api/rooms/${room.code}`);
  const info = await r.json();
  ok('GET /api/rooms/:code 房间信息', r.status === 200 && info.ok && info.hasPassword === false);

  // 4. 未知房间
  r = await fetch(`${BASE}/api/rooms/zzzzzz`);
  ok('未知房间返回 404', r.status === 404);

  // 5. 主播接入 SSE
  const host = await sse(
    `/api/rooms/${room.code}/events?client=${room.clientId}&token=${room.hostToken}`
  );
  await sleep(200);

  // 6. 观众加入
  r = await post(`/api/rooms/${room.code}/join`, { name: '测试观众' });
  const join = await r.json();
  ok('观众加入成功', r.status === 200 && join.clientId.startsWith('v-'));

  // 7. 观众接入 SSE
  const viewer = await sse(`/api/rooms/${room.code}/events?client=${join.clientId}`);
  await sleep(300);

  ok('主播收到 peer-join', host.msgs.some((m) => m.type === 'peer-join' && m.name === '测试观众'));
  ok(
    'roster 正确(主播在线 + 1 位观众)',
    host.msgs.some((m) => m.type === 'roster' && m.hostOnline && m.viewers.length === 1)
  );

  // 8. 信令 host → viewer
  r = await post(`/api/rooms/${room.code}/signal`, {
    from: room.clientId,
    to: join.clientId,
    data: { kind: 'offer', sdp: { type: 'offer', sdp: 'v=0 fake' } },
  });
  const sigAck = await r.json();
  await sleep(200);
  ok(
    'offer 信令送达观众',
    sigAck.ok === true &&
      viewer.msgs.some((m) => m.type === 'signal' && m.from === room.clientId && m.data.kind === 'offer')
  );

  // 9. 信令 viewer → host
  await post(`/api/rooms/${room.code}/signal`, {
    from: join.clientId,
    to: room.clientId,
    data: { kind: 'candidate', candidate: { candidate: 'x' } },
  });
  await sleep(200);
  ok(
    'candidate 信令送达主播',
    host.msgs.some((m) => m.type === 'signal' && m.from === join.clientId && m.data.kind === 'candidate')
  );

  // 10. 聊天广播
  await post(`/api/rooms/${room.code}/chat`, { from: join.clientId, text: 'hello peek' });
  await sleep(200);
  ok(
    '聊天消息双方可见',
    host.msgs.some((m) => m.type === 'chat' && m.text === 'hello peek' && m.name === '测试观众') &&
      viewer.msgs.some((m) => m.type === 'chat' && m.text === 'hello peek')
  );

  // 10.5 远程控制流:请求 → 审批 → 输入转发 → 限速 → 收回
  await post(`/api/rooms/${room.code}/control-request`, { from: join.clientId });
  await sleep(200);
  ok(
    '主播收到 control-request',
    host.msgs.some((m) => m.type === 'control-request' && m.viewerId === join.clientId)
  );
  r = await post(`/api/rooms/${room.code}/input`, {
    from: join.clientId,
    events: [{ type: 'move', x: 1, y: 1 }],
  });
  ok('未授权 input 被拒 403', r.status === 403);

  r = await post(`/api/rooms/${room.code}/control-grant`, {
    from: room.clientId,
    viewerId: join.clientId,
  });
  await sleep(200);
  ok(
    'control-state 广播(双方可见)',
    viewer.msgs.some((m) => m.type === 'control-state' && m.grantedTo === join.clientId) &&
      host.msgs.some((m) => m.type === 'control-state' && m.grantedTo === join.clientId)
  );

  await post(`/api/rooms/${room.code}/input`, {
    from: join.clientId,
    streamW: 1920,
    streamH: 1080,
    events: [{ type: 'move', x: 960, y: 540 }],
  });
  await sleep(200);
  ok(
    '授权后 input 转发到主播',
    host.msgs.some((m) => m.type === 'input' && m.events[0] && m.events[0].x === 960)
  );

  let limited = false;
  for (let i = 0; i < 45; i++) {
    const rr = await post(`/api/rooms/${room.code}/input`, {
      from: join.clientId,
      events: [{ type: 'move', x: i, y: i }],
    });
    if (rr.status === 429) {
      limited = true;
      break;
    }
  }
  ok('输入限速 429 生效', limited);

  r = await post(`/api/rooms/${room.code}/join`, { name: '第二观众' });
  const join2 = await r.json();
  r = await post(`/api/rooms/${room.code}/input`, {
    from: join2.clientId,
    events: [{ type: 'move', x: 0, y: 0 }],
  });
  ok('非授权观众 input 被拒 403', r.status === 403);

  await post(`/api/rooms/${room.code}/control-revoke`, { from: room.clientId });
  await sleep(200);
  ok(
    'revoke 广播 grantedTo=null',
    viewer.msgs.some((m) => m.type === 'control-state' && m.grantedTo === null)
  );
  r = await post(`/api/rooms/${room.code}/input`, {
    from: join.clientId,
    events: [{ type: 'move', x: 1, y: 1 }],
  });
  ok('revoke 后 input 被拒 403', r.status === 403);

  // 10.6 画质切换转发
  r = await post(`/api/rooms/${room.code}/quality`, { from: join.clientId, level: 'high' });
  await sleep(200);
  ok(
    '主播收到 quality 事件',
    host.msgs.some((m) => m.type === 'quality' && m.level === 'high')
  );
  r = await post(`/api/rooms/${room.code}/quality`, { from: room.clientId, level: 'high' });
  ok('主播角色调画质被拒 403', r.status === 403);

  // 11. 观众离开
  await post(`/api/rooms/${room.code}/leave`, { from: join.clientId });
  await sleep(300);
  ok(
    '主播收到 peer-leave 且 roster 归零',
    host.msgs.some((m) => m.type === 'peer-leave' && m.viewerId === join.clientId) &&
      host.msgs.filter((m) => m.type === 'roster').pop().viewers.length === 0
  );

  // 12. 密码房间
  r = await post('/api/rooms', { password: 'secret1' });
  const proom = await r.json();
  r = await post(`/api/rooms/${proom.code}/join`, { password: 'wrong' });
  ok('错误密码被拒 403', r.status === 403);
  r = await post(`/api/rooms/${proom.code}/join`, { password: 'secret1' });
  ok('正确密码可加入', r.status === 200);

  // 13. host token 校验
  r = await fetch(`${BASE}/api/rooms/${proom.code}/events?client=${proom.clientId}&token=bad`);
  ok('错误 hostToken 被拒 403', r.status === 403);

  // 14. 页面路由
  r = await fetch(`${BASE}/h/${room.code}`);
  ok('GET /h/:code 渲染主播页', r.status === 200 && (await r.text()).includes('host.js'));
  r = await fetch(`${BASE}/v/${room.code}`);
  ok('GET /v/:code 渲染观众页', r.status === 200 && (await r.text()).includes('viewer.js'));

  host.close();
  viewer.close();

  console.log(`\n结果:${passed} 通过,${failed} 失败`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('测试崩溃:', e);
  process.exit(1);
});
