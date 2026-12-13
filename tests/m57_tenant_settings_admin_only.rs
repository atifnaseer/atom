//! Tenant settings (`updateTenant`) are for tenant administrators: tenant
//! `manage` alone (an operator) is refused; `manage` + `role.manage` in the
//! tenant (an administrator) and platform `manage` pass.
//!
//! Run with:
//! ```bash
//! DATABASE_URL=postgres://... cargo test --test m57_tenant_settings_admin_only -- --ignored
//! ```

mod common;

use async_graphql::Request;
use atom::db::Database;
use atom::{
    auth::AuthContext,
    config::Config,
    graphql::build_schema,
    keys,
    models::{
        enums::{Effect, SubjectKind},
        policy::{CreatePermissionBlock, CreateRoleAssignment},
        role::CreateRole,
    },
    state::AppState,
};
use serde_json::json;
use uuid::Uuid;

async fn state(pool: Database) -> AppState {
    let config = Config::for_tests();
    keys::bootstrap_if_needed(&pool, &config.signing_keys)
        .await
        .expect("bootstrap signing keys");
    let active_keys = keys::load_active_keys(&pool, &config.signing_keys)
        .await
        .expect("load signing keys");
    AppState::new(pool, config, active_keys, None)
}

fn as_entity(entity_id: Uuid, query: impl Into<String>) -> Request {
    Request::new(query).data(AuthContext {
        entity_id,
        tenant_id: None,
        session_id: None,
        ..Default::default()
    })
}

async fn create_human(pool: &Database) -> Uuid {
    let id = Uuid::new_v4();
    crate::common::db::query(
        "INSERT INTO entities (id, kind, name, status) VALUES ($1, 'human', $2, 'active')",
        r#"INSERT INTO entities (id, kind, name, status) VALUES ($1, 'human', $2, 'active')"#,
    )
    .bind(id)
    .bind(format!("m57-human-{id}"))
    .execute(pool)
    .await
    .expect("insert human");
    id
}

async fn action_id(pool: &Database, name: &str) -> Uuid {
    crate::common::db::query_scalar(
        "SELECT id FROM actions WHERE name = $1 LIMIT 1",
        r#"SELECT id FROM actions WHERE name = $1 LIMIT 1"#,
    )
    .bind(name)
    .fetch_one(pool)
    .await
    .expect("action id")
}

/// Makes `who` a tenant member with a role holding one tenant-scoped block
/// of `actions` (as Ejad's workspace roles are).
async fn grant(pool: &Database, tenant_id: Uuid, who: Uuid, actions: &[&str]) {
    atom::tenants::repo::add_tenant_member(pool, tenant_id, who, None)
        .await
        .expect("add tenant member");
    let mut action_ids = Vec::new();
    for name in actions {
        action_ids.push(action_id(pool, name).await);
    }
    let role = atom::authz::repo::create_role(
        pool,
        CreateRole {
            name: format!("m57-role-{}", Uuid::new_v4()),
            tenant_id: Some(tenant_id),
            description: None,
        },
    )
    .await
    .unwrap();
    let block = atom::authz::repo::create_permission_block(
        pool,
        CreatePermissionBlock {
            tenant_id: Some(tenant_id),
            scope_mode: "tenant".into(),
            object_kind: None,
            object_type: None,
            object_id: None,
            group_id: None,
            effect: Effect::Allow,
            conditions: json!({}),
            action_ids,
        },
    )
    .await
    .unwrap();
    atom::authz::repo::replace_role_permission_block_links(pool, role.id, &[block.id])
        .await
        .unwrap();
    atom::authz::repo::create_role_assignment(
        pool,
        CreateRoleAssignment {
            tenant_id: Some(tenant_id),
            subject_kind: SubjectKind::Entity,
            subject_id: who,
            role_id: role.id,
        },
    )
    .await
    .unwrap();
}

fn update(tenant_id: Uuid, name: &str) -> String {
    format!(
        r#"mutation {{
          updateTenant(id: "{tenant_id}", input: {{
            name: "{name}",
            attributes: {{ ai_assistant_enabled: false }}
          }}) {{ id name attributes }}
        }}"#
    )
}

fn code(response: &async_graphql::Response) -> Option<String> {
    response.errors.first().and_then(|e| {
        e.extensions
            .as_ref()
            .and_then(|x| x.get("code"))
            .map(|v| v.to_string().trim_matches('"').to_owned())
    })
}

#[tokio::test]
#[ignore]
async fn only_tenant_admins_change_tenant_settings() {
    let pool = common::pool().await;
    let schema = build_schema(state(pool.clone()).await);
    let created = schema
        .execute(as_entity(
            common::admin_id(),
            format!(
                r#"mutation {{ createTenant(input: {{ name: "m57-{}" }}) {{ id }} }}"#,
                Uuid::new_v4()
            ),
        ))
        .await;
    assert!(created.errors.is_empty(), "{:?}", created.errors);
    let tenant_id: Uuid = created.data.into_json().unwrap()["createTenant"]["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();

    // An operator: manage (devices, resources) but no role.manage.
    let operator = create_human(&pool).await;
    grant(&pool, tenant_id, operator, &["read", "manage", "subscribe"]).await;
    let refused = schema
        .execute(as_entity(
            operator,
            update(tenant_id, "renamed by operator"),
        ))
        .await;
    assert_eq!(
        code(&refused).as_deref(),
        Some("FORBIDDEN"),
        "{:?}",
        refused.errors
    );

    // Reading the tenant still works for the operator.
    let read = schema
        .execute(as_entity(
            operator,
            format!(r#"{{ tenant(id: "{tenant_id}") {{ id name }} }}"#),
        ))
        .await;
    assert!(read.errors.is_empty(), "{:?}", read.errors);

    // role.manage alone (without manage) is not enough either.
    let role_only = create_human(&pool).await;
    grant(&pool, tenant_id, role_only, &["role.manage"]).await;
    let refused = schema
        .execute(as_entity(
            role_only,
            update(tenant_id, "renamed by role manager"),
        ))
        .await;
    assert_eq!(
        code(&refused).as_deref(),
        Some("FORBIDDEN"),
        "{:?}",
        refused.errors
    );

    // A tenant administrator.
    let admin = create_human(&pool).await;
    grant(
        &pool,
        tenant_id,
        admin,
        &["read", "manage", "role.manage", "policy.manage"],
    )
    .await;
    let changed = schema
        .execute(as_entity(admin, update(tenant_id, "renamed by admin")))
        .await;
    assert!(changed.errors.is_empty(), "{:?}", changed.errors);
    let tenant = &changed.data.into_json().unwrap()["updateTenant"];
    assert_eq!(tenant["name"], "renamed by admin");
    assert_eq!(tenant["attributes"]["ai_assistant_enabled"], false);

    // Platform administrators keep their access.
    let platform = schema
        .execute(as_entity(
            common::admin_id(),
            update(tenant_id, "renamed by platform"),
        ))
        .await;
    assert!(platform.errors.is_empty(), "{:?}", platform.errors);
}
