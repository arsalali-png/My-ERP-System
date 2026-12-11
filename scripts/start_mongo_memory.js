/**
 * Standalone in-memory MongoDB replica-set launcher.
 * Starts a persistent-for-this-process mongodb-memory-server replica set
 * (name 'testset') on 127.0.0.1:50699 - multi-document transactions need a
 * replica set. Prints the connection URI; runs until Ctrl+C / SIGTERM.
 */
const { MongoMemoryReplSet } = require('mongodb-memory-server');

(async () => {
    const replSet = await MongoMemoryReplSet.create({
        replSet: { name: 'testset', count: 1, dbName: 'arsal_erp' },
        instanceOpts: [{ port: 50699 }]
    });

    const uri = replSet.getUri();
    const portMatch = uri.match(/:(\d+)\//);
    const port = portMatch ? portMatch[1] : '62444';
    console.log(`[MONGO-MEMORY] replica set 'testset' listening on 127.0.0.1:${port}`);
    console.log(`MONGO_MEMORY_URI=${uri}`);
    console.log(`[MONGO-MEMORY] suggested app URI: mongodb://127.0.0.1:${port}/arsal_erp?replicaSet=testset`);

    const stop = async () => { try { await replSet.stop(); } catch (e) {} process.exit(0); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    // Keep the process alive.
    setInterval(() => {}, 1 << 30);
})().catch((e) => { console.error('[MONGO-MEMORY] failed to start:', e); process.exit(1); });
