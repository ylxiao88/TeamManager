# TeamManager NAS 更新与备份服务

服务通过 TCP 18766 提供 HTTPS 健康检查、签名更新包下载和 SQLite 快照接收。更新包由发布人员放入只读目录，客户端按现有发布公钥验证签名。每个账号使用独立的随机密码。账号默认只有下载权限，备份上传只允许预先登记的设备 ID。

管理员离线协作、授权与升级参见 [工作台同步](SYNC.md)。

跨网部署参见 [NAS QUIC 直连](DIRECT.md)。

## 备份历史与下载

具有备份权限的账号可以查询 `GET /recovery/{device}`，接口返回按保存时间倒序的条目，字段包括 `sha256`、`size` 和 `created_at`。通过 `GET /recovery/{device}/{sha256}.sqlite3` 可下载对应的历史快照。服务按账号和登记设备隔离备份。普通下载账号无访问权，原上传接口继续按内容哈希去重并遵循存储配额。

恢复前校验下载文件的 SHA-256 与快照匹配，并对下载副本运行 SQLite `PRAGMA integrity_check`。恢复到团队设备时，走客户端已有的备份恢复流程，保留恢复前副本并处理旧工作组数据的同步隔离。

## UGOS 双平台发布包

已有 `target/nas-service/bundle.tgz` 时，将它上传到一个新的私有项目目录，再导入同目录对应的 `target/nas-service/compose.ugos.yaml`。保持“拉取最新镜像”关闭。归档含静态程序、已按 0.2.39 发行公钥核验的 0.2.42 Windows x64 与 Linux x86-64 更新包和合成 SQLite 测试数据。生成时不会读取或打包部署口令、NAS 证书私钥或发行签名私钥。构建归档使用 `node deploy/nas/build-ugos.mjs`，需要先构建 Linux 二进制并保留两个发布产物的验签脚本。构建后可通过 `target/nas-service/ugos-bundle-verification.json` 核对摘要。

首次启动的 `provision` 一次性创建 `nas-secrets/config/`，部署账号 `teamreader` 和公开 CA 的管理员导出分别在 `nas-private/teamreader.password` 和 `nas-private/ca.crt`。常驻容器以只读方式访问服务密钥和发布包，从不挂载口令导出目录。先在客户端通过该 CA 访问 `https://192.0.2.100:18766/healthz`，确认实际网络连通。桌面客户端的 `teamreader` 账号用于下载更新。生产备份另用下文的 `new-account --devices` 指定实际设备 ID，管理员从私有目录交付新账号口令后重启常驻容器。

管理员创建实际成员账号时，从项目目录执行以下命令。`TEAMMANAGER_DEVICE_ID` 取桌面客户端显示的设备 ID。创建仅下载账号时，去掉 `--devices "$2"` 和命令末尾的设备 ID 参数。

```sh
docker compose -f compose.ugos.yaml run --rm -T provision '
  umask 077
  tar -xzf /opt/teammanager/bundle.tgz -C /run/teammanager nas-service
  chmod 0500 /run/teammanager/nas-service
  exec /run/teammanager/nas-service new-account --secrets /provision/secrets/config \
    --account "$1" --password-file "/provision/private/$1.password" --devices "$2"
' provision-member alex "$TEAMMANAGER_DEVICE_ID"
docker compose -f compose.ugos.yaml restart teammanager-nas
```

将 `nas-private/alex.password` 经授权的私有渠道交给该成员。撤销时由管理员从 `nas-secrets/config/accounts/` 移除该账号的 `.sha256` 文件，再重启常驻服务。

在 UGOS 的 `acceptance` 容器日志中核对两平台更新原字节、HTTP 206、首次写入和重复上传，以及恢复副本的 SHA-256 和逐字节比对。它通过常驻服务的容器回环地址发送真实请求。它使用独立的合成设备和仅允许回环连接的 `verification` 账号。外部请求无法使用该账号。合成 SQLite 数据在构建时通过 `PRAGMA integrity_check`，并验证了 `sample` 表的 `id=42` 这一行。验收容器从备份卷取出副本并核对是否与该源库完全一致。

持久化复测需要先重启常驻服务，再重跑一次 `acceptance`。在 UGOS 中重启常驻容器并确认健康，再启动已退出的 `acceptance` 容器。可用 NAS CLI 完成同一检查。

```sh
docker compose -f compose.ugos.yaml restart teammanager-nas
docker compose -f compose.ugos.yaml run --rm -T acceptance
```

重启复测会先核验备份卷已有的数据库，再发送两次上传，首次和重传均应返回 `204`。完成后从项目目录运行下列命令，移除验证账号和口令并重新加载账号配置。保留备份卷用于恢复，测试不影响正式账号。

```sh
docker compose -f compose.ugos.yaml run --rm -T provision '
  tar -xzf /opt/teammanager/bundle.tgz -C /run/teammanager
  exec /bin/sh /run/teammanager/provision.sh revoke-verification
'
docker compose -f compose.ugos.yaml restart teammanager-nas
```

首次初始化时，在 provision 容器中设置 `TM_NAS_CERT_HOSTS`，用逗号分隔需写入证书的实际 IP 和域名，建议包含 localhost、127.0.0.1 和 ::1。缺省仅覆盖回环地址。文中的 192.0.2.100 为示例地址。若设备地址改变，使用证书覆盖的稳定域名或在管理员核验后更换证书。首次导入选定的新项目目录包含的发布包名为 `bundle.tgz`。

## 打包和导入 UGOS

在有 Go 1.22 或更新版本的 Linux 工作站上，从仓库根目录执行以下命令。程序只用标准库，无需依赖下载。

```sh
out="$PWD/target/nas-service"
mkdir -p "$out/linux"
(
  cd deploy/nas/server
  go test ./...
  CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags='-s -w' \
    -o "$out/linux/nas-service" .
)
tar -czf "$out/nas-service.tgz" -C "$out/linux" nas-service
```

在 NAS 的独立私有项目目录放入 `nas-service.tgz` 和 [compose.service.yaml](compose.service.yaml)。Compose 复用缓存的 `nginx:stable-alpine` Linux amd64 镜像作为静态二进制的运行载体，导入时关闭“拉取最新镜像”。原有连通性检查和常驻工作组节点可继续各自运行。

## 创建 HTTPS 证书和账号

以下命令从 NAS 终端在私有项目目录执行。把 `192.0.2.100` 替换为桌面客户端实际使用的 NAS 地址。可在 `--host` 中以逗号提供多个 IP 或域名。示例创建 `alice` 下载账号。要同时开通上传，在命令末尾加上 `--devices "客户端显示的设备ID"`，多台设备用逗号分隔。

```sh
mkdir -m 0700 private
mkdir -m 0755 updates
docker run --rm --pull never \
  -v "$PWD:/project" --entrypoint /bin/sh nginx:stable-alpine -ec '
    umask 077
    tar -xzf /project/nas-service.tgz -C /tmp
    chmod 0500 /tmp/nas-service
    exec /tmp/nas-service "$@"
  ' -- init --secrets /project/secrets --host 192.0.2.100 \
  --account alice --password-file /project/private/alice.password
```

命令将密码写入新建的 `private/alice.password`，并将密码摘要和设备白名单写入 `secrets/accounts/alice.sha256`。通过私有渠道交付账号和密码。`secrets/ca.crt` 是可以导出的公有根证书，可由客户端在配置 NAS 连接时选用。客户端填写的 URL 主机名或 IP 必须属于初始化时的 SAN。初始化证书有效期一年，届满前可更换为新 CA 和证书，或由管理员提供受信 CA 签发的 `secrets/tls.crt` 完整链和 `secrets/tls.key`。初始化生成 CA 时不会落盘 CA 私钥。

新增账号时使用同一 `docker run` 命令，将 `init` 开始的参数改为 `new-account --secrets /project/secrets --account bob --password-file /project/private/bob.password`，按需添加 `--devices`。撤销账号可移除对应的 `.sha256` 文件。账号和证书变更后重启服务。撤销只影响后续访问，已保存备份仍保留在原账号命名空间中。

## 启动和实测

选择 UGOS Docker → 项目 → 创建，使用独立项目名 `teammanager-nas` 和该项目目录，从 `compose.service.yaml` 导入后创建并运行。也可在同一目录通过 CLI 启动。

```sh
docker compose -f compose.service.yaml up -d --wait
docker compose -f compose.service.yaml ps
```

从客户端机器请求实际 NAS 地址，启用证书验证。确认返回 `ok` 后，再使用不同网络重复测试所需网络路径。

```sh
curl --noproxy '*' --cacert ./ca.crt --fail --show-error \
  https://192.0.2.100:18766/healthz
```

Windows 更新包放入 `updates/release.tmupdate`，Linux x86-64 包放入 `updates/linux-x86_64/release.tmupdate`。发布时将完整签名包复制到同一目录的临时文件，再原子更名为发布文件。使用 `smoke` 可在管理员工作站验证已颁发 CA、无凭据更新请求、认证后原始更新包的完整 SHA-256 与 Range、认证备份上传和幂等重试。

```sh
./nas-service smoke --url https://192.0.2.100:18766 --ca-file ./ca.crt \
  --account alice --password-file ./private/alice.password \
  --update-file ./release.tmupdate --platform windows \
  --snapshot ./test-backup.sqlite3 --device "$TEAMMANAGER_DEVICE_ID"
```

`--snapshot` 会写入实际服务，可使用经过授权的专用测试账号和快照。只验证更新时省略 `--snapshot` 与 `--device`。程序也可运行在同一 NAS 上并指定挂载的 `--backup-root /backups`，核对最终磁盘文件的大小、SHA-256 和 SQLite 头。

## 快照容量和恢复

允许上传包含已提交数据的独立 SQLite 快照，上传使用 `Content-Length`，文件名为完整文件 SHA-256。服务校验摘要及独立 SQLite 文件头。首次保存返回 `201`，内容相同的重试返回 `204`，未获授权的设备返回 `403`。默认每份至多 1 GiB，每账号至多 8 GiB 或 128 份，全卷至多 32 GiB 或 1024 份。超过存储额度返回 `507`，原有快照继续保留。

备份位于项目的命名卷 `backups`，路径为 `/backups/<账号>/<设备ID>/<sha256>.sqlite3`，文件修改时间为首次上传时间。在原项目下重建容器时保留该卷。需要恢复时，在 NAS 上执行 `docker compose -f compose.service.yaml cp teammanager-nas:/backups/<账号>/<设备ID>/<sha256>.sqlite3 ./restore.sqlite3`，在受信任工作站核对 SHA-256，并用 `sqlite3 -readonly restore.sqlite3 'PRAGMA integrity_check;'` 检查，确认 `ok` 后交给桌面数据库恢复功能。释放配额时由管理员在离线归档后清理指定快照。
