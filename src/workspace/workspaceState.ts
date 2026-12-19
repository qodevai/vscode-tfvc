/**
 * Local workspace state manager.
 *
 * Replaces TEE-CLC's `.tf/` metadata with `.vscode-tfvc/` containing:
 *  - baseline.json  — server file list with versions and hashes
 *  - pending.json   — explicit adds, deletes, and checkouts
 *
 * Edits are auto-detected by comparing local file hashes against baseline.
 */

import * as fs from 'fs';
import * as path from 'path';
import {
    BaselineState,
    BaselineItem,
    PendingState,
    PendingChange,
    SyncResult,
    InitializeResult,
} from './types';
import { computeFileHash } from './hashing';
import { assertWorkspacePath, serverToLocal, localToServer, pathKey, samePath } from './pathMapping';
import { AdoRestClient } from '../ado/restClient';
import { TfvcItemFull } from '../ado/types';
import { TfvcError, md5Base64 } from '@qodevai/tfs-soap/core';

/** Logger function — defaults to console.error, overridden at construction. */
type LogFn = (message: string) => void;

const STATE_DIR = '.vscode-tfvc';
const BASELINE_FILE = 'baseline.json';
const PENDING_FILE = 'pending.json';

/** Stage shelved bytes and install atomically after a final conflict check. */
export function installWorkspaceFile(
    root: string, localPath: string, content: Buffer, replace: boolean,
    canInstall: () => boolean = () => true,
): boolean {
    assertWorkspacePath(root, localPath);
    const parent = path.dirname(localPath);
    fs.mkdirSync(parent, { recursive: true });
    const staging = fs.mkdtempSync(path.join(parent, '.tfvc-'));
    const replacement = path.join(staging, 'content');
    try {
        fs.writeFileSync(replacement, content, { flag: 'wx', mode: 0o600 });
        fs.chmodSync(replacement, 0o644);
        assertWorkspacePath(root, localPath);
        if (!canInstall()) { return false; }
        if (replace) {
            const original = fs.lstatSync(localPath, { throwIfNoEntry: false });
            if (original?.isSymbolicLink()) { throw new Error(`Refusing to replace a symbolic link: ${localPath}`); }
            fs.chmodSync(localPath, (original?.mode ?? 0o644) | 0o200);
            fs.renameSync(replacement, localPath);
        } else {
            fs.linkSync(replacement, localPath);
        }
        return true;
    } finally {
        fs.rmSync(staging, { recursive: true, force: true });
    }
}

/**
 * Baseline mtime of a local file that was kept on first sync. No real file
 * time is near it, so the fast path in getPendingChanges never skips the file
 * and compares its hash with the server hash instead.
 */
const KEPT_FILE_MTIME = Number.MIN_SAFE_INTEGER;

export class WorkspaceState {
    private baseline: BaselineState;
    private pending: PendingState;
    private readonly stateDir: string;
    private readonly log: LogFn;

    constructor(
        private readonly root: string,
        private readonly scope: string,
        logger?: LogFn
    ) {
        this.stateDir = path.join(root, STATE_DIR);
        this.log = logger || console.error;
        this.baseline = { scope, root, version: 0, items: [] };
        this.pending = { adds: [], deletes: [], checkouts: [] };
        this.load();
    }

    /** Whether the state directory exists (workspace has been initialized). */
    get isInitialized(): boolean {
        return fs.existsSync(this.stateDir);
    }

    // ── Persistence ───────────────────────────────────────────────────

    private load(): void {
        try {
            const baselinePath = path.join(this.stateDir, BASELINE_FILE);
            if (fs.existsSync(baselinePath)) {
                this.baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
            }
        } catch (err) {
            this.log(`Failed to load baseline: ${err}`);
        }

        try {
            const pendingPath = path.join(this.stateDir, PENDING_FILE);
            if (fs.existsSync(pendingPath)) {
                this.pending = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
            }
        } catch (err) {
            this.log(`Failed to load pending state: ${err}`);
        }
    }

    private saveBaseline(): void {
        fs.mkdirSync(this.stateDir, { recursive: true });
        fs.writeFileSync(
            path.join(this.stateDir, BASELINE_FILE),
            JSON.stringify(this.baseline, null, 2)
        );
    }

    private savePending(): void {
        fs.mkdirSync(this.stateDir, { recursive: true });
        fs.writeFileSync(
            path.join(this.stateDir, PENDING_FILE),
            JSON.stringify(this.pending, null, 2)
        );
    }

    // ── Initialize / sync baseline ────────────────────────────────────

    /**
     * Initialize workspace: fetch server file list and download all files.
     * Creates .vscode-tfvc/ and baseline.json.
     *
     * Local files that already exist are not overwritten blindly:
     *  - same bytes as the server: kept, made read-only
     *  - different bytes, read-only: replaced (an earlier sync or `tf get` left it)
     *  - different bytes, writable: kept as it is, and recorded so that it shows
     *    up as a pending edit. The returned list names these files.
     *  - not a regular file: fails, nothing is touched
     * A workspace that already has a baseline for this scope and root is not
     * set up again: use syncBaseline (Get Latest) instead.
     */
    async initialize(
        restClient: AdoRestClient,
        onProgress?: (message: string) => void
    ): Promise<InitializeResult> {
        if (this.hasSavedBaseline()) {
            throw new TfvcError(
                `This workspace is already set up for ${this.scope}. Use Get Latest to update it.`
            );
        }

        onProgress?.('Fetching file list from server...');
        const items = await restClient.listItems(this.scope);

        const fileItems = items.filter(i => !i.isFolder);
        const newBaseline: BaselineItem[] = [];
        const keptLocalFiles: string[] = [];

        for (let i = 0; i < fileItems.length; i++) {
            const item = fileItems[i];
            const localPath = serverToLocal(item.path, this.scope, this.root);

            onProgress?.(`Downloading (${i + 1}/${fileItems.length}): ${path.basename(localPath)}`);

            // Ensure directory exists
            fs.mkdirSync(path.dirname(localPath), { recursive: true });

            // Download file content
            const content = await restClient.downloadItemBuffer(item.path);

            const kept = await this.placeFirstSyncFile(localPath, content);
            if (kept) { keptLocalFiles.push(localPath); }

            newBaseline.push({
                serverPath: item.path,
                localPath,
                version: item.version,
                // The hash is always the server hash, so a kept file that differs
                // from it is detected as an edit.
                hash: md5Base64(content),
                mtime: kept ? KEPT_FILE_MTIME : fs.statSync(localPath).mtimeMs,
                isFolder: false,
            });
        }

        // Also record folders for completeness
        for (const item of items.filter(i => i.isFolder)) {
            const localPath = serverToLocal(item.path, this.scope, this.root);
            fs.mkdirSync(localPath, { recursive: true });
        }

        this.baseline = {
            scope: this.scope,
            root: this.root,
            version: Math.max(0, ...fileItems.map(i => i.version)),
            items: newBaseline,
        };

        this.pending = { adds: [], deletes: [], checkouts: [] };

        this.saveBaseline();
        this.savePending();
        return { keptLocalFiles };
    }

    /**
     * Put the server content at `localPath` during first sync, following the
     * rules in `initialize`. Returns true when a different, writable local file
     * was kept.
     */
    private async placeFirstSyncFile(localPath: string, content: Buffer): Promise<boolean> {
        const existing = fs.lstatSync(localPath, { throwIfNoEntry: false });
        if (!existing) {
            fs.writeFileSync(localPath, content, { flag: 'wx' });
            fs.chmodSync(localPath, 0o444); // TFVC convention: read-only
            return false;
        }
        if (!existing.isFile()) {
            throw new TfvcError(
                `Cannot set up the workspace: ${localPath} exists and is not a regular file. ` +
                `Move or remove it, then run Initialize Workspace again.`
            );
        }
        if (fs.readFileSync(localPath).equals(content)) {
            fs.chmodSync(localPath, 0o444);
            return false;
        }
        if ((existing.mode & 0o200) === 0) {
            await this.replaceFile(localPath, content);
            return false;
        }
        return true;
    }

    /** Whether baseline.json holds a baseline for this scope and root. */
    private hasSavedBaseline(): boolean {
        const baselinePath = path.join(this.stateDir, BASELINE_FILE);
        if (!fs.existsSync(baselinePath)) { return false; }
        try {
            const saved: BaselineState = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
            return samePath(saved.scope, this.scope) && samePath(path.resolve(saved.root), path.resolve(this.root));
        } catch (err) {
            // An unreadable baseline is not a set-up workspace; setting up again repairs it.
            this.log(`Failed to read baseline: ${err}`);
            return false;
        }
    }

    /**
     * Incremental sync: get latest for specific paths or all files.
     * Downloads changed files, updates baseline.
     */
    async syncBaseline(
        restClient: AdoRestClient,
        paths?: string[],
        onProgress?: (message: string) => void
    ): Promise<SyncResult[]> {
        const results: SyncResult[] = [];

        // Fetch current server state. When specific paths are requested, issue
        // one listItems call per path instead of listing the entire workspace
        // and filtering — on large repos the full list can be 100k+ entries.
        let fileItems: TfvcItemFull[];
        let scopePath: string;
        // TFVC is case-insensitive, so lookups go through pathKey() to avoid
        // missing matches when a file is stored with one casing on the server
        // and another in the user's config or on disk.
        const pathSet = paths ? new Set(paths.map(p => pathKey(localToServer(p, this.scope, this.root)))) : null;
        if (paths && paths.length > 0) {
            const seen = new Map<string, TfvcItemFull>();
            for (const p of paths) {
                const serverPath = localToServer(p, this.scope, this.root);
                const items = await restClient.listItems(serverPath);
                for (const item of items) {
                    if (!item.isFolder) { seen.set(pathKey(item.path), item); }
                }
            }
            fileItems = Array.from(seen.values());
            scopePath = paths.length === 1
                ? localToServer(paths[0], this.scope, this.root)
                : this.scope;
        } else {
            const items = await restClient.listItems(this.scope);
            fileItems = items.filter(i => !i.isFolder);
            scopePath = this.scope;
        }

        // Build lookup of current baseline by server path
        const baselineMap = new Map<string, BaselineItem>();
        for (const item of this.baseline.items) {
            baselineMap.set(pathKey(item.serverPath), item);
        }

        // With per-path listItems we still need to confirm we only touch the
        // requested scope (recursive folder queries could return extras).
        const relevantItems = pathSet
            ? fileItems.filter(i => pathSet.has(pathKey(i.path)) || isPathUnderAny(i.path, pathSet))
            : fileItems;

        for (let i = 0; i < relevantItems.length; i++) {
            const item = relevantItems[i];
            const existing = baselineMap.get(pathKey(item.path));
            const localPath = serverToLocal(item.path, this.scope, this.root);

            // The server changed only the casing of the path. TFVC matches paths
            // case-insensitively, so this is still the same baseline entry. Move
            // the local file first: on a case-sensitive file system the download
            // below would otherwise create a second file beside the old one.
            if (existing && existing.localPath !== localPath && samePath(existing.localPath, localPath)) {
                if (!this.moveToCasing(existing.localPath, localPath)) {
                    results.push({ path: localPath, action: 'conflict' });
                    continue;
                }
                existing.serverPath = item.path;
                existing.localPath = localPath;
                if (existing.version === item.version) {
                    results.push({ path: localPath, action: 'replacing' });
                }
            }

            // Skip if version hasn't changed
            if (existing && existing.version === item.version) {
                continue;
            }

            onProgress?.(`Downloading (${i + 1}/${relevantItems.length}): ${path.basename(localPath)}`);

            // Check if file has local edits — report as conflict instead of overwriting.
            const hasLocalEdit = this.pending.checkouts.some(c => samePath(c, localPath))
                || this.pending.adds.some(a => samePath(a, localPath));
            if (hasLocalEdit) {
                results.push({ path: localPath, action: 'conflict' });
                continue;
            }
            if (fs.existsSync(localPath)) {
                if (!existing) {
                    // New server file colliding with an untracked local file.
                    // Don't silently overwrite — the local copy might be the user's work.
                    results.push({ path: localPath, action: 'conflict' });
                    continue;
                }
                try {
                    const currentHash = await computeFileHash(localPath);
                    if (currentHash !== existing.hash) {
                        // Locally modified but not explicitly checked out
                        results.push({ path: localPath, action: 'conflict' });
                        continue;
                    }
                } catch (err) {
                    // Fail loud: an unreadable file is suspicious, don't overwrite blindly.
                    this.log(`Could not hash ${localPath} during sync: ${err}`);
                    results.push({ path: localPath, action: 'conflict' });
                    continue;
                }
            }

            fs.mkdirSync(path.dirname(localPath), { recursive: true });
            const content = await restClient.downloadItemBuffer(item.path);
            if (existing && fs.existsSync(localPath)) {
                const replaced = await this.replaceFile(localPath, content, async () =>
                    fs.lstatSync(localPath).isFile() && await computeFileHash(localPath) === existing.hash &&
                    !this.pending.checkouts.some(c => samePath(c, localPath)) &&
                    !this.pending.adds.some(a => samePath(a, localPath)) &&
                    !this.pending.deletes.some(d => samePath(d, item.path)));
                if (!replaced) {
                    results.push({ path: localPath, action: 'conflict' });
                    continue;
                }
            } else {
                fs.writeFileSync(localPath, content, { flag: 'wx' });
                fs.chmodSync(localPath, 0o444);
            }

            const hash = await computeFileHash(localPath);
            const stat = fs.statSync(localPath);

            const action = existing ? 'replacing' as const : 'getting' as const;
            results.push({ path: localPath, action });

            // Update baseline entry
            const newEntry: BaselineItem = {
                serverPath: item.path,
                localPath,
                version: item.version,
                hash,
                mtime: stat.mtimeMs,
                isFolder: false,
            };

            if (existing) {
                const idx = this.baseline.items.indexOf(existing);
                this.baseline.items[idx] = newEntry;
            } else {
                this.baseline.items.push(newEntry);
            }
        }

        // Handle server deletions: files in baseline but not on server.
        // Safety guard: an empty server response for a full (unscoped) sync is
        // almost certainly a transient API issue, not "everything was deleted".
        // Refuse to wipe the entire baseline in that case — require an explicit
        // path scope if the user really wants to process removals.
        const baselineInScope = pathSet
            ? this.baseline.items.filter(i => pathSet.has(pathKey(i.serverPath)))
            : this.baseline.items;
        if (fileItems.length === 0 && baselineInScope.length > 0 && !pathSet) {
            throw new TfvcError(
                `Server returned no items for ${scopePath}, but ${baselineInScope.length} files are tracked locally. ` +
                `Refusing to delete — this is likely a transient server issue. Retry the sync.`
            );
        }

        const serverPaths = new Set(fileItems.map(i => pathKey(i.path)));
        const toRemove: BaselineItem[] = [];
        for (const item of this.baseline.items) {
            if (pathSet && !pathSet.has(pathKey(item.serverPath))) { continue; }
            if (!serverPaths.has(pathKey(item.serverPath))) {
                // File deleted on server. If the local unlink fails (file in
                // use, permission denied), report a conflict and leave the
                // baseline entry in place — removing it would hide the local
                // file from every subsequent sync, and the "deleting" result
                // would be a lie.
                let unlinkOk = true;
                try {
                    if (fs.existsSync(item.localPath)) {
                        fs.chmodSync(item.localPath, 0o644);
                        fs.unlinkSync(item.localPath);
                    }
                } catch (err) {
                    unlinkOk = false;
                    this.log(`Could not delete ${item.localPath} during sync (server-side delete): ${err}`);
                }
                if (unlinkOk) {
                    results.push({ path: item.localPath, action: 'deleting' });
                    toRemove.push(item);
                } else {
                    results.push({ path: item.localPath, action: 'conflict' });
                }
            }
        }

        if (toRemove.length > 0) {
            const removeSet = new Set(toRemove);
            this.baseline.items = this.baseline.items.filter(i => !removeSet.has(i));
        }

        // Update baseline version
        if (fileItems.length > 0) {
            this.baseline.version = Math.max(this.baseline.version, ...fileItems.map(i => i.version));
        }

        this.saveBaseline();
        return results;
    }

    /**
     * Replace `target` with `content` as a read-only file, safely.
     *
     * The content is staged beside the target and renamed into place, so a
     * failed write or rename leaves the original file intact, including its
     * permissions. The target may be missing, read-only or writable.
     * `canReplace` runs after staging, right before the rename; when it
     * returns false nothing is replaced and this returns false.
     */
    private async replaceFile(
        target: string,
        content: Buffer,
        canReplace?: () => Promise<boolean>
    ): Promise<boolean> {
        const staging = fs.mkdtempSync(path.join(path.dirname(target), '.tfvc-')); // same volume as the target
        const replacement = path.join(staging, 'content');
        try {
            fs.writeFileSync(replacement, content, { flag: 'wx' });
            fs.chmodSync(replacement, 0o444);
            if (canReplace && !(await canReplace())) {
                return false;
            }
            const original = fs.lstatSync(target, { throwIfNoEntry: false });
            if (!original || original.isSymbolicLink()) {
                // Nothing to protect: a missing target, or a link that the rename replaces itself.
                fs.renameSync(replacement, target);
            } else {
                // Windows refuses to replace a file that has the read-only attribute.
                // Make the target writable first; a failed rename gives it its
                // original mode back.
                const originalMode = original.mode & 0o777;
                fs.chmodSync(target, originalMode | 0o200);
                try {
                    fs.renameSync(replacement, target);
                } catch (err) {
                    fs.chmodSync(target, originalMode);
                    throw err;
                }
            }
            return true;
        } finally {
            try {
                fs.rmSync(staging, { recursive: true, force: true });
            } catch (err) {
                try { this.log(`Could not clean up staging directory ${staging}: ${err}`); } catch { /* cleanup must not mask the sync result */ }
            }
        }
    }

    /**
     * Move a tracked local file to the casing the server now uses.
     * Returns false when a different file already sits at the new path (only
     * possible on a case-sensitive file system), so the caller can report a
     * conflict instead of overwriting it.
     */
    private moveToCasing(from: string, to: string): boolean {
        this.alignFolderCasing(to);
        const source = fs.lstatSync(from, { bigint: true, throwIfNoEntry: false });
        if (!source) { return true; }
        const target = fs.lstatSync(to, { bigint: true, throwIfNoEntry: false });
        if (target && (target.ino !== source.ino || target.dev !== source.dev)) { return false; }

        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.renameSync(from, to);

        // A folder casing change leaves the old folder behind on a case-sensitive
        // file system. Remove it once its last file has moved.
        let dir = path.dirname(from);
        while (dir.startsWith(this.root + path.sep) && fs.readdirSync(dir).length === 0) {
            fs.rmdirSync(dir);
            dir = path.dirname(dir);
        }
        return true;
    }

    /**
     * Give the folders above `target` the casing of `target`, level by level.
     * Only does something on a case-insensitive file system, where `Src` and
     * `src` are one folder and a file rename cannot change its casing. On a
     * case-sensitive one the folders differ and the file-by-file move handles it.
     * Best effort: on Windows the rename fails while another program holds a file
     * in the folder open. The old casing is then only cosmetic, so it is logged,
     * not thrown.
     */
    private alignFolderCasing(target: string): void {
        let dir = this.root;
        for (const want of path.relative(this.root, path.dirname(target)).split(path.sep).filter(Boolean)) {
            const names = fs.readdirSync(dir);
            if (!names.includes(want)) {
                const actual = names.find(name => samePath(name, want));
                if (actual === undefined) { return; }
                const from = path.join(dir, actual);
                const to = path.join(dir, want);
                const a = fs.statSync(from, { bigint: true, throwIfNoEntry: false });
                const b = fs.statSync(to, { bigint: true, throwIfNoEntry: false });
                if (!a || !b || !a.isDirectory() || a.ino !== b.ino || a.dev !== b.dev) { return; }
                try {
                    fs.renameSync(from, to);
                } catch (err) {
                    this.log(`Could not rename folder ${from} to ${to} during sync: ${err}`);
                    return;
                }
            }
            dir = path.join(dir, want);
        }
    }

    // ── Pending change detection ──────────────────────────────────────

    /** Compute pending changes by comparing local files against baseline + explicit adds/deletes. */
    async getPendingChanges(): Promise<PendingChange[]> {
        const changes: PendingChange[] = [];

        // 1. Explicit adds
        for (const localPath of this.pending.adds) {
            if (fs.existsSync(localPath)) {
                changes.push({
                    localPath,
                    serverPath: localToServer(localPath, this.scope, this.root),
                    changeType: 'add',
                });
            }
        }

        // 2. Explicit deletes
        for (const serverPath of this.pending.deletes) {
            const localPath = serverToLocal(serverPath, this.scope, this.root);
            changes.push({
                localPath,
                serverPath,
                changeType: 'delete',
            });
        }

        // 3. Auto-detect edits by comparing hashes
        const deletedServerPaths = new Set(this.pending.deletes.map(pathKey));
        for (const item of this.baseline.items) {
            if (item.isFolder) { continue; }
            if (deletedServerPaths.has(pathKey(item.serverPath))) { continue; }

            // Single stat handles both existence and mtime; saves one syscall
            // per tracked file on large repos.
            let stat: fs.Stats;
            try {
                stat = fs.statSync(item.localPath);
            } catch {
                // File may have been deleted externally — skip
                continue;
            }

            // Fast path: if mtime hasn't changed, skip hashing
            if (Math.abs(stat.mtimeMs - item.mtime) < 1) {
                continue;
            }

            const currentHash = await computeFileHash(item.localPath);
            if (currentHash !== item.hash) {
                changes.push({
                    localPath: item.localPath,
                    serverPath: item.serverPath,
                    changeType: 'edit',
                });
            }
        }

        return changes;
    }

    // ── Explicit state mutations ──────────────────────────────────────

    markAdd(localPaths: string[]): void {
        for (const p of localPaths) {
            if (!this.pending.adds.some(a => samePath(a, p))) {
                this.pending.adds.push(p);
            }
        }
        this.savePending();
    }

    markDelete(localPaths: string[]): void {
        for (const p of localPaths) {
            const serverPath = localToServer(p, this.scope, this.root);
            if (!this.pending.deletes.some(d => samePath(d, serverPath))) {
                this.pending.deletes.push(serverPath);
            }
        }
        this.savePending();
    }

    markCheckout(localPaths: string[]): void {
        for (const p of localPaths) {
            if (!this.pending.checkouts.some(c => samePath(c, p))) {
                this.pending.checkouts.push(p);
            }
        }
        this.savePending();
    }

    /** Remove specific paths from all pending lists. */
    clearPending(localPaths: string[]): void {
        const pathSet = new Set(localPaths.map(pathKey));
        const serverPathSet = new Set(localPaths.map(p => {
            try { return pathKey(localToServer(p, this.scope, this.root)); }
            catch { return ''; }
        }).filter(Boolean));

        this.pending.adds = this.pending.adds.filter(p => !pathSet.has(pathKey(p)));
        this.pending.deletes = this.pending.deletes.filter(p => !serverPathSet.has(pathKey(p)));
        this.pending.checkouts = this.pending.checkouts.filter(p => !pathSet.has(pathKey(p)));
        this.savePending();
    }

    /** Clear all pending state. */
    clearAll(): void {
        this.pending = { adds: [], deletes: [], checkouts: [] };
        this.savePending();
    }

    /**
     * After a successful checkin, update baseline entries for the changed files.
     * For adds: create new baseline entry. For deletes: remove entry. For edits: update hash.
     */
    async updateBaselineAfterCheckin(changes: PendingChange[], newVersion: number): Promise<void> {
        for (const change of changes) {
            if (change.changeType === 'add' || change.changeType === 'edit') {
                // Update or create baseline entry
                const existing = this.baseline.items.find(i => samePath(i.serverPath, change.serverPath));
                const hash = await computeFileHash(change.localPath);

                // Make read-only again after checkin, then stat once. chmod
                // itself updates ctime but not mtime, so this order is safe.
                fs.chmodSync(change.localPath, 0o444);
                const stat = fs.statSync(change.localPath);

                const entry: BaselineItem = {
                    serverPath: change.serverPath,
                    localPath: change.localPath,
                    version: newVersion,
                    hash,
                    mtime: stat.mtimeMs,
                    isFolder: false,
                };

                if (existing) {
                    const idx = this.baseline.items.indexOf(existing);
                    this.baseline.items[idx] = entry;
                } else {
                    this.baseline.items.push(entry);
                }
            } else if (change.changeType === 'delete') {
                this.baseline.items = this.baseline.items.filter(i => !samePath(i.serverPath, change.serverPath));
            }
        }

        this.baseline.version = newVersion;
        this.saveBaseline();
    }

    /**
     * Undo pending changes: re-download from baseline and restore read-only.
     */
    async undoChanges(restClient: AdoRestClient, localPaths: string[]): Promise<void> {
        const pathSet = new Set(localPaths.map(pathKey));
        const serverPathSet = new Set(localPaths.map(p => {
            try { return pathKey(localToServer(p, this.scope, this.root)); }
            catch { return ''; }
        }).filter(Boolean));

        // Undo edits/checkouts: re-download the baseline version. This also
        // restores a pending delete that has a baseline entry.
        const restored = new Set<string>();
        for (const item of this.baseline.items) {
            if (!pathSet.has(pathKey(item.localPath))) { continue; }

            const content = await restClient.downloadItemBuffer(item.serverPath, item.version);
            // The parent directory may have been removed (e.g., user deleted it
            // along with the file and then asked to undo). Recreate it before
            // writing.
            fs.mkdirSync(path.dirname(item.localPath), { recursive: true });
            // The local content is discarded whatever it is, also in a file that
            // was changed and is read-only again.
            await this.replaceFile(item.localPath, content);
            restored.add(pathKey(item.serverPath));

            // Update baseline hash/mtime
            item.hash = await computeFileHash(item.localPath);
            item.mtime = fs.statSync(item.localPath).mtimeMs;
        }

        // Undo adds: just remove from pending (don't delete local file)
        this.pending.adds = this.pending.adds.filter(p => !pathSet.has(pathKey(p)));

        // Undo deletes without a baseline entry: download the latest version.
        // A delete with a baseline entry was restored above at its baseline
        // version; the latest version must not replace it.
        const deletesToUndo = this.pending.deletes
            .filter(sp => serverPathSet.has(pathKey(sp)) && !restored.has(pathKey(sp)));
        for (const serverPath of deletesToUndo) {
            const localPath = serverToLocal(serverPath, this.scope, this.root);
            try {
                const content = await restClient.downloadItemBuffer(serverPath);
                fs.mkdirSync(path.dirname(localPath), { recursive: true });
                await this.replaceFile(localPath, content);
            } catch (err) {
                this.log(`Failed to restore ${serverPath}: ${err}`);
            }
        }
        this.pending.deletes = this.pending.deletes.filter(p => !serverPathSet.has(pathKey(p)));
        this.pending.checkouts = this.pending.checkouts.filter(p => !pathSet.has(pathKey(p)));

        this.saveBaseline();
        this.savePending();
    }

    // ── Helpers ───────────────────────────────────────────────────────

    /** Find baseline entry for a local path. */
    getBaselineItem(localPath: string): BaselineItem | undefined {
        return this.baseline.items.find(i => samePath(i.localPath, localPath));
    }

    /** Find baseline entry for a server path. */
    getBaselineItemByServer(serverPath: string): BaselineItem | undefined {
        return this.baseline.items.find(i => samePath(i.serverPath, serverPath));
    }

    /** Return true when local state differs from the tracked baseline or pending state. */
    hasLocalChange(localPath: string, serverPath: string, baseline = this.getBaselineItemByServer(serverPath)): boolean {
        if (this.pending.adds.some(p => samePath(p, localPath)) ||
            this.pending.checkouts.some(p => samePath(p, localPath)) ||
            this.pending.deletes.some(p => samePath(p, serverPath))) {
            return true;
        }
        try {
            assertWorkspacePath(this.root, localPath);
            const stat = fs.lstatSync(localPath);
            return !baseline || !stat.isFile() || md5Base64(fs.readFileSync(localPath)) !== baseline.hash;
        } catch (err) {
            return (err as NodeJS.ErrnoException).code !== 'ENOENT' || (!!baseline);
        }
    }

    /** Get the scope (e.g. $/Project). */
    getScope(): string {
        return this.scope;
    }

    /** Get the workspace root directory. */
    getRoot(): string {
        return this.root;
    }
}

/**
 * Check whether a server path is under any of the requested scope paths.
 * Used to keep recursive listItems results within the user-requested scope
 * when a directory path resolves to its children via 'Full' recursion.
 * Scope entries are already lower-cased (TFVC is case-insensitive).
 */
function isPathUnderAny(serverPath: string, scopes: Set<string>): boolean {
    const needle = serverPath.toLowerCase();
    for (const scope of scopes) {
        if (needle === scope) { return true; }
        if (needle.startsWith(scope + '/')) { return true; }
    }
    return false;
}
