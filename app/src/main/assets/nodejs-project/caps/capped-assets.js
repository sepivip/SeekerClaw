// caps/capped-assets.js — which assets the burner caps cover (SOL and USDC).
//
// Pure module: no I/O and no config at load time.

const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

function isSol(tokenSymbolOrMint) {
    if (!tokenSymbolOrMint) return false;
    const s = String(tokenSymbolOrMint).trim().toLowerCase();
    return s === 'sol' || s === 'so11111111111111111111111111111111111111112';
}

function isUsdc(tokenSymbolOrMint) {
    if (!tokenSymbolOrMint) return false;
    const s = String(tokenSymbolOrMint).trim();
    return s.toLowerCase() === 'usdc' || s === USDC_MINT;
}

module.exports = { USDC_MINT, isSol, isUsdc };
