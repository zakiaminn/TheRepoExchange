// loaded into the ledger before server.js by the harness. sends its requests for github's api to
// the harness's stand-in

const { fetch } = globalThis;
globalThis.fetch = (url, init) => fetch(
    typeof url === 'string' ? url.replace(/^https:\/\/api\.github\.com/, process.env.GITHUB_STAND_IN) : url,
    init
);
