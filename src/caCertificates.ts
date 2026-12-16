import * as tls from 'tls';

/**
 * CA certificates to trust on connections through a proxy: Node's defaults
 * plus the operating system's store, where companies put their internal CA.
 * VS Code adds the system store to ordinary requests itself, but it cannot
 * reach the TLS connection inside our proxy tunnel.
 *
 * Returns `undefined` (Node's defaults) when the runtime cannot read the
 * system store: `tls.getCACertificates` needs Node 22.15, and the oldest
 * VS Code we support runs Node 18.
 */
export function trustedCaCertificates(): string[] | undefined {
    if (typeof tls.getCACertificates !== 'function') { return undefined; }
    return [...new Set([...tls.getCACertificates('default'), ...tls.getCACertificates('system')])];
}
