// Oracle connection, mirroring "MyConnection" from the legacy Web.config:
//   HOST=localhost PORT=1521 SERVICE_NAME=ndsc user=ndscuser
// Uses node-oracledb "thin" mode, so no Oracle Instant Client is required.
const oracledb = require('oracledb');

oracledb.outFormat = oracledb.OUT_FORMAT_OBJECT;

const dbConfig = {
  user: process.env.DB_USER || 'ndscuser',
  password: process.env.DB_PASSWORD || 'ndscuser',
  // DB_PROTOCOL=tcps for a TLS-encrypted connection (recommended over the internet).
  connectString: `${process.env.DB_PROTOCOL === 'tcps' ? 'tcps://' : ''}${process.env.DB_HOST || 'localhost'}:${process.env.DB_PORT || 1521}/${
    process.env.DB_SERVICE_NAME || 'ndsc'
  }`,
};

// Opens a connection, runs a trivial query, and always closes it.
async function testConnection() {
  let conn;
  try {
    conn = await oracledb.getConnection(dbConfig);
    const result = await conn.execute(
      `SELECT USER AS db_user,
              SYS_CONTEXT('USERENV', 'SERVICE_NAME') AS service_name,
              TO_CHAR(SYSDATE, 'YYYY-MM-DD HH24:MI:SS') AS server_time
         FROM dual`
    );
    return {
      connectString: dbConfig.connectString,
      oracleServerVersion: conn.oracleServerVersionString,
      ...result.rows[0],
    };
  } finally {
    if (conn) await conn.close();
  }
}

// Shared connection pool, created lazily on first query.
let poolPromise;
function getPool() {
  if (!poolPromise) {
    poolPromise = oracledb
      .createPool({ ...dbConfig, poolMin: 0, poolMax: 10, poolIncrement: 1 })
      .catch((err) => {
        poolPromise = undefined; // allow a retry on the next request
        throw err;
      });
  }
  return poolPromise;
}

// Runs one statement with bind variables (never concatenate user input into SQL).
// Returns the node-oracledb result: rows for SELECT, rowsAffected for DML.
async function query(sql, binds = {}, options = {}) {
  const pool = await getPool();
  const conn = await pool.getConnection();
  try {
    return await conn.execute(sql, binds, { autoCommit: true, ...options });
  } finally {
    await conn.close();
  }
}

// Runs several statements as one transaction. `fn` receives `tx(sql, binds, options)`,
// which executes on the same connection without auto-commit. Commits when `fn`
// resolves, rolls back if it throws, and returns what `fn` returned.
//   await withTransaction(async (tx) => {
//     await tx(`INSERT ...`, {...});
//     await tx(`UPDATE ...`, {...});
//   });
async function withTransaction(fn) {
  const pool = await getPool();
  const conn = await pool.getConnection();
  try {
    const tx = (sql, binds = {}, options = {}) => conn.execute(sql, binds, { autoCommit: false, ...options });
    const result = await fn(tx);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    await conn.close();
  }
}

module.exports = { oracledb, dbConfig, testConnection, query, withTransaction };
