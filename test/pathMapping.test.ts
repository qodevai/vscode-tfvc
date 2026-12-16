import * as assert from 'assert';
import * as path from 'path';
import { describe, it } from 'node:test';
import { serverToLocal, localToServer, samePath, pathKey } from '../src/workspace/pathMapping';

// Local paths are built with path.join so the tests mean the same on every
// platform. Server paths always keep forward slashes.
const root = path.resolve(path.sep, 'home', 'user', 'repo');
const local = (...parts: string[]) => path.join(root, ...parts);

describe('serverToLocal', () => {
    it('converts a server path to local path', () => {
        const result = serverToLocal('$/MyProject/src/app.ts', '$/MyProject', root);
        assert.strictEqual(result, local('src', 'app.ts'));
    });

    it('handles scope root path', () => {
        const result = serverToLocal('$/MyProject', '$/MyProject', root);
        assert.strictEqual(result, root);
    });

    it('handles nested directories', () => {
        const result = serverToLocal('$/MyProject/a/b/c/file.txt', '$/MyProject', root);
        assert.strictEqual(result, local('a', 'b', 'c', 'file.txt'));
    });

    it('throws for paths outside scope', () => {
        assert.throws(
            () => serverToLocal('$/OtherProject/file.txt', '$/MyProject', root),
            /not under scope/
        );
    });

    it('handles scope with trailing slash', () => {
        const result = serverToLocal('$/MyProject/file.txt', '$/MyProject/', root);
        assert.strictEqual(result, local('file.txt'));
    });
});

describe('localToServer', () => {
    it('converts a local path to server path', () => {
        const result = localToServer(local('src', 'app.ts'), '$/MyProject', root);
        assert.strictEqual(result, '$/MyProject/src/app.ts');
    });

    it('handles workspace root path', () => {
        const result = localToServer(root, '$/MyProject', root);
        assert.strictEqual(result, '$/MyProject');
    });

    it('handles nested directories', () => {
        const result = localToServer(local('a', 'b', 'c', 'file.txt'), '$/MyProject', root);
        assert.strictEqual(result, '$/MyProject/a/b/c/file.txt');
    });

    it('throws for paths outside root', () => {
        assert.throws(
            () => localToServer(path.resolve(path.sep, 'other', 'path', 'file.txt'), '$/MyProject', root),
            /not under root/
        );
    });

    it('round-trips with serverToLocal', () => {
        const serverPath = '$/MyProject/src/deep/file.ts';
        const scope = '$/MyProject';

        const localPath = serverToLocal(serverPath, scope, root);
        const roundTripped = localToServer(localPath, scope, root);
        assert.strictEqual(roundTripped, serverPath);
    });
});

describe('samePath / pathKey (I16 case-insensitive comparison)', () => {
    it('samePath treats TFVC paths as case-insensitive', () => {
        assert.strictEqual(samePath('$/Project/Src/App.TS', '$/project/src/app.ts'), true);
        assert.strictEqual(samePath('C:\\Users\\Foo\\Bar.txt', 'c:\\users\\foo\\bar.txt'), true);
    });

    it('samePath still distinguishes genuinely different paths', () => {
        assert.strictEqual(samePath('$/Project/A.ts', '$/Project/B.ts'), false);
    });

    it('pathKey produces stable Map/Set keys regardless of casing', () => {
        assert.strictEqual(pathKey('$/Project/X.ts'), pathKey('$/PROJECT/x.TS'));
    });
});
