# Peek — 把好东西,分享给对的人

浏览器之间的私密屏幕共享 + 远程控制。主播选一块屏幕,朋友打开链接就能看;
需要时,主播批准后对方还能直接操作你的电脑——控制端永远只需要一个浏览器。

> 界面与交互设计参考 [Piik](https://github.com/TNTcraftHIM/Piik)(MIT);远程控制与低延迟方案借鉴 [RustDesk](https://rustdesk.com)、[Screego](https://github.com/screego/server)、[dash.js](https://reference.dashif.org/dash.js/v3.2.2/samples/low-latency/index.html) 的成熟实践。

## 功能一览

| | |
|---|---|
| 🎥 屏幕共享 | 整个屏幕 / 窗口 / 浏览器标签页,含标签页与系统声音 |
| 🛰️ 双路径传输 | WebRTC P2P 直连优先;打洞失败自动降级 HTTPS 中继,`?relay=1` 可强制 |
| ⚡ 低延迟 | 中继:2s 切段 + 250ms 分片 + 追帧控制器,稳态 ≈0.5s;P2P:亚秒级 |
| 🎮 远程控制 | 观众请求 → 主播批准 → 操作对方整台电脑(pynput 系统级注入) |
| 🎨 观众自主调节 | 画质三档切换(低/中/高)、连接模式与实时延迟指示 |
| 📋 剪贴板直传 | 控制端 Ctrl+V,文本写入被控端剪贴板并自动粘贴 |
| 💬 房间体验 | 实时聊天、观众列表、6 位房间码 + 可选密码、画中画 / 全屏 |

控制端与观看端**零安装**——任何现代浏览器(桌面/手机)打开即可;
只有被控端远程控制需要跑一个几 MB 的本地小服务(见 [agent/](agent/))。

## 快速开始

```bash
npm start        # 默认 3000 端口,PORT=xxxx 可覆盖
```

- **主播**:打开 `http://localhost:3000` → 「发起共享」→ 选择共享内容
- **观众**:打开 `http://localhost:3000/v/<房间码>`

### 启用远程控制(可选)

在被控电脑上保持运行:

```bat
agent\start-agent.bat          # 真实注入
agent\start-agent.bat --dry-run  # 只打印事件,不碰真实鼠标键盘(测试用)
```

流程:观众点「🎮 请求控制」→ 主播页弹窗(实时显示本机控制服务状态)点「允许」
→ 对方即可操作。主播页绿色徽标「断开」、停止共享、关闭页面,任一动作立即收回。

## 架构

```
主播浏览器 ──(getDisplayMedia 抓屏)──╮
                                      ├── WebRTC P2P 直连(视频/音频,亚秒级)
观众浏览器 ────────────────────────────╯
      ↕ 失败自动降级                    ↘ 控制输入走 DataChannel(≈1 RTT)
   HTTPS 中继:MediaRecorder 2s 切段 ──> 云服务器 ──> MSE 拉流 + 追帧播放(≈0.5s)
```

- **服务器零依赖**(Node 标准库),只做静态页、房间管理与信令中转,状态全内存、人走即散
- **信令刻意不用 WebSocket**:SSE 下行 + POST 上行在任何 HTTPS 反代下都稳定,
  EventSource 自带断线重连与 `Last-Event-ID` 回放
- **中继是"慢网络的保底"而非主路径**:走纯 443 网页通道,严格 NAT / 企业防火墙拦不住;
  配合追帧控制器把体感延迟压到 ≈0.5s
- **控制输入双通道**:P2P 已连走 DataChannel(≈1 RTT),否则回落 HTTP 转发——两条视频路径下都可用

## 安全模型(远程控制)

- **审批制**:每次控制需主播真人点击允许,无持久授权、无免审批模式
- **单控制者**:同一时刻仅一名观众被授权
- **即断即收**:主播断开 / 停止共享 / 关页面,立即收回;主播端对每条输入二次校验授权
- **仅回环**:注入服务只监听 `127.0.0.1`,公网不可达;事件必须经主播浏览器中转
- **限速**:输入事件每观众 ≤40 批/秒、每批 ≤64 事件;剪贴板文本 32KB 上限

## 测试

```bash
npm run smoke    # 26 项:建房/信令/聊天/密码/控制权/限速/画质/页面路由
```

## 部署到 ZCode Sites

服务器零 npm 依赖、监听 `$PORT`,符合站点运行时要求:

```bash
zcode-site check .zcode-site/stage
zcode-site deploy .zcode-site/stage --site <你的站点 id>
```

部署后自动获得 HTTPS(浏览器抓屏 API 的硬性要求)。

## 已知边界

- **无 TURN**:严格 NAT 双侧且中继不可用时连不上;可自行在 `RTC_CONFIG` 加 TURN 地址
- **远程控制**:多显示器 V1 仅支持主显示器;剪贴板同步为单向(控制端→被控端);被控端按 Windows 设计(pynput 本身跨平台)
- **房间状态在内存**:服务重启房间即散;主播凭证存 `sessionStorage`,换设备无法接管

## 致谢

- [Piik](https://github.com/TNTcraftHIM/Piik) — 界面与交互设计参考(MIT)
- [RustDesk](https://rustdesk.com) — 远程控制功能形态与安全模型参照
- [Screego](https://github.com/screego/server) — P2P-first 架构印证
- [dash.js](https://github.com/Dash-Industry-Forum/dash.js) — live catch-up 追帧策略
