'use strict';

/* 首页:发起共享 / 加入房间 */

const btnCreate = el('#btn-create');
const btnJoin = el('#btn-join');
const codeInput = el('#join-code');

btnCreate.addEventListener('click', async () => {
  btnCreate.disabled = true;
  btnCreate.textContent = '正在创建房间…';
  try {
    const d = await jfetch('/api/rooms', { method: 'POST', body: {} });
    sessionStorage.setItem(
      `peek:host:${d.code}`,
      JSON.stringify({ clientId: d.clientId, hostToken: d.hostToken })
    );
    location.href = `/h/${d.code}`;
  } catch (e) {
    toast('创建失败:' + (e.message || '请稍后再试'));
    btnCreate.disabled = false;
    btnCreate.textContent = '🎥 发起共享';
  }
});

async function join() {
  const code = codeInput.value.trim().toLowerCase();
  if (!/^[a-z0-9]{6}$/.test(code)) {
    toast('请输入 6 位房间码');
    codeInput.focus();
    return;
  }
  try {
    await jfetch(`/api/rooms/${code}`); // 预检房间是否存在
    location.href = `/v/${code}`;
  } catch {
    toast('房间不存在或已关闭');
  }
}

btnJoin.addEventListener('click', join);
codeInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') join();
});
