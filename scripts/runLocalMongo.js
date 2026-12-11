/**
 * LOCAL DEV DATABASE (PERSISTENT).
 *
 * Boots a single-node MongoDB REPLICA SET (not standalone) so every
 * multi-document transaction in the ERP (gate-accept + invoice, requisition
 * issue + department log, payroll voucher, CRM close-won) works locally.
 *
 * PERSISTENCE: the data directory <repo>/scripts/.local-mongo-data is ON DISK
 * and is reused on every start. User-created data (companies, departments,
 * gate entries, requisitions, users) survives server restarts and code
 * updates. Nothing here or in the seeding (utils/seed.js) ever deletes or
 * drops collections - seeding is strictly check-then-create.
 *
 * Usage:   node scripts/runLocalMongo.js
 * Prints the full connection URI and writes it to <repo root>/.local-mongo-uri
 * so the API server and the create-admin script can pick it up.
 * The binary is cached at ~/.cache/mongodb-binaries (MONGOMS_VERSION=7.0.14,
 * the same LTS build the test suite recommends in tests/helpers.js).
 *
 * DANGER ZONE: to wipe the local database ON PURPOSE, delete the
 * scripts/.local-mongo-data folder - no code path does it for you.
 */
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const fs = require('fs');
const path = require('path');

(async () => {
    // Pin the already-downloaded LTS build (tests/helpers.js documents that the
    // newer 8.x default has a client-metadata handshake quirk under Jest; 7.0.14
    // is the "works everywhere" line and is present in the local binary cache).
    process.env.MONGOMS_VERSION = process.env.MONGOMS_VERSION || '7.0.14';

    // PERSISTENT data directory - reused across every restart.
    const dbPath = path.join(__dirname, '.local-mongo-data');
    fs.mkdirSync(dbPath, { recursive: true });

    // FIXED port: the persisted replica-set config stores the member host as
    // "127.0.0.1:<port>", so the port MUST be the same on every start or the
    // node is no longer a member of its own config and mongod refuses to
    // serve. Override with LOCAL_MONGO_PORT if 55010 is taken.
    const port = Number(process.env.LOCAL_MONGO_PORT || 55010);

    console.log('[LOCAL-MONGO] Starting single-node replica set (persistent disk storage)...');
    // v11 API: per-instance options live in "instanceOpts" (array) - the
    // top-level "instance" object is IGNORED for replica-set members.
    const replSet = await MongoMemoryReplSet.create({
        replSet: { count: 1, storageEngine: 'wiredTiger', name: 'testset' },
        instanceOpts: [{ dbPath, storageEngine: 'wiredTiger', port }]
    });

    const uri = replSet.getUri('arsal_erp');

    const markerFile = path.join(__dirname, '.local-mongo-uri');
    fs.writeFileSync(markerFile, uri, 'utf8');

    console.log('[LOCAL-MONGO] Ready.');
    console.log('[LOCAL-MONGO] URI: ' + uri);
    console.log('[LOCAL-MONGO] URI saved to: ' + markerFile);
    console.log('[LOCAL-MONGO] Metadata: name=' + JSON.stringify(replSet.replSetConfig ? 'rs' : 'n/a'));
    console.log('[LOCAL-MONGO] Data dir (PERSISTENT): ' + dbPath);
    console.log('[LOCAL-MONGO] Data survives restarts. Delete .local-mongo-data manually to reset.');

    // Keep the process alive; mongodb-memory-server holds the mongod instance.
    await new Promise(() => { /* never resolves - run until killed */ });
})();
