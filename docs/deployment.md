# 部署小牛火锅点餐

应用由微信原生小程序和 CloudBase 云函数组成。正式经营时，菜单、桌台、员工和桌账保存在 CloudBase 文档数据库，菜图与桌码文件保存在云存储。顾客和商家的读写由云函数按微信身份和角色授权。

## 准备项目配置

1. 在仓库根目录运行 `npm run setup`，生成本机的 `project.config.json` 和 `miniprogram/utils/config.local.js`。
2. 在 `project.config.json` 中填写门店小程序的 `appid`，用微信开发者工具导入仓库根目录。`miniprogramRoot` 为 `miniprogram/`，`cloudfunctionRoot` 为 `cloudfunctions/`。
3. 为该小程序准备 CloudBase 环境，启用文档数据库和云存储。部署前确认目标环境与本次发布对应。

| 客户端模式 | `miniprogram/utils/config.local.js` |
| --- | --- |
| HTTPS，适用于 v1 门店部署 | `HTTP_API_URL` 填写完整的 HTTPS 接口地址，例如 `https://example.com/hotpot`。配置后优先使用 HTTPS。 |
| 微信云函数直连 | `HTTP_API_URL` 留空，`ENV_ID` 填写可由该小程序访问的 CloudBase 环境 ID。 |
| 本地演示 | 两项都留空，在模拟器查看小程序入口。完整桌账和商家流程依赖云端。 |

## 部署 HTTPS 入口

1. 使用 `cloudfunctions/hotpot/` 作为部署目录，按该目录内的锁文件安装依赖。创建名为 `hotpot-http` 的 CloudBase **事件型云函数**，设置 Node.js 20.19 运行时、入口 `http.main` 和 30 秒超时。
2. 在 CloudBase 配置 HTTPS 网关，把 `POST /hotpot` 路由到该函数。网关需向函数转发 `httpMethod`、`headers` 和请求 `body`，按实际接入协议设置 `x-forwarded-proto`，并使用函数返回的响应状态、头和正文。若网关传递 `path`，入口接受 `/hotpot` 或 `/`。请求大小配置应容纳照片上传的 JSON，函数正文上限为 1 MiB。
3. 在云函数的环境变量中填写下表。`WECHAT_APP_SECRET`、`HOTPOT_SESSION_SECRET` 和 `ADMIN_PIN` 仅填写在云函数控制台或部署系统的密钥设置中。
4. 在微信公众平台将网关的 HTTPS 域名加入小程序 `request` 合法域名，将完整接口地址填入 `HTTP_API_URL`。使用正式版时，将其指向门店的正式域名。

| 云函数变量 | 用途 |
| --- | --- |
| `WECHAT_APP_ID` | 与 `project.config.json` 的 AppID 一致，用于校验微信登录。 |
| `WECHAT_APP_SECRET` | 上述小程序的 AppSecret，用于向微信换取登录身份和获取桌码接口令牌。 |
| `HOTPOT_SESSION_SECRET` | 由部署方生成、至少 32 字节的随机密钥，用于签发有效期为 1 小时的登录会话。 |
| `ADMIN_PIN` | 店主首次绑定微信使用的口令。店主绑定后可在工作台邀请店员。 |
| `QR_ENV_VERSION` | 体验桌码设为 `trial`，正式版发布后生成营业桌码时设为 `release`。 |

微信云函数直连模式使用同一部署目录，函数名为 `hotpot`，入口为 `index.main`，设置 `ADMIN_PIN` 和 `QR_ENV_VERSION`。`cloudfunctions/hotpot/config.json` 声明 `wxacode.getUnlimited` 权限。选择直连前，用目标 AppID 确认该环境可以从小程序调用。

## 数据库与门店初始化

创建以下集合，将集合及云存储权限设为仅管理端读写（`ADMINONLY`）。客户端由云函数访问数据，菜图和桌码通过云函数返回的临时地址展示。

| 用途 | 集合 |
| --- | --- |
| 菜单与桌台 | `categories`、`dishes`、`tables`、`table_display_codes` |
| 门店费用与员工身份 | `shop_settings`、`merchant_access` |
| 当前桌账与幂等记录 | `dining_bills`、`dining_slots`、`dining_requests` |
| 旧版订单和会话 | `orders`、`sessions` |

导入或创建数据后核对下列查询的索引。组合索引的等值字段放在排序字段之前，排序方向按查询设置。按环境中的查询诊断补齐对应组合。

| 集合 | 查询使用的索引字段 |
| --- | --- |
| `tables` | 按 `code` 查桌台。`table_display_codes` 以文档 `_id` 保证显示桌号的唯一性。 |
| `dishes` | 按 `categoryId` 筛选并按 `_id` 升序读取。 |
| `dining_bills` | 按 `openedKey` 或 `closedKey` 降序分页，核对带 `status`、`tableCode` 及同时带这两个筛选字段的查询。 |
| `orders` | 旧账单按 `createdAt`、`_id` 降序读取，包含有无 `tableCode` 筛选的查询。 |

空环境由店主进入商家工作台，用 `ADMIN_PIN` 绑定微信后，在「费用」中执行「补齐初始数据」。公开源码具备标准桌台的初始化能力。门店可在「菜品与分类」录入自己的菜单，至少设置一个可售锅底，再设置费用、确认营业桌并生成桌码。

如需从门店资料恢复初始菜单，可在部署目录本地准备 `cloudfunctions/hotpot/initial-catalog.local.json`。文件由 `categories`、`dishes` 和 `tables` 三组记录组成，与云端菜单初始化接口的数据结构一致。该文件由云函数读取，由门店单独保管。日常增删、调价与售罄通过工作台写入文档数据库。

从旧工作区升级时，先备份云端数据并处理完在途桌账。先更新云函数，再发布小程序，使新版本的「补齐初始数据」能由云端提供初始数据。

## 发布验证

1. 在本地运行 `npm test`，检查点餐、桌账、商家权限和两个云函数入口。
2. 在体验环境用目标 AppID 预览，核对登录、菜单和桌码。用两部手机扫描同一测试桌，完成选锅开桌、共享购物车、发菜、接单、线下收款后的结算记录与原码重开。
3. 用普通顾客微信确认无权读取商家账单，再用有权限的员工微信检查工作台。验收后发布小程序正式版，将 `QR_ENV_VERSION` 设置为 `release` 并生成正式桌码。
