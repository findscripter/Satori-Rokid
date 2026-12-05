"""Check export boundaries and real static HTTP paths under a GitHub Pages prefix."""
import argparse
from functools import partial
import hashlib
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import threading
import unittest
from urllib.request import build_opener, ProxyHandler

import export_background_replay as exporter


class ExportBoundaryTests(unittest.TestCase):
    def test_https_is_not_mistaken_for_a_windows_drive(self):
        value = {"url": exporter.FOUR_K + "/sequence-01-4k.mp4"}
        self.assertEqual(exporter.public_values(value), value)

    def test_local_paths_and_credentials_are_rejected(self):
        for value in ("C:\\Users\\someone\\private.json", "E:/private/data", "http://127.0.0.1:8875/",
                      "sk-" + "x"*24, "apikey_" + "x"*24, {"profile": "key_store"}):
            with self.subTest(value=type(value).__name__):
                with self.assertRaises(ValueError):
                    exporter.public_values(value)

    def test_review_route_becomes_relative(self):
        value = {"review": {"image": "/review/F0001.jpg"}}
        self.assertEqual(exporter.public_values(value)["review"]["image"], "review/F0001.jpg")
        self.assertEqual(value["review"]["image"], "/review/F0001.jpg")

    def test_conflicting_or_unverifiable_inputs_fail(self):
        track = {"video": "sequence-01", "observations": [{"tick": 2, "inputHash": "a"}],
                 "updates": [{"inputAt": 2, "inputHash": "b"}]}
        with self.assertRaises(ValueError):
            exporter.collect_frames([track])
        track["updates"] = [{"inputAt": 3, "inputHash": None}]
        with self.assertRaises(ValueError):
            exporter.collect_frames([track])


def verify_static_site(site):
    site = site.resolve()
    index = exporter.read_json(site / "data/index.json")
    tracks = [exporter.read_json(site / desc["file"]) for desc in index["tracks"]]
    checks = exporter.validate_site(site, index, tracks)
    manifest = exporter.read_json(site / "manifest.json")
    for item in manifest["files"]:
        path = (site / item["path"]).resolve()
        if not path.is_relative_to(site) or not path.is_file():
            raise AssertionError("Manifest path escaped the exported site")
        binary = path.read_bytes()
        if len(binary) != item["bytes"] or hashlib.sha256(binary).hexdigest() != item["sha256"]:
            raise AssertionError("Exported file no longer matches its frozen manifest")
        if path.suffix in (".html", ".js", ".css", ".json", ".txt") and exporter.PRIVATE.search(binary.decode("utf-8")):
            raise AssertionError("Sensitive or local-only reference in static payload")
    script = (site / "app.js").read_text(encoding="utf-8")
    if 'src="/frame/' in script or '"/review/' in script:
        raise AssertionError("Local absolute asset route remains")
    if any(t["condition"] not in exporter.CONDITIONS for t in tracks):
        raise AssertionError("A fixed-guidance track was exported")

    class PrefixHandler(SimpleHTTPRequestHandler):
        def translate_path(self, path):
            prefix = "/Satori-Rokid/"
            if not path.startswith(prefix):
                return str(site.parent / "_unmounted_path_")
            return super().translate_path("/" + path[len(prefix):])

        def log_message(self, *args):
            pass

    handler = partial(PrefixHandler, directory=str(site.parent))
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    worker = threading.Thread(target=server.serve_forever, daemon=True)
    worker.start()
    relative = ["", "app.js", "style.css", "data/index.json", "MEDIA-NOTICE.txt", "LICENSE-CaptainCook4D.txt"]
    relative.extend(desc["file"] for desc in index["tracks"])
    for track in tracks:
        for item in (track["observations"][0], track["observations"][-1]):
            relative.append(f"frame/{track['video']}/{item['tick']}.jpg")
    relative.append(next((site / "review").glob("*.jpg")).relative_to(site).as_posix())
    try:
        opener = build_opener(ProxyHandler({}))
        for asset in sorted(set(relative)):
            with opener.open(f"http://127.0.0.1:{server.server_port}/Satori-Rokid/{site.name}/" + asset, timeout=5) as response:
                body = response.read()
                if response.status != 200 or not body or len(body) != int(response.headers["Content-Length"]):
                    raise AssertionError("Static prefix request failed")
    finally:
        server.shutdown()
        server.server_close()
        worker.join(timeout=5)
    return {**checks, "manifest_entries_verified": len(manifest["files"]),
            "http_prefix_requests": len(set(relative)), "external_video_playback": "must verify on the deployed site"}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--site", type=Path)
    args = parser.parse_args()
    result = unittest.TextTestRunner(verbosity=2).run(unittest.defaultTestLoader.loadTestsFromTestCase(ExportBoundaryTests))
    if not result.wasSuccessful():
        raise SystemExit(1)
    if args.site:
        print(json.dumps(verify_static_site(args.site), ensure_ascii=False))
