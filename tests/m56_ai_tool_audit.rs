//! `recordAiToolCall`: the Ejad UI's audit rows for AI assistant tool calls.
//!
//! Run with:
//! ```bash
//! DATABASE_URL=postgres://... cargo test --test m56_ai_tool_audit -- --ignored
//! ATOM_TEST_BACKEND=sqlite cargo test --test m56_ai_tool_audit -- --ignored
//! ```

mod common;

use async_graphql::{Request, Response};
use atom::{auth::AuthContext, config::Config, db::Database, graphql::build_schema};
use common::{admin_id, pki::graphql_state, pool};
use serde_json::{json, Value};
use uuid::Uuid;

fn as_caller(entity_id: Uuid, query: &str, variables: Value) -> Request {
    Request::new(query)
        .variables(async_graphql::Variables::from_json(variables))
        .data(AuthContext {
            entity_id,
            ..Default::default()
        })
}

const RECORD: &str = r#"
  mutation Record($input: RecordAiToolCallInput!) { recordAiToolCall(input: $input) }
"#;

async fn tenant(pool: &Database) -> Uuid {
    let id = Uuid::new_v4();
    common::db::query(
        "INSERT INTO tenants (id, name, status) VALUES ($1, $2, 'active')",
        r#"INSERT INTO tenants (id, name, status) VALUES ($1, $2, 'active')"#,
    )
    .bind(id)
    .bind(format!("m56-tenant-{id}"))
    .execute(pool)
    .await
    .expect("insert tenant");
    id
}

async fn human(pool: &Database) -> Uuid {
    let id = Uuid::new_v4();
    common::db::query(
        "INSERT INTO entities (id, kind, name, tenant_id, status) VALUES ($1, 'human', $2, NULL, 'active')",
        r#"INSERT INTO entities (id, kind, name, tenant_id, status) VALUES ($1, 'human', $2, NULL, 'active')"#,
    )
    .bind(id)
    .bind(format!("m56-human-{id}"))
    .execute(pool)
    .await
    .expect("insert human");
    id
}

async fn member(pool: &Database, tenant_id: Uuid) -> Uuid {
    let id = human(pool).await;
    common::db::query(
        "INSERT INTO tenant_memberships (tenant_id, entity_id, status) VALUES ($1, $2, 'active')",
        r#"INSERT INTO tenant_memberships (tenant_id, entity_id, status) VALUES ($1, $2, 'active')"#,
    )
    .bind(tenant_id)
    .bind(id)
    .execute(pool)
    .await
    .expect("insert membership");
    id
}

async fn rows_for(pool: &Database, tenant_id: Uuid) -> Vec<(Option<Uuid>, String, String, Value)> {
    common::db::query(
        "SELECT actor_entity_id, event, outcome, details::text FROM audit_logs \
         WHERE tenant_id = $1 AND event = 'ai.tool_call' ORDER BY created_at",
        r#"SELECT actor_entity_id, event, outcome, details FROM audit_logs WHERE tenant_id = $1 AND event = 'ai.tool_call' ORDER BY created_at"#,
    )
    .bind(tenant_id)
    .fetch_all(pool)
    .await
    .expect("audit rows")
    .into_iter()
    .map(|row| {
        let details: String = row.get(3);
        (
            row.get(0),
            row.get(1),
            row.get(2),
            serde_json::from_str(&details).expect("details json"),
        )
    })
    .collect()
}

fn code(response: &Response) -> String {
    let err = response.errors.first().expect("an error");
    err.extensions
        .as_ref()
        .and_then(|e| e.get("code"))
        .map(|v| v.to_string().trim_matches('"').to_string())
        .unwrap_or_default()
}

#[tokio::test]
#[ignore]
async fn member_records_a_row_as_themselves_with_only_the_allowed_fields() {
    let p = pool().await;
    let schema = build_schema(graphql_state(p.clone(), Config::for_tests()));
    let t = tenant(&p).await;
    let caller = member(&p, t).await;
    let device = Uuid::new_v4();

    let ok = schema
        .execute(as_caller(
            caller,
            RECORD,
            json!({ "input": { "tenantId": t, "tool": "get_device", "targetIds": [device], "ok": true } }),
        ))
        .await;
    assert!(ok.errors.is_empty(), "{:?}", ok.errors);
    let failed = schema
        .execute(as_caller(
            caller,
            RECORD,
            json!({ "input": { "tenantId": t, "tool": "send_command", "ok": false, "errorCode": "FORBIDDEN" } }),
        ))
        .await;
    assert!(failed.errors.is_empty(), "{:?}", failed.errors);

    let rows = rows_for(&p, t).await;
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].0, Some(caller));
    assert_eq!(rows[0].2, "allow");
    assert_eq!(
        rows[0].3,
        json!({ "tool": "get_device", "target_ids": [device], "ok": true, "error_code": null })
    );
    assert_eq!(rows[1].2, "error");
    assert_eq!(rows[1].3["error_code"], "FORBIDDEN");
    let keys: Vec<_> = rows[1].3.as_object().unwrap().keys().cloned().collect();
    assert_eq!(
        keys.len(),
        4,
        "only tool, target_ids, ok, error_code: {keys:?}"
    );
}

#[tokio::test]
#[ignore]
async fn the_actor_cannot_be_chosen_by_the_client() {
    let p = pool().await;
    let schema = build_schema(graphql_state(p.clone(), Config::for_tests()));
    let t = tenant(&p).await;
    let caller = member(&p, t).await;

    for extra in ["actorEntityId", "event", "details", "message"] {
        let mut input = json!({ "tenantId": t, "tool": "list_devices", "ok": true });
        input[extra] = json!(admin_id());
        let response = schema
            .execute(as_caller(caller, RECORD, json!({ "input": input })))
            .await;
        assert!(!response.errors.is_empty(), "{extra} must not be accepted");
    }
    assert!(rows_for(&p, t).await.is_empty());
}

#[tokio::test]
#[ignore]
async fn non_members_and_unknown_workspaces_are_forbidden() {
    let p = pool().await;
    let schema = build_schema(graphql_state(p.clone(), Config::for_tests()));
    let t = tenant(&p).await;
    let other = tenant(&p).await;
    let outsider = member(&p, other).await;

    let response = schema
        .execute(as_caller(
            outsider,
            RECORD,
            json!({ "input": { "tenantId": t, "tool": "list_devices", "ok": true } }),
        ))
        .await;
    assert_eq!(code(&response), "FORBIDDEN");
    assert!(rows_for(&p, t).await.is_empty());

    // Even a platform admin cannot write a row for a tenant that does not exist.
    let missing = Uuid::new_v4();
    let response = schema
        .execute(as_caller(
            admin_id(),
            RECORD,
            json!({ "input": { "tenantId": missing, "tool": "list_devices", "ok": true } }),
        ))
        .await;
    assert_eq!(code(&response), "FORBIDDEN");
}

#[tokio::test]
#[ignore]
async fn field_sizes_and_shapes_are_checked() {
    let p = pool().await;
    let schema = build_schema(graphql_state(p.clone(), Config::for_tests()));
    let t = tenant(&p).await;
    let caller = member(&p, t).await;

    let too_many: Vec<Uuid> = (0..21).map(|_| Uuid::new_v4()).collect();
    for input in [
        json!({ "tenantId": t, "tool": "x".repeat(65), "ok": true }),
        json!({ "tenantId": t, "tool": "Bad Tool", "ok": true }),
        json!({ "tenantId": t, "tool": "list_devices", "targetIds": too_many, "ok": true }),
        json!({ "tenantId": t, "tool": "list_devices", "targetIds": ["not-a-uuid"], "ok": true }),
        json!({ "tenantId": t, "tool": "list_devices", "ok": true, "errorCode": "FORBIDDEN" }),
        json!({ "tenantId": t, "tool": "list_devices", "ok": false, "errorCode": "key=abc123 rejected" }),
    ] {
        let response = schema
            .execute(as_caller(caller, RECORD, json!({ "input": input.clone() })))
            .await;
        assert_eq!(code(&response), "BAD_REQUEST", "{input}");
    }
    assert!(rows_for(&p, t).await.is_empty());
}

#[tokio::test]
#[ignore]
async fn each_caller_has_a_rate_budget() {
    let p = pool().await;
    let schema = build_schema(graphql_state(p.clone(), Config::for_tests()));
    let t = tenant(&p).await;
    let caller = member(&p, t).await;
    let other = member(&p, t).await;
    let budget = atom::rate_limit::AI_AUDIT_POLICY.max_requests;

    // Invalid attempts count too, and are cheap to send.
    let bad = json!({ "input": { "tenantId": t, "tool": "BAD", "ok": true } });
    for _ in 0..budget {
        let response = schema.execute(as_caller(caller, RECORD, bad.clone())).await;
        assert_eq!(code(&response), "BAD_REQUEST");
    }
    let good = json!({ "input": { "tenantId": t, "tool": "list_devices", "ok": true } });
    let limited = schema
        .execute(as_caller(caller, RECORD, good.clone()))
        .await;
    assert_eq!(code(&limited), "RATE_LIMITED");

    // The budget is per caller.
    let response = schema.execute(as_caller(other, RECORD, good)).await;
    assert!(response.errors.is_empty(), "{:?}", response.errors);
}
