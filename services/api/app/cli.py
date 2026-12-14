"""Platform-admin CLI for tenants and setup codes.

Run inside the API container, for example:

    python -m app.cli tenant-create --name "Example Company" --slug example
    python -m app.cli setup-code-issue --tenant <tenant-id>
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta

import click
from sqlalchemy import select

from app.core.config import settings
from app.core.setup_codes import generate_setup_code, hash_setup_code
from app.db import get_session_factory
from app.models.setup_code import SetupCode
from app.models.tenant import Tenant


@click.group()
def cli() -> None:
    """invenTory platform administration."""


@cli.command("tenant-create")
@click.option("--name", required=True, help="Company / tenant display name.")
@click.option("--slug", default=None, help="Optional unique slug.")
def tenant_create(name: str, slug: str | None) -> None:
    """Create an empty tenant. One company = one tenant."""

    async def _run() -> None:
        async with get_session_factory()() as db:
            tenant = Tenant(name=name.strip(), slug=(slug.strip() if slug else None))
            db.add(tenant)
            await db.commit()
            click.echo(f"tenant_id={tenant.id}")
            click.echo(f"name={tenant.name}")

    asyncio.run(_run())


@cli.command("tenant-list")
def tenant_list() -> None:
    """List tenants and their ids."""

    async def _run() -> None:
        async with get_session_factory()() as db:
            rows = (await db.execute(select(Tenant).order_by(Tenant.created_at))).scalars().all()
            for tenant in rows:
                state = "active" if tenant.is_active else "disabled"
                click.echo(f"{tenant.id}\t{tenant.name}\t{state}")

    asyncio.run(_run())


@cli.command("setup-code-issue")
@click.option("--tenant", "tenant_id", required=True, help="Tenant id.")
@click.option("--note", default=None, help="Optional audit note.")
def setup_code_issue(tenant_id: str, note: str | None) -> None:
    """Issue a single-use setup code (printed once, stored hashed)."""

    async def _run() -> None:
        async with get_session_factory()() as db:
            tenant = await db.scalar(select(Tenant).where(Tenant.id == tenant_id).limit(1))
            if tenant is None:
                raise click.ClickException(f"Unknown tenant: {tenant_id}")
            if not tenant.is_active:
                raise click.ClickException("Tenant is disabled")

            code = generate_setup_code()
            expires_at = datetime.now(UTC) + timedelta(days=settings.setup_code_ttl_days)
            db.add(
                SetupCode(
                    tenant_id=tenant.id,
                    code_hash=hash_setup_code(code),
                    expires_at=expires_at,
                    note=(note or "").strip() or None,
                )
            )
            await db.commit()
            click.echo(f"setup_code={code}")
            click.echo(f"tenant_id={tenant.id}")
            click.echo(f"expires_at={expires_at.isoformat()}")

    asyncio.run(_run())


if __name__ == "__main__":
    cli()
