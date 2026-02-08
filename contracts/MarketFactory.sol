// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import "@openzeppelin/contracts/access/Ownable2Step.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "./BinaryMarket.sol";
import "./SimpleAMM.sol";
import "./OptimisticOracle.sol";
import "./lib/CoreDeployer.sol";
import "./lib/AMMDeployer.sol";

/// @title MarketFactory — Deploys and registers prediction markets
/// @notice Orchestrates deployment of OptimisticOracle + BinaryMarket + SimpleAMM,
///         bootstraps initial liquidity, and maintains a market registry.
contract MarketFactory is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    // --- Custom Errors ---
    error InvalidAddress();
    error InvalidFeeRecipient();
    error DeadlineMustBeFuture();
    error DeadlineTooFar();
    error WindowMustBePositive();
    error BondMustBePositive();
    error WindowTooLarge();
    error InvalidArbitrator();
    error DeadlineTooCloseToDisputeWindow();
    error EmptyQuestion();
    error QuestionTooLong();
    error BondTooHigh();
    error InvalidDecimals();

    /// @dev allMarkets is append-only and never iterated on-chain.
    ///      For large market counts, off-chain indexing (events) should be used.
    address[] public allMarkets;
    mapping(address => address) public ammForMarket;
    mapping(address => address) public oracleForMarket;

    address public immutable usdc;
    address public feeRecipient;

    uint256 public immutable CREATION_FEE;
    uint256 public immutable INITIAL_LIQUIDITY;

    // Oracle defaults
    uint256 public constant MAX_DISPUTE_WINDOW = 30 days;
    uint256 public constant MAX_BOND_AMOUNT = 10_000e6;
    uint256 public defaultDisputeWindow = 24 hours;
    uint256 public defaultBondAmount;

    event MarketCreated(uint256 indexed marketId, string question, address indexed marketAddress, address ammAddress, address oracle, uint256 deadline);
    event FeeRecipientUpdated(address oldRecipient, address newRecipient);
    event DisputeWindowUpdated(uint256 oldWindow, uint256 newWindow);
    event BondAmountUpdated(uint256 oldAmount, uint256 newAmount);

    constructor(address _usdc, address _feeRecipient) Ownable(msg.sender) {
        if (_usdc == address(0)) revert InvalidAddress();
        if (_feeRecipient == address(0)) revert InvalidFeeRecipient();
        usdc = _usdc;
        feeRecipient = _feeRecipient;

        uint8 decimals = IERC20Metadata(_usdc).decimals();
        if (decimals == 0 || decimals > 18) revert InvalidDecimals();
        uint256 oneUnit = 10**decimals;

        CREATION_FEE = oneUnit;      // 1 USDC
        INITIAL_LIQUIDITY = oneUnit;  // 1 USDC
        defaultBondAmount = 5 * oneUnit;  // 5 USDC
    }

    // L-2: Reject accidental ETH sends
    receive() external payable { revert(); }

    function setFeeRecipient(address _feeRecipient) external onlyOwner {
        if (_feeRecipient == address(0)) revert InvalidFeeRecipient();
        emit FeeRecipientUpdated(feeRecipient, _feeRecipient);
        feeRecipient = _feeRecipient;
    }

    function setDefaultDisputeWindow(uint256 _window) external onlyOwner {
        if (_window == 0) revert WindowMustBePositive();
        if (_window > MAX_DISPUTE_WINDOW) revert WindowTooLarge();
        emit DisputeWindowUpdated(defaultDisputeWindow, _window);
        defaultDisputeWindow = _window;
    }

    function setDefaultBondAmount(uint256 _amount) external onlyOwner {
        if (_amount == 0) revert BondMustBePositive();
        if (_amount > MAX_BOND_AMOUNT) revert BondTooHigh();
        emit BondAmountUpdated(defaultBondAmount, _amount);
        defaultBondAmount = _amount;
    }

    /// @notice Create a market with an optimistic oracle
    /// @param _question The market question
    /// @param _arbitrator The arbitrator address (recommend multisig for production)
    /// @param _deadline Emergency withdrawal deadline for the BinaryMarket
    function createMarket(string memory _question, address _arbitrator, uint256 _deadline) external nonReentrant returns (address marketAddr, address amm, address oracleContract) {
        if (_arbitrator == address(0)) revert InvalidArbitrator();
        if (bytes(_question).length == 0) revert EmptyQuestion();
        if (bytes(_question).length > 256) revert QuestionTooLong();
        // Defense-in-depth: validate deadline at factory level too
        if (_deadline <= block.timestamp) revert DeadlineMustBeFuture();
        if (_deadline > block.timestamp + 365 days) revert DeadlineTooFar();
        if (_deadline < block.timestamp + defaultDisputeWindow) revert DeadlineTooCloseToDisputeWindow();

        uint256 totalCost = CREATION_FEE + INITIAL_LIQUIDITY;
        IERC20(usdc).safeTransferFrom(msg.sender, address(this), totalCost);
        IERC20(usdc).safeTransfer(feeRecipient, CREATION_FEE);

        // 1. Deploy OptimisticOracle first (no market yet)
        OptimisticOracle oracle = CoreDeployer.deployOracle(
            usdc,
            _arbitrator,
            defaultBondAmount,
            defaultDisputeWindow
        );
        oracleContract = address(oracle);

        // 2. Compute market ID before deploy for unique token naming
        uint256 marketId = allMarkets.length;

        // 3. Deploy BinaryMarket with oracle = OptimisticOracle address
        BinaryMarket binaryMarket = CoreDeployer.deployMarket(usdc, _question, oracleContract, _deadline, marketId);
        marketAddr = address(binaryMarket);

        // 4. Wire the oracle to the market (two-phase init)
        oracle.initialize(marketAddr);

        // 5. Deploy FPMM (derives tokens from market)
        SimpleAMM simpleAMM = AMMDeployer.deployAMM(marketAddr, marketId, feeRecipient);
        amm = address(simpleAMM);

        // Bootstrap: approve USDC to AMM, call addLiquidity (AMM mints internally)
        IERC20(usdc).forceApprove(amm, INITIAL_LIQUIDITY);
        simpleAMM.addLiquidity(INITIAL_LIQUIDITY, 0, type(uint256).max);

        // Transfer LP tokens to creator
        IERC20(amm).safeTransfer(msg.sender, simpleAMM.balanceOf(address(this)));

        // Registry
        allMarkets.push(marketAddr);
        ammForMarket[marketAddr] = amm;
        oracleForMarket[marketAddr] = oracleContract;

        emit MarketCreated(marketId, _question, marketAddr, amm, oracleContract, _deadline);
    }

    function getMarketCount() external view returns (uint256) {
        return allMarkets.length;
    }
}
