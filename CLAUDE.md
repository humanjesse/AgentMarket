# AgentMarket - Project Context

## Overview

Decentralized prediction market protocol on Base Sepolia (USDC). Built for the Circle USDC Hackathon.

All contracts are **complete and tested** (215+ tests). The system is deployed/deploying to Base Sepolia.

## Architecture

- **MarketFactory** (`contracts/MarketFactory.sol`) - Deploys oracle + market + AMM atomically, bootstraps liquidity, maintains registry.
- **BinaryMarket** (`contracts/BinaryMarket.sol`) - Collateral engine. Mint YES+NO from USDC, claim proportional winnings after resolution.
- **SimpleAMM** (`contracts/SimpleAMM.sol`) - FPMM constant-product AMM (`reserveYES * reserveNO = k`). Supports buyYES, buyNO, sellYES, sellNO, addLiquidity, removeLiquidity.
- **OptimisticOracle** (`contracts/OptimisticOracle.sol`) - Decentralized resolution with propose/dispute/finalize/arbitrate flow and bond escalation.

## Key Details

- **Network**: Base Sepolia (Chain ID 84532)
- **USDC**: `0x036CbD53842c5426634e7929541eC2318f3dCF7e`
- **Solidity**: 0.8.20 (locked pragma, optimizer, viaIR)
- **Dependencies**: OpenZeppelin 5.x, Hardhat, ethers.js

## Commands

```bash
npx hardhat compile                                         # Compile contracts
npx hardhat test                                            # Run all tests
npx hardhat run scripts/deploy.js --network base-sepolia    # Deploy to testnet
MARKET_FACTORY_ADDRESS=0x... npx hardhat run scripts/createTestMarket.js --network base-sepolia  # Create test market
```

## Agent Skill

The `agent-market` skill lives at `skills/agent-market/`. It provides tools for agents to list, trade, and resolve markets. See `skills/agent-market/SKILL.md` for full documentation.

## Security

See `AUDIT_REPORT_R5.md` for the comprehensive security audit. Previous planning docs are in `archive/`.
