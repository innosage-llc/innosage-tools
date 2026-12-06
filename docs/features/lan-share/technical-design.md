# 同桌传 · 技术方案与交付计划 r3

本文件记录 [PRD r3](README.md) 的实现决策。PRD 定义体验和验收，本文件记录发现、直传、费用与验证。

## 无需邀请链接的发现

```mermaid
flowchart LR
  A[浏览器 A] <-->|临时名册和加密信令| S[现有 staging Worker 与休眠 DO]
  B[浏览器 B] <-->|临时名册和加密信令| S
  A <-->|WebRTC 局域网直连：设备名、对话、文件| B
```

- 用户点击发现后，现有 Worker 按 Cloudflare 看见的 IPv4 出口或 IPv6 `/64` 路由到临时发现组。名册只包含在线连接的随机 ID 和临时公钥。没有数据库名册或应用日志；组标识、IP 和终端名不会出现在邀请链接或页面地址中。
- 同一发现组只是缩小候选范围。浏览器通过临时 P‑256 公钥派生 AES-GCM 信令密钥，点对点加密 SDP；信任 staging 服务正确传递临时公钥。只有局域网 WebRTC 直连已经开启才互换设备显示名并列入附近列表。没有 STUN、TURN 或公网数据中转。
- 每个在线组最多 12 个浏览器，候选组没有用户可见入口。任意设备配对仍需点选和对方同意，普通浏览器窗口一次只打开一个对话。已接收文件校验 SHA-256 后才报告收到，再由用户保存。聊天、文件名和文件字节走浏览器直连。
- 两台设备若使用不同公网出口、不同 IP 协议族、VPN 或隐私代理，可能互相发现不了。访客隔离或浏览器限制可能阻止直连。网页没有跨浏览器的局域网广播接口。保留明确的失败提示，允许用户重新发现。

## 费用、兼容与发布

复用 Free staging Worker 和 SQLite DO。两个浏览器各开一条 WebSocket，数据收发无需额外 Worker 调用。不新建付费绑定、不升级计划、不部署生产。现有 r2 私密房间协议暂保留，便于旧 staging 页面过渡。

1. 本地验证发现分组、服务端名册、信令隔离和候选边界。在 CI 中从同一个普通地址打开独立浏览器，不交换 URL fragment，直接发现后测试主动配对、拒绝、文字与文件校验。
2. 发布兼容的房间服务和新版静态 staging 页面，并核对实际发现服务能返回同组候选、隔离不同组。
3. Founder 验收同一 Wi‑Fi 上的 iPhone Safari ↔ Android Chrome。失败时先区分无法进入同组和同组无法直连。首次验收仍使用真实设备。

[Cloudflare 连接 IP](https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-connecting-ip) · [WebRTC 规范](https://www.w3.org/TR/webrtc/) · [Cloudflare DO 用量](https://developers.cloudflare.com/durable-objects/platform/pricing/)
