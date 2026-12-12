# 番茄阅读器 · Fanqie Reader

一个 Windows 桌面端的第三方番茄小说阅读器。深色书桌式界面，无广告，可听书。

数据走**番茄官方 App 接口**（设备注册 → 密钥协商 → 签名请求 → AES 解密），不是抓网页。

> 个人自用工具，非官方客户端。内容版权归原作者与番茄小说所有，请支持正版。

## 功能

- **搜索**：书名 / 作者，支持「加载更多」翻页；也可直接粘贴番茄链接或书籍 ID
- **书架**：封面网格、继续阅读、阅读进度（章节 + 位置）本地保存
- **发现**：番茄官网热榜，一键打开
- **阅读**：深色 / 纸白 / 羊皮 / 护眼四主题，字号、行距、宋体/黑体可调，进度条 + 上下章
- **目录**：全本章节抽屉，支持关键字过滤
- **听书**：Windows 系统中文语音逐段朗读，段落高亮、自动翻章
- **纯本地**：没有账号、没有推荐流、不收集数据；书架与进度只存在本机 `data`

## 数据链路

| 环节 | 用的接口 | 说明 |
| --- | --- | --- |
| 搜索 | `api-sinfonlinea.fanqiesdk.com/api/novel/channel/homepage/search/search/v1/` | 番茄「番外 SDK」公开搜索，无需签名 |
| 书籍详情 | `fanqienovel.com/api/book/info` | 字数、状态、简介 |
| 目录 | `fanqienovel.com/api/reader/directory/detail` | 全本章节 |
| 正文 | `reading.snssdk.com/reading/reader/full/v` 等 | 设备注册 + `crypt/registerkey` 密钥 + `x-gorgon/helios/medusa` 签名，AES-CBC 解密 |

正文引擎是 [Daniel4871695/-](https://github.com/Daniel4871695/-) 的 `fanqie_all.py`（Apache-2.0），
以子进程方式运行，通过 stdin/stdout 逐行 JSON 通信；设备池、限流冷却、断点续传都由它处理。

搜索接口参考了 [POf-L/Fanqie-novel-Downloader](https://github.com/POf-L/Fanqie-novel-Downloader) 的实现。

## 安装 / 卸载

**安装包**：`番茄阅读器-1.1.0-setup.exe`

1. 双击安装包，UAC 弹窗点「是」（安装到 `C:\Program Files (x86)\FanqieReader`，需要管理员权限）
2. 选择是否创建桌面快捷方式 → 点「开始安装」→ 完成
3. 卸载：开始菜单 →「卸载 番茄阅读器」，或 设置 → 应用 → 番茄阅读器

静默安装：`番茄阅读器-1.1.0-setup.exe /S`
（静默卸载：安装目录下 `Uninstall.exe /uninstall /S`）

如果安装程序没有权限写入 Program Files（例如在受限环境里运行），会自动改装到用户目录，并在完成页显示实际路径。

也可以直接用免安装版：解压 `番茄阅读器-1.1.0.zip`，双击 `FanqieReader.exe`。

## 使用

1. 双击 `FanqieReader.exe`（未签名，若提示「未知发布者」选择「仍要运行」）
2. 「搜索」里输入书名，或「书架 → 粘贴链接 / ID」直接打开
3. 阅读页快捷键：`←/→` 上下章、`空格` 翻页、`Esc` 返回；右上角 `♪` 听书、`☰` 目录、`Aa` 阅读设置

数据与设备缓存都在程序目录的 `data\`；整个文件夹可以直接拷走。

## 目录结构

```
FanqieReader.exe              C# WinForms 外壳（窗口 + WebView2 + 系统朗读）
app\server\server.js          本地 HTTP 服务（静态页 + 接口）
app\src\fanqie.js             官网接口、正文兜底解析
app\src\engine.js             Python 引擎桥（子进程 JSON 行协议）
app\engine\fanqie_all.py      官方 App 接口实现（Apache-2.0，来自 Daniel4871695/-）
app\engine\bridge.py          引擎桥接脚本
app\python\                   Python 3.12 嵌入式运行时
app\ui\                       前端界面（原生 JS）
app\runtime\node.exe          内置 Node 运行时
data\                         用户数据：书架、进度、设备池、缓存
```

## 常见问题

**正文加载失败？** 设备被限流时引擎会自动补注册新设备重试；付费章节会直接提示。也支持回退到官网网页解析（字体反混淆）。

**搜索不到？** 搜索接口是番茄 SDK 的检索，长书名可能匹配不到，建议输入前几个字或作者名。

**朗读没声音？** 需要系统中文语音（如 Microsoft Huihui）。可在「设置 → 时间和语言 → 语音」安装。

**杀毒软件报毒？** 程序未签名且自带 Node/Python 运行时，容易被误报；源码都在本目录，可自行核对。

## 致谢与许可

- 正文引擎：[Daniel4871695/-](https://github.com/Daniel4871695/-)（Apache-2.0，见 `app/engine/LICENSE`）
- 搜索接口参考：[POf-L/Fanqie-novel-Downloader](https://github.com/POf-L/Fanqie-novel-Downloader)
- 字体反混淆兜底：Source Han Sans SC 2.002 字形映射表

## 免责声明

本项目仅供个人学习与阅读使用，不提供、不分发任何书籍内容；所有内容版权归原作者及番茄小说所有。
请勿用于商业用途、批量抓取或传播，使用产生的一切后果由使用者自行承担。
