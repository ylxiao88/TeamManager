use super::*;
use tm_workgroup::NasProfile;

impl Nas {
    pub(crate) fn refresh_profile(&self, state: &AppState) -> IpcResult<()> {
        let Ok(_guard) = self.operation.try_lock() else {
            return Ok(());
        };
        let result = self.refresh_profile_locked(state);
        self.runtime.lock().unwrap().profile_pending = result.is_err();
        result
    }

    pub(super) fn refresh_profile_locked(&self, state: &AppState) -> IpcResult<()> {
        let Ok(roster) = state.workgroup.sync_roster() else {
            return Ok(());
        };
        let group = roster.roster.group_id;
        let (settings, managed, announced) = {
            let rt = self.runtime.lock().unwrap();
            if rt.settings_error.is_some() {
                return Ok(());
            }
            (rt.settings.clone(), rt.managed_revision, rt.announced)
        };
        if roster.roster.admin == self.device {
            if announced {
                return Ok(());
            }
            let profile = match settings.as_deref() {
                Some(s) if s.group_id != group => return Ok(()),
                Some(s) if s.workspace_sync && s.tunnel.is_some() => Some(self.public_settings(s)?),
                None if !self.disabled_path().is_file() => return Ok(()),
                _ => None,
            };
            state
                .workgroup
                .publish_nas_profile(profile)
                .map_err(IpcError::from)?;
            self.runtime.lock().unwrap().announced = true;
            return Ok(());
        }
        // A locally saved account and an explicit opt-out both outrank automatic settings.
        if settings.is_some() && managed.is_none()
            || self.disabled_path().try_exists().unwrap_or(true)
        {
            return Ok(());
        }
        let Some((revision, profile)) = state.workgroup.nas_profile().map_err(IpcError::from)?
        else {
            return Ok(());
        };
        if managed == Some(revision) {
            return Ok(());
        }
        let Some(p) = profile else {
            if managed.is_some() {
                self.apply_settings(None, false);
            }
            return Ok(());
        };
        if p.service == self.device {
            return Err(error("NAS 节点不能是本机", false));
        }
        let target = Settings {
            endpoint: "https://127.0.0.1:18766/".into(),
            username: self.device.to_string(),
            password: Zeroizing::new(String::new()),
            group_id: group,
            backup: false,
            workspace_sync: true,
            ca_sha256: Some(self.store_ca(p.ca.as_bytes())?),
            tunnel: Some(TunnelSettings {
                device_id: p.service,
                addresses: p.addresses,
            }),
        };
        target.validate_target()?;
        self.apply_settings(Some(target), false);
        self.runtime.lock().unwrap().managed_revision = Some(revision);
        Ok(())
    }

    pub(super) fn public_settings(&self, settings: &Settings) -> IpcResult<NasProfile> {
        let invalid = || error("无法下发 NAS 服务配置，请检查隧道和公共 CA 证书", false);
        if endpoint(&settings.endpoint)?.path() != "/" {
            return Err(error(
                "自动下发仅支持 NAS 隧道根路径，请移除地址中的路径前缀",
                false,
            ));
        }
        let tunnel = settings.tunnel.as_ref().ok_or_else(invalid)?;
        let digest = settings.ca_sha256.as_ref().ok_or_else(invalid)?;
        let mut pem = Vec::new();
        File::open(ca_path(&self.root, digest)?)
            .and_then(|f| f.take(MAX_CA_FILE as u64 + 1).read_to_end(&mut pem))
            .map_err(|_| invalid())?;
        if ota_package::hash(pem.as_slice()).ok().as_ref() != Some(digest) {
            return Err(invalid());
        }
        parse_ca(&pem)?;
        Ok(NasProfile {
            service: tunnel.device_id,
            addresses: tunnel.addresses.clone(),
            ca: String::from_utf8(pem).map_err(|_| invalid())?,
        })
    }
}

#[cfg(test)]
#[tokio::test]
async fn signed_profile_join_update_and_withdraw() {
    use super::tests::workspace;
    const CA: &str = "-----BEGIN CERTIFICATE-----
MIIBSDCB76ADAgECAghUuntD7Pu4tjAKBggqhkjOPQQDAjAgMR4wHAYDVQQDExVU
ZWFtTWFuYWdlciBUZXN0IE9ubHkwHhcNMjYxMjIwMDI1NTM5WhcNMzYxMjIxMDI1
NTM5WjAgMR4wHAYDVQQDExVUZWFtTWFuYWdlciBUZXN0IE9ubHkwWTATBgcqhkjO
PQIBBggqhkjOPQMBBwNCAARBLdLQ5dHxG1kk73TJUSDQnqMeQ7kLK1OmTFWUVFf0
Y5T0shszZoRvw9q8A28g4iB2oAirOHp/5wzRNPILZazFoxMwETAPBgNVHRMBAf8E
BTADAQH/MAoGCCqGSM49BAMCA0gAMEUCIAblAVUZSCy7s04qDGrPLX+ABLkCfKqE
kmwo9q1c5kfpAiEA/NO3xT+kwUb7Ul/V5qgcrqCnpFL/ZoA0bCGnGT7BFUA=
-----END CERTIFICATE-----";
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let admin = workspace(a.path());
    let member = workspace(b.path());
    admin
        .workgroup
        .create("test".into(), "admin".into())
        .await
        .unwrap();
    let service = tm_identity::device_key::DeviceKey::from_seed_bytes(&[23; 32]).device_id();
    let configure = |port: u16| {
        admin.nas.apply_settings(
            Some(Settings {
                endpoint: "https://127.0.0.1:18766/".into(),
                username: "admin-test".into(),
                password: Zeroizing::new("never-share".into()),
                group_id: admin.workgroup.sync_roster().unwrap().roster.group_id,
                backup: true,
                workspace_sync: true,
                ca_sha256: Some(admin.nas.store_ca(CA.as_bytes()).unwrap()),
                tunnel: Some(TunnelSettings {
                    device_id: service,
                    addresses: vec![([127, 0, 0, 1], port).into()],
                }),
            }),
            false,
        );
        admin.nas.refresh_profile(&admin).unwrap();
    };
    configure(18761);
    member
        .workgroup
        .join_with_invitation(
            None,
            "tester".into(),
            admin.workgroup.invitation().await.unwrap(),
        )
        .await
        .unwrap();
    assert!(member.workgroup.publish_nas_profile(None).is_err());
    member.nas.refresh_profile(&member).unwrap();
    let auto = member.nas.settings().unwrap();
    assert!(
        !auto.backup && auto.password.is_empty() && auto.username == member.nas.device.to_string()
    );
    assert_eq!(auto.tunnel.as_ref().unwrap().addresses[0].port(), 18761);
    let original = member
        .nas
        .maintain_tunnel(&member, None)
        .await
        .unwrap()
        .unwrap();
    let check = async |port: Option<u16>| {
        tokio::time::timeout(Duration::from_secs(25), async {
            loop {
                member.nas.refresh_profile(&member).unwrap();
                if member
                    .nas
                    .settings()
                    .map(|s| s.tunnel.as_ref().unwrap().addresses[0].port())
                    == port
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .unwrap();
    };
    configure(18762);
    check(Some(18762)).await;
    let updated = member
        .nas
        .maintain_tunnel(&member, None)
        .await
        .unwrap()
        .unwrap();
    assert!(!Arc::ptr_eq(&original, &updated));
    admin.workgroup.publish_nas_profile(None).unwrap();
    check(None).await;
    std::fs::write(member.nas.disabled_path(), b"disabled").unwrap();
    configure(18763);
    member.nas.refresh_profile(&member).unwrap();
    assert!(member.nas.settings().is_none());
    member.workgroup.stop().await.unwrap();
    admin.workgroup.stop().await.unwrap();
}
