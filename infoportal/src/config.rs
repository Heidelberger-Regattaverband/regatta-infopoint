use crate::built_info;
use crate::config::consts::DEFAULT_BIND_ADDRESS;
use ::db::tiberius_client::AuthMethod;
use ::db::tiberius_client::Config as TiberiusConfig;
use ::db::tiberius_client::EncryptionLevel;
use ::dotenv::dotenv;
use ::secret_string::SecretString;
use ::std::env;
use ::std::fmt::Display;
use ::std::str::FromStr;
use ::std::sync::LazyLock;
use ::std::time::Duration;
use ::thiserror::Error;
use ::tracing::info;
use ::tracing_subscriber::EnvFilter;
use ::tracing_subscriber::prelude::*;

/// The global configuration instance. The configuration is initialized once and can be accessed globally.
pub static CONFIG: LazyLock<Config> = LazyLock::new(|| Config::init().expect("Failed to initialize configuration"));

/// The configuration of the server. The configuration is read from the environment.
/// The configuration is a singleton and initialized once. The configuration can be accessed by calling `Config::get()`.
pub struct Config {
    /// The port the HTTP server is listening on. Defaults to `8080`.
    /// The port can be set by setting the environment variable `HTTP_PORT`.
    http_port: u16,
    /// The port the HTTPS server is listening on. Defaults to `8443`.
    /// The port can be set by setting the environment variable `HTTPS_PORT`.
    https_port: u16,
    /// The path to the HTTPS certificate. Defaults to `./ssl/cert.pem`.
    /// The path can be set by setting the environment variable `HTTPS_CERT_PATH`.
    pub https_cert_path: String,
    /// The path to the HTTPS key. Defaults to `./ssl/key.pem`.
    /// The path can be set by setting the environment variable `HTTPS_KEY_PATH`.
    pub https_key_path: String,
    /// The maximum number of requests per interval.
    /// The maximum number of requests can be set by setting the environment variable `HTTP_RL_MAX_REQUESTS`.
    http_rl_max_requests: u64,
    /// The rate interval in seconds. The rate interval can be set by setting the environment variable `HTTP_RL_INTERVAL`.
    http_rl_interval: u64,
    /// The number of HTTP workers. The number of HTTP workers can be set by setting the environment variable `HTTP_WORKERS`.
    pub http_workers: Option<usize>,
    /// The database host. The database host can be set by setting the environment variable `DB_HOST`.
    pub db_host: String,
    /// The database port. The database port can be set by setting the environment variable `DB_PORT`.
    pub db_port: u16,
    /// The database name. The database name can be set by setting the environment variable `DB_NAME`.
    pub db_name: String,
    /// The database user. The database user can be set by setting the environment variable `DB_USER`.
    pub db_user: String,
    /// The database password. The database password can be set by setting the environment variable `DB_PASSWORD`.
    pub db_password: SecretString<String>,
    /// Whether the database connection should be encrypted. Defaults to `false`.
    /// The database encryption can be set by setting the environment variable `DB_ENCRYPTION`.
    pub db_encryption: bool,
    /// The maximum number of connections in the database pool.
    /// The maximum number of connections can be set by setting the environment variable `DB_POOL_MAX_SIZE`.
    pub db_pool_max_size: u32,
    /// The minimum number of idle connections in the database pool.
    /// The minimum number of idle connections can be set by setting the environment variable `DB_POOL_MIN_IDLE`.
    pub db_pool_min_idle: u32,
    /// Deadline for TCP connection and SQL Server handshake together, configured by `DB_CONNECTION_TIMEOUT` in seconds.
    /// Defaults to 10 seconds; zero is invalid.
    pub db_connection_timeout: Duration,
    /// The ID of the active regatta. The ID of the active regatta can be set by setting the environment variable `ACTIVE_REGATTA_ID`.
    pub active_regatta_id: Option<i32>,
    /// The cache TTL in seconds. The cache TTL can be set by setting the environment variable `CACHE_TTL`.
    pub cache_ttl: u64,
    /// The Aquarius host. The Aquarius host can be set by setting the environment variable `AQUARIUS_HOST`. Defaults to `aquarius`.
    pub aquarius_host: String,
    /// The Aquarius port. The Aquarius port can be set by setting the environment variable `AQUARIUS_PORT`. Defaults to `2048`.
    pub aquarius_port: u16,
    /// The connection timeout for the Aquarius client in milliseconds. The timeout can be set by setting the environment variable `AQUARIUS_TIMEOUT`.
    /// Defaults to `500`.
    pub aquarius_timeout: u16,
    /// The port for the internal metrics server, bound to 0.0.0.0. Defaults to `9090`.
    /// The port can be set by setting the environment variable `METRICS_PORT`.
    metrics_http_port: u16,
}

impl Config {
    /// Returns the HTTP binding configuration of the server.
    pub fn get_http_bind(&self) -> (&str, u16) {
        (DEFAULT_BIND_ADDRESS, self.http_port)
    }

    /// Returns the HTTPS binding configuration of the server.
    pub fn get_https_bind(&self) -> (&str, u16) {
        (DEFAULT_BIND_ADDRESS, self.https_port)
    }

    /// Returns the binding for the internal-only metrics server (always 0.0.0.0).
    pub fn get_metrics_bind(&self) -> (&str, u16) {
        (DEFAULT_BIND_ADDRESS, self.metrics_http_port)
    }

    /// Returns the rate limiter configuration taken from the environment.
    pub fn get_rate_limiter_config(&self) -> (u64, u64) {
        (self.http_rl_max_requests, self.http_rl_interval)
    }

    /// Returns the database configuration required by the tiberius client.
    pub fn get_db_config(&self) -> TiberiusConfig {
        self.get_db_config_for_user(&self.db_user, self.db_password.value())
    }

    /// Returns the database configuration required by the tiberius client.
    pub fn get_db_config_for_user(&self, user: &str, password: &str) -> TiberiusConfig {
        let mut config = TiberiusConfig::new();
        config.host(&self.db_host);
        config.port(self.db_port);
        config.database(&self.db_name);
        config.authentication(AuthMethod::sql_server(user, password));
        if self.db_encryption {
            config.encryption(EncryptionLevel::Required);
            config.trust_cert();
        } else {
            config.encryption(EncryptionLevel::NotSupported);
        }
        config
    }

    /// Initializes the configuration by reading variables from the environment.
    fn init() -> Result<Self, ConfigError> {
        dotenv().ok();
        let stdout_log = tracing_subscriber::fmt::layer().with_ansi(true).compact();
        tracing_subscriber::registry()
            .with(stdout_log)
            .with(EnvFilter::from_default_env())
            .init();
        info!(
            time = built_info::BUILT_TIME_UTC,
            commit = built_info::GIT_COMMIT_HASH.unwrap_or_default(),
            head_ref = built_info::GIT_HEAD_REF.unwrap_or_default(),
            "Build details:",
        );

        let config = Config {
            http_port: Self::parse_env_var(consts::HTTP_PORT, consts::DEFAULT_HTTP_PORT)?,
            https_port: Self::parse_env_var(consts::HTTPS_PORT, consts::DEFAULT_HTTPS_PORT)?,
            https_cert_path: env::var(consts::HTTPS_CERT_PATH)
                .unwrap_or_else(|_| consts::DEFAULT_SSL_CERT_PATH.to_string()),
            https_key_path: env::var(consts::HTTPS_KEY_PATH)
                .unwrap_or_else(|_| consts::DEFAULT_SSL_KEY_PATH.to_string()),
            http_rl_max_requests: Self::parse_env_var(
                consts::HTTP_RL_MAX_REQUESTS,
                consts::DEFAULT_HTTP_RL_MAX_REQUESTS,
            )?,
            http_rl_interval: Self::parse_env_var(consts::HTTP_RL_INTERVAL, consts::DEFAULT_HTTP_RL_INTERVAL)?,
            http_workers: Self::parse_optional_env_var(consts::HTTP_WORKERS),
            db_host: Self::get_required_env_var(consts::DB_HOST)?,
            db_port: Self::parse_env_var(consts::DB_PORT, consts::DEFAULT_DB_PORT)?,
            db_name: Self::get_required_env_var(consts::DB_NAME)?,
            db_user: Self::get_required_env_var(consts::DB_USER)?,
            db_password: SecretString::from(Self::get_required_env_var(consts::DB_PASSWORD)?),
            db_encryption: Self::parse_env_var(consts::DB_ENCRYPTION, consts::DEFAULT_DB_ENCRYPTION)?,
            db_pool_max_size: Self::parse_env_var(consts::DB_POOL_MAX_SIZE, consts::DEFAULT_DB_POOL_MAX_SIZE)?,
            db_pool_min_idle: Self::parse_env_var(consts::DB_POOL_MIN_IDLE, consts::DEFAULT_DB_POOL_MIN_IDLE)?,
            db_connection_timeout: Self::connection_timeout(Self::parse_env_var(
                consts::DB_CONNECTION_TIMEOUT,
                consts::DEFAULT_DB_CONNECTION_TIMEOUT,
            )?)?,
            active_regatta_id: Self::parse_optional_env_var(consts::ACTIVE_REGATTA_ID),
            cache_ttl: Self::parse_env_var(consts::CACHE_TTL, consts::DEFAULT_CACHE_TTL)?,
            aquarius_host: env::var(consts::AQUARIUS_HOST)
                .unwrap_or_else(|_| consts::DEFAULT_AQUARIUS_HOST.to_string()),
            aquarius_port: Self::parse_env_var(consts::AQUARIUS_PORT, consts::DEFAULT_AQUARIUS_PORT)?,
            aquarius_timeout: Self::parse_env_var(consts::AQUARIUS_TIMEOUT, consts::DEFAULT_AQUARIUS_TIMEOUT)?,
            metrics_http_port: Self::parse_env_var(consts::METRICS_HTTP_PORT, consts::DEFAULT_METRICS_HTTP_PORT)?,
        };
        // Validate database configuration values
        Self::validate_db_config(
            &config.db_host,
            config.db_port,
            config.db_pool_max_size,
            config.db_pool_min_idle,
        )?;
        // Validate cache TTL
        Self::validate_cache_ttl(config.cache_ttl)?;
        info!(
            host = config.db_host,
            port = config.db_port,
            encryption = config.db_encryption,
            name = config.db_name,
            user = config.db_user,
            pool_max_size = config.db_pool_max_size,
            pool_min_idle = config.db_pool_min_idle,
            connection_timeout_in_secs = config.db_connection_timeout.as_secs(),
            "Database:"
        );
        info!(
            active_regatta_id = config.active_regatta_id,
            cache_ttl = config.cache_ttl,
            "Aquarius DB:"
        );
        info!(
            https_port = config.https_port,
            http_port = config.http_port,
            "Server is listening on:",
        );
        info!(
            max_requests = config.http_rl_max_requests,
            interval_in_secs = config.http_rl_interval,
            "HTTP/S rate limiter:",
        );
        info!(
            host = config.aquarius_host,
            port = config.aquarius_port,
            timeout_in_ms = config.aquarius_timeout,
            "Aquarius Client:"
        );
        info!(http_port = config.metrics_http_port, "Metrics server is listening on:");

        Ok(config)
    }

    // Private helper methods

    /// Converts a configured positive number of seconds into a connection deadline.
    ///
    /// # Arguments
    /// * `seconds` - The parsed `DB_CONNECTION_TIMEOUT` value, or its default.
    /// # Returns
    /// The duration used for both TCP connection and SQL Server handshake together.
    /// # Errors
    /// Returns an invalid-value error when the configured timeout is zero.
    fn connection_timeout(seconds: u32) -> Result<Duration, ConfigError> {
        if seconds == 0 {
            return Err(ConfigError::InvalidValue {
                var_name: consts::DB_CONNECTION_TIMEOUT.to_owned(),
                reason: "Database connection timeout must be greater than 0 seconds".to_owned(),
            });
        }
        Ok(Duration::from_secs(u64::from(seconds)))
    }

    /// Validates database configuration values - using constants
    fn validate_db_config(host: &str, port: u16, pool_max_size: u32, pool_min_idle: u32) -> Result<(), ConfigError> {
        // Validate host is not empty
        if host.trim().is_empty() {
            return Err(ConfigError::InvalidValue {
                var_name: consts::DB_HOST.to_string(),
                reason: "Database host cannot be empty".to_string(),
            });
        }

        // Validate port range
        if port == 0 {
            return Err(ConfigError::InvalidValue {
                var_name: consts::DB_PORT.to_string(),
                reason: "Database port cannot be 0".to_string(),
            });
        }

        // Validate pool configuration
        if pool_max_size == 0 {
            return Err(ConfigError::InvalidValue {
                var_name: consts::DB_POOL_MAX_SIZE.to_string(),
                reason: "Database pool max size must be greater than 0".to_string(),
            });
        }

        if pool_min_idle > pool_max_size {
            return Err(ConfigError::InvalidValue {
                var_name: consts::DB_POOL_MIN_IDLE.to_string(),
                reason: format!(
                    "Database pool min idle ({}) cannot be greater than max size ({})",
                    pool_min_idle, pool_max_size
                ),
            });
        }

        Ok(())
    }

    /// Validates cache TTL value - using constants
    fn validate_cache_ttl(ttl: u64) -> Result<(), ConfigError> {
        if ttl == 0 {
            return Err(ConfigError::InvalidValue {
                var_name: consts::CACHE_TTL.to_string(),
                reason: "Cache TTL must be greater than 0 seconds".to_string(),
            });
        }

        if ttl > consts::CACHE_TTL_MAX_RECOMMENDED {
            return Err(ConfigError::InvalidValue {
                var_name: consts::CACHE_TTL.to_string(),
                reason: format!(
                    "Cache TTL ({} seconds) is very high, maximum recommended is {} seconds (1 hour)",
                    ttl,
                    consts::CACHE_TTL_MAX_RECOMMENDED
                ),
            });
        }

        Ok(())
    }

    /// Helper function to parse environment variable with proper error handling
    fn parse_env_var<T: FromStr>(var_name: &str, default: T) -> Result<T, ConfigError>
    where
        T::Err: Display,
    {
        let value = env::var(var_name);
        match value {
            Ok(value) => value.trim().parse().map_err(|e: T::Err| ConfigError::ParseError {
                var_name: var_name.to_string(),
                value,
                error: e.to_string(),
            }),
            Err(_) => Ok(default), // use default if variable is not set
        }
    }

    /// Helper function to get required environment variable
    fn get_required_env_var(var_name: &str) -> Result<String, ConfigError> {
        env::var(var_name).map_err(|_| ConfigError::MissingRequired(var_name.to_string()))
    }

    /// Helper function to parse optional environment variable with better error handling
    fn parse_optional_env_var<T: FromStr>(var_name: &str) -> Option<T> {
        match env::var(var_name) {
            Ok(value) => {
                let parsed: Result<T, _> = value.parse();
                if parsed.is_ok() { parsed.ok() } else { None }
            }
            Err(_) => None,
        }
    }
}

/// Configuration error type for better error handling
#[derive(Debug, Error)]
enum ConfigError {
    /// Environment variable parsing error
    #[error("Failed to parse environment variable '{var_name}' with value '{value}': {error}")]
    ParseError {
        var_name: String,
        value: String,
        error: String,
    },
    /// Missing required environment variable
    #[error("Required environment variable '{0}' is not set")]
    MissingRequired(String),
    /// Invalid configuration value
    #[error("Invalid value for environment variable '{var_name}': {reason}")]
    InvalidValue { var_name: String, reason: String },
}

/// Constants module for better organization and maintainability
mod consts {
    // Environment variable names
    pub(super) const HTTP_PORT: &str = "HTTP_PORT";
    pub(super) const HTTP_WORKERS: &str = "HTTP_WORKERS";
    pub(super) const HTTPS_PORT: &str = "HTTPS_PORT";
    pub(super) const HTTPS_CERT_PATH: &str = "HTTPS_CERT_PATH";
    pub(super) const HTTPS_KEY_PATH: &str = "HTTPS_KEY_PATH";
    pub(super) const HTTP_RL_MAX_REQUESTS: &str = "HTTP_RL_MAX_REQUESTS";
    pub(super) const HTTP_RL_INTERVAL: &str = "HTTP_RL_INTERVAL";
    pub(super) const DB_HOST: &str = "DB_HOST";
    pub(super) const DB_PORT: &str = "DB_PORT";
    pub(super) const DB_NAME: &str = "DB_NAME";
    pub(super) const DB_USER: &str = "DB_USER";
    pub(super) const DB_PASSWORD: &str = "DB_PASSWORD";
    pub(super) const DB_ENCRYPTION: &str = "DB_ENCRYPTION";
    pub(super) const DB_POOL_MAX_SIZE: &str = "DB_POOL_MAX_SIZE";
    pub(super) const DB_POOL_MIN_IDLE: &str = "DB_POOL_MIN_IDLE";
    pub(super) const DB_CONNECTION_TIMEOUT: &str = "DB_CONNECTION_TIMEOUT";
    pub(super) const ACTIVE_REGATTA_ID: &str = "ACTIVE_REGATTA_ID";
    pub(super) const CACHE_TTL: &str = "CACHE_TTL";
    pub(super) const AQUARIUS_HOST: &str = "AQUARIUS_HOST";
    pub(super) const AQUARIUS_PORT: &str = "AQUARIUS_PORT";
    pub(super) const AQUARIUS_TIMEOUT: &str = "AQUARIUS_TIMEOUT";
    pub(super) const METRICS_HTTP_PORT: &str = "METRICS_HTTP_PORT";

    // Default values
    pub(super) const DEFAULT_BIND_ADDRESS: &str = "0.0.0.0";
    pub(super) const DEFAULT_HTTP_PORT: u16 = 8080;
    pub(super) const DEFAULT_HTTPS_PORT: u16 = 8443;
    pub(super) const DEFAULT_SSL_CERT_PATH: &str = "./ssl/cert.pem";
    pub(super) const DEFAULT_SSL_KEY_PATH: &str = "./ssl/key.pem";
    pub(super) const DEFAULT_HTTP_RL_MAX_REQUESTS: u64 = 500;
    pub(super) const DEFAULT_HTTP_RL_INTERVAL: u64 = 600;
    pub(super) const DEFAULT_DB_PORT: u16 = 1433;
    pub(super) const DEFAULT_DB_ENCRYPTION: bool = false;
    pub(super) const DEFAULT_DB_POOL_MAX_SIZE: u32 = 80;
    pub(super) const DEFAULT_DB_POOL_MIN_IDLE: u32 = 30;
    pub(super) const DEFAULT_DB_CONNECTION_TIMEOUT: u32 = 10;
    pub(super) const DEFAULT_CACHE_TTL: u64 = 60;
    pub(super) const DEFAULT_AQUARIUS_HOST: &str = "aquarius";
    pub(super) const DEFAULT_AQUARIUS_PORT: u16 = 2048;
    pub(super) const DEFAULT_AQUARIUS_TIMEOUT: u16 = 500;
    pub(super) const DEFAULT_METRICS_HTTP_PORT: u16 = 9090;

    // Validation limits
    pub(super) const CACHE_TTL_MAX_RECOMMENDED: u64 = 3600;
}

#[cfg(test)]
mod tests {
    use super::Config;
    use super::ConfigError;
    use super::consts;
    use ::std::time::Duration;

    #[test]
    fn connection_timeout_defaults_to_ten_seconds() {
        assert_eq!(
            Config::connection_timeout(consts::DEFAULT_DB_CONNECTION_TIMEOUT).unwrap(),
            Duration::from_secs(10)
        );
    }

    #[test]
    fn connection_timeout_accepts_positive_overrides() {
        for seconds in [1, 3, 30, 3600] {
            assert_eq!(
                Config::connection_timeout(seconds).unwrap(),
                Duration::from_secs(u64::from(seconds))
            );
        }
    }

    #[test]
    fn connection_timeout_rejects_zero() {
        assert!(matches!(
            Config::connection_timeout(0),
            Err(ConfigError::InvalidValue { var_name, .. }) if var_name == consts::DB_CONNECTION_TIMEOUT
        ));
    }
}
