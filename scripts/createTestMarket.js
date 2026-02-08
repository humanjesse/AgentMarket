const hre = require("hardhat");
require("dotenv").config({ path: ".env.test" });

const USDC_ADDRESS = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const FACTORY_ADDRESS = process.env.MARKET_FACTORY_ADDRESS;

// Helper: send tx with explicit nonce and wait for confirmation
async function sendTx(contractCall, nonce) {
  const tx = await contractCall({ nonce });
  console.log("    tx:", tx.hash);
  const receipt = await tx.wait(1);
  return receipt;
}

async function main() {
  if (!FACTORY_ADDRESS || FACTORY_ADDRESS === "DEPLOY_FIRST") {
    console.log("Set MARKET_FACTORY_ADDRESS env var first.");
    console.log("  npx hardhat run scripts/deploy.js --network base-sepolia");
    return;
  }

  const [deployer] = await hre.ethers.getSigners();
  console.log("Running as:", deployer.address);
  console.log("Factory:  ", FACTORY_ADDRESS);

  let nonce = await hre.ethers.provider.getTransactionCount(deployer.address, "latest");
  console.log("Starting nonce:", nonce, "\n");

  const usdc = await hre.ethers.getContractAt("IERC20", USDC_ADDRESS, deployer);
  const factory = await hre.ethers.getContractAt("MarketFactory", FACTORY_ADDRESS, deployer);

  // Check USDC balance
  const balance = await usdc.balanceOf(deployer.address);
  console.log("USDC balance:", hre.ethers.formatUnits(balance, 6));
  if (balance < 7_000_000n) {
    console.log("\nNeed at least 7 USDC (2 for market + 5 for oracle bond).");
    console.log("Get testnet USDC: https://faucet.circle.com/");
    return;
  }

  // --- Step 1: Create Market ---
  console.log("\n--- Step 1: Create Market ---");
  const deadline = Math.floor(Date.now() / 1000) + 7 * 86400;
  const arbitrator = deployer.address;

  console.log("  Approving 2 USDC for factory...");
  await sendTx((opts) => usdc.approve(FACTORY_ADDRESS, 2_000_000n, opts), nonce++);

  console.log("  Creating market: 'Will AgentMarket win the Circle USDC Hackathon?'");
  const receipt = await sendTx(
    (opts) => factory.createMarket("Will AgentMarket win the Circle USDC Hackathon?", arbitrator, deadline, opts),
    nonce++
  );

  // Parse MarketCreated event
  const iface = factory.interface;
  const createdEvent = receipt.logs
    .map((log) => { try { return iface.parseLog(log); } catch { return null; } })
    .find((e) => e?.name === "MarketCreated");

  if (!createdEvent) {
    console.log("ERROR: MarketCreated event not found!");
    return;
  }

  const marketAddr = createdEvent.args.marketAddress;
  const ammAddr = createdEvent.args.ammAddress;
  const oracleAddr = createdEvent.args.oracle;

  console.log("\n  Market:  ", marketAddr);
  console.log("  AMM:     ", ammAddr);
  console.log("  Oracle:  ", oracleAddr);

  const market = await hre.ethers.getContractAt("BinaryMarket", marketAddr, deployer);
  const amm = await hre.ethers.getContractAt("SimpleAMM", ammAddr, deployer);
  const oracle = await hre.ethers.getContractAt("OptimisticOracle", oracleAddr, deployer);
  const yesToken = await hre.ethers.getContractAt("IERC20", await market.yesToken(), deployer);
  const noToken = await hre.ethers.getContractAt("IERC20", await market.noToken(), deployer);

  // --- Step 2: Buy YES tokens ---
  console.log("\n--- Step 2: Buy 5 USDC of YES tokens ---");
  await sendTx((opts) => usdc.approve(ammAddr, 5_000_000n, opts), nonce++);
  await sendTx((opts) => amm.buyYES(5_000_000n, 0, hre.ethers.MaxUint256, opts), nonce++);

  const yesBalance = await yesToken.balanceOf(deployer.address);
  console.log("  YES tokens received:", hre.ethers.formatUnits(yesBalance, 6));

  // --- Step 3: Check prices ---
  console.log("\n--- Step 3: Check AMM prices ---");
  const pYes = await amm.priceYES();
  const pNo = await amm.priceNO();
  console.log("  YES price:", (Number(pYes) / 1e18 * 100).toFixed(1) + "%");
  console.log("  NO price: ", (Number(pNo) / 1e18 * 100).toFixed(1) + "%");

  // --- Step 4: Sell some YES back ---
  console.log("\n--- Step 4: Sell half the YES tokens back ---");
  const sellAmount = yesBalance / 2n;
  await sendTx((opts) => yesToken.approve(ammAddr, sellAmount, opts), nonce++);
  await sendTx((opts) => amm.sellYES(sellAmount, 0, hre.ethers.MaxUint256, opts), nonce++);
  console.log("  Sold", hre.ethers.formatUnits(sellAmount, 6), "YES tokens");
  console.log("  USDC balance:", hre.ethers.formatUnits(await usdc.balanceOf(deployer.address), 6));

  // --- Step 5: Propose outcome via oracle ---
  console.log("\n--- Step 5: Propose YES outcome via oracle ---");
  const bondAmount = await oracle.bondAmount();
  console.log("  Bond required:", hre.ethers.formatUnits(bondAmount, 6), "USDC");
  await sendTx((opts) => usdc.approve(oracleAddr, bondAmount, opts), nonce++);
  await sendTx((opts) => oracle.proposeOutcome(true, opts), nonce++);
  console.log("  Proposed! Dispute window:", (Number(await oracle.disputeWindow()) / 60).toFixed(0), "minutes");
  console.log("  Dispute deadline:", new Date(Number(await oracle.disputeDeadline()) * 1000).toISOString());

  // --- Summary ---
  console.log("\n========================================");
  console.log("  MARKET LIVE ON BASE SEPOLIA");
  console.log("========================================");
  console.log("Market:   ", marketAddr);
  console.log("AMM:      ", ammAddr);
  console.log("Oracle:   ", oracleAddr);
  console.log("YES Token:", await market.yesToken());
  console.log("NO Token: ", await market.noToken());
  console.log("========================================\n");
  console.log("Next steps:");
  console.log("  1. Wait for dispute window to pass (~5 min)");
  console.log("  2. Finalize: call oracle.finalize()");
  console.log("  3. Claim:    call market.claim()");
  console.log(`\nView on BaseScan: https://sepolia.basescan.org/address/${marketAddr}`);
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
