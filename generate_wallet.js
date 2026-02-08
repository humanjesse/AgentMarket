const ethers = require('ethers');

// Generate a random wallet
const wallet = ethers.Wallet.createRandom();

console.log('\n=== NEW TESTNET WALLET ===\n');
console.log('Address:', wallet.address);
console.log('Private Key:', wallet.privateKey);
console.log('Mnemonic:', wallet.mnemonic.phrase);
console.log('\n=== KEEP THIS SECURE ===\n');
console.log('Use this for testing only - NOT for mainnet funds!');
console.log('\nBase Sepolia USDC:', '0x036CbD53842c5426634e7929541eC2318f3dCF7e');
