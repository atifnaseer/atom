//! `recordAiToolCall`: lets the Ejad UI server write one audit row per AI
//! assistant tool call, next to the rows Atom writes itself (for example
//! `credential.reveal`).
//!
//! The caller cannot shape the row beyond a few checked fields:
//! - the actor is always the authenticated caller;
//! - the workspace (tenant) must be one the caller may read;
//! - the event name is fixed to `ai.tool_call`, except for the in-app
//!   assistant's per-question row (tool `assistant_question`), which is
//!   `ai.assistant_question` and may carry the number of tool calls and
//!   model tokens the question used (never the question or the answer);
//! - details hold only the tool name, target ids, ok and a short error code
//!   (no messages, payloads or values), each with a size limit;
//! - calls made through the MCP endpoint also carry `source = "mcp"`, the
//!   AI agent token's display name and scope, and the credential id Atom
//!   itself authenticated (never the token);
//! - each caller has a rate budget ([`crate::rate_limit::AI_AUDIT_POLICY`]).
//!
//! The row is written with [`audit::write_checked`], so a storage failure is
//! returned to the caller instead of being swallowed: the UI refuses a
//! command it could not audit.

use async_graphql::{Context, InputObject, Object, Result, ID};
use uuid::Uuid;

use crate::{
    audit,
    authz::engine,
    error::AppError,
    models::enums::AuditOutcome,
    rate_limit::{RateLimitCategory, AI_AUDIT_POLICY},
    state::AppState,
    tenants::repo as tenant_repo,
};

use super::auth::{gql_error, require_auth};

pub const MAX_TOOL_NAME_LEN: usize = 64;
pub const MAX_TARGET_IDS: usize = 20;
pub const MAX_ERROR_CODE_LEN: usize = 64;

#[derive(InputObject)]
pub struct RecordAiToolCallInput {
    /// The workspace the tool ran in.
    pub tenant_id: ID,
    /// Tool name: lowercase letters, digits and `_`, starting with a letter.
    pub tool: String,
    /// Ids of the objects the tool touched (devices, channels, ...).
    #[graphql(default)]
    pub target_ids: Vec<ID>,
    pub ok: bool,
    /// Short machine code when `ok` is false (`FORBIDDEN`, `BAD_REQUEST`,
    /// ...): upper-case letters, digits and `_`. Never a message.
    pub error_code: Option<String>,
    /// Where the call came from: `chat` (the in-app assistant, the default)
    /// or `mcp` (an external AI agent with an access token).
    pub source: Option<String>,
    /// The AI agent token's display name (MCP calls), at most 64 printable
    /// characters. Never the token itself.
    pub token_name: Option<String>,
    /// The AI agent token's scope (MCP calls): `read` or `commands`.
    pub token_scope: Option<String>,
    /// `assistant_question` rows only: tool calls the question made.
    pub tool_call_count: Option<i32>,
    /// `assistant_question` rows only: model tokens (input + output) used.
    pub token_count: Option<i32>,
}

/// The checked fields of one tool-call row.
#[derive(Debug, PartialEq, Eq)]
pub struct AiToolCall {
    pub tenant_id: Uuid,
    pub tool: String,
    pub target_ids: Vec<Uuid>,
    pub ok: bool,
    pub error_code: Option<String>,
    pub source: Option<String>,
    pub token_name: Option<String>,
    pub token_scope: Option<String>,
    pub tool_call_count: Option<u32>,
    pub token_count: Option<u32>,
}

/// The in-app assistant's per-question row.
pub const ASSISTANT_QUESTION_TOOL: &str = "assistant_question";
pub const MAX_TOOL_CALL_COUNT: i32 = 100;
pub const MAX_TOKEN_COUNT: i32 = 10_000_000;

pub const MAX_TOKEN_NAME_LEN: usize = 64;

fn is_tool_name(s: &str) -> bool {
    let mut chars = s.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_lowercase())
        && s.len() <= MAX_TOOL_NAME_LEN
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

fn is_error_code(s: &str) -> bool {
    let mut chars = s.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_uppercase())
        && s.len() <= MAX_ERROR_CODE_LEN
        && chars.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
}

fn is_token_name(s: &str) -> bool {
    !s.trim().is_empty()
        && s.chars().count() <= MAX_TOKEN_NAME_LEN
        && !s.chars().any(char::is_control)
}

/// Checks the input; returns the first problem as a `BadRequest`.
pub fn validate(input: RecordAiToolCallInput) -> Result<AiToolCall, AppError> {
    let tenant_id = Uuid::parse_str(input.tenant_id.as_str())
        .map_err(|_| AppError::bad_request("tenantId must be a UUID"))?;
    if !is_tool_name(&input.tool) {
        return Err(AppError::bad_request(format!(
            "tool must be 1-{MAX_TOOL_NAME_LEN} lowercase letters, digits or _"
        )));
    }
    if input.target_ids.len() > MAX_TARGET_IDS {
        return Err(AppError::bad_request(format!(
            "at most {MAX_TARGET_IDS} targetIds"
        )));
    }
    let mut target_ids = Vec::with_capacity(input.target_ids.len());
    for id in &input.target_ids {
        let id = Uuid::parse_str(id.as_str())
            .map_err(|_| AppError::bad_request("targetIds must be UUIDs"))?;
        if !target_ids.contains(&id) {
            target_ids.push(id);
        }
    }
    let error_code = match (input.ok, input.error_code) {
        (true, Some(_)) => {
            return Err(AppError::bad_request(
                "errorCode is only allowed when ok is false",
            ))
        }
        (_, Some(code)) if !is_error_code(&code) => {
            return Err(AppError::bad_request(format!(
                "errorCode must be 1-{MAX_ERROR_CODE_LEN} upper-case letters, digits or _"
            )))
        }
        (_, code) => code,
    };
    if let Some(source) = &input.source {
        if !matches!(source.as_str(), "chat" | "mcp") {
            return Err(AppError::bad_request("source must be chat or mcp"));
        }
    }
    if let Some(name) = &input.token_name {
        if !is_token_name(name) {
            return Err(AppError::bad_request(format!(
                "tokenName must be 1-{MAX_TOKEN_NAME_LEN} printable characters"
            )));
        }
    }
    if let Some(scope) = &input.token_scope {
        if !matches!(scope.as_str(), "read" | "commands") {
            return Err(AppError::bad_request("tokenScope must be read or commands"));
        }
    }
    let question = input.tool == ASSISTANT_QUESTION_TOOL;
    let count = |value: Option<i32>, max: i32, name: &str| -> Result<Option<u32>, AppError> {
        match value {
            None => Ok(None),
            Some(_) if !question => Err(AppError::bad_request(format!(
                "{name} is only allowed with tool {ASSISTANT_QUESTION_TOOL}"
            ))),
            Some(v) if !(0..=max).contains(&v) => Err(AppError::bad_request(format!(
                "{name} must be between 0 and {max}"
            ))),
            Some(v) => Ok(Some(v as u32)),
        }
    };
    let tool_call_count = count(input.tool_call_count, MAX_TOOL_CALL_COUNT, "toolCallCount")?;
    let token_count = count(input.token_count, MAX_TOKEN_COUNT, "tokenCount")?;
    Ok(AiToolCall {
        tenant_id,
        tool: input.tool,
        target_ids,
        ok: input.ok,
        error_code,
        source: input.source,
        token_name: input.token_name,
        token_scope: input.token_scope,
        tool_call_count,
        token_count,
    })
}

/// The audit event name of a checked call.
pub fn event_name(call: &AiToolCall) -> &'static str {
    if call.tool == ASSISTANT_QUESTION_TOOL {
        "ai.assistant_question"
    } else {
        "ai.tool_call"
    }
}

/// The audit `details` for a checked call: tool, target ids, ok and error
/// code; plus, when given, the source, the agent token's name and scope, and
/// the authenticating credential id (from Atom's own auth context).
pub fn details(call: &AiToolCall, credential_id: Option<Uuid>) -> serde_json::Value {
    let mut details = serde_json::json!({
        "tool": call.tool,
        "target_ids": call.target_ids,
        "ok": call.ok,
        "error_code": call.error_code,
    });
    let map = details.as_object_mut().expect("object literal");
    if let Some(source) = &call.source {
        map.insert("source".into(), source.clone().into());
    }
    if let Some(name) = &call.token_name {
        map.insert("token_name".into(), name.clone().into());
    }
    if let Some(scope) = &call.token_scope {
        map.insert("token_scope".into(), scope.clone().into());
    }
    if let Some(n) = call.tool_call_count {
        map.insert("tool_calls".into(), n.into());
    }
    if let Some(n) = call.token_count {
        map.insert("tokens".into(), n.into());
    }
    if let Some(id) = credential_id {
        map.insert("credential_id".into(), id.to_string().into());
    }
    details
}

#[derive(Default)]
pub struct AiAuditMutation;

#[Object]
impl AiAuditMutation {
    /// Records one AI assistant tool call in the audit log, as the caller,
    /// in a workspace the caller may read. Returns true once stored.
    async fn record_ai_tool_call(
        &self,
        ctx: &Context<'_>,
        input: RecordAiToolCallInput,
    ) -> Result<bool> {
        let auth = require_auth(ctx)?;
        let state = ctx.data::<AppState>()?;

        // Count every attempt, valid or not, against the caller's budget.
        state
            .rate_limiter
            .check(
                RateLimitCategory::AiAudit,
                auth.entity_id.to_string(),
                AI_AUDIT_POLICY,
            )
            .map_err(|retry_after| {
                gql_error(AppError::rate_limited(
                    "too many AI audit records; try again later",
                    retry_after,
                ))
            })?;

        let call = validate(input).map_err(gql_error)?;

        // Membership: the same read/manage gate `tenant(id)` applies. An
        // unknown tenant answers forbidden too, so ids cannot be probed.
        let allowed = engine::allows_any(
            state.pool(),
            &auth,
            auth.entity_id,
            "tenant",
            call.tenant_id,
            &["read", "manage"],
        )
        .await
        .map_err(gql_error)?;
        if !allowed {
            return Err(gql_error(AppError::Forbidden));
        }
        // Platform admins pass the gate for any id; the row needs a real one.
        tenant_repo::get_tenant(state.pool(), call.tenant_id)
            .await
            .map_err(|e| match e {
                AppError::NotFound(_) => gql_error(AppError::Forbidden),
                other => gql_error(other),
            })?;

        audit::write_checked(
            state.pool(),
            state.config.events.enabled(),
            audit::AuditEvent {
                actor_entity_id: Some(auth.entity_id),
                tenant_id: Some(call.tenant_id),
                target_kind: Some("ai_tool"),
                target_id: call.target_ids.first().copied(),
                event: event_name(&call),
                outcome: if call.ok {
                    AuditOutcome::Allow
                } else {
                    AuditOutcome::Error
                },
                details: details(&call, auth.credential_id),
            },
        )
        .await
        .map_err(gql_error)?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const T: &str = "7b0e3a1c-2c4f-4b7e-9a51-0d4e8f6c2a11";
    const D: &str = "0f1e2d3c-4b5a-4968-8776-655443322110";

    fn input() -> RecordAiToolCallInput {
        RecordAiToolCallInput {
            tenant_id: ID::from(T),
            tool: "get_device".into(),
            target_ids: vec![ID::from(D)],
            ok: true,
            error_code: None,
            source: None,
            token_name: None,
            token_scope: None,
            tool_call_count: None,
            token_count: None,
        }
    }

    #[test]
    fn accepts_a_plain_call() {
        let call = validate(input()).unwrap();
        assert_eq!(call.tool, "get_device");
        assert_eq!(call.target_ids, vec![Uuid::parse_str(D).unwrap()]);
        assert_eq!(
            details(&call, None),
            serde_json::json!({
                "tool": "get_device",
                "target_ids": [D],
                "ok": true,
                "error_code": null,
            })
        );
    }

    #[test]
    fn accepts_an_error_code_when_not_ok() {
        let call = validate(RecordAiToolCallInput {
            ok: false,
            error_code: Some("FORBIDDEN".into()),
            ..input()
        })
        .unwrap();
        assert_eq!(call.error_code.as_deref(), Some("FORBIDDEN"));
    }

    #[test]
    fn rejects_bad_tool_names() {
        for tool in [
            "",
            "Get_device",
            "1tool",
            "get-device",
            "get device",
            "tool;drop",
            &"a".repeat(MAX_TOOL_NAME_LEN + 1),
        ] {
            let err = validate(RecordAiToolCallInput {
                tool: tool.to_string(),
                ..input()
            })
            .unwrap_err();
            assert!(matches!(err, AppError::BadRequest(_)), "{tool:?}");
        }
        assert!(validate(RecordAiToolCallInput {
            tool: "a".repeat(MAX_TOOL_NAME_LEN),
            ..input()
        })
        .is_ok());
    }

    #[test]
    fn rejects_bad_ids_and_too_many_targets() {
        assert!(validate(RecordAiToolCallInput {
            tenant_id: ID::from("nope"),
            ..input()
        })
        .is_err());
        assert!(validate(RecordAiToolCallInput {
            target_ids: vec![ID::from("secret-key-value")],
            ..input()
        })
        .is_err());
        let many = (0..=MAX_TARGET_IDS)
            .map(|_| ID::from(Uuid::new_v4().to_string()))
            .collect();
        assert!(validate(RecordAiToolCallInput {
            target_ids: many,
            ..input()
        })
        .is_err());
    }

    #[test]
    fn dedupes_targets() {
        let call = validate(RecordAiToolCallInput {
            target_ids: vec![ID::from(D), ID::from(D)],
            ..input()
        })
        .unwrap();
        assert_eq!(call.target_ids.len(), 1);
    }

    #[test]
    fn error_code_rules() {
        // Only when not ok.
        assert!(validate(RecordAiToolCallInput {
            error_code: Some("FORBIDDEN".into()),
            ..input()
        })
        .is_err());
        // Never a message.
        for code in [
            "",
            "forbidden",
            "The device key abc123 was rejected",
            "BAD-REQUEST",
            &"E".repeat(MAX_ERROR_CODE_LEN + 1),
        ] {
            assert!(
                validate(RecordAiToolCallInput {
                    ok: false,
                    error_code: Some(code.to_string()),
                    ..input()
                })
                .is_err(),
                "{code:?}"
            );
        }
    }

    #[test]
    fn mcp_fields_are_checked_and_recorded() {
        let cred = Uuid::new_v4();
        let call = validate(RecordAiToolCallInput {
            source: Some("mcp".into()),
            token_name: Some("Claude laptop".into()),
            token_scope: Some("read".into()),
            ..input()
        })
        .unwrap();
        let d = details(&call, Some(cred));
        assert_eq!(d["source"], "mcp");
        assert_eq!(d["token_name"], "Claude laptop");
        assert_eq!(d["token_scope"], "read");
        assert_eq!(d["credential_id"], cred.to_string());

        for bad in [
            RecordAiToolCallInput {
                source: Some("web".into()),
                ..input()
            },
            RecordAiToolCallInput {
                token_scope: Some("write".into()),
                ..input()
            },
            RecordAiToolCallInput {
                token_name: Some("".into()),
                ..input()
            },
            RecordAiToolCallInput {
                token_name: Some("a\nb".into()),
                ..input()
            },
            RecordAiToolCallInput {
                token_name: Some("x".repeat(MAX_TOKEN_NAME_LEN + 1)),
                ..input()
            },
        ] {
            assert!(validate(bad).is_err());
        }
    }

    #[test]
    fn assistant_question_counts() {
        let call = validate(RecordAiToolCallInput {
            tool: ASSISTANT_QUESTION_TOOL.into(),
            source: Some("chat".into()),
            tool_call_count: Some(3),
            token_count: Some(4_210),
            target_ids: vec![],
            ..input()
        })
        .unwrap();
        assert_eq!(event_name(&call), "ai.assistant_question");
        let d = details(&call, None);
        assert_eq!(d["tool_calls"], 3);
        assert_eq!(d["tokens"], 4_210);
        assert_eq!(event_name(&validate(input()).unwrap()), "ai.tool_call");

        for bad in [
            // Counts only on question rows.
            RecordAiToolCallInput {
                tool_call_count: Some(1),
                ..input()
            },
            RecordAiToolCallInput {
                tool: ASSISTANT_QUESTION_TOOL.into(),
                tool_call_count: Some(-1),
                ..input()
            },
            RecordAiToolCallInput {
                tool: ASSISTANT_QUESTION_TOOL.into(),
                tool_call_count: Some(MAX_TOOL_CALL_COUNT + 1),
                ..input()
            },
            RecordAiToolCallInput {
                tool: ASSISTANT_QUESTION_TOOL.into(),
                token_count: Some(MAX_TOKEN_COUNT + 1),
                ..input()
            },
        ] {
            assert!(validate(bad).is_err());
        }
    }
}
