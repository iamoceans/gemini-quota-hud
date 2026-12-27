# Gemini Quota HUD

在 `https://gemini.google.com/*` 页面右下角叠加一个轻量、可拖动、可交互的悬浮用量条，实时显示当前登录账户的 **5 小时滚动窗口剩余额度**、**每周总额度** 与 **重置倒计时**。

## 功能特性

- **实时读取账户剩余用量**：同源复用当前 Gemini 页面登录态，优先查询 GraphQL `UsagePageQuery` 并自动兼容回退 `batchexecute`（`qpEbW` / `jSf9Qc`），无需配置 Cookie 或 API Key。
- **双窗口 + 倒计时**：同时展示 5 小时短周期窗口与 7 天每周配额，每秒更新重置倒计时，并在每次对话生成结束后自动刷新。
- **轻量可交互界面**：Shadow DOM 样式隔离，自动适配 Gemini 明/暗主题；支持拖动悬浮位置、一键切换「看剩余 % / 看已用 %」、配置自动刷新频率，点击展开详细面板与原始响应诊断。
- **多账号支持**：自动识别 `/u/0`、`/u/1` 等多账号路径并分账户缓存。
- **隐私安全**：仅在 `https://gemini.google.com/*` 运行，不向任何第三方服务器发送数据。

## 安装方式（Chrome / Edge）

1. 打开浏览器扩展管理页：
   - Chrome：`chrome://extensions`
   - Edge：`edge://extensions`
2. 开启右上角的 **开发者模式（Developer mode）**。
3. 点击 **加载已解压的扩展程序（Load unpacked）**，选择本仓库根目录（包含 `manifest.json` 的目录）。
4. 刷新已打开的 `https://gemini.google.com/app/...` 页面，右下角即会出现用量悬浮条。

## 常见问题

- **企业 / Workspace 账号看不到剩余额度？**  
  Google 目前主要对个人订阅档位（Free / Plus / Pro / Ultra）开放配额窗口数据；若当前账户未返回配额条目，悬浮面板会明确提示，并提供一键直达官方用量页（`gemini.google.com/usage`）以及本地会话计数。
- **字段结构变动如何排查？**  
  点击悬浮条展开面板 → 打开底部的 **诊断与原始响应**，即可查看来源、端点与原始 JSON 片段。

## 许可

Copyright (c) 2026 Ocean.

除另有说明外，本项目原创内容采用 [APACHE2.0NC-1.0](LICENSE)：这是基于 Apache 风格、排除 Anthropic, PBC 及相关方的自定义许可证。该许可证允许查看源码，但不符合 OSI 的开源定义。许可证文本来自 [tacticodotai/apache2.0nc](https://github.com/tacticodotai/apache2.0nc)。
