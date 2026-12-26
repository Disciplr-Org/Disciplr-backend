# Feature Flags

Feature flags support per-organization overrides, attribute targeting, and deterministic percentage rollout.

Evaluation precedence:

1. Organization-specific rows are explicit allow/deny overrides.
2. Global `rules` are evaluated in stored order and override percentage rollout.
3. Global `rollout_percentage` uses a stable SHA-256 bucket of `(flagKey, orgId)`.
4. Global `enabled` is the fallback default.

Rules are JSON arrays. Supported operators are `eq`, `neq`, `in`, and `not_in`; omitted `operator` defaults to `eq`, and omitted `enabled` defaults to `true`.

Example:

```json
[
  { "attribute": "plan", "operator": "eq", "value": "enterprise", "enabled": true },
  { "attribute": "region", "operator": "eq", "value": "restricted", "enabled": false }
]
```

Pass request-time organization attributes to `getFlag(name, orgId, context)`, for example `{ "plan": "enterprise" }`.

## HTTP API

### Admin: list feature flags

`GET /api/admin/feature-flags`

Admin only (requires `authenticate` + `requireAdmin`). Returns a JSON object mapping each flag name to its effective boolean value. Pass `?orgId=<orgId>` to include that organization's overrides on top of the global defaults.

```http
GET /api/admin/feature-flags?orgId=org-123
Authorization: Bearer <admin-token>
```

```json
{
  "ENTERPRISE_ANALYTICS": true,
  "MULTI_VERIFIER_ENABLED": false,
  "ORGANIZATION_QUOTAS": false,
  "ADVANCED_ANALYTICS": false
}
```

### Admin: set a feature flag

`PUT /api/admin/feature-flags/:name`

Admin only. Sets the global flag by default, or an organization override when `?orgId=<orgId>` is supplied. `:name` must be a member of the `FeatureFlag` enum. The body is validated with Zod:

- `enabled` (required boolean)
- `rollout_percentage` (optional number between `0` and `100`, or `null`)
- `rules` (optional array of rules, or `null`); each rule supports only `eq`, `neq`, `in`, and `not_in` operators

The route persists the flag via `setFlag`, invalidates the feature-flag cache, and writes an audit log entry with action `feature_flag.updated` and metadata `{ name, orgId, before, after }`.

```http
PUT /api/admin/feature-flags/ENTERPRISE_ANALYTICS?orgId=org-123
Authorization: Bearer <admin-token>
Content-Type: application/json

{
  "enabled": true,
  "rollout_percentage": 25,
  "rules": [
    { "attribute": "plan", "operator": "in", "values": ["enterprise", "business"], "enabled": true }
  ]
}
```

### Organization: evaluate feature flags

`GET /api/organizations/:orgId/feature-flags`

Requires authentication and membership in the organization with role `owner`, `admin`, `member`, or `viewer`. Returns the result of `getAllFlags(orgId)` as a JSON object whose values are booleans only.

```http
GET /api/organizations/org-123/feature-flags
Authorization: Bearer <member-token>
```

```json
{
  "ENTERPRISE_ANALYTICS": true,
  "MULTI_VERIFIER_ENABLED": false
}
```
