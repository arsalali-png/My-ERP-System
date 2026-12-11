/* Throwaway auth diagnostic: connects to Atlas and prints a masked error code. */
const mongoose = require('mongoose');
require('dotenv').config();

const uri = process.env.MONGODB_URI || '';
const masked = uri.replace(/\/\/[^@]*@/, '//***@');

(async () => {
    try {
        await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000 });
        const m = mongoose.connection;
        console.log('[DIAG] AUTH OK. Host:', m.host, '| DB:', m.name, '| driver state:', m.readyState);
        // List the collections to prove read access works.
        const collections = await mongoose.connection.db.listCollections().toArray();
        console.log('[DIAG] Collections:', collections.map(c => c.name).join(', ') || '(empty database)');
        await mongoose.connection.close();
        process.exit(0);
    } catch (error) {
        console.error('[DIAG] failed:', error.name, '| message:', error.message);
        if (error.code !== undefined) console.error('[DIAG] code:', error.code, '| codeName:', error.codeName || '(none)');
        if (error.errorCodeName) console.error('[DIAG] errorCodeName:', error.errorCodeName);
        process.exit(1);
    }
})();
