"""Validated request models for the HTTP API."""

from pydantic import BaseModel, Field


class ServerInput(BaseModel):
    name: str = Field(min_length=2, max_length=80)
    hostname: str = Field(min_length=2, max_length=253)
    region: str = Field(default="Unassigned", min_length=2, max_length=80)


class MetricInput(BaseModel):
    cpu_percent: float = Field(ge=0, le=100)
    memory_percent: float = Field(ge=0, le=100)
    disk_percent: float = Field(ge=0, le=100)
    memory_total_bytes: int = Field(default=0, ge=0)
    disk_total_bytes: int = Field(default=0, ge=0)
    load_1m: float = Field(default=0, ge=0)
    uptime_seconds: int = Field(default=0, ge=0)


class ThresholdInput(BaseModel):
    cpu: float = Field(ge=1, le=100)
    memory: float = Field(ge=1, le=100)
    disk: float = Field(ge=1, le=100)
