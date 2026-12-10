# magpie-apikey-casa

面向 [Magpie](https://usemagpie.ai/) 的 **大肥鱼 (`apikey.casa`)** 提供商插件，支持：

- **持久化浏览器一键登录**：自动启动独立浏览器窗口打开 `https://apikey.casa/login`（支持 LinuxDo OAuth 及邮箱密码登录），登录态保存在 `~/.config/magpie/apikey-casa-browser-profile`，登录完成后自动抓取 `auth_token` / `refresh_token` 并自动获取或创建 API Key。
- **自动 Token 续期**：实现 Magpie 原生 `auth.refresh` 钩子，调用 `/api/v1/auth/refresh` 自动维持登录态。
- **每日自动签到**：实现 Magpie 原生 `auth.checkin` 钩子，调用 `/api/v1/redeem/checkin` 按北京时间每日自动签到，同时支持在用量卡片中一键**立即签到**以及按账号**开启/暂停自动签到**。
- **余额与模型目录**：实时读取账户美元余额、今日签到状态与 `/v1/models` 模型列表。

## 安装

通过 GitHub 直接安装（推荐）：

```bash
magpie plugin add github:yxr1995-maker/magpie-apikey-casa
```

或本地目录安装：

```bash
magpie plugin add ./magpie-apikey-casa
```

也可直接在 Magpie 客户端的 **插件（Plugins）** 页面添加。

## 登录与开启自动签到

1. 在 Magpie 中点击 **大肥鱼 (apikey.casa)** 的登录按钮（或终端运行 `magpie plugin login apikey-casa`），选择 **浏览器登录 大肥鱼 (apikey.casa)**。
2. 在弹出的浏览器窗口中完成登录（支持 LinuxDo 授权或账号密码），插件会自动捕获登录凭证、获取/创建 API Key 并关闭窗口。
3. 前往 Magpie 的 **设置（Settings） → 用量（Usage） → 插件（Plugins）**，开启 **大肥鱼 (apikey.casa)** 的每日自动签到开关（可自定义每日签到时间）。
4. 在 **用量（Usage）** 卡片中可随时查看余额与今日签到状态，并点击 **立即签到** 或 **开启/暂停自动签到** 控制单个账号。

## 环境变量（可选）

- `MAGPIE_BROWSER_PATH`：自定义 Chrome / Edge / Brave / Arc 可执行文件路径。
- `MAGPIE_APIKEY_CASA_PROFILE_DIR`：自定义浏览器持久化 Profile 目录（默认 `~/.config/magpie/apikey-casa-browser-profile`）。

## 运行测试

```bash
npm test
```
