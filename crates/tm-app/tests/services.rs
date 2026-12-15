//! `tm-app` 应用服务层的集成测试。
//!
//! 每个用例都在真实 SQLite 内存库上跑：既验证业务行确实落库，
//! 也验证每次写操作都留下了一条操作日志（阶段二 CRDT 同步的数据来源）。

use std::sync::Arc;

use tm_app::*;
use tm_core::authz::AuthorizationPolicy;
use tm_core::clock::FixedClock;
use tm_core::conflict::BusinessConflict;
use tm_core::device::{DeviceId, TrustStatus};
use tm_core::error::DomainError;
use tm_core::ids::MemberId;
use tm_core::member::{Member, MemberRole};
use tm_core::repo::DeviceRecord;
use tm_core::task::TaskStatus;
use tm_storage::oplog::{OpKind, OpLog};
use tm_storage::{db::SqliteStore, migrations, repo_impl::SqliteRepo};

fn app(clock_ms: i64) -> (SqliteStore, String, String) {
    let store = SqliteStore::open_in_memory().unwrap();
    migrations::migrate(&store).unwrap();
    let device = tm_core::device::DeviceId::from_bytes([7u8; 32]);
    // 记录本机设备，供操作日志使用
    {
        use tm_core::repo::DeviceRepository;
        let repo = SqliteRepo::new(&store);
        repo.upsert(&tm_core::repo::DeviceRecord {
            device_id: device,
            display_name: "本机".into(),
            member_id: None,
            trust_status: tm_core::device::TrustStatus::Trusted,
            first_seen_at_ms: clock_ms,
            last_seen_at_ms: None,
            is_local: true,
        })
        .unwrap();
    }
    (store, device.to_string(), String::new())
}

#[test]
fn member_registration_and_binding_preserve_exact_ids_and_local_device() {
    use tm_core::repo::{DeviceRepository, MemberRepository};
    let (store, local, _) = app(1_000);
    let local = DeviceId::parse(&local).unwrap();
    let repo = SqliteRepo::new(&store);
    let clock = FixedClock(1_000);
    let svc = MemberService::new(&repo, &repo, &store, local, &clock);
    let peer_member = MemberId::new();
    svc.register_member(peer_member, "对方示例成员".into(), MemberRole::Member)
        .unwrap();
    assert_eq!(
        MemberRepository::get(&repo, peer_member)
            .unwrap()
            .unwrap()
            .id,
        peer_member
    );
    assert!(
        svc.register_member(peer_member, "覆盖".into(), MemberRole::Owner)
            .is_err()
    );
    assert!(
        svc.register_peer_device(local, "冒充本机".into(), None)
            .is_err()
    );
    assert!(svc.set_trust(local, TrustStatus::Revoked).is_err());
    let peer = DeviceId::from_bytes([8; 32]);
    svc.register_peer_device(peer, "对端测试设备".into(), None)
        .unwrap();
    assert!(svc.bind_device_member(peer, Some(MemberId::new())).is_err());
    svc.bind_device_member(peer, Some(peer_member)).unwrap();
    assert_eq!(
        DeviceRepository::get(&repo, peer)
            .unwrap()
            .unwrap()
            .member_id,
        Some(peer_member)
    );
    assert!(
        svc.delete(peer_member).is_err(),
        "绑定中的成员不能被删除，使认证失去依据"
    );
    svc.bind_device_member(peer, None).unwrap();
    svc.rename(peer_member, "改名示例".into()).unwrap();
    svc.delete(peer_member).unwrap();
    assert!(
        svc.bind_device_member(peer, Some(peer_member)).is_err(),
        "不能绑定已删除成员"
    );
    let ops = OpLog::new(&store).since(0).unwrap();
    assert!(
        ops.iter().any(|op| op.payload_json.contains("member_id")),
        "绑定写入必须留下增量日志"
    );
}

#[test]
fn task_details_and_priority_persist_and_deleted_tasks_cannot_be_edited() {
    use tm_core::repo::TaskRepository;
    let (store, local, _) = app(1_000);
    let local = DeviceId::parse(&local).unwrap();
    let repo = SqliteRepo::new(&store);
    let clock = FixedClock(1_000);
    let project = ProjectService::new(&repo, &repo, &store, local, &clock)
        .create("示例项目".into(), None)
        .unwrap();
    let svc = TaskService::new(&repo, &repo, &store, local, &clock);
    let task = svc.create(project.id, "示例任务".into(), None).unwrap();
    svc.set_description(task.id, Some("交付说明".into()))
        .unwrap();
    svc.set_priority(task.id, 4).unwrap();
    assert!(svc.set_priority(task.id, 5).is_err());
    let actual = TaskRepository::get(&repo, task.id).unwrap().unwrap();
    assert_eq!(actual.description.as_deref(), Some("交付说明"));
    assert_eq!(actual.priority.value(), 4);
    svc.delete(task.id).unwrap();
    assert!(svc.set_description(task.id, None).is_err());
    assert!(svc.set_priority(task.id, 2).is_err());
}

#[test]
fn create_project_writes_business_row_and_op_log() {
    let (store, device, _) = app(1_000);
    let repo = SqliteRepo::new(&store);
    let clock = FixedClock(1_000);
    let svc = ProjectService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );

    let p = svc.create("研发平台".into(), None).unwrap();

    use tm_core::repo::ProjectRepository;
    assert_eq!(repo.get(p.id).unwrap().unwrap().name, "研发平台");

    let ops = OpLog::new(&store).since(0).unwrap();
    assert_eq!(ops.len(), 1, "每次业务写入都必须留下一条操作日志");
    assert_eq!(ops[0].entity_type.as_str(), "project");
    assert_eq!(ops[0].op_kind, OpKind::Create);
    assert_eq!(ops[0].actor_seq, 1);
}

#[test]
fn create_project_rejects_empty_name_and_writes_no_op() {
    let (store, device, _) = app(1_000);
    let repo = SqliteRepo::new(&store);
    let clock = FixedClock(1_000);
    let svc = ProjectService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );

    assert_eq!(
        svc.create("   ".into(), None).unwrap_err(),
        DomainError::EmptyName
    );
    assert!(OpLog::new(&store).since(0).unwrap().is_empty());
}

#[test]
fn creating_task_in_missing_project_fails() {
    let (store, device, _) = app(1_000);
    let repo = SqliteRepo::new(&store);
    let clock = FixedClock(1_000);
    let projects = ProjectService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );
    let tasks = TaskService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );

    let err = tasks
        .create(tm_core::ids::ProjectId::new(), "孤儿".into(), None)
        .unwrap_err();
    assert!(matches!(err, DomainError::NotFound(_)));
    let _ = projects;
}

#[test]
fn creating_task_in_deleted_project_is_rejected() {
    let (store, device, _) = app(1_000);
    let repo = SqliteRepo::new(&store);
    let clock = FixedClock(1_000);
    let projects = ProjectService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );
    let tasks = TaskService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );

    let p = projects.create("项目".into(), None).unwrap();
    projects.delete(p.id).unwrap();

    let err = tasks.create(p.id, "新任务".into(), None).unwrap_err();
    assert_eq!(err, DomainError::ProjectDeleted);
}

#[test]
fn deleted_task_cannot_be_modified_or_resurrected() {
    let (store, device, _) = app(1_000);
    let repo = SqliteRepo::new(&store);
    let clock = FixedClock(1_000);
    let projects = ProjectService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );
    let tasks = TaskService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );

    let p = projects.create("项目".into(), None).unwrap();
    let t = tasks.create(p.id, "任务".into(), None).unwrap();
    tasks.delete(t.id).unwrap();

    let err = tasks.set_status(t.id, TaskStatus::Done).unwrap_err();
    assert!(
        matches!(err, DomainError::NotFound(_)),
        "已删除的任务不允许再被修改，否则一次编辑就会把它复活，实际：{err:?}"
    );
    assert_eq!(
        tasks.list(p.id).unwrap().len(),
        0,
        "删除后不应再出现在列表中"
    );
    assert!(tasks.delete(t.id).is_err(), "重复删除应当报错");
}

/// 本地重开一个已完成任务是**用户自己的动作**：写入必须成功，且不得因此
/// 向用户抛出一个需要人工复核的冲突。`StatusRegression` 是合并期规则
/// （回答「自动合并的结果是否可接受」），只在阶段二产生；它的存在性由
/// `tm-core` 的 `detects_status_regression_from_done` 在规则引擎层保证。
///
/// 这个断言刻意要求 `conflicts` **为空**：一旦有人去掉 `tm-app` 的过滤，
/// `detect` 就会把 `StatusRegression` 直接塞回 `WriteOutcome`，本测试随即失败。
#[test]
fn local_reopen_succeeds_without_surfacing_a_review_conflict() {
    let (store, device, _) = app(1_000);
    let repo = SqliteRepo::new(&store);
    let clock = FixedClock(1_000);
    let projects = ProjectService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );
    let tasks = TaskService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );

    let p = projects.create("项目".into(), None).unwrap();
    let t = tasks.create(p.id, "任务".into(), None).unwrap();

    tasks.set_status(t.id, TaskStatus::Done).unwrap();
    let outcome = tasks.set_status(t.id, TaskStatus::InProgress).unwrap();

    assert_eq!(
        outcome.task.status,
        TaskStatus::InProgress,
        "本地重开是用户自己的动作，写入必须成功"
    );
    assert!(
        outcome.conflicts.is_empty(),
        "本地写入不得上报合并期冲突（StatusRegression），实际：{:?}",
        outcome.conflicts
    );
    assert!(
        !outcome
            .conflicts
            .iter()
            .any(BusinessConflict::is_locally_actionable),
        "即便将来有其他冲突，也不得包含需要用户复核的本地可执行冲突"
    );
}

#[test]
fn setting_due_date_in_past_reports_conflict() {
    let (store, device, _) = app(1_000);
    let repo = SqliteRepo::new(&store);
    let clock = FixedClock(10_000);
    let projects = ProjectService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );
    let tasks = TaskService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );

    let p = projects.create("项目".into(), None).unwrap();
    let t = tasks.create(p.id, "任务".into(), None).unwrap();

    let outcome = tasks.set_due_date(t.id, Some(5_000)).unwrap();
    assert!(
        outcome
            .conflicts
            .iter()
            .any(|c| matches!(c, BusinessConflict::DueDateInPast { .. }))
    );
}

#[test]
fn list_projects_summarises_task_counts() {
    let (store, device, _) = app(1_000);
    let repo = SqliteRepo::new(&store);
    let clock = FixedClock(1_000);
    let projects = ProjectService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );
    let tasks = TaskService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );

    let p = projects.create("项目".into(), None).unwrap();
    tasks.create(p.id, "A".into(), None).unwrap();
    let b = tasks.create(p.id, "B".into(), None).unwrap();
    tasks.set_status(b.id, TaskStatus::Done).unwrap();

    let summaries = projects.list_with_stats().unwrap();
    assert_eq!(summaries.len(), 1);
    assert_eq!(summaries[0].task_count, 2);
    assert_eq!(summaries[0].done_count, 1);
}

#[test]
fn list_with_stats_reports_zero_for_project_without_tasks() {
    let (store, device, _) = app(1_000);
    let repo = SqliteRepo::new(&store);
    let clock = FixedClock(1_000);
    let projects = ProjectService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );

    let p = projects.create("空项目".into(), None).unwrap();
    let _ = p;

    let summaries = projects.list_with_stats().unwrap();
    assert_eq!(summaries.len(), 1);
    assert_eq!(summaries[0].task_count, 0, "无任务的项目任务数应为 0");
    assert_eq!(summaries[0].done_count, 0, "无任务的项目完成数应为 0");
}

#[test]
fn set_description_writes_row_and_normalises_blank_to_none() {
    let (store, device, _) = app(1_000);
    let repo = SqliteRepo::new(&store);
    let clock = FixedClock(1_000);
    let svc = ProjectService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );

    let p = svc.create("项目".into(), None).unwrap();

    let updated = svc
        .set_description(p.id, Some("  重要项目  ".into()))
        .unwrap();
    assert_eq!(updated.description.as_deref(), Some("  重要项目  "));

    use tm_core::repo::ProjectRepository;
    assert_eq!(
        repo.get(p.id).unwrap().unwrap().description.as_deref(),
        Some("  重要项目  "),
        "描述必须真实落库"
    );

    // 全空白描述应被归一化为 None，而不是存下一串空白。
    let cleared = svc.set_description(p.id, Some("   ".into())).unwrap();
    assert_eq!(cleared.description, None, "全空白描述应归一化为 None");
    assert_eq!(repo.get(p.id).unwrap().unwrap().description, None);

    let ops = OpLog::new(&store).since(0).unwrap();
    assert_eq!(ops.len(), 3, "创建 + 两次描述更新都应留下操作日志");
    assert_eq!(ops[1].op_kind, OpKind::Update);
    assert_eq!(ops[2].op_kind, OpKind::Update);
}

#[test]
fn project_rename_updates_row_and_rejects_empty_name() {
    let (store, device, _) = app(1_000);
    let repo = SqliteRepo::new(&store);
    let clock = FixedClock(1_000);
    let svc = ProjectService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );

    let p = svc.create("旧名".into(), None).unwrap();
    let renamed = svc.rename(p.id, "  新名  ".into()).unwrap();

    assert_eq!(renamed.name, "新名", "重命名应去除首尾空白");
    use tm_core::repo::ProjectRepository;
    assert_eq!(repo.get(p.id).unwrap().unwrap().name, "新名");

    let ops = OpLog::new(&store).since(0).unwrap();
    assert_eq!(ops.len(), 2);
    assert_eq!(ops[1].op_kind, OpKind::Update);

    assert_eq!(
        svc.rename(p.id, "   ".into()).unwrap_err(),
        DomainError::EmptyName,
        "重命名为全空白必须被拒绝"
    );
}

#[test]
fn deleted_project_cannot_be_renamed_or_described() {
    let (store, device, _) = app(1_000);
    let repo = SqliteRepo::new(&store);
    let clock = FixedClock(1_000);
    let svc = ProjectService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );

    let p = svc.create("项目".into(), None).unwrap();
    svc.delete(p.id).unwrap();
    assert_eq!(
        svc.rename(p.id, "改名".into()).unwrap_err(),
        DomainError::NotFound(p.id.to_string()),
        "已删除项目不可改名"
    );
    assert_eq!(
        svc.set_description(p.id, Some("说明".into())).unwrap_err(),
        DomainError::NotFound(p.id.to_string()),
        "已删除项目不可修改说明"
    );
    use tm_core::repo::ProjectRepository;
    assert!(repo.get(p.id).unwrap().unwrap().is_deleted());
    assert_eq!(
        OpLog::new(&store).since(0).unwrap().len(),
        2,
        "只有创建与删除两条操作日志，不得为已删项目补写更新"
    );
}

#[test]
fn task_rename_updates_row_and_rejects_empty_title() {
    let (store, device, _) = app(1_000);
    let repo = SqliteRepo::new(&store);
    let clock = FixedClock(1_000);
    let projects = ProjectService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );
    let tasks = TaskService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );

    let p = projects.create("项目".into(), None).unwrap();
    let t = tasks.create(p.id, "旧标题".into(), None).unwrap();

    let outcome = tasks.rename(t.id, "  新标题  ".into()).unwrap();
    assert_eq!(outcome.task.title, "新标题");
    assert_eq!(outcome.task.id, t.id);

    use tm_core::repo::TaskRepository;
    assert_eq!(repo.get(t.id).unwrap().unwrap().title, "新标题");

    let ops = OpLog::new(&store).since(0).unwrap();
    assert_eq!(ops.len(), 3, "创建项目 + 创建任务 + 重命名都应留下操作日志");
    assert_eq!(ops[2].op_kind, OpKind::Update);

    assert_eq!(
        tasks.rename(t.id, "   ".into()).unwrap_err(),
        DomainError::EmptyTitle,
        "重命名为全空白标题必须被拒绝"
    );
}

/// 改派负责人是**合并期规则**：`tm-app` 已把它从 `WriteOutcome` 中过滤掉，
/// 但规则引擎本身仍必须能检出——用 `detect` 直接验证，测试两种机制各自所在的层。
#[test]
fn assign_reassignment_is_detected_by_rule_engine_though_filtered_from_write_outcome() {
    let (store, device, _) = app(1_000);
    let repo = SqliteRepo::new(&store);
    let clock = FixedClock(1_000);
    let projects = ProjectService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );
    let tasks = TaskService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );

    let p = projects.create("项目".into(), None).unwrap();
    // tasks.assignee_member_id 有指向 members 的外键，必须是真实存在的成员，
    // 否则任务创建/改派会被存储层外键拦下。这两个成员只服务本测试。
    let (first, second) = {
        use tm_core::repo::MemberRepository;
        let m1 = Member::new("甲".into(), MemberRole::Member, &clock).unwrap();
        let m2 = Member::new("乙".into(), MemberRole::Member, &clock).unwrap();
        repo.create(&m1).unwrap();
        repo.create(&m2).unwrap();
        (m1.id, m2.id)
    };

    let t = tasks.create(p.id, "任务".into(), Some(first)).unwrap();

    let outcome = tasks.assign(t.id, Some(second)).unwrap();

    assert!(
        outcome.conflicts.is_empty(),
        "改派负责人是合并期规则，本地写入不应上报，实际：{:?}",
        outcome.conflicts
    );

    // 规则引擎本身仍能检出改派：before 是 create 返回的（assignee=first），
    // after 是 assign 返回的（assignee=second）。
    let found = tm_core::conflict::detect(&t, &outcome.task, &clock);
    assert!(
        found.iter().any(|c| matches!(
            c,
            BusinessConflict::AssigneeReassigned { from, to, .. }
                if *from == first && *to == second
        )),
        "改派负责人必须被 detect 检出，实际：{found:?}"
    );
    assert_eq!(outcome.task.assignee, Some(second));

    {
        use tm_core::repo::TaskRepository;
        assert_eq!(repo.get(t.id).unwrap().unwrap().assignee, Some(second));
    }
}

/// 负责人只是一个普通字段：`assign` 本身不校验成员是否存在，
/// 它把 `member` 直接写进任务的 `assignee`（一次「普通字段写入」）。
///
/// **意图**：服务层不做成员存在性校验，成员是否存在由数据完整性约束兜底。
/// `tasks.assignee_member_id` 在 schema 上带**外键**指向 `members`，
/// 且连接上 `foreign_keys=ON`，因此改派给一个不存在的成员时，
/// 写库这一步会被外键约束拦下，返回 `ConstraintViolation`——
/// 而不是被服务层的前置校验拒绝。这里如实钉住这一分工：
/// 拒绝来自存储层的外键，而非 `TaskService::assign` 自身。
#[test]
fn assign_to_nonexistent_member_is_rejected_by_the_foreign_key_not_the_service() {
    let (store, device, _) = app(1_000);
    let repo = SqliteRepo::new(&store);
    let clock = FixedClock(1_000);
    let projects = ProjectService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );
    let tasks = TaskService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );

    let p = projects.create("项目".into(), None).unwrap();
    let t = tasks.create(p.id, "任务".into(), None).unwrap();
    let ghost = MemberId::new();

    let err = tasks.assign(t.id, Some(ghost)).unwrap_err();
    assert!(
        matches!(err, DomainError::ConstraintViolation(_)),
        "不存在的成员应由存储层外键约束拦下（服务层是普通字段写入、不做校验），实际：{err:?}"
    );
    use tm_core::repo::TaskRepository;
    assert_eq!(
        repo.get(t.id).unwrap().unwrap().assignee,
        None,
        "写入失败后任务不得残留一个悬空的负责人 id"
    );
}

#[test]
fn clearing_due_date_with_none_removes_the_existing_value() {
    let (store, device, _) = app(1_000);
    let repo = SqliteRepo::new(&store);
    let clock = FixedClock(10_000);
    let projects = ProjectService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );
    let tasks = TaskService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );

    let p = projects.create("项目".into(), None).unwrap();
    let t = tasks.create(p.id, "任务".into(), None).unwrap();

    let set = tasks.set_due_date(t.id, Some(20_000)).unwrap();
    assert_eq!(set.task.due_at_ms, Some(20_000));

    let cleared = tasks.set_due_date(t.id, None).unwrap();
    assert_eq!(cleared.task.due_at_ms, None, "传 None 应清除既有的截止日期");

    use tm_core::repo::TaskRepository;
    assert_eq!(repo.get(t.id).unwrap().unwrap().due_at_ms, None);
}

/// `WriteOutcome.task` 必须是**已落库的**任务快照，供 UI 直接使用，
/// 而不只是把入参回显。此前测试只检查了 `conflicts`。
#[test]
fn write_outcome_task_matches_the_persisted_row() {
    let (store, device, _) = app(1_000);
    let repo = SqliteRepo::new(&store);
    let clock = FixedClock(1_000);
    let projects = ProjectService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );
    let tasks = TaskService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );

    let p = projects.create("项目".into(), None).unwrap();
    let t = tasks.create(p.id, "任务".into(), None).unwrap();

    let outcome = tasks.set_status(t.id, TaskStatus::Done).unwrap();

    assert_eq!(outcome.task.id, t.id);
    assert_eq!(outcome.task.project_id, p.id);
    assert_eq!(outcome.task.title, "任务");
    assert_eq!(outcome.task.status, TaskStatus::Done);
    assert_eq!(outcome.task.updated_at_ms, 1_000);

    use tm_core::repo::TaskRepository;
    assert_eq!(
        repo.get(t.id).unwrap().unwrap(),
        outcome.task,
        "WriteOutcome.task 必须与库中那一行完全一致"
    );
}

// ---------------------------------------------------------------------------
// 成员与设备用例
// ---------------------------------------------------------------------------

#[test]
fn member_service_creates_member_and_logs_op() {
    let (store, device, _) = app(1_000);
    let repo = SqliteRepo::new(&store);
    let clock = FixedClock(1_000);
    let svc = MemberService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );

    let m = svc.create("张三".into(), MemberRole::Owner).unwrap();

    let listed = svc.list().unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, m.id);
    assert_eq!(listed[0].display_name, "张三");

    let ops = OpLog::new(&store).since(0).unwrap();
    assert_eq!(ops.len(), 1, "成员创建必须留下一条操作日志");
    assert_eq!(ops[0].entity_type.as_str(), "member");
    assert_eq!(ops[0].op_kind, OpKind::Create);
}

#[test]
fn register_peer_device_defaults_to_pending_and_logs_op() {
    let (store, device, _) = app(1_000);
    let repo = SqliteRepo::new(&store);
    let clock = FixedClock(1_000);
    let svc = MemberService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );

    let peer = DeviceId::from_bytes([3u8; 32]);
    let record = svc.register_peer_device(peer, "对端".into(), None).unwrap();

    assert_eq!(
        record.trust_status,
        TrustStatus::Pending,
        "新登记的对端默认待批准"
    );
    assert!(!record.is_local, "对端设备不得标记为本机");

    use tm_core::repo::DeviceRepository;
    let stored = repo.get(peer).unwrap().unwrap();
    assert_eq!(stored.trust_status, TrustStatus::Pending);

    let ops = OpLog::new(&store).since(0).unwrap();
    assert_eq!(ops.len(), 1);
    assert_eq!(ops[0].entity_type.as_str(), "device");
    assert_eq!(ops[0].op_kind, OpKind::Create);
}

#[test]
fn set_trust_updates_status_and_logs_op() {
    let (store, device, _) = app(1_000);
    let repo = SqliteRepo::new(&store);
    let clock = FixedClock(1_000);
    let svc = MemberService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );

    let peer = DeviceId::from_bytes([4u8; 32]);
    svc.register_peer_device(peer, "对端".into(), None).unwrap();
    svc.set_trust(peer, TrustStatus::Trusted).unwrap();

    use tm_core::repo::DeviceRepository;
    assert_eq!(
        repo.get(peer).unwrap().unwrap().trust_status,
        TrustStatus::Trusted
    );

    let ops = OpLog::new(&store).since(0).unwrap();
    assert_eq!(ops.len(), 2);
    assert_eq!(ops[1].entity_type.as_str(), "device");
    assert_eq!(ops[1].op_kind, OpKind::Update);
    assert!(
        ops[1].payload_json.contains("\"trusted\""),
        "授权变更的日志载荷必须带上新的信任状态，实际：{}",
        ops[1].payload_json
    );

    // 授权变更只应记录字段增量，而**不是**整条 DeviceRecord 快照：
    // 快照会把易变的 last_seen_at_ms 等兄弟字段一并断言进本次操作，
    // 阶段二据此生成同步变更时会带回过期值。载荷必须恰好形如
    // {"device_id":"...","trust_status":"trusted"}。
    assert_eq!(
        ops[1].payload_json,
        format!("{{\"device_id\":\"{peer}\",\"trust_status\":\"trusted\"}}"),
        "授权变更载荷必须是字段增量，实际：{}",
        ops[1].payload_json
    );
    for volatile in [
        "last_seen_at_ms",
        "first_seen_at_ms",
        "is_local",
        "display_name",
    ] {
        assert!(
            !ops[1].payload_json.contains(volatile),
            "授权变更载荷不得携带易变/无关的兄弟字段 {volatile}，实际：{}",
            ops[1].payload_json
        );
    }
}

#[test]
fn list_devices_returns_local_and_registered_peers() {
    let (store, device, _) = app(1_000);
    let repo = SqliteRepo::new(&store);
    let clock = FixedClock(1_000);
    let svc = MemberService::new(
        &repo,
        &repo,
        &store,
        DeviceId::parse(&device).unwrap(),
        &clock,
    );

    let peer_a = DeviceId::from_bytes([3u8; 32]);
    let peer_b = DeviceId::from_bytes([4u8; 32]);
    svc.register_peer_device(peer_a, "对端 A".into(), None)
        .unwrap();
    svc.register_peer_device(peer_b, "对端 B".into(), None)
        .unwrap();

    let devices = svc.list_devices().unwrap();
    // app() 已经把本机设备登记进 devices 表，因此总数为 1 本机 + 2 对端。
    assert_eq!(devices.len(), 3, "应含本机与两台对端设备");

    let ids: Vec<_> = devices.iter().map(|d| d.device_id).collect();
    assert!(ids.contains(&peer_a) && ids.contains(&peer_b));

    let local = devices
        .iter()
        .find(|d| d.is_local)
        .expect("列表中必须包含本机设备");
    assert_eq!(local.device_id, DeviceId::parse(&device).unwrap());

    let names: Vec<_> = devices
        .iter()
        .filter(|d| !d.is_local)
        .map(|d| d.display_name.clone())
        .collect();
    assert!(names.contains(&"对端 A".to_string()));
    assert!(names.contains(&"对端 B".to_string()));
}

// ---------------------------------------------------------------------------
// AuthorizationPolicy（fail-closed 的成员绑定核对）
// ---------------------------------------------------------------------------

/// 本机设备在 `app()` 中被登记为 Trusted，但 `member_id` 为 `None`。
/// 这正是「设备本身可信、却没有绑定到任何成员」的情形：
/// `check_device` 放行，`check_member_binding` 必须拒绝。
#[test]
fn trusted_device_without_member_binding_is_rejected_even_though_device_check_allows() {
    let (store, _device, _) = app(1_000);
    let local = DeviceId::from_bytes([7u8; 32]);
    let authz = RepositoryAuthz::new(Arc::new(store));

    assert!(
        authz.check_device(local).is_allowed(),
        "前置条件：该设备本身受信任，因此任何拒绝都只能来自成员绑定核对"
    );
    assert!(
        !authz.check_member_binding(local, MemberId::new()),
        "设备未绑定成员时，对端自述的成员归属无从核对，必须 fail-closed 拒绝"
    );
}

#[test]
fn binding_check_accepts_only_the_registered_member() {
    let (store, _device, _) = app(1_000);
    let peer = DeviceId::from_bytes([9u8; 32]);
    // devices.member_id 有指向 members 的外键约束，成员必须先真实存在。
    let member = Member::new("张三".into(), MemberRole::Member, &FixedClock(1_000)).unwrap();
    let bound = member.id;
    {
        use tm_core::repo::MemberRepository;
        SqliteRepo::new(&store).create(&member).unwrap();
    }
    {
        use tm_core::repo::DeviceRepository;
        SqliteRepo::new(&store)
            .upsert(&DeviceRecord {
                device_id: peer,
                display_name: "对端".into(),
                member_id: Some(bound),
                trust_status: TrustStatus::Trusted,
                first_seen_at_ms: 1_000,
                last_seen_at_ms: None,
                is_local: false,
            })
            .unwrap();
    }
    let authz = RepositoryAuthz::new(Arc::new(store));

    assert!(authz.check_device(peer).is_allowed());
    assert!(
        authz.check_member_binding(peer, bound),
        "与本地登记一致的成员声明应通过"
    );
    assert!(
        !authz.check_member_binding(peer, MemberId::new()),
        "声明成别的成员必须被拒绝：否则任何人都能冒充他人"
    );
}

#[test]
fn binding_check_rejects_unknown_device() {
    let (store, _device, _) = app(1_000);
    let authz = RepositoryAuthz::new(Arc::new(store));
    let stranger = DeviceId::from_bytes([42u8; 32]);

    assert!(!authz.check_device(stranger).is_allowed());
    assert!(
        !authz.check_member_binding(stranger, MemberId::new()),
        "未登记的设备不得通过成员绑定核对"
    );
}

/// `check_member_binding` 的**查询出错**路径也必须 fail-closed。
/// 未迁移的库没有 `devices` 表，`repo.get` 必然返回错误；
/// 「结果不可知」绝不能当成「默认放行」。这条路径此前有实现、却无测试钉住。
#[test]
fn binding_check_fails_closed_when_the_store_query_errors() {
    // 刻意不调用 migrations::migrate：库中没有 devices 表。
    let store = SqliteStore::open_in_memory().unwrap();
    let authz = RepositoryAuthz::new(Arc::new(store));
    let device = DeviceId::from_bytes([5u8; 32]);

    assert!(
        !authz.check_member_binding(device, MemberId::new()),
        "查询失败时成员绑定核对必须返回 false，绝不默认放行"
    );
    // 同一错误路径下，设备信任检查也应 fail-closed（UnknownDevice）。
    assert!(
        !authz.check_device(device).is_allowed(),
        "查询失败时设备检查必须视为未授权"
    );
}
