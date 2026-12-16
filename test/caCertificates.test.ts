import * as assert from 'assert';
import * as tls from 'tls';
import { describe, it } from 'node:test';
import { trustedCaCertificates } from '../src/caCertificates';

describe('trustedCaCertificates', () => {
    const original = tls.getCACertificates;
    const stub = (value: unknown): void => { (require('tls') as Record<string, unknown>).getCACertificates = value; };

    it('combines the default and the system store without duplicates', () => {
        stub((type: string) => type === 'system' ? ['public', 'company'] : ['public']);
        try {
            assert.deepStrictEqual(trustedCaCertificates(), ['public', 'company']);
        } finally {
            stub(original);
        }
    });

    it('returns undefined on a runtime without getCACertificates', () => {
        stub(undefined);
        try {
            assert.strictEqual(trustedCaCertificates(), undefined);
        } finally {
            stub(original);
        }
    });
});
