// signs tokens like supabase does, with keys made for the tests. it signs bad ones too

const { createHmac, generateKeyPairSync, randomUUID, sign, verify } = require('crypto');

// an ES256 key pair, and the public half the way supabase publishes it
function makeKey() {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const kid = randomUUID();
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'ES256', use: 'sig', key_ops: ['verify'] };
    return { kid, privateKey, publicKey, jwk };
}

// what supabase puts in the token of someone who's signed in. `changes` replaces any of it, and
// undefined leaves a claim out
function claimsFor({ id, email = '', demo = false }, issuer, changes = {}) {
    const now = Math.floor(Date.now() / 1000);
    return {
        iss: issuer, sub: id, aud: 'authenticated', role: 'authenticated', iat: now, exp: now + 3600,
        email, is_anonymous: demo, session_id: randomUUID(), aal: 'aal1', app_metadata: {}, user_metadata: {},
        ...changes,
    };
}

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString());

// HS256 here is the well-known forgery: the public key, which anyone can read, as the secret
const SIGN = {
    ES256: (body, key) => sign('sha256', Buffer.from(body), { key: key.privateKey, dsaEncoding: 'ieee-p1363' }),
    HS256: (body, key) => createHmac('sha256', key.publicKey.export({ type: 'spki', format: 'pem' })).update(body).digest(),
    none: () => Buffer.alloc(0),
};

function signToken(claims, key, { alg = 'ES256', kid = key.kid } = {}) {
    const body = `${encode({ alg, kid, typ: 'JWT' })}.${encode(claims)}`;
    return `${body}.${SIGN[alg](body, key).toString('base64url')}`;
}

// the claims in a token that `key` signed and that hasn't expired, or null
function readToken(token, key) {
    try {
        const [header, claims, signature] = token.split('.');
        const good = decode(header).alg === 'ES256' && verify(
            'sha256', Buffer.from(`${header}.${claims}`),
            { key: key.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')
        );
        return good && decode(claims).exp > Date.now() / 1000 ? decode(claims) : null;
    } catch {
        return null;
    }
}

module.exports = { makeKey, claimsFor, signToken, readToken };
