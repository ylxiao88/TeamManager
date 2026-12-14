pub mod backup;
pub mod db;
mod error;
pub mod migrations;
pub mod oplog;
pub mod repo_impl;
pub mod workgroup;
pub mod workspace;

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use tm_core::clock::FixedClock;
    use tm_core::device::DeviceId;
    use tm_core::project::Project;
    use tm_core::repo::ProjectRepository;

    use crate::db::SqliteStore;
    use crate::migrations::migrate;
    use crate::oplog::{OpKind, OpLog};
    use crate::repo_impl::SqliteRepo;

    /// 整个 `Mutex<Connection>` 设计的意义就是「一个连接被安全地共享」，
    /// 但此前没有任何测试真正并发访问过它。本测试用 8 个线程并发做仓储写入
    /// 与操作日志追加，以此锁定 `Send + Sync`，并抓出意外的加锁嵌套
    /// （一旦嵌套，测试会永久挂住——`std::sync::Mutex` 不可重入）。
    #[test]
    fn store_is_safely_shared_across_threads() {
        const THREADS: usize = 8;
        const PROJECTS_PER_THREAD: usize = 20;

        let store = Arc::new(SqliteStore::open_in_memory().unwrap());
        migrate(&store).unwrap();

        let mut handles = Vec::new();
        for t in 0..THREADS {
            let store = Arc::clone(&store);
            handles.push(std::thread::spawn(move || {
                let repo = SqliteRepo::new(&store);
                let log = OpLog::new(&store);
                let clock = FixedClock(1_000 + t as i64);
                let device = DeviceId::from_bytes([t as u8 + 1; 32]);
                for i in 0..PROJECTS_PER_THREAD {
                    let p = Project::new(format!("T{t}-P{i}"), &clock).unwrap();
                    ProjectRepository::create(&repo, &p).unwrap();
                    log.append(
                        "project",
                        &p.id.to_string(),
                        OpKind::Create,
                        "{}",
                        device,
                        0,
                    )
                    .unwrap();
                }
            }));
        }
        for h in handles {
            h.join().expect("并发线程不应 panic");
        }

        // 每个 (设备, actor_seq) 都必须唯一：并发下序号计算与插入在同一事务内，
        // 不得出现重号。
        let records = OpLog::new(&store).since(0).unwrap();
        let mut pairs: Vec<(String, i64)> = records
            .iter()
            .map(|r| (r.device_id.to_string(), r.actor_seq))
            .collect();
        pairs.sort();
        let total = pairs.len();
        pairs.dedup();
        assert_eq!(pairs.len(), total, "同一设备的 actor_seq 不得重复");
        assert_eq!(total, THREADS * PROJECTS_PER_THREAD);

        // 每个设备的序号应从 1 连续到 PROJECTS_PER_THREAD。
        for t in 0..THREADS {
            let device = DeviceId::from_bytes([t as u8 + 1; 32]);
            assert_eq!(
                OpLog::new(&store).current_seq(device).unwrap(),
                PROJECTS_PER_THREAD as i64,
                "设备 {t} 的序号水位不符"
            );
        }

        let repo = SqliteRepo::new(&store);
        assert_eq!(
            ProjectRepository::list_active(&repo).unwrap().len(),
            THREADS * PROJECTS_PER_THREAD,
            "并发写入的项目数应精确匹配"
        );
    }
}
