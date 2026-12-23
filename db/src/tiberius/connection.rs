use ::bb8::ManageConnection;
use ::std::io::Error as IoError;
use ::std::io::ErrorKind;
use ::std::time::Duration;
use ::tiberius::Client;
use ::tiberius::Config;
use ::tiberius::error::Error as TiberiusError;
use ::tokio::net::TcpStream;
use ::tokio::time::timeout;
use ::tokio_util::compat::Compat;
use ::tokio_util::compat::TokioAsyncWriteCompatExt;

/// The type of a Tiberius connection.
pub type TiberiusClient = Client<Compat<TcpStream>>;

/// A connection manager for Tiberius connections.
pub struct TiberiusConnectionManager {
    /// The database configuration.
    config: Config,
    /// Deadline for one complete TCP connection and SQL Server handshake attempt.
    connection_timeout: Duration,
}

impl TiberiusConnectionManager {
    /// Creates a new `TiberiusConnectionManager`.
    ///
    /// # Arguments
    /// * `config` - The configuration for the Tiberius connection manager.
    /// * `connection_timeout` - The deadline for TCP connection and SQL Server handshake together.
    /// # Returns
    /// A new instance of `TiberiusConnectionManager`.
    pub fn new(config: Config, connection_timeout: Duration) -> TiberiusConnectionManager {
        TiberiusConnectionManager {
            config,
            connection_timeout,
        }
    }
}

/// Implements the `ManageConnection` trait for `TiberiusConnectionManager`.
/// This allows the connection manager to create, validate, and manage Tiberius connections.
impl ManageConnection for TiberiusConnectionManager {
    type Connection = TiberiusClient;
    type Error = TiberiusError;

    /// Establishes a new connection to the database. This implementation creates a new TCP stream and connects to
    /// the database using the provided configuration.
    async fn connect(&self) -> Result<Self::Connection, Self::Error> {
        create_client(&self.config, self.connection_timeout).await
    }

    /// Checks if the connection is valid. This implementation sends a simple query to the database.
    async fn is_valid(&self, connection: &mut Self::Connection) -> Result<(), Self::Error> {
        connection.simple_query("").await?.into_row().await?;
        Ok(())
    }

    /// Checks if the connection is broken. Tiberius does not expose a synchronous
    /// closed-flag on `Client`, so liveness detection is fully delegated to
    /// `is_valid`, which sends a probe query before each use.
    fn has_broken(&self, _connection: &mut Self::Connection) -> bool {
        false
    }
}

/// Creates a new Tiberius client connection using the provided configuration.
/// Disables the native handshake timer on a cloned configuration so only the combined deadline applies.
/// The caller's configuration remains unchanged.
/// # Arguments
/// * `config` - The configuration for the Tiberius connection.
/// * `connection_timeout` - The deadline for TCP connection and SQL Server handshake together.
/// # Returns
/// A result containing the Tiberius client connection or an error if the connection fails.
/// # Errors
/// This function will return an error if the TCP connection or Tiberius client connection fails.
/// Returns an I/O timeout error if TCP connection and the SQL Server handshake together exceed `connection_timeout`.
pub async fn create_client(config: &Config, connection_timeout: Duration) -> Result<TiberiusClient, TiberiusError> {
    timeout(connection_timeout, async {
        let tcp = TcpStream::connect(config.get_addr()).await?;
        tcp.set_nodelay(true)?;
        let mut client_config = config.clone();
        client_config.handshake_timeout(None);
        Client::connect(client_config, tcp.compat_write()).await
    })
    .await
    .map_err(|_| {
        IoError::new(
            ErrorKind::TimedOut,
            format!(
                "SQL Server connection timed out after {} seconds (TCP connection or handshake)",
                connection_timeout.as_secs_f64()
            ),
        )
    })?
}

#[cfg(test)]
mod tests {
    use super::TiberiusConnectionManager;
    use super::create_client;
    use ::bb8::ManageConnection;
    use ::std::io::ErrorKind;
    use ::std::time::Duration;
    use ::tiberius::Config;
    use ::tiberius::EncryptionLevel;
    use ::tiberius::error::Error as TiberiusError;
    use ::tokio::io::AsyncReadExt;
    use ::tokio::net::TcpListener;
    use ::tokio::sync::oneshot;
    use ::tokio::time::advance;
    use ::tokio::time::pause;
    use ::tokio::time::timeout;

    #[tokio::test]
    async fn stalled_sql_handshake_times_out_and_releases_the_tcp_connection() {
        let connection_timeout = Duration::from_secs(30);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut config = Config::new();
        config.host("127.0.0.1");
        config.port(listener.local_addr().unwrap().port());
        config.encryption(EncryptionLevel::NotSupported);
        // Even a caller-supplied native timeout must not override the combined connection deadline.
        config.handshake_timeout(Some(Duration::ZERO));

        let (started, handshake_started) = oneshot::channel();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut header = [0; 8];
            stream.read_exact(&mut header).await.unwrap();
            started.send(()).unwrap();
            // Never reply to pre-login; completion requires the timed-out client to close its socket.
            stream.read_to_end(&mut Vec::new()).await.unwrap();
        });
        let connection = tokio::spawn(async move {
            let manager = TiberiusConnectionManager::new(config, connection_timeout);
            let result = manager.connect().await;
            assert_eq!(manager.config.get_handshake_timeout(), Some(Duration::ZERO));
            result
        });
        timeout(Duration::from_secs(5), handshake_started)
            .await
            .expect("the local TCP connection must reach the SQL handshake")
            .unwrap();
        // The driver's timer uses wall-clock time, not Tokio's paused clock.
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(!connection.is_finished(), "the native handshake timer must be disabled");
        // Start virtual time only after real socket I/O, avoiding an early timeout before TCP connects.
        pause();
        advance(Duration::from_secs(16)).await;
        assert!(
            !connection.is_finished(),
            "the deadline must allow more than the native 15-second default"
        );
        advance(Duration::from_secs(14)).await;

        let error = timeout(Duration::from_secs(1), connection)
            .await
            .expect("the stalled handshake must finish at the connection deadline")
            .unwrap()
            .unwrap_err();
        match error {
            TiberiusError::Io { kind, message } => {
                assert_eq!(kind, ErrorKind::TimedOut);
                assert!(message.contains("30 seconds"));
                assert!(message.contains("handshake"));
            }
            error => panic!("expected an I/O timeout, got {error:?}"),
        }
        timeout(Duration::from_secs(1), server)
            .await
            .expect("the timed-out client must release its TCP socket")
            .unwrap();
    }

    #[tokio::test]
    async fn refused_tcp_connection_preserves_the_original_error() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut config = Config::new();
        config.host("127.0.0.1");
        config.port(listener.local_addr().unwrap().port());
        drop(listener);

        match create_client(&config, Duration::from_secs(3)).await.unwrap_err() {
            TiberiusError::Io { kind, .. } => assert_eq!(kind, ErrorKind::ConnectionRefused),
            error => panic!("expected the original connection refusal, got {error:?}"),
        }
    }
}
