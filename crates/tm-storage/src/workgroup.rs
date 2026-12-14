//! Public workgroup state and identity bindings commit in one transaction.
//! Invitation secrets must never be passed to this module.
use crate::{db::SqliteStore, error::map_storage_err};
use rusqlite::{OptionalExtension, params};
use tm_core::{device::DeviceId, error::DomainError, ids::MemberId};

pub struct GroupBinding {
    pub device_id: DeviceId,
    pub member_id: MemberId,
    pub name: String,
    pub revoked: bool,
    pub is_admin: bool,
}

impl SqliteStore {
    pub fn quarantine_workgroup(&self) -> Result<(), DomainError> {
        self.conn()
            .execute("INSERT OR IGNORE INTO workgroup_quarantine VALUES(1)", [])
            .map_err(|e| map_storage_err("隔离恢复的工作组失败", e))?;
        Ok(())
    }
    pub fn workgroup_is_quarantined(&self) -> Result<bool, DomainError> {
        self.conn()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM workgroup_quarantine)",
                [],
                |r| r.get(0),
            )
            .map_err(|e| map_storage_err("读取工作组隔离状态失败", e))
    }
    pub fn load_workgroup(&self) -> Result<Option<String>, DomainError> {
        self.conn()
            .query_row(
                "SELECT public_json FROM workgroup_state WHERE singleton=1",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| map_storage_err("读取工作组失败", e))
    }
    pub fn workgroup_port(&self) -> Result<Option<u16>, DomainError> {
        self.conn()
            .query_row(
                "SELECT port FROM workgroup_network WHERE singleton=1",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| map_storage_err("读取工作组端口失败", e))
    }
    pub fn save_workgroup_port(&self, port: u16) -> Result<(), DomainError> {
        self.conn().execute("INSERT INTO workgroup_network VALUES(1,?1) ON CONFLICT(singleton) DO UPDATE SET port=excluded.port", [port])
            .map_err(|e| map_storage_err("保存工作组端口失败",e))?;
        Ok(())
    }
    pub fn workgroup_device_member(
        &self,
        device: DeviceId,
    ) -> Result<Option<MemberId>, DomainError> {
        let text: Option<String> = self
            .conn()
            .query_row(
                "SELECT member_id FROM devices WHERE device_id=?1",
                [device.to_string()],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| map_storage_err("读取设备归属失败", e))?
            .flatten();
        text.map(|s| MemberId::parse(&s)).transpose()
    }
    pub fn commit_workgroup(
        &self,
        group: &str,
        revision: u64,
        public_json: &str,
        bindings: &[GroupBinding],
        local: DeviceId,
        now: i64,
    ) -> Result<(), DomainError> {
        let revision = i64::try_from(revision)
            .map_err(|_| DomainError::Unauthorized("工作组版本溢出".into()))?;
        let conn = self.conn();
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| map_storage_err("开始工作组事务失败", e))?;
        let previous: Option<(String, i64, String)> = tx
            .query_row(
                "SELECT group_id,revision,public_json FROM workgroup_state WHERE singleton=1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(|e| map_storage_err("读取工作组版本失败", e))?;
        if let Some((old, rev, json)) = previous
            && (old != group || revision < rev || (revision == rev && public_json != json))
        {
            return Err(DomainError::Unauthorized(
                "工作组版本倒退或同版本内容冲突".into(),
            ));
        }
        for b in bindings {
            let existing: Option<(Option<String>, String)> = tx
                .query_row(
                    "SELECT member_id,trust_status FROM devices WHERE device_id=?1",
                    [b.device_id.to_string()],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(|e| map_storage_err("读取设备绑定失败", e))?;
            if let Some((member, status)) = &existing
                && (member
                    .as_ref()
                    .is_some_and(|id| id != &b.member_id.to_string())
                    || (status == "revoked" && !b.revoked))
            {
                return Err(DomainError::Unauthorized(
                    "已有设备归属不符或已被撤销".into(),
                ));
            }
            let member_exists: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM members WHERE member_id=?1)",
                    [b.member_id.to_string()],
                    |r| r.get(0),
                )
                .map_err(|e| map_storage_err("读取成员绑定失败", e))?;
            if member_exists
                && existing
                    .as_ref()
                    .and_then(|(member, _)| member.as_ref())
                    .is_none()
            {
                return Err(DomainError::Unauthorized(
                    "新设备不能占用已有成员身份".into(),
                ));
            }
            tx.execute("INSERT INTO members(member_id,display_name,role,created_at) VALUES(?1,?2,?3,?4) ON CONFLICT(member_id) DO NOTHING",params![b.member_id.to_string(),b.name,if b.is_admin {"owner"}else{"member"},now]).map_err(|e|map_storage_err("登记工作组成员失败",e))?;
            tx.execute("INSERT INTO devices(device_id,display_name,member_id,trust_status,first_seen_at,is_local) VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(device_id) DO UPDATE SET member_id=excluded.member_id,trust_status=excluded.trust_status",params![b.device_id.to_string(),b.name,b.member_id.to_string(),if b.revoked {"revoked"}else{"trusted"},now,i32::from(b.device_id==local)]).map_err(|e|map_storage_err("登记工作组设备失败",e))?;
        }
        tx.execute("INSERT INTO workgroup_state VALUES(1,?1,?2,?3) ON CONFLICT(singleton) DO UPDATE SET revision=excluded.revision,public_json=excluded.public_json",params![group,revision,public_json]).map_err(|e|map_storage_err("保存工作组失败",e))?;
        tx.commit()
            .map_err(|e| map_storage_err("提交工作组失败", e))
    }
}
