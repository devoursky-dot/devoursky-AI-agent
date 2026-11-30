"""Inference-only link from the v2.61 bridge to the school AI app."""
import json
import re
import threading
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

LOCAL_APP = "http://127.0.0.1:18765"
SCHOOL_APP = "http://127.0.0.1:18765"
PREFIX = "/school-ai"
MAX_FILE = 15 * 1024 * 1024
MAX_RESPONSE = 21 * 1024 * 1024


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class SchoolAiLink:
    def __init__(self, local=LOCAL_APP, school=None):
        self.addresses = ((local, "local"),)
        self.destination = None
        self.lock = threading.Lock()
        self.opener = build_opener(ProxyHandler({}), NoRedirect())

    def request(self, origin, path, method="GET", body=None, headers=None, timeout=12):
        request = Request(origin + path, data=body, method=method, headers=headers or {})
        try:
            response = self.opener.open(request, timeout=timeout)
        except HTTPError as error:
            response = error
        with response:
            raw = response.read(MAX_RESPONSE + 1)
            if len(raw) > MAX_RESPONSE:
                raise ValueError("School AI response exceeds the size limit")
            value = json.loads(raw)
            if not isinstance(value, dict):
                raise ValueError("School AI returned an invalid response")
            return response.status, value

    def locate(self):
        with self.lock:
            if self.destination is not None:
                return self.destination
            for address, source in self.addresses:
                try:
                    status, response = self.request(address, "/v1/health", timeout=4)
                except (OSError, ValueError):
                    continue
                if status == 200 and response.get("ok") is True and response.get("service") == "gnflhs-school-ai":
                    self.destination = address, source
                    return self.destination
        raise ConnectionError(
            "School AI API is unreachable. The public port may still forward to the old bridge."
        )

    @staticmethod
    def route(path, method):
        if not path.startswith(PREFIX + "/"):
            return None
        path = path[len(PREFIX):]
        if method == "GET" and (path == "/v1/health" or re.fullmatch(r"/v1/(jobs|files)/[A-Za-z0-9_-]{1,80}", path)):
            return path
        if method == "POST" and path in ("/v1/jobs", "/v1/files"):
            return path
        return None

    def forward(self, path, method, body=None, headers=None):
        address, source = self.locate()
        status, result = self.request(address, path, method, body, headers)
        if path == "/v1/health" and status == 200:
            if result.get("service") != "gnflhs-school-ai":
                raise ValueError("The configured endpoint no longer identifies as School AI")
            result = {**result, "bridge": "2.6.1", "source": source}
        return status, result
