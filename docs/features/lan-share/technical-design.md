# 同桌传 · 双二维码技术方案

[PRD](README.md) 定义同一静态网页的双二维码配对、双向聊天和断开。

- 浏览器生成 WebRTC DataChannel offer 和 answer，在有限等待期收集候选后，将 SDP 压缩放进各自的短时二维码。回应码绑定到原邀请。扫码在当前标签页使用相机，扫描完成后关闭相机。
- 同网使用浏览器可达的候选，跨网使用 WebRTC 示例中的公开 STUN 地址尝试发现公网映射。STUN 会看到网络地址。文件和消息通过加密的数据通道传输。网络必须允许直连；首版无 TURN 中转。
- 文件通过限定大小的分块发送，接收端校验大小和 SHA-256。会话数据仅在页面内存中。任一端断开时通知对端结束会话并释放连接、二维码、文件块及下载 URL。
- 旧 WebRTC 版本通过 Cloudflare 交换信令。此前 FlyClash 实测只有 VPN 网卡候选且直连未能建立。新的配对通道消除云端信令，跨网候选扩展连通范围，VPN 原样配置的兼容性仍以实机结果为准。
- 参考 demo 的 offer/answer 概念。网页起始界面直接生成配对码。双方共用聊天界面，通过角色无关的收发及断开操作完成会话。可保存 PNG 和导入图片，远端配对无需把回应码交给新的标签页。

`LAN_SHARE_E2E=stun node scripts/verify-tools-privacy.mjs` 用系统 Chrome 验证导入和相机扫描、双向收发、拒收及两端断开。常规 CI 用 Chromium 本机候选执行同一旅程，不依赖公开 STUN。STUN 本机测试与不同公网网络的双设备验收分别记录。

[WebRTC 连接指南](https://webrtc.org/getting-started/peer-connections)
