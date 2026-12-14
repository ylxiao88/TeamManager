use tm_core::clock::Clock;
use tm_core::device::{DeviceId, TrustStatus};
use tm_core::error::DomainError;
use tm_core::ids::MemberId;
use tm_core::member::{Member, MemberRole};
use tm_core::repo::{DeviceRecord, DeviceRepository, DeviceTrustDelta, MemberRepository};
use tm_storage::oplog::{EntityType, OpKind, OpLog};

pub struct MemberService<'a, M: MemberRepository, D: DeviceRepository> {
    members: &'a M,
    devices: &'a D,
    op_log: OpLog<'a>,
    local_device: DeviceId,
    clock: &'a dyn Clock,
}

impl<'a, M: MemberRepository, D: DeviceRepository> MemberService<'a, M, D> {
    pub fn new(
        members: &'a M,
        devices: &'a D,
        store: &'a tm_storage::db::SqliteStore,
        local_device: DeviceId,
        clock: &'a dyn Clock,
    ) -> Self {
        Self {
            members,
            devices,
            op_log: OpLog::new(store),
            local_device,
            clock,
        }
    }

    pub fn create(&self, name: String, role: MemberRole) -> Result<Member, DomainError> {
        let m = Member::new(name, role, self.clock)?;
        self.members.create(&m)?;
        self.op_log.append(
            EntityType::Member.as_str(),
            &m.id.to_string(),
            OpKind::Create,
            &serde_json::to_string(&m).map_err(|e| DomainError::Storage(e.to_string()))?,
            self.local_device,
            self.clock.now_ms(),
        )?;
        Ok(m)
    }

    pub fn list(&self) -> Result<Vec<Member>, DomainError> {
        self.members.list_active()
    }

    /// Manually register a peer's exact member id; display names alone cannot bind identity.
    pub fn register_member(
        &self,
        id: MemberId,
        name: String,
        role: MemberRole,
    ) -> Result<(), DomainError> {
        if self.members.get(id)?.is_some() {
            return Err(DomainError::ConstraintViolation("该成员标识已登记".into()));
        }
        let mut member = Member::new(name, role, self.clock)?;
        member.id = id;
        self.members.create(&member)?;
        self.record_member(&member, OpKind::Create)
    }

    pub fn rename(&self, id: MemberId, name: String) -> Result<(), DomainError> {
        let name = name.trim().to_string();
        if name.is_empty() {
            return Err(DomainError::EmptyName);
        }
        let mut member = self.load_member(id)?;
        member.display_name = name;
        self.members.update(&member)?;
        self.record_member(&member, OpKind::Update)
    }

    pub fn delete(&self, id: MemberId) -> Result<(), DomainError> {
        if self.devices.list()?.iter().any(|d| d.member_id == Some(id)) {
            return Err(DomainError::ConstraintViolation(
                "该成员仍绑定设备，请先解绑设备再删除".into(),
            ));
        }
        let mut member = self.load_member(id)?;
        member.deleted_at_ms = Some(self.clock.now_ms());
        self.members.update(&member)?;
        self.record_member(&member, OpKind::Delete)
    }

    pub fn bind_device_member(
        &self,
        device_id: DeviceId,
        member: Option<MemberId>,
    ) -> Result<(), DomainError> {
        if let Some(id) = member {
            self.load_member(id)?;
        }
        let mut device = self
            .devices
            .get(device_id)?
            .ok_or_else(|| DomainError::NotFound(device_id.to_string()))?;
        device.member_id = member;
        self.devices.upsert(&device)?;
        #[derive(serde::Serialize)]
        struct BindingDelta {
            device_id: DeviceId,
            member_id: Option<MemberId>,
        }
        let delta = BindingDelta {
            device_id,
            member_id: member,
        };
        self.op_log.append(
            EntityType::Device.as_str(),
            &device_id.to_string(),
            OpKind::Update,
            &serde_json::to_string(&delta).map_err(|e| DomainError::Storage(e.to_string()))?,
            self.local_device,
            self.clock.now_ms(),
        )?;
        Ok(())
    }

    fn load_member(&self, id: MemberId) -> Result<Member, DomainError> {
        self.members
            .get(id)?
            .filter(|m| !m.is_deleted())
            .ok_or_else(|| DomainError::NotFound(id.to_string()))
    }

    fn record_member(&self, member: &Member, kind: OpKind) -> Result<(), DomainError> {
        self.op_log.append(
            EntityType::Member.as_str(),
            &member.id.to_string(),
            kind,
            &serde_json::to_string(member).map_err(|e| DomainError::Storage(e.to_string()))?,
            self.local_device,
            self.clock.now_ms(),
        )?;
        Ok(())
    }

    /// 登记一台对端设备。默认进入待批准状态。
    pub fn register_peer_device(
        &self,
        device_id: DeviceId,
        display_name: String,
        member: Option<MemberId>,
    ) -> Result<DeviceRecord, DomainError> {
        if display_name.trim().is_empty() {
            return Err(DomainError::EmptyName);
        }
        if self.devices.get(device_id)?.is_some() {
            return Err(DomainError::ConstraintViolation(
                "该设备已登记，请在列表中修改绑定或授权".into(),
            ));
        }
        if let Some(id) = member {
            self.load_member(id)?;
        }
        let record = DeviceRecord {
            device_id,
            display_name,
            member_id: member,
            trust_status: TrustStatus::Pending,
            first_seen_at_ms: self.clock.now_ms(),
            last_seen_at_ms: None,
            is_local: false,
        };
        self.devices.upsert(&record)?;
        self.op_log.append(
            EntityType::Device.as_str(),
            &device_id.to_string(),
            OpKind::Create,
            &serde_json::to_string(&record).map_err(|e| DomainError::Storage(e.to_string()))?,
            self.local_device,
            self.clock.now_ms(),
        )?;
        Ok(record)
    }

    /// 批准或吊销对端设备。这是第一批次中唯一的授权变更入口。
    pub fn set_trust(&self, device_id: DeviceId, status: TrustStatus) -> Result<(), DomainError> {
        let device = self
            .devices
            .get(device_id)?
            .ok_or_else(|| DomainError::NotFound(device_id.to_string()))?;
        if device.is_local {
            return Err(DomainError::ConstraintViolation(
                "不能修改本机设备的信任状态".into(),
            ));
        }
        self.devices.set_trust(device_id, status)?;
        // 授权变更只断言真正改变的字段：整条 `DeviceRecord` 快照会把
        // `last_seen_at_ms`（易变）等兄弟字段一并写进日志，阶段二据此生成
        // 同步变更时会带回**过期的**兄弟字段。用带类型的增量而非手写字面量，
        // 既限定作用域、又避免结构体字段名与 JSON 字面量重复。
        let delta = DeviceTrustDelta {
            device_id,
            trust_status: status,
        };
        self.op_log.append(
            EntityType::Device.as_str(),
            &device_id.to_string(),
            OpKind::Update,
            &serde_json::to_string(&delta).map_err(|e| DomainError::Storage(e.to_string()))?,
            self.local_device,
            self.clock.now_ms(),
        )?;
        Ok(())
    }

    pub fn list_devices(&self) -> Result<Vec<DeviceRecord>, DomainError> {
        self.devices.list()
    }
}
