# Smart Contract Security Audit Report: AgentMarket Prediction Market System

## Executive Summary

| Metric | Value |
|--------|-------|
| **Overall Risk Rating** | **4 / 10** (Moderate) |
| **Contracts Reviewed** | 7 (BinaryMarket, SimpleAMM, OptimisticOracle, MarketFactory, CoreDeployer, AMMDeployer, MockUSDC) |
| **Test Files Reviewed** | 2 (Market.test.js ~2200 lines, OptimisticOracle.test.js ~1267 lines) |
| **Solidity Version** | 0.8.20 (overflow/underflow protection built in) |
| **Framework** | Hardhat, OpenZeppelin 5.x |
| **Lines of Solidity** | ~900 (excluding libraries) |
| **Critical Findings** | 0 |
| **High Findings** | 2 |
| **Medium Findings** | 5 |
| **Low Findings** | 6 |
| **Informational/Gas** | 5 |

This is a well-architected prediction market system that has clearly undergone multiple rounds of internal review. The codebase demonstrates awareness of common DeFi attack vectors: reentrancy guards are present, CEI patterns are generally followed, exit paths are not pausable, and the oracle has robust timeout/reset mechanisms. However, several meaningful issues remain, primarily around economic exploit vectors in the AMM, centralization risks, and edge cases in the oracle lifecycle.

---

## Critical Findings

**None identified.**

---

## High Findings

### [H-1] BinaryMarket owner can rug LP funds via cancelMarket() at any time before resolution

- **Impact:** Total loss of funds for AMM liquidity providers and market participants.
- **Likelihood:** Low (requires a malicious or compromised market owner).
- **Description:** The `cancelMarket()` function at `contracts/BinaryMarket.sol:295` can be called by the owner at any time before resolution. Once cancelled, `emergencyWithdraw()` distributes funds based on `totalTokens * totalPool / totalOutstanding`, which gives a blended rate to all token holders regardless of which side they bet on. A malicious market owner (or compromised key) could wait until there is significant liquidity with a clear price signal (e.g., YES at 90%), then cancel the market. This forces a blended payout rather than the market-implied payout, effectively stealing value from users who correctly predicted the outcome and giving it to users on the losing side.

  Concretely: If Alice holds 100 YES tokens (worth ~$180 at 90c each in an uncancelled market) and Bob holds 100 NO tokens (worth ~$20), cancellation would give each of them $100 -- a $80 loss for Alice and $80 gain for Bob. The owner could collude with Bob.

  Additionally, ownership of BinaryMarket is transferred to the market creator (line 146 of MarketFactory.sol), meaning any user who creates a market via the factory becomes the owner and can cancel it.

- **Recommendation:** Add a timelock or multi-sig requirement for `cancelMarket()`. Alternatively, restrict cancellation to only be possible within a short window after creation, or require a governance vote. At minimum, add a waiting period between `cancelMarket()` being called and `emergencyWithdraw()` becoming active, during which the cancellation can be challenged.
- **Affected code:** `contracts/BinaryMarket.sol:295-299`

---

### [H-2] AMM buy functions are vulnerable to sandwich attacks / MEV extraction due to constant-product math with minting

- **Impact:** Significant value extraction from traders (potentially 1-5% per trade depending on pool size).
- **Likelihood:** High (sandwich attacks are automated on all EVM chains with public mempools).
- **Description:** The `buyYES()` and `buyNO()` functions in SimpleAMM follow this flow: (1) take USDC from user, (2) mint YES+NO via BinaryMarket, (3) compute output via constant product, (4) transfer tokens to user. While transaction deadline and slippage protection (`minTokensOut`) are present, the default pattern in the tests uses `minTokensOut = 0` and `deadline = MaxUint256`.

  More critically, the pool is relatively small (seeded with only 1 USDC of initial liquidity). Any early trades will suffer massive price impact. A sandwich attacker can:
  1. Front-run a user's `buyYES(10 USDC)` with their own `buyYES(X USDC)` to move the price.
  2. Let the user's trade execute at a worse price.
  3. Back-run with `sellYES()` to capture the difference.

  The 0.3% fee provides minimal protection against this on small pools. The tests consistently pass `0` for `minTokensOut`, which suggests the front-end may also default to zero slippage protection.

- **Recommendation:** (1) Ensure the front-end enforces meaningful `minTokensOut` values (e.g., 1-2% slippage tolerance). (2) Consider using a commit-reveal scheme for large trades. (3) If deploying to Base (as suggested by the hardhat config), leverage Base's sequencer-ordered transactions which reduce MEV risk compared to L1. (4) Strongly consider increasing the minimum initial liquidity from 1 USDC to a higher amount (e.g., 100 USDC) to reduce price impact.
- **Affected code:** `contracts/SimpleAMM.sol:126-161` (buyYES), `contracts/SimpleAMM.sol:166-201` (buyNO)

---

## Medium Findings

### [M-1] Ownership of both BinaryMarket and SimpleAMM is transferred to the market creator, creating centralization risk

- **Impact:** Market creator has unilateral power to pause trading, cancel markets, sync reserves, and recover tokens.
- **Likelihood:** Medium (any user can create a market and become its owner).
- **Description:** In `MarketFactory.createMarket()` at lines 146-147 of `contracts/MarketFactory.sol`, both the BinaryMarket and SimpleAMM ownership are transferred to `msg.sender`. This gives the market creator the power to:
  - `pause()` / `unpause()` on both contracts (blocking new trades/minting)
  - `cancelMarket()` on BinaryMarket (see H-1)
  - `sync()` on SimpleAMM (can manipulate reserves to match donated tokens)
  - `recoverERC20()` on both contracts
  - `sweepDust()` on BinaryMarket

  While exit paths (claim, removeLiquidity, emergencyWithdraw, withdrawAfterResolution) are correctly not pausable, a malicious owner can still grief users by pausing at strategic times (e.g., pausing right before resolution to prevent last-minute trading, then unpausing after resolution).

- **Recommendation:** Consider making ownership non-transferable (or locked to a DAO/multisig). At minimum, document the trust assumptions: users of a market must trust the market creator not to abuse owner powers.
- **Affected code:** `contracts/MarketFactory.sol:146-147`

---

### [M-2] Oracle ProposalTooLate check boundary and lifecycle timing concerns

- **Impact:** Potential confusion when dispute timeout pushes past market deadline.
- **Likelihood:** Low (requires specific timing conditions).
- **Description:** In `OptimisticOracle.proposeOutcome()` at line 143:
  ```solidity
  if (block.timestamp + disputeWindow >= market.deadline()) revert ProposalTooLate();
  ```
  The `>=` check plus the `>` check in `BinaryMarket.resolve()` create consistent, non-overlapping windows. However, the real concern is that `PROPOSAL_TIMEOUT` (3 days) and `DISPUTE_TIMEOUT` (7 days) are hardcoded constants. If the market deadline is 8 days away and a proposal is made then disputed, the 7-day dispute timeout reset mechanism would push past the market deadline. At that point, `resetDispute()` returns both bonds, but the market cannot be resolved -- users must use `emergencyWithdraw()`. This is documented but could cause confusion.

- **Recommendation:** Add a view function that calculates the latest safe time to propose, accounting for the full propose->dispute->arbitrate lifecycle.
- **Affected code:** `contracts/OptimisticOracle.sol:143`

---

### [M-3] SimpleAMM addLiquidity surplus absorption can cause LP share dilution on highly imbalanced pools

- **Impact:** LPs adding liquidity to imbalanced pools receive fewer shares than their economic contribution warrants.
- **Likelihood:** Medium (any pool with significant trading will become imbalanced).
- **Description:** In `addLiquidity()` at `contracts/SimpleAMM.sol:346-412`, when reserves are imbalanced, the function:
  1. Calculates shares based on the constraining (smaller) reserve ratio.
  2. Calculates proportional `yesAdd` and `noAdd`.
  3. Mints `max(yesAdd, noAdd)` tokens from BinaryMarket.
  4. Auto-absorbs the surplus into reserves.

  The surplus absorption benefits existing LPs at the expense of the new LP. This is documented in the M-1 NatDoc comment and is inherent to the FPMM design. However, the effect can be severe on highly imbalanced pools. For example, if `reserveYES = 100` and `reserveNO = 1000`, a new LP depositing 100 USDC would get shares constrained by the NO ratio, and the surplus goes to existing LPs.

- **Recommendation:** The `minLiquidityDeposit()` view function helps. Consider also adding a `previewAddLiquidity()` function that returns the expected shares and effective USDC used, so front-ends can display the dilution clearly to users before they commit.
- **Affected code:** `contracts/SimpleAMM.sol:363-404`

---

### [M-4] PositionToken burn() has no allowance check -- relies entirely on ownership for safety

- **Impact:** If BinaryMarket ownership were ever transferred or compromised, the new owner could burn any user's tokens.
- **Likelihood:** Very low (ownership is set at construction and not intended to change for PositionToken).
- **Description:** The `PositionToken.burn()` function at `contracts/BinaryMarket.sol:35-37` allows the owner to burn tokens from any address without allowance. The NatDoc explains this is safe because the owner (BinaryMarket) only burns `msg.sender`'s tokens. However, PositionToken inherits from Ownable, and BinaryMarket is the owner. Currently, BinaryMarket only calls `burn(msg.sender, ...)` in `merge()`, `claim()`, and `emergencyWithdraw()`, so this is safe in the current implementation. This is more of a design concern for future modifications.

- **Recommendation:** This design is acceptable for the current non-upgradeable contracts. Document this as a critical invariant: "PositionToken.burn() must only ever be called with `msg.sender` as the `from` address."
- **Affected code:** `contracts/BinaryMarket.sol:35-37`

---

### [M-5] SimpleAMM sell functions use on-chain sqrt which introduces rounding edge cases with no minimum sell amount

- **Impact:** Sell transactions may occasionally revert for very small amounts due to rounding.
- **Likelihood:** Medium (small sells will hit ZeroMergeAmount more frequently).
- **Description:** The `sellYES()` and `sellNO()` functions solve a quadratic equation to determine the merge amount `R`. This involves computing `Math.sqrt(discriminant)`. The H-2 guard corrects for sqrt floor truncation, and the L-3 guard handles the edge case where `R` becomes 0 after correction. For very small sell amounts, the effective amount after fee `(tokenAmount * 997) / 1000` may be so small that the solver produces `R = 0`, causing a revert. This means there is a minimum viable sell amount that is not clearly communicated to users.

- **Recommendation:** Add `previewSellYES()` / `previewSellNO()` view functions that return the expected USDC output (or revert), so users/front-ends can check before submitting. Also consider adding a `MIN_SELL` constant.
- **Affected code:** `contracts/SimpleAMM.sol:210-270` (sellYES), `contracts/SimpleAMM.sol:275-331` (sellNO)

---

## Low Findings

### [L-1] BinaryMarket.emergencyWithdraw() favors later withdrawers due to rounding dust accumulation

- **Impact:** Negligible (at most a few wei per withdrawal).
- **Likelihood:** Certain (integer division always truncates).
- **Description:** Each `emergencyWithdraw()` truncates by up to 1 wei, leaving rounding dust. Later withdrawers benefit slightly. Documented in L-2 NatDoc. The `sweepDust()` function recovers residual amounts.
- **Recommendation:** Acknowledged. No change needed.
- **Affected code:** `contracts/BinaryMarket.sol:281`

---

### [L-2] MarketFactory.CREATION_FEE and INITIAL_LIQUIDITY are immutable and cannot be updated

- **Impact:** If 1 USDC becomes too expensive/cheap for market creation, the system cannot adapt without redeploying.
- **Likelihood:** Very low.
- **Description:** `CREATION_FEE` and `INITIAL_LIQUIDITY` are set in the constructor and declared as `immutable`. There is no setter function.
- **Recommendation:** Consider making these values owner-configurable (with reasonable bounds), or document that the factory is intended to be redeployed if parameters need to change.
- **Affected code:** `contracts/MarketFactory.sol:43-44`

---

### [L-3] Two-step LP exit after cancellation may confuse users

- **Impact:** UX concern.
- **Likelihood:** Certain (by design).
- **Description:** After cancellation, LPs must: (1) `removeLiquidity()` to get YES+NO tokens, then (2) `BinaryMarket.emergencyWithdraw()` to convert to USDC. This is documented in M-3 NatDoc but may confuse users.
- **Recommendation:** Consider adding a helper function or clear documentation in events/errors that guides users through the two-step process.
- **Affected code:** `contracts/SimpleAMM.sol:422-447`

---

### [L-4] OptimisticOracle does not validate that the market is not cancelled before allowing proposals

- **Impact:** Proposer's bond locked for 3 days if market cancelled between proposal and finalization.
- **Likelihood:** Low.
- **Description:** `proposeOutcome()` checks `market.resolved()` but not `market.cancelled()`. If cancelled while a proposal is in flight, `finalize()` will revert with `MarketCancelled`, and the bond is stuck until `resetProposal()` can be called after `PROPOSAL_TIMEOUT` (3 days).
- **Recommendation:** Add `if (market.cancelled()) revert MarketCancelled();` to `proposeOutcome()`.
- **Affected code:** `contracts/OptimisticOracle.sol:139-157`

---

### [L-5] Losing reserve not zeroed in claimWinnings()

- **Impact:** Cosmetic.
- **Description:** After `claimWinnings()`, the winning reserve is zeroed but the losing reserve retains its value (those tokens are worthless). This is economically correct but confusing.
- **Recommendation:** Zero both reserves in `claimWinnings()` for clarity.
- **Affected code:** `contracts/SimpleAMM.sol:455-485`

---

### [L-6] No USDC decimal validation in MarketFactory constructor

- **Impact:** Edge case if non-6-decimal token used.
- **Likelihood:** Very low (system designed for USDC).
- **Description:** The factory derives fee amounts from `IERC20Metadata.decimals()` without validating the range.
- **Recommendation:** Add `require(decimals == 6, "Only 6-decimal tokens supported")`.
- **Affected code:** `contracts/MarketFactory.sol:63-64`

---

## Informational / Gas Findings

### [I-1] k overflow impossible in practice

The constant product `k = reserveYES * reserveNO` would require ~1.7e32 USDC in each reserve to overflow uint256. Solidity 0.8.20 would revert safely regardless. No action needed.

### [I-2] MockUSDC has unrestricted mint()

Test contract only. Ensure `/contracts/test/` is excluded from production deployments. Consider adding `// TEST ONLY - DO NOT DEPLOY`.

### [I-3] hardhat.config.js exposes PRIVATE_KEY from environment variable

Standard practice but ensure `.env` and `.env.test` are in `.gitignore`. Consider hardware wallet integration for production deployments.

### [I-4] AMM could pre-approve market to max uint in constructor

`usdc.forceApprove(address(market), usdcAmount)` is called every buy/sell/addLiquidity. A one-time `type(uint256).max` approval in the constructor would save ~20k gas per transaction.

### [I-5] CoreDeployer and AMMDeployer use external library functions

These incur delegatecall overhead but are likely chosen to keep the factory contract within the 24KB size limit (since market creation deploys multiple contracts). Acceptable tradeoff.

---

## Test Coverage Analysis

### Strengths

The test suite is comprehensive (215 tests) and covers:
- Market creation and factory mechanics
- Pricing invariant (P(YES) + P(NO) = 1) across multiple operations
- Full end-to-end flows: YES wins, NO wins, disputed resolution
- Emergency withdrawal (before deadline, after deadline, after resolution)
- Minimum bet enforcement
- Sweep dust mechanics
- AMM post-resolution claim and LP withdrawal flow
- Claim order independence
- Pausable mechanics (both BinaryMarket and SimpleAMM)
- Oracle state machine: propose, dispute, finalize, arbitrate
- Dispute timeout reset with bond escalation
- Max reset count (10) enforcement
- Arbitration after market deadline (graceful bond return)
- Cancel market + emergency withdrawal
- LP exit after cancellation (two-step)
- ERC-2612 permit flow
- Transaction deadline enforcement
- H-1 removeLiquidity blocked after resolve
- H-2 sell invariant preservation
- L-3 ZeroMergeAmount guard
- G-1 marketStatus() bundled view
- M-3 resetProposal bond escalation

### Gaps

1. **No fuzz/property-based testing** -- only fixed amounts (1, 5, 10, 50, 100, 500 USDC)
2. **No multi-user stress tests** (10+ users trading simultaneously)
3. **No round-trip loss verification** (buy then sell, exact fee calculation)
4. **No adversarial sync() test** (donation + sync -> arbitrage opportunity)
5. **No concurrent cancellation + dispute path test**
6. **No gas benchmarks** for market creation (deploys 5 contracts)
7. **No test for AMM holding zero winning tokens at resolution**
8. **No test for market creation with different token decimal values**

---

## Architecture Review Notes

### Strengths
- Clean separation of concerns (BinaryMarket, SimpleAMM, OptimisticOracle, MarketFactory)
- Two-phase oracle initialization avoids circular dependency
- Exit paths deliberately not pausable -- strong user-protection guarantee
- Escalating bond mechanism makes oracle griefing exponentially expensive
- `resolvedPool` snapshot prevents claim-order-dependent payouts
- ERC-2612 permit support enables gasless approvals
- `marketStatus()` bundled view saves gas on cross-contract calls

### Concerns
- No upgradeability mechanism. If a critical bug is found post-deployment, the only recourse is deploying a new factory and migrating users.
- PositionToken ownership is effectively locked to BinaryMarket (no transferOwnership call path). Correct but should be documented.
- FPMM constant-product formula means prices cannot reach exactly 0 or 1. Residual liquidity remains on both sides near resolution. Mathematically correct but may confuse users.
- System relies on USDC being a standard ERC-20 without callbacks, fee-on-transfer, or rebasing. Stated in NatDoc but not enforced in code.
