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

**不用买服务器、不用装第三方客户端、不用敲一行命令、也不用折腾一堆参数。** 只要一个免费的 Cloudflare 账号和域名，把单文件脚本粘进 Workers、设一个密码，就能拿到一条**全设备通用的 Telegram 官方原生代理链接**——在 iPhone、安卓、Windows、macOS、Linux 上点开链接确认即可直连。

## 核心优势

| 维度 | 核心亮点 | 实际体验 |
| --- | --- | --- |
| **零成本 · 开箱即用** | 单文件零依赖（混淆版仅 **87.5 KB**），全程浏览器复制粘贴，**只需填一个密码** | 所有优化与防护全部内置默认生效；升级只换脚本，域名、密码与老链接 **100% 沿用** |
| **极速 · 低耗** | **下行零转码直通**（Worker 下行 `0` 次重加密）+ Direct TCP 流式直转与分片聚合 | 大幅节省 Cloudflare 免费版 CPU 与内存；**边下大视频边聊不卡** |
| **高可用 · 不断连** | 聊天走 TCP 443（IPv4/IPv6 自动轮换）与 WS 动态竞速；媒体支持 `kws` 主备 + `zws` 三级回退 | 弱网首连超时自动重试；**45 秒自适应心跳**穿透 100 秒空闲强断，锁屏/切网瞬时自愈 |
| **隐蔽 · 安全** | 内置按域名哈希的中性英文伪装首页，未登录管理页零代理指纹，自带 60 秒滑动窗口防爆破 | 无需额外配置即可隐藏特征，代理密钥默认掩码保护 |
| **全端原生兼容** | 原生支持 **iOS / Android / Windows / macOS / Linux** 官方客户端；桥接脚本为纯 **ES2018** | 修复 iOS WebKit 握手兼容并支持老旧国产安卓 WebView，覆盖 `0xef`/`0xee`/`0xdd` 三模式 |

## 工作原理

![手机或电脑上的 Telegram 通过 WEB 代理连接 TGFlare，再由 Worker 连接 Telegram 数据中心](./images/route.png)

启用 [WEB 代理](https://github.com/telegramdesktop/tproxy-server/blob/master/PROTOCOL.md) 后，客户端通过标准 HTTPS / WebSocket 连到你的 Cloudflare Worker，再由 TGFlare 分流转发至 Telegram 数据中心：

- **客户端 ↔ Cloudflare 边缘**：标准 WebSocket 承载层，内置 45 秒自适应心跳与前后台/切网/休眠探测，唤醒即检、失效即重建。
- **聊天流量**：在官方 TCP 443（失败冷却后自动轮换官方 IPv4 / IPv6 备用节点）与 WebSocket 间动态择优，结合下行零转码直通，低延迟、省 CPU。
- **媒体流量**：独立走 `kws` 主备与 `zws` 三级自动回退通道，将大图与视频下载和聊天消息隔离开来。

## 性能与稳定性实测

本机模拟对照测试（Windows / Node.js 24，7 轮中位数，对比优化前基线）：

| 测试场景 | 优化前（KWS） | 优化后（KWS） | 优化后（TCP） | 关键提升 |
| --- | ---: | ---: | ---: | --- |
| **持续下载** | 641.6 MiB/s | **2,017.2 MiB/s** | **906.9 MiB/s** | KWS **+214%**，下行加密 `0` 次，预算内存 **-83%** |
| **边下边聊**（短消息 P95） | 0.455 ms | **0.262 ms** | 0.724 ms | KWS 消息延迟 **-42%**，下载吞吐 **+155%** |
| **48 KiB 分片媒体上传** | 328.1 MiB/s | 309.8 MiB/s | **410.6 MiB/s** | TCP **+25%**，加密调用 **-79%**，预算内存 **-21%** |
| **32 路并发混合传输** | 352.9 MiB/s | **609.6 MiB/s** | **417.9 MiB/s** | KWS **+73%**，P50 **-73%**，预算内存 **-50%** |

> 测试衡量的是 Worker 本身的处理能力，**不含公网延迟**。实际速度取决于你到 Cloudflare 以及 Cloudflare 到 Telegram 的线路质量。

<details>
<summary><b>查看工程验证与稳定性说明</b></summary>

- **自动化测试**：源码版与混淆版各通过 **191 / 191** 项 Node 单元测试；本地 `workerd` 运行时双目标通过 **13 / 13** 项测试；与已发布旧版双向会话、Cookie、Ticket 及链接兼容校验通过（老部署升级不断线）。
- **稳定性压测**：优化后的传输内核已通过 20 秒 32 路并发分片媒体混合压测（**9,856 笔事务**、**987.8 MB 逐字节校验**，结束时活跃通道与残留缓冲均为 `0`）。
- **说明**：以上均为本机模拟数据，不包含真实运营商公网 RTT、丢包及 Cloudflare 免费版配额限制。

</details>

## 管理页预览

![电脑和手机上的 TGFlare 管理页，代理链接默认隐藏，右侧可一键复制](./images/portal.png)

- **默认掩码隐藏**：打开管理页看到圆点是正常的，直接点击 **一键复制** 即可获取完整链接，无需先暴露密钥。
- **一键直连与跨设备分享**：支持 **直接连接**（在当前设备拉起客户端）、**一键复制**（`tg://webproxy?...`）与 **复制 `t.me` 链接**（粘贴到 Telegram 收藏夹跨设备点击）。
- **一键节点检测**：内置手动触发的「节点连通检测」，点击后立即测量 **本机到节点延迟**，并查看边缘节点 `colo`、DC1–5 聊天 TCP 与媒体 KWS 连通延迟。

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

- **[TGFlare（混淆版）.js](./TGFlare（混淆版）.js)**　推荐直接部署（已压为单行，仅 **87.5 KB**）。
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
2. **值** 填随机密码，至少 16 位。推荐使用 [1Password 密码生成器](https://1password.com/zh-cn/password-generator) 生成 24 位随机密码并妥善保存。
3. 勾选右侧 **密钥**（若为下拉框则选 [Secret](https://developers.cloudflare.com/workers/configuration/secrets/)），点 **添加 1 个变量并部署**。

![左侧填小写 p，值填密码，右侧勾选密钥，再添加并部署](./images/06-password.png)

### 4. 绑定自定义域名

打开 **域 → 自定义域和路由 → 添加域名**（或「域和路由 → 添加 → 自定义域」）。

![给 Worker 添加自定义域名](./images/07-domain.png)

以 `cloud.example.com` 为例，把 `example.com` 换成你的域名。**如果输入框右侧已显示主域名，左侧只填 `cloud`。**

![右侧已有主域名时，左侧只填 cloud](./images/08-cloud.png)

点击 **添加域名**，等待 Cloudflare 自动配置好 DNS 与 HTTPS 证书。

> [!TIP]
> **让手机 4G/5G 秒连的推荐设置**：绑好域名后，建议顺手进入 Cloudflare 域名面板 → **网络（Network）**，**关闭 `HTTP/3 (with QUIC)`**。国内手机移动网络常对跨国 UDP 443 限速或丢包，关闭后手机端首连与稳定性会明显更好。

### 5. 登录管理页并直接点击启用

浏览器打开 `https://cloud.example.com/admin`，输入[第 3 步](#3-设置管理密码-p)保存的密码，点 **登录**。

![在自定义域名末尾加上 /admin，用管理密码登录](./images/09-login.png)

点 **直接连接** 可在当前设备拉起 Telegram；或点 **一键复制** / **复制 `t.me` 链接**，粘贴到自己的 **Telegram 收藏夹（Saved Messages）** 后直接点击连接。

![代理链接隐藏时也可以直接复制](./images/10-copy.png)

> [!IMPORTANT]
> `/admin` 是管理入口，`tg://webproxy?...` 与 `https://t.me/webproxy?...` 均包含代理密钥。请勿将链接发到群聊，截图求助时务必遮住域名、密码和完整链接。
> 建议在 Cloudflare 控制台 **Settings → Domains & Routes** 中只保留自定义域名、关闭默认测试子域，并将 SSL/TLS 模式保持为 **Full (strict)** + **TLS 1.3**。

## 升级与回退

**升级只换脚本，域名、密码与老链接全部保留。**

1. 在 Worker 的 **Deployments** 页面记下当前版本号，便于随时回退。
2. 打开 **编辑代码**，用[最新脚本](./TGFlare（混淆版）.js)完整替换旧代码并点 **部署**。
3. 用原链接收发消息与加载图片验证；若异常，在 **Deployments** 中一键回退至第 1 步记录的版本。

## 常见问题

**1. 打开域名只看到一个英文静态页，正常吗？**  
正常。这是内置的防探测伪装首页，在地址末尾加上 `/admin` 即可登录管理页。如果看到 `Hello World!`，说明[第 2 步](#2-复制粘贴脚本)还未粘贴部署脚本。

**2. 域名一直显示「待处理」怎么办？**  
回到申请域名的平台，核对 Cloudflare 分配的两条 NS 地址是否漏填、拼错或残留旧记录，保存后等待生效。

**3. 管理页打不开或提示密码错误？**  
确认网址以 `/admin` 结尾，且生产环境里变量名为小写 `p`、密码长度不少于 16 位。连续输错多次会触发 60 秒限流保护，稍等片刻重试即可。

**4. 电脑能连，但手机（尤其流量）连不上怎么办？**  
先确认手机已更新到支持 WEB 代理的**官方最新版** Telegram，再按顺序排查：① 进入 Cloudflare 域名面板 → **网络（Network）** **关闭 `HTTP/3 (with QUIC)`**；② 若 Wi-Fi 能连、流量连不上，在同一页面尝试关闭 **IPv6 兼容性**（部分省网手机流量 IPv6 国际出口丢包），或在 **SSL/TLS → 边缘证书** 中关闭 **ECH**；③ 关闭手机 VPN 后用浏览器打开 `https://你的域名/admin` 点击「节点连通检测」，能看到本机到节点延迟说明节点本身畅通。

**5. 某些地区 `ping` 不通节点域名，是不是挂了？**  
不一定。**ICMP `ping` 不通 ≠ 代理连不上**（部分 Cloudflare 节点或运营商会对 ping 包限速或丢弃）。请关闭手机 VPN 后直接用浏览器访问 `https://你的域名`——能打开英文伪装页就是通的；如果浏览器也打不开，多为该免费域名后缀在当地受 DNS 污染或 SNI 阻断，更换另一个免费后缀或常规独立域名即可。

**6. 手机锁屏、切后台或切换 Wi-Fi / 5G 后会不会假死？**  
不会。内置 45 秒自适应心跳与前后台/切网/休眠探测，唤醒后会自动检测并重建失效连接，活跃下载流不会被误判中断。

**7. 连上很快，但下载视频还是慢怎么排查？**  
先在管理页展开「节点连通检测」确认本机到节点延迟、边缘节点与 DC 延迟，再用 Wi-Fi 与流量分别下载同一个未缓存文件对比；同时确认已关闭 `HTTP/3 (with QUIC)`。

## 使用声明与开源许可

本项目仅供个人学习、技术研究与测试。请仅在获得授权的环境中使用，并遵守当地法律法规与服务商条款。

基于 [ToiCF/CF-Workers-TGProxy](https://github.com/ToiCF/CF-Workers-TGProxy/tree/e565c57ff58656fd544755f67e1c266148c0b88f) 修改，按 [GPL-3.0-only](./LICENSE) 分发。[本版完整源码与构建脚本](https://github.com/TGFlare/TGFlare/tree/6bc063cffb6102357282b0a11e0898c06bdf301d)。

---

<p align="center">
  <a href="https://cloudflare.com"><img src="./images/built-with-cloudflare.svg" alt="Built with Cloudflare" width="184" height="39"></a>
</p>

<p align="center">感谢 <a href="https://cloudflare.com">Cloudflare</a> 提供 Workers 平台和详尽的<a href="https://developers.cloudflare.com/workers/">开发文档</a>。<br>
<sub>TGFlare 是独立开源项目，与 Cloudflare 无隶属关系。</sub></p>
