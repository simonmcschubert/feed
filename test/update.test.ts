// The Update button: a bare repo stands in for GitHub, a clone of it for
// Feed's checkout on minis-1, and a script for deploy/deploy.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { REPO_DIR, deployReason } from '../src/updater.ts';
import { TestFeed, commit, deployScript as script, git as run, isolateGit, request, tempDir, updateRepos, type UpdateRepos } from './helpers.ts';

let dir: string;
let repos: UpdateRepos;
let checkout: string;
let other: string;
let feed: TestFeed | null = null;

const git = (cwd: string, ...args: string[]) => run(args, cwd);
const deployScript = (code = 0, output = '') => script(repos, code, output);
const deployed = () => (fs.existsSync(repos.deploys) ? fs.readFileSync(repos.deploys, 'utf8') : '');

async function startFeed(updates = true): Promise<TestFeed> {
  feed = await new TestFeed(path.join(dir, 'feed')).start({ updates, repoDir: checkout, deploy: repos.deploy });
  return feed;
}

/** The update's state, once the deploy has ended. */
async function afterUpdate(f: TestFeed): Promise<any> {
  for (let i = 0; i < 200 && f.feed.updater.updating; i++) await new Promise((r) => setTimeout(r, 20));
  return f.api('GET', '/api/update');
}

beforeEach((t) => {
  dir = tempDir(t as never);
  isolateGit(dir);
  repos = updateRepos(dir);
  ({ checkout, other } = repos);
});

afterEach(async () => {
  await feed?.stop();
  feed = null;
});

test('Settings shows the version that runs, also with updates off; checking and updating need them on', async () => {
  const f = await startFeed(false);
  const state = await f.api('GET', '/api/update');
  assert.equal(state.enabled, false);
  assert.equal(state.running.sha, git(checkout, 'rev-parse', 'HEAD'));
  assert.equal(state.running.subject, 'First');
  assert.equal(state.behind, null);
  commit(other, 'Second');
  git(other, 'push', '-q');
  assert.match((await f.api('POST', '/api/update/check', undefined, 409)).error, /off on this server/);
  assert.match((await f.api('POST', '/api/update', undefined, 409)).error, /off on this server/);
  assert.equal(deployed(), '', 'no deploy ran');
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), state.running.sha, 'nothing pulled');
});

test('a check lists the new commits on main; Update runs the deploy, which pulls them', async () => {
  const f = await startFeed();
  const first = await f.api('POST', '/api/update/check');
  assert.equal(first.enabled, true);
  assert.equal(first.behind, 0);
  assert.deepEqual(first.changes, []);
  assert.ok(first.checkedAt);
  assert.match((await f.api('POST', '/api/update', undefined, 409)).error, /up to date/);
  assert.equal(deployed(), '', 'nothing to update: no deploy');

  commit(other, 'Second');
  const third = commit(other, 'Third');
  git(other, 'push', '-q');
  const checked = await f.api('POST', '/api/update/check');
  assert.equal(checked.behind, 2);
  assert.deepEqual(checked.changes.map((c: { subject: string }) => c.subject), ['Third', 'Second']);
  assert.equal(checked.blocked, '');

  const started = await f.api('POST', '/api/update');
  assert.equal(started.ok, true);
  assert.equal(started.updating, true);
  const after = await afterUpdate(f);
  assert.equal(deployed(), 'ran\n');
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), third, 'the deploy pulled main');
  // The stand-in restarts nothing, so this server still runs the old version and says so.
  assert.equal(after.updating, false);
  assert.equal(after.running.subject, 'First');
  assert.match(after.error, /did not restart/);
  assert.match(f.logs.join('\n'), /update: [0-9a-f]+ → [0-9a-f]+ \(2 new\)/);

  // The new server, as the restart starts it, runs the new version.
  await f.stop();
  feed = null;
  const restarted = await startFeed();
  const now = await restarted.api('GET', '/api/update');
  assert.equal(now.running.sha, third);
  assert.equal(now.updating, false);
  assert.equal(now.error, '');
});

test('a deploy that fails leaves Feed running, with its error and output', async () => {
  const f = await startFeed();
  commit(other, 'Second');
  git(other, 'push', '-q');
  deployScript(1, 'npm error code ENOTFOUND\nnpm error\nnpm error network request failed\nnpm error A complete log of this run can be found in: /x.log\n');
  await f.api('POST', '/api/update');
  const after = await afterUpdate(f);
  assert.equal(after.updating, false);
  assert.equal(after.error, 'The update failed: npm error network request failed');
  assert.match(after.output, /npm error code ENOTFOUND/);
  // Settings checks again each time it opens: the failure stays, as Feed still runs the old version.
  const checked = await f.api('POST', '/api/update/check');
  assert.equal(checked.behind, 1);
  assert.equal(checked.error, 'The update failed: npm error network request failed');
  // Pressed again, it runs again.
  deployScript(0);
  git(checkout, 'reset', '-q', '--hard', 'HEAD~1');
  await f.api('POST', '/api/update');
  assert.match((await afterUpdate(f)).error, /did not restart/);
});

test('a checkout with local changes, or commits not on main, is not updated from the page', async () => {
  const f = await startFeed();
  commit(other, 'Second');
  git(other, 'push', '-q');
  fs.writeFileSync(path.join(checkout, 'notes.txt'), 'changed here\n');
  const changed = await f.api('POST', '/api/update/check');
  assert.equal(changed.behind, 1);
  assert.match(changed.blocked, /local changes/);
  assert.match((await f.api('POST', '/api/update', undefined, 409)).error, /local changes/);

  git(checkout, 'checkout', '-q', '--', 'notes.txt');
  commit(checkout, 'Made on the server');
  const ahead = await f.api('POST', '/api/update/check');
  assert.match(ahead.blocked, /not on main/);
  assert.match((await f.api('POST', '/api/update', undefined, 409)).error, /not on main/);
  assert.equal(deployed(), '');
});

test('a check that cannot reach main says why', async () => {
  const f = await startFeed();
  git(checkout, 'remote', 'set-url', 'origin', path.join(dir, 'gone.git'));
  const failed = await f.api('POST', '/api/update/check');
  assert.match(failed.error, /^The check failed: fatal: /);
  assert.match((await f.api('POST', '/api/update', undefined, 409)).error, /^The check failed/);
});

test('an update is a change: refused from another site, like every POST', async () => {
  const f = await startFeed();
  commit(other, 'Second');
  git(other, 'push', '-q');
  const response = await request(f.port, 'POST', '/api/update', undefined, { Origin: 'https://evil.example' });
  assert.equal(response.status, 403);
  assert.equal(deployed(), '');
});

test('the real deploy script restarts the unit FEED_UNIT names, feed by default', () => {
  const script = fs.readFileSync(path.join(REPO_DIR, 'deploy', 'deploy'), 'utf8');
  assert.match(script, /unit="\$\{FEED_UNIT:-feed\}"/);
  assert.match(script, /systemctl --user restart "\$unit"/);
  assert.match(fs.readFileSync(path.join(REPO_DIR, 'deploy', 'feed.service'), 'utf8'), /^Environment=FEED_UPDATES=1$/m);
});

test('the reason a deploy failed: npm’s line that says why, else git’s, else the last line', () => {
  const npm = 'npm error code EUSAGE\nnpm error\nnpm error `npm ci` can only install packages when your package.json and package-lock.json are in sync.\nnpm error A complete log of this run can be found in: /x.log\n';
  assert.equal(deployReason({ out: 'Updating a..b\nFast-forward\n', err: npm, code: 1 }), 'npm error `npm ci` can only install packages when your package.json and package-lock.json are in sync.');
  assert.equal(deployReason({ out: '', err: 'fatal: Not possible to fast-forward, aborting.\n', code: 128 }), 'fatal: Not possible to fast-forward, aborting.');
  assert.equal(deployReason({ out: 'something\nFailed to restart feed.service: Unit not found.\n', err: '', code: 5 }), 'Failed to restart feed.service: Unit not found.');
});
