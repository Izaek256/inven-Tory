"""
Application settings loaded from environment variables via pydantic-settings.

All configuration comes from environment variables (or a .env file).
No secrets are hard-coded here — see .env.example for the full list.
"""

from pydantic import AliasChoices, Field, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Central settings object. Import and use `settings` singleton below."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
        populate_by_name=True,
    )

    # ── API ────────────────────────────────────────────────────────────────────
    api_host: str = "0.0.0.0"
    api_port: int = 8000
    environment: str = "development"
    log_level: str = "INFO"

    # ── Database ───────────────────────────────────────────────────────────────
    database_url: str = "postgresql+asyncpg://postgres:changeme@localhost:5432/inventory"

    # ── Security ───────────────────────────────────────────────────────────────
    secret_key: str = "CHANGE_ME_IN_PRODUCTION"
    access_token_expire_minutes: int = 60
    refresh_token_expire_days: int = 30

    # ── Tenant setup codes ─────────────────────────────────────────────────────
    # Extra secret mixed into setup-code hashes; rotate to invalidate open codes.
    setup_code_pepper: str = ""
    setup_code_ttl_days: int = 7

    # ── Rate limiting / lockout ────────────────────────────────────────────────
    rate_limit_enabled: bool = True
    login_rate_limit_per_minute: int = 20
    login_lockout_threshold: int = 5
    login_lockout_window_minutes: int = 15
    login_lockout_minutes: int = 15
    claim_rate_limit_per_hour: int = 10
    restore_rate_limit_per_minute: int = 20

    # ── CORS ───────────────────────────────────────────────────────────────────
    # CORS_ORIGINS_RAW is the canonical name; CORS_ORIGINS is accepted too so
    # the older documented value keeps working.
    cors_origins_raw: str = Field(
        default=(
            "http://localhost:5173,http://localhost:3000,http://localhost:3001,"
            "http://localhost:1420,http://127.0.0.1:1420,http://127.0.0.1:3000,"
            "http://127.0.0.1:3001,http://127.0.0.1:5173,http://tauri.localhost"
        ),
        validation_alias=AliasChoices("CORS_ORIGINS_RAW", "CORS_ORIGINS"),
    )
    cors_origin_regex: str = ""
    # Docs are off in production unless explicitly enabled.
    enable_docs: bool = True

    @property
    def cors_origins(self) -> list[str]:
        return [o.strip() for o in self.cors_origins_raw.split(",") if o.strip()]

    # ── Sync ───────────────────────────────────────────────────────────────────
    sync_batch_size: int = 100
    sync_retry_max: int = 5
    sync_retry_backoff_base_seconds: int = 2
    sync_coalescing_window_s: float = 0.5
    sync_request_timeout_s: int = 30
    compression_enabled: bool = True
    cache_ttl_s: int = 30
    max_batch_size: int = 1000

    # ── Performance / observability ────────────────────────────────────────────
    # Log any API request or SQL statement that takes longer than this many
    # milliseconds.  Set to 0 to disable slow-query logging entirely.
    slow_query_threshold_ms: int = 500
    sql_echo: bool = False

    # ── Low-stock rule ─────────────────────────────────────────────────────────
    # Fallback threshold used when a product's own low_stock_threshold is NULL.
    # The desktop hardcodes 5; this setting keeps the two in sync.
    default_low_stock_threshold: int = 5

    # ── Server-Sent Events ─────────────────────────────────────────────────────
    # Maximum simultaneous SSE connections across all workers.
    sse_max_connections: int = 200
    # Heartbeat interval in seconds to keep idle streams alive through proxies.
    sse_heartbeat_seconds: int = 15

    # ── Search index ──────────────────────────────────────────────────────────
    # When the catalogue exceeds this size the web switches to server-side
    # search instead of the in-memory index.
    search_index_max_products: int = 50000

    @field_validator("environment")
    @classmethod
    def validate_environment(cls, v: str) -> str:
        allowed = {"development", "staging", "production"}
        if v not in allowed:
            raise ValueError(f"environment must be one of {allowed}")
        return v

    @model_validator(mode="after")
    def validate_secret_key(self) -> "Settings":
        if self.environment == "production" and self.secret_key == "CHANGE_ME_IN_PRODUCTION":
            raise ValueError(
                "SECRET_KEY must be changed from the default value in production environment"
            )
        return self


settings = Settings()
