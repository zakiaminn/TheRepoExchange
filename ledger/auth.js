// checks a sign-in token against the public key supabase publishes, without asking supabase
// about it. it proves the token is real and hasn't expired, not that the person is still signed in

const { createRemoteJWKSet, decodeProtectedHeader, jwtVerify } = require('jose');

// supabase's audience and role for everyone who's signed in, demo accounts included
const SIGNED_IN = 'authenticated';

// the errors that prove a token is bad. any other one means it couldn't be checked here
const BAD_TOKEN = new Set([
    'ERR_JWS_INVALID',
    'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
    'ERR_JWT_INVALID',
    'ERR_JWT_EXPIRED',
    'ERR_JWT_CLAIM_VALIDATION_FAILED',
]);

function isBad(token, error) {
    // the expected issuer comes from the ledger's own settings, so the mistake can be there
    if (error.claim === 'iss') return false;
    // supabase can be set to sign with another algorithm, but never with none
    if (error.code === 'ERR_JOSE_ALG_NOT_ALLOWED') return decodeProtectedHeader(token).alg === 'none';
    return BAD_TOKEN.has(error.code);
}

// returns the function that checks a token for the supabase project at `supabaseUrl`. it gives
// back { userId } for a good token, { refused } with the reason for a bad one, and { unsure }
// with the reason when only supabase can tell. the keys are kept for ten minutes
function tokenChecker(supabaseUrl, { timeout = 2000 } = {}) {
    const issuer = new URL('/auth/v1', supabaseUrl).href;
    const keys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`), { timeoutDuration: timeout });

    return async function checkToken(token) {
        try {
            const { payload } = await jwtVerify(token, keys, {
                algorithms: ['ES256'], issuer, audience: SIGNED_IN, requiredClaims: ['sub', 'exp'],
            });
            if (payload.role !== SIGNED_IN) return { refused: 'unexpected "role" claim value' };
            return { userId: payload.sub };
        } catch (error) {
            return isBad(token, error) ? { refused: error.message } : { unsure: error.message };
        }
    };
}

module.exports = { tokenChecker };
