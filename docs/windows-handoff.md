# 小牛火锅点餐 · Windows 开发交接

适用于在新电脑上从 GitHub 接手项目的开发者或 AI 助手。交接基线为 2026-12-15 的 v2.0.0。以实际检出的提交和平台记录为准。

## 第一次接手

使用中文沟通。先确认工作目录和现有改动，再读仓库说明、[图文操作手册](user-guide.pdf)、[手册文字版](user-guide.md)、[部署与验收说明](deployment.md)、根目录和云函数的依赖清单及锁文件。只收到接手任务时，完成本地初始化和测试，报告结果后等待具体需求。

### 在 PowerShell 中准备工作区

需要 Git 和 Node.js 22 或以上版本。先在希望存放项目的父目录执行下列命令。已有仓库时直接进入仓库根目录，跳过克隆。下列命令逐条运行，遇到错误先处理，避免在错误目录执行后续命令。

```powershell
git --version
node --version
npm.cmd --version
git clone https://github.com/CozyOct1/cozy-hotpot-ordering-miniprogram.git
Set-Location -LiteralPath .\cozy-hotpot-ordering-miniprogram
```

在仓库根目录核对来源并初始化。使用 npm.cmd 可避免 PowerShell 对 npm.ps1 的执行策略限制。

```powershell
git remote -v
git status --short --branch
git log -3 --oneline
npm.cmd ci
npm.cmd run setup
npm.cmd test
git status --short --branch
```

根目录的 ci 只安装根项目依赖。云函数有独立锁文件，需要本地安装其依赖时执行 `npm.cmd ci --prefix cloudfunctions/hotpot`。setup 从 config/ 模板补齐两个本机文件并保留已有配置。首次初始化后检查这两个文件是否被 Git 忽略。

```powershell
git check-ignore project.config.json miniprogram/utils/config.local.js
```

交接基线为 55 项 Node 测试通过，随后商家验证脚本通过；当前工作区已扩充至 85 项 Node 测试及商家验证脚本，后续版本以实际测试数量为准。若 Windows 报找不到通配符路径，可显式展开文件名，按顺序执行两组测试。

```powershell
$testFiles = @(Get-ChildItem .\tools\*.test.js | Select-Object -ExpandProperty FullName)
node --test @testFiles .\tools\ledger-test.js
if ($LASTEXITCODE -eq 0) { node .\tools\merchant-test.js }
```

## 从本地测试到真机

| 目标 | 准备方式 | 验收点 |
| --- | --- | --- |
| 验证代码 | 运行根目录测试，使用 tools/hotpot-memory-app.js 和 ledger-memory-db.js 等测试工具 | 查看失败项及商家验证结果 |
| 本地交互预览 | 运行 `npm.cmd run preview`（或双击 `preview.cmd`），在隔离副本 `.local/preview/` 中演练 | 顾客扫码开桌、点餐、提交，店员接单、改账、自定义加项、结算，店主菜单/桌台/费用/员工/历史，测试数据重置 |
| 预览界面 | 在微信开发者工具登录有开发权限的账号，填入获授权的 AppID，导入仓库根目录。本机 `config.local.js` 已配置正式 HTTPS 接口时，模拟器会连接正式网关 | 能看到首页和扫码入口；操作前先确认当前连接方式 |
| 完整演练 | 使用独立测试云环境、演示菜单、测试桌码和测试角色，按部署说明配置 | 两台手机同桌、分批提单、店员接单、改账、线下结算、原码重新开桌 |
| 生产运维 | 按本次任务授权核对实际 AppID、环境、网关和平台版本 | 分别记录云端部署、微信上传、审核及正式发布结果 |

公开仓库包含内存自动化测试与本地交互预览工具（`tools/preview/`，说明见 [local-preview.md](local-preview.md)）。预览服务只监听 `127.0.0.1`，使用内存数据库和演示数据；预览运行时、测试身份切换面板与模拟扫码页只注入 `.local/preview*/` 副本，不进入 `miniprogram/` 正式源码或发布包。原开发机的其他私有截图工程不随仓库分发。

真实菜单、门店配置、原始交接记录、云端备份和原始菜图由门店私下保管。当前经营数据以获授权的云环境为准。已有门店禁止用演示数据覆盖。需要接入时请负责人通过安全渠道配置应用和测试环境权限，密钥只放在相应的安全配置中。GitHub 公开克隆无需沿用原电脑的凭据，推送使用新电脑上有写权限的账号独立认证。

## 业务与代码地图

项目使用微信原生 JavaScript、WXML、WXSS 和 JSON。入口在 miniprogram/app.json 和 app.js，页面在 miniprogram/pages/。移动端保留猫咪火锅标志、暖米白背景和锅红主操作，复用现有组件与图标。

| 流程 | 页面或模块 | 关键行为 |
| --- | --- | --- |
| 首页与点餐入口 | home、order-entry | 首页轮播与推荐，未绑桌扫码，已绑桌可继续或换桌 |
| 开桌与选菜 | index | 核对桌号、人数和锅底规格，左侧分类与搜索，同桌共享待提交清单，桌号旁滚动显示动态 |
| 确认与订单 | cart、orders | 点金额上拉明细，底部提交保持可用。提交进入确认页，确认提交后进入订单，可继续加菜 |
| 商家身份 | profile、admin、admin-team | 顾客看不到工作台。服务端验证微信身份和门店角色。邀请卡片一次有效，期限 24 小时 |
| 接单与结算 | admin-bill | 按批次接单或取消、代点、改份数和锅底。自定义加项仅填名称和金额，顾客可见「商家添加」「已入账」。线下收款后登记实收，差额填原因 |
| 店主管理 | admin-dishes、admin-tables、admin-settings、admin-history | 菜品分类与配图、桌码、人均费用、历史筛选与导出。新费用从下一次开桌生效 |

客户端从 miniprogram/utils/ 下的 customer-bill.js、state.js、format.js、store.js 和 cloud-store.js 追踪桌号、轮询和请求。断网后先核对原请求结果，参考 submission-recovery.js、custom-item-recovery.js、settlement-recovery.js。

云端入口位于 cloudfunctions/hotpot/。先看 http.js、index.js 和 lib/dispatch.js，再看 ledger.js、ledger-model.js、merchant.js、merchant-catalog.js。历史正式部署使用 HTTPS 网关及 hotpot-http，入口 http.main，项目也支持 hotpot 直连。开发者工具中的模拟器可以访问所配置的正式服务，测试前务必核对目标。

改桌账时同时检查 dining_bills 的 revision、cartRevision，dining_slots 的 generation 和 dining_requests 的幂等回执。金额单位、角色授权和并发校验以服务端代码为准。保留旧订单兼容逻辑。此前的测试账清理已经完成，历史记录不构成新一轮清理授权。

## 已知问题与发布状态

- **旧桌号缓存问题（本次代码已修复，待部署云函数并发布小程序）。** 交接基线曾可复现 v1 `hp_table_code` 和 v2 `hotpot_active_bill` 恢复旧桌号、空 `billId` 绑定下一轮新账的问题。现已停止恢复旧版缓存，只持久化服务端确认的未结束桌账；主动扫码到空桌会清理旧绑定，结算/作废/确定失效错误会清除绑定并停止轮询，网络或服务端临时错误保留绑定。服务端补充明确错误码，并预留 `HOTPOT_REQUIRE_SCAN_INTENT=1` 严格扫码开关。需先部署新云函数再发布新版小程序。
- **菜图上传改为本地逐级压缩（本次已完成）。** 上传前按多档质量和宽度压缩，优先压到约 68 KiB 以低于网关 100 KiB 文本上限；压不到时仍以 `application/octet-stream` 上传不超过 640 KiB 的照片，压缩不可用时回退原图。网关 413 提示改为换图重试，不再要求用户手动压缩。
- **商家新点餐/加菜提醒（本次已加入，前台轮询 + 微信订阅消息）。** 工作台与桌账单页对新的顾客待接单批次震动、弹出提示并显示提醒横幅。另接入微信「新订单通知」订阅消息：商家进入工作台/桌账页时弹出授权（一次授权可推送一条，模板 ID 见 `miniprogram/utils/merchant-subscribe.js`），服务端 `bill.send` 后向已授权成员推送，额度用尽自动跳过；推送失败不影响点餐。模板 `YEmH0AGlwVVpFWF8hfLBxQAtFWWAWMnHqpi02D4WJL0` 已在公众平台添加，也可用云函数环境变量 `HOTPOT_NOTIFY_TEMPLATE_ID` 覆盖。
- **特色桌码卡片（本次已加入，需发布新版小程序）。** 官方小程序码宽度提升至 640 像素，并在商家桌台页用 Canvas 2D 在本地合成 900×1200 的暖米白/锅红/金色桌码卡片，包含小程序同款猫咪 logo、门店名、大号桌号、桌位名称和扫码提示；支持按钮保存到相册及长按保存，相册权限被拒时引导去设置。画布或导出失败时自动回退显示原始桌码，不依赖新增云端存储写入。云函数也提高了旧入口桌码宽度，需一并部署云函数后生效；画布视觉效果需在微信开发者工具或真机验收。
- v2.0.0 业务提交为 abd2205，图文手册提交为 35e275e。此前已验证微信代码包上传成功。正式版本号、审核结果和桌码目标版本需在获授权的平台核实。GitHub 提交记录不能证明微信已正式发布。

## 后续协作

每次先判断用户是在讨论、排查还是要求实施。保留现有工作区改动，提交前检查暂存差异及隐私文件。操作流程调整时同步维护两版手册。交付时说明变更、实际测试、环境限制和剩余事项。首次接手请报告当前分支与提交、测试结果、能演练的范围、需要补齐的权限，以及旧桌号问题是否仍存在。
