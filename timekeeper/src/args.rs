use ::clap::Parser;

pub mod built_info {
    // The file has been placed there by the build script.
    include!(concat!(env!("OUT_DIR"), "/built.rs"));
}

#[derive(Parser)]
#[command(name = built_info::PKG_NAME)]
#[command(version = built_info::PKG_VERSION)]
#[command(about = built_info::PKG_DESCRIPTION, long_about = None)]
pub(crate) struct Args {
    /// The host to connect to
    #[arg(long, default_value = "aquarius")]
    pub(crate) host: String,

    /// The port to connect to
    #[arg(long, default_value = "2048")]
    pub(crate) port: u16,

    /// The connection timeout in milliseconds
    #[arg(long, default_value = "500")]
    pub(crate) timeout: u16,

    /// The regatta to time; defaults to the latest regatta in the database
    #[arg(long)]
    pub(crate) regatta_id: Option<i32>,

    /// The database host
    #[arg(long, default_value = "data")]
    pub(crate) db_host: String,

    /// The database port
    #[arg(long, default_value = "1433")]
    pub(crate) db_port: u16,

    /// The deadline for database TCP connection and SQL Server handshake together, in seconds
    #[arg(long, default_value = "10", value_parser = clap::value_parser!(u32).range(1..))]
    pub(crate) db_connection_timeout: u32,

    /// The database name
    #[arg(long, default_value = "Regatta_Test")]
    pub(crate) db_name: String,

    /// The database user
    #[arg(long, default_value = "")]
    pub(crate) db_user: String,

    /// The database password
    #[arg(long, default_value = "")]
    pub(crate) db_password: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_args() {
        let args = Args::parse();
        assert_eq!(args.host, "aquarius");
        assert_eq!(args.port, 2048);
        assert_eq!(args.timeout, 500);
        assert_eq!(args.db_name, "Regatta_Test");
        assert_eq!(args.db_host, "data");
        assert_eq!(args.db_port, 1433);
        assert_eq!(args.db_connection_timeout, 10);
        assert_eq!(args.regatta_id, None);
    }

    #[test]
    fn test_regatta_id() {
        let args = Args::try_parse_from(["timekeeper", "--regatta-id", "17"]).unwrap();
        assert_eq!(args.regatta_id, Some(17));
    }

    #[test]
    fn database_connection_timeout_accepts_positive_overrides() {
        let args = Args::try_parse_from(["timekeeper", "--db-connection-timeout", "30"]).unwrap();
        assert_eq!(args.db_connection_timeout, 30);
    }

    #[test]
    fn database_connection_timeout_rejects_invalid_values() {
        for value in ["0", "-1", "invalid"] {
            assert!(Args::try_parse_from(["timekeeper", "--db-connection-timeout", value]).is_err());
        }
    }
}
