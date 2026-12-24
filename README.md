![TGFlare · 徒手免费自建专属 TG WEB 代理](./images/cover.png)

<h3 align="center">高速下载，稳定连接，自动换线</h3>

<p align="center">
  <strong><a href="./TGFlare（混淆版）.js">拿脚本</a> · <a href="#免费域名去哪领">免费域名</a> · <a href="#图文搭建">图文搭建</a> · <a href="#常见问题">答疑</a></strong>
</p>

**iPhone、安卓手机、电脑共用一条链接。** 从管理页一键复制，存进 Telegram 收藏夹。只要客户端支持 [WEB 代理](https://github.com/telegramdesktop/tproxy-server#6-configure-a-telegram-client)，在每台设备上点开链接、确认启用就行，地址和密钥都不用手填。

**搭建只用浏览器，最大难度是熟练掌握复制粘贴。** 准备一个 [Cloudflare 免费账号](https://dash.cloudflare.com/sign-up) 和一个[免费域名](#免费域名去哪领)，把脚本粘到 Workers，设个密码，绑好域名就行。以后[升级](#升级与回退)只换脚本，域名和配置不变，老链接照用。

## 工作原理

![手机或电脑上的 Telegram 通过 WEB 代理连接 TGFlare，再由 Worker 连接 Telegram 数据中心](./images/route.png)

启用 [WEB 代理](https://github.com/telegramdesktop/tproxy-server/blob/master/PROTOCOL.md) 后，Telegram 客户端先连到你部署的 Worker，再由 TGFlare 转发请求。对每个 Telegram 数据中心，TGFlare 都会分别记录聊天和媒体线路的表现。

- **聊天消息**可以走 TCP 或 WebSocket，优先尝试近期表现较好的线路。
- **图片和视频**走 WebSocket，主入口连不上时自动尝试备用入口。

## 速度与稳定性

### 边下视频，边回消息

下载大文件时，发一条消息要等多久？我们在同一个会话里持续下载文件，同时反复收发短消息，记录每条消息的往返时间。

![11 轮本机模拟的中位数。持续下载 301.6 MiB/s，持续上传 525.6 MiB/s，下载期间短消息往返 P95 为 0.408 毫秒](./images/speed.png)

11 轮本机模拟中，持续下载吞吐量的中位数为 **301.6 MiB/s**，下载期间短消息往返时间的 P95 中位数为 **0.408 毫秒**。

这组数据衡量的是脚本的处理速度，**不含公网延迟**。实际下载速度还取决于你到 Cloudflare、Cloudflare 到 Telegram 两段线路。

### 首选线路连不上，自动试备用线路

以首次建立聊天连接为例，如果 TCP 等了 **400 毫秒** 还没连上，TGFlare 会同时尝试可用的 WebSocket 线路。某个入口连续失败，后续连接会先绕开它，过一段时间再试。

我们模拟了 WebSocket 主入口故障。备用入口可用时，**源码版和混淆版各测 300 次，全部切换成功**。测试只覆盖建立连接的过程，下载中途断线仍可能需要重试。

<details>
<summary><b>查看测速方法、原始数据和故障测试结果</b></summary>

在 Windows 上用 Node.js 24 运行混淆版。下载、上传和边下载边收发消息分开测，每组预热一次，再测 11 轮。

只统计下载期间完成的消息往返。每轮约有 95% 的消息在该轮 P95 所示的时间内完成往返。图中展示的是各项指标 11 轮的中位数。[查看逐轮数据](https://github.com/TGFlare/TGFlare/blob/aeefc050d5678cb5673f0ce9caeef4963144860d/measurements.csv)

| 主入口故障 | 源码版 | 混淆版 |
| --- | ---: | ---: |
| 返回 HTTP 502 | 100 / 100 | 100 / 100 |
| 连接时发生网络错误 | 100 / 100 | 100 / 100 |
| 握手完成时连接已关闭 | 100 / 100 | 100 / 100 |

表中记录成功切换次数与测试次数。两个入口都不可用时，两版都会报告连接失败。[查看故障测试脚本](https://github.com/TGFlare/TGFlare/blob/aeefc050d5678cb5673f0ce9caeef4963144860d/scripts/check-fallback.mjs)

</details>

## 管理页预览

![电脑和手机上的 TGFlare 管理页，代理链接默认隐藏，右侧可一键复制](./images/portal.png)

看到一排圆点是正常的。直接点 **一键复制** 就能拿到完整链接，不用先显示密钥。

## 免费域名去哪领

域名已在 [Cloudflare](https://dash.cloudflare.com/) 显示「有效」？直接跳到[图文搭建](#图文搭建)，用一个空闲的子域名即可。

还没有域名？下面两家都支持修改 **名称服务器（NS）**，选一家申请即可。

| 申请入口 | 免费后缀与申请方法 |
| --- | --- |
| [KataBump](https://katabump.com/en/free-domain) | `.kdns.fr`<br>登录后进入 **Domains** 申请。 |
| [DigitalPlat One](https://domain.digitalplat.org/) | `.qzz.io` `.dpdns.org`<br>点 **Register a domain**，输入想用的名字。 |

可选后缀和续期时间以申请页面为准。领到域名后，记得设个续期提醒。

### 把域名接入 Cloudflare

下文用 `example.com` 代表你领到的完整域名。接入时只填域名，不加 `https://` 或 `cloud.` 前缀。到[第 4 步](#4-绑定域名)才会用到 `cloud.example.com`。

1. **添加域名。** 在 Cloudflare [添加站点](https://developers.cloudflare.com/fundamentals/manage-domains/add-site/)，输入完整域名，选 **Free**。如果域名已经在用，先核对网站和邮箱的 DNS 记录。
2. **修改 NS。** 回到申请域名的平台，找到 **Nameservers**，用 Cloudflare 分配的两条地址替换原来的地址，保存。
3. **等待生效。** 回到 Cloudflare，等域名状态变成「有效」（Active）再继续。如果一直显示「待处理」，见[常见问题第 2 条](#常见问题)。

## 图文搭建

### 1. 新建一个 Worker

打开 [Cloudflare 控制台](https://dash.cloudflare.com/)，进入 **计算 → Workers 和 Pages**，点 **创建应用程序 → 从 Hello World! 开始**。

![在创建应用程序菜单中选择从 Hello World! 开始](./images/01-start.png)

Worker 名称保留默认值即可。点右下角的 **部署**。

![保留默认名称，点部署](./images/02-create.png)

### 2. 复制一份脚本

两版功能相同，选一份就行。

- **[TGFlare（混淆版）.js](./TGFlare（混淆版）.js)**　直接部署选这份，代码已压成一行。
- **[TGFlare（源码版）.js](./TGFlare（源码版）.js)**　方便阅读和修改，也能直接部署。

打开文件，点右上角的 **Copy raw file** 复制全部代码。回到刚建好的 Worker，点 **编辑代码**。

![在 Worker 概述页打开编辑器](./images/03-edit.png)

点一下左侧 `worker.js` 的代码区，按 `Ctrl + A` 全选，按 `Ctrl + V` 粘贴，再点 **部署**。Mac 用 `⌘` 代替 `Ctrl`。

![替换 worker.js 的全部代码，再点右上角的部署](./images/04-paste.png)

### 3. 设一个管理密码

进入 **设置 → 运行时变量和密钥 → 添加变量**。图里的 `p` 是添加成功后的样子。

![在运行时变量和密钥旁点添加变量](./images/05-settings.png)

选择 **生产** 环境。图中有两处「密钥」，按下面的顺序填写。

1. 在左侧 **密钥** 框填小写字母 `p`。
2. 在 **值** 一栏填随机密码，至少 16 个字符。建议用 [1Password 密码生成器](https://1password.com/zh-cn/password-generator) 生成 24 位随机密码，保存好再粘贴。
3. 勾选右侧的 **密钥**。如果界面显示类型下拉框，选 [Secret](https://developers.cloudflare.com/workers/configuration/secrets/)。

最后点 **添加 1 个变量并部署**。

![左侧填小写 p，值填密码，右侧勾选密钥，再添加并部署](./images/06-password.png)

### 4. 绑定域名

打开 **域 → 自定义域和路由 → 添加域名**。如果看到的是「域和路由」，点 **添加 → 自定义域**。

![给 Worker 添加自定义域名](./images/07-domain.png)

以 `cloud.example.com` 为例，把 `example.com` 换成你接入 Cloudflare 的域名。**如果输入框右侧已有域名，左侧只填 `cloud`。**

![右侧已有主域名时，左侧只填 cloud](./images/08-cloud.png)

点 **添加域名**，等 Cloudflare [配置好 DNS 和 HTTPS 证书](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)。

### 5. 在 Telegram 里启用

在刚绑定的域名末尾加上 `/admin`，例如 `https://cloud.example.com/admin`。用浏览器打开，在 **访问密码** 一栏输入[第 3 步](#3-设一个管理密码)保存的密码，点 **登录**。

![在自定义域名末尾加上 /admin，用管理密码登录](./images/09-login.png)

点 **一键复制**。看到「链接已复制」，就可以回 Telegram 了。如果浏览器提示手动复制，按提示复制完整链接。

![代理链接隐藏时也可以直接复制](./images/10-copy.png)

把链接发到自己的 **收藏夹（Saved Messages）**，点开并确认启用。等 Telegram 显示「已连接」，发一条消息，再打开一张没看过的图片，检查聊天和媒体加载是否正常。

> [!IMPORTANT]
> `/admin` 是管理页地址。以 `tg://webproxy` 开头的是代理链接，里面带有密钥。请勿把链接发到群里，截图求助时也要遮住域名、密码和完整链接。

## 升级与回退

**升级只换脚本。** 域名、密码和原有绑定保持不变，旧链接就能继续用。

1. 在 Worker 的 **Deployments** 里记下当前版本，方便回退。
2. 打开 **编辑代码**，用[新脚本](./TGFlare（混淆版）.js)替换全部旧代码，点 **部署**。
3. 用原链接收发消息、打开图片。如果更新后连接异常，在 **Deployments** 里回退到第 1 步记下的版本。

## 常见问题

**1. 打开域名后，为什么是欢迎页？**  
看到 `Welcome to nginx!` 是正常的。在地址末尾加上 `/admin` 就能打开管理页。如果看到的是 `Hello World!`，回到[第 2 步](#2-复制一份脚本)检查是否已替换代码并部署。

**2. 域名一直显示「待处理」，怎么办？**  
回到申请域名的平台，对照 Cloudflare 分配的两条 NS，检查有没有漏填、拼错或保留旧地址。刚改完需要等一段时间才能生效。

**3. 管理页打不开或提示密码错误？**  
先确认地址以 `/admin` 结尾，再按[第 3 步](#3-设一个管理密码)检查生产环境里的变量。`p` 是变量名，登录时要输入「值」里保存的密码，至少 16 个字符。

**4. 电脑连上了，手机却没反应？**  
每台设备都要单独启用。确认手机上的 Telegram 支持 WEB 代理后，打开收藏夹里的完整链接，按提示确认。

**5. 连接很快，为什么下载还是慢？**  
建立连接只需收发少量数据，下载大文件则取决于线路能持续传多快。可以分别用 Wi-Fi 和移动网络下载同一个文件，比较同一时段的速度。两次都要确认文件还没缓存到本机。

## 使用声明与开源许可

本项目仅供个人学习、技术研究与测试。请仅在获得授权的环境中使用，并遵守当地法律法规和服务商条款。

基于 [ToiCF/CF-Workers-TGProxy](https://github.com/ToiCF/CF-Workers-TGProxy/tree/e565c57ff58656fd544755f67e1c266148c0b88f) 修改，按 [GPL-3.0-only](./LICENSE) 分发。[本版完整源码与构建脚本](https://github.com/TGFlare/TGFlare/tree/aeefc050d5678cb5673f0ce9caeef4963144860d)。

---

<p align="center">
  <a href="https://cloudflare.com"><img src="./images/built-with-cloudflare.svg" alt="Built with Cloudflare" width="184" height="39"></a>
</p>

<p align="center">感谢 <a href="https://cloudflare.com">Cloudflare</a> 提供 Workers 平台和详尽的<a href="https://developers.cloudflare.com/workers/">开发文档</a>。<br>
<sub>TGFlare 是独立开源项目，与 Cloudflare 无隶属关系。</sub></p>
