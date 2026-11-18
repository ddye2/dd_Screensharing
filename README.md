# Peek — P2P 私密屏幕共享

极简的浏览器屏幕共享:主播选一块屏幕/窗口/标签页,朋友打开链接就能看。
视频走 WebRTC P2P 直连,服务器只做房间管理和信令牵线。

> 界面与交互设计参考 [Piik](https://github.com/TNTcraftHIM/Piik)(MIT),架构按 ZCode Sites 的运行约束做了精简重写。

## 功能

- 🎥 共享整个屏幕 / 窗口 / 浏览器标签页(Chrome、Edge 桌面版)
- 🔊 支持标签页/系统声音一起共享
- 🔗 观众免安装,手机电脑浏览器直接看,最多 30 人
- 💬 房间聊天,观众列表,房间码 + 可选密码
- ⧉ 画中画 / ⛶ 全屏 / 静音控制

## 快速开始

```bash
npm start          # 默认 3000 端口,可用 PORT=xxxx 覆盖
```

- 主播:打开 http://localhost:3000 → 「发起共享」→ 选择共享内容
- 观众:打开 `http://localhost:3000/v/<房间码>`

## 架构

```
主播浏览器 ──(getDisplayMedia 抓屏)──╮
                                      ├── WebRTC P2P 直连(视频/音频)
观众浏览器 ────────────────────────────╯
      ↕ 信令(SSE 下行 + POST 上行,纯 HTTP)
   Node 服务器(本仓库,零依赖)
```

- **信令刻意不用 WebSocket**:部署在 HTTPS 反向代理后面时,WS 升级不一定被透传;SSE + POST 在任何 HTTP 代理下都稳定,且 EventSource 自带断线重连(`Last-Event-ID` 回放)。
- **STUN**:用 Google 公共 STUN 打洞。双方都在严格 NAT 后(少数公司网络)时需要 TURN——本服务不内置,见下文限制。
- **房间状态全内存**:单实例、易失,重启即清空,与"人走即散"的产品形态一致。

## 部署到 ZCode Sites

服务器零 npm 依赖、监听 `$PORT`(默认 3000),符合站点运行时要求:

```
stage/
├── server.js
├── package.json
├── public/(css/ js/ *.html)
└── start.sh    # 内容:exec node server.js
```

```bash
zcode-site check .zcode-site/stage
zcode-site deploy .zcode-site/stage --new --name "Peek 屏幕共享" --prefix peek
```

部署后自动获得 HTTPS(浏览器抓屏 API 的硬性要求),观众用 `https://<域名>/v/<房间码>` 访问。

## 已知限制

- **无 TURN 中继**:站点只开放 HTTP 端口,UDP 进不来。P2P 打洞失败(约 10-15% 的严格 NAT 场景)时该观众连不上;如需覆盖,可在 `public/js/api.js` 的 `RTC_CONFIG` 里加入第三方 TURN 地址。
- **无 SFU**:星型 P2P 下主播上行带宽随观众数线性增长,30 人是软上限,人多会卡。
- **明文密码**:房间密码是内存中的明文比对,防的是"路过的人",不是针对性攻击。
- **主播凭证**存在 `sessionStorage`:主播页刷新可恢复(60 秒内重连免重建房),但换浏览器/设备无法接管旧房间。

## 致谢

- [Piik](https://github.com/TNTcraftHIM/Piik) — 界面与交互设计参考(MIT)
