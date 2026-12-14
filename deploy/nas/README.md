# 绿联 NAS 连通性测试

生产用途的 HTTPS 接口使用独立项目，参见 [TeamManager NAS 更新与备份服务](SERVICE.md)。

## TeamManager 常驻测试节点

绿联 Docker 项目 `resident` 使用 [compose.node.yaml](compose.node.yaml)。将 Linux x86-64 的 `resident.tgz` 与配置放在同一个项目目录，导入配置后选择创建并运行。节点使用 NAS 的网络接口和 UDP 18765。设备私钥、工作组凭据、SQLite 名册和测试邀请 `/state/invite.txt` 保存在项目命名卷中。重启或重新部署时保留项目名和卷。邀请持有者可以加入测试组，请经私有渠道交付。

在 Ubuntu 24.04 x86-64 项目根目录可用以下命令构建部署包。

```sh
cargo build --locked --release -p tm-workgroup --example nas_node
pkg=$(mktemp -d)
cp "${CARGO_TARGET_DIR:-target}/release/examples/nas_node" "$pkg/"
strip "$pkg/nas_node"
cp -L /lib/x86_64-linux-gnu/libc.so.6 /lib/x86_64-linux-gnu/libm.so.6 /lib/x86_64-linux-gnu/libgcc_s.so.1 /lib64/ld-linux-x86-64.so.2 "$pkg/"
tar czf resident.tgz -C "$pkg" .
```

节点使用现有 TeamManager 工作组协议。断线后，NAS 可向名册中已登记的成员地址发起认证连接。成员通报的新地址在认证后写回名册。若热点前缀整体更换且通报无法抵达 NAS，新地址的发现仍需单独实测。日志中的 `revision` 是名册版本，`connected` 是当前连接数。

在 UGOS Pro 的 Docker → 项目 → 创建中填写项目名 `teammanager-health`，使用独立的项目目录，通过“从本地电脑导入”选择同目录下的 `compose.yaml`，勾选创建后运行。首次部署需要 NAS 能下载官方 Nginx 镜像。

容器监听 TCP 8080，NAS 对外映射 TCP 18765。Docker 每 10 秒请求一次容器内的 `/healthz`。启动策略为 `unless-stopped`。

部署后，从 NAS 所在网络的另一台机器运行以下命令，将地址换成 NAS 当前的地址。

```powershell
curl.exe --noproxy "*" --max-time 8 -i "http://192.0.2.100:18765/healthz"
```

验收时应看到 HTTP 200 和正文 `ok`。访问根路径会返回 404。要验证公网 IPv6 直连，应在另一张支持 IPv6 的网络上访问 `http://[NAS当前全局IPv6地址]:18765/healthz`。通过绿联远程客户端打开容器、Docker 健康检查通过和公网直连分别验证不同的网络路径。

本阶段的 HTTP 端点仅返回固定测试文本，不挂载团队数据。正式更新和备份接口需要独立的身份验证和加密传输。

## 绿联远程入口的实测结果（2026-12-11）

NAS 拉取 Docker Hub 超时后，在电脑上从官方仓库取得 Linux amd64 镜像并校验摘要，通过绿联文件管理上传 tar，再到 Docker → 镜像 → 本地 → 从 NAS 导入。在项目的 Compose 配置中重新部署，保持“拉取最新镜像”未勾选。

项目运行后，容器日志重复记录 `GET /healthz` 返回 200。在另一网络上的电脑上，通过绿联桌面客户端进入 Docker → 容器 → 快速访问 → 18765，在浏览器地址末尾加上 `/healthz`，已登录会话显示 `ok`。同一台电脑通过无会话的 HTTPS 请求访问这个地址收到 302 登录重定向。该结果验证了登录后的绿联远程通道，客户端独立接入需要另行验证。

同日从异网 Windows 电脑再次用无 Cookie 的独立进程请求绿联入口，仍收到 302。按 NAS 控制面板 LAN1 当前列出的两个全局 IPv6 地址，分别直连 TCP 18765 请求 `/healthz` 均超时。同一电脑强制 IPv6 直连百度 HTTPS 得到 200，NAS 控制面板显示防火墙开关关闭。这些结果还不能确定是 Docker 端口的 IPv6 监听、路由器入站规则还是上游链路导致超时。
