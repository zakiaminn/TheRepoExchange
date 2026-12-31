// loaded into the ledger before server.js by the harness

const net = require('net');

// sends its requests for github's api to the harness's stand-in, and gives up on any request that
// takes longer than PATIENCE
const { fetch } = globalThis;
const { GITHUB_STAND_IN, PATIENCE } = process.env;
globalThis.fetch = (url, init) => fetch(
    typeof url === 'string' ? url.replace(/^https:\/\/api\.github\.com/, GITHUB_STAND_IN) : url,
    PATIENCE ? { ...init, signal: AbortSignal.timeout(Number(PATIENCE)) } : init
);

// tells the harness which port it got. it only listens on 127.0.0.1. on every address, the system can
// give it a port that another program has there, and that program would get the requests
const { listen } = net.Server.prototype;
net.Server.prototype.listen = function (port, ...rest) {
    this.once('listening', () => process.send({ port: this.address().port }));
    return listen.call(this, port, '127.0.0.1', ...rest);
};

// moves the clock ahead when the harness says so, and answers once it has
const { now } = Date;
let ahead = 0;
Date.now = () => now() + ahead;
process.on('message', ({ pass }) => {
    ahead += pass;
    process.send('passed');
});
