"""使用只读应用获取目录。仅输出商品数量。"""

import os
import urllib.parse
import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def main():
    import json

    origin = os.environ.get("ACCTHUB_ORIGIN", "http://127.0.0.1:3100")
    url = urllib.parse.urlsplit(origin)
    if url.scheme != "https" and not (url.scheme == "http" and url.hostname == "127.0.0.1"):
        raise ValueError("非本机地址必须使用 HTTPS")
    endpoint = urllib.parse.urljoin(origin, "/api/open/v1/products")
    key = os.environ["ACCTHUB_APP_KEY"]
    request = urllib.request.Request(endpoint, headers={"Authorization": f"Bearer {key}"})
    with urllib.request.build_opener(NoRedirect).open(request, timeout=10) as response:
        payload = json.load(response)
    print("可见商品数", len(payload["products"]))


if __name__ == "__main__":
    main()
