// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "./BinaryMarket.sol";

/// @title OptimisticOracle — Self-contained optimistic oracle for BinaryMarket resolution
/// @notice Anyone can propose an outcome by posting a USDC bond. If unchallenged during the
///         dispute window, the proposal finalizes and resolves the market. If challenged,
///         a designated arbitrator makes the final call. Winner gets both bonds.
///
/// State machine:
///   Open → Proposed → Finalized        (unchallenged — happy path)
///   Open → Proposed → Disputed → Resolved  (challenged — arbitrator decides)
///
/// @dev If the oracle enters Disputed state and the arbitrator never calls arbitrate(),
///      the oracle remains permanently stuck. This is mitigated by:
///      1. BinaryMarket.emergencyWithdraw() allows users to exit after the market deadline.
///      2. Bond funds (2x bondAmount) remain locked in the oracle contract permanently.
///      A future version could add a disputeTimeout that resets the oracle to Open state
///      and returns both bonds, but emergency withdrawal provides the user exit path for V1.
///
///      If arbitrate() is called after the market deadline, the oracle gracefully returns
///      both bonds and emits ArbitrationExpired. The market remains unresolved and users
///      exit via emergencyWithdraw().
contract OptimisticOracle is ReentrancyGuard {
    using SafeERC20 for IERC20;

    // --- Custom Errors ---
    error InvalidAddress();
    error BondMustBePositive();
    error WindowMustBePositive();
    error OnlyFactory();
    error AlreadyInitialized();
    error NotInitialized();
    error NotOpen();
    error MarketAlreadyResolved();
    error NotProposed();
    error DisputeWindowClosed();
    error ProposerCannotSelfDispute();
    error DisputeWindowStillOpen();
    error OnlyArbitrator();
    error NotDisputed();
    error ProposalTooLate();
    error DisputeTimeoutNotReached();
    error ProposalTimeoutNotReached();
    error InsufficientBondForReset();
    error MaxResetsReached();
    error BondOverflow();

    enum State { Open, Proposed, Disputed, Resolved }

    uint256 public constant DISPUTE_TIMEOUT = 7 days;
    uint256 public constant PROPOSAL_TIMEOUT = 3 days;
    uint256 public constant MAX_RESET_COUNT = 10;

    // --- Immutable config ---
    IERC20 public immutable usdc;
    address public immutable arbitrator;
    uint256 public immutable bondAmount;
    uint256 public immutable disputeWindow; // seconds
    address public immutable factory;

    // --- Two-phase initialization ---
    BinaryMarket public market;
    bool public initialized;

    // --- State ---
    State public state;

    // --- Proposal ---
    address public proposer;
    bool public proposedOutcome;
    uint256 public disputeDeadline;

    // --- Proposal timestamp (for resetProposal timeout) ---
    uint256 public proposalTimestamp;

    // --- Dispute ---
    address public challenger;
    uint8 public resetCount; // G-3: packed with challenger (20 bytes + 1 byte = 1 slot)
    uint256 public disputeTimestamp;

    // --- Deposited bond tracking (M-4) ---
    uint256 public proposerBondDeposited;
    uint256 public challengerBondDeposited;

    // --- Events ---
    event Initialized(address indexed market);
    event OutcomeProposed(address indexed proposer, bool outcome, uint256 disputeDeadline);
    event ProposalDisputed(address indexed challenger);
    event Finalized(bool outcome, address indexed proposer);
    event Arbitrated(bool outcome, address indexed winner, address indexed loser);
    event DisputeReset(address indexed proposer, address indexed challenger);
    event ProposalReset(address indexed proposer, uint256 bondReturned);
    event ArbitrationExpired(address indexed proposer, address indexed challenger, uint256 bondReturned);

    constructor(
        address _usdc,
        address _arbitrator,
        uint256 _bondAmount,
        uint256 _disputeWindow
    ) {
        if (_usdc == address(0)) revert InvalidAddress();
        if (_arbitrator == address(0)) revert InvalidAddress();
        if (_bondAmount == 0) revert BondMustBePositive();
        if (_disputeWindow == 0) revert WindowMustBePositive();
        if (_bondAmount > type(uint256).max / (2 ** MAX_RESET_COUNT)) revert BondOverflow();

        usdc = IERC20(_usdc);
        arbitrator = _arbitrator;
        bondAmount = _bondAmount;
        disputeWindow = _disputeWindow;
        factory = msg.sender;

        state = State.Open;
    }

    // L-2: Reject accidental ETH sends
    receive() external payable { revert(); }

    /// @notice Factory calls this once after deploying the BinaryMarket
    function initialize(address _market) external {
        if (msg.sender != factory) revert OnlyFactory();
        if (initialized) revert AlreadyInitialized();
        if (_market == address(0)) revert InvalidAddress();

        market = BinaryMarket(payable(_market));
        initialized = true;

        emit Initialized(_market);
    }

    // ============================================================
    //                      PROPOSE
    // ============================================================

    /// @notice Propose an outcome by posting a USDC bond
    /// @param _outcome true = YES wins, false = NO wins
    function proposeOutcome(bool _outcome) external nonReentrant {
        if (!initialized) revert NotInitialized();
        if (state != State.Open) revert NotOpen();
        if (market.resolved()) revert MarketAlreadyResolved();
        if (block.timestamp + disputeWindow >= market.deadline()) revert ProposalTooLate();

        // Take bond from proposer (escalates after each reset)
        uint256 requiredBond = currentBond();
        usdc.safeTransferFrom(msg.sender, address(this), requiredBond);
        proposerBondDeposited = requiredBond;

        proposer = msg.sender;
        proposedOutcome = _outcome;
        disputeDeadline = block.timestamp + disputeWindow;
        proposalTimestamp = block.timestamp;
        state = State.Proposed;

        emit OutcomeProposed(msg.sender, _outcome, disputeDeadline);
    }

    // ============================================================
    //                      DISPUTE
    // ============================================================

    /// @notice Challenge the proposed outcome by posting a counter-bond
    function disputeProposal() external nonReentrant {
        if (state != State.Proposed) revert NotProposed();
        if (block.timestamp > disputeDeadline) revert DisputeWindowClosed();
        if (msg.sender == proposer) revert ProposerCannotSelfDispute();

        // Take counter-bond from challenger (matches escalated bond)
        uint256 requiredBond = currentBond();
        usdc.safeTransferFrom(msg.sender, address(this), requiredBond);
        challengerBondDeposited = requiredBond;

        challenger = msg.sender;
        disputeTimestamp = block.timestamp;
        state = State.Disputed;

        emit ProposalDisputed(msg.sender);
    }

    // ============================================================
    //                      FINALIZE (unchallenged)
    // ============================================================

    /// @notice Finalize an unchallenged proposal after the dispute window
    function finalize() external nonReentrant {
        if (state != State.Proposed) revert NotProposed();
        if (block.timestamp <= disputeDeadline) revert DisputeWindowStillOpen();

        // CEI: update state before external calls
        state = State.Resolved;

        // Resolve the market
        market.resolve(proposedOutcome);

        // Refund bond to proposer (stored deposited amount, not recomputed)
        usdc.safeTransfer(proposer, proposerBondDeposited);

        emit Finalized(proposedOutcome, proposer);
    }

    // ============================================================
    //                      ARBITRATE (disputed)
    // ============================================================

    /// @notice Arbitrator makes the final call on a disputed proposal
    /// @param _outcome The true outcome as determined by the arbitrator
    /// @dev If the market deadline has passed, resolution is impossible — both bonds
    ///      are returned and the market remains unresolved (users use emergencyWithdraw).
    function arbitrate(bool _outcome) external nonReentrant {
        if (msg.sender != arbitrator) revert OnlyArbitrator();
        if (state != State.Disputed) revert NotDisputed();

        // CEI: update state before external calls
        state = State.Resolved;

        uint256 _proposerBond = proposerBondDeposited;
        uint256 _challengerBond = challengerBondDeposited;

        // If market deadline passed, resolution is impossible — return both bonds
        if (block.timestamp > market.deadline()) {
            usdc.safeTransfer(proposer, _proposerBond);
            usdc.safeTransfer(challenger, _challengerBond);
            emit ArbitrationExpired(proposer, challenger, _proposerBond);
            return;
        }

        // Resolve the market
        market.resolve(_outcome);

        // Determine winner and loser
        // If arbitrator agrees with proposer, proposer wins both bonds
        // If arbitrator disagrees, challenger wins both bonds
        uint256 totalBonds = _proposerBond + _challengerBond;
        if (_outcome == proposedOutcome) {
            usdc.safeTransfer(proposer, totalBonds);
            emit Arbitrated(_outcome, proposer, challenger);
        } else {
            usdc.safeTransfer(challenger, totalBonds);
            emit Arbitrated(_outcome, challenger, proposer);
        }
    }

    // ============================================================
    //                      DISPUTE TIMEOUT RESET
    // ============================================================

    /// @notice Reset a stuck dispute after DISPUTE_TIMEOUT (7 days). Returns both bonds.
    /// @dev M-4 accepted risk: After MAX_RESET_COUNT (10) resets, if the arbitrator key is
    ///      lost, bonds from the final dispute cycle are permanently stuck. This is mitigated
    ///      by the exponentially escalating bond (1024x base at the cap), making 10 resets
    ///      extremely unlikely. The arbitrator can always call arbitrate() to recover bonds
    ///      and resolve the market. Users can still exit via BinaryMarket.emergencyWithdraw()
    ///      after the market deadline regardless of oracle state.
    function resetDispute() external nonReentrant {
        if (state != State.Disputed) revert NotDisputed();
        if (block.timestamp < disputeTimestamp + DISPUTE_TIMEOUT) revert DisputeTimeoutNotReached();
        if (resetCount >= MAX_RESET_COUNT) revert MaxResetsReached();

        address _proposer = proposer;
        address _challenger = challenger;
        uint256 _proposerBond = proposerBondDeposited;
        uint256 _challengerBond = challengerBondDeposited;

        state = State.Open;
        proposer = address(0);
        challenger = address(0);
        proposedOutcome = false;
        disputeDeadline = 0;
        proposalTimestamp = 0;
        disputeTimestamp = 0;
        proposerBondDeposited = 0;
        challengerBondDeposited = 0;
        resetCount++;

        usdc.safeTransfer(_proposer, _proposerBond);
        usdc.safeTransfer(_challenger, _challengerBond);

        emit DisputeReset(_proposer, _challenger);
    }

    // ============================================================
    //                      PROPOSAL TIMEOUT RESET
    // ============================================================

    /// @notice Reset a stuck proposal after PROPOSAL_TIMEOUT (3 days). Returns proposer's bond.
    /// @dev M-3: Increments resetCount to make repeated propose→reset griefing cycles
    ///      exponentially expensive (bond escalates 2x per reset). Without this, an attacker
    ///      could cycle propose→wait 3 days→reset indefinitely at base bond cost.
    function resetProposal() external nonReentrant {
        if (state != State.Proposed) revert NotProposed();
        if (block.timestamp < proposalTimestamp + PROPOSAL_TIMEOUT) revert ProposalTimeoutNotReached();
        if (resetCount >= MAX_RESET_COUNT) revert MaxResetsReached();

        address _proposer = proposer;
        uint256 _proposerBond = proposerBondDeposited;

        state = State.Open;
        proposer = address(0);
        proposedOutcome = false;
        disputeDeadline = 0;
        proposalTimestamp = 0;
        proposerBondDeposited = 0;
        resetCount++;

        usdc.safeTransfer(_proposer, _proposerBond);
        emit ProposalReset(_proposer, _proposerBond);
    }

    // ============================================================
    //                      VIEWS
    // ============================================================

    /// @notice Current bond amount (escalates after each dispute reset)
    function currentBond() public view returns (uint256) {
        return bondAmount * (2 ** resetCount);
    }

    /// @notice Whether a new outcome can be proposed
    function canPropose() external view returns (bool) {
        return initialized && state == State.Open && !market.resolved();
    }

    /// @notice Whether the current proposal can be disputed
    function canDispute() external view returns (bool) {
        return state == State.Proposed && block.timestamp <= disputeDeadline;
    }

    /// @notice Whether the current proposal can be finalized
    function canFinalize() external view returns (bool) {
        return state == State.Proposed && block.timestamp > disputeDeadline;
    }

    /// @notice Whether a stuck proposal can be reset (PROPOSAL_TIMEOUT reached)
    function canResetProposal() external view returns (bool) {
        return state == State.Proposed && block.timestamp >= proposalTimestamp + PROPOSAL_TIMEOUT;
    }

    /// @notice Seconds remaining in the dispute window (0 if closed or not in Proposed state)
    function disputeTimeRemaining() external view returns (uint256) {
        if (state != State.Proposed || block.timestamp >= disputeDeadline) {
            return 0;
        }
        return disputeDeadline - block.timestamp;
    }
}
