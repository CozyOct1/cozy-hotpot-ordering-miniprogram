# 本地交互预览环境

本地交互预览用于在没有正式云环境或测试账号的情况下，完整演练顾客点餐与商家工作台流程。它运行在本机内存中，**与正式小程序、正式云环境完全隔离**。

## 组成

| 文件 | 用途 |
| --- | --- |
| `tools/preview/server.js` | 本机 HTTP 预览服务（仅监听 `127.0.0.1`），直接复用 `cloudfunctions/hotpot/http.js` 与 `tools/ledger-memory-db.js`，不读取 `.env`、不连接外网 |
| `tools/preview/scene.js` | 演示场景与测试身份：通过真实接口写入内存数据库 |
| `tools/preview/build-preview.js` | 生成隔离预览工程 `.local/preview/`：复制 `miniprogram/` 到 `.local/preview/miniprogram/`，只在副本中注入预览运行时、测试面板和模拟扫码页 |
| `tools/preview/preview-runtime.template.js` | 注入副本的运行时：替换 `wx.login`、`wx.scanCode`，提供身份切换与数据重置 |
| `tools/preview/scan-page/` | 注入副本的「模拟扫码」页面 |
| `tools/preview/start.js` | 一键启动：起服务、生成预览工程、调用 `wechatide` 打开开发者工具 |
| `tools/preview.test.js` | 预览服务与隔离性的自动化测试 |

## 一键启动（Windows）

```powershell
npm.cmd run preview
```

或双击仓库根目录的 `preview.cmd`。脚本会：

1. 在 `http://127.0.0.1:3210`（被占用时顺延端口）启动内存预览服务；
2. 生成 `.local/preview/` 预览工程并写入该端口；
3. 尝试通过 `wechatide` 打开微信开发者工具项目窗口；失败时按提示手动「导入项目」选择 `.local/preview/`（或生成的 `.local/preview-2/` 等副本目录）。

需要本机已安装微信开发者工具并有可用的 AppID（`project.config.json` 中的 `appid` 会被预览工程复用；新版工具不接受 `touristappid`）。首次通过 `wechatide` 打开时，工具会弹出授权窗口，点「允许」即可。

停止预览：在运行窗口按 `Ctrl+C`。

## 演示场景

| 桌码 | 初始状态 |
| --- | --- |
| `1003` | 空桌，可开桌 |
| `1001` | 用餐中：锅底已接单，有一批顾客菜品「待接单」 |
| `1002` | 上一轮已结算，可重新扫码开桌 |
| `9999` | 无效桌码，用于验证报错提示 |

测试身份在「我的」页底部「本地预览测试面板」切换：

- **顾客**：普通点餐顾客。
- **店员**：可进入「商家工作台」，接单、代点、改人数/份数、锅底调整、自定义加项、登记实收结算。
- **店主**：额外可管理菜品分类、桌台桌码、开桌费用、员工与历史账单。

切换身份会清空预览副本的本机缓存与桌台绑定，模拟不同微信使用同一台设备。「重置测试数据」会重建初始内存数据并保留当前测试身份。

模拟扫码：在首页或「点餐 → 扫桌码」触发后进入「模拟扫码」页，选择 1003 / 1001 / 1002 / 9999。

## 隔离与发布安全

- 预览副本固定生成在 `.gitignore` 忽略的 `.local/` 目录，只包含复制后的 `miniprogram/` 与纯本机配置（`HTTP_API_URL=http://127.0.0.1:<port>/hotpot`、`ENV_ID` 为空、不包含 `cloudfunctionRoot`）。
- 预览运行时、测试面板、模拟扫码页和 `customer-bill.js` 的清理钩子只写入 `.local/preview*/` 副本的构建产物，**不进入** 正式 `miniprogram/` 源码，也不会进入微信开发者工具对正式项目的打包。
- 正式发布请始终在仓库根目录的正式项目中操作；不要把预览副本目录上传或复制回 `miniprogram/`。
- `tools/preview.test.js` 会检查正式源码中不存在任何预览注入内容。

## 独立测试

```powershell
node --test tools/preview.test.js
```

`npm test` 也会包含这两项预览自检。
