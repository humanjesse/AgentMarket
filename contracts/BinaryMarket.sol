// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/Strings.sol";

/// @title PositionToken — ERC-20 outcome token owned by BinaryMarket
/// @dev The `burn(address, uint256)` function bypasses the standard ERC-20
///      allowance pattern: the owner (BinaryMarket) can burn tokens from any
///      address directly. This is safe because it is only ever called on
///      `msg.sender` inside `merge()` and `claim()`, so users can only burn
///      their own tokens.
///      Supports ERC-2612 permit for gasless approvals.
contract PositionToken is ERC20Permit, Ownable {
    constructor(string memory name, string memory symbol)
        ERC20(name, symbol)
        ERC20Permit(name)
        Ownable(msg.sender)
    {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external onlyOwner {
        _mint(to, amount);
    }

    /// @notice Burn tokens from `from`. Only callable by the owner (BinaryMarket).
    /// @dev No allowance check — see contract-level NatDoc for rationale.
    function burn(address from, uint256 amount) external onlyOwner {
        _burn(from, amount);
    }
}

/// @title BinaryMarket — Core prediction market for YES/NO outcomes
/// @notice Users deposit USDC to mint YES+NO position tokens 1:1. After oracle resolution,
///         winners claim proportional share of the entire pool. Losers get nothing.
///         Only standard ERC-20 tokens supported (no callbacks, fee-on-transfer, rebasing).
///
/// @dev Permissionless — no owner, no pause, no cancel. Entry (mint, merge) and exit
///      (claim, emergencyWithdraw) are always open. The oracle is the only privileged role.
contract BinaryMarket is ReentrancyGuard {
    using SafeERC20 for IERC20;

    // --- Custom Errors ---
    error InvalidAddress();
    error DeadlineMustBeFuture();
    error DeadlineTooFar();
    error BelowMinimumBet();
    error MarketAlreadyResolved();
    error AmountMustBePositive();
    error OnlyOracle();
    error AlreadyResolved();
    error NotResolved();
    error NoWinningTokens();
    error NoWinningTokensExist();
    error PayoutFailed();
    error NotExpired();
    error MarketWasResolved();
    error NoTokens();
    error ResolutionPastDeadline();

    IERC20 public immutable usdc;
    PositionToken public immutable yesToken;
    PositionToken public immutable noToken;
    uint256 public immutable marketId;
    uint256 public constant MIN_BET = 1e6; // 1 USDC
    uint256 public constant MAX_DURATION = 365 days;

    string public question;
    bool public resolved;
    bool public outcome; // true = YES wins, false = NO wins

    // The oracle who can resolve this market
    address public immutable oracle;

    // Resolution deadline — if oracle never resolves, users can withdraw after this
    uint256 public immutable deadline;

    // Track total USDC in the market pool
    uint256 public totalPool;

    // Track total winning tokens at resolution time
    uint256 public totalWinningTokens;

    // Snapshot of totalPool at resolution time (used for fair payout calculation)
    uint256 public resolvedPool;

    event MarketResolved(bool outcome, uint256 resolvedPool, uint256 totalWinningTokens);
    event PositionMinted(address indexed user, uint256 amount);
    event PositionMerged(address indexed user, uint256 amount);
    event WinningsClaimed(address indexed user, uint256 amount, uint256 payout);
    event EmergencyWithdrawal(address indexed user, uint256 payout);

    constructor(
        address _usdc,
        string memory _question,
        address _oracle,
        uint256 _deadline,
        uint256 _marketId
    ) {
        if (_usdc == address(0)) revert InvalidAddress();
        if (_oracle == address(0)) revert InvalidAddress();
        if (_deadline <= block.timestamp) revert DeadlineMustBeFuture();
        if (_deadline > block.timestamp + MAX_DURATION) revert DeadlineTooFar();

        usdc = IERC20(_usdc);
        question = _question;
        oracle = _oracle;
        deadline = _deadline;
        marketId = _marketId;

        // Create the outcome tokens with market-specific symbols
        string memory idStr = Strings.toString(_marketId);
        yesToken = new PositionToken(string.concat("YES: ", _question), string.concat("YES-", idStr));
        noToken = new PositionToken(string.concat("NO: ", _question), string.concat("NO-", idStr));
    }

    // L-2: Reject accidental ETH sends
    receive() external payable { revert(); }

    // 1. MINT: Deposit USDC -> Get YES + NO
    // This is the only way USDC enters the market pool
    function mint(uint256 amount) external nonReentrant {
        if (amount < MIN_BET) revert BelowMinimumBet();
        if (resolved) revert MarketAlreadyResolved();
        usdc.safeTransferFrom(msg.sender, address(this), amount);

        // Add to total pool
        totalPool += amount;

        yesToken.mint(msg.sender, amount);
        noToken.mint(msg.sender, amount);

        emit PositionMinted(msg.sender, amount);
    }

    // 2. MERGE: Burn YES + NO -> Get USDC (only before resolution)
    function merge(uint256 amount) external nonReentrant {
        if (amount == 0) revert AmountMustBePositive();
        if (resolved) revert MarketAlreadyResolved();

        yesToken.burn(msg.sender, amount);
        noToken.burn(msg.sender, amount);

        // Remove from total pool
        totalPool -= amount;

        usdc.safeTransfer(msg.sender, amount);
        emit PositionMerged(msg.sender, amount);
    }

    /// @notice Oracle resolves the market outcome. Must be called before the deadline.
    /// @dev After the deadline, resolution is blocked to prevent a race condition where
    ///      users emergency-withdraw (getting a blended rate) and then the oracle resolves,
    ///      giving remaining winners less than their fair share. If the oracle misses the
    ///      deadline, users must use emergencyWithdraw() instead.
    function resolve(bool _outcome) external {
        if (msg.sender != oracle) revert OnlyOracle();
        if (resolved) revert AlreadyResolved();
        if (block.timestamp > deadline) revert ResolutionPastDeadline();

        resolved = true;
        outcome = _outcome;

        // Record total winning tokens at resolution time
        if (_outcome) {
            totalWinningTokens = yesToken.totalSupply();
        } else {
            totalWinningTokens = noToken.totalSupply();
        }

        // Snapshot pool so all claimants get fair proportional payouts
        resolvedPool = totalPool;

        emit MarketResolved(_outcome, resolvedPool, totalWinningTokens);
    }

    // 4. CLAIM: Burn winning tokens -> Get proportional share of total pool
    // Winners split the ENTIRE pool proportional to their holdings
    function claim() external nonReentrant {
        if (!resolved) revert NotResolved();

        uint256 payout = 0;
        uint256 userWinningTokens = 0;
        bool _outcome = outcome; // cache storage read

        if (_outcome) {
            // YES won
            userWinningTokens = yesToken.balanceOf(msg.sender);
            if (userWinningTokens > 0) {
                yesToken.burn(msg.sender, userWinningTokens);
            }
        } else {
            // NO won
            userWinningTokens = noToken.balanceOf(msg.sender);
            if (userWinningTokens > 0) {
                noToken.burn(msg.sender, userWinningTokens);
            }
        }

        if (userWinningTokens == 0) revert NoWinningTokens();

        // I-1: Cache storage reads to save ~100-200 gas per claim
        uint256 _totalWinningTokens = totalWinningTokens;
        uint256 _resolvedPool = resolvedPool;

        if (_totalWinningTokens == 0) revert NoWinningTokensExist();

        // Calculate proportional payout using resolvedPool snapshot
        // payout = (userWinningTokens / totalWinningTokens) * resolvedPool
        payout = (userWinningTokens * _resolvedPool) / _totalWinningTokens;

        if (payout == 0) revert PayoutFailed();

        // R1: Cap payout to remaining pool to prevent dust from being permanently locked
        if (payout > totalPool) payout = totalPool;

        totalPool -= payout;

        usdc.safeTransfer(msg.sender, payout);

        emit WinningsClaimed(msg.sender, userWinningTokens, payout);
    }

    // View function to preview claim amount
    function previewClaim(address user) external view returns (uint256) {
        if (!resolved) return 0;

        uint256 userWinningTokens;
        if (outcome) {
            userWinningTokens = yesToken.balanceOf(user);
        } else {
            userWinningTokens = noToken.balanceOf(user);
        }

        if (userWinningTokens == 0 || totalWinningTokens == 0) return 0;

        return (userWinningTokens * resolvedPool) / totalWinningTokens;
    }

    // Get total outstanding YES tokens
    function totalYesSupply() external view returns (uint256) {
        return yesToken.totalSupply();
    }

    // Get total outstanding NO tokens
    function totalNoSupply() external view returns (uint256) {
        return noToken.totalSupply();
    }

    // 5. EMERGENCY WITHDRAW: If oracle never resolves, users can withdraw after deadline
    // L-2: Payout uses integer division (totalTokens * totalPool / totalOutstanding),
    // so ~1 wei of rounding dust may remain after the last withdrawal. This is
    // negligible and slightly favours later withdrawers (who benefit from dust
    // left by earlier truncations).
    function emergencyWithdraw() external nonReentrant {
        // M-2 design note: At exactly block.timestamp == deadline, this function is
        // blocked but resolve() still works. This one-second overlap is intentional —
        // it prevents a race where a user emergency-withdraws (blended rate) just as
        // the oracle resolves, which would shortchange remaining winners.
        if (block.timestamp <= deadline) revert NotExpired();
        if (resolved) revert MarketWasResolved();

        uint256 yesBalance = yesToken.balanceOf(msg.sender);
        uint256 noBalance = noToken.balanceOf(msg.sender);
        uint256 totalTokens = yesBalance + noBalance;
        if (totalTokens == 0) revert NoTokens();

        // Each token worth totalPool / totalOutstandingTokens
        uint256 totalOutstanding = yesToken.totalSupply() + noToken.totalSupply();
        uint256 payout = (totalTokens * totalPool) / totalOutstanding;

        // H-1: Cap payout to remaining pool to prevent underflow from rounding drift
        if (payout > totalPool) payout = totalPool;

        // Burn first (CEI pattern)
        if (yesBalance > 0) yesToken.burn(msg.sender, yesBalance);
        if (noBalance > 0) noToken.burn(msg.sender, noBalance);
        totalPool -= payout;

        usdc.safeTransfer(msg.sender, payout);

        emit EmergencyWithdrawal(msg.sender, payout);
    }
}
