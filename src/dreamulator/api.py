"""FastAPI application for dreamulator."""

from __future__ import annotations

import logging
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, PlainTextResponse, Response

from dreamulator import __version__
from dreamulator.api_routes.civmap import router as civmap_router
from dreamulator.api_routes.climate_trials import router as climate_trials_router
from dreamulator.api_routes.guard import router as guard_router
from dreamulator.api_routes.maps import preview_router as elevation_preview_router
from dreamulator.api_routes.maps import router as maps_router
from dreamulator.api_routes.narrate import router as narrate_router
from dreamulator.api_routes.packs import router as packs_router
from dreamulator.api_routes.refinement_repo import router as refinement_repo_router
from dreamulator.api_routes.region_refinement import router as region_refinement_router
from dreamulator.api_routes.worlds import router as worlds_router
from dreamulator.api_routes.worlds import templates_router

logger = logging.getLogger(__name__)

app = FastAPI(
    title="Dreamulator API",
    description="Fantasy world building and simulation tool",
    version=__version__,
)

# CORS for frontend dev server
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://localhost:8000", "http://127.0.0.1:5173"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Register API routers
app.include_router(worlds_router)
app.include_router(templates_router)
app.include_router(narrate_router)
app.include_router(maps_router)
app.include_router(climate_trials_router)
app.include_router(elevation_preview_router)
app.include_router(civmap_router)
app.include_router(guard_router)
app.include_router(packs_router)
app.include_router(refinement_repo_router)
app.include_router(region_refinement_router)


@app.get("/api/health")
def health_check() -> dict[str, object]:
    """Health check endpoint."""
    return {"ok": True, "service": "dreamulator"}


# ---------------------------------------------------------------------------
# Frontend static file serving
# ---------------------------------------------------------------------------


STATIC_BUILD_STAMP = 'name="dreamulator-build-mode" content="static"'


def _is_static_build(dist: Path) -> bool:
    """Whether ``dist`` holds a static-mode bundle.

    The frontend build stamps its deployment mode into ``index.html`` (see
    ``buildModeStamp`` in vite.config.ts). Static builds output to
    ``frontend/dist-static``; a static bundle under ``dist/`` is a leftover
    and makes the served UI behave like the read-only site. A bundle without
    the stamp predates the marker and is served without a verdict.
    """
    index = dist / "index.html"
    try:
        return STATIC_BUILD_STAMP in index.read_text(encoding="utf-8")
    except OSError:
        return False


def _find_frontend_dist() -> Path | None:
    """Walk up from project root to find frontend/dist/."""
    current = Path(__file__).resolve().parent
    while current != current.parent:
        if (current / "pyproject.toml").exists():
            dist = current / "frontend" / "dist"
            if dist.exists():
                if _is_static_build(dist):
                    logger.warning(
                        "frontend/dist holds a static-mode bundle, so the UI behaves like the "
                        "read-only static site. Run `cd frontend && npm run build` for the "
                        "API-mode UI; static builds go to frontend/dist-static/."
                    )
                return dist
            return None
        current = current.parent
    return None


_frontend_dist = _find_frontend_dist()


@app.get("/", response_model=None, include_in_schema=False)
def serve_index() -> Response:
    """Serve the frontend SPA entry point."""
    if _frontend_dist is not None:
        index_file = _frontend_dist / "index.html"
        if index_file.exists():
            return HTMLResponse(index_file.read_text(encoding="utf-8"))
    return PlainTextResponse(
        "Dreamulator API is running.\n"
        "To use the web UI, build the frontend first:\n"
        "  cd frontend && npm run build\n"
        "Then restart the server.",
        status_code=200,
    )


@app.get("/{full_path:path}", response_model=None, include_in_schema=False)
def serve_spa(request: Request) -> Response:
    """Catch-all: serve static assets or fall back to index.html for SPA routing."""
    if _frontend_dist is None:
        return PlainTextResponse("Frontend not built", status_code=404)

    # Try to serve the requested static file
    path = request.path_params.get("full_path", "")
    file_path = _frontend_dist / path
    if file_path.is_file():
        return PlainTextResponse(
            file_path.read_bytes(),
            media_type=_guess_media_type(str(file_path)),
        )

    # Fall back to index.html for client-side routing
    index_file = _frontend_dist / "index.html"
    if index_file.exists():
        return HTMLResponse(index_file.read_text(encoding="utf-8"))

    return PlainTextResponse("Not Found", status_code=404)


def _guess_media_type(path: str) -> str:
    """Guess MIME type from file extension."""
    ext = path.rsplit(".", 1)[-1].lower() if "." in path else ""
    types = {
        "html": "text/html",
        "txt": "text/plain",
        "sha256": "text/plain",
        "zip": "application/zip",
        "css": "text/css",
        "js": "application/javascript",
        "mjs": "application/javascript",
        "wasm": "application/wasm",
        "json": "application/json",
        "svg": "image/svg+xml",
        "png": "image/png",
        "jpg": "image/jpeg",
        "ico": "image/x-icon",
        "woff": "font/woff",
        "woff2": "font/woff2",
    }
    return types.get(ext, "application/octet-stream")
