# TGFlare v0.5.1 源码与构建

如果你只想部署 TGFlare，去[主分支的图文教程](https://github.com/TGFlare/TGFlare/tree/main#5-步零代码图文搭建)选一份脚本即可。这里提供 v0.5.1 的完整源文件、构建脚本、依赖锁文件、教程配图与回退验证脚本。

## 核对构建结果

使用 Node.js 24，在本目录运行以下命令：

```sh
npm ci --ignore-scripts
npm run check
```

`npm run check` 会在内存中重建两份脚本，并逐字节比对本目录中的成品。

## 修改后重新构建

修改 `src/` 下的模块后，运行以下命令生成新的同名成品：

```sh
npm run build
```

- **[TGFlare（源码版）.js](./TGFlare（源码版）.js)** 将各个模块合并成一份可直接部署的脚本。
- **[TGFlare（混淆版）.js](./TGFlare（混淆版）.js)** 通过 **ES2018** 语法门禁校验后压缩为单行，并缩短非热路径标识名。

## 复现故障切换测试

```sh
node scripts/check-fallback.mjs
```

[测试脚本](./scripts/check-fallback.mjs) 分别对两份成品模拟三种 WebSocket 主入口故障（HTTP 502、网络错误、握手时连接已关闭），每种重复 100 次，并验证双入口均不可用时按预期失败。

## v0.5.1 主要变更

- **极简深色管理面板重构**：重新设计 `/admin` 管理页与登录页，采用克制的深色卡片式布局，移动端与桌面端自适应对齐，默认隐藏链接并支持点击 **一键复制** 切换为绿色已复制反馈。
- **登录页密码显隐切换**：为登录页密码框加入极简 **显示 / 隐藏** 切换按钮（纯 ES2018 脚本，经构建门禁校验），减少手动输入长密码时的误触与限流。
- **精简多余入口与收紧 CSP**：移除 `直接连接`、`复制 t.me 链接`、折叠帮助面板、`节点连通检测` 及后端 `POST /admin?check=1`（保留 `HEAD /admin?probe=1`），管理页内容安全策略收紧为严格的 `default-src 'none'`（移除 `connect-src 'self'`）。
- **同步教程配图**：更新 `images/portal.png`、`images/09-login.png` 与 `images/10-copy.png`，与新版管理页和登录页保持完全一致。

## v0.5.0 已有核心能力

- **下行零转码直通**、Direct TCP 流式直转与就绪分片聚合；**ES2018** 桥接与 iOS `WKWebView` 握手兼容；官方 TCP 443（IPv4/IPv6 自动轮换）与媒体 `kws` / `zws` 三级回退；45 秒自适应心跳与唤醒探测；域名哈希伪装首页与 60 秒滑动窗口登录限流。

## 许可

基于 [ToiCF/CF-Workers-TGProxy](https://github.com/ToiCF/CF-Workers-TGProxy/tree/e565c57ff58656fd544755f67e1c266148c0b88f) 修改，按 [GPL-3.0-only](./LICENSE) 分发。
