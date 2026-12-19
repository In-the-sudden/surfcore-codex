---
name: open-console
description: 用户要求启动或打开 SurfCore for Codex 本机控制台时使用，在默认浏览器中打开控制台。
---

直接调用 `open_surfcore_panel`，由工具启动或复用本机控制台。返回 `opened: true` 后简短告知已打开，失败时说明工具返回的原因。QQ 桥接由用户在控制台中操作。
