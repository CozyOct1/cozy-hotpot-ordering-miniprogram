# 小牛火锅点餐

面向单门店的微信扫码点餐与桌账管理小程序。顾客扫桌码后可以一起点菜和加餐，店员在商家工作台接单、调整桌账并记录线下结算。

[用户手册](docs/user-guide.md) · [图文手册 PDF](docs/user-guide.pdf) · [部署说明](docs/deployment.md) · [本地预览环境](docs/local-preview.md) · [Windows 开发交接](docs/windows-handoff.md)

<img src="docs/assets/logo.png" alt="小牛火锅点餐 Logo，猫咪抱着火锅" width="96" height="96">

## 功能

- 扫描桌码开桌，同桌顾客共享待提交清单和桌账
- 菜单支持分类、菜名与别名搜索，可从首页推荐进入
- 商家工作台接单、代点、调整桌账、计入临时加项并记录线下结算
- 店主管理菜品、桌台、费用和历史账单，支持批量上传并匹配菜图
- 通过邀请卡片添加店员，支持共同店主与权限调整
- 弱网或断网后恢复时可确认原提交结果，桌码结算后可复用于下一桌

## 快速开始

本地初始化和测试需要 Node.js 22 或以上版本。预览小程序还需要微信开发者工具和有开发权限的小程序 AppID。

```bash
git clone https://github.com/CozyOct1/cozy-hotpot-ordering-miniprogram.git
cd cozy-hotpot-ordering-miniprogram
npm run setup
```

初始化会从 `config/` 生成 `project.config.json` 和 `miniprogram/utils/config.local.js`，并保留已有文件。在 `project.config.json` 中填写 AppID，再用微信开发者工具导入**仓库根目录**。云端配置留空时，可以在模拟器查看扫码入口。开桌、同桌同步和商家工作台需要接入云环境。

## 使用说明

| 角色 | 操作 |
| --- | --- |
| 顾客 | 扫桌码后由首位顾客确认人数和锅底，同桌加入同一张桌账。可以按分类、菜名或别名找菜，也可以从首页推荐进入菜单。待提交清单由同桌共享，发生变化时需重新核对再提交。 |
| 店员 | 从「我的 → 商家工作台」接单、代点、调整桌账或计入自取饮料等临时加项。线下收款后记录实收金额，同一张桌码可继续用于下一桌。发菜、加项或结算遇到断网时，可在恢复后确认原提交结果。 |
| 店主 | 在工作台管理菜品、桌台、费用和历史账单。可以设置菜品搜索别名、批量上传并匹配菜图，或通过邀请卡片添加店员。店员打开卡片并填写称呼后加入，尚未使用的邀请可以取消。 |

各角色的完整操作见[用户手册](docs/user-guide.md)。

## 部署与配置

在 `miniprogram/utils/config.local.js` 里选择连接方式。

| 模式 | 配置 |
| --- | --- |
| 本地预览 | 保持 `HTTP_API_URL` 和 `ENV_ID` 为空。 |
| HTTPS | 将 `HTTP_API_URL` 设为完整网关接口，例如 `https://example.com/hotpot`。填写后优先走 HTTPS。 |
| 微信云函数直连 | 保持 `HTTP_API_URL` 为空，将 `ENV_ID` 设为小程序可访问的 CloudBase 环境 ID。 |

HTTPS 入口为 `http.main`，微信云函数直连入口为 `index.main`。两者共用点餐和商家业务逻辑，按微信身份和角色校验访问权限，通过桌账事务处理并发开桌和重复提交。CloudBase 文档数据库保存门店业务数据，云存储保存菜图和桌码。

| 云函数环境变量 | 用途 |
| --- | --- |
| `WECHAT_APP_ID` | 与 `project.config.json` 的 AppID 一致，校验微信登录 |
| `WECHAT_APP_SECRET` | 小程序 AppSecret，用于换取登录身份和桌码接口令牌 |
| `HOTPOT_SESSION_SECRET` | 至少 32 字节随机密钥，签发 1 小时登录会话 |
| `ADMIN_PIN` | 店主首次绑定微信使用的口令 |
| `QR_ENV_VERSION` | 体验桌码设为 `trial`，正式版设为 `release` |

首次部署时准备 CloudBase 文档数据库和云存储，部署云函数，再绑定店主、录入菜单并生成桌码。升级已有门店时，先备份数据和处理在途桌账，再依次更新云函数和小程序。门店数据与实际配置由部署方管理，部署密钥配置在云函数环境变量中。[部署与验收指南](docs/deployment.md)

## 测试与验收

`npm test` 使用模拟微信客户端和内存数据库，覆盖并发开桌、无效桌码、同桌清单复核、弱网回执、商家权限、结算、桌码复用以及两种云端连接方式。测试可以独立于门店环境运行，无需安装云函数依赖。

```bash
npm test
```

本地交互预览可在不连接正式云环境的情况下完整演练顾客点餐与商家工作台：`npm run preview`（Windows 也可双击 `preview.cmd`）会启动 `127.0.0.1` 内存服务并生成隔离副本 `.local/preview/`，支持模拟扫码、切换顾客/店员/店主身份、接单、改账、结算、管理门店数据与重置测试数据。详见[本地预览环境](docs/local-preview.md)。

体验版验收时，用两部手机扫同一张测试桌码，核对桌账与购物车同步，再完成发菜、接单、结算和用原码重新开桌。用顾客和店员身份分别检查商家数据的可见范围。[真机验收步骤](docs/deployment.md#发布验证)

## 项目结构

| 路径 | 用途 |
| --- | --- |
| [`miniprogram/`](miniprogram/) | 小程序页面、组件、资源和客户端数据层 |
| [`cloudfunctions/hotpot/`](cloudfunctions/hotpot/) | 云函数入口、业务规则和数据访问 |
| [`config/`](config/) | 开发者工具和客户端配置模板 |
| [`tools/`](tools/) | 本地初始化、自动化测试、本地交互预览和资源脚本 |
| [`docs/`](docs/) | 用户手册、部署指南和文档资源 |
