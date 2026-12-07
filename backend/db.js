
require('dotenv').config();

const mysql = require('mysql2');

const db = mysql.createPool({
    host: process.env.DB_HOST || process.env.MYSQLHOST || 'localhost',
    user: process.env.DB_USER || process.env.MYSQLUSER || 'root',
    password: process.env.DB_PASSWORD || process.env.MYSQLPASSWORD,
    database: process.env.DB_NAME || process.env.MYSQLDATABASE || 'railway',
    port: Number(process.env.DB_PORT || process.env.MYSQLPORT || 3306),

    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000
});

db.getConnection((err, connection) => {
    if (err) {
        console.error('Database connection failed:', {
            code: err.code,
            message: err.message
        });
        return;
    }

    console.log('MySQL Database Pool Connected!');
connection.query('SELECT DATABASE() AS db, @@hostname AS host, @@port AS port', (queryError, rows) => {
    if (queryError) console.error('DB ID CHECK FAILED:', queryError.message);
    else console.log('DB ID CHECK:', rows);
});
    connection.release();
});

db.on('error', (err) => {
    console.error('MySQL Pool Error:', err.code, err.message);
});

console.log('DB connection target:', {
    DB_HOST: process.env.DB_HOST || 'NOT SET',
    MYSQLHOST: process.env.MYSQLHOST || 'NOT SET',
    DB_PORT: process.env.DB_PORT || 'NOT SET',
    MYSQLPORT: process.env.MYSQLPORT || 'NOT SET',
    DB_NAME: process.env.DB_NAME || 'NOT SET'
});

module.exports = db;
