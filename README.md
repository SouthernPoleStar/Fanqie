# 番茄阅读器 · Fanqie Reader

一个第三方番茄小说阅读器，提供 **Windows 桌面端** 与 **Android 移动端**（`android/`）：无广告、可听书、支持登录看评论、支持漫画。

> 个人自用工具，非官方客户端。正文来自番茄官方 App 接口，请支持正版。

## 下载

仓库只放源码，二进制产物统一发在 [Releases](https://github.com/SouthernPoleStar/Fanqie/releases)：

- 安装版（推荐）：[FanqieReader-1.4.7-Must.be.updated-setup.exe](https://github.com/SouthernPoleStar/Fanqie/releases/download/v1.4.7-Must.be.updated/FanqieReader-1.4.7-Must.be.updated-setup.exe)
  装到 `C:\Program Files (x86)\FanqieReader`，带开始菜单/桌面快捷方式，控制面板可卸载
- 免安装版：[FanqieReader-1.4.7-Must.be.updated-portable.zip](https://github.com/SouthernPoleStar/Fanqie/releases/download/v1.4.7-Must.be.updated/FanqieReader-1.4.7-Must.be.updated-portable.zip)
  解压后直接运行 `FanqieReader.exe`
- **Android 版（1.4.8 修复版）**：[FanqieReader-Android-1.4.8.apk](https://github.com/SouthernPoleStar/Fanqie/releases/download/v1.4.8-android/FanqieReader-Android-1.4.8.apk)（40 MB，Android 8.0+ / 64 位，debug 签名，详见下方「安卓端」）
  - 修复书籍详情「更多」按钮无响应、以及连载/完结状态判断反转；[旧直链](https://github.com/SouthernPoleStar/Fanqie/releases/download/v1.4.7-android/FanqieReader-Android-debug.apk) 也已同步为修复版

> Windows 端本版本为强制更新版本：1.4.6 及更早版本启动时会要求升级后才能继续使用。

> 未签名，Windows 会提示「未知发布者」；运行时需要 WebView2（Win11 自带）。

## 界面预览（Android）

| 书架（官方书架 · 一排 3 本） | 书籍详情 |
| --- | --- |
| ![书架](docs/screenshots/android-01-shelf.jpg) | ![书籍详情](docs/screenshots/android-02-detail.jpg) |

| 发现 · 巅峰榜 | 阅读器 |
| --- | --- |
| ![发现](docs/screenshots/android-03-discover.jpg) | ![阅读器](docs/screenshots/android-04-reader.jpg) |

| 搜索 |
| --- |
| ![搜索](docs/screenshots/android-05-search.jpg) |

## 安卓端（`android/`）

Android 8.0+（minSdk 26 / target 34），Kotlin + WebView 宿主，复用桌面端的 `ui/` 与 `resources/glyphmap.json`，通过 Chaquopy 内嵌 Python 3.11 **原样运行 `engine/fanqie_all.py`**，因此接口正文加速、签名搜索与漫画图源与主线的签名协议保持一致。

与桌面端的差异：

- 去掉 Node.js 本地 HTTP 服务，由 `android-api.js` 在 WebView 内实现同一套 `/api/*` 路由；网络请求经 `NativeBridge.kt` 原生代理
- Cookie 用 Android Keystore AES-GCM 加密（对应桌面版 DPAPI）；文件导入/导出走 SAF；听书调用系统 `TextToSpeech`
- 布局按手机适配：底部导航、书架一排 3 本、刘海屏安全区；漫画直接读取引擎返回的图片流

构建（需 Android SDK 34，首次构建会下载 Gradle 8.9 与 Chaquopy 运行时）：

```bash
cd android
./gradlew assembleDebug
# 产物：android/app/build/outputs/apk/debug/app-debug.apk
# 安装：adb install -r app/build/outputs/apk/debug/app-debug.apk
```

> 仅打包 `arm64-v8a` / `x86_64` ABI；APK 为 debug 签名，仅供个人自测。

## 安全设计

- **更新包完整性校验**：自动更新从 GitHub Releases API 读取安装包资产自带的 `digest`（SHA-256，经 HTTPS 从 `api.github.com` 获取，作为信任根）。下载完成后、以管理员权限运行之前，强制校验文件 SHA-256；不一致即丢弃并换线路重试，拿不到校验值则**取消更新**（fail-closed）。官方 GitHub 线路优先，`ghfast.top` / `gh-proxy.com` 仅作网络兜底，且无论哪条线路都必须通过校验才会执行。
- **本地服务鉴权**：外壳每次启动生成随机 token，经环境变量传给本地服务。token 不再明文注入页面，而是由服务端以下发 **HttpOnly + SameSite Cookie** 的方式提供给同源页面（JS 读不到、跨站请求不会携带）；敏感比较使用恒定时间比较。所有 `/api/*` 请求校验 token，且 Origin/Referer 必须用 URL 解析后**精确等于** `http://127.0.0.1:<port>`（不接受空值、不接受前缀匹配），防止本机其他网页/进程跨域调用。
- **文件操作能力令牌**：导入 / 保存封面这类涉及本地路径的接口，路径必须来自用户通过原生文件对话框的真实选择——外壳在选中路径时用启动期随机密钥对其签名，服务端验签后才受理；签名一次性、2 分钟过期，无法凭空构造路径或重放。
- **封面地址白名单**：保存封面仅允许 `https` 的番茄官方图片域（`*.fqnovelpic.com` / `fanqienovel.com` 及其子域），并校验返回内容是真实图片（魔数 + 大小），杜绝 SSRF 打到内网或任意文件写入。
- **Cookie 加密**：登录后的 Cookie 用 Windows DPAPI（CurrentUser 作用域）加密保存在 `data/session.bin`，只由外壳解密后通过环境变量交给本地服务，进程内存中使用，不落明文；`session.json` 只存昵称/头像等非敏感信息
- **服务只监听 127.0.0.1**，不对局域网开放
- **构建路径可配置**：`FQ_NODE` / `FQ_WV2` / `FQ_PYEMBED`，不再硬编码本机路径
- **错误提示可操作**：接口失败会带上 `hint`（如「设备被限流，等 30 秒重试」「引擎未启动，检查 app\\python」），界面直接展示，而不是只显示「加载失败」

## 功能

- **听书**：内置在线语音（优先 Edge TTS，失败自动回退百度 TTS），不依赖系统语音包；也支持本地 piper 语音包

- **下载 / 导出**：TXT / EPUB，可选保存目录、文件名、章节范围与段评；异步任务带进度
- **导入**：书架「导入 TXT / EPUB」，导入后作为本地书阅读
- **书籍更多菜单**：书评 / 缓存离线 / 下载封面 / 编辑简介 / 复制 ID / 下载 TXT、EPUB / 清理本书

- **自动更新**：启动时检查 GitHub Releases，发现新版本弹窗提示，一键下载并拉起安装程序；带 `Must.be.updated` 的版本强制更新（不可取消）

- **动效**：视图切换淡入上浮、卡片逐条浮现、按钮按压缩放、抽屉/弹窗缓动、听书段落呼吸高亮；系统开启「减少动画」时自动关闭

- **搜索**：书名 / 作者，支持加载更多；也可粘贴番茄链接或书籍 ID
- **书架**：本地书架与番茄官方书架双模式；官方书架支持查看、加入和移出（需登录账号）；本地书架保存封面网格、继续阅读、章节与滚动位置
- **阅读**：深夜 / 纸白 / 羊皮 / 护眼四主题，字号、行距、宋体/黑体可调
- **听书**：调用 Windows 系统中文语音逐段朗读，段落高亮、自动翻章
- **登录 / 评论**：内嵌官方登录窗口，登录后可看书籍评论、本章评论并发表评论
- **漫画**：粘贴漫画链接/ID → 详情 + 全本目录 → 在应用内独立窗口阅读官方图源
- **纯本地**：无账号体系、无推荐流、不收集数据

## 数据链路

| 环节 | 接口 | 说明 |
| --- | --- | --- |
| 搜索 | `api-sinfonlinea.fanqiesdk.com/api/novel/channel/homepage/search/search/v1/` | 番外 SDK 搜索，免签名 |
| 书籍详情 | `fanqienovel.com/api/book/info` | 字数、状态、简介 |
| 目录 | `fanqienovel.com/api/reader/directory/detail` | 全本章节（小说/漫画通用） |
| 正文 | App 接口 `/reading/reader/full/v` | 设备注册 → `crypt/registerkey` 密钥 → `x-gorgon/helios/medusa` 签名 → AES-CBC 解密 |
| 评论 | `/reading/ugc/novel_comment/{book,item}/v1/` | 列表免登录，发表需登录 Cookie |
| 漫画详情 | `/reading/bookapi/comic_tab/comic_detail/v` | App 签名接口 |
| 漫画图源 | 官方 reader 页面（内嵌 WebView2 渲染取图） | `multi_full_image` 参数未逆出，暂用页面渲染 |

正文引擎是 [Daniel4871695/-](https://github.com/Daniel4871695/-) 的 `fanqie_all.py`（Apache-2.0），
以子进程方式运行，通过 stdin/stdout 逐行 JSON 通信；设备池、限流冷却、密钥协商都由它处理。

## 目录结构

```
src/fanqie.js           官网接口、正文兜底解析、字体反混淆
src/engine.js           Python 引擎桥（子进程 JSON 行协议）
src/store.js            本地 JSON 存储
server/server.js        本地 HTTP 服务（静态页 + 接口）
ui/                     前端（原生 JS，无框架）
host/Program.cs         C# WinForms 外壳（窗口 + WebView2 + 系统朗读 + 登录/漫画窗口）
installer/Installer.cs  安装向导（自解压 setup.exe）
engine/bridge.py        引擎桥接脚本
engine/fanqie_all.py    官方 App 接口实现（Apache-2.0）
resources/glyphmap.json 字形签名 → 汉字映射表（正文反混淆兜底用）
tools/                  构建脚本
android/                Android 端工程（Kotlin + WebView + Chaquopy 内嵌签名引擎）
android/app/src/main/python/android_engine.py  Python 引擎的安卓适配层
android/app/src/main/assets/ui/android-api.js  浏览器侧 API 路由适配层
docs/screenshots/       Android 端界面预览图
```

## 构建

环境：Windows 10/11、Node.js 18+、Python 3.12、.NET Framework 4.8（`csc.exe`）、WebView2 Runtime。

```powershell
# 1) 准备运行时（不纳入仓库）
#    - app/runtime/node.exe            Node 运行时
#    - app/python/                     Python 3.12 embeddable
#    - app/node_modules/opentype.js    仅用于字体反混淆兜底
# 2) 生成图标
python tools/make-icon.py
# 3) 打包程序目录（产出 dist/ 与免安装 zip）
powershell -ExecutionPolicy Bypass -File tools/build.ps1
# 4) 打安装包（产出 dist/番茄阅读器-1.4.7-setup.exe）
powershell -ExecutionPolicy Bypass -File tools/build-setup.ps1
```

字形映射表可重新生成（需要 Source Han Sans SC **2.002** 的 OTF）：

```bash
node tools/build-map.js SourceHanSansSC-Normal-2.002.otf resources/glyphmap.json
```

> 注意：番茄用的是思源黑体 2.002，用 2.004 生成映射时字形对不上（只有拉丁字母命中）。

## 已知限制

- 搜索走番茄 SDK 接口，冷门书可能搜不到，建议搜短关键词或粘贴链接
- 漫画图源依赖官方页面渲染，暂未实现原生图片流（`multi_full_image` 参数未逆出）
- 发评论接口未经真实账号完整验证，若失败请带返回码反馈
- 程序未代码签名，Windows 会提示「未知发布者」

## 致谢

- 正文引擎：[Daniel4871695/-](https://github.com/Daniel4871695/-)（Apache-2.0）
- 接口参考：[POf-L/Fanqie-novel-Downloader](https://github.com/POf-L/Fanqie-novel-Downloader)
- 字体：Source Han Sans SC（SIL OFL 1.1）

## 免责声明

本项目仅供个人学习与阅读使用，不提供、不分发任何书籍内容；所有内容版权归原作者及番茄小说所有。
请勿用于商业用途、批量抓取或传播，使用产生的一切后果由使用者自行承担。
