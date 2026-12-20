use crate::config::CONFIG;
use ::actix_web::HttpResponse;
use ::db::tiberius_client::Client;
use ::secret_string::SecretString;
use ::serde::Deserialize;
use ::serde::Serialize;
use ::tokio::net::TcpStream;
use ::tokio_util::compat::TokioAsyncWriteCompatExt;
use ::tracing::warn;
use ::utoipa::ToSchema;

/// The credentials struct contains the username and the password of the user.
/// The credentials are used to authenticate the user.
#[derive(Clone, Hash, PartialEq, Eq, Deserialize, ToSchema, ::ts_rs::TS)]
#[ts(export, export_to = "rest/")]
pub struct Credentials {
    /// The username of the user.
    pub username: String,
    /// The password of the user.
    #[schema(value_type = String, format = "Password")]
    #[ts(as = "String")]
    pub password: SecretString<String>,
}

/// The scope enum contains the possible scopes of the user.
/// The scope is used to determine the permissions of the user.
#[derive(Serialize, Default, ToSchema, ::ts_rs::TS)]
#[ts(export, export_to = "rest/")]
#[serde(rename_all = "camelCase")]
pub(crate) enum Scope {
    /// The user is a guest.
    #[default]
    Guest,
    /// The user is authenticated.
    User,
    /// The user is an administrator.
    Admin,
}

impl Scope {
    /// Determines the scope based on the username.
    pub(crate) fn from_username(username: &str) -> Self {
        match username {
            "sa" | "admin" => Scope::Admin,
            _ => Scope::User,
        }
    }
}

/// The user struct contains the username and the scope of the user.
#[derive(Serialize, ToSchema, ::ts_rs::TS)]
#[ts(export, export_to = "rest/")]
#[serde(rename_all = "camelCase")]
pub(crate) struct User {
    /// The username of the user.
    pub(crate) username: String,
    /// The scope of the user.
    pub(crate) scope: Scope,
}

impl User {
    /// Creates a new user with the given username and scope.
    /// # Arguments
    /// * `username` - The username of the user.
    /// * `scope` - The scope of the user.
    /// # Returns
    /// * `User` - The user.
    pub fn new(username: String, scope: Scope) -> Self {
        User { username, scope }
    }

    /// Creates a new user with scope guest.
    /// # Returns
    /// * `User` - The guest user.
    pub fn new_guest() -> Self {
        User {
            username: String::from("anonymous"),
            scope: Scope::Guest,
        }
    }

    /// Authenticates the user with the given credentials.
    /// # Arguments
    /// * `credentials` - The credentials of the user.
    /// # Returns
    /// * `Ok(User)` - The authenticated user.
    /// * `Err(HttpResponse)` - The error response.
    #[allow(clippy::result_large_err)]
    pub async fn authenticate(credentials: &Credentials) -> Result<Self, HttpResponse> {
        let username = credentials.username.trim().to_lowercase();

        // get database config with given credentials
        let db_cfg = CONFIG.get_db_config_for_user(&username, credentials.password.value());

        // then try to open a connection to the MS-SQL server ...
        let tcp = match TcpStream::connect(db_cfg.get_addr()).await {
            Ok(stream) => stream,
            Err(err) => {
                warn!(?err, "Failed to connect to database");
                return Err(HttpResponse::Unauthorized().json(User::new_guest()));
            }
        };

        // ... and connect with credentials
        if let Ok(client) = Client::connect(db_cfg, tcp.compat_write()).await {
            let _ = client.close().await;
            let scope = Scope::from_username(&username);
            Ok(User { username, scope })
        } else {
            Err(HttpResponse::Unauthorized().json(User::new_guest()))
        }
    }
}
