# 同桌传 · 技术方案与交付计划 r2

本文件记录 [PRD r2](README.md) 的实现决策。PRD 管用户可见的行为和验收，本文件管架构、费用与验证。

## 一个静态页面、一个房间服务

```mermaid
flowchart LR
  A[浏览器 A] <-->|加密信令 WSS| S[Staging Worker 与 SQLite DO]
  B[浏览器 B] <-->|加密信令 WSS| S
  A <-->|WebRTC DataChannel：文字与文件| B
```

- Tools Pages 部署静态页面。Staging Worker 根据衍生房间 ID 路由到最多两个在线连接的 Durable Object。发起者在自己的浏览器生成随机房间秘密，放在邀请链接的 `#` 后面。通过该秘密衍生房间 ID 和独立 AES-GCM 信令密钥。路由只使用房间 ID；秘密留在浏览器，房间服务转发密文。
- 房间使用休眠 WebSocket，不用应用数据库、KV 或 R2，不保存聊天、文件名或文件内容。Cloudflare 处理 HTTP/WSS 连接元数据，包括连接 IP 和时刻。房间链接仅和预期的收件人分享，链接本身赋予进房资格。
- 仅交换局域网 host 候选，接受局域网地址和浏览器生成的 `.local` 候选。不配置公共 STUN、TURN、远端数据中转或浏览器权限扩大。访客隔离导致直连失败时直接提示，不自动选择中继。
- 通过设备直连才能交换显示名。对话需要用户确认，文件逐个确认后才分块传输并校验 SHA-256。接收方校验后回「已接收」。浏览器下载由用户另行触发，网页无法确认系统最后写到了哪个目录。离开或断开时释放本次对话和未完成内容。

## Free 与迁移边界

两人一轮约两次 Worker 入站升级及两次 DO 建连，另有少量 SDP 信令和运行时间。传文件无需调用 Worker。该数字是设计估算。Cloudflare Free 达到共享额度后会拒绝请求；首版不升级计划、不启用付费绑定、不部署生产。用量规模或离线要求发生变化时，将同样的房间信令接口迁回用户本地，无需改变 WebRTC 对话协议。

## 最短验证与发布顺序

1. 本地用两个独立浏览器上下文测试同房发现、同意与拒绝、文字往返、文件拒收和真实下载校验。另验不同房间隔离及信令不包含明文内容。
2. 使用现有 Tools staging 发布静态候选，房间服务单独部署到 staging 专用 Worker。核对 Free 与服务健康、来源限制和实际 staging 直连。
3. Founder 用同一个 staging 链接在 iPhone Safari、Android Chrome 验收。提交实际失败条件和用量，按验收反馈决定后续合并与发布。

[WebRTC 规范](https://www.w3.org/TR/webrtc/) · [Cloudflare Durable Objects 用量](https://developers.cloudflare.com/durable-objects/platform/pricing/)
