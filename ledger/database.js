// how the ledger connects to its database

const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const { parse } = require('pg-connection-string');

// supabase signs the certificates of its databases and poolers itself. these are its two production
// roots: the servers use the 2021 one, and its own command line tool trusts both. the worker reads
// the same file
const SUPABASE_CA = fs.readFileSync(path.join(__dirname, 'supabase-ca.crt'), 'utf8');
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1'];

// the settings pg needs to connect to a url. the server has to prove it's the one in the url, with
// a certificate from supabase for that name, whatever the url itself says about ssl. a database on
// this computer doesn't
function connectionTo(url) {
    const config = url ? parse(url) : {};
    // where pg would really connect, after any host in the query string or environment
    const { host } = new Client(config);
    if (LOCAL_HOSTS.includes(host) || host.startsWith('/')) return { ssl: false, ...config };
    return { ...config, ssl: { ca: SUPABASE_CA, rejectUnauthorized: true } };
}

module.exports = { connectionTo };
