# 弈境·黑白

移动端优先的高级智能黑白棋，采用东方暖棕金视觉。游客可使用三档 AI、本地双人、提示、悔棋、复盘、音效与 30 秒挑战；在线版增加 Clerk 登录、好友、房间码、随机匹配、分模式胜率和服务器权威实时棋局。

在线体验：[https://dm0203mj-alt.github.io/yijing-reversi/](https://dm0203mj-alt.github.io/yijing-reversi/)

## 技术栈

- Vinext / Next.js 16 / React 19 / TypeScript
- Web Worker AI：迭代加深、PVS / Alpha-Beta、置换表、杀手与历史启发、残局精确求解
- BigInt 双 64 位棋盘规则引擎
- 版本化 LocalStorage 与 Web Audio
- Cloudflare Workers、D1、Durable Objects（WebSocket Hibernation）与 Clerk

## 本地命令

```bash
pnpm install
pnpm dev
pnpm test
pnpm test:worker
pnpm worker:check
pnpm build
pnpm run build:pages
```

GitHub Pages 静态版本输出到 `docs/`，提交到 `main` 后由 GitHub Actions 自动发布。在线服务位于 `services/online-worker`，具体生产配置见该目录的 README。

在线功能采用显式灰度开关，未配置 `VITE_ONLINE_ENABLED=true` 时只展示稳定的游客单机入口；本地单机数据不会导入 ELO 或在线胜率。
