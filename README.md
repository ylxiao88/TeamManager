# TeamManager · 工业AI团队工作台

协作开发基线为 0.2.48。桌面端采用 Tauri、React 和 Rust，支持本地 SQLite、工作组协作、NAS 同步与签名更新。

## 开发环境

安装 Git、Node.js、Rust 和目标系统的 Tauri 2 构建依赖。Windows 需要 MSVC 构建工具和 WebView2。使用独立测试系统账号或虚拟机，避免读写正式数据和系统凭据。请勿注入生产环境的 NAS 配置或签名密钥。

从仓库根目录执行以下命令。

```sh
cd apps/desktop
npm ci
npm run tauri dev
```

## 测试

安装前端依赖后，在仓库根目录运行前端及 Rust 测试。NAS 服务测试需要 Go 1.22 或更高版本。

```sh
node --test apps/desktop/tests/*.test.mjs
cargo test --workspace --locked
cd deploy/nas/server
go test ./...
```

## 目录与发布

- `apps/desktop` 包含客户端及编辑、同步逻辑。
- `crates` 包含设备身份、数据存储、网络与工作组模块。
- `deploy/nas` 包含服务端和部署模板。首次使用 provision.sh 初始化证书时，按部署环境设置 TM_NAS_CERT_HOSTS，填写逗号分隔的主机名和地址。默认仅包含本机地址。
- `prototypes` 包含桌面构建引用的可选原型及资源。
- `scripts` 包含验收与打包工具。涉及安装目录、签名或部署的脚本仅限隔离环境或发布负责人使用。

从 main 创建功能分支，提交合并请求时附测试结果。涉及同步或数据库变更时请说明与旧客户端的兼容性和恢复方式。正式签名及 NAS 发布由负责人单独执行，提交代码不会触发发布。

此仓库只包含桌面端和 NAS 协作开发所需源码，不包含生产数据、正式部署参数、历史验收输出和安装包。
