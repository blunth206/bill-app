# bookkeeping-tool 项目记忆（梯众楼梯流水账）

> 本文件是本项目唯一上下文基准。后续工作以本文件为准，不翻长对话历史。
> 最后更新：2026-12-20

## 一、项目是什么

一个纯前端记账 Web App（PWA），手机/电脑浏览器都能用，可打包成安卓 App。
线上地址：https://blunth206.github.io/bill-app/
核心用途：把微信/支付宝/转账截图导入，OCR 识别成账单，按账户统计收支。

## 二、仓库与部署

| 项 | 值 |
|---|---|
| 本地路径 | `E:\myAI\bookkeeping-tool` |
| GitHub（主/线上） | `github.com/blunth206/bill-app`，分支 main（origin） |
| Gitee（镜像/国内快） | `gitee.com/blunth/bookkeeping.git`，分支 main（gitee） |
| 部署方式 | push 到 GitHub main → GitHub Pages 自动发布（线上网址即 Pages） |
| 推送脚本 | `push-github.bat` / `push-github.ps1`（自动探测可用代理，解决国内连 GitHub 失败） |
| 用户环境 | Windows，node.exe；公司代理常需走 `127.0.0.1:7890` 之类端口 |

## 三、文件结构与职责

| 文件 | 行数 | 职责 |
|---|---|---|
| `index.html` | ~1244 | 单页应用，两个视图：`#view-home`（汇总）、`#view-settings`（管理） |
| `app.js` | ~9579 | 全部业务逻辑：OCR、解析、导入、同步、备份、渲染 |
| `style.css` | ~3568 | 样式，CSS 变量主题（浅色），`?v=40` 版本号控制缓存 |
| `manifest.json` / `sw.js` | - | PWA 配置与 Service Worker |
| `sync-data.json` | - | 云同步数据文件（GitHub 仓库中） |
| `ocr-proxy.js` | - | 百度 OCR 代理（Node） |
| `local_ocr/` | - | 本地 Python OCR（tesseract） |
| `ocr-web/` | - | 浏览器端强模型资源（见第六节） |
| `vercel-sync/` | - | Vercel 同步 API（备用） |
| `android/`、`android_twa_backup*/` | - | 安卓 TWA 打包工程 |
| `WECHAT_OCR_LOCKED.md` | - | 微信识别「锁定函数」说明，改识别相关前必读 |

## 四、数据与存储模型

- 全局数据 `APP_DATA = { accounts, billUsers, bills }`
  - `accounts`：登录账号户（每个账号独立数据，带角色 admin）
  - `billUsers`：账单归属户（如「史红平」「史蒋平」，截图里下拉框选的就是它）
  - `bills`：账单记录（日期/账户/类型/金额/备注/来源/导入日期）
- 本地存储：localStorage（登录态、上次导入信息 `_LAST_IMPORT_KEY='billApp_lastImport'`、墓碑 `_deletedBills`）
- 云同步：GitHub Contents API，仓库 `blunth206/bill-app` 的 `sync-data.json`
  - Token 由用户在设置页手填，存 IndexedDB，不写死代码（避免 GitHub 自动撤销）
  - 自动快照：同步后按日期时间生成 `backups/backup-*.json`，最多保留 20 份循环覆盖
- 数据备份：设置页「数据备份」区可导出/导入 JSON 全量备份

## 五、OCR 引擎体系（5 种，设置页可切换）

| 引擎值 | 名称 | 说明 |
|---|---|---|
| `tesseract` | Tesseract(本地) | 默认，本地 chi_sim+eng，识别微信账单列表已高位调优 |
| `baidu` | 百度AI | 云端，走 ocr-proxy |
| `tencent` | 腾讯云 | 云端 |
| `local` | 本地模型 | 本地服务 `http://localhost:9001/ocr`（RapidOCR） |
| `browser` | 本地强模型 | 浏览器端 RapidOCR（onnxruntime-web），无需服务器 |

## 六、本地强模型（browser 引擎）—— 与本次修改相关

- 代码位置：`app.js` 约 7182-7376 行
- 模型清单 `_ocrModelFiles`（约 7190 行），资源路径含 `ocr-web/`：
  - `PP-OCRv6_det_small.onnx`（9.5M，检测）
  - `PP-OCRv6_rec_small.onnx`（21M，识别）
  - `ch_ppocr_mobile_v2.0_cls_mobile.onnx`（572K，方向分类）
  - `ppocrv6_vocab.txt`（92K，字库）
  - 合计约 30.5MB；推理时 onnxruntime-web 再取 ~11MB wasm（在 `ocr-web/ort/`）
- 下载逻辑 `_fetchModelFile`（约 7210 行）：优先读 Cache Storage（`ocr-models-v1`），未命中才 fetch，带进度条 + 180s 超时
- 资源基址 `_ocrAssetBase()`（约 7348 行）：从 `script[src*="app.js"]` 推导站点根，拼接出绝对 URL
- 现状问题：模型从 GitHub Pages 同源下载，国内首用很慢（30MB+）
- 模型文件已随仓库 tracked（在 GitHub 和 Gitee 仓库里都有）

## 七、导入补救条（本次修改 ①）

- 作用：导入后显示「上次导入 N 条到【账单户】，选错可改账单户 / 撤回本次导入」
- HTML 容器：原本在 `index.html` 第 218 行 `<div id="lastImportBar"></div>`（首页概览卡片下方）—— 截图红框位置
- 渲染函数 `renderLastImportBar()`（app.js 约 6040 行），写入 `.last-import-bar` 结构
- 调用点：`renderHomeView()`（1449 行）、`saveLastImportInfo()`（6014 行）
- 相关函数：`saveLastImportInfo`（6008）、`getLastImportInfo`（6018）、`clearLastImportInfo`（6033）、`applyLastImportUser`（6058）、`undoLastImport`（6081）
- 样式：`.last-import-*` 在 style.css 1969-2030 行
- 管理页数据备份区：`index.html` 303-313 行（`#view-settings` 内）

## 八、关键约定 / 红线

1. **微信识别锁定函数不可改**（见 `WECHAT_OCR_LOCKED.md`）：`preprocessImage`、`ocrTesseract`、`parseDateStr`、`parseWeChatBill`
2. 改完代码必须 `git add` + `git commit` 中文存档（带版本号前缀），并更新本记忆文档
3. 部署到云端 = push GitHub main（Gitee 是镜像）；git 存档与部署分开
4. 收支方向规则：负号=支出，正号/无符号=收入，手续费一律支出
5. Token/密码不写死在代码里

## 九、重要进展时间线（git 摘要）

- 2026-11-16 补录漏识别账单入口；批量识别进度+失败清单重试；导入重复可逐条改判；核对页复制图片文本/结果；批量更改账户号；收支方向判定修正；本地强模型加载加固（进度+Cache缓存+离线+报错+重试）；本张已核对后自动下一张
- 2026-11-07 起 导入核对/账户号/云同步系列迭代
- OCR 引擎从纯 Tesseract 扩展到 5 种，新增浏览器端强模型
- 云同步从 iCloud 类方案迁移到 GitHub Contents API + 自动快照

## 十、2026-12-20 已完成的两处修改（v21）

### 修改①：撤销导入提示条迁移到管理页
- `index.html`：把 `<div id="lastImportBar">` 从首页概览卡片下方（原218行）移到管理页「数据备份」区块下方
- `app.js` `renderSettingsView()`：新增 `renderLastImportBar()` 调用，切到管理页时刷新该条
- 功能完全不变（更改账单户 / 撤回本次导入），只是位置变了

### 修改②：本地强模型首次下载慢 → 双重加速方案
用户选「两个都要」：离线包导入 + 国内镜像源。
- **技术现实**：网页 App 无法自动从百度网盘拉文件（需登录+反盗链）；网盘只能做手动下载渠道
- **A. 离线模型包导入（推荐，已实现）**
  - 生成 `本地强模型离线包.zip`（28.8MB，含 9 个文件：4 模型/字库 + 2 引擎 js + 3 ort 运行时），放项目根目录，供用户上传百度网盘
  - `app.js` 新增（约 7400 行后）：`_zipReadCentral` / `_zipExtractOne`（用浏览器原生 `DecompressionStream('deflate-raw')` 解压，零第三方库）、`importOfflineModelPack(file)`（解压 → 写入 Cache Storage `ocr-models-v1`，key 用绝对 URL 与运行时一致）、`updateModelCacheStatus`、`clearModelCache`
  - `bill-parser.js` 运行时带 `?v=5` 加载，导入时额外写了一份带参 key（否则仍走网络）
  - 设置页新增「🧠 本地强模型」配置区（`#browserModelConfig`，选择 browser 引擎时显示）：缓存状态、导入离线包按钮、清除缓存、自定义下载源输入
  - 导入后强制 `_browserOcrEngine/_browserOcrInit = null`，下次识别走缓存
- **B. 国内镜像源（已实现）**
  - `app.js`：`_ocrModelSource` 全局（存 IndexedDB `billApp_ocrConfig.modelSource`），`_ocrModelBase()` 拼前缀
  - `_initBrowserOcr` 下载循环改为：优先从自定义源下载，失败自动清坏缓存并回退当前站点
  - `saveOcrModelSource()` 保存；`updateOCRConfigUI()` 填充输入框
  - 用户填 Gitee Pages 等国内直链前缀即可；留空=默认 GitHub
- **验证结果（Playwright 端到端，全 PASS）**：
  - 提示条在管理页数据备份下方、首页无 ✓
  - 引擎切换显示逻辑 ✓
  - 导入离线包 9 文件写入缓存，det 字节数精确匹配 9929594 ✓
  - **完全拦截外网**下，导入后 `ocrBrowser()` 成功识别 sample_1.jpg：engine=browser、7 条账单、无任何模型/wasm 网络请求 ✓
- **注意**：`本地强模型离线包.zip` 需用户自行上传到百度网盘（AI 无法登录网盘）；App 内只提供导入功能

## 十一、部署状态（2026-12-20 已部署）

- 代码提交：`45fb36a v22: ...`（rebase 到远端 sync 数据之上，未丢数据），已 push origin main
- GitHub Pages 构建完成，线上验证全 PASS：
  - 线上 app.js 含 importOfflineModelPack / _ocrModelSource / _zipReadCentral
  - 线上 index 含 browserModelConfig / 导入离线包按钮，lastImportBar 仅 1 处
  - 线上 zip 可下载：https://blunth206.github.io/bill-app/本地强模型离线包.zip （HTTP 200, 30159285 bytes）
- 版本号：index.html 版本标识 v22、`app.js?v=68`、`sw.js?v=58`、`sw_reload_v49`、CACHE_NAME `jizhang-v70`
- Gitee 是镜像（落后 1085 提交，仓库无模型文件，本次未同步）

## 十二、当前待办 / 后续

- 用户需手动把 `本地强模型离线包.zip`（项目根目录，28.8MB）上传到自己的百度网盘；首次用时下载后，在设置页选「本地强模型」引擎 → 导入离线包。也可直接用上面的 GitHub Pages 备用直链下载
- 国内镜像源：用户若有 Gitee Pages 等国内直链，可在设置页填前缀（如 `https://xxx.gitee.io/模型目录/`），App 自动优先从该源下载，失败回退 GitHub
