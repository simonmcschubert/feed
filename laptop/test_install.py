"""Tests for install: run into a temporary HOME, from the checkout and piped
as from GitHub (files from a file:// base), with a stand-in for xdg-mime."""

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
URL = "https://feed.example.ts.net:8443/"


class InstallTest(unittest.TestCase):
    def setUp(self):
        self.home = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.home)
        self.bin = self.home / "stubs"
        self.bin.mkdir()
        self.log = self.home / "xdg-mime.log"
        (self.bin / "xdg-mime").write_text(
            f'#!/bin/sh\nprintf "%s\\n" "$*" >> "{self.log}"\n[ "$1" = query ] && echo feed-open.desktop\nexit 0\n'
        )
        (self.bin / "xdg-mime").chmod(0o755)
        self.env = {
            "HOME": str(self.home),
            "PATH": f"{self.bin}:{os.environ['PATH']}",
            "FEED_RAW_BASE": HERE.as_uri(),
        }

    def check(self, done, url=URL):
        self.assertEqual(done.returncode, 0, done.stderr)
        apps = self.home / ".local/share/applications"
        opener = self.home / ".local/bin/feed-open"
        self.assertEqual(opener.read_bytes(), (HERE / "feed-open").read_bytes())
        self.assertTrue(os.access(opener, os.X_OK))
        self.assertEqual((apps / "icons/Feed.png").read_bytes(), (HERE / "icon.png").read_bytes())
        handler = (apps / "feed-open.desktop").read_text()
        self.assertIn(f"Exec={opener} %u\n", handler)
        self.assertIn("MimeType=x-scheme-handler/feed-open;\n", handler)
        self.assertIn("NoDisplay=true\n", handler)
        entry = (apps / "Feed.desktop").read_text()
        self.assertIn(f"Exec=omarchy-launch-webapp {url}\n", entry)
        self.assertIn(f"Icon={apps}/icons/Feed.png\n", entry)
        self.assertIn("default feed-open.desktop x-scheme-handler/feed-open", self.log.read_text().splitlines())

    def test_from_the_checkout(self):
        done = subprocess.run(["bash", str(HERE / "install"), URL.rstrip("/")], env={**self.env, "FEED_RAW_BASE": "file:///nowhere"}, capture_output=True, text=True, timeout=60)
        self.check(done)

    def test_piped_downloads_the_files(self):
        with open(HERE / "install", "rb") as script:
            done = subprocess.run(["bash", "-s", "--", URL], stdin=script, env=self.env, capture_output=True, text=True, timeout=60, cwd=self.home)
        self.check(done)
        self.assertIn("Always allow", done.stdout)

    def test_the_default_address_and_bad_ones(self):
        done = subprocess.run(["bash", str(HERE / "install")], env=self.env, capture_output=True, text=True, timeout=60)
        self.check(done, "https://minis-1.taildb80ab.ts.net:8443/")
        for bad in ("javascript:alert(1)", "https://a.example/ x", "https://a.example/$(id)", "--nope"):
            done = subprocess.run(["bash", str(HERE / "install"), bad], env=self.env, capture_output=True, text=True, timeout=60)
            self.assertEqual(done.returncode, 1, bad)

    def test_a_download_that_fails_installs_nothing(self):
        with open(HERE / "install", "rb") as script:
            done = subprocess.run(["bash", "-s"], stdin=script, env={**self.env, "FEED_RAW_BASE": "file:///nowhere"}, capture_output=True, text=True, timeout=60, cwd=self.home)
        self.assertEqual(done.returncode, 1)
        self.assertIn("could not download", done.stderr)
        self.assertFalse((self.home / ".local").exists())


if __name__ == "__main__":
    unittest.main()
