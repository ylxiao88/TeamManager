use crate::{
    error::{IpcError, IpcResult},
    group_content, nas,
    ota_package::{self, CHUNK, HEADER_LIMIT, INSTALLED_VERSION, Manifest, Platform},
    state::AppState,
};
use reqwest::{StatusCode, header};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, hash_map::Entry},
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};
use tauri::{AppHandle, Manager, State};
use tm_core::device::DeviceId;
use tm_workgroup::{ContentRequest, WorkgroupError};

pub struct Updates {
    root: PathBuf,
    operation: tokio::sync::Mutex<()>,
    downloaded: Mutex<Option<(Manifest, tempfile::TempPath)>>,
    shared: Mutex<HashMap<PathBuf, SharedPackage>>,
}

struct SharedPackage {
    manifest: Manifest,
    file: File,
    header: u64,
    chunks: Vec<[u8; 32]>,
}

impl SharedPackage {
    fn verified(mut file: File, manifest: Manifest, header: u64) -> IpcResult<Self> {
        let len = file
            .metadata()
            .map_err(|_| error("无法读取更新包大小"))?
            .len();
        if len != header + manifest.size {
            return Err(error("更新包长度与发布清单不一致"));
        }
        file.seek(SeekFrom::Start(header))
            .map_err(|_| error("无法读取暂存文件"))?;
        let mut digest = Sha256::new();
        let mut chunks = Vec::new();
        let mut buffer = vec![0; CHUNK];
        for offset in (0..manifest.size).step_by(CHUNK) {
            let part = &mut buffer[..chunk_len(&manifest, offset)];
            file.read_exact(part)
                .map_err(|_| error("读取更新内容失败"))?;
            digest.update(&*part);
            chunks.push(Sha256::digest(part).into());
        }
        if format!("{:x}", digest.finalize()) != manifest.digest {
            return Err(error("安装包内容校验失败"));
        }
        Ok(Self {
            manifest,
            file,
            header,
            chunks,
        })
    }

    fn read_chunk(&mut self, digest: &str, offset: u64) -> IpcResult<Vec<u8>> {
        if digest != self.manifest.digest
            || offset >= self.manifest.size
            || !offset.is_multiple_of(CHUNK as u64)
        {
            return Err(error("缓存更新包不可用或已替换"));
        }
        let mut bytes = vec![0; chunk_len(&self.manifest, offset)];
        self.file
            .seek(SeekFrom::Start(self.header + offset))
            .and_then(|_| self.file.read_exact(&mut bytes))
            .map_err(|_| error("读取缓存更新包失败"))?;
        let actual: [u8; 32] = Sha256::digest(&bytes).into();
        if self.chunks[(offset / CHUNK as u64) as usize] != actual {
            return Err(error("缓存更新包已损坏"));
        }
        Ok(bytes)
    }
}

fn chunk_len(manifest: &Manifest, offset: u64) -> usize {
    CHUNK.min((manifest.size - offset) as usize)
}

fn error(message: impl Into<String>) -> IpcError {
    IpcError::new("ota", message, false)
}
fn publisher() -> IpcResult<DeviceId> {
    #[cfg(test)]
    {
        Ok(tm_identity::device_key::DeviceKey::from_seed_bytes(&[81; 32]).device_id())
    }
    #[cfg(not(test))]
    {
        #[cfg(feature = "acceptance")]
        if std::env::args().any(|a| a == "--acceptance") {
            return Ok(tm_identity::device_key::DeviceKey::from_seed_bytes(&[81; 32]).device_id());
        }
        production_publisher().ok_or_else(|| error("当前客户端未配置 OTA 发布公钥"))
    }
}

pub(crate) fn production_publisher() -> Option<DeviceId> {
    option_env!("TM_OTA_PUBLIC_KEY").and_then(|key| DeviceId::parse(key).ok())
}

fn update_floor() -> semver::Version {
    let mut v = local_version();
    if matches!(v.pre.as_str(), "beta1" | "beta2" | "beta3") && (v.major, v.minor, v.patch) == (0, 2, 44) {
        v.pre = semver::Prerelease::EMPTY;
    }
    v
}

fn local_version() -> semver::Version {
    semver::Version::parse(INSTALLED_VERSION).expect("build version")
}

// The preview can still distribute the previous signed numeric release.
// Its own upgrade comparison must accept the upcoming 0.2.49 stable release.
fn published_version() -> semver::Version {
    let version = update_floor();
    if version == semver::Version::parse("0.2.49-beta.4").unwrap() {
        return semver::Version::new(0, 2, 48);
    }
    version
}

impl Updates {
    pub fn new(root: &Path) -> Self {
        // An installer outlives the previous application process. Clean up its
        // staging file on a later launch, when Windows permits removal.
        if let Ok(items) = std::fs::read_dir(root.join("ota-cache")) {
            for item in items.flatten() {
                if item.file_type().is_ok_and(|t| t.is_file())
                    && item.file_name().to_str().is_some_and(|name| {
                        name.starts_with("TeamManager-setup-")
                            && (name.ends_with(".exe") || name.ends_with(".tmupdate"))
                    })
                {
                    let _ = std::fs::remove_file(item.path());
                }
            }
        }
        Self {
            root: root.into(),
            operation: Default::default(),
            downloaded: Default::default(),
            shared: Default::default(),
        }
    }

    fn publish_dir(&self) -> PathBuf {
        self.root.join("ota-publish")
    }

    fn shared_path(&self, group: &str, platform: Platform) -> IpcResult<PathBuf> {
        if group.is_empty()
            || group.len() > 80
            || !group.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
        {
            return Err(error("工作组标识无效"));
        }
        Ok(self
            .root
            .join("ota-distribution")
            .join(group)
            .join(format!("{}.tmupdate", platform.id())))
    }

    fn with_shared<T>(
        &self,
        group: &str,
        platform: Platform,
        read: impl FnOnce(&mut SharedPackage) -> IpcResult<T>,
    ) -> IpcResult<Option<T>> {
        let path = self.shared_path(group, platform)?;
        let mut shared = self.shared.lock().unwrap();
        let package = match shared.entry(path.clone()) {
            Entry::Occupied(e) => e.into_mut(),
            Entry::Vacant(e) => {
                let mut file = match File::open(path) {
                    Ok(file) => file,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                    Err(_) => return Err(error("无法读取缓存更新包")),
                };
                let (manifest, header) =
                    Manifest::read(&mut file).map_err(|_| error("缓存更新清单无效"))?;
                manifest.verify(publisher()?, platform).map_err(error)?;
                e.insert(SharedPackage::verified(file, manifest, header)?)
            }
        };
        read(package).map(Some)
    }

    pub(crate) fn shared_offer(
        &self,
        group: &str,
        platform: Platform,
    ) -> IpcResult<Option<Manifest>> {
        self.with_shared(group, platform, |p| Ok(p.manifest.clone()))
    }

    pub(crate) fn shared_chunk(
        &self,
        group: &str,
        platform: Platform,
        digest: &str,
        offset: u64,
    ) -> tm_workgroup::Result<Vec<u8>> {
        self.with_shared(group, platform, |p| p.read_chunk(digest, offset))
            .map_err(|e| WorkgroupError::Invalid(e.message))?
            .ok_or_else(|| WorkgroupError::Invalid("未缓存该更新包".into()))
    }

    fn package(&self, platform: Platform) -> IpcResult<Option<(Manifest, File, u64)>> {
        let mut file = match File::open(self.publish_dir().join(platform.release_file())) {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(error("无法读取发布目录中的更新包")),
        };
        let (manifest, offset) = Manifest::read(&mut file).map_err(|_| error("更新包清单无效"))?;
        let version = manifest.verify(publisher()?, platform).map_err(error)?;
        #[cfg(feature = "acceptance")]
        let test = std::env::args().any(|a| a == "--acceptance");
        #[cfg(not(feature = "acceptance"))]
        let test = false;
        // A beta administrator keeps serving the signed stable channel at its base version.
        if !test && version != published_version() {
            return Err(error("发布包版本必须与管理员正在运行的版本一致"));
        }
        if file
            .metadata()
            .map_err(|_| error("无法读取更新包大小"))?
            .len()
            != offset + manifest.size
        {
            return Err(error("更新包长度与发布清单不一致"));
        }
        Ok(Some((manifest, file, offset)))
    }

    pub fn offer(&self, platform: Platform) -> IpcResult<Option<Manifest>> {
        Ok(self.package(platform)?.map(|(manifest, _, _)| manifest))
    }

    pub fn chunk(
        &self,
        platform: Platform,
        digest: &str,
        offset: u64,
    ) -> tm_workgroup::Result<Vec<u8>> {
        let unavailable = || WorkgroupError::Invalid("更新包不可用或已替换".into());
        let (manifest, mut file, header) = self
            .package(platform)
            .map_err(|_| unavailable())?
            .ok_or_else(unavailable)?;
        if digest != manifest.digest
            || offset >= manifest.size
            || !offset.is_multiple_of(CHUNK as u64)
        {
            return Err(unavailable());
        }
        let mut bytes = vec![0; CHUNK.min((manifest.size - offset) as usize)];
        file.seek(SeekFrom::Start(header + offset))
            .and_then(|_| file.read_exact(&mut bytes))
            .map_err(|_| unavailable())?;
        Ok(bytes)
    }
}

fn local_platform() -> IpcResult<Platform> {
    Platform::local().ok_or_else(|| error("当前平台不支持工作组 OTA"))
}

async fn newer_peer_offer(state: &AppState, platform: Platform) -> IpcResult<Option<Manifest>> {
    let request = if platform == Platform::LinuxAmd64 {
        ContentRequest::UpdateOfferFor {
            platform: platform.id().into(),
        }
    } else {
        ContentRequest::UpdateOffer
    };
    let offer: Option<Manifest> = group_content::request(state, request).await?;
    if let Some(manifest) = offer {
        if manifest.verify(publisher()?, platform).map_err(error)? > update_floor() {
            return Ok(Some(manifest));
        }
    }
    Ok(None)
}

struct Offer {
    manifest: Manifest,
    nas: Option<(nas::Connection, u64)>,
    from_admin: bool,
    members: Vec<DeviceId>,
}

async fn cached_offers(
    state: &AppState,
    platform: Platform,
) -> IpcResult<Vec<(DeviceId, Manifest)>> {
    let status = state.workgroup.status().map_err(IpcError::from)?;
    if !status.configured || status.quarantined {
        return Ok(Vec::new());
    }
    let publisher = publisher()?;
    let mut tasks = tokio::task::JoinSet::new();
    let concurrency = std::sync::Arc::new(tokio::sync::Semaphore::new(8));
    // Avoid holding up update checks when a connected legacy peer lacks this request.
    for peer in status.connected_peers {
        let manager = state.workgroup.clone();
        let concurrency = concurrency.clone();
        tasks.spawn(async move {
            let _permit = concurrency.acquire().await.ok()?;
            let request = ContentRequest::UpdateCacheOffer {
                platform: platform.id().into(),
            };
            let bytes = manager.request_update_from_peer(peer, request).await.ok()?;
            let manifest = group_content::decode::<Option<Manifest>>(&bytes).ok()??;
            let version = manifest.verify(publisher, platform).ok()?;
            (version > update_floor()).then_some((version, peer, manifest))
        });
    }
    let mut offers = Vec::new();
    let collect = async {
        while let Some(result) = tasks.join_next().await {
            if let Ok(Some(offer)) = result {
                offers.push(offer);
            }
        }
    };
    let _ = tokio::time::timeout(Duration::from_secs(6), collect).await;
    offers.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    Ok(offers
        .into_iter()
        .map(|(_, peer, manifest)| (peer, manifest))
        .collect())
}

async fn group_offer(state: &AppState, platform: Platform) -> IpcResult<Option<Offer>> {
    let admin = newer_peer_offer(state, platform).await;
    match admin {
        Ok(Some(manifest)) => Ok(Some(Offer {
            manifest,
            nas: None,
            from_admin: true,
            members: Vec::new(),
        })),
        // An authenticated negative reply from the administrator takes precedence
        // over a previously cached release. The publisher's own client can still
        // discover a newer signed package from peers.
        Ok(None) if !state.workgroup.status().map_err(IpcError::from)?.is_admin => Ok(None),
        Err(err) if !err.retryable => Err(err),
        _ => {
            let cached = cached_offers(state, platform).await?;
            let Some((_, manifest)) = cached.first() else {
                return admin.map(|_| None);
            };
            let members = cached
                .iter()
                .filter_map(|(device, offered)| (offered == manifest).then_some(*device))
                .collect();
            Ok(Some(Offer {
                manifest: manifest.clone(),
                nas: None,
                from_admin: false,
                members,
            }))
        }
    }
}

async fn newer_offer(state: &AppState, platform: Platform) -> IpcResult<Option<Offer>> {
    let nas = match state.nas.update_connection(state).await {
        Ok(Some(connection)) => match nas_offer(&connection, platform).await {
            Ok(Some((manifest, header))) => {
                return Ok(Some(Offer {
                    manifest,
                    nas: Some((connection, header)),
                    from_admin: false,
                    members: Vec::new(),
                }));
            }
            Ok(None) => return Ok(group_offer(state, platform).await.ok().flatten()),
            Err(err) => err,
        },
        Ok(None) => return group_offer(state, platform).await,
        Err(err) => err,
    };
    if nas.retryable
        && let Ok(Some(offer)) = group_offer(state, platform).await
    {
        return Ok(Some(offer));
    }
    Err(nas)
}

async fn nas_offer(
    connection: &nas::Connection,
    platform: Platform,
) -> IpcResult<Option<(Manifest, u64)>> {
    Ok(read_nas_manifest(connection, platform).await?
        .filter(|(_, _, version)| version > &update_floor())
        .map(|(manifest,offset,_)| (manifest,offset)))
}

pub(crate) async fn verify_nas_updates(connection:&nas::Connection) -> IpcResult<Option<String>> {
    let platform = Platform::local().ok_or_else(|| error("当前平台不支持工作组 OTA"))?;
    Ok(read_nas_manifest(connection,platform).await?.map(|(_,_,version)|version.to_string()))
}

async fn read_nas_manifest(
    connection:&nas::Connection, platform:Platform,
) -> IpcResult<Option<(Manifest,u64,semver::Version)>> {
    const LIMIT: usize = 4 + HEADER_LIMIT;
    let mut response = connection
        .get_update(platform.release_file()).await?
        .header(header::RANGE, format!("bytes=0-{}", LIMIT - 1))
        .timeout(Duration::from_secs(12))
        .send()
        .await
        .map_err(nas::connection_error)?;
    match response.status() {
        StatusCode::NOT_FOUND => return Ok(None),
        StatusCode::PARTIAL_CONTENT => {}
        status => return Err(nas::http_error(status)),
    }
    let range = response
        .headers()
        .get(header::CONTENT_RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("bytes 0-"))
        .and_then(|value| value.split_once('/'))
        .and_then(|(end, total)| Some((end.parse::<u64>().ok()?, total.parse::<u64>().ok()?)))
        .ok_or_else(|| error("NAS 更新服务返回的内容范围无效"))?;
    let mut prefix = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(nas::connection_error)? {
        if chunk.len() > LIMIT - prefix.len() {
            return Err(error("NAS 更新清单超过允许大小"));
        }
        prefix.extend_from_slice(&chunk);
    }
    let (manifest, offset) =
        Manifest::read(prefix.as_slice()).map_err(|_| error("NAS 更新包清单无效"))?;
    let version = manifest.verify(publisher()?, platform).map_err(error)?;
    let total = offset + manifest.size;
    let prefix_size = total.min(LIMIT as u64);
    if range != (prefix_size - 1, total) || prefix.len() as u64 != prefix_size {
        return Err(error("NAS 更新包长度与签名清单不一致"));
    }
    Ok(Some((manifest, offset, version)))
}

async fn download_nas_payload(
    connection: &nas::Connection,
    platform: Platform,
    expected: &Manifest,
    source_header: u64,
    destination_header: u64,
    file: &mut File,
    offset: u64,
) -> IpcResult<()> {
    const LIMIT: usize = 4 + HEADER_LIMIT;
    let request = connection
        .get_update(platform.release_file()).await?
        .timeout(Duration::from_secs(10 * 60));
    let mut response = if offset == 0 {
        request
    } else {
        request.header(header::RANGE, format!("bytes={}-", source_header + offset))
    }
    .send()
    .await
    .map_err(nas::connection_error)?;
    if offset != 0 && response.status() == StatusCode::PARTIAL_CONTENT {
        let start = source_header + offset;
        let total = source_header + expected.size;
        let range = format!("bytes {start}-{}/{total}", total - 1);
        if response
            .headers()
            .get(header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            != Some(range.as_str())
            || response
                .content_length()
                .is_some_and(|n| n != expected.size - offset)
        {
            return Err(error("NAS 续传范围与签名清单不一致"));
        }
        let mut received = offset;
        while let Some(chunk) = response.chunk().await.map_err(nas::connection_error)? {
            write_payload(file, &chunk, &mut received, expected.size)?;
        }
        return complete_payload(received, expected.size);
    }
    if response.status() == StatusCode::NOT_FOUND {
        return Err(IpcError::new("ota", "NAS 当前没有此更新包", true));
    }
    if response.status() != StatusCode::OK {
        return Err(nas::http_error(response.status()));
    }
    if offset != 0 {
        // Some servers ignore Range. Check the new header and download from the beginning.
        seek_partial(file, destination_header, 0)?;
    }
    let length = response.content_length();
    let mut prefix = Vec::new();
    let mut header_read = false;
    let mut received = 0u64;
    while let Some(chunk) = response.chunk().await.map_err(nas::connection_error)? {
        let mut payload = chunk.as_ref();
        if !header_read {
            let to_read = (LIMIT - prefix.len()).min(payload.len());
            prefix.extend_from_slice(&payload[..to_read]);
            payload = &payload[to_read..];
            let Some(size) = prefix.get(..4) else {
                continue;
            };
            let size = u32::from_be_bytes(size.try_into().unwrap()) as usize;
            if size > HEADER_LIMIT {
                return Err(error("NAS 更新清单超过允许大小"));
            }
            if prefix.len() < 4 + size {
                continue;
            }
            let (manifest, offset) =
                Manifest::read(prefix.as_slice()).map_err(|_| error("NAS 更新包清单无效"))?;
            if &manifest != expected
                || offset != source_header
                || length.is_some_and(|length| length != offset + expected.size)
            {
                return Err(error("NAS 更新包已替换，请重新检查"));
            }
            write_payload(
                file,
                &prefix[offset as usize..],
                &mut received,
                expected.size,
            )?;
            header_read = true;
        }
        write_payload(file, payload, &mut received, expected.size)?;
    }
    complete_payload(received, expected.size)
}

fn complete_payload(received: u64, expected: u64) -> IpcResult<()> {
    if received == expected {
        Ok(())
    } else {
        Err(IpcError::new("ota", "NAS 更新包内容不完整，请重试", true))
    }
}

fn write_payload(
    file: &mut File,
    payload: &[u8],
    received: &mut u64,
    expected: u64,
) -> IpcResult<()> {
    *received += payload.len() as u64;
    if *received > expected {
        return Err(error("NAS 更新包超过签名清单中的长度"));
    }
    file.write_all(payload)
        .map_err(|_| error("写入暂存文件失败"))
}

#[tauri::command]
pub async fn check_group_update(state: State<'_, AppState>) -> IpcResult<Option<Manifest>> {
    Ok(newer_offer(&state, local_platform()?)
        .await?
        .map(|offer| offer.manifest))
}

#[tauri::command]
pub async fn download_group_update(
    state: State<'_, AppState>,
    digest: String,
) -> IpcResult<Manifest> {
    download_update(&state, local_platform()?, digest).await
}

async fn download_update(
    state: &AppState,
    platform: Platform,
    digest: String,
) -> IpcResult<Manifest> {
    let _gate = state
        .updates
        .operation
        .try_lock()
        .map_err(|_| error("已有更新操作正在进行"))?;
    let group = state
        .workgroup
        .local_content_peer()
        .map_err(IpcError::from)?
        .group_id;
    let Offer {
        manifest,
        nas,
        mut from_admin,
        mut members,
    } = newer_offer(state, platform)
        .await?
        .filter(|offer| offer.manifest.digest == digest)
        .ok_or_else(|| error("更新已撤回或替换，请重新检查"))?;
    let shared = state.updates.shared_path(&group, platform)?;
    let partial = shared.with_extension("partial");
    let (mut file, header, mut received) = open_partial(&partial, &manifest)?;
    if let Some((connection, source_header)) = nas
        && received < manifest.size
    {
        match download_nas_payload(
            &connection,
            platform,
            &manifest,
            source_header,
            header,
            &mut file,
            received,
        )
        .await
        {
            Ok(()) => received = manifest.size,
            Err(failure) if failure.retryable => {
                let Some(fallback) = group_offer(state, platform).await? else {
                    return Err(failure);
                };
                if fallback.manifest != manifest {
                    return Err(error("更新来源已变更，请重新检查"));
                }
                from_admin = fallback.from_admin;
                members = fallback.members;
                // Reuse complete blocks across HTTPS and QUIC.
                received = resume_offset(&mut file, header, manifest.size)?;
            }
            Err(failure) => return Err(failure),
        }
    }
    if received < manifest.size {
        download_peer_payload(
            state, &group, platform, &manifest, from_admin, members, &mut file, received,
        )
        .await?;
    }
    if state
        .workgroup
        .local_content_peer()
        .map_err(IpcError::from)?
        .group_id
        != group
    {
        return Err(error("工作组已变更，请重新检查更新"));
    }
    file.sync_all()
        .map_err(|_| error("无法保存已下载的更新包"))?;
    let mut package = match SharedPackage::verified(file, manifest.clone(), header) {
        Ok(package) => package,
        Err(e) => {
            // A failed whole-file hash cannot identify which block was damaged.
            std::fs::remove_file(&partial).map_err(|_| error("无法清理损坏的更新包"))?;
            return Err(e);
        }
    };

    let debian = platform == Platform::LinuxAmd64;
    let cache = state.updates.root.join("ota-cache");
    std::fs::create_dir_all(&cache).map_err(|_| error("无法创建本机更新缓存"))?;
    let mut installer = tempfile::Builder::new()
        .prefix("TeamManager-setup-")
        .suffix(if debian { ".tmupdate" } else { ".exe" })
        .tempfile_in(cache)
        .map_err(|_| error("无法创建本机更新暂存文件"))?;
    let installer_offset = if debian { 0 } else { header };
    let installer_size = header + manifest.size - installer_offset;
    package
        .file
        .seek(SeekFrom::Start(installer_offset))
        .map_err(|_| error("无法读取暂存文件"))?;
    if std::io::copy(
        &mut (&mut package.file).take(installer_size),
        &mut installer,
    )
    .map_err(|_| error("无法生成更新安装文件"))?
        != installer_size
    {
        return Err(error("更新安装文件长度不一致"));
    }
    {
        let mut packages = state.updates.shared.lock().unwrap();
        // Keep only the last verified release per group and platform after replacing it.
        std::fs::rename(partial, &shared).map_err(|_| error("无法发布本地更新缓存"))?;
        packages.insert(shared, package);
    }
    *state.updates.downloaded.lock().unwrap() =
        Some((manifest.clone(), installer.into_temp_path()));
    Ok(manifest)
}

fn open_partial(path: &Path, expected: &Manifest) -> IpcResult<(File, u64, u64)> {
    std::fs::create_dir_all(path.parent().unwrap()).map_err(|_| error("无法创建更新缓存目录"))?;
    let mut file = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
        .map_err(|_| error("无法打开更新续传文件"))?;
    if let Ok((manifest, header)) = Manifest::read(&mut file)
        && &manifest == expected
    {
        let offset = resume_offset(&mut file, header, expected.size)?;
        return Ok((file, header, offset));
    }
    seek_partial(&mut file, 0, 0)?;
    let header = expected
        .write(&mut file)
        .map_err(|_| error("无法写入更新清单"))?;
    Ok((file, header, 0))
}

fn seek_partial(file: &mut File, header: u64, offset: u64) -> IpcResult<()> {
    file.set_len(header + offset)
        .and_then(|_| file.seek(SeekFrom::Start(header + offset)))
        .map(|_| ())
        .map_err(|_| error("无法调整更新续传位置"))
}

fn resume_offset(file: &mut File, header: u64, size: u64) -> IpcResult<u64> {
    let length = file
        .metadata()
        .map_err(|_| error("无法获取续传文件大小"))?
        .len();
    let payload = length.saturating_sub(header);
    let offset = if payload == size {
        size
    } else if payload < size {
        payload / CHUNK as u64 * CHUNK as u64
    } else {
        0
    };
    seek_partial(file, header, offset)?;
    Ok(offset)
}

async fn matching_members(
    state: &AppState,
    platform: Platform,
    manifest: &Manifest,
) -> IpcResult<Vec<DeviceId>> {
    // Recheck before switching from an interrupted administrator download.
    if !state.workgroup.status().map_err(IpcError::from)?.is_admin {
        match newer_peer_offer(state, platform).await {
            Ok(Some(current)) if current == *manifest => {}
            Ok(_) => return Err(error("管理员已撤回或更换该更新")),
            Err(e) if !e.retryable => return Err(e),
            Err(_) => {}
        }
    }
    Ok(cached_offers(state, platform)
        .await?
        .into_iter()
        .filter_map(|(device, offered)| (&offered == manifest).then_some(device))
        .collect())
}

async fn download_peer_payload(
    state: &AppState,
    group: &str,
    platform: Platform,
    manifest: &Manifest,
    mut from_admin: bool,
    mut members: Vec<DeviceId>,
    file: &mut File,
    start: u64,
) -> IpcResult<()> {
    for offset in (start..manifest.size).step_by(CHUNK) {
        let len = chunk_len(manifest, offset);
        let mut last_error = None;
        if from_admin {
            let request = if platform == Platform::LinuxAmd64 {
                ContentRequest::UpdateChunkFor {
                    platform: platform.id().into(),
                    digest: manifest.digest.clone(),
                    offset,
                }
            } else {
                ContentRequest::UpdateChunk {
                    digest: manifest.digest.clone(),
                    offset,
                }
            };
            match state
                .workgroup
                .request_content_in_group(group, request)
                .await
            {
                Ok(bytes) if bytes.len() == len => {
                    file.write_all(&bytes)
                        .map_err(|_| error("写入暂存文件失败"))?;
                    continue;
                }
                Ok(_) => last_error = Some(error("收到的更新内容长度有误")),
                Err(e) => last_error = Some(e.into()),
            }
            from_admin = false;
            members = matching_members(state, platform, manifest).await?;
        }
        loop {
            let Some(&peer) = members.first() else {
                return Err(last_error.unwrap_or_else(|| {
                    IpcError::new("ota", "更新来源已断开，重新下载会从已保存的分块继续", true)
                }));
            };
            if state
                .workgroup
                .local_content_peer()
                .map_err(IpcError::from)?
                .group_id
                != group
            {
                return Err(error("工作组已变更，请重新检查更新"));
            }
            let request = ContentRequest::UpdateCacheChunk {
                platform: platform.id().into(),
                digest: manifest.digest.clone(),
                offset,
            };
            match state
                .workgroup
                .request_update_from_peer(peer, request)
                .await
            {
                Ok(bytes) if bytes.len() == len => {
                    file.write_all(&bytes)
                        .map_err(|_| error("写入暂存文件失败"))?;
                    break;
                }
                Ok(_) => last_error = Some(error("收到的更新内容长度有误")),
                Err(e) => last_error = Some(e.into()),
            }
            members.remove(0);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn install_group_update(
    app: AppHandle,
    state: State<'_, AppState>,
    digest: String,
) -> IpcResult<()> {
    let _gate = state
        .updates
        .operation
        .try_lock()
        .map_err(|_| error("已有更新操作正在进行"))?;
    let platform = local_platform()?;
    let offered = newer_offer(&state, platform)
        .await?
        .map(|offer| offer.manifest)
        .filter(|m| m.digest == digest)
        .ok_or_else(|| error("更新已撤回或替换，请重新检查"))?;
    let path = state
        .updates
        .downloaded
        .lock()
        .unwrap()
        .as_ref()
        .filter(|(manifest, _)| manifest == &offered)
        .map(|(_, file)| file.to_path_buf())
        .ok_or_else(|| error("请先下载并校验安装包"))?;
    #[cfg(windows)]
    let mut verified = {
        use std::os::windows::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(&path)
    }
    .map_err(|_| error("无法锁定安装包，请重新下载"))?;
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    let mut verified = {
        let mut file = File::open(&path).map_err(|_| error("无法读取安装包，请重新下载"))?;
        let (cached, _) = Manifest::read(&mut file).map_err(|_| error("更新清单已变化"))?;
        if cached != offered {
            return Err(error("更新清单已变化，请重新下载"));
        }
        file
    };
    #[cfg(any(windows, all(target_os = "linux", target_arch = "x86_64")))]
    {
        if ota_package::hash(&mut verified).map_err(|_| error("读取安装包失败"))? != offered.digest
        {
            return Err(error("安装包已变化，请重新下载"));
        }
        #[cfg(feature = "acceptance")]
        if std::env::args().any(|a| a == "--acceptance") {
            return Err(error("验收模式已验证安装门控，不启动安装程序"));
        }
    }
    #[cfg(windows)]
    {
        let window = app.state::<crate::WorkspaceWindowState>();
        use std::sync::atomic::Ordering::SeqCst;
        window
            .closing
            .compare_exchange(false, true, SeqCst, SeqCst)
            .map_err(|_| error("程序正在退出"))?;
        if let Err(e) = state.shutdown().await {
            window.closing.store(false, SeqCst);
            return Err(e);
        }
        if std::process::Command::new(&path).spawn().is_err() {
            window.closing.store(false, SeqCst);
            if let Ok(_permit) = state.nas.member_permit().await { let _ = state.workgroup.start().await; }
            state.resume_workspace_sync();
            return Err(error("无法启动安装程序"));
        }
        let (_, mut file) = state.updates.downloaded.lock().unwrap().take().unwrap();
        // Preserve the file across app exit and keep the verified handle open through launch.
        file.disable_cleanup(true);
        drop(verified);
        app.exit(0);
        Ok(())
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        verified.rewind().map_err(|_| error("无法重新读取安装包"))?;
        let mut installer = crate::linux_ota_install::installer(verified).map_err(error)?;
        let window = app.state::<crate::WorkspaceWindowState>();
        use std::sync::atomic::Ordering::SeqCst;
        window
            .closing
            .compare_exchange(false, true, SeqCst, SeqCst)
            .map_err(|_| error("程序正在退出"))?;
        let result = async {
            state.shutdown().await?;
            let result = installer
                .output()
                .await
                .map_err(|_| error("无法启动系统更新授权"))?;
            match result.status.code() {
                Some(0) => Ok(()),
                Some(126) => Err(error("已取消系统更新授权，可以再次尝试")),
                Some(127) => Err(error("系统更新授权失败，请在 Ubuntu 桌面会话中重试")),
                _ => Err(error(format!(
                    "安装更新失败：{}",
                    String::from_utf8_lossy(&result.stderr).trim()
                ))),
            }
        }
        .await;
        if let Err(failure) = result {
            window.closing.store(false, SeqCst);
            if let Ok(_permit) = state.nas.member_permit().await { let _ = state.workgroup.start().await; }
            state.resume_workspace_sync();
            return Err(failure);
        }
        app.exit(0);
        Ok(())
    }
    #[cfg(not(any(windows, all(target_os = "linux", target_arch = "x86_64"))))]
    Err(error("当前平台不支持此安装程序"))
}

#[tauri::command]
pub fn open_update_publish_folder(state: State<'_, AppState>) -> IpcResult<()> {
    let status = state.workgroup.status().map_err(IpcError::from)?;
    if !status.is_admin || status.quarantined {
        return Err(error("仅管理员可查看发布目录"));
    }
    let path = state.updates.publish_dir();
    std::fs::create_dir_all(&path).map_err(|_| error("无法创建更新发布目录"))?;
    #[cfg(windows)]
    std::process::Command::new("explorer.exe")
        .arg(path)
        .spawn()
        .map_err(|_| error("无法打开发布目录"))?;
    #[cfg(target_os = "linux")]
    std::process::Command::new("/usr/bin/xdg-open")
        .arg(path)
        .spawn()
        .map_err(|_| error("无法打开发布目录"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nas::tests::{mock_server, workspace as open};
    use tm_identity::device_key::DeviceKey;

    fn future_release(platform: Platform, payload: &[u8]) -> Manifest {
        let mut manifest = Manifest {
            version: "100.1.0".into(),
            platform: platform.id().into(),
            size: payload.len() as u64,
            digest: ota_package::hash(payload).unwrap(),
            signature: vec![],
        };
        let key = DeviceKey::from_seed_bytes(&[81; 32]);
        manifest.signature = key.sign(&manifest.signing_bytes()).to_vec();
        manifest
    }

    #[tokio::test]
    async fn nas_ota_restarts_at_a_verified_release_block_after_interruption() {
        let temp = tempfile::tempdir().unwrap();
        let state = open(temp.path());
        state
            .workgroup
            .create("续传测试".into(), "管理员".into())
            .await
            .unwrap();
        let group = state.workgroup.status().unwrap().group_id.unwrap();
        let platform = Platform::LinuxAmd64;
        let payload = [vec![3; CHUNK], vec![6; 513]].concat();
        let manifest = future_release(platform, &payload);
        let mut bundle = Vec::new();
        let header = manifest.write(&mut bundle).unwrap() as usize;
        bundle.extend_from_slice(&payload);
        let (base, server) = mock_server(4, move |index, headers, _, stream| {
            let end = bundle.len() - 1;
            if index % 2 == 0 {
                let prefix = 4 + HEADER_LIMIT;
                assert!(headers.contains(&format!("range: bytes=0-{}", prefix - 1)));
                write!(stream, "HTTP/1.1 206 Partial Content\r\nContent-Length: {prefix}\r\nContent-Range: bytes 0-{}/{}\r\nConnection: close\r\n\r\n", prefix - 1, bundle.len()).unwrap();
                stream.write_all(&bundle[..prefix]).unwrap();
            } else if index == 1 {
                assert!(!headers.contains("range:"));
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    bundle.len()
                )
                .unwrap();
                stream.write_all(&bundle[..header + CHUNK + 3]).unwrap();
            } else {
                let start = header + CHUNK;
                assert!(headers.contains(&format!("range: bytes={start}-")));
                write!(stream, "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {start}-{end}/{}\r\nConnection: close\r\n\r\n", bundle.len() - start, bundle.len()).unwrap();
                stream.write_all(&bundle[start..]).unwrap();
            }
        });
        state.nas.configure_test(base, group.clone(), false);
        assert!(
            download_update(&state, platform, manifest.digest.clone())
                .await
                .is_err()
        );
        assert!(
            state
                .updates
                .shared_offer(&group, platform)
                .unwrap()
                .is_none()
        );
        let part = state
            .updates
            .shared_path(&group, platform)
            .unwrap()
            .with_extension("partial");
        assert!(std::fs::metadata(&part).unwrap().len() >= (header + CHUNK) as u64);
        assert_eq!(
            download_update(&state, platform, manifest.digest.clone())
                .await
                .unwrap(),
            manifest
        );
        assert!(!part.exists());
        assert_eq!(
            state.updates.shared_offer(&group, platform).unwrap(),
            Some(manifest.clone())
        );
        // A new Updates instance reloads and verifies the complete release from disk.
        let reopened = Updates::new(&state.updates.root);
        assert_eq!(
            reopened.shared_offer(&group, platform).unwrap(),
            Some(manifest.clone())
        );
        assert_eq!(
            reopened
                .shared_chunk(&group, platform, &manifest.digest, CHUNK as u64)
                .unwrap(),
            &payload[CHUNK..]
        );
        server.await.unwrap();
        state.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn cached_release_peer_serves_an_authenticated_member_with_admin_offline() {
        let temp = tempfile::tempdir().unwrap();
        let admin = open(&temp.path().join("admin"));
        let seed = open(&temp.path().join("seed"));
        let receiver = open(&temp.path().join("receiver"));
        let platform = Platform::LinuxAmd64;
        let payload = [vec![3; CHUNK], vec![9; 332]].concat();
        let manifest = future_release(platform, &payload);
        admin
            .workgroup
            .create("离线分发测试".into(), "管理员".into())
            .await
            .unwrap();
        let invite = admin.workgroup.invitation().await.unwrap();
        seed.workgroup
            .join_with_invitation(None, "分发成员".into(), invite.clone())
            .await
            .unwrap();
        receiver
            .workgroup
            .join_with_invitation(None, "下载成员".into(), invite)
            .await
            .unwrap();
        let group = seed.workgroup.status().unwrap().group_id.unwrap();
        let seed_id = seed.workgroup.local_content_peer().unwrap().device_id;
        tokio::time::timeout(Duration::from_secs(20), async {
            while !receiver
                .workgroup
                .status()
                .unwrap()
                .connected_peers
                .contains(&seed_id)
            {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .unwrap();
        let cache = seed.updates.shared_path(&group, platform).unwrap();
        std::fs::create_dir_all(cache.parent().unwrap()).unwrap();
        let mut file = File::create(&cache).unwrap();
        manifest.write(&mut file).unwrap();
        file.write_all(&payload).unwrap();
        drop(file);
        // An online administrator has not published this package.
        assert!(newer_offer(&receiver, platform).await.unwrap().is_none());
        assert!(matching_members(&receiver, platform, &manifest).await.is_err());
        admin.shutdown().await.unwrap();
        assert!(
            receiver
                .workgroup
                .request_update_from_peer(
                    seed_id,
                    ContentRequest::Workspace {
                        known_revision: None,
                    }
                )
                .await
                .is_err()
        );
        let offer = newer_offer(&receiver, platform).await.unwrap().unwrap();
        assert_eq!(offer.members, vec![seed_id]);
        assert_eq!(offer.manifest, manifest);
        assert_eq!(
            download_update(&receiver, platform, manifest.digest.clone())
                .await
                .unwrap(),
            manifest
        );
        assert_eq!(
            receiver
                .updates
                .shared_chunk(&group, platform, &manifest.digest, 0)
                .unwrap(),
            &payload[..CHUNK]
        );
        // A local replacement with a same-sized payload cannot be served as the signed release.
        let mut damaged = File::options().write(true).open(cache).unwrap();
        damaged.seek(SeekFrom::End(-1)).unwrap();
        damaged.write_all(&[0]).unwrap();
        drop(damaged);
        assert!(
            receiver
                .workgroup
                .request_update_from_peer(
                    seed_id,
                    ContentRequest::UpdateCacheChunk {
                        platform: platform.id().into(),
                        digest: manifest.digest.clone(),
                        offset: CHUNK as u64,
                    }
                )
                .await
                .is_err()
        );
        receiver.shutdown().await.unwrap();
        seed.shutdown().await.unwrap();
    }

    fn fixture(updates: &Updates, platform: Platform, payload: &[u8]) -> Manifest {
        let mut manifest = Manifest {
            // Published OTA fixtures must be stable even under a prerelease client.
            version: published_version().to_string(),
            platform: platform.id().into(),
            size: payload.len() as u64,
            digest: ota_package::hash(payload).unwrap(),
            signature: vec![],
        };
        let key = DeviceKey::from_seed_bytes(&[81; 32]);
        manifest.signature = key.sign(&manifest.signing_bytes()).to_vec();
        let path = updates.publish_dir().join(platform.release_file());
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut file = File::create(path).unwrap();
        manifest.write(&mut file).unwrap();
        file.write_all(payload).unwrap();
        manifest
    }

    #[tokio::test]
    async fn authenticated_update_requests_keep_windows_and_linux_slots_separate() {
        let temp = tempfile::tempdir().unwrap();
        let admin = open(&temp.path().join("admin"));
        let member = open(&temp.path().join("member"));
        let win_platform = Platform::legacy_windows();
        let linux_platform = Platform::LinuxAmd64;
        let windows = fixture(&admin.updates, win_platform, b"windows installer fixture");
        let linux = fixture(&admin.updates, linux_platform, b"debian installer fixture");
        assert!(
            windows
                .signing_bytes()
                .starts_with(if option_env!("TM_NAS_UPDATE_CHANNEL")==Some("beta") { b"teammanager/nsis-release/1/beta\n" } else { b"teammanager/nsis-release/1\n" })
        );
        assert!(linux.verify(publisher().unwrap(), win_platform).is_err());
        admin
            .workgroup
            .create("OTA 测试".into(), "管理员".into())
            .await
            .unwrap();
        member
            .workgroup
            .join_with_invitation(
                None,
                "测试成员".into(),
                admin.workgroup.invitation().await.unwrap(),
            )
            .await
            .unwrap();
        let win_offer: Option<Manifest> =
            group_content::request(&member, ContentRequest::UpdateOffer)
                .await
                .unwrap();
        assert_eq!(win_offer, Some(windows.clone()));
        let deb_offer: Option<Manifest> = group_content::request(
            &member,
            ContentRequest::UpdateOfferFor {
                platform: linux_platform.id().into(),
            },
        )
        .await
        .unwrap();
        assert_eq!(deb_offer, Some(linux.clone()));
        let bytes = member
            .workgroup
            .request_content(ContentRequest::UpdateChunkFor {
                platform: linux_platform.id().into(),
                digest: linux.digest.clone(),
                offset: 0,
            })
            .await
            .unwrap();
        assert_eq!(bytes, b"debian installer fixture");
        let bytes = member
            .workgroup
            .request_content(ContentRequest::UpdateChunk {
                digest: windows.digest,
                offset: 0,
            })
            .await
            .unwrap();
        assert_eq!(bytes, b"windows installer fixture");
        assert!(admin.updates.chunk(win_platform, &linux.digest, 0).is_err());
        assert!(
            newer_offer(&member, linux_platform)
                .await
                .unwrap()
                .is_none()
        );
        member.shutdown().await.unwrap();
        admin.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn nas_ota_checks_range_and_stages_only_a_signed_intact_payload() {
        let temp = tempfile::tempdir().unwrap();
        let state = open(temp.path());
        state
            .workgroup
            .create("NAS OTA".into(), "管理员".into())
            .await
            .unwrap();
        let group_id = state.workgroup.status().unwrap().group_id.unwrap();
        let payload = vec![0xab; 17_000];
        let platform = Platform::LinuxAmd64;
        let mut manifest = Manifest {
            version: "100.1.0".into(),
            platform: platform.id().into(),
            size: payload.len() as u64,
            digest: ota_package::hash(payload.as_slice()).unwrap(),
            signature: vec![],
        };
        let key = DeviceKey::from_seed_bytes(&[81; 32]);
        manifest.signature = key.sign(&manifest.signing_bytes()).to_vec();
        let mut bundle = Vec::new();
        manifest.write(&mut bundle).unwrap();
        bundle.extend_from_slice(&payload);
        let expected_bundle = bundle.clone();
        let (base, server) = mock_server(5, move |index, headers, _, stream| {
            assert!(headers.starts_with(if option_env!("TM_NAS_UPDATE_CHANNEL")==Some("beta") {"GET /tm/updates/beta/linux-x86_64/release.tmupdate "}else{"GET /tm/updates/linux-x86_64/release.tmupdate "}));
            if [0, 1, 3].contains(&index) {
                let prefix = 4 + HEADER_LIMIT;
                assert!(headers.contains(&format!("range: bytes=0-{}", prefix - 1)));
                write!(stream, "HTTP/1.1 206 Partial Content\r\nContent-Length: {prefix}\r\nContent-Range: bytes 0-{}/{}\r\nConnection: close\r\n\r\n", prefix - 1, bundle.len()).unwrap();
                stream.write_all(&bundle[..prefix]).unwrap();
            } else {
                assert!(!headers.contains("range:"));
                if index == 4 {
                    *bundle.last_mut().unwrap() ^= 1;
                }
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    bundle.len()
                )
                .unwrap();
                stream.write_all(&bundle).unwrap();
            }
        });
        state.nas.configure_test(base, group_id, false);
        let offered = newer_offer(&state, platform).await.unwrap().unwrap();
        assert!(offered.nas.is_some());
        assert_eq!(offered.manifest, manifest);
        assert_eq!(
            download_update(&state, platform, manifest.digest.clone())
                .await
                .unwrap(),
            manifest
        );
        {
            let downloaded = state.updates.downloaded.lock().unwrap();
            let (_, staged) = downloaded.as_ref().unwrap();
            assert_eq!(std::fs::read(staged).unwrap(), expected_bundle);
        }
        let tampered = download_update(&state, platform, manifest.digest.clone())
            .await
            .unwrap_err();
        assert_eq!(tampered.message, "安装包内容校验失败");
        server.await.unwrap();
        state.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn nas_ota_falls_back_to_peer_when_missing_or_interrupted() {
        use tm_workgroup::{ContentPeer, ContentService};

        struct PeerRelease(Manifest, Vec<u8>);
        impl ContentService for PeerRelease {
            fn handle(
                &self,
                _: ContentPeer,
                request: ContentRequest,
            ) -> tm_workgroup::Result<Vec<u8>> {
                match request {
                    ContentRequest::UpdateOfferFor { platform } if platform == self.0.platform => {
                        group_content::encode(Ok(Some(&self.0)))
                    }
                    ContentRequest::UpdateChunkFor {
                        platform,
                        digest,
                        offset,
                    } if platform == self.0.platform && digest == self.0.digest && offset == 0 => {
                        Ok(self.1.clone())
                    }
                    _ => Err(WorkgroupError::Invalid("unexpected test request".into())),
                }
            }
        }

        let temp = tempfile::tempdir().unwrap();
        let state = open(temp.path());
        state
            .workgroup
            .create("NAS OTA".into(), "管理员".into())
            .await
            .unwrap();
        let group_id = state.workgroup.status().unwrap().group_id.unwrap();
        let payload = vec![0xac; 12_000];
        let platform = Platform::LinuxAmd64;
        let mut manifest = Manifest {
            version: "100.1.0".into(),
            platform: platform.id().into(),
            size: payload.len() as u64,
            digest: ota_package::hash(payload.as_slice()).unwrap(),
            signature: vec![],
        };
        let key = DeviceKey::from_seed_bytes(&[81; 32]);
        manifest.signature = key.sign(&manifest.signing_bytes()).to_vec();
        state
            .workgroup
            .set_content_service(std::sync::Arc::new(PeerRelease(
                manifest.clone(),
                payload.clone(),
            )));
        let mut bundle = Vec::new();
        manifest.write(&mut bundle).unwrap();
        bundle.extend_from_slice(&payload);
        let expected = bundle.clone();
        let (base, server) = mock_server(3, move |index, headers, _, stream| {
            assert!(headers.starts_with(if option_env!("TM_NAS_UPDATE_CHANNEL")==Some("beta") {"GET /tm/updates/beta/linux-x86_64/release.tmupdate "}else{"GET /tm/updates/linux-x86_64/release.tmupdate "}));
            let prefix = 4 + HEADER_LIMIT;
            match index {
                0 => stream
                    .write_all(
                        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    )
                    .unwrap(),
                1 => {
                    write!(stream, "HTTP/1.1 206 Partial Content\r\nContent-Length: {prefix}\r\nContent-Range: bytes 0-{}/{}\r\nConnection: close\r\n\r\n", prefix - 1, bundle.len()).unwrap();
                    stream.write_all(&bundle[..prefix]).unwrap();
                }
                _ => {
                    write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        bundle.len()
                    )
                    .unwrap();
                    stream.write_all(&bundle[..prefix]).unwrap();
                }
            }
        });

        state.nas.configure_test(base, group_id, false);
        let peer = newer_offer(&state, platform).await.unwrap().unwrap();
        assert!(peer.nas.is_none());
        assert_eq!(peer.manifest, manifest);
        let downloaded = download_update(&state, platform, manifest.digest.clone())
            .await
            .unwrap();
        assert_eq!(downloaded, manifest);
        {
            let downloaded = state.updates.downloaded.lock().unwrap();
            let (_, staged) = downloaded.as_ref().unwrap();
            assert_eq!(std::fs::read(staged).unwrap(), expected);
        }
        server.await.unwrap();
        state.shutdown().await.unwrap();
    }
}
