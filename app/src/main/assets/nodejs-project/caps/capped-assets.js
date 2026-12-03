// caps/capped-assets.js — which assets the burner caps cover (SOL and USDC).
//
// Pure module: no I/O and no config at load time, so both caps/preflight.js and
// confirmation/policy.js can require it (policy must not pull in the bridge or config).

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

/**
 * BAT-1735: true when the tool spends a CAPPED asset (SOL or USDC), whether or not its amount
 * parses. A capped-asset spend whose amount can't be read (e.g. a number that stringifies as
 * "5e-7") gets `no_capped_principal` from routeFor, but it is not an uncapped asset: while burner
 * spending is stopped it must block, not take the main-wallet route.
 */
function isCappedAssetSpend(toolName, args) {
    const a = args || {};
    switch (toolName) {
        case 'solana_send':
            return a.token == null || isSol(a.token) || isUsdc(a.token);
        case 'solana_send_token':
            return isUsdc(a.mint);
        case 'solana_swap':
        case 'jupiter_trigger_create':
        case 'jupiter_dca_create':
            return isSol(a.inputToken) || isUsdc(a.inputToken);
        default:
            return false;
    }
}

module.exports = { USDC_MINT, isSol, isUsdc, isCappedAssetSpend };
