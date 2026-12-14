pub fn local() -> Option<&'static str> {
    match std::env::consts::OS {
        "windows" => Some("Windows"),
        "linux" => {
            let release = std::fs::read_to_string("/etc/os-release").or_else(|error| {
                if error.kind() == std::io::ErrorKind::NotFound {
                    std::fs::read_to_string("/usr/lib/os-release")
                } else {
                    Err(error)
                }
            });
            Some(linux_name(&release.unwrap_or_default()))
        }
        _ => None,
    }
}

fn linux_name(release: &str) -> &'static str {
    let distribution = release
        .lines()
        .filter_map(|line| line.trim().strip_prefix("ID="))
        .last();
    match distribution.map(str::trim) {
        Some("ubuntu" | "\"ubuntu\"" | "'ubuntu'") => "Ubuntu",
        _ => "Linux",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linux_name_uses_distribution_id_and_defaults_to_linux() {
        assert_eq!(linux_name("ID=\"ubuntu\"\nVERSION_ID=24.04"), "Ubuntu");
        assert_eq!(linux_name("ID=debian\nID_LIKE=ubuntu"), "Linux");
        assert_eq!(linux_name(""), "Linux");
    }
}
