"""Structured logging setup for the Linkus Dinkus container supervisor."""

import logging
import os

import structlog

LOG_FORMAT_ENVIRONMENT_VARIABLE = "LOG_FORMAT"
JSON_LOG_FORMAT = "json"


def configure_logging() -> None:
  """Configures stdlib and structlog for JSON container logs or human-readable console output."""
  if os.environ.get(LOG_FORMAT_ENVIRONMENT_VARIABLE) == JSON_LOG_FORMAT:
    shared_processors: list[structlog.types.Processor] = [
      structlog.processors.add_log_level,
      structlog.processors.TimeStamper(fmt="iso", utc=True),
      structlog.processors.EventRenamer("message"),
    ]

    formatter = structlog.stdlib.ProcessorFormatter(
      foreign_pre_chain=[
        structlog.stdlib.add_logger_name,
        *shared_processors,
      ],
      processors=[
        structlog.stdlib.ProcessorFormatter.remove_processors_meta,
        structlog.processors.JSONRenderer(),
      ],
    )

    handler = logging.StreamHandler()
    handler.setFormatter(formatter)

    root_logger = logging.getLogger()
    root_logger.handlers.clear()
    root_logger.addHandler(handler)
    root_logger.setLevel(logging.INFO)

    structlog.configure(
      processors=[
        *shared_processors,
        structlog.processors.JSONRenderer(),
      ],
    )
    return

  logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
  structlog.configure(
    processors=[
      structlog.processors.add_log_level,
      structlog.processors.TimeStamper(fmt="iso"),
      structlog.dev.ConsoleRenderer(colors=False),
    ],
  )
