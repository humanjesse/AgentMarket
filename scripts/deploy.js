const hre = require("hardhat");

async function main() {
  const [deployer] = await hre.ethers.getSigners();
  const balance = await hre.ethers.provider.getBalance(deployer.address);

  console.log("Deploying contracts with:", deployer.address);
  console.log("ETH balance:", hre.ethers.formatEther(balance), "ETH");

  // Get current nonce and manage it manually to avoid race conditions
  let nonce = await hre.ethers.provider.getTransactionCount(deployer.address, "latest");
  console.log("Starting nonce:", nonce, "\n");

  const USDC_ADDRESS = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
  const FEE_RECIPIENT = deployer.address;

  // 1. Deploy CoreDeployer
  console.log("Deploying CoreDeployer library...");
  const CoreDeployer = await hre.ethers.getContractFactory("CoreDeployer");
  const coreDeployer = await CoreDeployer.deploy({ nonce: nonce++ });
  const coreTx = coreDeployer.deploymentTransaction();
  console.log("  tx:", coreTx.hash);
  await coreTx.wait(1);
  console.log("  CoreDeployer:", await coreDeployer.getAddress());

  // 2. Deploy AMMDeployer
  console.log("Deploying AMMDeployer library...");
  const AMMDeployer = await hre.ethers.getContractFactory("AMMDeployer");
  const ammDeployer = await AMMDeployer.deploy({ nonce: nonce++ });
  const ammTx = ammDeployer.deploymentTransaction();
  console.log("  tx:", ammTx.hash);
  await ammTx.wait(1);
  console.log("  AMMDeployer:", await ammDeployer.getAddress());

  // 3. Deploy MarketFactory
  console.log("Deploying MarketFactory...");
  const MarketFactory = await hre.ethers.getContractFactory("MarketFactory", {
    libraries: {
      CoreDeployer: await coreDeployer.getAddress(),
      AMMDeployer: await ammDeployer.getAddress(),
    },
  });
  const factory = await MarketFactory.deploy(USDC_ADDRESS, FEE_RECIPIENT, { nonce: nonce++ });
  const factoryTx = factory.deploymentTransaction();
  console.log("  tx:", factoryTx.hash);
  await factoryTx.wait(1);
  const factoryAddr = await factory.getAddress();
  console.log("  MarketFactory:", factoryAddr);

  // 4. Set dispute window to 5 min for testnet
  console.log("\nSetting dispute window to 5 minutes for testnet...");
  const tx = await factory.setDefaultDisputeWindow(300, { nonce: nonce++ });
  await tx.wait(1);
  console.log("  Done.");

  // Summary
  console.log("\n========================================");
  console.log("  DEPLOYMENT COMPLETE");
  console.log("========================================");
  console.log("Network:        Base Sepolia (84532)");
  console.log("USDC:           ", USDC_ADDRESS);
  console.log("Fee Recipient:  ", FEE_RECIPIENT);
  console.log("CoreDeployer:   ", await coreDeployer.getAddress());
  console.log("AMMDeployer:    ", await ammDeployer.getAddress());
  console.log("MarketFactory:  ", factoryAddr);
  console.log("Dispute Window:  300s (5 min)");
  console.log("========================================\n");
  console.log("Next step:");
  console.log(`  MARKET_FACTORY_ADDRESS=${factoryAddr} npx hardhat run scripts/createTestMarket.js --network base-sepolia`);
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
