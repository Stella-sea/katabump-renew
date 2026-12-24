const assert = require('assert');
const { buildRuntimeConfig, getProxyNames, normalizeController } = require('../lib/mihomo');

function tests() {
    const raw = [
        'proxies:',
        '  - name: node-a',
        '    type: vless',
        '    server: example.com',
        '    port: 443',
        '    uuid: 00000000-0000-0000-0000-000000000000',
        '  - name: node-b',
        '    type: vless',
        '    server: example.net',
        '    port: 443',
        '    uuid: 00000000-0000-0000-0000-000000000000',
        'proxy-groups:',
        '  - name: OLD',
        '    type: select',
        '    proxies: [node-a]'
    ].join('\n');

    const result = buildRuntimeConfig(raw, {
        groupName: 'KATABUMP',
        httpPort: 17890,
        controller: '127.0.0.1:19090'
    });

    assert.deepStrictEqual(result.proxyNames, ['node-a', 'node-b']);
    assert.strictEqual(result.config['mixed-port'], 17890);
    assert.strictEqual(result.config['external-controller'], '127.0.0.1:19090');
    assert.strictEqual(result.config.mode, 'rule');
    assert.deepStrictEqual(result.config.rules, ['MATCH,KATABUMP']);
    assert.deepStrictEqual(
        result.config['proxy-groups'].find(group => group.name === 'KATABUMP'),
        { name: 'KATABUMP', type: 'select', proxies: ['node-a', 'node-b'] }
    );
    assert.strictEqual(result.config.dns.enable, true);
    assert.ok(result.config.dns.nameserver.length > 0);

    assert.deepStrictEqual(getProxyNames({ proxies: [{ name: 'one' }, 'two', { name: 'one' }] }), ['one', 'two']);
    assert.strictEqual(normalizeController('127.0.0.1:19090'), '127.0.0.1:19090');
    assert.throws(() => normalizeController('bad-controller'), /HOST:PORT/);
    assert.throws(() => buildRuntimeConfig('proxies: []'), /no named proxies/);
    assert.throws(() => buildRuntimeConfig('not: [valid'), /YAML is invalid/);

    const compact = 'proxies:   - name: compact-node     type: vless     server: example.com     port: 443     uuid: 00000000-0000-0000-0000-000000000000     network: tcp     tls: true     reality-opts:       public-key: public-key-value       short-id: 1234abcd     client-fingerprint: chrome';
    const compactResult = buildRuntimeConfig(compact);
    assert.deepStrictEqual(compactResult.proxyNames, ['compact-node']);
    assert.strictEqual(compactResult.config.proxies[0]['reality-opts']['public-key'], 'public-key-value');
    assert.strictEqual(compactResult.config.proxies[0]['reality-opts']['short-id'], '1234abcd');

    console.log('[mihomo tests] all tests passed');
}

tests();
