"""Tests for export-omarchy-feed: an omarchy-feed database read without
changing it, and what is posted, to a stand-in for Feed."""

import hashlib
import http.server
import importlib.machinery
import importlib.util
import io
import json
import shutil
import sqlite3
import tempfile
import threading
import unittest
from contextlib import redirect_stdout
from pathlib import Path

HERE = Path(__file__).resolve().parent


def load():
    loader = importlib.machinery.SourceFileLoader("export_omarchy_feed", str(HERE / "export-omarchy-feed"))
    spec = importlib.util.spec_from_loader("export_omarchy_feed", loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


export = load()

# The part of omarchy-feed's schema the export reads.
SCHEMA = """
CREATE TABLE sources (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, platform TEXT, site TEXT NOT NULL, title TEXT NOT NULL,
  url TEXT NOT NULL, fetch_url TEXT NOT NULL UNIQUE, added_at INTEGER NOT NULL, synced_at INTEGER, error TEXT);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE templates (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, prompt TEXT NOT NULL);
"""


class FakeFeed(http.server.BaseHTTPRequestHandler):
    posted = []
    status = 200

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        FakeFeed.posted.append((self.path, dict(self.headers), json.loads(body)))
        answer = (
            {"sources": {"added": 1, "skipped": 1, "failed": []}, "templates": {"added": 1, "replaced": 0, "skipped": 0}, "settings": {"changed": ["readerStyle"], "ignored": []}}
            if FakeFeed.status == 200
            else {"error": "Only the owner can use Feed (Tailscale login)"}
        )
        data = json.dumps(answer).encode()
        self.send_response(FakeFeed.status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


class ExportTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        self.db = self.tmp / "feed.db"
        db = sqlite3.connect(self.db)
        db.execute("PRAGMA journal_mode=WAL")
        db.executescript(SCHEMA)
        db.execute("INSERT INTO sources VALUES (1, 'youtube', 'youtube', 'youtube.com', 'Theo', 'https://www.youtube.com/channel/UCbRP3c757lWg9M-U7TyEkXA', 'https://www.youtube.com/feeds/videos.xml?playlist_id=UULFbRP3c757lWg9M-U7TyEkXA', 1, NULL, NULL)")
        db.execute("INSERT INTO sources VALUES (2, 'feed', 'substack', 'bensbites.com', 'Ben''s Bites', 'https://www.bensbites.com/', 'https://www.bensbites.com/feed', 1, NULL, NULL)")
        db.execute("INSERT INTO templates (name, prompt) VALUES ('Briefing', 'Brief.'), ('Mine', 'My own.')")
        db.executemany("INSERT INTO settings VALUES (?, ?)", [("reader_style", "book"), ("summaries", "on"), ("summary_template", "2"), ("templates", "added"), ("update_channel", "stable")])
        db.commit()
        db.close()
        self.digest = hashlib.sha256(self.db.read_bytes()).hexdigest()

        FakeFeed.posted, FakeFeed.status = [], 200
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FakeFeed)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    def run_export(self, *args):
        out = io.StringIO()
        with redirect_stdout(out):
            code = export.main([*args, "--db", str(self.db)])
        return code, out.getvalue()

    def test_reads_sources_templates_and_settings(self):
        self.assertEqual(
            export.read(self.db),
            {
                "sources": [
                    {"url": "https://www.youtube.com/channel/UCbRP3c757lWg9M-U7TyEkXA", "fetchUrl": "https://www.youtube.com/feeds/videos.xml?playlist_id=UULFbRP3c757lWg9M-U7TyEkXA", "title": "Theo"},
                    {"url": "https://www.bensbites.com/", "fetchUrl": "https://www.bensbites.com/feed", "title": "Ben's Bites"},
                ],
                "templates": [{"name": "Briefing", "prompt": "Brief."}, {"name": "Mine", "prompt": "My own."}],
                "settings": {"readerStyle": "book", "summaries": True, "summaryTemplate": "Mine"},
            },
        )
        self.assertEqual(hashlib.sha256(self.db.read_bytes()).hexdigest(), self.digest)

    def test_posts_to_feeds_import_as_its_own_page_would(self):
        code, out = self.run_export(self.url)
        self.assertEqual(code, 0)
        [(path, headers, body)] = FakeFeed.posted
        self.assertEqual(path, "/api/import")
        self.assertEqual(headers["Origin"], self.url)
        self.assertEqual(headers["Content-Type"], "application/json")
        self.assertEqual(body, export.read(self.db))
        self.assertIn("Sources: 1 added, 1 already there, 0 failed", out)
        self.assertEqual(hashlib.sha256(self.db.read_bytes()).hexdigest(), self.digest)

    def test_dry_run_sends_nothing(self):
        code, out = self.run_export(self.url, "--dry-run")
        self.assertEqual((code, FakeFeed.posted), (0, []))
        self.assertIn('"summaryTemplate": "Mine"', out)

    def test_says_what_went_wrong(self):
        FakeFeed.status = 403
        with self.assertRaises(SystemExit) as raised:
            self.run_export(self.url)
        self.assertEqual(str(raised.exception), "export-omarchy-feed: Feed answered 403 Only the owner can use Feed (Tailscale login)")
        with self.assertRaises(SystemExit) as raised:
            export.main([self.url, "--db", str(self.tmp / "missing.db")])
        self.assertIn("no omarchy-feed database", str(raised.exception))


if __name__ == "__main__":
    unittest.main()
