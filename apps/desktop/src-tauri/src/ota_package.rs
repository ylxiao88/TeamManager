use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::{self, Read};
use tm_core::device::DeviceId;
use tm_identity::device_key::DeviceKey;

pub const MAX_INSTALLER: u64 = 100 * 1024 * 1024;
pub const HEADER_LIMIT: usize = 8192;
pub const CHUNK: usize = 1024 * 1024;
pub const INSTALLED_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Platform {
    WindowsX86,
    WindowsX64,
    WindowsArm64,
    LinuxAmd64,
}

impl Platform {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "windows-x86" => Some(Self::WindowsX86),
            "windows-x86_64" => Some(Self::WindowsX64),
            "windows-aarch64" => Some(Self::WindowsArm64),
            "linux-x86_64" => Some(Self::LinuxAmd64),
            _ => None,
        }
    }

    pub fn local() -> Option<Self> {
        Self::parse(&format!(
            "{}-{}",
            std::env::consts::OS,
            std::env::consts::ARCH
        ))
    }

    pub fn legacy_windows() -> Self {
        match Self::local() {
            Some(Self::WindowsX86) => Self::WindowsX86,
            Some(Self::WindowsArm64) => Self::WindowsArm64,
            _ => Self::WindowsX64,
        }
    }

    pub fn id(self) -> &'static str {
        match self {
            Self::WindowsX86 => "windows-x86",
            Self::WindowsX64 => "windows-x86_64",
            Self::WindowsArm64 => "windows-aarch64",
            Self::LinuxAmd64 => "linux-x86_64",
        }
    }

    pub fn release_file(self) -> &'static str {
        match self {
            Self::LinuxAmd64 => "linux-x86_64/release.tmupdate",
            _ => "release.tmupdate",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    pub version: String,
    pub platform: String,
    pub size: u64,
    pub digest: String,
    pub signature: Vec<u8>,
}

impl Manifest {
    pub fn signing_bytes(&self) -> Vec<u8> {
        let domain = if self.platform == Platform::LinuxAmd64.id() {
            "teammanager/deb-release/1"
        } else {
            "teammanager/nsis-release/1"
        };
        let suffix=if option_env!("TM_NAS_UPDATE_CHANNEL")==Some("beta"){"/beta"}else{""};
        format!(
            "{domain}{suffix}\n{}\n{}\n{}\n{}",
            self.version, self.platform, self.size, self.digest
        )
        .into_bytes()
    }

    pub fn verify(&self, publisher: DeviceId, platform: Platform) -> Result<Version, &'static str> {
        let version = Version::parse(&self.version).map_err(|_| "发布版本格式无效")?;
        if self.version.len() > 64
            || !version.pre.is_empty()
            || !version.build.is_empty()
            || self.platform != platform.id()
            || self.size == 0
            || self.size > MAX_INSTALLER
            || self.digest.len() != 64
            || !self
                .digest
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err("安装包版本、平台或大小不符合发布要求");
        }
        let signature = self
            .signature
            .as_slice()
            .try_into()
            .map_err(|_| "发布签名格式无效")?;
        DeviceKey::verify(publisher.as_bytes(), &self.signing_bytes(), signature)
            .map_err(|_| "安装包发布签名无效")?;
        Ok(version)
    }

    pub fn read(mut reader: impl Read) -> io::Result<(Self, u64)> {
        let mut length = [0; 4];
        reader.read_exact(&mut length)?;
        let size = u32::from_be_bytes(length) as usize;
        if size > HEADER_LIMIT {
            return Err(io::Error::other("发布清单过大"));
        }
        let mut bytes = vec![0; size];
        reader.read_exact(&mut bytes)?;
        let manifest = serde_json::from_slice(&bytes)?;
        Ok((manifest, (4 + size) as u64))
    }

    pub fn write(&self, mut writer: impl io::Write) -> io::Result<u64> {
        let manifest = serde_json::to_vec(self)?;
        if manifest.len() > HEADER_LIMIT {
            return Err(io::Error::other("发布清单过大"));
        }
        writer.write_all(&(manifest.len() as u32).to_be_bytes())?;
        writer.write_all(&manifest)?;
        Ok(4 + manifest.len() as u64)
    }
}

pub fn hash(mut reader: impl Read) -> io::Result<String> {
    let mut hash = Sha256::new();
    io::copy(&mut reader, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()))
}
