use oauth2::basic::BasicClient;
use oauth2::{
    AuthUrl, AuthorizationCode, ClientId, ClientSecret, CsrfToken, PkceCodeChallenge,
    RedirectUrl, Scope, TokenResponse, TokenUrl, RefreshToken
};
use serde_json::Value;
use tauri::command;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum CallbackDecision {
    /// Not provably this login attempt: answer 400 and keep waiting.
    Ignore,
    /// State matches and Google reported an error: honour the cancellation.
    Cancelled,
    /// State matches and a code is present: exchange it.
    Authorize(String),
}

fn classify_callback(params: &[(String, String)], expected_state: &str) -> CallbackDecision {
    let get = |key: &str| {
        params
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_str())
    };

    // Everything below is bound to the CSRF token first: a request that does not
    // prove it belongs to this login attempt must never end the wait.
    match get("state") {
        Some(state) if state == expected_state => {}
        _ => return CallbackDecision::Ignore,
    }

    if get("error").is_some() {
        return CallbackDecision::Cancelled;
    }

    match get("code") {
        Some(code) => CallbackDecision::Authorize(code.to_string()),
        None => CallbackDecision::Ignore,
    }
}

#[command]
pub async fn login_google_native() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(|| {
        const CREDENTIALS_JSON: &str = include_str!("../../wa_credential.json");
        let creds: serde_json::Value = serde_json::from_str(CREDENTIALS_JSON).map_err(|e| format!("Invalid wa_credential.json: {}", e))?;
        let client_id = ClientId::new(creds["installed"]["client_id"].as_str().ok_or("Missing client_id in wa_credential.json")?.to_string());
        let client_secret = ClientSecret::new(creds["installed"]["client_secret"].as_str().ok_or("Missing client_secret in wa_credential.json")?.to_string());
        let auth_url = AuthUrl::new("https://accounts.google.com/o/oauth2/v2/auth".to_string()).map_err(|e| format!("invalid AuthUrl: {e:?}"))?;
        let token_url = TokenUrl::new("https://oauth2.googleapis.com/token".to_string()).map_err(|e| format!("invalid TokenUrl: {e:?}"))?;

        // 1. Dynamic Port Binding
        let server = tiny_http::Server::http("127.0.0.1:0").map_err(|e| format!("Failed to start server: {}", e))?;
        let port = server.server_addr().to_ip().ok_or("server address has no IP")?.port();
        let redirect_uri = format!("http://127.0.0.1:{}", port);

        let client = BasicClient::new(client_id)
            .set_client_secret(client_secret)
            .set_auth_uri(auth_url)
            .set_token_uri(token_url)
            .set_redirect_uri(RedirectUrl::new(redirect_uri.clone()).map_err(|e| format!("invalid RedirectUrl: {e:?}"))?);

        let (pkce_challenge, pkce_verifier) = PkceCodeChallenge::new_random_sha256();
        let (auth_url, csrf_token) = client
            .authorize_url(CsrfToken::new_random)
            .add_scope(Scope::new("https://www.googleapis.com/auth/drive".to_string()))
            .add_scope(Scope::new("https://www.googleapis.com/auth/drive.appdata".to_string()))
            .add_scope(Scope::new("email".to_string()))
            .add_scope(Scope::new("profile".to_string()))
            .add_extra_param("access_type", "offline")
            .add_extra_param("prompt", "consent")
            .set_pkce_challenge(pkce_challenge)
            .url();

        open::that(auth_url.as_str()).map_err(|e| format!("Failed to open browser: {}", e))?;

        // 2. Timeout (5 minutes)
        let timeout = std::time::Duration::from_secs(300);
        let start_time = std::time::Instant::now();

        while start_time.elapsed() < timeout {
            // Check for requests every 500ms
            if let Ok(Some(request)) = server.recv_timeout(std::time::Duration::from_millis(500)) {
                let url = format!("{}{}", redirect_uri, request.url());
                let parsed_url = url::Url::parse(&url).map_err(|e| format!("Invalid redirect URL: {}", e))?;

                let params: Vec<(String, String)> = parsed_url
                    .query_pairs()
                    .map(|(key, value)| (key.into_owned(), value.into_owned()))
                    .collect();

                match classify_callback(&params, csrf_token.secret()) {
                    CallbackDecision::Ignore => {
                        // Not provably this login attempt: never end the wait.
                        let response = tiny_http::Response::from_string("Invalid authorization callback")
                            .with_status_code(400);
                        let _ = request.respond(response);
                        continue;
                    }
                    CallbackDecision::Cancelled => {
                        let response = tiny_http::Response::from_string("<html><body><script>window.close();</script></body></html>")
                            .with_header(tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"text/html; charset=utf-8"[..]).map_err(|e| format!("invalid Content-Type header: {e:?}"))?);
                        let _ = request.respond(response);
                        return Err("User cancelled authorization".to_string());
                    }
                    CallbackDecision::Authorize(code) => {
                        // 3. Auto-close HTML Response
                        let html_response = r#"
                        <!DOCTYPE html>
                        <html>
                        <head>
                            <meta charset="utf-8">
                            <title>Đăng nhập thành công</title>
                            <style>
                                body { font-family: -apple-system, system-ui, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; background-color: #f8f9fa; color: #202124; }
                                .container { text-align: center; padding: 40px; background: white; border-radius: 12px; box-shadow: 0 4px 12px rgba(0,0,0,0.1); }
                                h1 { font-size: 24px; margin-bottom: 12px; }
                                p { color: #5f6368; }
                            </style>
                        </head>
                        <body>
                            <div class="container">
                                <h1>Đăng nhập thành công!</h1>
                                <p>Cửa sổ này sẽ tự động đóng lại trong giây lát.</p>
                                <p>Nếu không, bạn có thể tự đóng cửa sổ này.</p>
                            </div>
                            <script>
                                setTimeout(() => window.close(), 100);
                            </script>
                        </body>
                        </html>
                    "#;

                        let response = tiny_http::Response::from_string(html_response)
                            .with_header(tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"text/html; charset=utf-8"[..]).map_err(|e| format!("invalid Content-Type header: {e:?}"))?);
                        let _ = request.respond(response);

                        let http_client = reqwest::blocking::Client::builder()
                            .redirect(reqwest::redirect::Policy::none())
                            .timeout(std::time::Duration::from_secs(30))
                            .build()
                            .map_err(|e| format!("failed to build oauth2 HTTP client: {e}"))?;

                        let token_result = client
                            .exchange_code(AuthorizationCode::new(code))
                            .set_pkce_verifier(pkce_verifier)
                            .request(&http_client);

                        match token_result {
                            Ok(token) => {
                                let access_token = token.access_token().secret().to_string();
                                let refresh_token = token.refresh_token().map(|t| t.secret().to_string());
                                let expires_in = token.expires_in().map(|d| d.as_secs());
                                return Ok(serde_json::json!({
                                    "access_token": access_token,
                                    "refresh_token": refresh_token,
                                    "expires_in": expires_in
                                }));
                            }
                            Err(e) => {
                                return Err(format!("Failed to exchange token: {:?}", e));
                            }
                        }
                    }
                }
            }
        }

        Err("Authorization timeout: user did not complete login within 5 minutes.".to_string())
    }).await.map_err(|e| format!("Task panicked: {}", e))?
}

#[command]
pub async fn refresh_google_token(refresh_token: String) -> Result<Value, String> {
    const CREDENTIALS_JSON: &str = include_str!("../../wa_credential.json");
    let creds: serde_json::Value = serde_json::from_str(CREDENTIALS_JSON).map_err(|e| format!("Invalid wa_credential.json: {}", e))?;
    let client_id = ClientId::new(creds["installed"]["client_id"].as_str().ok_or("Missing client_id in wa_credential.json")?.to_string());
    let client_secret = ClientSecret::new(creds["installed"]["client_secret"].as_str().ok_or("Missing client_secret in wa_credential.json")?.to_string());
    let token_url = TokenUrl::new("https://oauth2.googleapis.com/token".to_string()).unwrap();

    let client = BasicClient::new(client_id)
        .set_client_secret(client_secret)
        .set_auth_uri(AuthUrl::new("https://accounts.google.com/o/oauth2/v2/auth".to_string()).unwrap())
        .set_token_uri(token_url);

    let http_client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(12))
        .build()
        .map_err(|e| format!("failed to build oauth2 HTTP client: {e}"))?;

    let token_result = client
        .exchange_refresh_token(&RefreshToken::new(refresh_token))
        .request_async(&http_client)
        .await
        .map_err(|e| format!("Failed to refresh token: {:?}", e))?;

    let access_token = token_result.access_token().secret().to_string();
    let new_refresh_token = token_result.refresh_token().map(|t| t.secret().to_string());
    let expires_in = token_result.expires_in().map(|d| d.as_secs());

    Ok(serde_json::json!({
        "access_token": access_token,
        "refresh_token": new_refresh_token,
        "expires_in": expires_in
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXPECTED_STATE: &str = "expected-state";

    fn params(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn error_without_state_is_ignored() {
        let query = params(&[("error", "access_denied")]);
        assert_eq!(
            classify_callback(&query, EXPECTED_STATE),
            CallbackDecision::Ignore
        );
    }

    #[test]
    fn error_with_wrong_state_is_ignored() {
        let query = params(&[("error", "access_denied"), ("state", "attacker-state")]);
        assert_eq!(
            classify_callback(&query, EXPECTED_STATE),
            CallbackDecision::Ignore
        );
    }

    #[test]
    fn error_with_correct_state_is_cancelled() {
        let query = params(&[("error", "access_denied"), ("state", EXPECTED_STATE)]);
        assert_eq!(
            classify_callback(&query, EXPECTED_STATE),
            CallbackDecision::Cancelled
        );
    }

    #[test]
    fn no_params_is_ignored() {
        let query = params(&[]);
        assert_eq!(
            classify_callback(&query, EXPECTED_STATE),
            CallbackDecision::Ignore
        );
    }

    #[test]
    fn code_with_correct_state_is_authorized() {
        let query = params(&[("code", "auth-code"), ("state", EXPECTED_STATE)]);
        assert_eq!(
            classify_callback(&query, EXPECTED_STATE),
            CallbackDecision::Authorize("auth-code".to_string())
        );
    }

    #[test]
    fn code_with_wrong_state_is_ignored() {
        let query = params(&[("code", "auth-code"), ("state", "attacker-state")]);
        assert_eq!(
            classify_callback(&query, EXPECTED_STATE),
            CallbackDecision::Ignore
        );
    }

    #[test]
    fn code_without_state_is_ignored() {
        let query = params(&[("code", "auth-code")]);
        assert_eq!(
            classify_callback(&query, EXPECTED_STATE),
            CallbackDecision::Ignore
        );
    }
}
