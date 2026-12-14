//! Issue a group-specific archive permit using the installed administrator key.
use std::error::Error;
use tm_core::{device::DeviceId, ids::ProjectId};
use tm_identity::store::{KeyringKeyProvider, SecretKeyProvider};

fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let [group, expected_admin, archive_signer] = args.as_slice() else {
        return Err("usage: workspace_archive_permit GROUP ADMIN_DEVICE ARCHIVE_DEVICE".into());
    };
    if ProjectId::parse(group)?.to_string() != *group {
        return Err("use a canonical workgroup UUID".into());
    }
    let expected_admin = DeviceId::parse(expected_admin)?;
    let signer = DeviceId::parse(archive_signer)?;
    if expected_admin == signer {
        return Err("use a separate archive identity".into());
    }
    let admin = KeyringKeyProvider::team_manager_default()
        .load()?
        .ok_or("administrator device identity is missing")?;
    if admin.device_id() != expected_admin {
        return Err(
            "the installed device identity does not match the expected administrator".into(),
        );
    }
    let message = format!("teammanager/workspace-archive-permit/1\0{group}\0{signer}");
    let signature = admin.sign(message.as_bytes()).to_vec();
    let permit = serde_json::json!({ "group": group, "signer": signer, "signature": signature });
    println!("{permit}");
    Ok(())
}
