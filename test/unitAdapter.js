'use strict';

// Tests of the adapter logic in build/main.js - call `npm run build` first.
// @iobroker/adapter-core is replaced by an in-memory mock (test/lib/adapterMock.js). The MQTT side is real:
// a broker (aedes) and a second MQTT client that plays the remote side. No js-controller is needed.
// Set MQTT_CLIENT_TEST_LOG=1 to see the log of the adapter.

const assert = require('node:assert');
const path = require('node:path');
const AdapterMock = require('./lib/adapterMock');
const TestBroker = require('./lib/testBroker');
const TestClient = require('./lib/testClient');
const { waitFor, sleep } = require('./lib/waitFor');

// replace @iobroker/adapter-core before the adapter is loaded. The credential storage is the real module of
// adapter-core: it only uses getForeignObjectAsync, decrypt, the objectChange event and (un)subscribeForeignObjectsAsync
const adapterCorePath = require.resolve('@iobroker/adapter-core');
const Credentials = require(path.join(path.dirname(adapterCorePath), 'credentials.js'));
require.cache[adapterCorePath] = {
    id: adapterCorePath,
    filename: adapterCorePath,
    loaded: true,
    exports: { Adapter: AdapterMock, Credentials },
};
/** @type {(options: { config?: Partial<ioBroker.AdapterConfig> }) => AdapterMock} */
const createAdapter = require('../build/main.js');

const NS = 'mqtt-client.0';

function stateObject(type, custom) {
    const obj = {
        type: 'state',
        common: { name: 'test', type, role: 'state', read: true, write: true },
        native: {},
    };
    if (custom) {
        obj.common.custom = { [NS]: { enabled: true, ...custom } };
    }
    return obj;
}

function countLogs(adapter, level, fragment) {
    return adapter.logs.filter(l => l.level === level && l.message.includes(fragment)).length;
}

function hasLog(adapter, level, fragment) {
    return countLogs(adapter, level, fragment) > 0;
}

describe('mqtt-client adapter', function () {
    this.timeout(10000);

    /** @type {TestBroker} */
    let broker;
    /** @type {AdapterMock[]} */
    let adapters = [];
    /** @type {TestClient[]} */
    let clients = [];
    let counter = 0;

    /**
     * Starts the adapter against the test broker and waits until it is connected and has subscribed
     *
     * @param {Partial<ioBroker.AdapterConfig>} config
     * @param {Record<string, object>} objects objects that exist before the start
     * @param {TestBroker} [useBroker]
     */
    async function startAdapter(config = {}, objects = {}, useBroker = broker) {
        const adapter = createAdapter({
            config: {
                host: '127.0.0.1',
                port: useBroker.port,
                clientId: `adapter-${++counter}`,
                reconnectPeriod: 200,
                inbox: 'in',
                outbox: 'out',
                ...config,
            },
        });
        adapters.push(adapter);
        for (const [id, obj] of Object.entries(objects)) {
            adapter.objects[id] = { ...JSON.parse(JSON.stringify(obj)), _id: id };
        }

        adapter.emit('ready');
        await waitFor(() => adapter.states[`${NS}.info.connection`]?.val === true, 'connection to the broker');
        if (Object.values(objects).some(obj => obj.common.custom?.[NS]?.subscribe)) {
            await waitFor(() => hasLog(adapter, 'debug', 'subscribed to: '), 'initial subscriptions');
        }
        if (config.subscriptions) {
            await waitFor(
                () => hasLog(adapter, 'debug', 'subscribed to additional topics'),
                'additional subscriptions',
            );
        }
        return adapter;
    }

    /** Starts the adapter without a broker configured */
    async function startAdapterWithoutBroker() {
        const adapter = createAdapter({ config: { host: '' } });
        adapters.push(adapter);
        adapter.emit('ready');
        await waitFor(() => adapter.objectsSubscribed, 'object subscription');
        return adapter;
    }

    /**
     * @param {string | string[]} [subscribe]
     * @param {TestBroker} [useBroker]
     */
    async function connectClient(subscribe, useBroker = broker) {
        const client = await TestClient.connect(useBroker.port, `remote-${++counter}`, subscribe);
        clients.push(client);
        return client;
    }

    before(async () => {
        broker = await TestBroker.start();
    });

    afterEach(async () => {
        for (const client of clients) {
            await client.end().catch(() => {});
        }
        for (const adapter of adapters) {
            await adapter.testUnload();
            adapter.testClearTimers();
        }
        clients = [];
        adapters = [];
    });

    after(async () => {
        await broker.stop();
    });

    describe('without broker', () => {
        it('calls the unload callback when no broker is configured', async () => {
            const adapter = await startAdapterWithoutBroker();

            assert.strictEqual(await adapter.testUnload(), true, 'unload callback must be called');
            assert.strictEqual(adapter.states[`${NS}.info.connection`].val, false);
        });

        it('answers the stopInstance message and terminates', async () => {
            const adapter = await startAdapterWithoutBroker();

            adapter.emit('message', { command: 'stopInstance', from: 'system.adapter.admin.0', callback: { id: 1 } });

            await waitFor(() => adapter.terminated, 'terminate()');
            assert.deepStrictEqual(
                adapter.sentMessages.map(m => [m.instance, m.command, m.message]),
                [['system.adapter.admin.0', 'stopInstance', 'Message received']],
            );
        });
    });

    describe('connection', () => {
        it('connects to the broker and sets info.connection', async () => {
            const adapter = await startAdapter();

            assert.strictEqual(adapter.states[`${NS}.info.connection`].ack, true);
        });

        it('publishes the on-connect message retained with the outbox prefix', async () => {
            const remote = await connectClient('iob/status/connect');
            await startAdapter({ outbox: 'iob', onConnectTopic: 'status/connect', onConnectMessage: 'online' });

            const live = await remote.waitForMessage('iob/status/connect');
            assert.strictEqual(live.payload, 'online');

            const late = await connectClient('iob/status/connect');
            const retained = await late.waitForMessage('iob/status/connect');
            assert.strictEqual(retained.payload, 'online');
            assert.strictEqual(retained.retain, true);
        });

        it('publishes the on-disconnect message on unload and calls the unload callback', async () => {
            const remote = await connectClient('out/status/disconnect');
            const adapter = await startAdapter({ onDisconnectTopic: 'status/disconnect', onDisconnectMessage: 'offline' });

            assert.strictEqual(await adapter.testUnload(), true, 'unload callback must be called');
            const msg = await remote.waitForMessage('out/status/disconnect');
            assert.strictEqual(msg.payload, 'offline');
            assert.strictEqual(adapter.states[`${NS}.info.connection`].val, false);
        });

        it('lets the broker publish the last will when the connection breaks', async () => {
            const remote = await connectClient('out/status/will');
            const adapter = await startAdapter({ lastWillTopic: 'status/will', lastWillMessage: 'gone' });

            // break the connection without a DISCONNECT packet
            adapter.client.stream.destroy();

            const msg = await remote.waitForMessage('out/status/will');
            assert.strictEqual(msg.payload, 'gone');
        });

        it('sets info.connection to false while the broker is down and reconnects', async () => {
            const ownBroker = await TestBroker.start();
            const port = ownBroker.port;
            const adapter = await startAdapter({}, {}, ownBroker);

            await ownBroker.stop();
            await waitFor(() => adapter.states[`${NS}.info.connection`].val === false, 'connection lost');

            const restarted = await TestBroker.start(port);
            try {
                await waitFor(() => adapter.states[`${NS}.info.connection`].val === true, 'reconnected', 5000);
            } finally {
                await adapter.testUnload();
                await restarted.stop();
            }
        });
    });

    describe('publish (ioBroker -> broker)', () => {
        it('publishes a state change to the derived topic with the outbox prefix', async () => {
            const remote = await connectClient('out/#');
            const adapter = await startAdapter({}, { 'javascript.0.pub1': stateObject('number', { publish: true }) });

            adapter.testSetState('javascript.0.pub1', 42);

            const msg = await remote.waitForMessage('out/javascript/0/pub1');
            assert.strictEqual(msg.payload, '42');
        });

        it('replaces "#", "+", "/" and whitespace of the id in the derived topic', async () => {
            const id = 'shelly.0.SHSW-1#B96701#1.Relay 0.Switch';
            const remote = await connectClient('out/#');
            const adapter = await startAdapter({}, { [id]: stateObject('boolean', { publish: true }) });

            adapter.testSetState(id, true);

            const msg = await remote.waitForMessage('out/shelly/0/SHSW-1_B96701_1/Relay_0/Switch');
            assert.strictEqual(msg.payload, 'true');
        });

        it('publishes the whole state as JSON with "as object"', async () => {
            const remote = await connectClient('out/#');
            const adapter = await startAdapter(
                {},
                { 'javascript.0.pub2': stateObject('boolean', { publish: true, pubAsObject: true }) },
            );

            adapter.testSetState('javascript.0.pub2', true);

            const msg = await remote.waitForMessage('out/javascript/0/pub2');
            const state = JSON.parse(msg.payload);
            assert.strictEqual(state.val, true);
            assert.strictEqual(state.ack, false);
            assert.strictEqual(state.from, 'system.adapter.javascript.0');
        });

        it('uses the configured topic and retain', async () => {
            const remote = await connectClient('out/house/light');
            const adapter = await startAdapter(
                {},
                { 'javascript.0.pub3': stateObject('string', { publish: true, topic: 'house/light', retain: true }) },
            );

            adapter.testSetState('javascript.0.pub3', 'on');
            await remote.waitForMessage('out/house/light');

            const late = await connectClient('out/house/light');
            const retained = await late.waitForMessage('out/house/light');
            assert.strictEqual(retained.payload, 'on');
            assert.strictEqual(retained.retain, true);
        });

        it('publishes only changed values with "changes only"', async () => {
            const remote = await connectClient('out/#');
            const adapter = await startAdapter(
                {},
                { 'javascript.0.pub4': stateObject('number', { publish: true, pubChangesOnly: true }) },
            );

            adapter.testSetState('javascript.0.pub4', 1);
            await remote.waitForMessage('out/javascript/0/pub4', m => m.payload === '1');
            await sleep(5);
            adapter.testSetState('javascript.0.pub4', 1);
            await sleep(5);
            adapter.testSetState('javascript.0.pub4', 2);
            await remote.waitForMessage('out/javascript/0/pub4', m => m.payload === '2');

            assert.deepStrictEqual(
                remote.messagesOn('out/javascript/0/pub4').map(m => m.payload),
                ['1', '2'],
            );
        });

        it('does not publish values written by the adapter itself', async () => {
            const remote = await connectClient('out/#');
            const adapter = await startAdapter({}, { 'javascript.0.pub5': stateObject('number', { publish: true }) });

            adapter.testSetState('javascript.0.pub5', 5, { from: `system.adapter.${NS}` });
            adapter.testSetState('javascript.0.pub5', 6);
            await remote.waitForMessage('out/javascript/0/pub5', m => m.payload === '6');

            assert.deepStrictEqual(
                remote.messagesOn('out/javascript/0/pub5').map(m => m.payload),
                ['6'],
            );
        });

        it('publishes an empty payload when the state is deleted', async () => {
            const remote = await connectClient('out/#');
            const adapter = await startAdapter({}, { 'javascript.0.pub6': stateObject('number', { publish: true }) });

            adapter.testSetState('javascript.0.pub6', 1);
            await remote.waitForMessage('out/javascript/0/pub6', m => m.payload === '1');
            adapter.testDeleteState('javascript.0.pub6');

            await remote.waitForMessage('out/javascript/0/pub6', m => m.payload === '');
        });

        it('clears the retained message when a state published with retain is deleted', async () => {
            const id = 'javascript.0.pub7';
            const remote = await connectClient('out/javascript/0/pub7');
            const adapter = await startAdapter({}, { [id]: stateObject('string', { publish: true, retain: true }) });

            adapter.testSetState(id, 'on');
            await remote.waitForMessage('out/javascript/0/pub7', m => m.payload === 'on');
            adapter.testDeleteState(id);
            await remote.waitForMessage('out/javascript/0/pub7', m => m.payload === '');

            const late = await connectClient('out/javascript/0/pub7');
            await sleep(300);
            assert.deepStrictEqual(late.messagesOn('out/javascript/0/pub7'), [], 'no retained message may be left');
        });

        it('publishes the current value once when an object is enabled at runtime', async () => {
            const remote = await connectClient('out/#');
            const adapter = await startAdapter();
            adapter.testSetState('javascript.0.late', 7);

            adapter.testSetObject('javascript.0.late', stateObject('number', { publish: true }));

            const msg = await remote.waitForMessage('out/javascript/0/late');
            assert.strictEqual(msg.payload, '7');
        });
    });

    describe('subscribe (broker -> ioBroker)', () => {
        it('converts received values to the type of the object and sets ack', async () => {
            const cases = [
                ['number', '12,5', 12.5],
                ['number', 'true', 1],
                ['number', 'abc', 0],
                ['boolean', '1', true],
                ['boolean', 'false', false],
                ['boolean', 'yes', true],
                ['string', 'hello', 'hello'],
                ['mixed', '42', '42'],
                ['number', 'null', null],
            ];
            const objects = {};
            cases.forEach(([type], i) => (objects[`javascript.0.conv${i}`] = stateObject(type, { subscribe: true })));
            const remote = await connectClient();
            const adapter = await startAdapter({}, objects);

            for (let i = 0; i < cases.length; i++) {
                await remote.publish(`in/javascript/0/conv${i}`, cases[i][1]);
            }

            for (let i = 0; i < cases.length; i++) {
                const [type, payload, expected] = cases[i];
                const state = await waitFor(() => adapter.states[`javascript.0.conv${i}`], `state conv${i}`);
                assert.strictEqual(state.val, expected, `${type} "${payload}"`);
                assert.strictEqual(state.ack, true);
            }
        });

        it('sets ack=false when "ack" is disabled', async () => {
            const remote = await connectClient();
            const adapter = await startAdapter(
                {},
                { 'javascript.0.sub1': stateObject('number', { subscribe: true, setAck: false }) },
            );

            await remote.publish('in/javascript/0/sub1', '3');

            const state = await waitFor(() => adapter.states['javascript.0.sub1'], 'state');
            assert.strictEqual(state.val, 3);
            assert.strictEqual(state.ack, false);
        });

        it('uses the configured topic', async () => {
            const remote = await connectClient();
            const adapter = await startAdapter(
                {},
                { 'javascript.0.sub2': stateObject('string', { subscribe: true, topic: 'my/explicit/topic' }) },
            );

            await remote.publish('in/my/explicit/topic', 'x');

            const state = await waitFor(() => adapter.states['javascript.0.sub2'], 'state');
            assert.strictEqual(state.val, 'x');
        });

        it('writes a received value to an id with "#" in it instead of creating a new state', async () => {
            const id = 'shelly.0.SHSW-1#B96701#1.Relay0.Switch';
            const remote = await connectClient();
            const adapter = await startAdapter({}, { [id]: stateObject('boolean', { subscribe: true }) });

            await remote.publish('in/shelly/0/SHSW-1_B96701_1/Relay0/Switch', 'true');

            const state = await waitFor(() => adapter.states[id], 'state');
            assert.strictEqual(state.val, true);
            assert.deepStrictEqual(
                Object.keys(adapter.objects).filter(key => key.startsWith(`${NS}.`)),
                [],
                'no state may be created in the own namespace',
            );
        });

        it('warns when two ids derive to the same topic', async () => {
            const adapter = await startAdapter(
                {},
                {
                    'javascript.0.a#b': stateObject('string', { subscribe: true }),
                    'javascript.0.a+b': stateObject('string', { subscribe: true }),
                },
            );

            assert.ok(
                hasLog(adapter, 'warn', 'topic "javascript/0/a_b" is used by javascript.0.a#b and javascript.0.a+b'),
                'collision warning expected',
            );
        });

        it('writes only changed values with "changes only"', async () => {
            const id = 'javascript.0.sub3';
            const remote = await connectClient();
            const adapter = await startAdapter(
                {},
                { [id]: stateObject('number', { subscribe: true, subChangesOnly: true }) },
            );
            adapter.states[id] = { val: 5, ack: true, ts: 1000, lc: 1000, from: 'system.adapter.javascript.0' };

            await remote.publish('in/javascript/0/sub3', '5');
            await waitFor(() => hasLog(adapter, 'debug', 'value did not change'), 'unchanged value skipped');
            assert.strictEqual(adapter.states[id].ts, 1000, 'the unchanged value must not be written');

            await remote.publish('in/javascript/0/sub3', '6');
            await waitFor(() => adapter.states[id].val === 6, 'changed value written');
        });

        it('does not write back an unchanged value it publishes to the same topic (loop protection)', async () => {
            const id = 'javascript.0.loop';
            const adapter = await startAdapter(
                { inbox: 'iob', outbox: 'iob' },
                { [id]: stateObject('number', { publish: true, subscribe: true }) },
            );

            // the adapter publishes the value and receives its own message
            adapter.testSetState(id, 3);

            await waitFor(
                () => hasLog(adapter, 'debug', 'value did not change (loop protection)'),
                'loop protection',
            );
            assert.strictEqual(adapter.states[id].from, 'system.adapter.javascript.0');
            assert.strictEqual(adapter.states[id].ack, false);
        });

        it('stops writing received values after syncing was disabled', async () => {
            const id = 'javascript.0.sub4';
            const remote = await connectClient();
            const adapter = await startAdapter({}, { [id]: stateObject('string', { subscribe: true }) });
            await remote.publish('in/javascript/0/sub4', 'first');
            await waitFor(() => adapter.states[id]?.val === 'first', 'first value');

            adapter.testSetObject(id, stateObject('string', { subscribe: true, enabled: false }));
            await waitFor(() => hasLog(adapter, 'debug', 'unsubscribed from javascript/0/sub4'), 'unsubscribed');

            await remote.publish('in/javascript/0/sub4', 'second');
            await sleep(300);
            assert.strictEqual(adapter.states[id].val, 'first');
        });

        describe('as object', () => {
            it('writes a received JSON state and sets ack', async () => {
                const id = 'javascript.0.obj1';
                const remote = await connectClient();
                const adapter = await startAdapter(
                    {},
                    { [id]: stateObject('number', { subscribe: true, subAsObject: true }) },
                );

                await remote.publish(
                    'in/javascript/0/obj1',
                    JSON.stringify({ val: 10, ack: false, from: 'system.adapter.other.0' }),
                );

                const state = await waitFor(() => adapter.states[id], 'state');
                assert.strictEqual(state.val, 10);
                assert.strictEqual(state.ack, true, '"ack" is enabled by default');
                assert.strictEqual(state.from, `system.adapter.${NS}`, '"from" of the message is removed');
            });

            it('ignores a state that is not newer than the current one', async () => {
                const id = 'javascript.0.obj2';
                const remote = await connectClient();
                const adapter = await startAdapter(
                    {},
                    { [id]: stateObject('number', { subscribe: true, subAsObject: true }) },
                );
                const now = Date.now();
                adapter.states[id] = { val: 1, ack: true, ts: now, lc: now, from: 'system.adapter.javascript.0' };

                await remote.publish('in/javascript/0/obj2', JSON.stringify({ val: 2, ts: now - 1000 }));

                await waitFor(() => hasLog(adapter, 'debug', 'object ts not newer'), 'older state ignored');
                assert.strictEqual(adapter.states[id].val, 1);
            });

            it('skips an unchanged value and writes a changed one with "changes only"', async () => {
                const id = 'javascript.0.obj3';
                const remote = await connectClient();
                const adapter = await startAdapter(
                    {},
                    { [id]: stateObject('number', { subscribe: true, subAsObject: true, subChangesOnly: true }) },
                );
                adapter.states[id] = { val: 5, ack: true, ts: 1000, lc: 1000, from: 'system.adapter.javascript.0' };

                await remote.publish('in/javascript/0/obj3', JSON.stringify({ val: 5 }));
                await waitFor(() => hasLog(adapter, 'debug', 'object value did not change: '), 'unchanged value skipped');
                assert.strictEqual(adapter.states[id].ts, 1000, 'the unchanged value must not be written');

                await remote.publish('in/javascript/0/obj3', JSON.stringify({ val: 6 }));
                await waitFor(() => adapter.states[id].val === 6, 'changed value written');
            });

            it('writes the value when the state does not exist yet', async () => {
                const id = 'javascript.0.obj4';
                const remote = await connectClient();
                const adapter = await startAdapter(
                    {},
                    { [id]: stateObject('number', { subscribe: true, subAsObject: true, subChangesOnly: true }) },
                );

                await remote.publish('in/javascript/0/obj4', JSON.stringify({ val: 1 }));

                const state = await waitFor(() => adapter.states[id], 'state');
                assert.strictEqual(state.val, 1);
            });

            it('warns about invalid JSON and about a state without val', async () => {
                const remote = await connectClient();
                const adapter = await startAdapter(
                    {},
                    { 'javascript.0.obj5': stateObject('number', { subscribe: true, subAsObject: true }) },
                );

                await remote.publish('in/javascript/0/obj5', 'no json');
                await remote.publish('in/javascript/0/obj5', JSON.stringify({ ack: true }));

                await waitFor(() => hasLog(adapter, 'warn', 'could not parse message as object: no json'), 'parse warning');
                await waitFor(() => hasLog(adapter, 'warn', 'no value in object'), 'no value warning');
                assert.strictEqual(adapter.states['javascript.0.obj5'], undefined);
            });
        });
    });

    describe('protocol version', () => {
        /**
         * Starts a broker that - like mosquitto - accepts protocol level 3 (MQTT 3.1) only with the protocol name "MQIsdp"
         *
         * @param {{ protocolId: string, protocolVersion: number }[]} packets receives the CONNECT packets
         */
        async function startStrictBroker(packets) {
            const strict = await TestBroker.start();
            strict.aedes.preConnect = (client, packet, callback) => {
                packets.push({ protocolId: packet.protocolId, protocolVersion: packet.protocolVersion });
                if (packet.protocolVersion === 3 && packet.protocolId !== 'MQIsdp') {
                    const err = new Error('unacceptable protocol version');
                    err.returnCode = 1;
                    callback(err, false);
                    return;
                }
                callback(null, true);
            };
            return strict;
        }

        for (const [mqttVersion, protocolId] of [
            [3, 'MQIsdp'],
            [4, 'MQTT'],
        ]) {
            it(`connects with MQTT version ${mqttVersion} using the protocol name "${protocolId}" (#169)`, async () => {
                const packets = [];
                const strict = await startStrictBroker(packets);
                try {
                    const adapter = await startAdapter({ mqttVersion }, {}, strict);
                    assert.deepStrictEqual(packets[0], { protocolId, protocolVersion: mqttVersion });
                    await adapter.testUnload();
                } finally {
                    await strict.stop();
                }
            });
        }
    });

    describe('credentials and client ID (#200)', () => {
        const cases = [
            { name: '"%" in the password', username: 'user', password: 'pa%ss 100%' },
            { name: '":" in the password', username: 'user', password: 'p:ss:word' },
            { name: '"@", "#", "/" and "?" in the password', username: 'user', password: 'p@ss#w/o?rd' },
            { name: '"@" and ":" in the user name', username: 'us@er:name', password: 'secret' },
            { name: '"#", "&" and "%" in the client ID', username: 'user', password: 'secret', clientId: 'client#1&x=%' },
        ];

        for (const c of cases) {
            it(`passes ${c.name} unchanged to the broker`, async () => {
                const authBroker = await TestBroker.start();
                const connects = [];
                authBroker.aedes.authenticate = (client, username, password, callback) => {
                    connects.push({ clientId: client.id, username, password: password?.toString() });
                    callback(null, username === c.username && password?.toString() === c.password);
                };
                try {
                    const adapter = await startAdapter(
                        { username: c.username, password: c.password, ...(c.clientId ? { clientId: c.clientId } : {}) },
                        {},
                        authBroker,
                    );
                    assert.deepStrictEqual(connects[0], {
                        clientId: adapter.config.clientId,
                        username: c.username,
                        password: c.password,
                    });
                    assert.ok(!adapter.logs.some(l => l.message.includes(c.password)), 'the password must not be logged');
                    await adapter.testUnload();
                } finally {
                    await authBroker.stop();
                }
            });
        }
    });

    describe('credential storage of the admin', () => {
        const CRED = 'system.credentials.broker';

        /**
         * @param {Record<string, unknown>} values
         * @param {string} [type]
         */
        function credentialObject(values, type = 'login') {
            return {
                type: 'config',
                common: { name: 'broker' },
                native: { type, version: 1, encryptedFields: ['password'], ...values },
            };
        }

        /** A broker that accepts only "cred-user" / "cred-pass" and records all logins */
        async function startAuthBroker() {
            const authBroker = await TestBroker.start();
            authBroker.connects = [];
            authBroker.aedes.authenticate = (client, username, password, callback) => {
                authBroker.connects.push({ username, password: password?.toString() });
                callback(null, username === 'cred-user' && password?.toString() === 'cred-pass');
            };
            return authBroker;
        }

        it('uses login and password of the credential instead of the instance fields', async () => {
            const authBroker = await startAuthBroker();
            try {
                const adapter = await startAdapter(
                    { credentialId: CRED, username: 'old-user', password: 'old-pass' },
                    { [CRED]: credentialObject({ login: 'cred-user', password: 'enc:cred-pass' }) },
                    authBroker,
                );
                assert.deepStrictEqual(authBroker.connects, [{ username: 'cred-user', password: 'cred-pass' }]);
                assert.ok(!adapter.logs.some(l => l.message.includes('cred-pass')), 'the password must not be logged');
                await adapter.testUnload();
            } finally {
                await authBroker.stop();
            }
        });

        it('restarts when the credential is changed or deleted', async () => {
            const authBroker = await startAuthBroker();
            try {
                const adapter = await startAdapter(
                    { credentialId: CRED },
                    { [CRED]: credentialObject({ login: 'cred-user', password: 'enc:cred-pass' }) },
                    authBroker,
                );
                adapter.testSetObject(CRED, credentialObject({ login: 'cred-user', password: 'enc:new' }));
                await waitFor(() => adapter.testRestarts === 1, 'restart after a change');
                adapter.testDeleteObject(CRED);
                await waitFor(() => adapter.testRestarts === 2, 'restart after deleting');
                assert.ok(hasLog(adapter, 'info', `The credential "${CRED}" was deleted - restarting`));
                await adapter.testUnload();
            } finally {
                await authBroker.stop();
            }
        });

        it('does not connect with the instance fields when the credential does not exist', async () => {
            const authBroker = await startAuthBroker();
            try {
                const adapter = createAdapter({
                    config: { host: '127.0.0.1', port: authBroker.port, credentialId: CRED, username: 'u', password: 'p' },
                });
                adapters.push(adapter);
                adapter.emit('ready');
                await waitFor(() => adapter.objectsSubscribed, 'object subscription');
                await waitFor(() => hasLog(adapter, 'error', `Cannot read the credential "${CRED}": `), 'error');
                await sleep(300);
                assert.deepStrictEqual(authBroker.connects, []);
                assert.ok(!hasLog(adapter, 'error', '..'), 'no double dot in the error');
            } finally {
                await authBroker.stop();
            }
        });

        it('restarts when a credential which is missing at the start is created', async () => {
            const adapter = createAdapter({ config: { host: '', credentialId: CRED } });
            adapters.push(adapter);
            adapter.emit('ready');
            await waitFor(() => hasLog(adapter, 'error', `Cannot read the credential "${CRED}": `), 'error');
            adapter.testSetObject(CRED, credentialObject({ login: 'cred-user', password: 'enc:cred-pass' }));
            await waitFor(() => adapter.testRestarts === 1, 'restart after creating the credential');
            assert.ok(hasLog(adapter, 'info', `The credential "${CRED}" was changed - restarting`));
        });

        it('does not connect and stops watching when unloaded while the credential is read', async () => {
            const authBroker = await startAuthBroker();
            try {
                const adapter = createAdapter({
                    config: { host: '127.0.0.1', port: authBroker.port, credentialId: CRED },
                });
                adapters.push(adapter);
                adapter.objects[CRED] = {
                    ...credentialObject({ login: 'cred-user', password: 'enc:cred-pass' }),
                    _id: CRED,
                };
                let open = () => {};
                const gate = new Promise(resolve => (open = resolve));
                const getForeignObjectAsync = adapter.getForeignObjectAsync.bind(adapter);
                adapter.getForeignObjectAsync = async id => {
                    if (id === CRED) {
                        await gate;
                    }
                    return getForeignObjectAsync(id);
                };
                const unsubscribed = [];
                adapter.unsubscribeForeignObjectsAsync = async id => {
                    unsubscribed.push(id);
                };
                adapter.emit('ready');
                await waitFor(() => adapter.objectsSubscribed, 'credential subscription');
                assert.ok(await adapter.testUnload());
                open();
                await sleep(300);
                assert.deepStrictEqual(unsubscribed, [CRED]);
                assert.deepStrictEqual(authBroker.connects, []);
            } finally {
                await authBroker.stop();
            }
        });

        it('stops a credential subscription which ends after unload', async () => {
            const adapter = createAdapter({ config: { host: '', credentialId: CRED } });
            adapters.push(adapter);
            let open = () => {};
            const gate = new Promise(resolve => (open = resolve));
            const subscribe = adapter.subscribeForeignObjectsAsync.bind(adapter);
            adapter.subscribeForeignObjectsAsync = async id => {
                if (id === CRED) {
                    await gate;
                }
                return subscribe(id);
            };
            const unsubscribed = [];
            adapter.unsubscribeForeignObjectsAsync = async id => {
                unsubscribed.push(id);
            };
            adapter.emit('ready');
            assert.ok(await adapter.testUnload());
            open();
            await sleep(100);
            assert.deepStrictEqual(unsubscribed, [CRED]);
            // the credential is missing - after the unload it is not read anymore, so no error is logged
            assert.ok(!hasLog(adapter, 'error', 'Cannot read the credential'), 'no error after unload');
        });

        it('warns when the credential cannot be watched and still uses it', async () => {
            const authBroker = await startAuthBroker();
            try {
                const adapter = createAdapter({
                    config: { host: '127.0.0.1', port: authBroker.port, credentialId: CRED },
                });
                adapters.push(adapter);
                adapter.objects[CRED] = {
                    ...credentialObject({ login: 'cred-user', password: 'enc:cred-pass' }),
                    _id: CRED,
                };
                const subscribe = adapter.subscribeForeignObjectsAsync.bind(adapter);
                adapter.subscribeForeignObjectsAsync = async id => {
                    if (id === CRED) {
                        throw new Error('no connection');
                    }
                    return subscribe(id);
                };
                adapter.emit('ready');
                await waitFor(() => authBroker.connects.length === 1, 'login with the credential');
                assert.deepStrictEqual(authBroker.connects, [{ username: 'cred-user', password: 'cred-pass' }]);
                assert.ok(
                    hasLog(
                        adapter,
                        'warn',
                        `Cannot watch the credential "${CRED}", a change may not restart the instance: no connection`,
                    ),
                );
                await adapter.testUnload();
            } finally {
                await authBroker.stop();
            }
        });

        it('does not connect when the credential is a key without login and password', async () => {
            const authBroker = await startAuthBroker();
            try {
                const adapter = createAdapter({
                    config: { host: '127.0.0.1', port: authBroker.port, credentialId: CRED },
                });
                adapter.objects[CRED] = { ...credentialObject({ key: 'enc:abc' }, 'key'), _id: CRED };
                adapters.push(adapter);
                adapter.emit('ready');
                await waitFor(() => hasLog(adapter, 'error', 'has no login and password'), 'error');
                await sleep(300);
                assert.deepStrictEqual(authBroker.connects, []);
            } finally {
                await authBroker.stop();
            }
        });
    });

    describe('object changes, e.g. extendObject (#467)', () => {
        /** waits until the adapter processed the object change (the start logs "enabled syncing" once) */
        function waitForObjectChange(adapter, id, count = 2) {
            return waitFor(() => countLogs(adapter, 'debug', `enabled syncing of ${id} `) >= count, `object change of ${id}`);
        }

        it('does not publish the value again when a publish-only object is changed', async () => {
            const id = 'lorawan.1.dev.uplink.Battery';
            const remote = await connectClient('out/#');
            const adapter = await startAdapter({}, { [id]: stateObject('number', { publish: true }) });
            adapter.states[id] = { val: 80, ack: true, ts: 1000, lc: 1000, from: 'system.adapter.lorawan.1' };

            adapter.testSetObject(id, { ...stateObject('number', { publish: true }), native: { changed: true } });
            await waitForObjectChange(adapter, id);
            await sleep(300);

            assert.deepStrictEqual(remote.messagesOn('out/lorawan/1/dev/uplink/Battery'), []);
            assert.ok(!hasLog(adapter, 'debug', `publish ${id} once`));
        });

        it('keeps a command when the state that publishes the device value on the same topic is changed', async () => {
            const topic = 'Thermostat/TargetTemperature';
            const uplink = 'lorawan.1.dev.uplink.TargetTemperature';
            const downlink = 'lorawan.1.dev.downlink.TargetTemperature';
            const remote = await connectClient(`out/${topic}`);
            const adapter = await startAdapter(
                { inbox: 'iob', outbox: 'iob' },
                {
                    [downlink]: stateObject('number', { publish: true, subscribe: true, retain: true, setAck: false, topic }),
                    [uplink]: stateObject('number', { publish: true, retain: true, topic }),
                },
            );
            adapter.states[uplink] = { val: 20, ack: true, ts: 1000, lc: 1000, from: 'system.adapter.lorawan.1' };
            const commands = await connectClient(`iob/${topic}`);

            adapter.testSetState(downlink, 19, { from: 'system.adapter.admin.0' });
            await commands.waitForMessage(`iob/${topic}`, m => m.payload === '19');

            // lorawan calls extendObject() on the uplink state, the MQTT settings do not change
            adapter.testSetObject(uplink, { ...stateObject('number', { publish: true, retain: true, topic }), native: { changed: true } });
            await waitForObjectChange(adapter, uplink);
            await sleep(300);

            assert.ok(!commands.messagesOn(`iob/${topic}`).some(m => m.payload === '20'), 'the old value must not be published');
            assert.strictEqual(adapter.states[downlink].val, 19, 'the command must not be overwritten');
            assert.deepStrictEqual(remote.messagesOn(`out/${topic}`), []);
        });

        it('publishes the current value once when publishing is switched on and not again on the next change', async () => {
            const id = 'javascript.0.switchedOn';
            const remote = await connectClient('out/#');
            const adapter = await startAdapter({}, { [id]: stateObject('number', { subscribe: true }) });
            adapter.states[id] = { val: 7, ack: true, ts: 1000, lc: 1000, from: 'system.adapter.javascript.0' };

            adapter.testSetObject(id, stateObject('number', { subscribe: true, publish: true }));
            await remote.waitForMessage('out/javascript/0/switchedOn', m => m.payload === '7');

            adapter.testSetObject(id, { ...stateObject('number', { subscribe: true, publish: true }), native: { changed: true } });
            await waitForObjectChange(adapter, id, 3);
            await sleep(300);
            assert.strictEqual(remote.messagesOn('out/javascript/0/switchedOn').length, 1);
        });

        it('publishes the current value on the new topic when the topic is changed', async () => {
            const id = 'javascript.0.moved';
            const remote = await connectClient('out/#');
            const adapter = await startAdapter({}, { [id]: stateObject('number', { publish: true, topic: 'place/one' }) });
            adapter.states[id] = { val: 5, ack: true, ts: 1000, lc: 1000, from: 'system.adapter.javascript.0' };

            adapter.testSetObject(id, stateObject('number', { publish: true, topic: 'place/two' }));

            const msg = await remote.waitForMessage('out/place/two');
            assert.strictEqual(msg.payload, '5');
        });

        it('does not publish an unchanged value with "changes only" after the object was changed', async () => {
            const id = 'javascript.0.changesOnly';
            const remote = await connectClient('out/#');
            const adapter = await startAdapter({}, { [id]: stateObject('number', { publish: true, pubChangesOnly: true }) });

            adapter.testSetState(id, 1);
            await remote.waitForMessage('out/javascript/0/changesOnly', m => m.payload === '1');

            adapter.testSetObject(id, { ...stateObject('number', { publish: true, pubChangesOnly: true }), native: { changed: true } });
            await waitForObjectChange(adapter, id);
            await sleep(5);
            adapter.testSetState(id, 1);
            await sleep(5);
            adapter.testSetState(id, 2);
            await remote.waitForMessage('out/javascript/0/changesOnly', m => m.payload === '2');

            assert.deepStrictEqual(
                remote.messagesOn('out/javascript/0/changesOnly').map(m => m.payload),
                ['1', '2'],
            );
        });
    });

    describe('topic changes and duplicate topics (#418)', () => {
        const REAL = 'javascript.0.Strom.totalPower';
        const COPY = `${NS}.javascript.0.Strom.totalPower`;

        it('does not let a leftover object of the own namespace take the topic of a real state on start', async () => {
            const remote = await connectClient();
            // the object view delivers the objects sorted by id: javascript.0... before mqtt-client.0...
            const adapter = await startAdapter(
                {},
                {
                    [REAL]: stateObject('number', { subscribe: true, topic: 'Smartmeter/total' }),
                    [COPY]: stateObject('mixed', { subscribe: true, topic: 'Smartmeter/total' }),
                },
            );

            await remote.publish('in/Smartmeter/total', '686');

            await waitFor(() => adapter.states[REAL], 'real state written');
            assert.strictEqual(adapter.states[REAL].val, 686);
            assert.strictEqual(adapter.states[COPY], undefined, 'the leftover copy must not receive the value');
            assert.ok(hasLog(adapter, 'warn', `only ${REAL} will receive messages`), 'duplicate topic warning expected');
        });

        it('lets a state of another adapter take the topic from an object of the own namespace', async () => {
            const zwave = 'zwave.0.power';
            const remote = await connectClient();
            const adapter = await startAdapter(
                {},
                {
                    [`${NS}.zwave.0.power`]: stateObject('mixed', { subscribe: true, topic: 'meter/power' }),
                    [zwave]: stateObject('number', { subscribe: true, topic: 'meter/power' }),
                },
            );

            await remote.publish('in/meter/power', '12');

            await waitFor(() => adapter.states[zwave], 'state of the other adapter written');
            assert.strictEqual(adapter.states[`${NS}.zwave.0.power`], undefined);
        });

        it('forgets the old topic when the topic of a state is changed', async () => {
            const remote = await connectClient();
            const adapter = await startAdapter({}, { [REAL]: stateObject('number', { subscribe: true, topic: 'old/topic' }) });

            adapter.testSetObject(REAL, stateObject('number', { subscribe: true, topic: 'new/topic' }));
            await waitFor(() => hasLog(adapter, 'debug', 'subscribed to {"new/topic":0}'), 'new topic subscribed');
            await waitFor(() => hasLog(adapter, 'debug', 'unsubscribed from old/topic'), 'old topic unsubscribed');

            await remote.publish('in/old/topic', '1');
            await sleep(300);
            assert.strictEqual(adapter.states[REAL], undefined, 'a message on the old topic must not be written');

            await remote.publish('in/new/topic', '2');
            await waitFor(() => adapter.states[REAL]?.val === 2, 'message on the new topic written');
        });

        for (const action of ['deleted', 'disabled']) {
            it(`does not create a copy of a state for its old topic after it was ${action}`, async () => {
                const remote = await connectClient();
                // "old/#" keeps receiving the old topic, so the message reaches the adapter in any case
                const adapter = await startAdapter(
                    { subscriptions: 'old/#' },
                    { [REAL]: stateObject('number', { subscribe: true, topic: 'old/topic' }) },
                );
                adapter.testSetObject(REAL, stateObject('number', { subscribe: true, topic: 'new/topic' }));
                await waitFor(() => hasLog(adapter, 'debug', 'subscribed to {"new/topic":0}'), 'new topic subscribed');

                if (action === 'deleted') {
                    adapter.testDeleteObject(REAL);
                } else {
                    adapter.testSetObject(REAL, stateObject('number', { subscribe: true, topic: 'new/topic', enabled: false }));
                }
                await waitFor(() => hasLog(adapter, 'debug', `disabled syncing of ${REAL}`), action);

                await remote.publish('in/old/topic', '42');
                await waitFor(() => adapter.objects[`${NS}.old.topic`], 'state for the unknown topic');

                assert.deepStrictEqual(
                    Object.keys(adapter.objects).filter(id => id.startsWith(`${NS}.javascript`)),
                    [],
                    'no copy of the state may be created',
                );
            });
        }

        it('keeps the topic of a state when another state with the same topic is disabled', async () => {
            const remote = await connectClient();
            const adapter = await startAdapter(
                {},
                {
                    'javascript.0.a': stateObject('number', { subscribe: true, topic: 'shared/topic' }),
                    'javascript.0.b': stateObject('number', { subscribe: true, topic: 'shared/topic' }),
                },
            );

            adapter.testSetObject('javascript.0.a', stateObject('number', { subscribe: true, topic: 'shared/topic', enabled: false }));
            await waitFor(() => hasLog(adapter, 'debug', 'disabled syncing of javascript.0.a'), 'disabled');

            await remote.publish('in/shared/topic', '5');
            await waitFor(() => adapter.states['javascript.0.b']?.val === 5, 'the other state still receives the topic');
        });
    });

    describe('split JSON into states (#322)', () => {
        const Z2M = { subscriptions: 'zigbee2mqtt/#', splitJsonTopics: 'zigbee2mqtt/+' };
        const base = `${NS}.zigbee2mqtt.sensor`;

        it('creates a channel with one typed state per value', async () => {
            const remote = await connectClient();
            const adapter = await startAdapter(Z2M);

            await remote.publish(
                'in/zigbee2mqtt/sensor',
                JSON.stringify({
                    battery: 100,
                    occupancy: false,
                    action: 'on',
                    last_seen: null,
                    color: { x: 0.3 },
                    groups: [1, 2],
                    'a.b c': 1,
                }),
            );

            await waitFor(() => adapter.states[`${base}.a_b_c`], 'last state');
            assert.strictEqual(adapter.objects[base].type, 'channel');
            assert.strictEqual(adapter.objects[base].native.topic, 'zigbee2mqtt/sensor');
            assert.strictEqual(adapter.objects[base].common.custom, undefined, 'split topics have no custom settings');
            assert.strictEqual(adapter.objects[`${base}.color`].type, 'channel');

            const expected = {
                battery: [100, 'number', 'value'],
                occupancy: [false, 'boolean', 'state'],
                action: ['on', 'string', 'text'],
                last_seen: [null, 'mixed', 'state'],
                'color.x': [0.3, 'number', 'value'],
                groups: ['[1,2]', 'string', 'json'],
                a_b_c: [1, 'number', 'value'],
            };
            for (const [key, [val, type, role]] of Object.entries(expected)) {
                const obj = adapter.objects[`${base}.${key}`];
                assert.strictEqual(obj.type, 'state', key);
                assert.strictEqual(obj.common.type, type, key);
                assert.strictEqual(obj.common.role, role, key);
                assert.strictEqual(obj.common.write, true, key);
                assert.strictEqual(adapter.states[`${base}.${key}`].val, val, key);
                assert.strictEqual(adapter.states[`${base}.${key}`].ack, true, key);
            }
            assert.deepStrictEqual(adapter.objects[`${base}.color.x`].native, {
                topic: 'zigbee2mqtt/sensor',
                jsonPath: ['color', 'x'],
            });
            assert.deepStrictEqual(adapter.objects[`${base}.a_b_c`].native.jsonPath, ['a.b c']);
        });

        it('updates values, adds new keys and keeps missing keys', async () => {
            const remote = await connectClient();
            const adapter = await startAdapter(Z2M);

            await remote.publish('in/zigbee2mqtt/sensor', JSON.stringify({ battery: 100, linkquality: 10 }));
            await waitFor(() => adapter.states[`${base}.linkquality`], 'first message');
            await remote.publish('in/zigbee2mqtt/sensor', JSON.stringify({ battery: 90, voltage: 3000 }));
            await waitFor(() => adapter.states[`${base}.voltage`], 'second message');

            assert.strictEqual(adapter.states[`${base}.battery`].val, 90);
            assert.strictEqual(adapter.states[`${base}.linkquality`].val, 10);
            assert.strictEqual(adapter.states[`${base}.voltage`].val, 3000);
        });

        it('handles topics without a matching filter, arrays and text as before', async () => {
            const remote = await connectClient();
            const adapter = await startAdapter(Z2M);

            await remote.publish('in/zigbee2mqtt/sensor/availability', JSON.stringify({ state: 'online' }));
            await remote.publish('in/zigbee2mqtt/list', '[1,2]');
            await remote.publish('in/zigbee2mqtt/text', 'online');

            for (const id of [`${base}.availability`, `${NS}.zigbee2mqtt.list`, `${NS}.zigbee2mqtt.text`]) {
                const obj = await waitFor(() => adapter.objects[id], id);
                assert.strictEqual(obj.type, 'state', id);
                assert.strictEqual(obj.common.custom[NS].subscribe, true, id);
            }
            assert.strictEqual(adapter.objects[base], undefined, 'no channel may be created');
        });

        it('sends a value written in ioBroker as JSON to <topic>/set', async () => {
            const remote = await connectClient('out/zigbee2mqtt/#');
            const adapter = await startAdapter(Z2M);
            await remote.publish('in/zigbee2mqtt/sensor', JSON.stringify({ state: 'OFF', color: { x: 0.3 }, groups: [1] }));
            await waitFor(() => adapter.states[`${base}.groups`], 'states');

            adapter.testSetState(`${base}.color.x`, 0.5);
            const msg = await remote.waitForMessage('out/zigbee2mqtt/sensor/set');
            assert.deepStrictEqual(JSON.parse(msg.payload), { color: { x: 0.5 } });

            adapter.testSetState(`${base}.groups`, '[3,4]');
            await remote.waitForMessage('out/zigbee2mqtt/sensor/set', m => m.payload.includes('groups'));
            assert.deepStrictEqual(
                remote.messagesOn('out/zigbee2mqtt/sensor/set').map(m => JSON.parse(m.payload)),
                [{ color: { x: 0.5 } }, { groups: [3, 4] }],
                'JSON text of arrays is sent as array',
            );

            // acknowledged values are no commands
            adapter.testSetState(`${base}.state`, 'ON', { ack: true });
            await sleep(300);
            assert.strictEqual(remote.messagesOn('out/zigbee2mqtt/sensor/set').length, 2);
        });

        it('sends values to <topic>/set after a restart before a message was received', async () => {
            const remote = await connectClient('out/zigbee2mqtt/#');
            const adapter = await startAdapter(Z2M, {
                [base]: { type: 'channel', common: { name: 'sensor' }, native: { topic: 'zigbee2mqtt/sensor' } },
                [`${base}.state`]: {
                    type: 'state',
                    common: { name: 'state', type: 'string', role: 'text', read: true, write: true },
                    native: { topic: 'zigbee2mqtt/sensor', jsonPath: ['state'] },
                },
            });

            adapter.testSetState(`${base}.state`, 'ON');

            const msg = await remote.waitForMessage('out/zigbee2mqtt/sensor/set');
            assert.deepStrictEqual(JSON.parse(msg.payload), { state: 'ON' });
        });
    });

    describe('additional subscriptions', () => {
        it('creates a state for a received unknown topic and writes the following values', async () => {
            const id = `${NS}.sensors.temp`;
            const remote = await connectClient();
            const adapter = await startAdapter({ subscriptions: 'sensors/#' });

            await remote.publish('in/sensors/temp', '21');

            const obj = await waitFor(() => adapter.objects[id], 'created object');
            assert.strictEqual(obj.type, 'state');
            assert.strictEqual(obj.common.type, 'mixed');
            assert.strictEqual(obj.common.role, 'text');
            assert.strictEqual(obj.role, undefined, 'role belongs to common');
            assert.strictEqual(obj.native.topic, 'sensors/temp');
            assert.strictEqual(obj.common.custom[NS].topic, 'sensors/temp');
            assert.strictEqual(obj.common.custom[NS].subscribe, true);

            await waitFor(() => hasLog(adapter, 'debug', `subscribed to {"sensors/temp":0}`), 'object registered');
            // the message that creates the state is not written
            assert.strictEqual(adapter.states[id], undefined);

            await remote.publish('in/sensors/temp', '22');
            const state = await waitFor(() => adapter.states[id], 'state');
            assert.strictEqual(state.val, '22');
            assert.strictEqual(state.ack, true);
        });

        it('creates the state only once for messages received before the object is registered', async () => {
            const remote = await connectClient();
            const adapter = await startAdapter({ subscriptions: 'sensors/#' });

            await Promise.all([
                remote.publish('in/sensors/burst', '1'),
                remote.publish('in/sensors/burst', '2'),
                remote.publish('in/sensors/burst', '3'),
            ]);

            await waitFor(() => adapter.objects[`${NS}.sensors.burst`], 'created object');
            await sleep(300);
            assert.strictEqual(countLogs(adapter, 'debug', 'created and subscribed to new state: sensors.burst'), 1);
        });

        it('creates the state again after it was deleted', async () => {
            const id = `${NS}.sensors.gone`;
            const remote = await connectClient();
            const adapter = await startAdapter({ subscriptions: 'sensors/#' });

            await remote.publish('in/sensors/gone', 'a');
            await waitFor(() => hasLog(adapter, 'debug', `enabled syncing of ${id}`), 'object registered');

            adapter.testDeleteObject(id);
            await waitFor(() => hasLog(adapter, 'debug', `disabled syncing of ${id}`), 'object removed');
            assert.strictEqual(adapter.objects[id], undefined);

            await remote.publish('in/sensors/gone', 'b');

            await waitFor(() => adapter.objects[id], 'object created again');
            assert.strictEqual(countLogs(adapter, 'debug', 'created and subscribed to new state: sensors.gone'), 2);
        });
    });
});
