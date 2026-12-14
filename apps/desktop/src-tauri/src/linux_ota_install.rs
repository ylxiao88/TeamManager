use crate::ota_package::{
    self, HEADER_LIMIT, INSTALLED_VERSION, MAX_INSTALLER, Manifest, Platform,
};
use semver::Version;
use std::{
    fs::{self, File},
    io::{self, Read, Seek},
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::Path,
    process::{Command, Stdio},
};

const APP: &str = "/usr/bin/tm-desktop";
const MODE: &str = "--install-signed-deb";
const PACKAGE: &str = "team-manager";

fn installed_executable() -> Result<(), &'static str> {
    let path = Path::new(APP)
        .canonicalize()
        .map_err(|_| "请先通过 Ubuntu 安装包安装客户端")?;
    let running = std::env::current_exe()
        .and_then(|p| p.canonicalize())
        .map_err(|_| "无法确认客户端安装位置")?;
    let metadata = fs::metadata(APP).map_err(|_| "无法确认客户端安装位置")?;
    if path != Path::new(APP)
        || running != path
        || !metadata.is_file()
        || metadata.uid() != 0
        || metadata.mode() & 0o022 != 0
    {
        return Err("工作组更新需要由系统安装的 TeamManager 客户端");
    }
    Ok(())
}

pub fn installer(package: File) -> Result<tokio::process::Command, &'static str> {
    installed_executable()?;
    if !Path::new("/usr/bin/pkexec").is_file() {
        return Err("系统缺少 pkexec，请通过 Ubuntu 安装包修复安装");
    }
    let mut command = tokio::process::Command::new("/usr/bin/pkexec");
    command
        .args(["--disable-internal-agent", APP, MODE])
        .stdin(Stdio::from(package));
    Ok(command)
}

pub fn run_if_requested() {
    let mut args = std::env::args_os().skip(1);
    if args.next().is_some_and(|arg| arg == MODE) {
        let result = if args.next().is_none() {
            install()
        } else {
            Err("无效的安装参数")
        };
        if let Err(message) = result {
            eprintln!("{message}");
            std::process::exit(1);
        }
        std::process::exit(0);
    }
}

fn system_command(path: &str) -> Command {
    let mut command = Command::new(path);
    command
        .env_clear()
        .env("PATH", "/usr/sbin:/usr/bin:/sbin:/bin")
        .env("LANG", "C")
        .env("DEBIAN_FRONTEND", "noninteractive")
        .current_dir("/")
        .stdin(Stdio::null());
    command
}

fn installed_version() -> Result<Version, &'static str> {
    let result = system_command("/usr/bin/dpkg-query")
        .args([
            "-W",
            "-f=${Status}\\n${Architecture}\\n${Version}\\n",
            PACKAGE,
        ])
        .output()
        .map_err(|_| "无法读取已安装版本")?;
    let fields = std::str::from_utf8(&result.stdout).map_err(|_| "已安装版本格式无效")?;
    let mut lines = fields.lines();
    if !result.status.success()
        || lines.next() != Some("install ok installed")
        || lines.next() != Some("amd64")
    {
        return Err("请先用 Ubuntu 软件包管理器修复或安装 TeamManager，再重新打开客户端");
    }
    Version::parse(lines.next().ok_or("已安装版本格式无效")?).map_err(|_| "已安装版本格式无效")
}

fn install() -> Result<(), &'static str> {
    unsafe extern "C" {
        fn geteuid() -> u32;
    }
    // SAFETY: geteuid takes no arguments and only reads the current process identity.
    if unsafe { geteuid() } != 0 {
        return Err("系统更新需要管理员授权");
    }
    installed_executable()?;
    let input = "/proc/self/fd/0";
    let info = fs::metadata(input).map_err(|_| "无法读取更新数据")?;
    if !info.is_file() || info.len() > MAX_INSTALLER + HEADER_LIMIT as u64 + 4 {
        return Err("安装输入必须是有效的签名包文件");
    }
    let mut signed = File::open(input).map_err(|_| "无法读取更新数据")?;
    let (manifest, header) = Manifest::read(&mut signed).map_err(|_| "更新清单无效")?;
    let publisher = crate::ota::production_publisher().ok_or("客户端未配置发布公钥")?;
    let target = manifest.verify(publisher, Platform::LinuxAmd64)?;
    let current = installed_version()?;
    if current.to_string() != INSTALLED_VERSION || target <= current {
        return Err("安装包必须高于当前已安装版本");
    }
    if info.len() != header + manifest.size {
        return Err("更新包长度与发布清单不一致");
    }
    let staging = tempfile::Builder::new()
        .prefix("teammanager-ota-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in("/var/tmp")
        .map_err(|_| "无法创建系统安装暂存目录")?;
    let path = staging.path().join("team-manager.deb");
    let mut package = File::create_new(&path).map_err(|_| "无法暂存系统安装包")?;
    if io::copy(&mut signed.take(manifest.size + 1), &mut package)
        .map_err(|_| "无法暂存系统安装包")?
        != manifest.size
    {
        return Err("更新包长度与发布清单不一致");
    }
    drop(package);
    let mut package = File::open(&path).map_err(|_| "无法读取暂存安装包")?;
    package.rewind().map_err(|_| "无法读取暂存安装包")?;
    if ota_package::hash(package).map_err(|_| "无法读取暂存安装包")? != manifest.digest {
        return Err("安装包内容校验失败");
    }
    let fields = system_command("/usr/bin/dpkg-deb")
        .args([
            "--show",
            "--showformat=${Package}\\n${Architecture}\\n${Version}\\n",
        ])
        .arg(&path)
        .output()
        .map_err(|_| "无法检查 Ubuntu 安装包")?;
    let expected = format!("{PACKAGE}\namd64\n{}\n", manifest.version);
    if !fields.status.success() || fields.stdout != expected.as_bytes() {
        return Err("Ubuntu 安装包的名称、架构或版本与发布清单不匹配");
    }
    let result = system_command("/usr/bin/dpkg")
        .args([
            "--refuse-downgrade",
            "--skip-same-version",
            "--install",
            "--",
        ])
        .arg(&path)
        .status()
        .map_err(|_| "无法启动系统包管理器")?;
    if !result.success() || installed_version()? != target {
        return Err("系统包管理器未完成更新，请使用 Ubuntu 软件包管理器检查依赖和安装状态");
    }
    Ok(())
}
