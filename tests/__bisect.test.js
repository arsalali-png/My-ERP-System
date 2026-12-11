/**
 * Bisection step 6: verify, INSIDE the jest sandbox,
 *   (a) the driver's dynamic `import('os')` runtime adapter resolves,
 *   (b) `makeClientMetadata` builds a metadata doc that contains `driver`,
 *   (c) what a real MongoClient's `options.metadata` promise resolves to.
 */
const { resolveRuntimeAdapters } = require('mongodb/lib/runtime_adapters.js');
const { makeClientMetadata } = require('mongodb/lib/cmap/handshake/client_metadata.js');

test('runtime adapters resolve inside jest', async () => {
    let osShape = null;
    let osError = null;
    try {
        const runtime = resolveRuntimeAdapters({});
        const { os } = await runtime;
        osShape = { isObject: !!os, platform: typeof os?.platform };
    } catch (error) {
        osError = `${error.name}: ${error.message}`;
    }
    console.log('(a) OS ADAPTER =', JSON.stringify(osShape), 'ERROR =', osError);

    let meta = null;
    let metaError = null;
    try {
        const runtime = resolveRuntimeAdapters({});
        meta = await makeClientMetadata([], { runtime });
    } catch (error) {
        metaError = `${error.name}: ${error.message}`;
    }
    console.log('(b) BUILT METADATA =', JSON.stringify(meta), 'ERROR =', metaError);

    // The mongod rejection claims the driver sub-document is missing — if the
    // freshly-built doc HAS it inside jest too, the built-doc theory is dead.
    expect(meta?.driver?.name).toBe('nodejs');
}, 60000);

test('a live MongoClient builds driver-bearing metadata inside jest', async () => {
    jest.setTimeout(90000);
    const { MongoMemoryReplSet } = require('mongodb-memory-server');
    const { MongoClient } = require('mongodb');

    const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    const client = new MongoClient(replSet.getUri(), { directConnection: true });

    // `options.metadata` is internal but stable across 7.x — reach in.
    const internalOptions = client.options;
    console.log('(c) options.runtime isPromise =', typeof internalOptions.runtime?.then === 'function');

    const metadataFromOptions = await internalOptions.metadata;
    console.log('(c) options.metadata =', JSON.stringify(metadataFromOptions));
    expect(metadataFromOptions?.driver?.name).toBe('nodejs');

    try {
        await client.connect();
        await client.close();
    } catch (error) {
        console.log('(c) CONNECT ERROR =', error.name, '|', error.message);
        throw error;
    } finally {
        await replSet.stop();
    }
}, 90000);
