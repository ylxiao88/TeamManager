use tm_core::authz::{AuthorizationPolicy, AuthzDecision, member_binding_matches};
use tm_core::device::DeviceId;
use tm_core::ids::MemberId;
use tm_core::repo::DeviceRepository;
use tm_storage::db::SqliteStore;
use tm_storage::repo_impl::SqliteRepo;

/// 基于设备仓储的授权策略。
/// 网络层只依赖 `AuthorizationPolicy` trait，因此不碰数据库。
///
/// 刻意持有 `Arc<SqliteStore>` 而不是借用：网络节点需要长期保存
/// `Arc<dyn AuthorizationPolicy>`，而 trait 对象隐含 `'static`，
/// 借来的引用活不过调用点。代价是无法用假仓储单测，但本类型的逻辑
/// 只是把查询结果委托给已单独测试过的纯函数。
pub struct RepositoryAuthz {
    store: std::sync::Arc<SqliteStore>,
}

impl RepositoryAuthz {
    pub fn new(store: std::sync::Arc<SqliteStore>) -> Self {
        Self { store }
    }
}

impl AuthorizationPolicy for RepositoryAuthz {
    fn check_device(&self, device: DeviceId) -> AuthzDecision {
        // 短生命周期的借用式仓储，仅在本次查询内存活
        let repo = SqliteRepo::new(&self.store);
        match repo.get(device) {
            Ok(record) => AuthzDecision::from(record.map(|r| r.trust_status)),
            Err(e) => {
                tracing::error!(error = %e, "查询设备信任状态失败，按未授权处理");
                AuthzDecision::UnknownDevice
            }
        }
    }

    /// 核对对端声明的成员归属是否与本地登记一致。
    ///
    /// **fail-closed**：以下三种情况一律返回 `false`，绝不「默认放行」——
    /// 设备未登记（无绑定可核对）、查库出错（结果不可知）、
    /// 以及设备已登记但 `member_id` 为 `None`（该设备尚未绑定到任何成员）。
    /// 最后一种尤其重要：签名只证明对端持有某设备私钥，不证明本机登记表
    /// 认可它属于那个成员；在绑定关系存在之前，任何成员声明都不可信，
    /// 放行等于允许任何人自造设备密钥来冒充他人。
    fn check_member_binding(&self, device: DeviceId, claimed_member: MemberId) -> bool {
        let repo = SqliteRepo::new(&self.store);
        match repo.get(device) {
            Ok(record) => member_binding_matches(record.and_then(|r| r.member_id), claimed_member),
            Err(e) => {
                tracing::error!(error = %e, "查询设备成员绑定失败，按未授权处理");
                false
            }
        }
    }
}
