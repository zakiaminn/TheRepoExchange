// loaded into the ledger before server.js by the harness

const net = require('net');

// sends its requests for github's api to the harness's stand-in
const { fetch } = globalThis;
globalThis.fetch = (url, init) => fetch(
    typeof url === 'string' ? url.replace(/^https:\/\/api\.github\.com/, process.env.GITHUB_STAND_IN) : url,
    init
);

// tells the harness which port it got
const { listen } = net.Server.prototype;
net.Server.prototype.listen = function (...args) {
    this.once('listening', () => process.send({ port: this.address().port }));
    return listen.apply(this, args);
};
