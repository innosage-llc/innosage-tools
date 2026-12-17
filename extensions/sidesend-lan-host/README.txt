SideSend 桌边传 · Mac 房主 v0.3.0（测试）

1. 需要 Node.js 22 或以上版本。如未安装，只从 https://nodejs.org/download 手动安装。
   不用装扩展，不用 npm install。ZIP 内只有启动脚本和本说明。
2. 解压后，双击 start-mac.command。也可在终端进入解压文件夹，
   运行：sh start-mac.command
   如系统明确阻止运行，不要关闭安全保护。
3. 看到「房间已开」就行。保持窗口打开，不需要选网卡，也不用输入代号。
4. 同一可信网络的设备都打开：
   https://staging.innosage-tools.pages.dev/tools/sidesend
   点击「加入本地房间」。看到对方已直连再发文件；接收方需确认。
5. 按 Ctrl+C 或关闭窗口结束，最长 30 分钟。脚本不会上传或中转文件。

请只在可信局域网试用，并与对方当面确认设备。房间不会验证访客身份。
若有多个候选网络接口，脚本会停止，不会选一个猜测。手机发现仍待真机验证。
