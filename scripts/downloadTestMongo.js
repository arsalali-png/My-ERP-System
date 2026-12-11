/**
 * One-off utility: pre-downloads the mongodb-memory-server binary that the
 * jest suite needs, so the download (slow on some networks) does not trip the
 * 120 s jest beforeAll timeout.
 *   node scripts/downloadTestMongo.js
 */
const { MongoMemoryReplSet } = require('mongodb-memory-server');

async function main() {
    console.log('[downloader] Creating a throwaway replica set to trigger the binary download...');
    process.env.MONGOMS_VERSION = process.env.MONGOMS_VERSION || '7.0.14';
    const replSet = await MongoMemoryReplSet.create({ replSet: { storageEngine: 'wiredTiger' } });
    const uri = replSet.getUri('downloader');
    console.log('[downloader] Binary ready. Test URI works:', uri.split(',')[0] + ',...');
    await replSet.stop();
    console.log('[downloader] Done - binary is cached and jest will reuse it.');
}

main().catch((error) => {
    console.error('[downloader] Failed:', error.message);
    process.exit(1);
});
