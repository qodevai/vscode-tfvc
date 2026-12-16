import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { describe, it, beforeEach, afterEach } from 'node:test';
import { WorkspaceState } from '../src/workspace/workspaceState';

function md5base64(content: string): string {
    return crypto.createHash('md5').update(content).digest('base64');
}

describe('WorkspaceState', () => {
    let tmpDir: string;
    const scope = '$/TestProject';

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tfvc-ws-test-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('starts uninitialized when .vscode-tfvc/ does not exist', () => {
        const state = new WorkspaceState(tmpDir, scope);
        assert.strictEqual(state.isInitialized, false);
    });

    it('detects as initialized after state dir is created', () => {
        fs.mkdirSync(path.join(tmpDir, '.vscode-tfvc'), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, '.vscode-tfvc', 'baseline.json'), JSON.stringify({ scope: '$/TestProject', root: tmpDir, version: 0, items: [] }));
        const state = new WorkspaceState(tmpDir, scope);
        assert.strictEqual(state.isInitialized, true);
    });

    it('markAdd tracks files and persists to pending.json', () => {
        const state = new WorkspaceState(tmpDir, scope);
        const filePath = path.join(tmpDir, 'newfile.txt');
        fs.writeFileSync(filePath, 'new content');

        state.markAdd([filePath]);

        // Verify persisted
        const pendingPath = path.join(tmpDir, '.vscode-tfvc', 'pending.json');
        assert.ok(fs.existsSync(pendingPath));
        const pending = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
        assert.deepStrictEqual(pending.adds, [filePath]);
    });

    it('markDelete tracks server paths', () => {
        const state = new WorkspaceState(tmpDir, scope);
        const filePath = path.join(tmpDir, 'existing.txt');

        state.markDelete([filePath]);

        const pendingPath = path.join(tmpDir, '.vscode-tfvc', 'pending.json');
        const pending = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
        assert.deepStrictEqual(pending.deletes, ['$/TestProject/existing.txt']);
    });

    it('markCheckout tracks local paths', () => {
        const state = new WorkspaceState(tmpDir, scope);
        const filePath = path.join(tmpDir, 'file.txt');

        state.markCheckout([filePath]);

        const pendingPath = path.join(tmpDir, '.vscode-tfvc', 'pending.json');
        const pending = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
        assert.deepStrictEqual(pending.checkouts, [filePath]);
    });

    it('clearPending removes specific paths', () => {
        const state = new WorkspaceState(tmpDir, scope);
        const file1 = path.join(tmpDir, 'a.txt');
        const file2 = path.join(tmpDir, 'b.txt');

        state.markAdd([file1, file2]);
        state.markCheckout([file1, file2]);
        state.clearPending([file1]);

        const pendingPath = path.join(tmpDir, '.vscode-tfvc', 'pending.json');
        const pending = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
        assert.deepStrictEqual(pending.adds, [file2]);
        assert.deepStrictEqual(pending.checkouts, [file2]);
    });

    it('clearAll resets all pending state', () => {
        const state = new WorkspaceState(tmpDir, scope);
        state.markAdd([path.join(tmpDir, 'a.txt')]);
        state.markDelete([path.join(tmpDir, 'b.txt')]);
        state.markCheckout([path.join(tmpDir, 'c.txt')]);

        state.clearAll();

        const pendingPath = path.join(tmpDir, '.vscode-tfvc', 'pending.json');
        const pending = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
        assert.deepStrictEqual(pending.adds, []);
        assert.deepStrictEqual(pending.deletes, []);
        assert.deepStrictEqual(pending.checkouts, []);
    });

    it('getPendingChanges detects explicit adds', async () => {
        const state = new WorkspaceState(tmpDir, scope);
        const filePath = path.join(tmpDir, 'newfile.txt');
        fs.writeFileSync(filePath, 'new content');
        state.markAdd([filePath]);

        const changes = await state.getPendingChanges();
        assert.strictEqual(changes.length, 1);
        assert.strictEqual(changes[0].changeType, 'add');
        assert.strictEqual(changes[0].localPath, filePath);
        assert.strictEqual(changes[0].serverPath, '$/TestProject/newfile.txt');
    });

    it('getPendingChanges detects explicit deletes', async () => {
        const state = new WorkspaceState(tmpDir, scope);
        const filePath = path.join(tmpDir, 'deleted.txt');
        state.markDelete([filePath]);

        const changes = await state.getPendingChanges();
        assert.strictEqual(changes.length, 1);
        assert.strictEqual(changes[0].changeType, 'delete');
        assert.strictEqual(changes[0].serverPath, '$/TestProject/deleted.txt');
    });

    it('getPendingChanges auto-detects edits via hash comparison', async () => {
        // Seed a baseline with a known file
        const stateDir = path.join(tmpDir, '.vscode-tfvc');
        fs.mkdirSync(stateDir, { recursive: true });

        const filePath = path.join(tmpDir, 'tracked.txt');
        const originalContent = 'original content';
        fs.writeFileSync(filePath, originalContent);
        const originalHash = md5base64(originalContent);

        const baseline = {
            scope,
            root: tmpDir,
            version: 1,
            items: [{
                serverPath: '$/TestProject/tracked.txt',
                localPath: filePath,
                version: 1,
                hash: originalHash,
                mtime: 0, // Force hash check by using stale mtime
                isFolder: false,
            }],
        };
        fs.writeFileSync(path.join(stateDir, 'baseline.json'), JSON.stringify(baseline));
        fs.writeFileSync(path.join(stateDir, 'pending.json'), '{"adds":[],"deletes":[],"checkouts":[]}');

        // Modify the file
        fs.writeFileSync(filePath, 'modified content');

        const state = new WorkspaceState(tmpDir, scope);
        const changes = await state.getPendingChanges();

        assert.strictEqual(changes.length, 1);
        assert.strictEqual(changes[0].changeType, 'edit');
        assert.strictEqual(changes[0].localPath, filePath);
    });

    it('getPendingChanges skips files where mtime matches baseline', async () => {
        const stateDir = path.join(tmpDir, '.vscode-tfvc');
        fs.mkdirSync(stateDir, { recursive: true });

        const filePath = path.join(tmpDir, 'unchanged.txt');
        const content = 'unchanged content';
        fs.writeFileSync(filePath, content);
        const hash = md5base64(content);
        const mtime = fs.statSync(filePath).mtimeMs;

        const baseline = {
            scope,
            root: tmpDir,
            version: 1,
            items: [{
                serverPath: '$/TestProject/unchanged.txt',
                localPath: filePath,
                version: 1,
                hash,
                mtime,
                isFolder: false,
            }],
        };
        fs.writeFileSync(path.join(stateDir, 'baseline.json'), JSON.stringify(baseline));
        fs.writeFileSync(path.join(stateDir, 'pending.json'), '{"adds":[],"deletes":[],"checkouts":[]}');

        const state = new WorkspaceState(tmpDir, scope);
        const changes = await state.getPendingChanges();

        assert.strictEqual(changes.length, 0);
    });

    it('syncBaseline refuses to wipe baseline when server returns no items (C3)', async () => {
        // Seed baseline with a tracked file
        const stateDir = path.join(tmpDir, '.vscode-tfvc');
        fs.mkdirSync(stateDir, { recursive: true });
        const filePath = path.join(tmpDir, 'important.txt');
        const content = 'important content';
        fs.writeFileSync(filePath, content);
        fs.chmodSync(filePath, 0o444);
        const hash = md5base64(content);
        const mtime = fs.statSync(filePath).mtimeMs;
        const baseline = {
            scope,
            root: tmpDir,
            version: 5,
            items: [{
                serverPath: '$/TestProject/important.txt',
                localPath: filePath,
                version: 5,
                hash,
                mtime,
                isFolder: false,
            }],
        };
        fs.writeFileSync(path.join(stateDir, 'baseline.json'), JSON.stringify(baseline));
        fs.writeFileSync(path.join(stateDir, 'pending.json'), '{"adds":[],"deletes":[],"checkouts":[]}');

        const state = new WorkspaceState(tmpDir, scope);

        // Mock a rest client that returns an empty list (simulating transient failure)
        const mockRestClient = {
            listItems: async () => [],
            downloadItemBuffer: async () => Buffer.from(''),
        } as any;

        await assert.rejects(
            () => state.syncBaseline(mockRestClient),
            /Refusing to delete/,
            'syncBaseline should throw on suspicious empty response'
        );

        // File must still exist
        assert.ok(fs.existsSync(filePath), 'local file should not be deleted');

        // Baseline must be preserved on disk
        const persistedBaseline = JSON.parse(fs.readFileSync(path.join(stateDir, 'baseline.json'), 'utf8'));
        assert.strictEqual(persistedBaseline.items.length, 1);
    });

    // 只读基线样本：首版文件由真实的工作区初始化流程生成。
    async function readOnlyFixture() {
        const state = new WorkspaceState(tmpDir, scope); // 测试工作区
        const localPath = path.join(tmpDir, 'tracked.txt'); // 已跟踪的只读文件
        const item = { path: `${scope}/tracked.txt`, version: 1, isFolder: false, url: '' }; // 服务器文件版本
        const client = { // 模拟下载服务
            listItems: async () => [item],
            downloadItemBuffer: async () => Buffer.from(`version ${item.version}`),
        };
        await state.initialize(client as any);
        item.version = 2;
        return { state, localPath, client };
    }

    it('replaces a read-only Get Latest target and keeps the new version read-only', async () => {
        const { state, localPath, client } = await readOnlyFixture(); // 工作区、只读目标和下载服务
        assert.strictEqual(fs.statSync(localPath).mode & 0o200, 0);
        assert.deepStrictEqual(await state.syncBaseline(client as any), [{ path: localPath, action: 'replacing' }]);
        assert.strictEqual(fs.readFileSync(localPath, 'utf8'), 'version 2');
        assert.strictEqual(fs.statSync(localPath).mode & 0o200, 0);
        assert.strictEqual(new WorkspaceState(tmpDir, scope).getBaselineItem(localPath)?.version, 2);
    });

    it('preserves bytes, permissions and baseline if Get Latest cannot install the replacement', async t => {
        const { state, localPath, client } = await readOnlyFixture(); // 工作区、只读目标和下载服务
        const before = fs.readdirSync(tmpDir); // 替换前的目录清单
        t.mock.method(require('node:fs'), 'renameSync', () => { throw new Error('replacement failed'); });
        await assert.rejects(state.syncBaseline(client as any), /replacement failed/);
        assert.strictEqual(fs.readFileSync(localPath, 'utf8'), 'version 1');
        assert.strictEqual(fs.statSync(localPath).mode & 0o200, 0);
        assert.strictEqual(state.getBaselineItem(localPath)?.version, 1);
        assert.strictEqual(new WorkspaceState(tmpDir, scope).getBaselineItem(localPath)?.version, 1);
        assert.deepStrictEqual(fs.readdirSync(tmpDir), before);
    });

    it('keeps a successful replacement when staging cleanup fails', async t => {
        const { state, localPath, client } = await readOnlyFixture(); // 工作区、只读目标和下载服务
        const rmSync = fs.rmSync.bind(fs); // 原始清理函数
        t.mock.method(require('node:fs'), 'rmSync', (target: fs.PathLike, options?: fs.RmDirOptions) => {
            if (String(target).includes(`${path.sep}.tfvc-`)) { throw new Error('cleanup failed'); }
            return rmSync(target, options);
        });
        assert.deepStrictEqual(await state.syncBaseline(client as any), [{ path: localPath, action: 'replacing' }]);
        assert.strictEqual(fs.readFileSync(localPath, 'utf8'), 'version 2');
        assert.strictEqual(fs.statSync(localPath).mode & 0o200, 0);
        assert.strictEqual(state.getBaselineItem(localPath)?.version, 2);
        assert.strictEqual(new WorkspaceState(tmpDir, scope).getBaselineItem(localPath)?.version, 2);
        assert.ok(fs.readdirSync(tmpDir).some(name => name.startsWith('.tfvc-')));
    });

    // Case-only renames (#45). TFVC matches paths case-insensitively, so the
    // server item keeps its baseline entry; only the casing of the path changes.
    function caseSensitiveFs(): boolean {
        fs.writeFileSync(path.join(tmpDir, 'case-probe'), '');
        const sensitive = !fs.existsSync(path.join(tmpDir, 'CASE-PROBE'));
        fs.rmSync(path.join(tmpDir, 'case-probe'));
        return sensitive;
    }

    async function caseRenameFixture(serverPaths: string[], logger?: (msg: string) => void) {
        const items = serverPaths.map(p => ({ path: `${scope}/${p}`, version: 1, isFolder: false, url: '' }));
        const client = {
            listItems: async () => items,
            downloadItemBuffer: async (serverPath: string) =>
                Buffer.from(`${path.posix.basename(serverPath).toLowerCase()} v${items.find(i => i.path === serverPath)!.version}`),
        };
        const state = new WorkspaceState(tmpDir, scope, logger);
        await state.initialize(client as any);
        return { state, items, client };
    }

    it('syncBaseline moves the local file when the server renames it to another casing (#45)', async () => {
        const { state, items, client } = await caseRenameFixture(['Readme.txt']);
        items[0].path = `${scope}/README.txt`;
        items[0].version = 2;
        const newPath = path.join(tmpDir, 'README.txt');

        const results = await state.syncBaseline(client as any);

        assert.deepStrictEqual(results, [{ path: newPath, action: 'replacing' }]);
        // Exactly one file, under the new casing — no stale copy with the old one.
        assert.deepStrictEqual(fs.readdirSync(tmpDir).filter(n => n.toLowerCase() === 'readme.txt'), ['README.txt']);
        assert.strictEqual(fs.readFileSync(newPath, 'utf8'), 'readme.txt v2');
        assert.strictEqual(fs.statSync(newPath).mode & 0o200, 0);
        const persisted = JSON.parse(fs.readFileSync(path.join(tmpDir, '.vscode-tfvc', 'baseline.json'), 'utf8'));
        assert.deepStrictEqual(
            persisted.items.map((i: any) => [i.serverPath, i.localPath, i.version]),
            [[`${scope}/README.txt`, newPath, 2]]
        );
        assert.deepStrictEqual(await state.getPendingChanges(), []);
    });

    it('syncBaseline follows a folder casing change when file versions are unchanged (#45)', async () => {
        const { state, items, client } = await caseRenameFixture(['Src/a.txt', 'Src/sub/b.txt']);
        items[0].path = `${scope}/src/a.txt`;
        items[1].path = `${scope}/src/sub/b.txt`;
        let downloads = 0;
        const countingClient = { ...client, downloadItemBuffer: async (p: string) => { downloads++; return client.downloadItemBuffer(p); } };

        const results = await state.syncBaseline(countingClient as any);

        assert.strictEqual(downloads, 0, 'same version: the local file is moved, not downloaded again');
        assert.deepStrictEqual(results, [
            { path: path.join(tmpDir, 'src', 'a.txt'), action: 'replacing' },
            { path: path.join(tmpDir, 'src', 'sub', 'b.txt'), action: 'replacing' },
        ]);
        // One folder only, with the new casing on both kinds of file system.
        assert.deepStrictEqual(fs.readdirSync(tmpDir).filter(n => n.toLowerCase() === 'src'), ['src']);
        assert.strictEqual(fs.readFileSync(path.join(tmpDir, 'src', 'a.txt'), 'utf8'), 'a.txt v1');
        assert.strictEqual(fs.readFileSync(path.join(tmpDir, 'src', 'sub', 'b.txt'), 'utf8'), 'b.txt v1');
        const reloaded = new WorkspaceState(tmpDir, scope);
        assert.strictEqual(reloaded.getBaselineItemByServer(`${scope}/src/a.txt`)?.localPath, path.join(tmpDir, 'src', 'a.txt'));
        assert.strictEqual(reloaded.getBaselineItemByServer(`${scope}/src/sub/b.txt`)?.serverPath, `${scope}/src/sub/b.txt`);
        assert.deepStrictEqual(await reloaded.getPendingChanges(), []);
        // A second sync has nothing left to do.
        assert.deepStrictEqual(await reloaded.syncBaseline(countingClient as any), []);
    });

    it('syncBaseline renames nested folders to the new casing (#45)', async () => {
        const { state, items, client } = await caseRenameFixture(['Src/Sub/b.txt']);
        items[0].path = `${scope}/src/sub/b.txt`;
        const newPath = path.join(tmpDir, 'src', 'sub', 'b.txt');

        const results = await state.syncBaseline(client as any);

        assert.deepStrictEqual(results, [{ path: newPath, action: 'replacing' }]);
        assert.deepStrictEqual(fs.readdirSync(tmpDir).filter(n => n.toLowerCase() === 'src'), ['src']);
        assert.deepStrictEqual(fs.readdirSync(path.join(tmpDir, 'src')), ['sub']);
        assert.deepStrictEqual(fs.readdirSync(path.join(tmpDir, 'src', 'sub')), ['b.txt']);
        assert.strictEqual(fs.readFileSync(newPath, 'utf8'), 'b.txt v1');
        const reloaded = new WorkspaceState(tmpDir, scope);
        const entry = reloaded.getBaselineItemByServer(`${scope}/src/sub/b.txt`);
        assert.deepStrictEqual([entry?.serverPath, entry?.localPath], [`${scope}/src/sub/b.txt`, newPath]);
        assert.deepStrictEqual(await reloaded.syncBaseline(client as any), []);
    });

    it('syncBaseline keeps an untracked file in the renamed folder (#45)', async () => {
        const { state, items, client } = await caseRenameFixture(['Src/a.txt']);
        fs.writeFileSync(path.join(tmpDir, 'Src', 'untracked.txt'), 'mine');
        items[0].path = `${scope}/src/a.txt`;

        const results = await state.syncBaseline(client as any);

        assert.deepStrictEqual(results, [{ path: path.join(tmpDir, 'src', 'a.txt'), action: 'replacing' }]);
        if (caseSensitiveFs()) {
            // Only the tracked file moves; the folder stays because it is not empty.
            assert.deepStrictEqual(fs.readdirSync(path.join(tmpDir, 'Src')), ['untracked.txt']);
            assert.deepStrictEqual(fs.readdirSync(path.join(tmpDir, 'src')), ['a.txt']);
        } else {
            assert.deepStrictEqual(fs.readdirSync(tmpDir).filter(n => n.toLowerCase() === 'src'), ['src']);
            assert.deepStrictEqual(fs.readdirSync(path.join(tmpDir, 'src')).sort(), ['a.txt', 'untracked.txt']);
        }
        assert.strictEqual(fs.readFileSync(path.join(tmpDir, 'src', 'a.txt'), 'utf8'), 'a.txt v1');
        assert.strictEqual(fs.readFileSync(path.join(tmpDir, caseSensitiveFs() ? 'Src' : 'src', 'untracked.txt'), 'utf8'), 'mine');
    });

    it('syncBaseline still succeeds when the folder cannot be renamed (#45)', async t => {
        if (caseSensitiveFs()) { t.skip('needs a case-insensitive file system'); return; }
        const logs: string[] = [];
        const { state, items, client } = await caseRenameFixture(['Src/a.txt'], msg => logs.push(msg));
        items[0].path = `${scope}/src/a.txt`;
        const renameSync = fs.renameSync.bind(fs); // original, for non-folder renames
        t.mock.method(require('node:fs'), 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
            if (fs.statSync(from).isDirectory()) { throw new Error('folder in use'); }
            return renameSync(from, to);
        });

        const results = await state.syncBaseline(client as any);

        // Same results as without the failure; only the folder keeps its old casing.
        assert.deepStrictEqual(results, [{ path: path.join(tmpDir, 'src', 'a.txt'), action: 'replacing' }]);
        assert.deepStrictEqual(fs.readdirSync(tmpDir).filter(n => n.toLowerCase() === 'src'), ['Src']);
        assert.strictEqual(fs.readFileSync(path.join(tmpDir, 'src', 'a.txt'), 'utf8'), 'a.txt v1');
        const reloaded = new WorkspaceState(tmpDir, scope);
        assert.strictEqual(reloaded.getBaselineItemByServer(`${scope}/src/a.txt`)?.localPath, path.join(tmpDir, 'src', 'a.txt'));
        assert.strictEqual(logs.length, 1);
        assert.match(logs[0], /Could not rename folder .*Src.* to .*src.*folder in use/);
    });

    it('syncBaseline does not rename a local file to the casing of a server folder (#45)', async () => {
        const { state, items, client } = await caseRenameFixture(['Src/a.txt']);
        // Locally `Src` is now a file, not the folder the baseline expects.
        fs.rmSync(path.join(tmpDir, 'Src'), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, 'Src'), 'a file, not a folder');
        items[0].path = `${scope}/src/a.txt`;

        // The sync itself may fail (the tracked file is gone; POSIX reports ENOTDIR,
        // Windows ENOENT). This test only checks that the file `Src` is left alone.
        await state.syncBaseline(client as any).catch(() => undefined);

        assert.deepStrictEqual(fs.readdirSync(tmpDir).filter(n => n.toLowerCase() === 'src'), ['Src']);
        assert.strictEqual(fs.readFileSync(path.join(tmpDir, 'Src'), 'utf8'), 'a file, not a folder');
    });

    it('syncBaseline keeps a local edit when the server changes the casing (#45)', async () => {
        const { state, items, client } = await caseRenameFixture(['Readme.txt']);
        const oldPath = path.join(tmpDir, 'Readme.txt');
        fs.chmodSync(oldPath, 0o644);
        fs.writeFileSync(oldPath, 'my local edit');
        // Edit detection skips files whose mtime matches the baseline; make the edit visibly later.
        const later = new Date(Date.now() + 10_000);
        fs.utimesSync(oldPath, later, later);
        state.markCheckout([oldPath]);
        items[0].path = `${scope}/README.txt`;
        items[0].version = 2;
        const newPath = path.join(tmpDir, 'README.txt');

        const results = await state.syncBaseline(client as any);

        assert.deepStrictEqual(results, [{ path: newPath, action: 'conflict' }]);
        assert.deepStrictEqual(fs.readdirSync(tmpDir).filter(n => n.toLowerCase() === 'readme.txt'), ['README.txt']);
        assert.strictEqual(fs.readFileSync(newPath, 'utf8'), 'my local edit');
        // Still the old version, so the next sync reports the conflict again.
        assert.strictEqual(state.getBaselineItem(newPath)?.version, 1);
        assert.deepStrictEqual((await state.getPendingChanges()).map(c => [c.localPath, c.changeType]), [[newPath, 'edit']]);
    });

    it('syncBaseline reports a conflict when another local file has the new casing (#45)', async t => {
        if (!caseSensitiveFs()) { t.skip('needs a case-sensitive file system'); return; }
        const { state, items, client } = await caseRenameFixture(['Readme.txt']);
        const oldPath = path.join(tmpDir, 'Readme.txt');
        const newPath = path.join(tmpDir, 'README.txt');
        fs.writeFileSync(newPath, 'untracked local file');
        items[0].path = `${scope}/README.txt`;
        items[0].version = 2;

        const results = await state.syncBaseline(client as any);

        assert.deepStrictEqual(results, [{ path: newPath, action: 'conflict' }]);
        assert.strictEqual(fs.readFileSync(newPath, 'utf8'), 'untracked local file');
        assert.strictEqual(fs.readFileSync(oldPath, 'utf8'), 'readme.txt v1');
        assert.strictEqual(state.getBaselineItem(oldPath)?.localPath, oldPath);
        assert.strictEqual(state.getBaselineItem(oldPath)?.version, 1);
    });

    it('syncBaseline reports conflict when new server file collides with local file (C4)', async () => {
        // No baseline entry for this path; a local file already exists there.
        const stateDir = path.join(tmpDir, '.vscode-tfvc');
        fs.mkdirSync(stateDir, { recursive: true });
        fs.writeFileSync(path.join(stateDir, 'baseline.json'), JSON.stringify({ scope, root: tmpDir, version: 0, items: [] }));
        fs.writeFileSync(path.join(stateDir, 'pending.json'), '{"adds":[],"deletes":[],"checkouts":[]}');

        const localPath = path.join(tmpDir, 'collision.txt');
        const localContent = 'my local work';
        fs.writeFileSync(localPath, localContent);

        const state = new WorkspaceState(tmpDir, scope);

        let downloadCalled = false;
        const mockRestClient = {
            listItems: async () => [{
                path: '$/TestProject/collision.txt',
                url: '',
                isFolder: false,
                version: 1,
            }],
            downloadItemBuffer: async () => {
                downloadCalled = true;
                return Buffer.from('server content');
            },
        } as any;

        const results = await state.syncBaseline(mockRestClient);

        assert.strictEqual(downloadCalled, false, 'should not download when local file collides');
        const conflicts = results.filter(r => r.action === 'conflict');
        assert.strictEqual(conflicts.length, 1);
        assert.strictEqual(conflicts[0].path, localPath);
        // Local content preserved
        assert.strictEqual(fs.readFileSync(localPath, 'utf8'), localContent);
    });

    it('getBaselineItemByServer matches case-insensitively (I16)', () => {
        const stateDir = path.join(tmpDir, '.vscode-tfvc');
        fs.mkdirSync(stateDir, { recursive: true });
        const localPath = path.join(tmpDir, 'Foo.ts');
        const baseline = {
            scope,
            root: tmpDir,
            version: 1,
            items: [{
                serverPath: '$/TestProject/Foo.ts',
                localPath,
                version: 1,
                hash: 'abc',
                mtime: 0,
                isFolder: false,
            }],
        };
        fs.writeFileSync(path.join(stateDir, 'baseline.json'), JSON.stringify(baseline));
        fs.writeFileSync(path.join(stateDir, 'pending.json'), '{"adds":[],"deletes":[],"checkouts":[]}');

        const state = new WorkspaceState(tmpDir, scope);

        // Lookup with different casing should still find the entry.
        const found = state.getBaselineItemByServer('$/testproject/FOO.ts');
        assert.ok(found, 'case-insensitive lookup should succeed');
        assert.strictEqual(found!.serverPath, '$/TestProject/Foo.ts');
    });

    it('syncBaseline issues per-path listItems calls when paths are scoped (I14)', async () => {
        const stateDir = path.join(tmpDir, '.vscode-tfvc');
        fs.mkdirSync(stateDir, { recursive: true });
        fs.writeFileSync(path.join(stateDir, 'baseline.json'), JSON.stringify({ scope, root: tmpDir, version: 0, items: [] }));
        fs.writeFileSync(path.join(stateDir, 'pending.json'), '{"adds":[],"deletes":[],"checkouts":[]}');

        const state = new WorkspaceState(tmpDir, scope);

        const listCalls: string[] = [];
        const mockRestClient = {
            listItems: async (scopePath: string) => {
                listCalls.push(scopePath);
                // Return a single matching file per requested scope
                return [{ path: scopePath, url: '', isFolder: false, version: 1 }];
            },
            downloadItemBuffer: async () => Buffer.from('content'),
        } as any;

        const p1 = path.join(tmpDir, 'a.txt');
        const p2 = path.join(tmpDir, 'b.txt');
        await state.syncBaseline(mockRestClient, [p1, p2]);

        // Two requested paths ⇒ exactly two listItems calls, neither of which
        // scans the entire workspace scope.
        assert.strictEqual(listCalls.length, 2, 'one listItems call per requested path');
        assert.ok(!listCalls.includes(scope), 'should not enumerate the whole workspace scope');
        assert.deepStrictEqual(listCalls.sort(), [
            '$/TestProject/a.txt',
            '$/TestProject/b.txt',
        ]);
    });

    it('undoChanges recreates missing parent directories (C8)', async () => {
        // Seed baseline with a file under a subdirectory
        const stateDir = path.join(tmpDir, '.vscode-tfvc');
        fs.mkdirSync(stateDir, { recursive: true });
        const subDir = path.join(tmpDir, 'nested', 'dir');
        fs.mkdirSync(subDir, { recursive: true });
        const filePath = path.join(subDir, 'file.txt');
        const originalContent = 'original content';
        fs.writeFileSync(filePath, originalContent);
        const originalHash = md5base64(originalContent);

        const baseline = {
            scope,
            root: tmpDir,
            version: 1,
            items: [{
                serverPath: '$/TestProject/nested/dir/file.txt',
                localPath: filePath,
                version: 1,
                hash: originalHash,
                mtime: fs.statSync(filePath).mtimeMs,
                isFolder: false,
            }],
        };
        fs.writeFileSync(path.join(stateDir, 'baseline.json'), JSON.stringify(baseline));
        fs.writeFileSync(path.join(stateDir, 'pending.json'), '{"adds":[],"deletes":[],"checkouts":[]}');

        // User deleted the whole subdir (not just the file)
        fs.rmSync(path.join(tmpDir, 'nested'), { recursive: true, force: true });
        assert.ok(!fs.existsSync(filePath));

        const state = new WorkspaceState(tmpDir, scope);

        const mockRestClient = {
            downloadItemBuffer: async () => Buffer.from(originalContent),
        } as any;

        await state.undoChanges(mockRestClient, [filePath]);

        assert.ok(fs.existsSync(filePath), 'file should be restored');
        assert.strictEqual(fs.readFileSync(filePath, 'utf8'), originalContent);
    });

});
