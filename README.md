# TGFlare v0.5.0 源码与构建

如果你只想部署 TGFlare，去[主分支的图文教程](https://github.com/TGFlare/TGFlare/tree/main#5-步零代码图文搭建)选一份脚本即可。这里提供 v0.5.0 的完整源文件、构建脚本、依赖锁文件、教程配图与回退验证脚本。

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

## v0.5.0 主要变更

- **下行零转码直通**：上游直接按客户端派生密钥/IV 加密下行数据，Worker 下行 `0` 次重加密；配合 Direct TCP 流式直转与就绪分片聚合，大幅降低 CPU 与内存占用。
- **移动端与弱网兼容**：浏览器桥接与管理页脚本全面降级至纯 **ES2018**（兼容老旧国产安卓系统 WebView）；移除 `101` 握手中的空 `Sec-WebSocket-Extensions` 头以兼容 iOS `WKWebView`；放宽弱网首连窗口并支持握手超时自动重试 1 次，同时兼容 `Uint8Array` / 跨 realm `ArrayBuffer` 帧。
- **高可用自动换线与保活**：官方 TCP 443 接入 IPv4 / IPv6 备用节点失败自动轮换；媒体通道支持 `kws` 主备 + `zws` 三级回退；新增 45 秒自适应心跳与 `document` `visibilitychange` / 切网 / OS 休眠唤醒探测（不误杀活跃下载流）。
- **默认伪装与零配置精简**：根路径按域名哈希输出中性英文静态页（移除 `Welcome to nginx!` 特征），登录限流升级为 60 秒滑动窗口；配置缓存去明文，移除多余可选参数，保持只需设置一个管理密码 `p`。
- **管理页体验**：移除二维码生成，保留 **直接连接**、**一键复制**、**复制 `t.me` 链接** 与按需 **节点连通检测**（实测本机到边缘节点 RTT + TCP DC1–5 + 媒体 KWS DC2/5）。

## 许可

基于 [ToiCF/CF-Workers-TGProxy](https://github.com/ToiCF/CF-Workers-TGProxy/tree/e565c57ff58656fd544755f67e1c266148c0b88f) 修改，按 [GPL-3.0-only](./LICENSE) 分发。
