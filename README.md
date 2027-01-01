<p align="center">
  <img src="./images/cover.png" alt="TGFlare · 徒手免费自建专属 TG WEB 代理">
</p>

<h3 align="center">高速 · 稳定 · 隐蔽 —— 零代码 3 分钟自建你的专属 Telegram 原生 WEB 代理</h3>

<p align="center">
  <img alt="Cloudflare Workers" src="https://img.shields.io/badge/Cloudflare-Workers-F38020?style=flat-square&logo=cloudflareworkers&logoColor=white">
  <img alt="Single File" src="https://img.shields.io/badge/%E5%8D%95%E6%96%87%E4%BB%B6-%E9%9B%B6%E4%BE%9D%E8%B5%96-0969DA?style=flat-square">
  <img alt="Clients" src="https://img.shields.io/badge/iOS%20%C2%B7%20Android%20%C2%B7%20Desktop-%E5%AE%98%E6%96%B9%E5%8E%9F%E7%94%9F%E7%9B%B4%E8%BF%9E-16A34A?style=flat-square">
  <img alt="License" src="https://img.shields.io/badge/License-GPL--3.0-6E7781?style=flat-square">
</p>

<p align="center">
  <strong>
    <a href="./TGFlare（混淆版）.js">获取脚本</a> ·
    <a href="#核心优势">核心优势</a> ·
    <a href="#性能与稳定性实测">性能实测</a> ·
    <a href="#免费域名去哪领">免费域名</a> ·
    <a href="#5-步零代码图文搭建">图文搭建</a> ·
    <a href="#常见问题">常见问题</a>
  </strong>
</p>

**不用买服务器、不用装第三方客户端、不用敲一行命令、也不用折腾一堆参数。** 只要一个免费的 Cloudflare 账号和**一个域名**，把单文件脚本粘进 Workers、设一个密码，就能拿到一条**全设备通用的 Telegram 官方原生代理链接**——在 iPhone、安卓、Windows、macOS、Linux 上点开链接确认即可直连。

## 核心优势

| 维度 | 核心亮点 | 实际体验 |
| --- | --- | --- |
| **零成本 · 单域名开箱即用** | 单文件零依赖（混淆版 **137.3 KB**），全程浏览器复制粘贴，**只需一个域名和一个密码（8 位及以上）** | 所有优化与防护全部内置默认生效；升级只换脚本，域名、密码与老链接 **100% 沿用** |
| **极速 · 边下边聊不卡** | **下行零转码直通** + **TCP/KWS 首连并发竞速（150ms 对冲）** + **BYOB 滞回复用** + **聊天 QoS 内存保护** | 单会话保留 `4 MiB`、单实例保留 `6 MiB` 给聊天与新连接首包，**多路下载大视频时发消息依然丝滑** |
| **高可用 · 切网秒级自愈** | **发包无回执看门狗（`4.5s`/`4s`）** + **静默切网多通道联动探测** + 跨洲 RTT 自适应 + 后台 `8s` 切回探活 | Wi-Fi ↔ 5G 切换（含未触发 `online` 事件的静默断链）多通道同步恢复，前台按需预热热备连接，**不断连、不假死** |
| **隐蔽 · 抗主动探测与 DPI** | **零 Oracle 伪装首页** + **多态运行时路由（`/r/<hash>`）** + **随机抖动心跳与随机填充** + **可选 `CAMOUFLAGE` 真站反代** | 抹除 `401`/`404` 差异与固定路径指纹；心跳 `38–52s`/`47–63s` 抖动并附 `1–64B` 随机填充；混淆版剥离内部导出、零明文敏感特征 |
| **全端原生兼容** | 原生支持 **iOS / Android / Windows / macOS / Linux** 官方客户端；桥接脚本为纯 **ES2018** | 修复 iOS WebKit 握手兼容并支持老旧国产安卓 WebView，覆盖 `0xef`/`0xee`/`0xdd` 三模式 |

## 工作原理

![手机或电脑上的 Telegram 通过 WEB 代理连接 TGFlare，再由 Worker 连接 Telegram 数据中心](./images/route.png)

启用 [WEB 代理](https://github.com/telegramdesktop/tproxy-server/blob/master/PROTOCOL.md) 后，客户端通过标准 HTTPS / WebSocket 连到你的 Cloudflare Worker，再由 TGFlare 分流转发至 Telegram 数据中心：

- **客户端 ↔ Cloudflare 边缘**：每个域名由 HKDF 独立派生多态会话/续期/WebSocket 路径与子协议前缀（并静默兼容旧路径），内置随机抖动心跳（前台 `38–52s`、后台 `47–63s`）、`1–64B` 随机填充 `PING`/`PONG`、发包无回执看门狗与多通道静默切网联动恢复。
- **聊天流量**：在官方 TCP 443（失败冷却后自动轮换官方 IPv4 / IPv6 备用节点，换流验证后自动切换入口 IP）与 WebSocket 间动态择优，结合下行零转码直通与 BYOB 滞回复用，低延迟、省 CPU。
- **媒体流量**：独立走 `kws` 主备与 `zws` 三级自动回退通道，并由聊天 QoS 预算上限隔离，避免挤占聊天与新连接首包资源。

## 性能与稳定性实测

本机模拟对照测试（Windows / Node.js 24，3 轮中位数）：

| 测试场景 | 对比基线（KWS） | v0.7.0（KWS） | v0.7.0（TCP） | 关键表现 |
| --- | ---: | ---: | ---: | --- |
| **持续下载** | 736.5 MiB/s | **746.7 MiB/s** | **945.4 MiB/s** | 下行加密 `0` 次，TCP 零拷贝直转 |
| **持续上传** | 664.7 MiB/s | **698.2 MiB/s** | **693.4 MiB/s** | 加密与帧头聚合稳定 |
| **512 KiB 媒体包** | — | **835.3 MiB/s** | **814.0 MiB/s** | 大包分片吞吐稳定 |
| **带载短消息**（边下边聊） | 0.241 ms (P50) | **0.240 ms (P50)** | **0.267 ms (P50)** | 下载 358–385 MiB/s 时消息仍为亚毫秒级 |
| **32 路并发混合传输** | 484.4 MiB/s | **426.5 MiB/s** | **374.8 MiB/s** | 预算峰值 `1.8 MiB`（KWS），P95 `5.6 ms` |

> 测试衡量的是 Worker 本身的处理能力，**不含公网延迟**。实际速度取决于你到 Cloudflare 以及 Cloudflare 到 Telegram 的线路质量。

<details>
<summary><b>查看工程验证与稳定性说明</b></summary>

- **自动化测试**：全套 Node 单元测试 **317 / 317** 通过（含弱网看门狗、静默切网联动探测、多态路由、抗 DPI 心跳抖动/填充、`CAMOUFLAGE` 反代与 SSRF 防护、聊天 QoS 预留与 BYOB 滞回复用）；本地 `workerd` 运行时 **16 / 16** 通过；与已发布旧版双向会话、Ticket、链接及 `/admin` 下线兼容校验通过（16 位及以上老密码升级不断线、免换链接）。
- **稳定性压测**：已通过 32 路并发分片媒体混合压测（**2,560 笔事务**、**256.6 MB 逐字节校验**，结束时活跃通道与残留缓冲均为 `0`）。
- **说明**：以上均为本机模拟数据，不包含真实运营商公网 RTT、丢包及 Cloudflare 免费版配额限制。

</details>

## 管理页预览

![电脑和手机上的 TGFlare 管理页，代理链接默认隐藏，下方可一键复制](./images/portal.png)

- **极简纯净**：打开域名在伪装页面输入密码即可进入，管理页仅保留 **查看链接**、**一键复制** 与 **退出登录**，没有任何多余按钮或杂乱面板。
- **默认掩码隐藏**：打开管理页看到圆点是正常的，直接点击 **一键复制** 即可获取完整链接，无需先暴露密钥。
- **零 Cookie · 严苛 CSP**：启用 `default-src 'none'` 内容安全策略且**不种植根路径 Cookie**，切到后台自动重新遮挡链接且不干扰 Telegram 内置浏览器。

## 免费域名去哪领

域名已在 [Cloudflare](https://dash.cloudflare.com/) 显示「有效」？直接跳到[5 步零代码图文搭建](#5-步零代码图文搭建)，用一个空闲的子域名即可。

还没有域名？下面两家都支持修改 **名称服务器（NS）**，选一家申请即可：

| 申请入口 | 免费后缀与申请方法 |
| --- | --- |
| [KataBump](https://katabump.com/en/free-domain) | `.kdns.fr`<br>登录后进入 **Domains** 申请。 |
| [DigitalPlat One](https://domain.digitalplat.org/) | `.qzz.io` `.dpdns.org`<br>点 **Register a domain**，输入想用的名字。 |

可选后缀和续期规则以申请页面为准，领到后建议设一个续期提醒。

### 把域名接入 Cloudflare

下文用 `example.com` 代表你的完整域名。接入时只填根域名，不加 `https://` 或 `cloud.` 前缀；到[第 4 步](#4-绑定自定义域名)才会用到 `cloud.example.com`。

1. **添加域名**：在 Cloudflare [添加站点](https://developers.cloudflare.com/fundamentals/manage-domains/add-site/)，输入完整域名并选择 **Free**。
2. **修改 NS**：回到域名平台找到 **Nameservers**，用 Cloudflare 分配的两条地址替换旧地址并保存。
3. **等待生效**：等 Cloudflare 中域名状态变为「有效」（Active）再继续。

## 5 步零代码图文搭建

### 1. 新建一个 Worker

打开 [Cloudflare 控制台](https://dash.cloudflare.com/)，进入 **计算 → Workers 和 Pages**，点 **创建应用程序 → 从 Hello World! 开始**。

![在创建应用程序菜单中选择从 Hello World! 开始](./images/01-start.png)

Worker 名称保留默认值即可，点右下角 **部署**。

![保留默认名称，点部署](./images/02-create.png)

### 2. 复制粘贴脚本

两版功能完全一致，任选其一即可：

- **[TGFlare（混淆版）.js](./TGFlare（混淆版）.js)**　推荐直接部署（已压为单行、剥离内部导出并全量编码隐藏敏感关键词，仅 **137.3 KB**）。
- **[TGFlare（源码版）.js](./TGFlare（源码版）.js)**　清晰可读，方便审计或二次修改。

打开文件，点右上角 **Copy raw file** 复制全部代码，回到 Worker 点 **编辑代码**。

![在 Worker 概述页打开编辑器](./images/03-edit.png)

点击左侧 `worker.js` 编辑区，按 `Ctrl + A` 全选（Mac 用 `⌘ + A`），按 `Ctrl + V` 粘贴，再点右上角 **部署**。

![替换 worker.js 的全部代码，再点右上角的部署](./images/04-paste.png)

### 3. 设置管理密码 p

进入 **设置 → 运行时变量和密钥 → 添加变量**。

![在运行时变量和密钥旁点添加变量](./images/05-settings.png)

选择 **生产** 环境，按以下顺序填写：

1. 左侧 **密钥 / 变量名** 填小写字母 `p`。
2. **值** 填密码，**8 位及以上即可**（推荐字母 + 数字组合；8–15 位自动启用双倍 PBKDF2 强加固，16 位及以上老密码升级 100% 沿用原链接）。你可以使用 [1Password 密码生成器](https://1password.com/zh-cn/password-generator) 一键生成并妥善保存。
3. 勾选右侧 **密钥**（若为下拉框则选 [Secret](https://developers.cloudflare.com/workers/configuration/secrets/)），点 **添加 1 个变量并部署**。

![左侧填小写 p，值填密码，右侧勾选密钥，再添加并部署](./images/06-password.png)

### 4. 绑定自定义域名

打开 **域 → 自定义域和路由 → 添加域名**（或「域和路由 → 添加 → 自定义域」）。

![给 Worker 添加自定义域名](./images/07-domain.png)

以 `cloud.example.com` 为例，把 `example.com` 换成你的域名。**建议起普通子域名（如 `notes`、`docs`、`blog`、`cloud`），避开 `tg`、`proxy`、`vpn` 等敏感词。如果输入框右侧已显示主域名，左侧只填 `cloud`。**

![右侧已有主域名时，左侧只填 cloud](./images/08-cloud.png)

点击 **添加域名**，等待 Cloudflare 自动配置好 DNS 与 HTTPS 证书。

### 5. 直接打开域名登录并复制启用

浏览器**直接打开** `https://cloud.example.com`（**无需再加 `/admin`**），在自动生成的英文访问页输入[第 3 步](#3-设置管理密码-p)保存的密码并回车即可进入管理页。

![直接打开自定义域名，在英文伪装页面输入管理密码即可进入后台](./images/09-login.png)

点 **一键复制**（无需先点查看链接），粘贴到自己的 **Telegram 收藏夹（Saved Messages）** 后直接点击连接启用。

![代理链接隐藏时也可以直接复制](./images/10-copy.png)

> [!IMPORTANT]
> **零 Oracle 防探测**：非法 `?bridge=`、未知查询参数与错误 `POST /` 均统一返回 `200` 静态伪装页，内置 `/robots.txt` 与域名专属 `/favicon.ico`。如需更高隐蔽性，在**复制好代理链接后**可额外设置可选环境变量 `CAMOUFLAGE`（例如 `https://example.org/`）将非代理访问透明反代到真实公开站点；随时删除该变量即可重新打开登录页。
> `tg://webproxy?...` 包含代理密钥，请勿将链接发到公开群聊，截图求助时务必遮住域名、密码和完整链接。建议在 Cloudflare 控制台 **Settings → Domains & Routes** 中只保留自定义域名、关闭默认测试子域，并将 SSL/TLS 模式保持为 **Full (strict)** + **TLS 1.3**。

## 升级与回退

**升级只换脚本，域名、密码与老链接全部保留。**

1. 在 Worker 的 **Deployments** 页面记下当前版本号，便于随时回退。
2. 打开 **编辑代码**，用[最新脚本](./TGFlare（混淆版）.js)完整替换旧代码并点 **部署**。
3. 用原链接收发消息与加载图片验证（v0.7.0 静默兼容旧路径，升级过程不掉线）；若异常，在 **Deployments** 中一键回退至第 1 步记录的版本。

## 常见问题

**1. 打开域名看到一个英文笔记/档案索引页，正常吗？**  
正常。这是按域名哈希生成的“千人千面”零 Oracle 伪装入口，直接在这个页面输入你的密码 `p` 回车即可进入 TGFlare 管理页。如果看到 `Hello World!`，说明[第 2 步](#2-复制粘贴脚本)还未粘贴部署脚本。

**2. 域名一直显示「待处理」怎么办？**  
回到申请域名的平台，核对 Cloudflare 分配的两条 NS 地址是否漏填、拼错或残留旧记录，保存后等待生效。

**3. 输入密码后提示错误或进不去怎么办？**  
确认打开的是域名首页 `https://你的域名`（不是 `/admin`），且生产环境里变量名为小写 `p`、密码长度不少于 **8 位**；若此前配置过可选变量 `CAMOUFLAGE`，请先将其删除后再登录。连续输错多次会触发 60 秒限流保护，稍等片刻重试即可。

**4. 电脑能连，但手机（尤其流量）连不上怎么办？**  
大多数网络保持 Cloudflare 默认设置即可直接连接。若电脑正常、手机流量一直转圈，请先确认手机已更新到支持 WEB 代理的**官方最新版** Telegram，再按顺序排查：① 关闭手机 VPN 后用浏览器打开 `https://你的域名` 看能否正常加载页面，确认节点本身畅通；② 若个别运营商对跨国 UDP 443 限速或丢包，可进入 Cloudflare 域名面板 → **速度 → 设置 → 协议优化**（旧界面为 **速度 → 优化 → 协议优化**），关闭 **`HTTP/3 (with QUIC)`**；③ 若仍异常，可在 **SSL/TLS → 边缘证书** 中关闭 **ECH** 后重试。

**5. 某些地区 `ping` 不通节点域名，是不是挂了？**  
不一定。**ICMP `ping` 不通 ≠ 代理连不上**（部分 Cloudflare 节点或运营商会对 ping 包限速或丢弃）。请关闭手机 VPN 后直接用浏览器访问 `https://你的域名`——能打开英文伪装页就是通的；如果浏览器也打不开，多为该免费域名后缀在当地受 DNS 污染或 SNI 阻断，更换另一个免费后缀或常规独立域名即可。

**6. 手机锁屏、切后台或切换 Wi-Fi / 5G 后会不会假死？**  
不会。v0.7.0 内置随机抖动心跳、发包无回执看门狗与静默切网多通道联动自愈：后台超过 `8s` 切回立即探活，切网或发生静默断链时所有失效通道同步探测重建，活跃下载流不会被误判中断。

**7. 连上很快，但下载视频还是慢怎么排查？**  
先分别用 Wi-Fi 与手机流量下载同一个未缓存文件对比，判断是否为本地运营商晚高峰国际出口拥塞；仅在手机流量明显慢于 Wi-Fi 时，可尝试到 Cloudflare 域名面板 → **速度 → 设置 → 协议优化** 关闭 `HTTP/3 (with QUIC)`。

## 使用声明与开源许可

本项目仅供个人学习、技术研究与测试。请仅在获得授权的环境中使用，并遵守当地法律法规与服务商条款。

基于 [ToiCF/CF-Workers-TGProxy](https://github.com/ToiCF/CF-Workers-TGProxy/tree/e565c57ff58656fd544755f67e1c266148c0b88f) 修改，按 [GPL-3.0-only](./LICENSE) 分发。[本版完整源码与构建脚本](https://github.com/TGFlare/TGFlare/tree/67267cb61c54e7c7187726cb8df97eba3edd8453)。

---

<p align="center">
  <a href="https://cloudflare.com"><img src="./images/built-with-cloudflare.svg" alt="Built with Cloudflare" width="184" height="39"></a>
</p>

<p align="center">感谢 <a href="https://cloudflare.com">Cloudflare</a> 提供 Workers 平台和详尽的<a href="https://developers.cloudflare.com/workers/">开发文档</a>。<br>
<sub>TGFlare 是独立开源项目，与 Cloudflare 无隶属关系。</sub></p>
