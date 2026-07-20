# 弈境·黑白

移动端优先的高级智能黑白棋，采用东方暖棕金视觉，支持三档 AI、本地双人、智能提示、悔棋、复盘、战绩、音效与 30 秒挑战。

## 技术栈

- Vinext / Next.js 16 / React 19 / TypeScript
- Web Worker AI：迭代加深、PVS / Alpha-Beta、置换表、杀手与历史启发、残局精确求解
- BigInt 双 64 位棋盘规则引擎
- 版本化 LocalStorage 与 Web Audio

## 本地命令

```bash
pnpm install
pnpm dev
pnpm test
pnpm build
```

生产构建由 Vinext 输出为 Cloudflare Worker 兼容站点。游戏数据仅保存在当前浏览器，不需要账号或外部游戏 API。
