"""Tests for feed-open: which links it opens, and where, with stand-ins for
hyprctl and the launchers. Run: python3 -m unittest discover -s laptop -v"""

import importlib.machinery
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import urllib.parse
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / "feed-open"


def load():
    loader = importlib.machinery.SourceFileLoader("feed_open", str(SCRIPT))
    spec = importlib.util.spec_from_loader("feed_open", loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


feed_open = load()


def link(url):
    """A link as Feed's page writes it (encodeURIComponent)."""
    return feed_open.SCHEME + urllib.parse.quote(url, safe="-_.!~*'()")


class AddressTest(unittest.TestCase):
    def test_takes_the_web_address_out_of_a_feed_open_link(self):
        for url in (
            "https://www.youtube.com/watch?v=aaa&t=75s",
            "https://x.com/someone/status/123",
            "http://example.com/a%20b?q=%26",
        ):
            self.assertEqual(feed_open.address(link(url)), url)
        self.assertEqual(feed_open.address("FEED-OPEN:https%3A%2F%2Fyoutu.be%2Faaa"), "https://youtu.be/aaa")

    def test_refuses_everything_else(self):
        for value in (
            "https://www.youtube.com/watch?v=aaa",  # not a feed-open: link
            "xfeed-open:https%3A%2F%2Fexample.com",
            link("javascript:alert(1)"),
            link("file:///etc/passwd"),
            link("mailto:team@example.com"),
            link("https:///no-host"),
            link("https://x.example/ --flag"),
            link("https://x.example/\n--flag"),
            link("https://x.example/\x00"),
            "feed-open:https://x.example/ --flag",
            "feed-open:",
            link("https://[::1"),
        ):
            with self.assertRaises(feed_open.Refused, msg=value):
                feed_open.address(value)


class OpenerTest(unittest.TestCase):
    """Outside Hyprland: one command per link, by kind."""

    def opened(self, url, which=lambda name: None):
        launched = []
        where = feed_open.LinkOpener(None, launch=launched.append, which=which).open(url)
        return launched[0], where

    def test_x_links_open_in_the_x_app(self):
        for url in ("https://x.com/someone/status/123", "https://www.x.com/someone", "https://twitter.com/someone/status/123"):
            self.assertEqual(self.opened(url), (["omarchy-launch-webapp", url], "X"))
        for url in ("https://x.com.example/someone", "https://notx.com/", "https://help.x.com/en"):
            self.assertEqual(self.opened(url)[1], "the browser", url)

    def test_videos_open_in_the_youtube_app(self):
        for url in ("https://www.youtube.com/watch?v=aaa", "https://youtu.be/aaa", "https://m.youtube.com/watch?v=b"):
            self.assertEqual(self.opened(url), (["omarchy-launch-webapp", url], "YouTube"))
        self.assertEqual(self.opened("https://www.youtube.com/@theo")[1], "the browser")
        self.assertEqual(self.opened("https://youtube.com/live")[1], "YouTube")

    def test_other_links_open_in_the_browser(self):
        url = "https://example.com/post"
        self.assertEqual(self.opened(url), (["xdg-open", url], "the browser"))
        self.assertEqual(self.opened(url, which=lambda name: f"/usr/bin/{name}"), (["omarchy-launch-browser", url], "the browser"))


class WebAppTest(unittest.TestCase):
    """Videos and X links in Omarchy's web apps, with a stand-in for hyprctl:
    Feed on workspace 1, and a new window where `lands_on` says."""

    VIDEO = "https://www.youtube.com/watch?v=aaa"

    def setUp(self):
        self.clients = []
        self.workspaces = []
        self.monitors = [{"name": "eDP-1", "focused": True, "activeWorkspace": {"id": 1}}]
        self.window("0xfeed", "chrome-minis-1.taildb80ab.ts.net__-Default", 1)
        self.lua = True  # Hyprland configured in Lua, as in Omarchy 4.5
        self.dispatched = []
        self.launched = []
        self.lands_on = None  # the workspace the new window opens on; None: it doesn't

    def window(self, address, cls, workspace, focus=0):
        self.clients.append({"address": address, "class": cls, "workspace": {"id": workspace}, "mapped": True, "focusHistoryID": focus})
        for w in self.workspaces:
            if w["id"] == workspace:
                w["windows"] += 1
                break
        else:
            self.workspaces.append({"id": workspace, "windows": 1})

    def hyprctl(self, args, **kwargs):
        if args[1] == "dispatch":
            self.dispatched.append(args[2:])
            ok = args[2].startswith(("hl.", "o.")) == self.lua
            return subprocess.CompletedProcess(args, 0, "ok\n" if ok else "Invalid dispatcher\n", "")
        return subprocess.CompletedProcess(args, 0, json.dumps(getattr(self, args[1])), "")

    def launch(self, command):
        self.launched.append(command)
        if self.lands_on:
            # Chromium names an app window as omarchy-webapp-window-class says.
            parts = urllib.parse.urlsplit(command[-1])
            self.window("0x9999", f"chrome-{parts.hostname}_{parts.path.replace('/', '_')}-Default", self.lands_on)

    def open(self, url, wait=2, hyprctl=None):
        links = feed_open.LinkOpener(feed_open.Hyprland(hyprctl or self.hyprctl), launch=self.launch, which=lambda name: f"/usr/bin/{name}", wait=wait)
        self.assertEqual(links.open(url), feed_open.web_app(url)[0])
        self.assertEqual(self.launched, [["omarchy-launch-webapp", url]])

    def test_replaces_the_web_app_window_that_is_open(self):
        self.window("0xa1", "chrome-www.youtube.com__watch-Default", 4, focus=2)
        self.window("0xa2", "chrome-youtube.com__-Default", 5, focus=1)  # focused last
        self.window("0xb1", "chromium", 2)  # a browser window, maybe on YouTube
        self.window("0xc1", "chrome-x.com__-Default", 3)
        self.lands_on = 5
        self.open(self.VIDEO)
        self.assertEqual(self.dispatched, [['hl.dsp.focus({ window = "address:0xa2" })'], ['hl.dsp.window.close({ window = "address:0xa2" })']])

    def test_without_one_it_opens_on_the_first_empty_workspace(self):
        self.window("0xa1", "chrome-x.com__-Default", 2)
        self.workspaces.append({"id": 3, "windows": 0})
        self.lands_on = 3
        self.open(self.VIDEO)
        self.assertEqual(self.dispatched, [["o.workspaces.focus(3)"]])

    def test_each_monitor_has_its_own_ten_and_older_hyprland_its_own_words(self):
        self.lua = False
        self.monitors = [{"name": "eDP-1", "focused": False, "activeWorkspace": {"id": 1}}, {"name": "DP-1", "focused": True, "activeWorkspace": {"id": 12}}]
        self.window("0x2", "kitty", 11)
        self.window("0x3", "kitty", 12)
        self.lands_on = 13
        self.open("https://x.com/someone/status/1")
        self.assertEqual(self.dispatched, [["o.workspaces.focus(3)"], ["workspace", "13"]])

    def test_a_window_that_opens_elsewhere_moves_to_its_workspace(self):
        self.window("0xa1", "chrome-x.com__-Default", 4)
        self.lands_on = 1
        self.open("https://twitter.com/someone")
        self.assertEqual(
            self.dispatched[1:],
            [['hl.dsp.window.move({ workspace = "4", follow = false, window = "address:0x9999" })'], ['hl.dsp.window.close({ window = "address:0xa1" })']],
        )

    def test_the_old_window_stays_when_no_new_one_opens(self):
        self.window("0xa1", "chrome-www.youtube.com__watch-Default", 4)
        self.open(self.VIDEO, wait=0.3)
        self.assertEqual(self.dispatched, [['hl.dsp.focus({ window = "address:0xa1" })']])

    def test_opens_the_link_when_hyprctl_fails(self):
        def failing(args, **kwargs):
            raise subprocess.CalledProcessError(1, args)

        with mock.patch.object(feed_open.sys, "stderr"):
            self.open(self.VIDEO, hyprctl=failing)

    def test_finds_hyprland_and_the_web_app_of_a_link(self):
        with mock.patch.dict(os.environ, {"HYPRLAND_INSTANCE_SIGNATURE": ""}):
            self.assertIsNone(feed_open.Hyprland.here())
        self.assertIsNone(feed_open.web_app("https://www.youtube.com/@theo"))
        self.assertEqual(feed_open.web_app("https://youtu.be/aaa")[0], "YouTube")


class ScriptTest(unittest.TestCase):
    """feed-open as the browser starts it, with stand-ins on PATH for the
    launchers, hyprctl and notify-send."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        self.bin = self.tmp / "bin"
        self.bin.mkdir()
        self.log = self.tmp / "log"
        for name in ("omarchy-launch-webapp", "omarchy-launch-browser", "xdg-open", "notify-send"):
            self.stub(name, f'#!/bin/sh\nprintf "%s\\n" "{name} $*" >> "{self.log}"\n')
        self.env = {
            "PATH": f"{self.bin}:/usr/bin:/bin",
            "HOME": str(self.tmp),
            "XDG_RUNTIME_DIR": str(self.tmp),
            "HYPRLAND_INSTANCE_SIGNATURE": "",
        }

    def stub(self, name, text):
        (self.bin / name).write_text(text)
        (self.bin / name).chmod(0o755)

    def run_script(self, *args, env=None):
        return subprocess.run([sys.executable, str(SCRIPT), *args], env={**self.env, **(env or {})}, capture_output=True, text=True, timeout=30)

    def logged(self):
        return self.log.read_text().splitlines() if self.log.exists() else []

    def test_opens_a_link_and_refuses_the_rest(self):
        self.assertEqual(self.run_script(link("https://www.youtube.com/watch?v=aaa")).returncode, 0)
        self.assertEqual(self.run_script(link("https://example.com/post")).returncode, 0)
        done = self.run_script(link("https://x.example/ --flag"))
        self.assertEqual(done.returncode, 2)
        self.assertIn("refused", done.stderr)
        self.assertEqual(self.run_script().returncode, 2)
        self.assertEqual(
            self.logged(),
            [
                "omarchy-launch-webapp https://www.youtube.com/watch?v=aaa",
                "omarchy-launch-browser https://example.com/post",
                "notify-send Feed Did not open a link: the address has spaces or control characters",
            ],
        )

    def test_two_quick_links_in_hyprland_open_one_after_the_other(self):
        # Each link waits for its window before the next looks for one, so
        # the second replaces the first's window instead of opening beside it.
        state = self.tmp / "windows"
        self.stub(
            "omarchy-launch-webapp",
            f"""#!{sys.executable}
import json, pathlib, sys
log = pathlib.Path("{self.log}")
with log.open("a") as f:
    f.write("omarchy-launch-webapp " + sys.argv[1] + "\\n")
state = pathlib.Path("{state}")
windows = json.loads(state.read_text()) if state.exists() else []
windows.append({{"address": "0x%x" % (len(windows) + 1), "class": "chrome-youtu.be__a-Default", "workspace": {{"id": 3}}, "mapped": True}})
state.write_text(json.dumps(windows))
""",
        )
        self.stub(
            "hyprctl",
            f"""#!{sys.executable}
import json, pathlib, sys, time
time.sleep(0.05)
state = pathlib.Path("{state}")
windows = json.loads(state.read_text()) if state.exists() else []
if sys.argv[1] == "dispatch":
    with pathlib.Path("{self.log}").open("a") as f:
        f.write("hyprctl " + " ".join(sys.argv[2:]) + "\\n")
    if "close" in sys.argv[2]:
        address = sys.argv[2].split("address:")[1].split('"')[0]
        state.write_text(json.dumps([w for w in windows if w["address"] != address]))
    sys.exit(print("ok"))
print(json.dumps({{
    "clients": windows,
    "monitors": [{{"focused": True, "activeWorkspace": {{"id": 1}}}}],
    "workspaces": [],
}}[sys.argv[1]]))
""",
        )
        env = {**self.env, "HYPRLAND_INSTANCE_SIGNATURE": "test"}
        first = subprocess.Popen([sys.executable, str(SCRIPT), link("https://youtu.be/a")], env=env)
        second = subprocess.Popen([sys.executable, str(SCRIPT), link("https://youtu.be/b")], env=env)
        self.assertEqual((first.wait(30), second.wait(30)), (0, 0))
        launched = [line for line in self.logged() if line.startswith("omarchy-launch-webapp")]
        self.assertEqual(sorted(launched), ["omarchy-launch-webapp https://youtu.be/a", "omarchy-launch-webapp https://youtu.be/b"])
        # The one window left is the last link's; the first one's was closed.
        self.assertEqual([w["address"] for w in json.loads(state.read_text())], ["0x2"])
        self.assertIn('hyprctl hl.dsp.window.close({ window = "address:0x1" })', self.logged())


if __name__ == "__main__":
    unittest.main()
