# TeamManager 常驻服务与客户端发布

正式 NAS 保留两个项目。teammanager-nas 提供 HTTPS 18766、工作区同步、备份恢复及更新下载。tm-direct-live 提供 UDP 18765 的 QUIC 直连。只更新客户端时，两个项目都保持运行。服务程序、端口、卷或启动配置变更仍需单独安排升级与冷备校验。

## 发布准备

在有管理员设备身份、发布密钥和受信任构建环境的 Windows 主机上运行脚本。准备好 Node、Rust、Go、Windows 打包工具和离线依赖缓存。Ubuntu 构建机需要已核验主机密钥的 SSH 别名、Tauri 构建环境及离线缓存。只向构建机发送指定提交的源码和发布验证参数。NAS 配置仅供签名机运行时回读。签名密钥留在 Windows。

把 NAS 的 `/volume1/docker/tm-resident/payload/updates` 作为可写共享目录挂载到发布机，限制写权限并保证同目录原子重命名。仅登录绿联远程桌面无法提供这个挂载。发布机还需要能直接访问证书匹配的 NAS HTTPS 地址。每次只允许一个发布任务写入该目录。

## 从批准的提交发布

在干净检出中使用经过审核的完整提交号。按平台共用一个新数字版本，须与应用配置一致。测试和正式通道分别使用 beta 与 stable。旧客户端默认使用 stable。脚本由发布人启动，Git 提交不会自行触发推送。

```powershell
$options = @{
  Updates = $mountedUpdates
  Publisher = $trustedPublicKey
  PublicProfile = $publicProfileFile
  ReadbackUrl = $nasHttpsOrigin
  Channel = 'stable'
}
./scripts/publish-nas.ps1 @options -Version $version -Commit $approvedCommit -UbuntuHost $builder
```

脚本检查提交、版本和发布公钥，构建 Windows 与 Ubuntu 包并签名，预检管理员身份和工作组 HTTPS 请求。发布器校验两个包，存入 `history/<通道>/<版本>/`，再切换对应的 `stable.json` 或 `beta.json`。随后通过设备认证分别下载两个包，核对分段内容和完整 SHA-256。回读失败时指针可能已切换，应检查当前清单并按需回滚。

## 已签名包与回滚

已有签名包目录须包含 `release.tmupdate` 和 `linux-x86_64/release.tmupdate`。保留公开配置及 HTTPS 参数以执行预检和回读。省略这两项只适用于离线文件验证，仍会写入指定的更新目录，请使用隔离路径。

```powershell
./scripts/publish-nas.ps1 @options -Version $version -SignedDirectory $signedPair
./scripts/publish-nas.ps1 @options -Version $previousVersion -Rollback
```

回滚只改变后续提供的版本，已安装新版的客户端不会自动降级。保留历史包、旧部署目录、身份卷与冷备恢复点。切勿将生成的部署配置、设备清单或运行数据提交到 Git。

## 设备与网络

管理端在同目录校验并原子替换 `payload/config/peers.json`。保留管理员设备，并核对工作组授权名单。新增设备的同步权限不包含备份凭据。Beta 更新需要设备签名，手工 HTTPS 配置须使用对应工作组及与管理员签名配置相同的私有 CA 证书集合。公网 STUN 默认关闭，网络条件和验收范围见 [直连说明](DIRECT.md)。
