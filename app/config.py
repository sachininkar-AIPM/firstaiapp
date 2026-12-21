"""Application settings. The only module that reads the environment."""

from functools import lru_cache
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    # Zone assumed for a photo whose date carries no offset, when the
    # uploader's own zone is not known.
    default_timezone: str = "America/Chicago"
    max_upload_files: int = 200
    max_upload_bytes: int = 50 * 1024 * 1024

    @field_validator("default_timezone")
    @classmethod
    def _zone_must_load(cls, value: str) -> str:
        # Never fall back to UTC silently: an unknown zone stops startup.
        try:
            ZoneInfo(value)
        except (ZoneInfoNotFoundError, ValueError) as exc:
            raise ValueError(f"Unknown time zone: {value}") from exc
        return value


@lru_cache
def get_settings() -> Settings:
    return Settings()
