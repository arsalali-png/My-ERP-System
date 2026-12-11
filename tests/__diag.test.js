// Diagnostic: which mongod does jest's sandbox resolve now?
const { MongoBinary } = require('mongodb-memory-server-core');

test('diagnose binary', async () => {
    console.log('MONGOMS_VERSION =', process.env.MONGOMS_VERSION);
    const path = await MongoBinary.getPath({ version: process.env.MONGOMS_VERSION || undefined });
    console.log('BINARY =', path);
});
