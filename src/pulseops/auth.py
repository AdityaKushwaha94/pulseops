"""Authentication dependencies for the PulseOps management API."""

from __future__ import annotations

import secrets

from fastapi import Header, HTTPException

from pulseops.config import ADMIN_TOKEN


def require_admin(authorization: str | None = Header(default=None)) -> None:
    """Require the single configured admin bearer token for manager routes."""
    if len(ADMIN_TOKEN) < 32:
        raise HTTPException(503, "PulseOps administrator authentication is not configured.")

    scheme, separator, token = (authorization or "").partition(" ")
    if not separator or scheme.lower() != "bearer" or not secrets.compare_digest(token, ADMIN_TOKEN):
        raise HTTPException(
            401,
            "Valid administrator bearer token required.",
            headers={"WWW-Authenticate": "Bearer"},
        )
