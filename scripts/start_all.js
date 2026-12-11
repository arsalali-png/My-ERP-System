/**
 * Combined launcher: in-memory MongoDB replica set 'testset' (127.0.0.1:50699)
 * + Arsal ERP API/frontend on PORT 4000. Waits for MongoDB readiness before
 * booting the app. Keeps both servers in one process; Ctrl+C stops both.
 */
const { MongoMemoryReplSet } = require('mongodb-memory-server');

(async () => {
    const replSet = await MongoMemoryReplSet.create({
        replSet: { name: 'testset', count: 1, dbName: 'arsal_erp' },
        instanceOpts: [{ port: 50699 }]
    });
    const uri = replSet.getUri();
    const portMatch = uri.match(/:(\d+)\//);
    const port = portMatch ? portMatch[1] : '50699';
    const mongoUri = `mongodb://127.0.0.1:${port}/arsal_erp?replicaSet=testset`;

    console.log(`[MONGO-MEMORY] replica set 'testset' listening on 127.0.0.1:${port}`);
    console.log(`[MONGO-MEMORY] app URI: ${mongoUri}`);

    // wait for replica set readiness
    await new Promise(r => setTimeout(r, 1500));

    process.env.MONGODB_URI = mongoUri;
    if (!process.env.PORT) process.env.PORT = '4000';
    if (!process.env.SEED_DEMO_USERS) process.env.SEED_DEMO_USERS = 'true';

    const { startServer } = require('../server');
    if (typeof startServer === 'function') await startServer();
    else require('../server');   // already booted

    const stop = async () => { try { await replSet.stop(); } catch (e) {} process.exit(0); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
})().catch((e) => { console.error(e); process.exit(1); });
