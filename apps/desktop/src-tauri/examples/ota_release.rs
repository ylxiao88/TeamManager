//! Local release tool. The signing key is separate from workgroup device credentials.
#[allow(dead_code)]
#[path = "../src/ota_package.rs"]
mod ota_package;

use ota_package::{HEADER_LIMIT, INSTALLED_VERSION, MAX_INSTALLER, Manifest, Platform, hash};
use std::{
    error::Error,
    io::{self, Read, Seek},
    path::{Path, PathBuf},
    process::Command,
};
use tm_identity::{
    device_key::DeviceKey,
    store::{KeyringKeyProvider, SecretKeyProvider},
};

fn signing_key() -> KeyringKeyProvider {
    KeyringKeyProvider::new("TeamManager Release", "ota-publisher-v1")
}

fn publisher() -> Result<tm_core::device::DeviceId, Box<dyn Error>> {
    let pin = option_env!("TM_OTA_PUBLIC_KEY").ok_or("请先使用发布公钥构建签名工具")?;
    Ok(tm_core::device::DeviceId::parse(pin)?)
}

fn check_installer(input: &Path, inspected: &Path) -> Result<Platform, Box<dyn Error>> {
    if input.extension().is_some_and(|ext| ext == "deb") {
        if input.file_name() != Some(format!("TeamManager_{INSTALLED_VERSION}_amd64.deb").as_ref())
        {
            return Err("请使用同版本的 TeamManager Ubuntu amd64 安装包".into());
        }
        check_deb(inspected)?;
        return Ok(Platform::LinuxAmd64);
    }
    let platform = Platform::local().ok_or("不支持此 Windows 目标架构")?;
    let target = match platform {
        Platform::WindowsX64 => "x64",
        Platform::WindowsX86 => "x86",
        Platform::WindowsArm64 => "arm64",
        _ => return Err("不支持此 Windows 目标架构".into()),
    };
    let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json"))?;
    let product = config["productName"].as_str().ok_or("缺少软件名称")?;
    let name = format!("{product}_{INSTALLED_VERSION}_{target}-setup.exe");
    if input.file_name() != Some(name.as_ref())
        || input.parent().and_then(Path::file_name) != Some("nsis".as_ref())
    {
        return Err("请使用同版本、同架构的 Tauri NSIS 构建产物".into());
    }
    let file_version = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", "$v=[System.Diagnostics.FileVersionInfo]::GetVersionInfo($env:TM_OTA_INSTALLER_PATH); if ($v.ProductName -cne $env:TM_OTA_PRODUCT_NAME) { exit 2 }; $v.ProductVersion"])
        .env("TM_OTA_INSTALLER_PATH", input)
        .env("TM_OTA_PRODUCT_NAME", product)
        .output()?;
    let version = String::from_utf8(file_version.stdout)?;
    if !file_version.status.success()
        || (version.trim() != INSTALLED_VERSION
            && version.trim() != format!("{INSTALLED_VERSION}.0"))
    {
        return Err("安装程序内置版本与发布版本不一致".into());
    }
    Ok(platform)
}

fn check_deb(input: &Path) -> Result<(), Box<dyn Error>> {
    #[cfg(windows)]
    let valid = {
        use std::process::Stdio;
        let tar = PathBuf::from(std::env::var_os("SystemRoot").ok_or("找不到 Windows 系统工具")?)
            .join("System32/tar.exe");
        let mut archive = Command::new(&tar)
            .args(["-xOf"])
            .arg(input)
            .arg("control.tar.gz")
            .stdout(Stdio::piped())
            .spawn()?;
        let control = Command::new(&tar)
            .args(["-xzOf", "-", "./control"])
            .stdin(archive.stdout.take().ok_or("无法读取 Ubuntu 控制档案")?)
            .output();
        let archive_ok = archive.wait()?.success();
        let control = control?;
        let fields = String::from_utf8(control.stdout)?;
        archive_ok
            && control.status.success()
            && [
                "Package: team-manager",
                "Architecture: amd64",
                &format!("Version: {INSTALLED_VERSION}"),
            ]
            .iter()
            .all(|value| fields.lines().any(|line| line == *value))
    };
    #[cfg(not(windows))]
    let valid = {
        let metadata = Command::new("/usr/bin/dpkg-deb")
            .args([
                "--show",
                "--showformat=${Package}\\n${Architecture}\\n${Version}\\n",
            ])
            .arg(input)
            .output()?;
        metadata.status.success()
            && metadata.stdout == format!("team-manager\namd64\n{INSTALLED_VERSION}\n").as_bytes()
    };
    if !valid {
        return Err("Ubuntu 安装包的名称、架构或版本不符合发布要求".into());
    }
    Ok(())
}

fn package(key: &DeviceKey, input: &Path, output: &Path) -> Result<(), Box<dyn Error>> {
    if publisher()? != key.device_id() {
        return Err("发布密钥与构建时固定的公钥不一致".into());
    }
    let input = input.canonicalize()?;
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(1);
    }
    let mut installer = options.open(&input)?;
    let size = installer.metadata()?.len();
    if size == 0 || size > MAX_INSTALLER {
        return Err("安装包大小无效".into());
    }
    #[cfg(not(windows))]
    let inspected = {
        let mut copy = tempfile::NamedTempFile::new()?;
        if io::copy(&mut installer.take(size + 1), &mut copy)? != size {
            return Err("读取时安装包大小已变化".into());
        }
        installer = copy.reopen()?;
        copy
    };
    #[cfg(not(windows))]
    let platform = check_installer(&input, inspected.path())?;
    #[cfg(windows)]
    let platform = check_installer(&input, &input)?;
    let digest = hash(&mut installer)?;
    installer.rewind()?;
    let mut manifest = Manifest {
        version: INSTALLED_VERSION.into(),
        platform: platform.id().into(),
        size,
        digest,
        signature: Vec::new(),
    };
    manifest.signature = key.sign(&manifest.signing_bytes()).to_vec();
    manifest.verify(key.device_id(), platform)?;
    let mut prepared = tempfile::NamedTempFile::new_in(
        output
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new(".")),
    )?;
    manifest.write(&mut prepared)?;
    io::copy(&mut installer, &mut prepared)?;
    prepared.as_file_mut().rewind()?;
    let (check, _) = Manifest::read(&mut prepared)?;
    if check != manifest || hash(&mut prepared)? != manifest.digest {
        return Err("签名包生成校验失败".into());
    }
    prepared.as_file().sync_all()?;
    prepared.persist_noclobber(output)?;
    println!("{}", output.display());
    Ok(())
}

fn publish(input: &Path, directory: &Path) -> Result<PathBuf, Box<dyn Error>> {
    let publisher = publisher()?;
    let mut input = std::fs::File::open(input)?;
    let (candidate, _) = Manifest::read(&mut input)?;
    let platform = Platform::parse(&candidate.platform).ok_or("不支持的更新平台")?;
    candidate.verify(publisher, platform)?;
    input.rewind()?;
    let output = directory.join(platform.release_file());
    let destination = output.parent().ok_or("发布目录无效")?;
    // Validate the staged bytes before atomically replacing the file read by workgroup members.
    std::fs::create_dir_all(destination)?;
    let mut prepared = tempfile::NamedTempFile::new_in(destination)?;
    io::copy(
        &mut input.take(4 + HEADER_LIMIT as u64 + MAX_INSTALLER + 1),
        &mut prepared,
    )?;
    prepared.as_file_mut().rewind()?;
    let (manifest, offset) = Manifest::read(&mut prepared)?;
    let version = manifest.verify(publisher, platform)?;
    if manifest.version != INSTALLED_VERSION
        || prepared.as_file().metadata()?.len() != offset + manifest.size
        || hash(&mut prepared)? != manifest.digest
    {
        return Err("发布包版本、长度或摘要不匹配".into());
    }
    if let Ok(file) = std::fs::File::open(&output)
        && let Ok((previous, _)) = Manifest::read(file)
        && let Ok(previous_version) = previous.verify(publisher, platform)
        && (previous_version > version || (previous_version == version && previous != manifest))
    {
        return Err("发布目录已有更新版本或同版本的另一份签名包".into());
    }
    prepared.as_file().sync_all()?;
    prepared.persist(&output)?;
    Ok(output)
}

fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    match args.as_slice() {
        [command] if command == "init-publisher" => {
            println!("{}", signing_key().load_or_create()?.device_id())
        }
        [command] if command == "public-key" => println!(
            "{}",
            signing_key()
                .load()?
                .ok_or("请先初始化发布密钥")?
                .device_id()
        ),
        [command, input, output] if command == "sign" => {
            let key = signing_key().load()?.ok_or("请先初始化发布密钥")?;
            let input = PathBuf::from(input);
            package(&key, &input, &PathBuf::from(output))?;
        }
        [command, input, directory] if command == "publish" => {
            println!(
                "{}",
                publish(Path::new(input), Path::new(directory))?.display()
            );
        }
        _ => {
            return Err(
                "用法：init-publisher | public-key | sign <NSIS 或 Ubuntu 安装包> <release.tmupdate> | publish <release.tmupdate> <发布目录>".into(),
            );
        }
    }
    Ok(())
}
