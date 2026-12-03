"""Checker B HTTP service. Run: uvicorn checker_b_app:app --host 0.0.0.0 --port 3302"""
import json

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from checker_b import BadRequest, decide, validate

MAX_BODY = 16 * 1024

# No /docs or /openapi.json: FastAPI would publish a generated schema that disagrees with
# docs/checker-openapi.yaml (the only contract) and add unauthenticated surface.
app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)


def _error(status, reason):
    code = "BAD_REQUEST" if status == 400 else "PAYLOAD_TOO_LARGE"
    return JSONResponse({"error": code, "reason": reason}, status_code=status)


def _reject_constant(name):
    raise ValueError(f"non-finite number {name}")


@app.get("/health")
def health():
    return {"status": "ok"}


@app.post("/check")
async def check(request: Request):
    body = b""
    async for chunk in request.stream():
        body += chunk
        if len(body) > MAX_BODY:
            return _error(413, "body larger than 16 KB")
    try:
        rid, point, area = validate(json.loads(body, parse_constant=_reject_constant))
    except (ValueError, RecursionError) as e:
        # BadRequest, JSONDecodeError and UnicodeDecodeError are all ValueError.
        return _error(400, str(e) if isinstance(e, BadRequest) else "body is not valid JSON")
    return {"request_id": rid, "spec_version": 1, "result": "INSIDE" if decide(point, area) else "OUTSIDE"}
