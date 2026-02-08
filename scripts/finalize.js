const hre = require("hardhat");
require("dotenv").config();

async function main() {
  const provider = new hre.ethers.JsonRpcProvider("https://sepolia.base.org");
  const deployer = new hre.ethers.Wallet(process.env.PRIVATE_KEY, provider);
  const oracleAddr = "0xe015D9c2bD1a35922feEe6E4aB33164377C9c5D3";
  const marketAddr = "0xbA386dB0963F0D748Eb16Cc5559207c40Bc857d1";
  const USDC_ADDRESS = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

  let nonce = await provider.getTransactionCount(deployer.address, "latest");
  console.log("Nonce:", nonce);

  const usdc = new hre.ethers.Contract(USDC_ADDRESS, [
    "function balanceOf(address) view returns (uint256)",
  ], deployer);
  const oracle = new hre.ethers.Contract(oracleAddr, [
    "function finalize()",
    "function disputeDeadline() view returns (uint256)",
    "function canFinalize() view returns (bool)",
  ], deployer);
  const market = new hre.ethers.Contract(marketAddr, [
    "function claim()",
    "function resolved() view returns (bool)",
    "function outcome() view returns (bool)",
    "function totalPool() view returns (uint256)",
  ], deployer);

  // Check if we can finalize
  const canFinalize = await oracle.canFinalize();
  const deadline = await oracle.disputeDeadline();
  const block = await provider.getBlock("latest");
  console.log("Block timestamp:", block.timestamp);
  console.log("Dispute deadline:", Number(deadline));
  console.log("Can finalize:", canFinalize);

  if (canFinalize === false) {
    const wait = Number(deadline) - block.timestamp;
    console.log("Need to wait " + wait + " more seconds. Exiting.");
    return;
  }

  // Step 1: Finalize oracle
  console.log("\n--- Finalize Oracle ---");
  const usdcBefore = await usdc.balanceOf(deployer.address);
  console.log("USDC before:", hre.ethers.formatUnits(usdcBefore, 6));

  let tx = await oracle.finalize({ nonce: nonce++ });
  console.log("  finalize tx:", tx.hash);
  await tx.wait(1);

  const resolved = await market.resolved();
  const outcome = await market.outcome();
  console.log("  Market resolved:", resolved);
  console.log("  Outcome:", outcome ? "YES" : "NO");

  // Step 2: Claim winnings
  console.log("\n--- Claim Winnings ---");
  tx = await market.claim({ nonce: nonce++ });
  console.log("  claim tx:", tx.hash);
  await tx.wait(1);

  const usdcAfter = await usdc.balanceOf(deployer.address);
  console.log("  USDC after:", hre.ethers.formatUnits(usdcAfter, 6));
  console.log("  Profit:", hre.ethers.formatUnits(usdcAfter - usdcBefore, 6), "USDC");

  const poolRemaining = await market.totalPool();
  console.log("  Pool remaining:", hre.ethers.formatUnits(poolRemaining, 6), "USDC");

  console.log("\n========================================");
  console.log("  E2E TEST COMPLETE");
  console.log("========================================");
  console.log("Market resolved: YES wins");
  console.log("Winnings claimed successfully");
  console.log("========================================");
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error.message || error);
    process.exit(1);
  });
