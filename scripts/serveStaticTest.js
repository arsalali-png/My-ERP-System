/* Throwaway static server for frontend smoke tests (npm start needs MongoDB). */
const express = require('express');
const path = require('path');
const app = express();
app.use(express.static(path.join(__dirname, '..', 'public')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));
app.listen(8388, () => console.log('static test server on http://localhost:8388'));
