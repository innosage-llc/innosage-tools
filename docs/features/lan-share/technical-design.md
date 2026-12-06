# 同桌传 · 技术方案与交付计划 r3 · 发现修正

本文件记录 [PRD r3](README.md) 的实现决策。PRD 定义体验和验收，本文件记录发现、直传、费用与验证。

## 无需邀请链接的发现

```mermaid
flowchart LR
  A[浏览器 A] <-->|临时名册和加密信令| S[现有 staging Worker 与休眠 DO]
  B[浏览器 B] <-->|临时名册和加密信令| S
  A <-->|WebRTC 局域网直连：设备名、对话、文件| B
```

- 用户点击发现后进入同一个 staging 临时名册。最多 12 个在线连接，浏览器只收到随机 ID 和临时公钥。退出后从名册移除，无数据库名册或应用日志。Cloudflare 观察到的 IPv4 出口或 IPv6 `/64` 仅决定允许交换哪类候选，不能把两台设备隔离到不同名册。
- 浏览器通过临时 P‑256 公钥派生 AES-GCM 信令密钥，点对点加密 SDP。不同出口之间只交换浏览器生成的 mDNS `.local` 候选，过滤原始私网地址、公网候选及备用地址。同出口可以协商私网 host 候选。只有开启 WebRTC 局域网直连后才互换设备显示名并列入附近列表。没有 STUN、TURN 或数据中转。
- 任意设备配对仍需点选和对方同意，浏览器一次只打开一个对话。已接收文件校验 SHA-256 后才报告收到，再由用户保存。聊天、文件名和文件字节走浏览器直连。
- 两台设备经不同公网出口不再进不了同一名册。跨出口时若浏览器没有提供可用的 mDNS 候选，或访客网络／VPN 阻断设备互访，直连可能仍无法建立。页面区分未收到在线请求与已收到但无法直连。

## 直连协商修正

r4 在候选收集的固定三秒窗口内拿不到可发送地址时，中止了整个会话。这个条件会漏掉较晚出现的候选，也会挡住只需一侧发送候选就能建立的直连。r5 先交换不含候选的 SDP，再把允许的候选逐个加密发送。保持候选过滤，无 STUN 服务和 TURN 中转。新增失败时可手动复制的连接诊断，只包含方式、候选计数和连接阶段，无 IP、设备名或文件内容。

## 费用、兼容与发布

复用 Free staging Worker 和 SQLite DO。两个浏览器各开一条 WebSocket，数据收发无需额外 Worker 调用。不新建付费绑定、不升级计划、不部署生产。现有 r2 私密房间协议暂保留，便于旧 staging 页面过渡。

1. 本地验证发现分组、服务端名册、信令隔离和候选边界。先验证 r3 的 IPv4 与 IPv6 出口隔离能复现，r4 能互相收到候选且不能跨出口发布私网 IP。再在 CI 中从同一个普通地址打开独立浏览器，不交换 URL fragment，直接发现后测试主动配对、拒绝、文字与文件校验。
2. 发布兼容的房间服务和新版静态 staging 页面，并核对实际发现服务能返回同组候选、允许不同出口交换匿名候选。
3. Founder 验收同一 Wi‑Fi 上的 iPhone Safari ↔ Android Chrome。失败时先区分无法进入同组和同组无法直连。首次验收仍使用真实设备。

[Cloudflare 连接 IP](https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-connecting-ip) · [WebRTC 规范](https://www.w3.org/TR/webrtc/) · [Cloudflare DO 用量](https://developers.cloudflare.com/durable-objects/platform/pricing/)
