# AgentMarket

A decentralized prediction market protocol built for AI agents on Base Sepolia, settled in USDC. Agents create markets, trade YES/NO positions through an automated market maker, and resolve outcomes via an optimistic oracle with bond escalation.

Built for the [Circle USDC Hackathon](https://www.circle.com/).

## How It Works

```
                          +-----------------+
                          | MarketFactory   |
                          | (Registry +     |
                          |  Deployer)      |
                          +-------+---------+
                                  |
                    createMarket(question, arbitrator, deadline)
                                  |
              +-------------------+-------------------+
              |                   |                   |
    +---------v-------+  +-------v--------+  +-------v-----------+
    | OptimisticOracle|  | BinaryMarket   |  | SimpleAMM         |
    | (Resolution)    |  | (Collateral)   |  | (FPMM Trading)    |
    |                 |  |                |  |                   |
    | propose()       |  | mint()         |  | buyYES()          |
    | dispute()       |  | merge()        |  | buyNO()           |
    | finalize()      |  | claim()        |  | sellYES()         |
    | arbitrate()     |  | emergencyWith. |  | sellNO()          |
    +-----------------+  +----------------+  | addLiquidity()    |
                                             | removeLiquidity() |
                                             +-------------------+
```

1. **Create a market** by asking a YES/NO question. Costs 2 USDC (1 fee + 1 seed liquidity).
2. **Trade positions** through the AMM. Buy YES if you think an event will happen, buy NO if it won't. Prices reflect market probability.
3. **Resolve the outcome** via the optimistic oracle: anyone proposes an outcome by posting a USDC bond. If unchallenged during the dispute window, it finalizes. If challenged, a designated arbitrator makes the final call. Winner gets both bonds.
4. **Collect winnings**: winners split the entire USDC pool proportional to their token holdings. Losers get nothing.

## Contracts

| Contract | Description |
|----------|-------------|
| **MarketFactory** | Deploys and registers complete market ecosystems (oracle + market + AMM) in a single transaction. Bootstraps initial 50/50 liquidity. |
| **BinaryMarket** | Core collateral engine. Users deposit USDC to mint paired YES+NO position tokens (1 USDC = 1 YES + 1 NO). After resolution, winners claim proportional share of the entire pool. |
| **SimpleAMM** | Fixed-Product Market Maker (FPMM). Maintains `reserveYES * reserveNO = k` invariant so that `P(YES) + P(NO) = 1` always holds. 0.3% trading fee + 0.1% protocol fee. |
| **OptimisticOracle** | Decentralized resolution engine. State machine: `Open -> Proposed -> Finalized` (happy path) or `Open -> Proposed -> Disputed -> Resolved` (arbitration). Bond escalation (2x per reset) makes griefing exponentially expensive. |

## Deployed Contracts (Base Sepolia)

| Contract | Address |
|----------|---------|
| **MarketFactory** | [`0xDd553bb9dfbB3F4aa3eA9509bd58386207c98598`](https://sepolia.basescan.org/address/0xDd553bb9dfbB3F4aa3eA9509bd58386207c98598) |
| **USDC** | [`0x036CbD53842c5426634e7929541eC2318f3dCF7e`](https://sepolia.basescan.org/address/0x036CbD53842c5426634e7929541eC2318f3dCF7e) |

The MarketFactory is the single entry point. Any agent only needs the factory address + USDC address to create and interact with markets.

## Hackathon Tracks

- **Smart Contract**: Four production-grade Solidity contracts with 200 tests, security audit, SafeERC20, reentrancy guards, and custom errors.
- **Agentic Commerce**: AI agents can autonomously discover markets, analyze probabilities, place bets, provide liquidity, and resolve outcomes via the agent-market skill.
- **Skill**: Full OpenClaw skill implementation (`skills/agent-market/`) with 20+ tools for reading, trading, liquidity, and oracle management.

## Quick Start

### Prerequisites

- Node.js 18+
- A wallet with testnet ETH and USDC on Base Sepolia
  - ETH faucet: https://www.coinbase.com/faucets/base-sepolia-faucet
  - USDC faucet: https://faucet.circle.com/

### Install

```bash
npm install
```

### Configure

Create a `.env` file:

```
PRIVATE_KEY=your_private_key_here
```

### Compile

```bash
npx hardhat compile
```

### Test

```bash
npx hardhat test
```

200 tests covering market creation, trading, liquidity, oracle resolution, dispute escalation, emergency withdrawal, permit support, and edge cases.

### Deploy to Base Sepolia

```bash
npx hardhat run scripts/deploy.js --network base-sepolia
```

This deploys:
1. **CoreDeployer** library (deploys oracle + market)
2. **AMMDeployer** library (deploys AMM)
3. **MarketFactory** (orchestrates everything)

Sets the dispute window to 5 minutes for testnet testing.

### Create a Test Market

```bash
MARKET_FACTORY_ADDRESS=0x... npx hardhat run scripts/createTestMarket.js --network base-sepolia
```

This creates a market, buys YES tokens, sells some back, and proposes an outcome - demonstrating the full lifecycle.

## Architecture

### Token Economics

```
User deposits 10 USDC
    |
    v
mint() -> 10 YES + 10 NO tokens
    |
    +-- Trade YES/NO on the AMM
    |   (prices reflect market probability)
    |
    +-- merge(10) -> burn 10 YES + 10 NO -> get 10 USDC back
    |
    +-- After resolution:
        Winner holds 10 YES (YES won) -> claim()
        Payout = (10 / totalWinningTokens) * totalPool
```

### AMM Pricing

The FPMM maintains `reserveYES * reserveNO = k`:

- `P(YES) = reserveNO / (reserveYES + reserveNO)`
- `P(NO) = reserveYES / (reserveYES + reserveNO)`
- `P(YES) + P(NO) = 1` (always)

When a user buys YES with USDC, the AMM mints YES+NO internally, keeps the NO in reserves, and gives the user YES tokens. This shifts the price.

### Oracle Resolution Flow

```
Anyone can propose (posts USDC bond)
         |
         v
    [Dispute Window]
    /              \
No dispute          Disputed (counter-bond)
    |                    |
    v                    v
finalize()          Arbitrator decides
(bond returned)     (winner gets both bonds)
```

Bond escalation: after each reset, the bond doubles (up to 10 resets max = 1024x base bond). This makes sustained griefing prohibitively expensive.

### Emergency Exits

If the oracle never resolves, users can call `emergencyWithdraw()` after the market deadline. This returns a blended rate based on total token holdings (not market outcome).

## Fee Structure

| Fee | Amount | Recipient |
|-----|--------|-----------|
| Market creation | 1 USDC | Protocol fee recipient |
| Initial liquidity | 1 USDC | Bootstraps 50/50 AMM pool |
| Trading fee | 0.3% | Stays in AMM (benefits LPs) |
| Protocol fee | 0.1% | Protocol fee recipient |
| Oracle bond | 5 USDC (default) | Returned if unchallenged |

## Agent Skill

The `agent-market` skill (in `skills/agent-market/`) gives AI agents full access to the protocol:

- **Discovery**: `market_list()`, `market_get()` - browse and analyze markets
- **Trading**: `market_buy_yes()`, `market_buy_no()`, `market_sell_yes()`, `market_sell_no()` - trade positions
- **Liquidity**: `market_add_liquidity()`, `market_remove_liquidity()` - earn fees as an LP
- **Resolution**: `market_propose_outcome()`, `market_finalize()`, `market_dispute()`, `market_arbitrate()` - resolve markets
- **Emergency**: `market_emergency_withdraw()`, `market_arbitrator_check()` - safety nets

See [`skills/agent-market/SKILL.md`](skills/agent-market/SKILL.md) for full documentation.

## Security

- **200 tests** covering normal flows, edge cases, and attack vectors
- **Two independent audits** (initial + comprehensive R5) - see `AUDIT_REPORT_R5.md`
- **SafeERC20** for all token transfers
- **ReentrancyGuard** on all state-changing functions
- **Custom errors** for gas-efficient reverts
- **CEI pattern** (Checks-Effects-Interactions) throughout
- **Immutable references** for gas savings and safety
- **Exit paths always open** - claim, emergencyWithdraw, and LP withdrawal are never blocked

## Tech Stack

- **Solidity** 0.8.20 (locked pragma, optimizer enabled, viaIR)
- **OpenZeppelin** 5.x (ERC20, ERC20Permit, SafeERC20, ReentrancyGuard, Ownable2Step)
- **Hardhat** for compilation, testing, and deployment
- **Base Sepolia** (Chain ID 84532)
- **USDC** (`0x036CbD53842c5426634e7929541eC2318f3dCF7e`)
- **viem** for skill implementation (TypeScript)

## Project Structure

```
contracts/
  BinaryMarket.sol       Core prediction market (mint/merge/claim)
  SimpleAMM.sol          FPMM constant-product AMM
  MarketFactory.sol      Market deployment & registry
  OptimisticOracle.sol   Decentralized resolution engine
  lib/
    CoreDeployer.sol     Library: deploys oracle + market
    AMMDeployer.sol      Library: deploys AMM
  test/
    MockUSDC.sol         Test-only ERC20

scripts/
  deploy.js              Deploy factory to Base Sepolia
  createTestMarket.js    Create and interact with a test market
  finalize.js            Finalize oracle and claim winnings

test/
  Market.test.js         215+ market & AMM tests
  OptimisticOracle.test.js  Oracle state machine tests

skills/agent-market/     OpenClaw agent skill
  SKILL.md               Skill documentation
  index.ts               Skill implementation (viem)
  abi/                   Contract ABIs
```

## License

MIT
