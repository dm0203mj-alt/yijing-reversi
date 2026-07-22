# 弈境在线服务

这是与现有 Vinext/Pages 单机站点隔离的 Cloudflare Worker。D1 保存账号映射、好友和终局归档；`MatchmakerDO` 与 `GameRoomDO` 保存实时队列和权威棋局。

## 本地验收

1. 复制 `.dev.vars.example` 为 `.dev.vars`，填入 Clerk 测试实例和至少 32 字节的票据密钥。
2. 在 `wrangler.jsonc` 的 development 环境填入本地或测试 D1 ID。
3. 执行：

```sh
pnpm install
pnpm --filter @yijing-reversi/online-worker db:migrate:local
pnpm test:worker
pnpm worker:check
pnpm --filter @yijing-reversi/online-worker dev
```

访问 `/health` 检查版本、环境和 D1；访问 `/ws-echo` 验证 WebSocket 回声。健康接口不会返回任何密钥。

## 生产配置

Cloudflare/Clerk 生产信息不写入仓库。GitHub `online-production` Environment 需要：

- Secrets：`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`、`TICKET_SIGNING_SECRET`、`CLERK_SECRET_KEY`、`CLERK_JWT_KEY`
- Variables：`D1_DATABASE_ID`、`CLERK_ISSUER`、`CLERK_AUDIENCE`（固定为 `yijing-reversi-online`）、`CLERK_INSTANCE_TYPE`、`VITE_CLERK_PUBLISHABLE_KEY`、`VITE_ONLINE_API_URL`

`CLERK_INSTANCE_TYPE` 未设置时默认为 `production`，并严格要求 `pk_live_` / `sk_live_` 密钥。仅当 Clerk 生产实例因缺少自有 DNS 域名暂时不可用时，才可显式设置为 `development`；此时部署校验改为严格要求非占位的 `pk_test_` / `sk_test_` 密钥，不会自动降级。

Clerk 实例需启用用户名/密码登录；邮箱可以不绑定，但前端会明确提示密码不可找回。请在 Clerk Dashboard 的 **Sessions → Customize session token** 中加入静态 claim：

```json
{ "aud": "yijing-reversi-online" }
```

前端继续获取普通 Clerk session token，不使用自定义 JWT template；这样 token 会同时保留服务端校验所需的 `sid`、`azp`、`iss` 与 `aud`。头像只接受 Clerk 托管的 `img.clerk.com` / `images.clerk.dev` 地址，玩家不能通过 API 设置第三方图片链接。生产允许 Origin 固定为 `https://dm0203mj-alt.github.io`。

手动运行 “Online Worker CI and Deploy” 并勾选 `deploy` 后，流水线会先测试和 dry-run，再写入 Worker secrets、执行 D1 Migration、部署并请求 `/health`。生产冒烟测试通过前，不要设置 Pages 仓库变量 `VITE_ONLINE_ENABLED=true`。

## 灰度开启顺序

1. 部署前在本地 development Worker 验证 `/health` 与 `/ws-echo`；生产环境会主动关闭 `/ws-echo`。
2. 从已登录 GitHub Pages 会话获取普通 `session.getToken({ skipCache: true })`，解码确认 `aud`、`sid`、`azp`、`iss` 均存在，再用该 token 调用 `POST /api/me/bootstrap` 与 `POST /api/realtime-ticket`（`purpose: lobby`），两者必须返回 200；`/health` 不能替代这一步。
3. 用两个 Clerk 测试账号完成好友、休闲、排位、断线续弈和终局结算。
4. 设置 Pages Variables：`VITE_ONLINE_ENABLED=true`、`VITE_ONLINE_API_URL`、`VITE_CLERK_PUBLISHABLE_KEY`。
5. 重新运行 Pages workflow；如冒烟失败，立刻将 `VITE_ONLINE_ENABLED` 改回 `false`，单机版不受影响。
