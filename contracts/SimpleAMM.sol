// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/Strings.sol";
import "./BinaryMarket.sol";

/// @title SimpleAMM — Fixed Product Market Maker (FPMM)
/// @notice Single YES/NO constant-product pool. Users interact with USDC only.
///         The AMM routes through BinaryMarket.mint/merge to convert between
///         USDC and position tokens internally.
///
///         Invariant: reserveYES * reserveNO = k
///         Prices:    P(YES) = reserveNO / (reserveYES + reserveNO)
///                    P(NO)  = reserveYES / (reserveYES + reserveNO)
///                    P(YES) + P(NO) = 1  ← always enforced
///
///         Only standard ERC-20 tokens supported (no callbacks, fee-on-transfer, rebasing).
///
/// @dev Permissionless — no owner, no pause. Entry (buy, sell, addLiquidity) and exit
///      (removeLiquidity, claimWinnings, withdrawAfterResolution) are always open.
contract SimpleAMM is ERC20Permit, ReentrancyGuard {
    using SafeERC20 for IERC20;

    // --- Custom Errors ---
    error InvalidMarket();
    error BelowMinimumBet();
    error NoLiquidity();
    error SlippageLimitReached();
    error ZeroOutput();
    error ZeroAmount();
    error InsufficientShares();
    error ZeroSharesOut();
    error ZeroAmountsOut();
    error MarketNotResolved();
    error AlreadyClaimed();
    error CallClaimWinningsFirst();
    error ZeroMergeAmount();
    error InsufficientReserve();
    error MarketAlreadyResolved();
    error TransactionExpired();
    error UseWithdrawAfterResolution();

    BinaryMarket public immutable market;
    IERC20 public immutable usdc;
    IERC20 public immutable yesToken;
    IERC20 public immutable noToken;
    address public immutable feeRecipient;

    uint256 public reserveYES;
    uint256 public reserveNO;

    uint256 private constant FEE_NUMERATOR = 997;
    uint256 private constant FEE_DENOMINATOR = 1000;
    uint256 public constant PROTOCOL_FEE_NUMERATOR = 1;
    uint256 public constant PROTOCOL_FEE_DENOMINATOR = 1000;
    uint256 public constant MIN_BET = 1e6; // 1 USDC
    uint256 public constant MINIMUM_LIQUIDITY = 1000;

    bool public winningsClaimed;
    uint256 public claimedUSDC;

    modifier checkDeadline(uint256 deadline) {
        if (block.timestamp > deadline) revert TransactionExpired();
        _;
    }

    event Buy(address indexed user, bool isYes, uint256 usdcIn, uint256 tokensOut, uint256 reserveYESAfter, uint256 reserveNOAfter);
    event Sell(address indexed user, bool isYes, uint256 tokensIn, uint256 usdcOut, uint256 reserveYESAfter, uint256 reserveNOAfter);
    event LiquidityAdded(address indexed provider, uint256 usdcAmount, uint256 shares);
    event LiquidityRemoved(address indexed provider, uint256 shares, uint256 yesOut, uint256 noOut);
    event WinningsClaimedFromMarket(address indexed caller, uint256 usdcReceived);
    event WithdrawnAfterResolution(address indexed provider, uint256 shares, uint256 usdcOut);
    event ProtocolFeeCollected(address indexed recipient, uint256 amount);

    constructor(
        address _market,
        uint256 _marketId,
        address _feeRecipient
    )
        ERC20(
            string.concat("FPMM LP #", Strings.toString(_marketId)),
            string.concat("FPMM-LP-", Strings.toString(_marketId))
        )
        ERC20Permit(string.concat("FPMM LP #", Strings.toString(_marketId)))
    {
        if (_market == address(0)) revert InvalidMarket();
        if (_feeRecipient == address(0)) revert InvalidMarket();
        market = BinaryMarket(payable(_market));
        usdc = market.usdc();
        yesToken = IERC20(address(market.yesToken()));
        noToken = IERC20(address(market.noToken()));
        feeRecipient = _feeRecipient;

        // I-4: Max USDC approval for market — avoids per-call forceApprove overhead
        usdc.forceApprove(address(market), type(uint256).max);
    }

    // L-2: Reject accidental ETH sends
    receive() external payable { revert(); }

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    /// @dev Single STATICCALL to check market resolution.
    function _requireMarketActive() internal view {
        if (market.resolved()) revert MarketAlreadyResolved();
    }

    // ============================================================
    //                         BUY
    // ============================================================

    /// @notice Buy YES tokens with USDC
    /// @param usdcAmount Amount of USDC to spend (protocol fee deducted before swap)
    /// @param minTokensOut Minimum YES tokens to receive (slippage protection)
    function buyYES(uint256 usdcAmount, uint256 minTokensOut, uint256 deadline) external nonReentrant checkDeadline(deadline) returns (uint256 tokensOut) {
        _requireMarketActive();
        uint256 _reserveYES = reserveYES;
        uint256 _reserveNO = reserveNO;
        if (_reserveYES == 0 || _reserveNO == 0) revert NoLiquidity();

        // Take USDC from user
        usdc.safeTransferFrom(msg.sender, address(this), usdcAmount);

        // Deduct protocol fee from input
        uint256 protocolFee = (usdcAmount * PROTOCOL_FEE_NUMERATOR) / PROTOCOL_FEE_DENOMINATOR;
        if (protocolFee > 0) {
            usdc.safeTransfer(feeRecipient, protocolFee);
            emit ProtocolFeeCollected(feeRecipient, protocolFee);
        }
        uint256 swapAmount = usdcAmount - protocolFee;

        // M-5: Validate post-fee amount against MIN_BET so users get a clear revert
        // instead of a confusing inner-contract error from market.mint()
        if (swapAmount < MIN_BET) revert BelowMinimumBet();

        // Mint YES + NO via BinaryMarket
        market.mint(swapAmount);

        // All minted NO goes to reserve, compute new YES reserve via invariant
        uint256 k = _reserveYES * _reserveNO;
        uint256 newNO = _reserveNO + swapAmount;
        uint256 newYES = k / newNO;

        // Gross output before fee
        uint256 grossOut = _reserveYES + swapAmount - newYES;
        // Apply 0.3% fee: user gets 99.7%, fee stays in reserves
        tokensOut = (grossOut * FEE_NUMERATOR) / FEE_DENOMINATOR;

        if (tokensOut < minTokensOut) revert SlippageLimitReached();
        if (tokensOut == 0) revert ZeroOutput();

        // Update reserves (fee tokens remain, so k grows slightly)
        reserveNO = newNO;
        reserveYES = _reserveYES + swapAmount - tokensOut;

        // Send YES tokens to user
        yesToken.safeTransfer(msg.sender, tokensOut);

        emit Buy(msg.sender, true, usdcAmount, tokensOut, reserveYES, reserveNO);
    }

    /// @notice Buy NO tokens with USDC
    /// @param usdcAmount Amount of USDC to spend (protocol fee deducted before swap)
    /// @param minTokensOut Minimum NO tokens to receive (slippage protection)
    function buyNO(uint256 usdcAmount, uint256 minTokensOut, uint256 deadline) external nonReentrant checkDeadline(deadline) returns (uint256 tokensOut) {
        _requireMarketActive();
        uint256 _reserveYES = reserveYES;
        uint256 _reserveNO = reserveNO;
        if (_reserveYES == 0 || _reserveNO == 0) revert NoLiquidity();

        // Take USDC from user
        usdc.safeTransferFrom(msg.sender, address(this), usdcAmount);

        // Deduct protocol fee from input
        uint256 protocolFee = (usdcAmount * PROTOCOL_FEE_NUMERATOR) / PROTOCOL_FEE_DENOMINATOR;
        if (protocolFee > 0) {
            usdc.safeTransfer(feeRecipient, protocolFee);
            emit ProtocolFeeCollected(feeRecipient, protocolFee);
        }
        uint256 swapAmount = usdcAmount - protocolFee;

        // M-5: Validate post-fee amount against MIN_BET so users get a clear revert
        // instead of a confusing inner-contract error from market.mint()
        if (swapAmount < MIN_BET) revert BelowMinimumBet();

        // Mint YES + NO via BinaryMarket
        market.mint(swapAmount);

        // All minted YES goes to reserve, compute new NO reserve via invariant
        uint256 k = _reserveYES * _reserveNO;
        uint256 newYES = _reserveYES + swapAmount;
        uint256 newNO = k / newYES;

        // Gross output before fee
        uint256 grossOut = _reserveNO + swapAmount - newNO;
        // Apply 0.3% fee
        tokensOut = (grossOut * FEE_NUMERATOR) / FEE_DENOMINATOR;

        if (tokensOut < minTokensOut) revert SlippageLimitReached();
        if (tokensOut == 0) revert ZeroOutput();

        // Update reserves
        reserveYES = newYES;
        reserveNO = _reserveNO + swapAmount - tokensOut;

        // Send NO tokens to user
        noToken.safeTransfer(msg.sender, tokensOut);

        emit Buy(msg.sender, false, usdcAmount, tokensOut, reserveYES, reserveNO);
    }

    // ============================================================
    //                         SELL
    // ============================================================

    /// @notice Sell YES tokens for USDC
    /// @param tokenAmount Amount of YES tokens to sell
    /// @param minUsdcOut Minimum USDC to receive (slippage protection)
    function sellYES(uint256 tokenAmount, uint256 minUsdcOut, uint256 deadline) external nonReentrant checkDeadline(deadline) returns (uint256 usdcOut) {
        _requireMarketActive();
        if (tokenAmount == 0) revert ZeroAmount();
        uint256 _reserveYES = reserveYES;
        uint256 _reserveNO = reserveNO;
        if (_reserveYES == 0 || _reserveNO == 0) revert NoLiquidity();

        // Take YES tokens from user
        yesToken.safeTransferFrom(msg.sender, address(this), tokenAmount);

        // Apply 0.3% fee on input
        uint256 effective = (tokenAmount * FEE_NUMERATOR) / FEE_DENOMINATOR;

        // Solve for R (amount of complete sets to merge):
        // (reserveYES + effective - R)(reserveNO - R) = reserveYES * reserveNO
        // R = [(a + b) - sqrt((a - b)^2 + 4k)] / 2
        // where a = reserveYES + effective, b = reserveNO, k = reserveYES * reserveNO
        uint256 a = _reserveYES + effective;
        uint256 b = _reserveNO;
        uint256 k = _reserveYES * _reserveNO;

        uint256 diff;
        if (a >= b) {
            diff = a - b;
        } else {
            diff = b - a;
        }
        uint256 discriminant = diff * diff + 4 * k;
        uint256 sqrtDisc = Math.sqrt(discriminant);
        uint256 R = (a + b - sqrtDisc) / 2;

        if (R == 0) revert ZeroMergeAmount();
        if (R > _reserveNO) revert InsufficientReserve();

        // H-2: Guard against sqrt floor truncation making R ~1 wei too large.
        // If the post-trade product is below k, reduce R by 1 to preserve invariant.
        {
            uint256 newResYES = _reserveYES + effective - R;
            uint256 newResNO = _reserveNO - R;
            if (newResYES * newResNO < k) R -= 1;
        }

        // L-3: H-2 guard can reduce R from 1 to 0. Revert here with a clear error
        // instead of letting market.merge(0) revert with AmountMustBePositive.
        if (R == 0) revert ZeroMergeAmount();

        // H-2: Check slippage before merge to save gas on revert
        uint256 protocolFee = (R * PROTOCOL_FEE_NUMERATOR) / PROTOCOL_FEE_DENOMINATOR;
        usdcOut = R - protocolFee;
        if (usdcOut < minUsdcOut) revert SlippageLimitReached();

        // H-1: Interactions before effects (CEI defense-in-depth; nonReentrant also present)
        // merge() calls burn() which is onlyOwner — no ERC20 approval needed
        market.merge(R);

        // Send protocol fee and USDC to respective parties
        if (protocolFee > 0) {
            usdc.safeTransfer(feeRecipient, protocolFee);
            emit ProtocolFeeCollected(feeRecipient, protocolFee);
        }
        usdc.safeTransfer(msg.sender, usdcOut);

        // Update reserves after interactions: fee tokens (tokenAmount - effective) stay in YES reserve
        reserveYES = _reserveYES + tokenAmount - R;
        reserveNO = _reserveNO - R;

        emit Sell(msg.sender, true, tokenAmount, usdcOut, reserveYES, reserveNO);
    }

    /// @notice Sell NO tokens for USDC
    /// @param tokenAmount Amount of NO tokens to sell
    /// @param minUsdcOut Minimum USDC to receive (slippage protection)
    function sellNO(uint256 tokenAmount, uint256 minUsdcOut, uint256 deadline) external nonReentrant checkDeadline(deadline) returns (uint256 usdcOut) {
        _requireMarketActive();
        if (tokenAmount == 0) revert ZeroAmount();
        uint256 _reserveYES = reserveYES;
        uint256 _reserveNO = reserveNO;
        if (_reserveYES == 0 || _reserveNO == 0) revert NoLiquidity();

        // Take NO tokens from user
        noToken.safeTransferFrom(msg.sender, address(this), tokenAmount);

        // Apply 0.3% fee on input
        uint256 effective = (tokenAmount * FEE_NUMERATOR) / FEE_DENOMINATOR;

        // Mirror of sellYES: solve for R
        uint256 a = _reserveNO + effective;
        uint256 b = _reserveYES;
        uint256 k = _reserveYES * _reserveNO;

        uint256 diff;
        if (a >= b) {
            diff = a - b;
        } else {
            diff = b - a;
        }
        uint256 discriminant = diff * diff + 4 * k;
        uint256 sqrtDisc = Math.sqrt(discriminant);
        uint256 R = (a + b - sqrtDisc) / 2;

        if (R == 0) revert ZeroMergeAmount();
        if (R > _reserveYES) revert InsufficientReserve();

        // H-2: Guard against sqrt floor truncation making R ~1 wei too large.
        {
            uint256 newResNO = _reserveNO + effective - R;
            uint256 newResYES = _reserveYES - R;
            if (newResYES * newResNO < k) R -= 1;
        }

        // L-3: H-2 guard can reduce R from 1 to 0. Revert here with a clear error
        // instead of letting market.merge(0) revert with AmountMustBePositive.
        if (R == 0) revert ZeroMergeAmount();

        // H-2: Check slippage before merge to save gas on revert
        uint256 protocolFee = (R * PROTOCOL_FEE_NUMERATOR) / PROTOCOL_FEE_DENOMINATOR;
        usdcOut = R - protocolFee;
        if (usdcOut < minUsdcOut) revert SlippageLimitReached();

        // H-1: Interactions before effects (CEI defense-in-depth; nonReentrant also present)
        // merge() calls burn() which is onlyOwner — no ERC20 approval needed
        market.merge(R);

        // Send protocol fee and USDC to respective parties
        if (protocolFee > 0) {
            usdc.safeTransfer(feeRecipient, protocolFee);
            emit ProtocolFeeCollected(feeRecipient, protocolFee);
        }
        usdc.safeTransfer(msg.sender, usdcOut);

        // Update reserves after interactions
        reserveNO = _reserveNO + tokenAmount - R;
        reserveYES = _reserveYES - R;

        emit Sell(msg.sender, false, tokenAmount, usdcOut, reserveYES, reserveNO);
    }

    // ============================================================
    //                       LIQUIDITY
    // ============================================================

    /// @notice Add liquidity by depositing USDC. Mints YES+NO internally.
    ///         On imbalanced pools, new LPs receive shares proportional to the
    ///         more constrained reserve. Surplus tokens are absorbed into reserves
    ///         benefiting existing LPs. Use minShares to protect against dilution.
    /// @param usdcAmount Amount of USDC to deposit
    /// @param minShares Minimum LP shares to receive (slippage protection)
    /// @dev M-1: On imbalanced pools, new LPs receive fewer shares than their full economic
    ///      contribution. The surplus from minting (mintAmount > max(yesAdd, noAdd)) is absorbed
    ///      into reserves, benefiting all existing LPs. This is inherent to the FPMM
    ///      constant-product design (same tradeoff as Gnosis conditional tokens). Changing the
    ///      share math to credit surplus would enable donation attacks. Use `minShares` to
    ///      protect against unexpected dilution.
    function addLiquidity(uint256 usdcAmount, uint256 minShares, uint256 deadline) external nonReentrant checkDeadline(deadline) returns (uint256 shares) {
        _requireMarketActive();
        if (usdcAmount == 0) revert ZeroAmount();

        // Take USDC from user
        usdc.safeTransferFrom(msg.sender, address(this), usdcAmount);

        uint256 totalLiquidity = totalSupply();

        if (totalLiquidity == 0) {
            // First deposit: mint full amount, equal reserves, lock MINIMUM_LIQUIDITY
            market.mint(usdcAmount);
            reserveYES += usdcAmount;
            reserveNO += usdcAmount;
            shares = usdcAmount - MINIMUM_LIQUIDITY;
            _mint(address(1), MINIMUM_LIQUIDITY); // Permanently locked dead shares
        } else {
            // Calculate shares constrained by the smaller reserve ratio
            uint256 sharesByYES = (usdcAmount * totalLiquidity) / reserveYES;
            uint256 sharesByNO = (usdcAmount * totalLiquidity) / reserveNO;
            shares = Math.min(sharesByYES, sharesByNO);

            // Calculate proportional amounts needed for each reserve
            uint256 yesAdd = (shares * reserveYES) / totalLiquidity;
            uint256 noAdd = (shares * reserveNO) / totalLiquidity;

            // Only mint the amount we actually need (max of the two adds)
            uint256 mintAmount = Math.max(yesAdd, noAdd);

            // Cap mintAmount to prevent underflow from rounding
            if (mintAmount > usdcAmount) mintAmount = usdcAmount;

            // L-2: Revert early with a clear error if mintAmount is below BinaryMarket.MIN_BET,
            // instead of letting market.mint() revert with a confusing BelowMinimumBet error
            // that appears to come from the wrong contract.
            if (mintAmount < MIN_BET) revert BelowMinimumBet();

            // Refund excess USDC to user instead of leaking position tokens
            uint256 excessUSDC = usdcAmount - mintAmount;
            if (excessUSDC > 0) usdc.safeTransfer(msg.sender, excessUSDC);

            // Mint only what's needed
            market.mint(mintAmount);

            // Add proportional amounts to reserves
            reserveYES += yesAdd;
            reserveNO += noAdd;

            // Auto-absorb surplus from minting into reserves.
            // market.mint(mintAmount) created mintAmount of BOTH YES and NO,
            // but only yesAdd/noAdd were added above. The remaining surplus
            // is from OUR mint (not external donations), so absorbing it is safe.
            // Shares were already computed on old reserves (line 364).
            uint256 surplusYES = mintAmount - yesAdd;
            uint256 surplusNO = mintAmount - noAdd;
            if (surplusYES > 0) reserveYES += surplusYES;
            if (surplusNO > 0) reserveNO += surplusNO;
        }

        if (shares == 0) revert ZeroSharesOut();
        if (shares < minShares) revert SlippageLimitReached();
        _mint(msg.sender, shares);

        emit LiquidityAdded(msg.sender, usdcAmount, shares);
    }

    /// @notice Remove liquidity. Returns proportional YES + NO tokens.
    /// @dev Not pausable — users must always be able to exit.
    /// @param shares Amount of LP shares to burn
    function removeLiquidity(uint256 shares) external nonReentrant returns (uint256 yesOut, uint256 noOut) {
        // H-1: Block removeLiquidity after resolution to prevent LP from extracting
        // winning tokens and then calling market.claim() directly, bypassing fair
        // withdrawAfterResolution() distribution.
        if (market.resolved()) revert UseWithdrawAfterResolution();
        if (winningsClaimed) revert UseWithdrawAfterResolution();
        if (shares == 0) revert ZeroAmount();
        if (balanceOf(msg.sender) < shares) revert InsufficientShares();

        uint256 totalLiquidity = totalSupply();

        yesOut = (shares * reserveYES) / totalLiquidity;
        noOut = (shares * reserveNO) / totalLiquidity;

        if (yesOut == 0 && noOut == 0) revert ZeroAmountsOut();

        _burn(msg.sender, shares);
        reserveYES -= yesOut;
        reserveNO -= noOut;

        if (yesOut > 0) yesToken.safeTransfer(msg.sender, yesOut);
        if (noOut > 0) noToken.safeTransfer(msg.sender, noOut);

        emit LiquidityRemoved(msg.sender, shares, yesOut, noOut);
    }

    // ============================================================
    //                   POST-RESOLUTION
    // ============================================================

    /// @notice Claim winning tokens held by AMM from the resolved market
    function claimWinnings() external nonReentrant {
        if (!market.resolved()) revert MarketNotResolved();
        if (winningsClaimed) revert AlreadyClaimed();
        winningsClaimed = true;

        uint256 winningBalance;
        if (market.outcome()) {
            winningBalance = yesToken.balanceOf(address(this));
        } else {
            winningBalance = noToken.balanceOf(address(this));
        }

        // M-3: Zero reserves in all paths — losing tokens have zero value
        reserveYES = 0;
        reserveNO = 0;

        if (winningBalance == 0) {
            // M-3: Even with 0 winning tokens, residual USDC from sell merges
            // may be sitting in the contract. Include it so it's not permanently locked.
            claimedUSDC = usdc.balanceOf(address(this));
            emit WinningsClaimedFromMarket(msg.sender, claimedUSDC);
            return;
        }

        market.claim();
        // M-3: Use total balance (not delta) to include residual USDC from merges
        claimedUSDC = usdc.balanceOf(address(this));

        emit WinningsClaimedFromMarket(msg.sender, claimedUSDC);
    }

    /// @notice LPs withdraw proportional USDC after claimWinnings has been called
    /// @dev M-3: MINIMUM_LIQUIDITY dead shares (minted to address(1) on first deposit)
    ///      permanently lock a negligible amount of USDC (~1000 units / 0.001 USDC).
    ///      This is the standard Uniswap V2 anti-grief tradeoff and is not recoverable.
    function withdrawAfterResolution(uint256 shares) external nonReentrant returns (uint256 usdcOut) {
        if (!winningsClaimed) revert CallClaimWinningsFirst();
        if (shares == 0) revert ZeroAmount();
        if (balanceOf(msg.sender) < shares) revert InsufficientShares();

        uint256 totalLiquidity = totalSupply();
        usdcOut = (shares * claimedUSDC) / totalLiquidity;

        _burn(msg.sender, shares);
        claimedUSDC -= usdcOut;

        if (usdcOut > 0) usdc.safeTransfer(msg.sender, usdcOut);

        emit WithdrawnAfterResolution(msg.sender, shares, usdcOut);
    }

    // ============================================================
    //                         VIEWS
    // ============================================================

    /// @notice Price of YES token in 1e18 scale
    function priceYES() external view returns (uint256) {
        if (reserveYES == 0 && reserveNO == 0) return 0;
        return (reserveNO * 1e18) / (reserveYES + reserveNO);
    }

    /// @notice Price of NO token in 1e18 scale
    function priceNO() external view returns (uint256) {
        if (reserveYES == 0 && reserveNO == 0) return 0;
        return (reserveYES * 1e18) / (reserveYES + reserveNO);
    }

    /// @notice Minimum USDC deposit for addLiquidity that won't revert.
    /// @dev Returns max(ceil(maxReserve * MIN_BET / minReserve), MIN_BET). Helps callers
    ///      avoid unexpected reverts on imbalanced pools where mintAmount rounds below MIN_BET.
    ///      This is an approximation — callers should add a small buffer for rounding safety.
    function minLiquidityDeposit() external view returns (uint256) {
        uint256 totalLiquidity = totalSupply();
        if (totalLiquidity == 0) return MIN_BET;

        uint256 maxReserve = reserveYES > reserveNO ? reserveYES : reserveNO;
        uint256 minReserve = reserveYES < reserveNO ? reserveYES : reserveNO;

        if (minReserve == 0) return type(uint256).max; // Pool is fully drained on one side

        // shares = usdcAmount * totalLiquidity / maxReserve
        // mintAmount = max(yesAdd, noAdd) = shares * maxReserve / totalLiquidity ≈ usdcAmount
        // But we need mintAmount >= MIN_BET, so usdcAmount >= MIN_BET.
        // Also need shares >= 1, so usdcAmount >= ceil(maxReserve / totalLiquidity).
        uint256 minForShares = (maxReserve + totalLiquidity - 1) / totalLiquidity;
        return minForShares > MIN_BET ? minForShares : MIN_BET;
    }
}
