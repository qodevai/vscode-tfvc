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

    it('reports a conflict when local file inspection fails', async () => {
        const logs: string[] = [];
        const lstat = () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); };
        const state = new WorkspaceState(tmpDir, scope, message => logs.push(message), lstat as any);
        const localPath = path.join(tmpDir, 'tracked.txt');
        const item = { path: `${scope}/tracked.txt`, version: 1, isFolder: false, url: '' };
        const client = {
            listItems: async () => [item],
            downloadItemBuffer: async () => Buffer.from('server content'),
        };
        await state.initialize(client as any);
        item.version = 2;
        assert.deepStrictEqual(await state.syncBaseline(client as any), [{ path: localPath, action: 'conflict' }]);
        assert.match(logs.join('\n'), /Could not inspect .*permission denied/);
    });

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

    // ── First sync over existing local files ──────────────────────────

    /** Fake server with a mutable file list. `failOn` makes the download of one file fail. */
    function fakeServer(files: Record<string, string>, failOn?: string) {
        const calls = { listItems: 0 };
        const client = {
            listItems: async () => {
                calls.listItems++;
                return Object.keys(files).map(name => ({ path: `${scope}/${name}`, version: 1, isFolder: false, url: '' }));
            },
            downloadItemBuffer: async (serverPath: string) => {
                const name = serverPath.slice(scope.length + 1);
                if (name === failOn) { throw new Error('network down'); }
                return Buffer.from(files[name]);
            },
        };
        return { client: client as any, calls, files };
    }

    const isReadOnly = (p: string) => (fs.statSync(p).mode & 0o200) === 0;
    const statePath = (name: string) => path.join(tmpDir, '.vscode-tfvc', name);

    function writeLocal(name: string, content: string, readOnly: boolean): string {
        const p = path.join(tmpDir, name);
        fs.writeFileSync(p, content);
        fs.chmodSync(p, readOnly ? 0o444 : 0o644);
        return p;
    }

    it('first sync writes a missing file read-only and records it in the baseline', async () => {
        const { client } = fakeServer({ 'a.txt': 'server a' });
        const state = new WorkspaceState(tmpDir, scope);
        const result = await state.initialize(client);
        const p = path.join(tmpDir, 'a.txt');
        assert.deepStrictEqual(result.keptLocalFiles, []);
        assert.strictEqual(fs.readFileSync(p, 'utf8'), 'server a');
        assert.ok(isReadOnly(p));
        assert.strictEqual(state.getBaselineItem(p)?.hash, md5base64('server a'));
        assert.deepStrictEqual(await state.getPendingChanges(), []);
    });

    for (const readOnly of [true, false]) {
        it(`first sync keeps a ${readOnly ? 'read-only' : 'writable'} file with the same bytes, makes it read-only and tracks it normally`, async () => {
            const p = writeLocal('a.txt', 'server a', readOnly);
            const { client } = fakeServer({ 'a.txt': 'server a' });
            const state = new WorkspaceState(tmpDir, scope);
            const result = await state.initialize(client);
            assert.deepStrictEqual(result.keptLocalFiles, []);
            assert.strictEqual(fs.readFileSync(p, 'utf8'), 'server a');
            assert.ok(isReadOnly(p));
            assert.strictEqual(state.getBaselineItem(p)?.mtime, fs.statSync(p).mtimeMs);
            assert.deepStrictEqual(await state.getPendingChanges(), []);
        });
    }

    it('first sync replaces a different read-only file with the server version', async () => {
        const p = writeLocal('a.txt', 'left by an earlier tool', true);
        const { client } = fakeServer({ 'a.txt': 'server a' });
        const state = new WorkspaceState(tmpDir, scope);
        const result = await state.initialize(client);
        assert.deepStrictEqual(result.keptLocalFiles, []);
        assert.strictEqual(fs.readFileSync(p, 'utf8'), 'server a');
        assert.ok(isReadOnly(p));
        assert.deepStrictEqual(await state.getPendingChanges(), []);
        assert.ok(!fs.readdirSync(tmpDir).some(n => n.startsWith('.tfvc-')), 'no staging directory left');
    });

    it('first sync keeps a different writable file and reports it as a pending edit', async () => {
        const p = writeLocal('a.txt', 'my local work', false);
        writeLocal('b.txt', 'server b', true);
        const { client } = fakeServer({ 'a.txt': 'server a', 'b.txt': 'server b' });
        const state = new WorkspaceState(tmpDir, scope);
        const result = await state.initialize(client);

        assert.deepStrictEqual(result.keptLocalFiles, [p]);
        assert.strictEqual(fs.readFileSync(p, 'utf8'), 'my local work');
        assert.ok(!isReadOnly(p), 'a kept file stays writable');
        assert.strictEqual(state.getBaselineItem(p)?.hash, md5base64('server a'), 'baseline holds the server hash');
        const expected = [{ localPath: p, serverPath: `${scope}/a.txt`, changeType: 'edit' }];
        assert.deepStrictEqual(await state.getPendingChanges(), expected);
        // The mark survives a reload from baseline.json.
        assert.deepStrictEqual(await new WorkspaceState(tmpDir, scope).getPendingChanges(), expected);
    });

    it('Get Latest reports a kept file as a conflict after the server changed it and keeps its bytes', async () => {
        const p = writeLocal('a.txt', 'my local work', false);
        const server = fakeServer({ 'a.txt': 'server a' });
        const state = new WorkspaceState(tmpDir, scope);
        await state.initialize(server.client);

        const listItems = server.client.listItems;
        server.client.listItems = async () => (await listItems()).map((i: any) => ({ ...i, version: 2 }));
        server.files['a.txt'] = 'server a, newer';
        assert.deepStrictEqual(await state.syncBaseline(server.client), [{ path: p, action: 'conflict' }]);
        assert.strictEqual(fs.readFileSync(p, 'utf8'), 'my local work');
        assert.strictEqual(state.getBaselineItem(p)?.version, 1);
    });

    it('undo of a kept file restores the server version', async () => {
        const p = writeLocal('a.txt', 'my local work', false);
        const { client } = fakeServer({ 'a.txt': 'server a' });
        const state = new WorkspaceState(tmpDir, scope);
        await state.initialize(client);
        await state.undoChanges(client, [p]);
        assert.strictEqual(fs.readFileSync(p, 'utf8'), 'server a');
        assert.ok(isReadOnly(p));
        assert.deepStrictEqual(await state.getPendingChanges(), []);
    });

    it('first sync fails loud when a directory sits where a file belongs and touches nothing', async () => {
        const dir = path.join(tmpDir, 'a.txt');
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'inside.txt'), 'keep me');
        const { client } = fakeServer({ 'a.txt': 'server a' });
        await assert.rejects(
            new WorkspaceState(tmpDir, scope).initialize(client),
            (err: any) => err.name === 'TfvcError' && err.message.includes(dir)
        );
        assert.strictEqual(fs.readFileSync(path.join(dir, 'inside.txt'), 'utf8'), 'keep me');
        assert.ok(!fs.existsSync(statePath('baseline.json')));
    });

    it('first sync fails loud when a symlink sits where a file belongs and touches nothing', async t => {
        const target = writeLocal('target.txt', 'keep me', false);
        const link = path.join(tmpDir, 'a.txt');
        try {
            fs.symlinkSync(target, link);
        } catch {
            t.skip('symlinks are not available on this system');
            return;
        }
        const { client } = fakeServer({ 'a.txt': 'server a' });
        await assert.rejects(
            new WorkspaceState(tmpDir, scope).initialize(client),
            (err: any) => err.name === 'TfvcError' && err.message.includes(link)
        );
        assert.ok(fs.lstatSync(link).isSymbolicLink());
        assert.strictEqual(fs.readFileSync(target, 'utf8'), 'keep me');
    });

    it('a retry after an interrupted first sync succeeds', async () => {
        const files = { 'a.txt': 'server a', 'b.txt': 'server b', 'c.txt': 'server c' };
        await assert.rejects(new WorkspaceState(tmpDir, scope).initialize(fakeServer(files, 'b.txt').client), /network down/);
        const a = path.join(tmpDir, 'a.txt');
        assert.ok(isReadOnly(a), 'the interrupted run left a read-only file behind');
        assert.ok(!fs.existsSync(statePath('baseline.json')));

        // A fresh state, as after a restart of the editor.
        const state = new WorkspaceState(tmpDir, scope);
        const result = await state.initialize(fakeServer(files).client);
        assert.deepStrictEqual(result.keptLocalFiles, []);
        for (const [name, content] of Object.entries(files)) {
            assert.strictEqual(fs.readFileSync(path.join(tmpDir, name), 'utf8'), content);
        }
        assert.strictEqual(new WorkspaceState(tmpDir, scope).getBaselineItem(a)?.version, 1);
        assert.deepStrictEqual(await state.getPendingChanges(), []);
    });

    it('a retry after an interrupted first sync can start while pending state exists', async () => {
        // markAdd creates the state directory without a baseline.
        const added = writeLocal('new.txt', 'new file', false);
        new WorkspaceState(tmpDir, scope).markAdd([added]);
        assert.ok(new WorkspaceState(tmpDir, scope).isInitialized);
        const { client } = fakeServer({ 'a.txt': 'server a' });
        await new WorkspaceState(tmpDir, scope).initialize(client);
        assert.strictEqual(fs.readFileSync(path.join(tmpDir, 'a.txt'), 'utf8'), 'server a');
    });

    it('first sync refuses to run on a workspace that is already set up and changes nothing', async () => {
        const first = fakeServer({ 'a.txt': 'server a', 'b.txt': 'server b' });
        const state = new WorkspaceState(tmpDir, scope);
        await state.initialize(first.client);
        const a = path.join(tmpDir, 'a.txt');
        const b = path.join(tmpDir, 'b.txt');
        state.markCheckout([a]);
        fs.chmodSync(a, 0o644);
        fs.writeFileSync(a, 'edited');
        fs.rmSync(b, { force: true });
        state.markDelete([b]);
        state.markAdd([writeLocal('new.txt', 'new file', false)]);
        const baselineBefore = fs.readFileSync(statePath('baseline.json'), 'utf8');
        const pendingBefore = fs.readFileSync(statePath('pending.json'), 'utf8');

        const second = fakeServer({ 'a.txt': 'server a', 'b.txt': 'server b' });
        await assert.rejects(
            new WorkspaceState(tmpDir, scope).initialize(second.client),
            (err: any) => err.name === 'TfvcError' && /already set up/.test(err.message) && /Get Latest/.test(err.message)
        );
        assert.strictEqual(second.calls.listItems, 0, 'no request before the guard');
        assert.strictEqual(fs.readFileSync(a, 'utf8'), 'edited');
        assert.ok(!fs.existsSync(b));
        assert.strictEqual(fs.readFileSync(statePath('baseline.json'), 'utf8'), baselineBefore);
        assert.strictEqual(fs.readFileSync(statePath('pending.json'), 'utf8'), pendingBefore);
    });

    it('first sync for another scope is not blocked by an existing baseline', async () => {
        await new WorkspaceState(tmpDir, scope).initialize(fakeServer({ 'a.txt': 'server a' }).client);
        const other = new WorkspaceState(tmpDir, '$/Other');
        await other.initialize({
            listItems: async () => [{ path: '$/Other/x.txt', version: 3, isFolder: false, url: '' }],
            downloadItemBuffer: async () => Buffer.from('other x'),
        } as any);
        assert.strictEqual(fs.readFileSync(path.join(tmpDir, 'x.txt'), 'utf8'), 'other x');
        assert.strictEqual(other.getBaselineItem(path.join(tmpDir, 'x.txt'))?.version, 3);
    });

    it('does not delete a baseline file when it is omitted from a listing but still exists on the server', async () => {
        const { state, client } = await readOnlyFixture();
        const localPath = path.join(tmpDir, 'tracked.txt');
        const mock = {
            ...client,
            listItems: async () => [],
            getLatestItem: async () => ({ path: `${scope}/tracked.txt`, version: 1, isFolder: false, url: '' }),
        };

        assert.deepStrictEqual(await state.syncBaseline(mock as any, [localPath]), [{ path: localPath, action: 'conflict' }]);
        assert.strictEqual(fs.readFileSync(localPath, 'utf8'), 'version 1');
        assert.strictEqual(state.getBaselineItem(localPath)?.version, 1);
    });

    it('removes a baseline file only after the server confirms it is deleted', async () => {
        const { state, client } = await readOnlyFixture();
        const localPath = path.join(tmpDir, 'tracked.txt');
        const mock = { ...client, listItems: async () => [], getLatestItem: async () => undefined };

        assert.deepStrictEqual(await state.syncBaseline(mock as any, [localPath]), [{ path: localPath, action: 'deleting' }]);
        assert.ok(!fs.existsSync(localPath));
        assert.strictEqual(state.getBaselineItem(localPath), undefined);
    });

    it('keeps local edits made while confirming a server-side deletion', async () => {
        const { state, client } = await readOnlyFixture();
        const localPath = path.join(tmpDir, 'tracked.txt');
        const mock = {
            ...client,
            listItems: async () => [],
            getLatestItem: async () => {
                fs.chmodSync(localPath, 0o644);
                fs.writeFileSync(localPath, 'edited during lookup');
                return undefined;
            },
        };

        assert.deepStrictEqual(await state.syncBaseline(mock as any, [localPath]), [{ path: localPath, action: 'conflict' }]);
        assert.strictEqual(fs.readFileSync(localPath, 'utf8'), 'edited during lookup');
        assert.strictEqual(state.getBaselineItem(localPath)?.version, 1);
    });

    // ── Undo over read-only and writable files ────────────────────────

    /** Fake server that answers per version: `versions[name][version]`; no version means the latest. */
    function versionedServer(versions: Record<string, Record<number, string>>) {
        const latest = (name: string) => Math.max(...Object.keys(versions[name]).map(Number));
        return {
            listItems: async () => Object.keys(versions).map(name => ({ path: `${scope}/${name}`, version: 1, isFolder: false, url: '' })),
            downloadItemBuffer: async (serverPath: string, version?: number) => {
                const name = serverPath.slice(scope.length + 1);
                return Buffer.from(versions[name][version ?? latest(name)]);
            },
        } as any;
    }

    async function undoFixture(names: string[], log?: (m: string) => void) {
        const versions: Record<string, Record<number, string>> = {};
        for (const n of names) { versions[n] = { 1: `${n} v1` }; }
        const client = versionedServer(versions);
        const state = new WorkspaceState(tmpDir, scope, log);
        await state.initialize(client);
        return { state, client, versions, file: (n: string) => path.join(tmpDir, n) };
    }

    it('undo restores a changed file that is read-only again', async () => {
        const { state, client, file } = await undoFixture(['a.txt']);
        const a = file('a.txt');
        state.markCheckout([a]);
        // An editor that replaces the file and keeps its read-only mode.
        fs.chmodSync(a, 0o644);
        fs.writeFileSync(a, 'edited');
        fs.chmodSync(a, 0o444);

        await state.undoChanges(client, [a]);

        assert.strictEqual(fs.readFileSync(a, 'utf8'), 'a.txt v1');
        assert.ok(isReadOnly(a));
        assert.deepStrictEqual(await state.getPendingChanges(), []);
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(statePath('pending.json'), 'utf8')).checkouts, []);
    });

    it('undo of several files restores all of them when one in the middle is read-only', async () => {
        const { state, client, file } = await undoFixture(['a.txt', 'b.txt', 'c.txt']);
        const [a, b, c] = ['a.txt', 'b.txt', 'c.txt'].map(file);
        for (const p of [a, b, c]) {
            fs.chmodSync(p, 0o644);
            fs.writeFileSync(p, 'edited');
        }
        fs.chmodSync(b, 0o444);
        // Edits within the same millisecond as the baseline hide behind the mtime
        // fast path of getPendingChanges. Move the times apart so the check is stable.
        const later = new Date(Date.now() + 10_000);
        for (const p of [a, b, c]) { fs.utimesSync(p, later, later); }
        assert.strictEqual((await state.getPendingChanges()).length, 3);

        await state.undoChanges(client, [a, b, c]);

        for (const [n, p] of [['a.txt', a], ['b.txt', b], ['c.txt', c]]) {
            assert.strictEqual(fs.readFileSync(p, 'utf8'), `${n} v1`);
            assert.ok(isReadOnly(p));
        }
        assert.deepStrictEqual(await new WorkspaceState(tmpDir, scope).getPendingChanges(), []);
    });

    it('undo of a pending delete restores the baseline version, not the latest, and logs no error', async () => {
        const logs: string[] = [];
        const { state, client, versions, file } = await undoFixture(['a.txt'], m => logs.push(m));
        const a = file('a.txt');
        fs.chmodSync(a, 0o644);
        fs.unlinkSync(a);
        state.markDelete([a]);
        versions['a.txt'][2] = 'a.txt v2 (newer on the server)';

        await state.undoChanges(client, [a]);

        assert.strictEqual(fs.readFileSync(a, 'utf8'), 'a.txt v1');
        assert.ok(isReadOnly(a));
        assert.deepStrictEqual(logs, []);
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(statePath('pending.json'), 'utf8')).deletes, []);
        assert.strictEqual(state.getBaselineItem(a)?.version, 1);
        assert.deepStrictEqual(await state.getPendingChanges(), []);
    });

    it('undo of a pending delete without a baseline entry still restores the latest version', async () => {
        const { state, client, versions, file } = await undoFixture(['a.txt']);
        const a = file('a.txt');
        fs.chmodSync(a, 0o644);
        fs.unlinkSync(a);
        state.markDelete([a]);
        // Drop the baseline entry, as if it had been lost.
        const baseline = JSON.parse(fs.readFileSync(statePath('baseline.json'), 'utf8'));
        baseline.items = [];
        fs.writeFileSync(statePath('baseline.json'), JSON.stringify(baseline));
        versions['a.txt'][2] = 'a.txt v2';

        const logs: string[] = [];
        await new WorkspaceState(tmpDir, scope, m => logs.push(m)).undoChanges(client, [a]);

        assert.strictEqual(fs.readFileSync(a, 'utf8'), 'a.txt v2');
        assert.ok(isReadOnly(a));
        assert.deepStrictEqual(logs, []);
    });

    it('undo gives a writable file back its mode when the replacement cannot be installed', async t => {
        const { state, client, file } = await undoFixture(['a.txt']);
        const a = file('a.txt');
        fs.chmodSync(a, 0o644);
        fs.writeFileSync(a, 'edited');
        t.mock.method(require('node:fs'), 'renameSync', () => { throw new Error('replacement failed'); });

        await assert.rejects(state.undoChanges(client, [a]), /replacement failed/);

        assert.strictEqual(fs.readFileSync(a, 'utf8'), 'edited');
        assert.ok(!isReadOnly(a), 'the writable file stays writable');
    });

});
