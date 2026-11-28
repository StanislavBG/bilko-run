// Schema for server/db.ts. Add new tables (CREATE TABLE/INDEX IF NOT EXISTS) to MIGRATIONS below;
// additive columns on existing tables go in ADDITIVE_COLUMNS (applied only when missing).
// SQL here is applied verbatim at boot by initDb(); seeds and data fixes stay in db.ts.

export const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS usage_tracking (
    id INTEGER PRIMARY KEY,
    ip_hash TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    date TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    UNIQUE(ip_hash, endpoint, date)
  )`,
  `CREATE TABLE IF NOT EXISTS email_captures (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL,
    tool TEXT NOT NULL,
    score TEXT NOT NULL DEFAULT '',
    ip_hash TEXT,
    source TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS stripe_customers (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    stripe_customer_id TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS stripe_subscriptions (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL,
    stripe_customer_id TEXT NOT NULL,
    stripe_subscription_id TEXT NOT NULL UNIQUE,
    plan_tier TEXT NOT NULL,
    status TEXT NOT NULL,
    current_period_end INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS stripe_one_time_purchases (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL,
    stripe_customer_id TEXT NOT NULL,
    stripe_payment_intent_id TEXT NOT NULL UNIQUE,
    product_key TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,
  // Audit trail for complimentary entitlements (see server/services/comp-grants.ts).
  // The entitlement itself lives in stripe_one_time_purchases — this table only
  // records who granted it and why, so a comp is never indistinguishable from a
  // sale after the fact. UNIQUE(email, product_key) makes re-granting an upsert.
  `CREATE TABLE IF NOT EXISTS comp_grants (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL,
    product_key TEXT NOT NULL,
    reason TEXT NOT NULL,
    granted_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER,
    revoked_by TEXT,
    UNIQUE(email, product_key)
  )`,
  `CREATE TABLE IF NOT EXISTS license_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT UNIQUE NOT NULL,
    email TEXT NOT NULL,
    stripe_customer_id TEXT,
    product_key TEXT NOT NULL DEFAULT 'contentgrade_pro',
    status TEXT NOT NULL DEFAULT 'active',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_validated_at DATETIME,
    validation_count INTEGER DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_license_keys_key ON license_keys(key)`,
  `CREATE INDEX IF NOT EXISTS idx_license_keys_email ON license_keys(email)`,
  `CREATE TABLE IF NOT EXISTS token_balances (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    balance INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS token_transactions (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL,
    amount INTEGER NOT NULL,
    reason TEXT NOT NULL,
    stripe_payment_intent_id TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS idx_token_balances_email ON token_balances(email)`,
  `CREATE INDEX IF NOT EXISTS idx_token_transactions_email ON token_transactions(email)`,
  `CREATE TABLE IF NOT EXISTS social_roast_rivals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name_a TEXT NOT NULL,
    url_a TEXT NOT NULL,
    x_handle_a TEXT,
    name_b TEXT NOT NULL,
    url_b TEXT NOT NULL,
    x_handle_b TEXT,
    category TEXT,
    location TEXT,
    last_roasted_at TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS roast_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    url TEXT NOT NULL,
    score INTEGER NOT NULL,
    grade TEXT NOT NULL,
    roast TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS user_roasts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL,
    url TEXT NOT NULL,
    score INTEGER NOT NULL,
    grade TEXT NOT NULL,
    roast TEXT NOT NULL,
    result_json TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS idx_user_roasts_email ON user_roasts(email)`,
  `CREATE TABLE IF NOT EXISTS page_views (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT NOT NULL,
    referrer TEXT,
    country TEXT,
    ua TEXT,
    screen TEXT,
    email TEXT,
    date TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS idx_page_views_date ON page_views(date)`,
  `CREATE INDEX IF NOT EXISTS idx_page_views_path ON page_views(path)`,
  `CREATE TABLE IF NOT EXISTS page_hits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts_ms INTEGER NOT NULL,
    date TEXT NOT NULL,
    path TEXT NOT NULL,
    slug TEXT,
    status INTEGER NOT NULL,
    referrer_host TEXT,
    visitor_hash TEXT,
    country TEXT,
    device TEXT,
    browser TEXT,
    os TEXT,
    is_bot INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_page_hits_date ON page_hits(date)`,
  `CREATE INDEX IF NOT EXISTS idx_page_hits_slug_date ON page_hits(slug, date)`,
  `CREATE INDEX IF NOT EXISTS idx_page_hits_ts ON page_hits(ts_ms)`,
  `CREATE TABLE IF NOT EXISTS click_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts_ms INTEGER NOT NULL,
    date TEXT NOT NULL,
    path TEXT NOT NULL,
    slug TEXT,
    tag TEXT,
    el_id TEXT,
    label TEXT,
    href TEXT,
    visitor_hash TEXT,
    is_bot INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_click_events_date ON click_events(date)`,
  `CREATE INDEX IF NOT EXISTS idx_click_events_path_date ON click_events(path, date)`,
  `CREATE TABLE IF NOT EXISTS social_roast_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rival_pair_id INTEGER REFERENCES social_roast_rivals(id),
    platform TEXT DEFAULT 'x',
    post_text TEXT NOT NULL,
    score_a INTEGER,
    score_b INTEGER,
    winner TEXT,
    roast_a TEXT,
    roast_b TEXT,
    status TEXT DEFAULT 'draft',
    scheduled_for TEXT,
    posted_at TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS blog_posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    excerpt TEXT NOT NULL,
    content TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'build-log',
    cover_image TEXT,
    published INTEGER NOT NULL DEFAULT 0,
    published_at TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS idx_blog_posts_slug ON blog_posts(slug)`,
  `CREATE INDEX IF NOT EXISTS idx_blog_posts_published ON blog_posts(published)`,
  `CREATE TABLE IF NOT EXISTS funnel_events (
    id INTEGER PRIMARY KEY,
    event TEXT NOT NULL,
    ip_hash TEXT,
    tool TEXT,
    email TEXT,
    metadata TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    is_bot INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_funnel_events_event ON funnel_events(event)`,
  `CREATE INDEX IF NOT EXISTS idx_funnel_events_created ON funnel_events(created_at)`,
  `CREATE TABLE IF NOT EXISTS referrer_rules (
    host_pattern TEXT PRIMARY KEY,
    bucket TEXT NOT NULL,
    source_name TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    visitor_id TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL,
    landing_path TEXT,
    exit_path TEXT,
    page_count INTEGER DEFAULT 1,
    utm_source TEXT,
    utm_medium TEXT,
    utm_campaign TEXT,
    source_bucket TEXT,
    referrer_host TEXT,
    country TEXT,
    device TEXT,
    email TEXT,
    converted INTEGER DEFAULT 0,
    purchased INTEGER DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_visitor ON sessions(visitor_id)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_started ON sessions(started_at)`,
  `CREATE TABLE IF NOT EXISTS app_logs (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    app           TEXT NOT NULL,
    version       TEXT,
    level         TEXT NOT NULL CHECK (level IN ('info','warn','error')),
    msg           TEXT NOT NULL,
    visitor_id    TEXT,
    session_id    TEXT,
    fields_json   TEXT,
    created_at    INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_app_logs_app_created ON app_logs (app, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_app_logs_level ON app_logs (level, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS app_errors (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    app           TEXT NOT NULL,
    version       TEXT,
    name          TEXT,
    msg           TEXT NOT NULL,
    stack         TEXT,
    url           TEXT,
    ua            TEXT,
    visitor_id    TEXT,
    session_id    TEXT,
    context_json  TEXT,
    created_at    INTEGER NOT NULL,
    is_bot        INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_app_errors_app_created ON app_errors (app, created_at DESC)`,
  // Slowly-changing dimension, not an event stream: one row per install_id,
  // upserted on every app start. Keyed like usage_daily rather than logged like
  // funnel_events so "how many distinct installs ran version X" is a GROUP BY,
  // not a de-dup over an append-only table.
  `CREATE TABLE IF NOT EXISTS app_installs (
    install_id       TEXT PRIMARY KEY,
    app              TEXT NOT NULL,
    app_version      TEXT,
    platform         TEXT,
    os_release       TEXT,
    arch             TEXT,
    cpu_count        INTEGER,
    total_mem_mb     INTEGER,
    node_version     TEXT,
    electron_version TEXT,
    install_channel  TEXT,
    locale           TEXT,
    timezone         TEXT,
    first_seen_at    INTEGER NOT NULL,
    last_seen_at     INTEGER NOT NULL,
    seen_count       INTEGER NOT NULL DEFAULT 1
  )`,
  `CREATE INDEX IF NOT EXISTS idx_app_installs_app_last_seen ON app_installs (app, last_seen_at DESC)`,
  // Version rollups ("did the release I just shipped make things worse") scan
  // app_errors by app+version over a time window; without this they table-scan.
  `CREATE INDEX IF NOT EXISTS idx_app_errors_app_version_created ON app_errors (app, version, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS app_manifests (
    slug             TEXT PRIMARY KEY,
    schema_version   INTEGER NOT NULL,
    app_version      TEXT NOT NULL,
    built_at         TEXT NOT NULL,
    git_sha          TEXT NOT NULL,
    git_branch       TEXT NOT NULL,
    host_kit_version TEXT NOT NULL,
    golden_path      TEXT NOT NULL,
    golden_expect    TEXT NOT NULL DEFAULT '',
    health_path      TEXT,
    bundle_size_gz   INTEGER NOT NULL,
    bundle_files     INTEGER NOT NULL,
    manifest_json    TEXT NOT NULL,
    updated_at       INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS synthetic_runs (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    slug          TEXT NOT NULL,
    ok            INTEGER NOT NULL,
    http_status   INTEGER,
    load_ms       INTEGER,
    expect_found  INTEGER,
    error_msg     TEXT,
    ran_at        INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_synthetic_runs_slug_ran ON synthetic_runs (slug, ran_at DESC)`,
  `CREATE TABLE IF NOT EXISTS synthetic_alerts (
    slug             TEXT PRIMARY KEY,
    first_failed_at  INTEGER NOT NULL,
    notified_at      INTEGER,
    resolved_at      INTEGER
  )`,
  // Retired 2026-11-15: per-app bundle budgets were removed (owner decision); nothing read this table. No-op once gone.
  `DROP TABLE IF EXISTS app_budgets`,
  `CREATE TABLE IF NOT EXISTS publish_overrides (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    slug         TEXT NOT NULL,
    gate         TEXT NOT NULL,
    reason       TEXT,
    admin_email  TEXT,
    created_at   INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_publish_overrides_slug ON publish_overrides (slug, created_at DESC)`,
  // User-submitted feedback from a sibling app's in-page widget. Public write,
  // authed read — see server/routes/project-feedback.ts. `description` is
  // untrusted user text stored raw; escape it wherever it is rendered.
  `CREATE TABLE IF NOT EXISTS project_feedback (
    id                    TEXT PRIMARY KEY,
    slug                  TEXT NOT NULL,
    target_kind           TEXT NOT NULL,
    target_id             TEXT NOT NULL,
    target_label          TEXT,
    route                 TEXT,
    type                  TEXT NOT NULL,
    title                 TEXT NOT NULL,
    description           TEXT NOT NULL,
    image_mime            TEXT,
    image_data            TEXT,
    client_json           TEXT,
    snapshot_generated_at TEXT,
    created_at            INTEGER NOT NULL,
    parent_id             TEXT,
    moderation_action     TEXT,
    moderation_at         INTEGER,
    moderation_reason     TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_project_feedback_slug_created ON project_feedback (slug, created_at)`,
  // Screenshots 2..5 of one project_feedback row, idx 1..4 in submission order.
  // Screenshot 1 stays in project_feedback.image_mime/image_data, so readers of
  // the single `image` keep working and rows filed before this table need no
  // backfill. `bytes` is the data URL's length, stored so a metadata-only read
  // (GET ?images=none) never touches `data`.
  `CREATE TABLE IF NOT EXISTS project_feedback_images (
    feedback_id TEXT NOT NULL,
    idx         INTEGER NOT NULL,
    mime        TEXT NOT NULL,
    data        TEXT NOT NULL,
    bytes       INTEGER NOT NULL,
    PRIMARY KEY (feedback_id, idx)
  )`,
  // Per-route API response bytes, bucketed by day. Keyed on the route PATTERN
  // (`/api/projects/:slug/feedback`), not the resolved URL, so cardinality is
  // bounded by the number of routes. See server/egress.ts.
  `CREATE TABLE IF NOT EXISTS api_egress_daily (
    date     TEXT NOT NULL,
    method   TEXT NOT NULL,
    route    TEXT NOT NULL,
    requests INTEGER NOT NULL DEFAULT 0,
    bytes    INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (date, method, route)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_api_egress_daily_date ON api_egress_daily (date)`,
  // Forum (server/services/forum.ts). All user text (handles, titles, bodies,
  // log-book lines) is stored raw; the React client escapes it on render.
  `CREATE TABLE IF NOT EXISTS forum_members (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    email        TEXT UNIQUE NOT NULL,
    handle       TEXT NOT NULL,
    handle_lc    TEXT UNIQUE NOT NULL,
    created_at   INTEGER NOT NULL,
    last_seen_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS forum_threads (
    id              TEXT PRIMARY KEY,
    kind            TEXT NOT NULL,
    board           TEXT NOT NULL,
    title           TEXT NOT NULL,
    lede            TEXT,
    pinned          INTEGER NOT NULL DEFAULT 0,
    starter_thread  INTEGER NOT NULL DEFAULT 0,
    member_id       INTEGER NOT NULL,
    views           INTEGER NOT NULL DEFAULT 0,
    created_at      INTEGER NOT NULL,
    last_post_at    INTEGER NOT NULL,
    hidden_at       INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS forum_posts (
    id         TEXT PRIMARY KEY,
    thread_id  TEXT NOT NULL,
    member_id  INTEGER NOT NULL,
    body       TEXT NOT NULL,
    came       TEXT,
    created_at INTEGER NOT NULL,
    hidden_at  INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS forum_logbook (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    member_id  INTEGER NOT NULL,
    msg        TEXT NOT NULL,
    from_place TEXT,
    created_at INTEGER NOT NULL,
    hidden_at  INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_forum_posts_thread ON forum_posts (thread_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_forum_threads_pinned ON forum_threads (pinned, last_post_at)`,
  // Per-asset static egress, bucketed by exact URL — the per-file sibling of
  // api_egress_daily's static:<slug> rollup. Bounded to at most 51 rows per
  // (date, slug): top 50 paths by bytes, plus one folded-in '_rest' row for
  // everything past the top 50. Pruned back to that bound on every flush —
  // see egress.ts's pruneAssetOverflow(). Answers "which FILE burned the
  // bytes", not just "which project".
  `CREATE TABLE IF NOT EXISTS static_asset_daily (
    date     TEXT NOT NULL,
    slug     TEXT NOT NULL,
    path     TEXT NOT NULL,
    requests INTEGER NOT NULL DEFAULT 0,
    bytes    INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (date, slug, path)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_static_asset_daily_date_slug ON static_asset_daily (date, slug)`,
  `CREATE TABLE IF NOT EXISTS usage_daily (
    user_email   TEXT NOT NULL,
    app_slug     TEXT NOT NULL,
    date         TEXT NOT NULL,
    calls        INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_email, app_slug, date)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_usage_daily_app_date ON usage_daily (app_slug, date)`,
  `CREATE TABLE IF NOT EXISTS app_spend_ceilings (
    app_slug          TEXT PRIMARY KEY,
    max_calls_per_day INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS cost_alerts (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    alert_kind   TEXT NOT NULL,
    app_slug     TEXT,
    user_email   TEXT,
    details_json TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    resolved_at  INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_cost_alerts_open ON cost_alerts (resolved_at, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS csp_violations (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    blocked_uri   TEXT,
    violated_dir  TEXT,
    document_uri  TEXT,
    source_file   TEXT,
    line_number   INTEGER,
    user_agent    TEXT,
    created_at    INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_csp_violations_created ON csp_violations (created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS secret_metadata (
    name             TEXT PRIMARY KEY,
    last_rotated_at  INTEGER,
    rotated_by       TEXT,
    notes            TEXT,
    created_at       INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS game_scores (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    game         TEXT NOT NULL,
    user_email   TEXT NOT NULL,
    score        REAL NOT NULL,
    mode         TEXT NOT NULL DEFAULT '',
    payload_json TEXT,
    created_at   INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_scores_game_score ON game_scores (game, mode, score DESC, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_scores_user ON game_scores (user_email, game)`,
  `CREATE TABLE IF NOT EXISTS game_saves (
    game        TEXT NOT NULL,
    user_email  TEXT NOT NULL,
    blob_json   TEXT NOT NULL,
    version     INTEGER NOT NULL DEFAULT 1,
    updated_at  INTEGER NOT NULL,
    PRIMARY KEY (game, user_email)
  )`,
  `CREATE TABLE IF NOT EXISTS game_achievements (
    game         TEXT NOT NULL,
    user_email   TEXT NOT NULL,
    key          TEXT NOT NULL,
    unlocked_at  INTEGER NOT NULL,
    PRIMARY KEY (game, user_email, key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_achievements_user ON game_achievements (user_email)`,
  `CREATE TABLE IF NOT EXISTS academy_quota_daily (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    email_hash TEXT NOT NULL,
    call_at    INTEGER NOT NULL,
    outcome    TEXT NOT NULL CHECK (outcome IN ('ok','error','denied','rate_limited')),
    token_in   INTEGER NOT NULL DEFAULT 0,
    token_out  INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS academy_quota_email_at ON academy_quota_daily(email_hash, call_at)`,
  // Per-project live data snapshot (see server/routes/project-data.ts). One row
  // per sibling app slug; payload is the app's JSON snapshot, replaced in place
  // by the publisher so the live page can fetch fresh data without a git commit.
  `CREATE TABLE IF NOT EXISTS project_snapshots (
    slug       TEXT PRIMARY KEY,
    payload    TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // Hosted Git Viewer portfolios (see server/routes/tools/git-viewer.ts). One
  // row per GitHub login (lowercased); payload is the generated GitData JSON.
  // owner_email/allowlist are set once the login's owner claims it. created_at
  // (unix s) and built_by (owner|automation|visitor|showcase) are stamped by the
  // row's first insert only; rows built before 2026-11-07 keep NULL.
  `CREATE TABLE IF NOT EXISTS git_viewer_profiles (
    login        TEXT PRIMARY KEY,
    payload      TEXT NOT NULL,
    tier         TEXT NOT NULL DEFAULT 'free' CHECK (tier IN ('free','paid')),
    locked_count INTEGER NOT NULL DEFAULT 0,
    owner_email  TEXT,
    allowlist    TEXT,
    updated_at   INTEGER NOT NULL,
    created_at   INTEGER,
    built_by     TEXT
  )`,
  // Per-project live EVENT STREAM (see server/routes/project-events.ts) — the
  // append-only sibling of project_snapshots above. A sibling app's dashboard
  // polls a Range-capable ndjson file for appended rows (byte-cursor polling,
  // not a poll-whole-file refetch); this table is the durable, Render-redeploy
  // -safe backing store the GET route serves that same byte-Range contract
  // from, since the app's own filesystem is ephemeral and git-mirroring one
  // file per event is the 30-min bot-commit loop this replaced.
  `CREATE TABLE IF NOT EXISTS project_events (
    slug       TEXT NOT NULL,
    event_id   INTEGER NOT NULL,
    line       TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (slug, event_id)
  )`,
  // Session Manager relay paired devices (see server/sm-relay/tokens.ts). Long-lived
  // device tokens live here, not in-process, so a redeploy doesn't force every
  // desktop to re-pair. Only the SHA-256 of the token is stored; revocation deletes
  // the row. Times are epoch milliseconds.
  `CREATE TABLE IF NOT EXISTS sm_relay_devices (
    device_id      TEXT PRIMARY KEY,
    token_hash     TEXT NOT NULL UNIQUE,
    user_id        TEXT NOT NULL,
    email          TEXT NOT NULL,
    issued_at      INTEGER NOT NULL,
    expires_at     INTEGER NOT NULL,
    device_pub_key TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sm_relay_devices_user ON sm_relay_devices(user_id)`,
  // Sealed drop boxes (server/sm-relay/boxes.ts): one paired device's opaque P-256 public key; the host never holds a private key.
  `CREATE TABLE IF NOT EXISTS sm_relay_boxes (
    box_id           TEXT PRIMARY KEY,
    user_id          TEXT NOT NULL,
    device_id        TEXT NOT NULL,
    label            TEXT NOT NULL,
    public_key       TEXT NOT NULL,
    allowed_origins  TEXT NOT NULL,
    state            TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'paused')),
    created_at       INTEGER NOT NULL,
    last_received_at INTEGER
  )`,
  // Index for listing an account's boxes and enforcing the per-account cap.
  `CREATE INDEX IF NOT EXISTS idx_sm_relay_boxes_user ON sm_relay_boxes(user_id)`,
  // Index for listing one device's boxes.
  `CREATE INDEX IF NOT EXISTS idx_sm_relay_boxes_device ON sm_relay_boxes(device_id)`,
  // Sealed envelopes waiting in a box; host_id and client_report_id are each unique per box.
  `CREATE TABLE IF NOT EXISTS sm_relay_envelopes (
    envelope_id      TEXT PRIMARY KEY,
    box_id           TEXT NOT NULL,
    host_id          TEXT NOT NULL,
    client_report_id TEXT NOT NULL,
    origin           TEXT NOT NULL,
    bytes            INTEGER NOT NULL,
    chunks           INTEGER NOT NULL,
    received_at      INTEGER NOT NULL,
    UNIQUE(box_id, host_id),
    UNIQUE(box_id, client_report_id)
  )`,
  // Index for a box's envelopes in arrival order (drain and TTL sweep).
  `CREATE INDEX IF NOT EXISTS idx_sm_relay_envelopes_box_received ON sm_relay_envelopes(box_id, received_at)`,
  // Ciphertext bytes of an envelope, split into <= 1 MiB chunk rows.
  `CREATE TABLE IF NOT EXISTS sm_relay_envelope_chunks (
    envelope_id TEXT NOT NULL,
    idx         INTEGER NOT NULL,
    content     BLOB NOT NULL,
    PRIMARY KEY (envelope_id, idx)
  )`,
  // Retired: Session Manager relay desktop-client tokens (desktop-to-desktop pairing,
  // removed in Session Manager). Dropping the table, and its index with it, destroys
  // every issued client token. No-ops once gone. Current client tokens live in
  // sm_relay_paired_clients, so no token from this table can ever verify again.
  `DROP TABLE IF EXISTS sm_relay_clients`,
  // Session Manager relay paired clients (see server/sm-relay/tokens.ts): a headless
  // service or app that drives the owner's devices as a 'browser' without a Clerk
  // session. Same storage model as sm_relay_devices: token hash only, no expiry,
  // revocation deletes the row. Times are epoch milliseconds.
  `CREATE TABLE IF NOT EXISTS sm_relay_paired_clients (
    client_id   TEXT PRIMARY KEY,
    token_hash  TEXT NOT NULL UNIQUE,
    user_id     TEXT NOT NULL,
    email       TEXT NOT NULL,
    client_name TEXT NOT NULL,
    issued_at   INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sm_relay_paired_clients_user ON sm_relay_paired_clients(user_id)`,
  // One row per one-shot data migration that has run (see
  // applyDataMigrationOnce). Schema changes stay in this array and the
  // additive ALTER list; this is for fixes to seeded rows that an admin may
  // edit afterwards, which must not be re-applied on the next boot.
  `CREATE TABLE IF NOT EXISTS data_migrations (
    id         TEXT PRIMARY KEY,
    applied_at INTEGER NOT NULL
  )`,
  // Web products (paid downloads, see server/services/web-products.ts). Paid bytes
  // live in the DB, pinned by the sha256 committed in shared/web-products.ts,
  // because this repo is public and the zip must never be committed.
  `CREATE TABLE IF NOT EXISTS web_product_orders (
    checkout_session_id TEXT PRIMARY KEY,
    slug           TEXT NOT NULL,
    email          TEXT NOT NULL,
    amount_total   INTEGER,
    currency       TEXT,
    payment_status TEXT,
    created_at     INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_web_product_orders_slug_email ON web_product_orders(slug, email)`,
  `CREATE TABLE IF NOT EXISTS web_product_downloads (
    id INTEGER PRIMARY KEY,
    slug                TEXT NOT NULL,
    version             TEXT NOT NULL,
    checkout_session_id TEXT,
    email               TEXT,
    via                 TEXT NOT NULL,
    ip_hash             TEXT,
    created_at          INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_web_product_downloads_slug_created ON web_product_downloads(slug, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_web_product_downloads_session ON web_product_downloads(checkout_session_id)`,
  `CREATE TABLE IF NOT EXISTS web_product_releases (
    slug        TEXT NOT NULL,
    version     TEXT NOT NULL,
    filename    TEXT NOT NULL,
    sha256      TEXT NOT NULL,
    bytes       INTEGER NOT NULL,
    content     BLOB NOT NULL,
    uploaded_at INTEGER NOT NULL,
    PRIMARY KEY (slug, version)
  )`,
  // Owner-uploaded card media (server/services/listing-media.ts). Bytes live in
  // listing_media_chunks (<= 1 MiB per row); the listing_media row is written last.
  `CREATE TABLE IF NOT EXISTS listing_media (
    slug        TEXT NOT NULL,
    file        TEXT NOT NULL,
    field       TEXT NOT NULL,
    bytes       INTEGER NOT NULL,
    has_audio   INTEGER NOT NULL,
    chunks      INTEGER NOT NULL,
    uploaded_at INTEGER NOT NULL,
    PRIMARY KEY (slug, file)
  )`,
  `CREATE TABLE IF NOT EXISTS listing_media_chunks (
    slug    TEXT NOT NULL,
    file    TEXT NOT NULL,
    idx     INTEGER NOT NULL,
    content BLOB NOT NULL,
    PRIMARY KEY (slug, file, idx)
  )`,
  // Service bookings (server/services/service-bookings.ts): a paid checkout session
  // claims one open slot; UNIQUE(page_slug, slot_start_ms) makes a slot claimable once.
  `CREATE TABLE IF NOT EXISTS service_bookings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    page_slug           TEXT NOT NULL,
    slug                TEXT NOT NULL,
    checkout_session_id TEXT NOT NULL,
    slot_start_ms       INTEGER NOT NULL,
    slot_end_ms         INTEGER NOT NULL,
    email               TEXT NOT NULL,
    intake_json         TEXT NOT NULL,
    created_at          INTEGER NOT NULL,
    UNIQUE(page_slug, slot_start_ms)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_service_bookings_session ON service_bookings(checkout_session_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_service_bookings_free_hour_email ON service_bookings(email) WHERE slug = 'free-hour'`,
  // Free-hour time requests (POST /api/services/human-for-hire/time-request); read by GET /api/admin/bookings.
  `CREATE TABLE IF NOT EXISTS free_hour_time_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email       TEXT NOT NULL,
    when_text   TEXT NOT NULL,
    topic       TEXT NOT NULL,
    session_id  TEXT,
    visitor_id  TEXT,
    is_internal INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL
  )`,
  // Prepaid Bilko Credits wallet, in US cents (server/services/wallet.ts).
  `CREATE TABLE IF NOT EXISTS wallet_balances (
    email         TEXT PRIMARY KEY,
    balance_cents INTEGER NOT NULL DEFAULT 0,
    updated_at    INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS wallet_transactions (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    email        TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    reason       TEXT NOT NULL,
    ref          TEXT NOT NULL UNIQUE,
    created_at   INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_wallet_transactions_email ON wallet_transactions(email)`,
  // Per-app play currency (Three Winds taels first), separate from the Bilko Credits wallet (server/services/play-currency.ts).
  `CREATE TABLE IF NOT EXISTS play_balances (
    app        TEXT NOT NULL,
    email      TEXT NOT NULL,
    balance    INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
    held       INTEGER NOT NULL DEFAULT 0 CHECK (held >= 0),
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (app, email)
  )`,
  `CREATE TABLE IF NOT EXISTS play_ledger (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    app        TEXT NOT NULL,
    account    TEXT NOT NULL,
    amount     INTEGER NOT NULL,
    kind       TEXT NOT NULL,
    ref        TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (app, account, ref)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_play_ledger_account ON play_ledger(app, account)`,
  // Play escrow: a player's maximum loss held before a hand; released on settle or void.
  `CREATE TABLE IF NOT EXISTS play_escrows (
    app        TEXT NOT NULL,
    email      TEXT NOT NULL,
    ref        TEXT NOT NULL,
    amount     INTEGER NOT NULL CHECK (amount > 0),
    status     TEXT NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'settled', 'released')),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (app, email, ref)
  )`,
  // Play-currency store purchases (Apple IAP first). PRIMARY KEY (provider, external_id) means one
  // store transaction id can credit exactly one account; a refund marks it and records any shortfall.
  `CREATE TABLE IF NOT EXISTS play_purchases (
    provider    TEXT NOT NULL,
    external_id TEXT NOT NULL,
    app         TEXT NOT NULL,
    email       TEXT NOT NULL,
    pack_id     TEXT NOT NULL,
    taels       INTEGER NOT NULL CHECK (taels > 0),
    status      TEXT NOT NULL DEFAULT 'credited' CHECK (status IN ('credited', 'refunded')),
    shortfall   INTEGER NOT NULL DEFAULT 0 CHECK (shortfall >= 0),
    created_at  INTEGER NOT NULL,
    PRIMARY KEY (provider, external_id)
  )`,
  // Cosmetic items bought with play currency. Free default-owned items never get a row.
  // serial numbers limited items 1..limit per (app, item_id); NULL for unlimited items.
  `CREATE TABLE IF NOT EXISTS play_entitlements (
    app         TEXT NOT NULL,
    email       TEXT NOT NULL,
    item_id     TEXT NOT NULL,
    acquired_at INTEGER NOT NULL,
    serial      INTEGER,
    PRIMARY KEY (app, email, item_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_play_entitlements_item ON play_entitlements(app, item_id)`,
  // Restart-proof realtime tables (server/services/room-store.ts). owner + heartbeat_at (ms) form a
  // lease: another instance may claim the row only once it is suspended or the heartbeat goes stale.
  `CREATE TABLE IF NOT EXISTS room_tables (
    id           TEXT PRIMARY KEY,
    app          TEXT NOT NULL,
    tier         TEXT NOT NULL,
    status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
    owner        TEXT,
    heartbeat_at INTEGER NOT NULL DEFAULT 0,
    hand         INTEGER NOT NULL DEFAULT 0,
    dealer       INTEGER NOT NULL DEFAULT 0,
    seats        TEXT NOT NULL DEFAULT '{}',
    escrowed     TEXT NOT NULL DEFAULT '{}',
    snapshot     TEXT,
    updated_at   INTEGER NOT NULL
  )`,
  // Seat index: which table a player sits at, per app. Kept equal to room_tables.seats by saveTable.
  `CREATE TABLE IF NOT EXISTS room_table_seats (
    app      TEXT NOT NULL,
    email    TEXT NOT NULL,
    table_id TEXT NOT NULL,
    PRIMARY KEY (app, email)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_room_table_seats_table ON room_table_seats(table_id)`,
  // Menu orders: one row per credit-bought item (the Agent Factory Kit). created_day is 'YYYY-MM-DD' in America/Los_Angeles.
  `CREATE TABLE IF NOT EXISTS menu_orders (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    ref            TEXT NOT NULL UNIQUE,
    item_id        TEXT,
    email          TEXT,
    price_cents    INTEGER,
    kind           TEXT,
    intake_json    TEXT,
    status         TEXT,
    via            TEXT,
    draft          TEXT,
    delivered_body TEXT,
    created_day    TEXT,
    created_at     INTEGER,
    updated_at     INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_menu_orders_status ON menu_orders(status)`,
  `CREATE INDEX IF NOT EXISTS idx_menu_orders_created_day ON menu_orders(created_day)`,
  // Personal admin API keys (server/services/admin-api-keys.ts): only the sha256 is stored.
  `CREATE TABLE IF NOT EXISTS admin_api_keys (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    email        TEXT NOT NULL,
    label        TEXT,
    key_hash     TEXT NOT NULL UNIQUE,
    key_prefix   TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    expires_at   INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at   INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_admin_api_keys_hash ON admin_api_keys(key_hash)`,
  // Customer agent API keys (server/services/agent-api-keys.ts): only the sha256 is stored.
  `CREATE TABLE IF NOT EXISTS agent_api_keys (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    email               TEXT NOT NULL,
    label               TEXT,
    key_hash            TEXT NOT NULL UNIQUE,
    key_prefix          TEXT NOT NULL,
    created_at          INTEGER NOT NULL,
    last_used_at        INTEGER,
    revoked_at          INTEGER,
    checkout_session_id TEXT UNIQUE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_agent_api_keys_hash ON agent_api_keys(key_hash)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_api_keys_email ON agent_api_keys(email)`,
  // One row per account that signed in from a "sign in for updates" prompt.
  // source is the first page it came from and is never overwritten; consent is
  // the opt-in "send me occasional updates" box (default off), consent_at epoch ms.
  `CREATE TABLE IF NOT EXISTS signin_captures (
    email      TEXT PRIMARY KEY,
    source     TEXT NOT NULL,
    consent    INTEGER NOT NULL DEFAULT 0,
    consent_at INTEGER,
    created_at INTEGER NOT NULL
  )`,
  // The owner's own devices, by bilko_vid cookie id, marked on /admin/secrets
  // (server/routes/admin-internal-device.ts). loadOwnerIds() in server/traffic-filters.ts
  // counts every row as the owner's, however old; marked_at_ms is the first mark, epoch ms.
  `CREATE TABLE IF NOT EXISTS internal_devices (
    visitor_id   TEXT PRIMARY KEY,
    label        TEXT,
    marked_at_ms INTEGER NOT NULL
  )`,
  // Visitors seen driving a browser under automation (navigator.webdriver === true),
  // by bilko_vid cookie id. Written once by /api/analytics/pageview (INSERT OR IGNORE);
  // server/page-hits.ts keeps an in-memory copy so page_hits and click_events rows are
  // stamped is_bot = 1 at write time. first_seen_ms is the first detection, epoch ms.
  `CREATE TABLE IF NOT EXISTS automation_visitors (
    visitor_id    TEXT PRIMARY KEY,
    first_seen_ms INTEGER NOT NULL
  )`,
  // Bilko-DB document store: named JSON/text docs per user per app (server/services/bilko-db.ts).
  `CREATE TABLE IF NOT EXISTS bilko_db_docs (
    app        TEXT NOT NULL,
    user_email TEXT NOT NULL,
    key        TEXT NOT NULL,
    kind       TEXT NOT NULL CHECK (kind IN ('json', 'text')),
    body       TEXT NOT NULL,
    bytes      INTEGER NOT NULL,
    version    INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (app, user_email, key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_bilko_db_docs_user ON bilko_db_docs(user_email)`,
  // Bilko-DB image store: PNG/JPEG/WebP/GIF per user per app (server/services/bilko-db.ts).
  // Bytes are split into <= 1 MiB rows in bilko_db_image_chunks; the bilko_db_images row is
  // written last, so an image exists (and counts toward quota) only once all chunks landed.
  // created_at is epoch ms.
  `CREATE TABLE IF NOT EXISTS bilko_db_images (
    id         TEXT PRIMARY KEY,
    app        TEXT NOT NULL,
    user_email TEXT NOT NULL,
    type       TEXT NOT NULL,
    bytes      INTEGER NOT NULL,
    chunks     INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_bilko_db_images_app_user ON bilko_db_images(app, user_email)`,
  `CREATE TABLE IF NOT EXISTS bilko_db_image_chunks (
    id      TEXT NOT NULL,
    idx     INTEGER NOT NULL,
    content BLOB NOT NULL,
    PRIMARY KEY (id, idx)
  )`,
  // Bilko-DB app teams: who may read/write team:<app> docs and images (server/services/bilko-db-team.ts).
  `CREATE TABLE IF NOT EXISTS bilko_db_team_members (
    app      TEXT NOT NULL,
    email    TEXT NOT NULL,
    role     TEXT NOT NULL CHECK (role IN ('owner', 'member')),
    added_by TEXT NOT NULL,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (app, email)
  )`,
  // Bilko-DB project registry: one validated registry entry per project (server/services/registry-db.ts).
  // version bumps by one per write (compare-and-set); updated_at is epoch ms.
  `CREATE TABLE IF NOT EXISTS bilko_db_projects (
    slug       TEXT PRIMARY KEY,
    position   INTEGER NOT NULL,
    entry_json TEXT NOT NULL,
    version    INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    updated_by TEXT NOT NULL
  )`,
  // Audit log for bilko_db_projects: one row per put/delete/import; at is epoch ms.
  // An 'import' row has slug NULL and the whole before/after registry arrays.
  `CREATE TABLE IF NOT EXISTS bilko_db_project_log (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    slug        TEXT,
    action      TEXT NOT NULL,
    before_json TEXT,
    after_json  TEXT,
    actor       TEXT NOT NULL,
    at          INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_bilko_db_project_log_slug ON bilko_db_project_log(slug)`,
  // Key/value state for Bilko-DB (registry import hash, API-written flag).
  `CREATE TABLE IF NOT EXISTS bilko_db_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
];

export const ADDITIVE_COLUMNS: Record<string, Array<[string, string]>> = {
  click_events: [
    ['ip', 'TEXT'],
    ['visitor_id', 'TEXT'],
    ['user_email', 'TEXT'],
    ['is_admin', 'INTEGER DEFAULT 0'],
    ['session_id', 'TEXT'],
    ['client_vid', 'TEXT'],
    ['track_name', 'TEXT'],
    // 1 = the request carried the bilko_internal marker (server/internal-traffic.ts); counts as MINE.
    ['is_internal', 'INTEGER DEFAULT 0'],
  ],
  page_hits: [
    ['ip', 'TEXT'],
    ['ua', 'TEXT'],
    ['referrer', 'TEXT'],
    ['visitor_id', 'TEXT'],
    ['user_email', 'TEXT'],
    ['is_admin', 'INTEGER DEFAULT 0'],
    ['session_id', 'TEXT'],
    ['client_vid', 'TEXT'],
    ['visitor_class', 'TEXT'],
    ['is_internal', 'INTEGER DEFAULT 0'],
  ],
  page_views: [
    ['email', 'TEXT'],
    ['utm_source', 'TEXT'],
    ['utm_medium', 'TEXT'],
    ['utm_campaign', 'TEXT'],
    ['utm_term', 'TEXT'],
    ['utm_content', 'TEXT'],
    ['visitor_id', 'TEXT'],
    ['session_id', 'TEXT'],
    ['is_new_visitor', 'INTEGER DEFAULT 0'],
    ['referrer_host', 'TEXT'],
    ['source_bucket', 'TEXT'],
    ['device', 'TEXT'],
    ['browser', 'TEXT'],
    ['os', 'TEXT'],
    ['is_bot', 'INTEGER DEFAULT 0'],
    ['is_admin', 'INTEGER DEFAULT 0'],
    ['created_at_ms', 'INTEGER'],
    ['is_internal', 'INTEGER DEFAULT 0'],
  ],
  funnel_events: [
    ['session_id', 'TEXT'],
    ['visitor_id', 'TEXT'],
    ['path', 'TEXT'],
    ['version', 'TEXT'],
    // Deployment environment ('prod' | 'dev' | 'test'); only telemetry ingest writes it.
    ['env', 'TEXT'],
    // 1 = the owner (web-products checkout_start from an IP with admin page hits).
    ['is_admin', 'INTEGER DEFAULT 0'],
    // 1 = the request UA is not a person's browser (classifyVisitor !== 'human');
    // set by /api/analytics/event and /api/telemetry/event.
    ['is_bot', 'INTEGER NOT NULL DEFAULT 0'],
    // 1 = the request carried the bilko_internal marker; every funnel_events insert that has a request sets it.
    ['is_internal', 'INTEGER DEFAULT 0'],
    // The telemetry client's props.recordId; partial UNIQUE index per tool (server/db.ts).
    ['record_id', 'TEXT'],
  ],
  // SEQUENCE of the booking's .ics: 0 when claimed, +1 per reschedule (server/services/service-bookings.ts).
  service_bookings: [['ics_sequence', 'INTEGER NOT NULL DEFAULT 0']],
  // record_id: the client's recordId, deduplicated by a partial UNIQUE index (server/db.ts).
  app_logs: [['env', 'TEXT'], ['record_id', 'TEXT']],
  // 'read' keys pass requireAdmin on GET/HEAD only; 'registry' keys also pass requireRegistryWriter
  // (server/services/admin-api-keys.ts) for any method.
  admin_api_keys: [['scope', "TEXT NOT NULL DEFAULT 'read'"]],
  app_errors: [
    ['env', 'TEXT'],
    // 1 = the request UA is not a person's browser; set by /api/telemetry/error.
    ['is_bot', 'INTEGER NOT NULL DEFAULT 0'],
    ['record_id', 'TEXT'],
  ],
  app_installs: [
    ['env', 'TEXT'],
    // First-run setup outcomes: JSON `{ <step>: <status> }` or NULL (sanitizeSeeds in routes/telemetry.ts).
    ['seeds', 'TEXT'],
  ],
  project_feedback: [
    ['parent_id', 'TEXT'],
    ['moderation_action', 'TEXT'],
    ['moderation_at', 'INTEGER'],
    ['moderation_reason', 'TEXT'],
    ['status', 'TEXT'],
    ['status_note', 'TEXT'],
    ['status_at', 'INTEGER'],
    ['receipt_hash', 'TEXT'],
    // The submitter's opaque `context` object, JSON, returned verbatim on the authed GET.
    ['context_json', 'TEXT'],
  ],
  // Stripe play-pack purchases keep the PaymentIntent id so a refund or dispute event finds its credit.
  play_purchases: [
    ['payment_ref', 'TEXT'],
  ],
  // Builder attribution, stamped once by a row's first insert (server/routes/tools/git-viewer.ts).
  git_viewer_profiles: [
    ['created_at', 'INTEGER'],
    ['built_by', 'TEXT'],
  ],
};
