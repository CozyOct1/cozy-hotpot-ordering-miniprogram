<p align="center">
  <img src="docs/assets/logo.png" alt="小牛火锅点餐 Logo，猫咪抱着火锅" width="144" height="144">
</p>

<h1 align="center">小牛火锅点餐</h1>

<p align="center">面向单门店的微信扫码点餐与桌账管理小程序</p>

到店顾客、店员和店主可按角色查看操作步骤。 [阅读用户手册](docs/user-guide.md) · [下载图文手册 PDF](docs/user-guide.pdf)

## 一桌如何完成点餐

1. **扫码开桌。** 顾客扫桌码，第一位顾客确认用餐人数和锅底，同桌顾客加入同一张桌账。
2. **一起点菜。** 顾客可以分类浏览、按菜名或别名搜索，也可以从首页推荐定位菜品。同桌共享待提交的菜品，能分批发菜和加餐。清单发生变化时，提交前会提示重新核对。
3. **接单与结算。** 店员在工作台接单、代点和调整桌账，也可把自取饮料等临时加项计入当前桌账。线下收款后记录实收金额，同一张桌码可以继续用于下一桌。提交、加项或结算遇到弱网时，可以确认原提交结果。

已绑定的店主和店员可从「我的 → 商家工作台」进入管理端。新店员打开店主分享的邀请卡片，填写称呼后加入。店主可以取消尚未使用的邀请、为菜品设置搜索别名、批量上传并匹配门店菜图，还可以管理桌台、费用和历史账单。

## 快速开始

运行自动化测试需要 Node.js 22 或以上版本。预览小程序还需要微信开发者工具和有开发权限的小程序 AppID。

```bash
git clone https://github.com/CozyOct1/cozy-hotpot-ordering-miniprogram.git
cd cozy-hotpot-ordering-miniprogram
npm run setup
npm test
```

`npm run setup` 从 `config/` 生成以下本地文件，重复执行会保留已有配置。

| 本地文件 | 用途 |
| --- | --- |
| `project.config.json` | 微信开发者工具的项目配置。 |
| `miniprogram/utils/config.local.js` | 选择本地预览、HTTPS 或云函数直连。 |

把 `project.config.json` 中的 `appid` 改为你有开发权限的 AppID，再用微信开发者工具导入**仓库根目录**。云端配置留空时，可以在模拟器查看扫码入口；开桌、同桌同步和商家工作台需要接入云环境。

## 接入门店

| 连接方式 | 客户端配置 |
| --- | --- |
| 本地预览 | `HTTP_API_URL` 和 `ENV_ID` 都留空。 |
| HTTPS | 将 `HTTP_API_URL` 设为完整的网关接口 URL，例如 `https://example.com/hotpot`。配置后优先使用 HTTPS。 |
| 微信云函数直连 | `HTTP_API_URL` 留空，将 `ENV_ID` 设为当前小程序可访问的 CloudBase 环境 ID。 |

首次部署需要准备 CloudBase 文档数据库和云存储，配置云函数，再绑定店主、录入菜单并生成桌码。已有门店升级时，先备份数据并处理在途桌账，再按云函数、小程序的顺序更新。 [部署与验收指南](docs/deployment.md)

真实菜单、桌台和桌账由门店云环境管理。仓库提供虚构示例数据和配置模板。实际 AppID、环境地址、菜单备份和内部交接记录由门店保管，部署密钥在云函数环境变量中配置。

## 技术架构

```mermaid
flowchart LR
    Client["微信原生小程序"] -->|"HTTPS"| Http["http.main"]
    Client -->|"云函数直连"| Native["index.main"]
    Http --> Service["点餐与商家业务"]
    Native --> Service
    Service --> Database["CloudBase 文档数据库"]
    Service --> Storage["CloudBase 云存储"]
```

两个云函数入口共用业务逻辑。云端按微信身份和角色校验权限，在桌账事务中处理并发开桌和重复提交。云存储保存菜图与桌码文件。

| 路径 | 用途 |
| --- | --- |
| [`miniprogram/`](miniprogram/) | 小程序页面、组件、资源和客户端数据层 |
| [`cloudfunctions/hotpot/`](cloudfunctions/hotpot/) | 云函数入口、业务规则和数据访问 |
| [`config/`](config/) | 微信开发者工具和客户端配置模板 |
| [`tools/`](tools/) | 本地初始化、自动化测试和资源脚本 |
| [`docs/`](docs/) | 部署指南和项目文档资源 |

## 测试与验收

`npm test` 使用模拟微信客户端和内存数据库，覆盖并发开桌、无效桌码、同桌清单复核、弱网回执、商家权限、结算、桌码复用以及两种云端连接方式。运行测试无需安装云函数依赖或连接门店环境。

体验版验收时，用两部手机扫同一个测试桌码，验证共用桌账与购物车，再完成发菜、接单、结算和原码重开。使用顾客和有权限的店员分别检查商家数据的访问范围。 [真机验收步骤](docs/deployment.md#发布验证)
