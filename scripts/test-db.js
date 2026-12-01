// Standalone check: `npm run test:db`
require('dotenv').config();
const { testConnection, dbConfig } = require('../src/config/db');

console.log(`Connecting to ${dbConfig.connectString} as ${dbConfig.user} ...`);
testConnection()
  .then((info) => {
    console.log('Connection OK:', info);
  })
  .catch((err) => {
    console.error('Connection FAILED:', err.message);
    process.exitCode = 1;
  });
