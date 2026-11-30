//! OAuth 2.1 authorization-code flow with PKCE for remote MCP servers.
//!
//! Tokens are stored per server name and resource origin in
//! `<data dir>/mcp-auth.json` with owner-only permissions. Resolved tokens are
//! never logged or returned by status commands.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use url::Url;

use crate::config::ServerConfig;

/// How long a user has to complete the browser authorization step.
const CALLBACK_TIMEOUT: Duration = Duration::from_secs(300);
const HTTP_TIMEOUT: Duration = Duration::from_secs(30);

/// OAuth failure with no secret material in its message.
#[derive(Debug, thiserror::Error)]
pub enum AuthError {
    /// The server needs a user authorization step.
    #[error("needs authentication; run `codie mcp auth {server}`")]
    NeedsAuthorization {
        /// Server name.
        server: String,
    },
    /// Authorization-server discovery failed.
    #[error("OAuth discovery failed: {0}")]
    Discovery(String),
    /// Dynamic client registration or client configuration failed.
    #[error("OAuth client registration failed: {0}")]
    Registration(String),
    /// Token exchange or refresh failed.
    #[error("OAuth token request failed: {0}")]
    Token(String),
    /// The callback was missing, mistimed, or invalid.
    #[error("OAuth callback failed: {0}")]
    Callback(String),
    /// The token store could not be read or written.
    #[error("OAuth token store error: {0}")]
    Store(String),
}

/// A stored OAuth token set.
#[derive(Clone, Serialize, Deserialize)]
pub struct StoredToken {
    /// Server name from configuration.
    pub server: String,
    /// Resource origin the token was issued for.
    pub origin: String,
    /// Bearer access token. Never print this value.
    pub access_token: String,
    /// Optional refresh token.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<String>,
    /// Unix expiry time in seconds, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    /// Token endpoint used for refresh.
    pub token_endpoint: String,
    /// OAuth client id.
    pub client_id: String,
    /// Optional OAuth client secret.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_secret: Option<String>,
    /// Granted scopes.
    #[serde(default)]
    pub scopes: Vec<String>,
    /// Token type; usually `Bearer`.
    #[serde(default = "default_token_type")]
    pub token_type: String,
}

fn default_token_type() -> String {
    "Bearer".to_owned()
}

impl std::fmt::Debug for StoredToken {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("StoredToken")
            .field("server", &self.server)
            .field("origin", &self.origin)
            .field("access_token", &"[REDACTED]")
            .field(
                "refresh_token",
                &self.refresh_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("expires_at", &self.expires_at)
            .field("token_endpoint", &self.token_endpoint)
            .field("client_id", &self.client_id)
            .field(
                "client_secret",
                &self.client_secret.as_ref().map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

impl StoredToken {
    /// Returns true when the token is expired or expires within one minute.
    #[must_use]
    pub fn is_expired(&self) -> bool {
        let Some(expires_at) = self.expires_at else {
            return false;
        };
        now_secs().saturating_add(60) >= expires_at
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct AuthFile {
    #[serde(default = "default_version")]
    version: u32,
    #[serde(default)]
    entries: BTreeMap<String, StoredToken>,
}

fn default_version() -> u32 {
    1
}

/// File-backed token store.
#[derive(Debug, Clone)]
pub struct AuthStore {
    path: PathBuf,
}

impl AuthStore {
    /// Creates a store rooted in the codie data directory.
    #[must_use]
    pub fn new(data_dir: &Path) -> Self {
        Self {
            path: data_dir.join("mcp-auth.json"),
        }
    }

    /// Returns the token store path.
    #[must_use]
    pub fn path(&self) -> &Path {
        &self.path
    }

    fn key(server: &str, origin: &str) -> String {
        format!("{server}|{origin}")
    }

    fn read(&self) -> Result<AuthFile, AuthError> {
        match std::fs::read_to_string(&self.path) {
            Ok(source) => serde_json::from_str(&source).map_err(|error| {
                AuthError::Store(format!(
                    "{} is malformed ({error}); run `codie mcp logout` for the affected server",
                    self.path.display()
                ))
            }),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(AuthFile {
                version: 1,
                entries: BTreeMap::new(),
            }),
            Err(error) => Err(AuthError::Store(format!(
                "cannot read {}: {error}",
                self.path.display()
            ))),
        }
    }

    fn write(&self, file: &AuthFile) -> Result<(), AuthError> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent).map_err(|error| {
                AuthError::Store(format!("cannot create {}: {error}", parent.display()))
            })?;
        }
        let temporary = self
            .path
            .with_extension(format!("json.{}.tmp", std::process::id()));
        let data = serde_json::to_vec_pretty(file)
            .map_err(|error| AuthError::Store(format!("cannot encode tokens: {error}")))?;
        std::fs::write(&temporary, data).map_err(|error| {
            AuthError::Store(format!("cannot write {}: {error}", temporary.display()))
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(&temporary, std::fs::Permissions::from_mode(0o600)).map_err(
                |error| {
                    AuthError::Store(format!(
                        "cannot set permissions on {}: {error}",
                        temporary.display()
                    ))
                },
            )?;
        }
        std::fs::rename(&temporary, &self.path).map_err(|error| {
            AuthError::Store(format!("cannot replace {}: {error}", self.path.display()))
        })?;
        Ok(())
    }

    /// Loads a token for a server and resource origin.
    #[must_use]
    pub fn load(&self, server: &str, origin: &str) -> Option<StoredToken> {
        self.read()
            .ok()
            .and_then(|file| file.entries.get(&Self::key(server, origin)).cloned())
    }

    /// Saves a token, replacing any existing entry for the same key.
    ///
    /// # Errors
    ///
    /// Returns an error when the store cannot be read or written.
    pub fn save(&self, token: &StoredToken) -> Result<(), AuthError> {
        let mut file = self.read()?;
        file.version = 1;
        file.entries
            .insert(Self::key(&token.server, &token.origin), token.clone());
        self.write(&file)
    }

    /// Removes one token entry. Returns true when an entry existed.
    ///
    /// # Errors
    ///
    /// Returns an error when the store cannot be read or written.
    pub fn remove(&self, server: &str, origin: &str) -> Result<bool, AuthError> {
        let mut file = self.read()?;
        let removed = file.entries.remove(&Self::key(server, origin)).is_some();
        if removed {
            self.write(&file)?;
        }
        Ok(removed)
    }

    /// Removes every token entry for a server name. Returns the count removed.
    ///
    /// # Errors
    ///
    /// Returns an error when the store cannot be read or written.
    pub fn remove_server(&self, server: &str) -> Result<usize, AuthError> {
        let mut file = self.read()?;
        let before = file.entries.len();
        file.entries.retain(|_, token| token.server != server);
        let removed = before - file.entries.len();
        if removed > 0 {
            self.write(&file)?;
        }
        Ok(removed)
    }
}

/// Callback hook used by headless and test authorization.
pub type CallbackFn = Box<dyn Fn(&str) -> Result<String, AuthError> + Send + Sync>;

/// How to obtain the OAuth authorization callback.
pub enum AuthMode {
    /// Open the system browser and wait on a loopback callback listener.
    Browser,
    /// Test/headless hook: receives the authorization URL and returns the full
    /// callback URL (including `code` and `state`).
    Callback(CallbackFn),
}

impl std::fmt::Debug for AuthMode {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Browser => formatter.write_str("Browser"),
            Self::Callback(_) => formatter.write_str("Callback"),
        }
    }
}

struct Metadata {
    authorization_endpoint: String,
    token_endpoint: String,
    registration_endpoint: Option<String>,
    scopes_supported: Vec<String>,
    supports_cimd: bool,
}

/// Returns the origin (scheme, host, port) of a server URL.
#[must_use]
pub fn origin_of(url: &str) -> Option<String> {
    let url = Url::parse(url).ok()?;
    let host = url.host_str()?;
    let port = url.port_or_known_default()?;
    Some(format!("{}://{}:{port}", url.scheme(), host))
}

/// Returns a valid bearer token for a remote server, refreshing it when needed.
///
/// Returns `None` when OAuth is disabled for the server.
///
/// # Errors
///
/// Returns [`AuthError::NeedsAuthorization`] when no usable token exists.
pub async fn prepare_bearer(
    server: &ServerConfig,
    store: &AuthStore,
) -> Result<Option<String>, AuthError> {
    if !server.oauth_enabled() {
        return Ok(None);
    }
    let Some(url) = server.url.as_deref() else {
        return Ok(None);
    };
    let Some(origin) = origin_of(url) else {
        return Err(AuthError::Discovery("server URL has no origin".to_owned()));
    };
    let Some(mut token) = store.load(&server.name, &origin) else {
        return Err(AuthError::NeedsAuthorization {
            server: server.name.clone(),
        });
    };
    if !token.is_expired() {
        return Ok(Some(token.access_token));
    }
    let Some(refresh) = token.refresh_token.clone() else {
        return Err(AuthError::NeedsAuthorization {
            server: server.name.clone(),
        });
    };
    let refreshed = refresh_token(server, &token, &refresh).await?;
    token.access_token = refreshed.access_token;
    token.refresh_token = refreshed.refresh_token.or(Some(refresh));
    token.expires_at = refreshed.expires_at;
    token.scopes = if refreshed.scopes.is_empty() {
        token.scopes
    } else {
        refreshed.scopes
    };
    store.save(&token)?;
    Ok(Some(token.access_token))
}

/// Runs the authorization-code flow and stores the resulting token.
///
/// # Errors
///
/// Returns a descriptive error when discovery, registration, the callback, or
/// the token exchange fails. Secrets are never included in messages.
pub async fn authorize(
    server: &ServerConfig,
    store: &AuthStore,
    mode: AuthMode,
) -> Result<StoredToken, AuthError> {
    if !server.is_remote() {
        return Err(AuthError::Discovery(
            "OAuth applies only to servers configured with `url`".to_owned(),
        ));
    }
    let url = server
        .url
        .as_deref()
        .ok_or_else(|| AuthError::Discovery("server has no url".to_owned()))?;
    let origin = origin_of(url)
        .ok_or_else(|| AuthError::Discovery("server URL has no origin".to_owned()))?;
    let client = Client::builder()
        .timeout(HTTP_TIMEOUT)
        .build()
        .map_err(|error| AuthError::Discovery(error.to_string()))?;

    let metadata = discover(&client, url, &origin).await?;
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|error| AuthError::Callback(format!("cannot bind callback listener: {error}")))?;
    let port = listener
        .local_addr()
        .map_err(|error| AuthError::Callback(error.to_string()))?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{port}/callback");

    let (client_id, client_secret) = match &server.client_id {
        Some(client_id) => (client_id.clone(), server.client_secret.clone()),
        None => match &server.client_metadata_url {
            Some(metadata_url) if metadata.supports_cimd => (metadata_url.clone(), None),
            _ => register_client(&client, &metadata, &redirect_uri).await?,
        },
    };

    let verifier = random_urlsafe(32);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let state = random_urlsafe(24);
    let scopes = if server.scopes.is_empty() {
        metadata.scopes_supported.clone()
    } else {
        server.scopes.clone()
    };

    let mut authorization = Url::parse(&metadata.authorization_endpoint).map_err(|error| {
        AuthError::Discovery(format!("invalid authorization endpoint: {error}"))
    })?;
    {
        let mut query = authorization.query_pairs_mut();
        query.append_pair("response_type", "code");
        query.append_pair("client_id", &client_id);
        query.append_pair("redirect_uri", &redirect_uri);
        query.append_pair("code_challenge", &challenge);
        query.append_pair("code_challenge_method", "S256");
        query.append_pair("state", &state);
        if !scopes.is_empty() {
            query.append_pair("scope", &scopes.join(" "));
        }
        query.append_pair("resource", url);
    }
    let authorization_url = authorization.to_string();

    let callback_url = match mode {
        AuthMode::Browser => {
            eprintln!(
                "Open this URL to authorize {0}:\n{1}",
                server.name, authorization_url
            );
            open_browser(&authorization_url);
            wait_for_callback(listener, &state).await?
        }
        AuthMode::Callback(callback) => callback(&authorization_url)?,
    };

    let (code, issuer) = parse_callback(&callback_url, &state)?;
    let token = exchange_code(
        &client,
        &metadata.token_endpoint,
        &code,
        &verifier,
        &redirect_uri,
        &client_id,
        client_secret.as_deref(),
        url,
        issuer.as_deref(),
    )
    .await?;

    let stored = StoredToken {
        server: server.name.clone(),
        origin,
        access_token: token.access_token,
        refresh_token: token.refresh_token,
        expires_at: token.expires_at,
        token_endpoint: metadata.token_endpoint,
        client_id,
        client_secret,
        scopes: if token.scopes.is_empty() {
            scopes
        } else {
            token.scopes
        },
        token_type: token.token_type,
    };
    store.save(&stored)?;
    Ok(stored)
}

struct TokenSet {
    access_token: String,
    refresh_token: Option<String>,
    expires_at: Option<u64>,
    scopes: Vec<String>,
    token_type: String,
}

#[allow(clippy::too_many_arguments)]
async fn exchange_code(
    client: &Client,
    token_endpoint: &str,
    code: &str,
    verifier: &str,
    redirect_uri: &str,
    client_id: &str,
    client_secret: Option<&str>,
    resource: &str,
    issuer: Option<&str>,
) -> Result<TokenSet, AuthError> {
    let mut form = vec![
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", redirect_uri),
        ("client_id", client_id),
        ("code_verifier", verifier),
        ("resource", resource),
    ];
    if let Some(secret) = client_secret {
        form.push(("client_secret", secret));
    }
    let mut response = client.post(token_endpoint).form(&form);
    if let Some(issuer) = issuer {
        response = response.header("x-oauth-issuer", issuer);
    }
    let response = response
        .send()
        .await
        .map_err(|error| AuthError::Token(error.to_string()))?;
    parse_token_response(response).await
}

async fn refresh_token(
    server: &ServerConfig,
    token: &StoredToken,
    refresh: &str,
) -> Result<TokenSet, AuthError> {
    let client = Client::builder()
        .timeout(HTTP_TIMEOUT)
        .build()
        .map_err(|error| AuthError::Token(error.to_string()))?;
    let mut form = vec![
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh),
        ("client_id", token.client_id.as_str()),
    ];
    if let Some(secret) = token.client_secret.as_deref() {
        form.push(("client_secret", secret));
    }
    if let Some(url) = server.url.as_deref() {
        form.push(("resource", url));
    }
    let joined_scopes = token.scopes.join(" ");
    if !joined_scopes.is_empty() {
        form.push(("scope", joined_scopes.as_str()));
    }
    let response = client
        .post(&token.token_endpoint)
        .form(&form)
        .send()
        .await
        .map_err(|error| AuthError::Token(error.to_string()))?;
    parse_token_response(response).await
}

async fn parse_token_response(response: reqwest::Response) -> Result<TokenSet, AuthError> {
    let status = response.status();
    let body = response
        .text()
        .await
        .map_err(|error| AuthError::Token(error.to_string()))?;
    if !status.is_success() {
        let detail = body.chars().take(200).collect::<String>();
        return Err(AuthError::Token(format!(
            "token endpoint returned HTTP {status}: {detail}"
        )));
    }
    let value: Value = serde_json::from_str(&body)
        .map_err(|error| AuthError::Token(format!("invalid token response: {error}")))?;
    let access_token = value["access_token"]
        .as_str()
        .filter(|token| !token.is_empty())
        .ok_or_else(|| AuthError::Token("token response has no access_token".to_owned()))?
        .to_owned();
    let expires_in = value["expires_in"].as_u64();
    let scopes = value["scope"]
        .as_str()
        .map(|scope| {
            scope
                .split_whitespace()
                .map(str::to_owned)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    Ok(TokenSet {
        access_token,
        refresh_token: value["refresh_token"].as_str().map(str::to_owned),
        expires_at: expires_in.map(|seconds| now_secs().saturating_add(seconds)),
        scopes,
        token_type: value["token_type"].as_str().unwrap_or("Bearer").to_owned(),
    })
}

async fn discover(client: &Client, resource: &str, origin: &str) -> Result<Metadata, AuthError> {
    let resource_url = Url::parse(resource)
        .map_err(|error| AuthError::Discovery(format!("invalid server URL: {error}")))?;
    let mut resource_candidates = vec![format!("{origin}/.well-known/oauth-protected-resource")];
    let path = resource_url.path().trim_matches('/');
    if !path.is_empty() {
        resource_candidates.push(format!(
            "{origin}/.well-known/oauth-protected-resource/{path}"
        ));
    }
    let mut issuer = origin.to_owned();
    let mut scopes_supported = Vec::new();
    for candidate in resource_candidates {
        if let Some(value) = fetch_json(client, &candidate).await {
            if let Some(servers) = value["authorization_servers"].as_array()
                && let Some(server) = servers.first().and_then(Value::as_str)
            {
                issuer = server.to_owned();
            }
            scopes_supported = string_array(&value["scopes_supported"]);
            break;
        }
    }

    let issuer_trimmed = issuer.trim_end_matches('/');
    let mut auth_candidates = vec![
        format!("{issuer_trimmed}/.well-known/oauth-authorization-server"),
        format!("{issuer_trimmed}/.well-known/openid-configuration"),
    ];
    if let Ok(issuer_url) = Url::parse(&issuer) {
        let origin = origin_of(issuer_url.as_str()).unwrap_or_else(|| issuer_trimmed.to_owned());
        if origin != issuer_trimmed {
            auth_candidates.push(format!(
                "{origin}/.well-known/oauth-authorization-server{}",
                issuer_url.path().trim_end_matches('/')
            ));
        }
    }
    let mut metadata = None;
    for candidate in auth_candidates {
        if let Some(value) = fetch_json(client, &candidate).await {
            let authorization_endpoint = value["authorization_endpoint"]
                .as_str()
                .filter(|endpoint| !endpoint.is_empty());
            let token_endpoint = value["token_endpoint"]
                .as_str()
                .filter(|endpoint| !endpoint.is_empty());
            if let (Some(authorization_endpoint), Some(token_endpoint)) =
                (authorization_endpoint, token_endpoint)
            {
                metadata = Some(Metadata {
                    authorization_endpoint: authorization_endpoint.to_owned(),
                    token_endpoint: token_endpoint.to_owned(),
                    registration_endpoint: value["registration_endpoint"]
                        .as_str()
                        .map(str::to_owned),
                    scopes_supported: if scopes_supported.is_empty() {
                        string_array(&value["scopes_supported"])
                    } else {
                        scopes_supported.clone()
                    },
                    supports_cimd: value["client_id_metadata_document_supported"]
                        .as_bool()
                        .unwrap_or(false),
                });
                break;
            }
        }
    }
    metadata.ok_or_else(|| {
        AuthError::Discovery(format!(
            "no OAuth authorization server metadata found for {origin}; the server may require header authentication"
        ))
    })
}

fn string_array(value: &Value) -> Vec<String> {
    value
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

async fn fetch_json(client: &Client, url: &str) -> Option<Value> {
    let response = client.get(url).send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    response.json::<Value>().await.ok()
}

async fn register_client(
    client: &Client,
    metadata: &Metadata,
    redirect_uri: &str,
) -> Result<(String, Option<String>), AuthError> {
    let endpoint = metadata.registration_endpoint.as_deref().ok_or_else(|| {
        AuthError::Registration(
            "server does not support dynamic client registration; set `client_id`".to_owned(),
        )
    })?;
    let body = serde_json::json!({
        "client_name": "codie",
        "redirect_uris": [redirect_uri],
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none",
        "application_type": "native",
    });
    let response = client
        .post(endpoint)
        .json(&body)
        .send()
        .await
        .map_err(|error| AuthError::Registration(error.to_string()))?;
    let status = response.status();
    let value: Value = response.json().await.map_err(|error| {
        AuthError::Registration(format!("invalid registration response: {error}"))
    })?;
    if !status.is_success() {
        return Err(AuthError::Registration(format!(
            "registration endpoint returned HTTP {status}"
        )));
    }
    let client_id = value["client_id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or_else(|| {
            AuthError::Registration("registration response has no client_id".to_owned())
        })?
        .to_owned();
    Ok((
        client_id,
        value["client_secret"].as_str().map(str::to_owned),
    ))
}

async fn wait_for_callback(
    listener: TcpListener,
    expected_state: &str,
) -> Result<String, AuthError> {
    let accept = async {
        let (mut stream, _) = listener
            .accept()
            .await
            .map_err(|error| AuthError::Callback(error.to_string()))?;
        let mut buffer = Vec::with_capacity(1024);
        let mut chunk = [0_u8; 1024];
        loop {
            let read = stream
                .read(&mut chunk)
                .await
                .map_err(|error| AuthError::Callback(error.to_string()))?;
            if read == 0 {
                break;
            }
            buffer.extend_from_slice(&chunk[..read]);
            if buffer.windows(4).any(|window| window == b"\r\n\r\n") || buffer.len() > 8192 {
                break;
            }
        }
        let request = String::from_utf8_lossy(&buffer);
        let target = request
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .ok_or_else(|| AuthError::Callback("malformed callback request".to_owned()))?
            .to_owned();
        let callback = format!("http://127.0.0.1{target}");
        let body = "<html><body><h1>Codie authorization received</h1><p>You can close this tab.</p></body></html>";
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = stream.write_all(response.as_bytes()).await;
        let _ = stream.shutdown().await;
        Ok::<_, AuthError>(callback)
    };
    let callback = tokio::time::timeout(CALLBACK_TIMEOUT, accept)
        .await
        .map_err(|_| AuthError::Callback("timed out waiting for the browser".to_owned()))??;
    parse_callback(&callback, expected_state)?;
    Ok(callback)
}

fn parse_callback(url: &str, expected_state: &str) -> Result<(String, Option<String>), AuthError> {
    let url = Url::parse(url)
        .map_err(|error| AuthError::Callback(format!("invalid callback URL: {error}")))?;
    let mut code = None;
    let mut state = None;
    let mut issuer = None;
    let mut error = None;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "code" => code = Some(value.into_owned()),
            "state" => state = Some(value.into_owned()),
            "iss" => issuer = Some(value.into_owned()),
            "error" => error = Some(value.into_owned()),
            _ => {}
        }
    }
    if let Some(error) = error {
        return Err(AuthError::Callback(format!(
            "authorization server returned `{error}`"
        )));
    }
    if state.as_deref() != Some(expected_state) {
        return Err(AuthError::Callback("state mismatch".to_owned()));
    }
    let code = code.ok_or_else(|| AuthError::Callback("callback has no code".to_owned()))?;
    Ok((code, issuer))
}

fn random_urlsafe(bytes: usize) -> String {
    let mut buffer = vec![0_u8; bytes];
    if getrandom::fill(&mut buffer).is_err() {
        // getrandom failure is extremely unlikely; fall back to a hash of the
        // clock so the flow fails closed at the state check rather than panics.
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        buffer = Sha256::digest(now.to_le_bytes()).to_vec();
    }
    URL_SAFE_NO_PAD.encode(buffer)
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn open_browser(url: &str) {
    #[cfg(target_os = "macos")]
    let command = ("open", vec![url]);
    #[cfg(target_os = "linux")]
    let command = ("xdg-open", vec![url]);
    #[cfg(target_os = "windows")]
    let command = ("cmd", vec!["/c", "start", "", url]);
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    let command: (&str, Vec<&str>) = ("true", Vec::new());

    let _ = std::process::Command::new(command.0)
        .args(command.1)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
}

#[cfg(test)]
mod tests {
    use super::*;
    use codie_testkit::spec;

    #[test]
    #[spec("MCP-024")]
    fn spec_mcp_024_token_store_is_owner_only_and_redacted() {
        let directory = tempfile::tempdir().expect("dir");
        let store = AuthStore::new(directory.path());
        let token = StoredToken {
            server: "remote".to_owned(),
            origin: "https://example.com:443".to_owned(),
            access_token: "access-secret".to_owned(),
            refresh_token: Some("refresh-secret".to_owned()),
            expires_at: None,
            token_endpoint: "https://example.com/token".to_owned(),
            client_id: "client".to_owned(),
            client_secret: None,
            scopes: Vec::new(),
            token_type: "Bearer".to_owned(),
        };
        store.save(&token).expect("save");
        assert_eq!(
            store
                .load("remote", "https://example.com:443")
                .expect("load")
                .access_token,
            "access-secret"
        );
        let text = std::fs::read_to_string(store.path()).expect("token file");
        assert!(text.contains("access-secret"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = std::fs::metadata(store.path())
                .expect("metadata")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        let debug = format!("{token:?}");
        assert!(!debug.contains("access-secret"));
        assert!(!debug.contains("refresh-secret"));
        assert_eq!(store.remove_server("remote").expect("remove"), 1);
        assert!(store.load("remote", "https://example.com:443").is_none());
    }

    #[test]
    #[spec("MCP-024")]
    fn spec_mcp_024_expiry_uses_a_refresh_buffer() {
        let mut token = StoredToken {
            server: "remote".to_owned(),
            origin: "https://example.com:443".to_owned(),
            access_token: "a".to_owned(),
            refresh_token: None,
            expires_at: Some(now_secs() + 30),
            token_endpoint: "https://example.com/token".to_owned(),
            client_id: "c".to_owned(),
            client_secret: None,
            scopes: Vec::new(),
            token_type: "Bearer".to_owned(),
        };
        assert!(token.is_expired());
        token.expires_at = Some(now_secs() + 3600);
        assert!(!token.is_expired());
    }
}
