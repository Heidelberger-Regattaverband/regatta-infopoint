use crate::peak_alloc::PeakAlloc;
use ::db::cache::CacheStats;
use ::db::tiberius::TiberiusPool;
use ::db::tiberius::user_pool::UserPoolManager;
use ::serde::Serialize;
use ::std::sync::Mutex;
use ::std::thread;
use ::std::time::Duration;
use ::std::time::Instant;
use ::sysinfo::CpuRefreshKind;
use ::sysinfo::Disks;
use ::sysinfo::MemoryRefreshKind;
use ::sysinfo::RefreshKind;
use ::sysinfo::System;
use ::utoipa::ToSchema;

/// The monitoring struct contains the database state, system information and metrics.
#[derive(Serialize, ToSchema, ::ts_rs::TS)]
#[ts(export, export_to = "monitoring/")]
pub(crate) struct Monitoring {
    /// The database state.
    db: Db,
    /// The system information.
    sys: SysInfo,
    /// The application information.
    app: AppInfo,
}

impl Monitoring {
    /// Creates a new monitoring struct.
    /// # Arguments
    /// * `pool` - The tiberius pool.
    /// * `caches` - The cache statistics.
    /// * `user_pool_manager` - The user pool manager.
    /// # Returns
    /// `Monitoring` - The monitoring struct.
    pub(crate) fn new(pool: &TiberiusPool, caches: &CacheStats, user_pool_manager: &UserPoolManager) -> Self {
        let (cpus, mem) = get_cpu_and_memory();
        let pool_state = pool.state();
        let pool_stats = pool_state.statistics;
        let user_pools = user_pool_manager
            .try_active_sessions()
            .into_iter()
            .map(|(username, sessions)| UserSession { username, sessions })
            .collect();
        let up = user_pool_manager.try_aggregate_stats().unwrap_or_default();
        Monitoring {
            db: Db {
                connections: Connections {
                    total: pool_state.connections as u64 + up.total,
                    idle: pool_state.idle_connections as u64 + up.idle,
                    used: pool_state.connections.saturating_sub(pool_state.idle_connections) as u64 + up.used,
                    created: pool_stats.connections_created + up.created,
                    closed_idle_timeout: pool_stats.connections_closed_idle_timeout + up.closed_idle_timeout,
                    closed_max_lifetime: pool_stats.connections_closed_max_lifetime + up.closed_max_lifetime,
                    closed_error: pool_stats.connections_closed_broken
                        + pool_stats.connections_closed_invalid
                        + up.closed_error,
                },
                caches: Caches::from(caches),
                user_pools,
            },
            sys: SysInfo {
                cpus,
                mem,
                disks: Disks::new_with_refreshed_list()
                    .map(|d| d.iter().map(Disk::from).collect())
                    .unwrap_or_default(),
                uptime: uptime_lib::get().unwrap_or_default(),
            },
            app: AppInfo {
                mem_current: PeakAlloc.current_usage(),
                mem_max: PeakAlloc.peak_usage(),
            },
        }
    }
}

/// Returns cached CPU and memory info without blocking.
///
/// A `System` instance is kept in a static `Mutex` and refreshed only when
/// enough time has elapsed (`MINIMUM_CPU_UPDATE_INTERVAL`). The first call
/// still sleeps once to establish a baseline for CPU diff calculations, but
/// all subsequent calls are non-blocking as long as the monitoring heartbeat
/// interval (2 s) exceeds `MINIMUM_CPU_UPDATE_INTERVAL`.
fn get_cpu_and_memory() -> (Vec<Cpu>, Memory) {
    static CACHED: Mutex<Option<(System, Instant)>> = Mutex::new(None);

    let mut guard = CACHED.lock().unwrap_or_else(|e| e.into_inner());

    let sys = if let Some((ref mut sys, ref mut last_refresh)) = *guard {
        if last_refresh.elapsed() >= sysinfo::MINIMUM_CPU_UPDATE_INTERVAL {
            sys.refresh_cpu_all();
            sys.refresh_memory();
            *last_refresh = Instant::now();
        }
        sys
    } else {
        // First call: create the system, sleep once, then refresh.
        let Ok(mut sys) = System::new_with_specifics(
            RefreshKind::nothing()
                .with_cpu(CpuRefreshKind::everything())
                .with_memory(MemoryRefreshKind::everything()),
        ) else {
            return (
                vec![],
                Memory {
                    total: 0,
                    used: 0,
                    free: 0,
                    available: 0,
                },
            );
        };
        thread::sleep(sysinfo::MINIMUM_CPU_UPDATE_INTERVAL);
        sys.refresh_cpu_all();
        *guard = Some((sys, Instant::now()));
        // unwrap is safe: we just assigned Some
        let (sys, _) = guard.as_mut().unwrap();
        sys
    };

    let cpus = sys.cpus().iter().map(Cpu::from).collect();
    let mem = Memory {
        free: sys.free_memory(),
        used: sys.used_memory(),
        available: sys.available_memory(),
        total: sys.total_memory(),
    };
    (cpus, mem)
}

/// The sysinfo struct contains the cpus and memory information.
#[derive(Serialize, ToSchema, ::ts_rs::TS)]
#[ts(export_to = "monitoring/")]
#[serde(rename_all = "camelCase")]
pub(crate) struct SysInfo {
    /// The CPUs information.
    cpus: Vec<Cpu>,
    /// The memory information.
    mem: Memory,
    /// The disks information.
    disks: Vec<Disk>,
    /// The system uptime
    #[ts(type = "{ secs: number; nanos: number }")]
    uptime: Duration,
}

/// The cpu struct contains the usage, name and frequency of the CPU.
#[derive(Serialize, ToSchema, ::ts_rs::TS)]
#[ts(export_to = "monitoring/")]
#[serde(rename_all = "camelCase")]
pub(crate) struct Cpu {
    /// The usage of the CPU.
    usage: f32,
    /// The name of the CPU.
    name: String,
    /// The frequency of the CPU.
    frequency: u64,
    /// The brand of the CPU.
    brand: String,
    /// The vendor of the CPU.
    vendor: String,
}

/// The memory struct contains the total, used, free and available memory of the system.
#[derive(Serialize, ToSchema, ::ts_rs::TS)]
#[ts(export_to = "monitoring/")]
#[serde(rename_all = "camelCase")]
pub(crate) struct Memory {
    /// The total memory of the system.
    total: u64,
    /// The used memory of the system.
    used: u64,
    /// The free memory of the system.
    free: u64,
    /// The available memory of the system.
    available: u64,
}

/// Converts a sysinfo::Cpu to a Cpu.
/// # Arguments
/// * `cpu` - The sysinfo::Cpu.
/// # Returns
/// `Cpu` - The Cpu.
impl From<&sysinfo::Cpu> for Cpu {
    fn from(cpu: &sysinfo::Cpu) -> Self {
        Cpu {
            usage: cpu.usage(),
            name: cpu.name().to_string(),
            frequency: cpu.frequency(),
            brand: cpu.brand().to_string(),
            vendor: cpu.vendor_id().to_string(),
        }
    }
}

/// The disk struct contains the name, mount point and file system of the disk.
#[derive(Serialize, ToSchema, ::ts_rs::TS)]
#[ts(export_to = "monitoring/")]
#[serde(rename_all = "camelCase")]
pub(crate) struct Disk {
    /// The name of the disk.
    name: String,
    /// The mount point of the disk.
    mount_point: String,
    /// The file system of the disk.
    fs: String,
    /// The total space of the disk.
    total: u64,
    /// The available space of the disk.
    available: u64,
    /// The kind of the disk. It can be "HDD", "SSD" or "Unknown".
    kind: String,
}

/// Converts a sysinfo::Disk to a Disk.
impl From<&sysinfo::Disk> for Disk {
    /// # Arguments
    /// * `disk` - The sysinfo::Disk.
    /// # Returns
    /// `Disk` - The Disk.
    fn from(disk: &sysinfo::Disk) -> Self {
        Disk {
            name: disk.name().to_owned().into_string().unwrap_or_default(),
            mount_point: disk
                .mount_point()
                .to_owned()
                .into_os_string()
                .into_string()
                .unwrap_or_default(),
            fs: disk.file_system().to_owned().into_string().unwrap_or_default(),
            total: disk.total_space(),
            available: disk.available_space(),
            kind: disk.kind().to_owned().to_string(),
        }
    }
}

/// The Db struct contains the connections of the database.
#[derive(Serialize, ToSchema, ::ts_rs::TS)]
#[ts(export_to = "monitoring/")]
#[serde(rename_all = "camelCase")]
pub(crate) struct Db {
    /// The connections of the database.
    connections: Connections,
    /// The cache statistics.
    caches: Caches,
    /// Active per-user connection pools with their session counts.
    user_pools: Vec<UserSession>,
}

/// An active user session with its pool reference count.
#[derive(Serialize, ToSchema, ::ts_rs::TS)]
#[ts(export_to = "monitoring/")]
#[serde(rename_all = "camelCase")]
struct UserSession {
    /// The username.
    username: String,
    /// Number of concurrent sessions sharing this user's pool.
    sessions: u64,
}

/// The cache statistics struct.
#[derive(Serialize, ToSchema, ::ts_rs::TS)]
#[ts(export_to = "monitoring/")]
#[serde(rename_all = "camelCase")]
struct Caches {
    /// The number of cache accesses.
    pub accesses: u64,
    /// The number of cache hits.
    pub hits: u64,
    /// The number of cache misses.
    pub misses: u64,
    /// The number of cache entries.
    pub entries: u64,
    /// The cache hit rate.
    pub hit_rate: f64,
}

impl From<&CacheStats> for Caches {
    fn from(stats: &CacheStats) -> Self {
        Caches {
            accesses: stats.accesses,
            hits: stats.hits,
            misses: stats.misses,
            entries: stats.entries,
            hit_rate: stats.hit_rate,
        }
    }
}

/// The connections struct contains the current, idle and created connections.
#[derive(Serialize, ToSchema, ::ts_rs::TS)]
#[ts(export_to = "monitoring/")]
#[serde(rename_all = "camelCase")]
struct Connections {
    /// The total number of connections.
    total: u64,
    /// The number of connections that are currently not in use.
    idle: u64,
    /// The number of connections that are currently actively being used.
    used: u64,
    /// The number of connections that have been created.
    created: u64,
    /// The number of connections that have been closed due to a timeout.
    closed_idle_timeout: u64,
    /// The number of connections that have been closed due to max lifetime.
    closed_max_lifetime: u64,
    /// The number of connections that have been closed due to an error.
    closed_error: u64,
}

/// The AppInfo struct contains the current and peak memory usage.
#[derive(Serialize, ToSchema, ::ts_rs::TS)]
#[ts(export_to = "monitoring/")]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    /// The current memory usage.
    mem_current: usize,
    /// The peak memory usage.
    mem_max: usize,
}

#[cfg(test)]
mod tests {
    use super::Memory;
    use super::SysInfo;
    use ::std::time::Duration;
    use ::ts_rs::Config;
    use ::ts_rs::TS;

    #[test]
    fn export_bindings_contract_matches_json_numbers_and_duration() {
        let config = Config::from_env();
        let memory = Memory::decl(&config);
        assert!(memory.contains("total: number"));
        assert!(!memory.contains("bigint"));
        let system = SysInfo::decl(&config);
        assert!(system.contains("uptime: { secs: number; nanos: number }"));
        assert_eq!(
            ::serde_json::to_value(Duration::new(123, 456)).unwrap(),
            ::serde_json::json!({ "secs": 123, "nanos": 456 })
        );
    }
}
