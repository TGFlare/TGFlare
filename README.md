# TGFlare 源码与构建

如果你只想部署 TGFlare，去[主分支的图文教程](https://github.com/TGFlare/TGFlare/tree/main#图文搭建)选一份脚本即可。这里提供本版的源文件、构建脚本、依赖锁文件、教程配图和测试数据。

## 核对构建结果

使用 Node.js 24，在本目录运行以下命令。

```sh
npm ci --ignore-scripts
npm run check
```

`npm run check` 会在内存中重建两份脚本，逐一比对本目录中的成品。只想核对文件，运行到这里就可以了。

## 修改后重新构建

修改 `src/` 下的模块后，运行以下命令。构建会覆盖本目录中的两份同名脚本。

```sh
npm run build
```

- **[TGFlare（源码版）.js](./TGFlare（源码版）.js)** 将各个模块合并成一份可直接部署的脚本。
- **[TGFlare（混淆版）.js](./TGFlare（混淆版）.js)** 在源码版的基础上压缩代码，并缩短部分局部变量名。

## 复现故障切换测试

```sh
node scripts/check-fallback.mjs
```

[测试脚本](./scripts/check-fallback.mjs) 分别对两份成品模拟三种 WebSocket 主入口故障，每种重复 100 次。

1. 主入口返回 HTTP 502。
2. 连接时发生网络错误。
3. 握手完成时连接已关闭。

每次测试都会检查是否尝试了不同的入口，以及返回的是否为备用连接。脚本还会模拟两个入口都不可用的情况，确认连接按预期失败。测试只覆盖建立连接的过程。

## 读懂测速图

[逐轮数据](./measurements.csv) 来自 Windows 和 Node.js 24.16.0 环境下运行的混淆版。下载、上传、边下载边收发短消息分三组测试。每组先预热一次，再测 11 轮。

| 指标 | 计算方法 |
| --- | --- |
| 持续下载、持续上传 | 单独测试每个方向，用总字节数除以耗时，换算成 MiB/s。 |
| 下载期间消息往返 P95 | 在同一会话中模拟媒体下载和短消息回显。只统计首批与末批下载之间完成的往返，按耗时从短到长排列，取第 ⌈0.95 × 样本量⌉ 项。 |

[测速图](./images/speed.png) 显示各项指标 11 轮的中位数。测试在本机完成，未经过 Cloudflare 或 Telegram 公网。

## 修改与许可

2026-12-24 更新了管理页标识、配色、构建输出文件名、文档和配图，保留原有传输与会话逻辑。

基于 [ToiCF/CF-Workers-TGProxy](https://github.com/ToiCF/CF-Workers-TGProxy/tree/e565c57ff58656fd544755f67e1c266148c0b88f) 修改，按 [GPL-3.0-only](./LICENSE) 分发。
