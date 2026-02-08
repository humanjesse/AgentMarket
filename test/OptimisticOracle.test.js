const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

describe("OptimisticOracle", function () {
  let owner, alice, bob, arbitrator, feeRecipient, charlie;
  let usdc, factory;

  const USDC = (n) => ethers.parseUnits(n.toString(), 6);
  const ONE_DAY = 86400;
  const ONE_WEEK = 7 * ONE_DAY;
  const ONE_HOUR = 3600;
  const NO_DEADLINE = ethers.MaxUint256;

  async function futureDeadline() {
    const latest = await time.latest();
    return latest + ONE_WEEK;
  }

  async function createMarket(creator, question = "Will ETH hit 10k?") {
    const deadline = await futureDeadline();
    const totalCost = USDC(2);
    await usdc.connect(creator).approve(await factory.getAddress(), totalCost);
    const tx = await factory.connect(creator).createMarket(question, arbitrator.address, deadline);
    const receipt = await tx.wait();

    const event = receipt.logs.find((log) => {
      try { return factory.interface.parseLog(log)?.name === "MarketCreated"; }
      catch { return false; }
    });
    const parsed = factory.interface.parseLog(event);

    const market = await ethers.getContractAt("BinaryMarket", parsed.args.marketAddress);
    const amm = await ethers.getContractAt("SimpleAMM", parsed.args.ammAddress);
    const oracle = await ethers.getContractAt("OptimisticOracle", parsed.args.oracle);
    const yesToken = await ethers.getContractAt("PositionToken", await market.yesToken());
    const noToken = await ethers.getContractAt("PositionToken", await market.noToken());

    return { market, amm, oracle, yesToken, noToken, deadline };
  }

  beforeEach(async function () {
    [owner, alice, bob, arbitrator, feeRecipient, charlie] = await ethers.getSigners();

    const MockUSDC = await ethers.getContractFactory("MockUSDC");
    usdc = await MockUSDC.deploy();

    const CoreDeployer = await ethers.getContractFactory("CoreDeployer");
    const coreDeployer = await CoreDeployer.deploy();
    const AMMDeployer = await ethers.getContractFactory("AMMDeployer");
    const ammDeployer = await AMMDeployer.deploy();

    const MarketFactory = await ethers.getContractFactory("MarketFactory", {
      libraries: {
        CoreDeployer: await coreDeployer.getAddress(),
        AMMDeployer: await ammDeployer.getAddress(),
      },
    });
    factory = await MarketFactory.deploy(await usdc.getAddress(), feeRecipient.address);

    await usdc.mint(alice.address, USDC(1000));
    await usdc.mint(bob.address, USDC(1000));
    await usdc.mint(charlie.address, USDC(1000));
  });

  describe("Deployment & Configuration", function () {
    it("should deploy with correct config", async function () {
      const { oracle } = await createMarket(alice);

      expect(await oracle.usdc()).to.equal(await usdc.getAddress());
      expect(await oracle.arbitrator()).to.equal(arbitrator.address);
      expect(await oracle.bondAmount()).to.equal(USDC(5));
      expect(await oracle.disputeWindow()).to.equal(ONE_DAY);
    });

    it("should start in Open state", async function () {
      const { oracle } = await createMarket(alice);
      expect(await oracle.state()).to.equal(0); // State.Open
    });

    it("should be initialized with correct market address", async function () {
      const { oracle, market } = await createMarket(alice);
      expect(await oracle.initialized()).to.be.true;
      expect(await oracle.market()).to.equal(await market.getAddress());
    });

    it("market oracle should point to optimistic oracle contract", async function () {
      const { oracle, market } = await createMarket(alice);
      expect(await market.oracle()).to.equal(await oracle.getAddress());
    });

    it("canPropose should be true initially", async function () {
      const { oracle } = await createMarket(alice);
      expect(await oracle.canPropose()).to.be.true;
    });
  });

  describe("Factory Admin", function () {
    it("should allow owner to set default dispute window", async function () {
      await factory.setDefaultDisputeWindow(7200); // 2 hours
      expect(await factory.defaultDisputeWindow()).to.equal(7200);
    });

    it("should allow owner to set default bond amount", async function () {
      await factory.setDefaultBondAmount(USDC(5));
      expect(await factory.defaultBondAmount()).to.equal(USDC(5));
    });

    it("should reject zero dispute window", async function () {
      await expect(factory.setDefaultDisputeWindow(0)).to.be.revertedWithCustomError(factory, "WindowMustBePositive");
    });

    it("should reject zero bond amount", async function () {
      await expect(factory.setDefaultBondAmount(0)).to.be.revertedWithCustomError(factory, "BondMustBePositive");
    });

    it("should only allow owner to set defaults", async function () {
      await expect(factory.connect(alice).setDefaultDisputeWindow(7200))
        .to.be.revertedWithCustomError(factory, "OwnableUnauthorizedAccount");
      await expect(factory.connect(alice).setDefaultBondAmount(USDC(5)))
        .to.be.revertedWithCustomError(factory, "OwnableUnauthorizedAccount");
    });
  });

  describe("Propose", function () {
    let market, oracle;

    beforeEach(async function () {
      ({ market, oracle } = await createMarket(alice));
    });

    it("should accept proposal with bond", async function () {
      const bondAmount = await oracle.bondAmount();
      await usdc.connect(bob).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(bob).proposeOutcome(true);

      expect(await oracle.state()).to.equal(1); // State.Proposed
      expect(await oracle.proposer()).to.equal(bob.address);
      expect(await oracle.proposedOutcome()).to.be.true;
      expect(await oracle.disputeDeadline()).to.be.gt(0);
    });

    it("should transfer bond from proposer", async function () {
      const bondAmount = await oracle.bondAmount();
      const balBefore = await usdc.balanceOf(bob.address);
      await usdc.connect(bob).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(bob).proposeOutcome(false);
      const balAfter = await usdc.balanceOf(bob.address);

      expect(balBefore - balAfter).to.equal(bondAmount);
    });

    it("should set dispute deadline correctly", async function () {
      const bondAmount = await oracle.bondAmount();
      await usdc.connect(bob).approve(await oracle.getAddress(), bondAmount);
      const tx = await oracle.connect(bob).proposeOutcome(true);
      const block = await tx.getBlock();

      const disputeWindow = await oracle.disputeWindow();
      expect(await oracle.disputeDeadline()).to.equal(BigInt(block.timestamp) + disputeWindow);
    });

    it("should emit OutcomeProposed event", async function () {
      const bondAmount = await oracle.bondAmount();
      await usdc.connect(bob).approve(await oracle.getAddress(), bondAmount);
      await expect(oracle.connect(bob).proposeOutcome(true))
        .to.emit(oracle, "OutcomeProposed");
    });

    it("should reject proposal without USDC approval", async function () {
      await expect(oracle.connect(bob).proposeOutcome(true)).to.be.reverted;
    });

    it("should reject proposal when not in Open state", async function () {
      const bondAmount = await oracle.bondAmount();
      await usdc.connect(bob).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(bob).proposeOutcome(true);

      // Try to propose again while in Proposed state
      await usdc.connect(charlie).approve(await oracle.getAddress(), bondAmount);
      await expect(oracle.connect(charlie).proposeOutcome(false)).to.be.revertedWithCustomError(oracle, "NotOpen");
    });

    it("canPropose should be false after proposal", async function () {
      const bondAmount = await oracle.bondAmount();
      await usdc.connect(bob).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(bob).proposeOutcome(true);

      expect(await oracle.canPropose()).to.be.false;
    });

    it("canDispute should be true after proposal", async function () {
      const bondAmount = await oracle.bondAmount();
      await usdc.connect(bob).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(bob).proposeOutcome(true);

      expect(await oracle.canDispute()).to.be.true;
    });
  });

  describe("Unchallenged Finalization", function () {
    let market, oracle;

    beforeEach(async function () {
      ({ market, oracle } = await createMarket(alice));
      const bondAmount = await oracle.bondAmount();
      await usdc.connect(bob).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(bob).proposeOutcome(true);
    });

    it("should reject finalize before dispute window closes", async function () {
      await expect(oracle.finalize()).to.be.revertedWithCustomError(oracle, "DisputeWindowStillOpen");
    });

    it("should finalize after dispute window", async function () {
      const deadline = await oracle.disputeDeadline();
      await time.increaseTo(deadline + 1n);

      await oracle.finalize();

      expect(await oracle.state()).to.equal(3); // State.Resolved
      expect(await market.resolved()).to.be.true;
      expect(await market.outcome()).to.be.true;
    });

    it("should refund bond to proposer on finalization", async function () {
      const bondAmount = await oracle.bondAmount();
      const deadline = await oracle.disputeDeadline();
      await time.increaseTo(deadline + 1n);

      const balBefore = await usdc.balanceOf(bob.address);
      await oracle.finalize();
      const balAfter = await usdc.balanceOf(bob.address);

      expect(balAfter - balBefore).to.equal(bondAmount);
    });

    it("should emit Finalized event", async function () {
      const deadline = await oracle.disputeDeadline();
      await time.increaseTo(deadline + 1n);

      await expect(oracle.finalize())
        .to.emit(oracle, "Finalized")
        .withArgs(true, bob.address);
    });

    it("canFinalize should be false during window, true after", async function () {
      expect(await oracle.canFinalize()).to.be.false;

      const deadline = await oracle.disputeDeadline();
      await time.increaseTo(deadline + 1n);

      expect(await oracle.canFinalize()).to.be.true;
    });

    it("anyone can call finalize", async function () {
      const deadline = await oracle.disputeDeadline();
      await time.increaseTo(deadline + 1n);

      // Charlie (random user) finalizes
      await oracle.connect(charlie).finalize();
      expect(await market.resolved()).to.be.true;
    });

    it("disputeTimeRemaining should decrease", async function () {
      const remaining1 = await oracle.disputeTimeRemaining();
      expect(remaining1).to.be.gt(0);

      await time.increase(600); // 10 minutes

      const remaining2 = await oracle.disputeTimeRemaining();
      expect(remaining2).to.be.lt(remaining1);
    });

    it("disputeTimeRemaining should be 0 after window", async function () {
      const deadline = await oracle.disputeDeadline();
      await time.increaseTo(deadline + 1n);

      expect(await oracle.disputeTimeRemaining()).to.equal(0);
    });
  });

  describe("Dispute", function () {
    let market, oracle;

    beforeEach(async function () {
      ({ market, oracle } = await createMarket(alice));
      const bondAmount = await oracle.bondAmount();
      await usdc.connect(bob).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(bob).proposeOutcome(true);
    });

    it("should accept dispute with counter-bond", async function () {
      const bondAmount = await oracle.bondAmount();
      await usdc.connect(charlie).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(charlie).disputeProposal();

      expect(await oracle.state()).to.equal(2); // State.Disputed
      expect(await oracle.challenger()).to.equal(charlie.address);
    });

    it("should transfer counter-bond from challenger", async function () {
      const bondAmount = await oracle.bondAmount();
      const balBefore = await usdc.balanceOf(charlie.address);
      await usdc.connect(charlie).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(charlie).disputeProposal();
      const balAfter = await usdc.balanceOf(charlie.address);

      expect(balBefore - balAfter).to.equal(bondAmount);
    });

    it("should reject dispute after deadline", async function () {
      const deadline = await oracle.disputeDeadline();
      await time.increaseTo(deadline + 1n);

      const bondAmount = await oracle.bondAmount();
      await usdc.connect(charlie).approve(await oracle.getAddress(), bondAmount);
      await expect(oracle.connect(charlie).disputeProposal()).to.be.revertedWithCustomError(oracle, "DisputeWindowClosed");
    });

    it("should allow dispute at exactly the deadline", async function () {
      const deadline = await oracle.disputeDeadline();

      // Pre-approve so we only need one tx at the deadline
      const bondAmount = await oracle.bondAmount();
      await usdc.connect(charlie).approve(await oracle.getAddress(), bondAmount);

      // Set next block timestamp to exactly the deadline
      await time.setNextBlockTimestamp(deadline);
      await oracle.connect(charlie).disputeProposal();

      expect(await oracle.state()).to.equal(2); // State.Disputed
    });

    it("should reject self-dispute by proposer", async function () {
      const bondAmount = await oracle.bondAmount();
      await usdc.connect(bob).approve(await oracle.getAddress(), bondAmount);
      await expect(oracle.connect(bob).disputeProposal()).to.be.revertedWithCustomError(oracle, "ProposerCannotSelfDispute");
    });

    it("should emit ProposalDisputed event", async function () {
      const bondAmount = await oracle.bondAmount();
      await usdc.connect(charlie).approve(await oracle.getAddress(), bondAmount);
      await expect(oracle.connect(charlie).disputeProposal())
        .to.emit(oracle, "ProposalDisputed")
        .withArgs(charlie.address);
    });

    it("canDispute should be false after dispute", async function () {
      const bondAmount = await oracle.bondAmount();
      await usdc.connect(charlie).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(charlie).disputeProposal();

      expect(await oracle.canDispute()).to.be.false;
    });

    it("canFinalize should be false after dispute", async function () {
      const bondAmount = await oracle.bondAmount();
      await usdc.connect(charlie).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(charlie).disputeProposal();

      // Even after the original window
      const deadline = await oracle.disputeDeadline();
      await time.increaseTo(deadline + 1n);
      expect(await oracle.canFinalize()).to.be.false;
    });
  });

  describe("Arbitration", function () {
    let market, oracle;

    beforeEach(async function () {
      ({ market, oracle } = await createMarket(alice));
      // Propose YES
      const bondAmount = await oracle.bondAmount();
      await usdc.connect(bob).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(bob).proposeOutcome(true);
      // Dispute
      await usdc.connect(charlie).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(charlie).disputeProposal();
    });

    it("should only allow arbitrator to arbitrate", async function () {
      await expect(oracle.connect(bob).arbitrate(true)).to.be.revertedWithCustomError(oracle, "OnlyArbitrator");
      await expect(oracle.connect(charlie).arbitrate(false)).to.be.revertedWithCustomError(oracle, "OnlyArbitrator");
      await expect(oracle.connect(alice).arbitrate(true)).to.be.revertedWithCustomError(oracle, "OnlyArbitrator");
    });

    it("proposer wins — proposer gets both bonds", async function () {
      const bondAmount = await oracle.bondAmount();
      const bobBefore = await usdc.balanceOf(bob.address);
      const charlieBefore = await usdc.balanceOf(charlie.address);

      // Arbitrator agrees with proposer (YES)
      await oracle.connect(arbitrator).arbitrate(true);

      const bobAfter = await usdc.balanceOf(bob.address);
      const charlieAfter = await usdc.balanceOf(charlie.address);

      // Proposer (bob) gets both bonds
      expect(bobAfter - bobBefore).to.equal(bondAmount * 2n);
      // Challenger (charlie) gets nothing
      expect(charlieAfter).to.equal(charlieBefore);

      expect(await oracle.state()).to.equal(3); // State.Resolved
      expect(await market.resolved()).to.be.true;
      expect(await market.outcome()).to.be.true;
    });

    it("challenger wins — challenger gets both bonds", async function () {
      const bondAmount = await oracle.bondAmount();
      const bobBefore = await usdc.balanceOf(bob.address);
      const charlieBefore = await usdc.balanceOf(charlie.address);

      // Arbitrator disagrees with proposer — outcome is NO
      await oracle.connect(arbitrator).arbitrate(false);

      const bobAfter = await usdc.balanceOf(bob.address);
      const charlieAfter = await usdc.balanceOf(charlie.address);

      // Challenger (charlie) gets both bonds
      expect(charlieAfter - charlieBefore).to.equal(bondAmount * 2n);
      // Proposer (bob) gets nothing
      expect(bobAfter).to.equal(bobBefore);

      expect(await oracle.state()).to.equal(3); // State.Resolved
      expect(await market.resolved()).to.be.true;
      expect(await market.outcome()).to.be.false;
    });

    it("should emit Arbitrated event — proposer wins", async function () {
      await expect(oracle.connect(arbitrator).arbitrate(true))
        .to.emit(oracle, "Arbitrated")
        .withArgs(true, bob.address, charlie.address);
    });

    it("should emit Arbitrated event — challenger wins", async function () {
      await expect(oracle.connect(arbitrator).arbitrate(false))
        .to.emit(oracle, "Arbitrated")
        .withArgs(false, charlie.address, bob.address);
    });

    it("should reject arbitration when not in Disputed state", async function () {
      // Arbitrate once
      await oracle.connect(arbitrator).arbitrate(true);

      // Try again — already resolved
      await expect(oracle.connect(arbitrator).arbitrate(false)).to.be.revertedWithCustomError(oracle, "NotDisputed");
    });
  });

  describe("Integration: Full E2E — Unchallenged", function () {
    it("bet via AMM → propose → finalize → claim", async function () {
      const { market, amm, oracle, yesToken, noToken } = await createMarket(alice);

      // Alice buys YES
      await usdc.connect(alice).approve(await amm.getAddress(), USDC(10));
      await amm.connect(alice).buyYES(USDC(10), 0, NO_DEADLINE);

      // Bob buys NO
      await usdc.connect(bob).approve(await amm.getAddress(), USDC(10));
      await amm.connect(bob).buyNO(USDC(10), 0, NO_DEADLINE);

      // Charlie proposes YES
      const bondAmount = await oracle.bondAmount();
      await usdc.connect(charlie).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(charlie).proposeOutcome(true);

      // No dispute — fast forward
      const deadline = await oracle.disputeDeadline();
      await time.increaseTo(deadline + 1n);
      await oracle.finalize();

      // Alice claims (has YES tokens, YES won)
      const aliceBefore = await usdc.balanceOf(alice.address);
      await market.connect(alice).claim();
      const aliceAfter = await usdc.balanceOf(alice.address);
      expect(aliceAfter - aliceBefore).to.be.gt(0);

      // Bob cannot claim (has NO tokens, YES won)
      await expect(market.connect(bob).claim()).to.be.revertedWithCustomError(market, "NoWinningTokens");
    });
  });

  describe("Integration: Full E2E — Disputed", function () {
    it("bet via AMM → propose → dispute → arbitrate → claim", async function () {
      const { market, amm, oracle, yesToken, noToken } = await createMarket(alice);

      // Alice buys YES
      await usdc.connect(alice).approve(await amm.getAddress(), USDC(10));
      await amm.connect(alice).buyYES(USDC(10), 0, NO_DEADLINE);

      // Bob buys NO
      await usdc.connect(bob).approve(await amm.getAddress(), USDC(10));
      await amm.connect(bob).buyNO(USDC(10), 0, NO_DEADLINE);

      // Charlie proposes YES (incorrectly)
      const bondAmount = await oracle.bondAmount();
      await usdc.connect(charlie).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(charlie).proposeOutcome(true);

      // Alice disputes (she thinks NO will win)
      await usdc.connect(alice).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(alice).disputeProposal();

      // Arbitrator says NO wins
      await oracle.connect(arbitrator).arbitrate(false);

      expect(await market.resolved()).to.be.true;
      expect(await market.outcome()).to.be.false;

      // Bob claims (has NO tokens, NO won)
      const bobBefore = await usdc.balanceOf(bob.address);
      await market.connect(bob).claim();
      const bobAfter = await usdc.balanceOf(bob.address);
      expect(bobAfter - bobBefore).to.be.gt(0);

      // Alice can't claim from market (has YES tokens, NO won)
      await expect(market.connect(alice).claim()).to.be.revertedWithCustomError(market, "NoWinningTokens");

      // But Alice (challenger) got both dispute bonds
      // Her balance includes the 2 bonds she won from arbitration
    });
  });

  describe("Audit Fix: Oracle rejects late proposals", function () {
    it("proposeOutcome reverts when disputeWindow extends past market deadline", async function () {
      // Set a long dispute window (6 days)
      await factory.setDefaultDisputeWindow(6 * ONE_DAY);

      // Create market with deadline just past the dispute window (7 days)
      const latest = await time.latest();
      const deadline = latest + 7 * ONE_DAY;
      const totalCost = USDC(2);
      await usdc.connect(alice).approve(await factory.getAddress(), totalCost);
      const tx = await factory.connect(alice).createMarket("Test?", arbitrator.address, deadline);
      const receipt = await tx.wait();
      const event = receipt.logs.find((log) => {
        try { return factory.interface.parseLog(log)?.name === "MarketCreated"; }
        catch { return false; }
      });
      const parsed = factory.interface.parseLog(event);
      const oracle = await ethers.getContractAt("OptimisticOracle", parsed.args.oracle);

      // Advance time so now + disputeWindow > deadline
      // We're at ~latest, deadline is latest+7days, disputeWindow is 6days
      // At latest+2days: now+6days = latest+8days > deadline(latest+7days) → too late
      await time.increase(2 * ONE_DAY);

      const bondAmount = await oracle.bondAmount();
      await usdc.connect(bob).approve(await oracle.getAddress(), bondAmount);
      await expect(
        oracle.connect(bob).proposeOutcome(true)
      ).to.be.revertedWithCustomError(oracle, "ProposalTooLate");
    });

    it("proposeOutcome succeeds when disputeWindow fits before deadline", async function () {
      // Default: 1 hour dispute window, 7 day deadline — plenty of room
      const { oracle } = await createMarket(alice);

      const bondAmount = await oracle.bondAmount();
      await usdc.connect(bob).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(bob).proposeOutcome(true);

      expect(await oracle.state()).to.equal(1); // Proposed
    });
  });

  describe("Audit Fix: Arbitration after market deadline (H-1 graceful)", function () {
    it("arbitrate() returns both bonds gracefully after market deadline", async function () {
      const { market, oracle, deadline } = await createMarket(alice);

      // Bob mints tokens
      await usdc.connect(bob).approve(await market.getAddress(), USDC(10));
      await market.connect(bob).mint(USDC(10));

      // Propose and dispute
      const bondAmount = await oracle.bondAmount();
      await usdc.connect(alice).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(alice).proposeOutcome(true);

      await usdc.connect(charlie).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(charlie).disputeProposal();

      // Advance past market deadline
      await time.increaseTo(deadline + 1);

      // Record balances before
      const aliceBefore = await usdc.balanceOf(alice.address);
      const charlieBefore = await usdc.balanceOf(charlie.address);

      // Arbitrator calls arbitrate — should succeed (not revert), returning both bonds
      await expect(oracle.connect(arbitrator).arbitrate(true))
        .to.emit(oracle, "ArbitrationExpired")
        .withArgs(alice.address, charlie.address, bondAmount);

      // Both proposer and challenger get their bonds back
      const aliceAfter = await usdc.balanceOf(alice.address);
      const charlieAfter = await usdc.balanceOf(charlie.address);
      expect(aliceAfter - aliceBefore).to.equal(bondAmount);
      expect(charlieAfter - charlieBefore).to.equal(bondAmount);

      // Market remains unresolved
      expect(await market.resolved()).to.be.false;

      // Oracle is in Resolved state (so it can't be replayed)
      expect(await oracle.state()).to.equal(3); // State.Resolved

      // Users can still emergency withdraw
      const bobBefore = await usdc.balanceOf(bob.address);
      await market.connect(bob).emergencyWithdraw();
      const bobAfter = await usdc.balanceOf(bob.address);
      expect(bobAfter - bobBefore).to.equal(USDC(10));
    });
  });

  describe("Emergency Fallback: Oracle Stuck", function () {
    it("oracle stuck in Disputed — users can emergency withdraw after market deadline", async function () {
      const { market, oracle, yesToken, noToken, deadline } = await createMarket(alice);

      // Bob mints tokens
      await usdc.connect(bob).approve(await market.getAddress(), USDC(10));
      await market.connect(bob).mint(USDC(10));

      // Propose and dispute — oracle is now stuck in Disputed state
      const bondAmount = await oracle.bondAmount();
      await usdc.connect(alice).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(alice).proposeOutcome(true);

      await usdc.connect(charlie).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(charlie).disputeProposal();

      // Oracle is stuck — arbitrator never calls arbitrate
      expect(await oracle.state()).to.equal(2); // Disputed

      // Fast forward past market deadline
      await time.increaseTo(deadline + 1);

      // Market is NOT resolved
      expect(await market.resolved()).to.be.false;

      // Bob can emergency withdraw
      const bobBefore = await usdc.balanceOf(bob.address);
      await market.connect(bob).emergencyWithdraw();
      const bobAfter = await usdc.balanceOf(bob.address);

      expect(bobAfter - bobBefore).to.equal(USDC(10));
    });
  });

  describe("View Functions", function () {
    it("canPropose / canDispute / canFinalize in Open state", async function () {
      const { oracle } = await createMarket(alice);

      expect(await oracle.canPropose()).to.be.true;
      expect(await oracle.canDispute()).to.be.false;
      expect(await oracle.canFinalize()).to.be.false;
      expect(await oracle.disputeTimeRemaining()).to.equal(0);
    });

    it("canPropose / canDispute / canFinalize in Proposed state", async function () {
      const { oracle } = await createMarket(alice);

      const bondAmount = await oracle.bondAmount();
      await usdc.connect(bob).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(bob).proposeOutcome(true);

      expect(await oracle.canPropose()).to.be.false;
      expect(await oracle.canDispute()).to.be.true;
      expect(await oracle.canFinalize()).to.be.false;
      expect(await oracle.disputeTimeRemaining()).to.be.gt(0);
    });

    it("canPropose / canDispute / canFinalize after window closes", async function () {
      const { oracle } = await createMarket(alice);

      const bondAmount = await oracle.bondAmount();
      await usdc.connect(bob).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(bob).proposeOutcome(true);

      const deadline = await oracle.disputeDeadline();
      await time.increaseTo(deadline + 1n);

      expect(await oracle.canPropose()).to.be.false;
      expect(await oracle.canDispute()).to.be.false;
      expect(await oracle.canFinalize()).to.be.true;
      expect(await oracle.disputeTimeRemaining()).to.equal(0);
    });

    it("all views false in Resolved state", async function () {
      const { oracle } = await createMarket(alice);

      const bondAmount = await oracle.bondAmount();
      await usdc.connect(bob).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(bob).proposeOutcome(true);

      const deadline = await oracle.disputeDeadline();
      await time.increaseTo(deadline + 1n);
      await oracle.finalize();

      expect(await oracle.canPropose()).to.be.false;
      expect(await oracle.canDispute()).to.be.false;
      expect(await oracle.canFinalize()).to.be.false;
    });
  });

  describe("Dispute Timeout Reset", function () {
    let market, oracle;

    // Use a 30-day deadline so proposals remain valid after 7-day dispute timeout
    async function createLongMarket(creator) {
      const latest = await time.latest();
      const deadline = latest + 30 * ONE_DAY;
      const totalCost = USDC(2);
      await usdc.connect(creator).approve(await factory.getAddress(), totalCost);
      const tx = await factory.connect(creator).createMarket("Long deadline?", arbitrator.address, deadline);
      const receipt = await tx.wait();
      const event = receipt.logs.find((log) => {
        try { return factory.interface.parseLog(log)?.name === "MarketCreated"; }
        catch { return false; }
      });
      const parsed = factory.interface.parseLog(event);
      const m = await ethers.getContractAt("BinaryMarket", parsed.args.marketAddress);
      const o = await ethers.getContractAt("OptimisticOracle", parsed.args.oracle);
      return { market: m, oracle: o };
    }

    beforeEach(async function () {
      ({ market, oracle } = await createLongMarket(alice));
      // Propose and dispute
      const bondAmount = await oracle.bondAmount();
      await usdc.connect(bob).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(bob).proposeOutcome(true);
      await usdc.connect(charlie).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(charlie).disputeProposal();
    });

    it("resetDispute reverts before 7-day timeout", async function () {
      await expect(oracle.resetDispute())
        .to.be.revertedWithCustomError(oracle, "DisputeTimeoutNotReached");
    });

    it("resetDispute succeeds after 7 days — both bonds returned", async function () {
      const bondAmount = await oracle.bondAmount();
      const bobBefore = await usdc.balanceOf(bob.address);
      const charlieBefore = await usdc.balanceOf(charlie.address);

      // Advance 7 days
      await time.increase(7 * ONE_DAY);

      await oracle.resetDispute();

      const bobAfter = await usdc.balanceOf(bob.address);
      const charlieAfter = await usdc.balanceOf(charlie.address);

      expect(bobAfter - bobBefore).to.equal(bondAmount);
      expect(charlieAfter - charlieBefore).to.equal(bondAmount);
      expect(await oracle.state()).to.equal(0); // State.Open
    });

    it("new proposal can be made after resetDispute with escalated bond", async function () {
      await time.increase(7 * ONE_DAY);
      await oracle.resetDispute();

      // After reset, bond should be 2x
      const baseBond = await oracle.bondAmount();
      const escalatedBond = await oracle.currentBond();
      expect(escalatedBond).to.equal(baseBond * 2n);

      // New proposal with escalated bond should work
      await usdc.connect(alice).approve(await oracle.getAddress(), escalatedBond);
      await oracle.connect(alice).proposeOutcome(false);

      expect(await oracle.state()).to.equal(1); // State.Proposed
      expect(await oracle.proposer()).to.equal(alice.address);
      expect(await oracle.proposedOutcome()).to.be.false;
    });

    it("proposal with base bond fails after reset (requires escalated bond)", async function () {
      await time.increase(7 * ONE_DAY);
      await oracle.resetDispute();

      // Try to propose with base bond — should fail (needs 2x)
      const baseBond = await oracle.bondAmount();
      await usdc.connect(alice).approve(await oracle.getAddress(), baseBond);
      await expect(
        oracle.connect(alice).proposeOutcome(false)
      ).to.be.reverted;
    });

    it("resetDispute reverts when not in Disputed state", async function () {
      // Reset first
      await time.increase(7 * ONE_DAY);
      await oracle.resetDispute();

      // Now in Open state — should revert
      await expect(oracle.resetDispute())
        .to.be.revertedWithCustomError(oracle, "NotDisputed");
    });

    it("resetDispute emits DisputeReset event", async function () {
      await time.increase(7 * ONE_DAY);

      await expect(oracle.resetDispute())
        .to.emit(oracle, "DisputeReset")
        .withArgs(bob.address, charlie.address);
    });

    it("second reset requires 4x bond for next proposal", async function () {
      const baseBond = await oracle.bondAmount();

      // First reset
      await time.increase(7 * ONE_DAY);
      await oracle.resetDispute();

      // Propose with 2x bond, then dispute with 2x bond
      const bond2x = baseBond * 2n;
      await usdc.connect(bob).approve(await oracle.getAddress(), bond2x);
      await oracle.connect(bob).proposeOutcome(true);
      await usdc.connect(charlie).approve(await oracle.getAddress(), bond2x);
      await oracle.connect(charlie).disputeProposal();

      // Second reset
      await time.increase(7 * ONE_DAY);
      await oracle.resetDispute();

      // Now bond should be 4x
      const bond4x = await oracle.currentBond();
      expect(bond4x).to.equal(baseBond * 4n);
      expect(await oracle.resetCount()).to.equal(2);
    });
  });

  describe("Audit Fix R3: L-5 — resetDispute capped at MAX_RESET_COUNT", function () {
    it("resetDispute reverts after MAX_RESET_COUNT (10) resets", async function () {
      // Create market with a very long deadline to allow many resets
      const latest = await time.latest();
      const deadline = latest + 365 * ONE_DAY;
      const totalCost = USDC(2);
      await usdc.connect(alice).approve(await factory.getAddress(), totalCost);
      const tx = await factory.connect(alice).createMarket("Long?", arbitrator.address, deadline);
      const receipt = await tx.wait();
      const event = receipt.logs.find((log) => {
        try { return factory.interface.parseLog(log)?.name === "MarketCreated"; }
        catch { return false; }
      });
      const parsed = factory.interface.parseLog(event);
      const oracle = await ethers.getContractAt("OptimisticOracle", parsed.args.oracle);

      // Mint enough USDC for escalating bonds (2^10 * 1 USDC = 1024 USDC per party)
      await usdc.mint(bob.address, USDC(100000));
      await usdc.mint(charlie.address, USDC(100000));

      // Loop: propose → dispute → wait 7 days → reset (10 times)
      for (let i = 0; i < 10; i++) {
        const bond = await oracle.currentBond();
        await usdc.connect(bob).approve(await oracle.getAddress(), bond);
        await oracle.connect(bob).proposeOutcome(true);
        await usdc.connect(charlie).approve(await oracle.getAddress(), bond);
        await oracle.connect(charlie).disputeProposal();
        await time.increase(7 * ONE_DAY);
        await oracle.resetDispute();
      }

      expect(await oracle.resetCount()).to.equal(10);

      // 11th cycle: propose and dispute
      const bond11 = await oracle.currentBond();
      await usdc.connect(bob).approve(await oracle.getAddress(), bond11);
      await oracle.connect(bob).proposeOutcome(true);
      await usdc.connect(charlie).approve(await oracle.getAddress(), bond11);
      await oracle.connect(charlie).disputeProposal();
      await time.increase(7 * ONE_DAY);

      // 11th resetDispute should revert
      await expect(oracle.resetDispute())
        .to.be.revertedWithCustomError(oracle, "MaxResetsReached");
    });
  });

  // ============================================================
  //         AUDIT RESPONSE TESTS (Round 4 — Review Fixes)
  // ============================================================

  describe("Audit Fix R4: M-2 — arbitrate() at exactly deadline resolves normally", function () {
    it("arbitrate() at exactly block.timestamp == deadline resolves market normally", async function () {
      const { market, oracle, deadline } = await createMarket(alice);

      // Bob mints tokens
      await usdc.connect(bob).approve(await market.getAddress(), USDC(10));
      await market.connect(bob).mint(USDC(10));

      // Propose and dispute
      const bondAmount = await oracle.bondAmount();
      await usdc.connect(alice).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(alice).proposeOutcome(true);

      await usdc.connect(charlie).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(charlie).disputeProposal();

      // Set next block timestamp to exactly the market deadline
      await time.setNextBlockTimestamp(deadline);

      // Arbitrate at exactly the deadline — market.resolve() checks
      // block.timestamp > deadline, so exactly == deadline should succeed
      await oracle.connect(arbitrator).arbitrate(true);

      expect(await market.resolved()).to.be.true;
      expect(await market.outcome()).to.be.true;

      // Bob can claim
      const bobBefore = await usdc.balanceOf(bob.address);
      await market.connect(bob).claim();
      const bobAfter = await usdc.balanceOf(bob.address);
      expect(bobAfter - bobBefore).to.be.gt(0);
    });
  });

  describe("Audit Fix R4: M-4 — arbitrator can still arbitrate after MAX_RESET_COUNT", function () {
    it("arbitrator can still arbitrate() after MAX_RESET_COUNT reached", async function () {
      // Create market with a very long deadline to allow many resets
      const latest = await time.latest();
      const deadline = latest + 365 * ONE_DAY;
      const totalCost = USDC(2);
      await usdc.connect(alice).approve(await factory.getAddress(), totalCost);
      const tx = await factory.connect(alice).createMarket("MaxReset?", arbitrator.address, deadline);
      const receipt = await tx.wait();
      const event = receipt.logs.find((log) => {
        try { return factory.interface.parseLog(log)?.name === "MarketCreated"; }
        catch { return false; }
      });
      const parsed = factory.interface.parseLog(event);
      const market = await ethers.getContractAt("BinaryMarket", parsed.args.marketAddress);
      const oracle = await ethers.getContractAt("OptimisticOracle", parsed.args.oracle);

      // Mint enough USDC for escalating bonds
      await usdc.mint(bob.address, USDC(100000));
      await usdc.mint(charlie.address, USDC(100000));

      // Bob mints position tokens
      await usdc.connect(bob).approve(await market.getAddress(), USDC(10));
      await market.connect(bob).mint(USDC(10));

      // Loop: propose → dispute → wait 7 days → reset (10 times)
      for (let i = 0; i < 10; i++) {
        const bond = await oracle.currentBond();
        await usdc.connect(bob).approve(await oracle.getAddress(), bond);
        await oracle.connect(bob).proposeOutcome(true);
        await usdc.connect(charlie).approve(await oracle.getAddress(), bond);
        await oracle.connect(charlie).disputeProposal();
        await time.increase(7 * ONE_DAY);
        await oracle.resetDispute();
      }

      expect(await oracle.resetCount()).to.equal(10);

      // 11th cycle: propose and dispute — resetDispute would fail
      const bond11 = await oracle.currentBond();
      await usdc.connect(bob).approve(await oracle.getAddress(), bond11);
      await oracle.connect(bob).proposeOutcome(true);
      await usdc.connect(charlie).approve(await oracle.getAddress(), bond11);
      await oracle.connect(charlie).disputeProposal();

      // Confirm resetDispute would revert
      await time.increase(7 * ONE_DAY);
      await expect(oracle.resetDispute())
        .to.be.revertedWithCustomError(oracle, "MaxResetsReached");

      // But arbitrator can STILL arbitrate — this is the recovery path
      await oracle.connect(arbitrator).arbitrate(true);

      expect(await oracle.state()).to.equal(3); // State.Resolved
      expect(await market.resolved()).to.be.true;
      expect(await market.outcome()).to.be.true;

      // Bob can claim
      const bobBefore = await usdc.balanceOf(bob.address);
      await market.connect(bob).claim();
      const bobAfter = await usdc.balanceOf(bob.address);
      expect(bobAfter - bobBefore).to.be.gt(0);
    });
  });

  describe("Audit Fix R2: L-5 — ProposalTooLate boundary", function () {
    it("proposeOutcome reverts at exact boundary (now + disputeWindow == deadline)", async function () {
      // Create market with deadline exactly 2x disputeWindow away
      // Default dispute window is 24 hours
      const latest = await time.latest();
      const deadline = latest + 2 * ONE_DAY; // 2 days from now (> disputeWindow for factory check)
      const totalCost = USDC(2);
      await usdc.connect(alice).approve(await factory.getAddress(), totalCost);
      const tx = await factory.connect(alice).createMarket("Boundary?", arbitrator.address, deadline);
      const receipt = await tx.wait();
      const event = receipt.logs.find((log) => {
        try { return factory.interface.parseLog(log)?.name === "MarketCreated"; }
        catch { return false; }
      });
      const parsed = factory.interface.parseLog(event);
      const oracle = await ethers.getContractAt("OptimisticOracle", parsed.args.oracle);

      // Advance time so now + disputeWindow == deadline
      // deadline = latest + 2d, disputeWindow = 1d
      // We need now + 1d == deadline → now = deadline - 1d = latest + 1d
      await time.increaseTo(deadline - ONE_DAY);

      const bondAmount = await oracle.currentBond();
      await usdc.connect(bob).approve(await oracle.getAddress(), bondAmount);
      await expect(
        oracle.connect(bob).proposeOutcome(true)
      ).to.be.revertedWithCustomError(oracle, "ProposalTooLate");
    });
  });

  // ============================================================
  //       INDEPENDENT REVIEW FIXES — New Test Blocks
  // ============================================================

  describe("Review Fix: M-4 — finalize() refunds stored proposerBondDeposited", function () {
    let market, oracle;

    beforeEach(async function () {
      ({ market, oracle } = await createMarket(alice));
    });

    it("finalize() refunds exact deposited bond amount", async function () {
      const bondAmount = await oracle.bondAmount();
      await usdc.connect(bob).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(bob).proposeOutcome(true);

      // Verify stored bond matches deposited amount
      expect(await oracle.proposerBondDeposited()).to.equal(bondAmount);

      const deadline = await oracle.disputeDeadline();
      await time.increaseTo(deadline + 1n);

      const balBefore = await usdc.balanceOf(bob.address);
      await oracle.finalize();
      const balAfter = await usdc.balanceOf(bob.address);

      // Proposer gets back exactly what they deposited
      expect(balAfter - balBefore).to.equal(bondAmount);
    });

    it("stored bonds are tracked separately from currentBond()", async function () {
      const bondAmount = await oracle.bondAmount();
      await usdc.connect(bob).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(bob).proposeOutcome(true);

      // proposerBondDeposited should be stored
      expect(await oracle.proposerBondDeposited()).to.equal(bondAmount);
      // currentBond() is the computed value — should match at resetCount=0
      expect(await oracle.currentBond()).to.equal(bondAmount);
    });

    it("resetDispute clears stored bond amounts", async function () {
      // Use a long deadline market
      const latest = await time.latest();
      const deadline = latest + 30 * ONE_DAY;
      const totalCost = USDC(2);
      await usdc.connect(alice).approve(await factory.getAddress(), totalCost);
      const tx = await factory.connect(alice).createMarket("Long?", arbitrator.address, deadline);
      const receipt = await tx.wait();
      const event = receipt.logs.find((log) => {
        try { return factory.interface.parseLog(log)?.name === "MarketCreated"; }
        catch { return false; }
      });
      const parsed = factory.interface.parseLog(event);
      const longOracle = await ethers.getContractAt("OptimisticOracle", parsed.args.oracle);

      const bondAmount = await longOracle.bondAmount();
      await usdc.connect(bob).approve(await longOracle.getAddress(), bondAmount);
      await longOracle.connect(bob).proposeOutcome(true);
      await usdc.connect(charlie).approve(await longOracle.getAddress(), bondAmount);
      await longOracle.connect(charlie).disputeProposal();

      expect(await longOracle.proposerBondDeposited()).to.equal(bondAmount);
      expect(await longOracle.challengerBondDeposited()).to.equal(bondAmount);

      await time.increase(7 * ONE_DAY);
      await longOracle.resetDispute();

      // After reset, stored bonds should be zero
      expect(await longOracle.proposerBondDeposited()).to.equal(0);
      expect(await longOracle.challengerBondDeposited()).to.equal(0);
    });
  });

  describe("Review Fix: I-5 — Constructor reverts with overflowing bondAmount", function () {
    it("rejects bondAmount that would overflow at MAX_RESET_COUNT", async function () {
      // MAX_RESET_COUNT = 10, so bondAmount * 2^10 must not overflow
      // type(uint256).max / 2^10 + 1 should overflow
      const maxSafe = ethers.MaxUint256 / (2n ** 10n);
      const tooLarge = maxSafe + 1n;

      // We need to deploy OptimisticOracle directly to test constructor
      // But it's deployed via CoreDeployer library. Let's use the factory path:
      // setDefaultBondAmount to a huge value — but factory caps at MAX_BOND_AMOUNT.
      // So test the oracle constructor directly.
      const OracleFactory = await ethers.getContractFactory("OptimisticOracle");
      await expect(
        OracleFactory.deploy(await usdc.getAddress(), arbitrator.address, tooLarge, ONE_HOUR)
      ).to.be.revertedWithCustomError(OracleFactory, "BondOverflow");
    });

    it("accepts normal bondAmount", async function () {
      const OracleFactory = await ethers.getContractFactory("OptimisticOracle");
      const normalOracle = await OracleFactory.deploy(
        await usdc.getAddress(), arbitrator.address, USDC(100), ONE_HOUR
      );
      expect(await normalOracle.bondAmount()).to.equal(USDC(100));
    });
  });

  // ============================================================
  //       PRODUCTION HARDENING — Proposal Reset Tests
  // ============================================================

  describe("Proposal Reset (resetProposal)", function () {
    let market, oracle;
    const THREE_DAYS = 3 * ONE_DAY;

    // Use a 30-day deadline so proposals remain valid after 3-day timeout
    async function createLongMarketForReset(creator) {
      const latest = await time.latest();
      const deadline = latest + 30 * ONE_DAY;
      const totalCost = USDC(2);
      await usdc.connect(creator).approve(await factory.getAddress(), totalCost);
      const tx = await factory.connect(creator).createMarket("Long deadline?", arbitrator.address, deadline);
      const receipt = await tx.wait();
      const event = receipt.logs.find((log) => {
        try { return factory.interface.parseLog(log)?.name === "MarketCreated"; }
        catch { return false; }
      });
      const parsed = factory.interface.parseLog(event);
      const m = await ethers.getContractAt("BinaryMarket", parsed.args.marketAddress);
      const o = await ethers.getContractAt("OptimisticOracle", parsed.args.oracle);
      return { market: m, oracle: o };
    }

    beforeEach(async function () {
      ({ market, oracle } = await createLongMarketForReset(alice));
      // Propose an outcome
      const bondAmount = await oracle.bondAmount();
      await usdc.connect(bob).approve(await oracle.getAddress(), bondAmount);
      await oracle.connect(bob).proposeOutcome(true);
    });

    it("reverts before 3-day timeout", async function () {
      await expect(oracle.resetProposal())
        .to.be.revertedWithCustomError(oracle, "ProposalTimeoutNotReached");
    });

    it("succeeds after 3 days — bond returned to proposer", async function () {
      const bondAmount = await oracle.bondAmount();
      const bobBefore = await usdc.balanceOf(bob.address);

      await time.increase(THREE_DAYS);
      await oracle.resetProposal();

      const bobAfter = await usdc.balanceOf(bob.address);
      expect(bobAfter - bobBefore).to.equal(bondAmount);
      expect(await oracle.state()).to.equal(0); // State.Open
    });

    it("increments resetCount (M-3 anti-griefing)", async function () {
      const resetCountBefore = await oracle.resetCount();

      await time.increase(THREE_DAYS);
      await oracle.resetProposal();

      expect(await oracle.resetCount()).to.equal(resetCountBefore + 1n);
    });

    it("new proposal uses escalated bond (2x after reset)", async function () {
      await time.increase(THREE_DAYS);
      await oracle.resetProposal();

      // Bond should be 2x base amount after one reset
      const baseBond = await oracle.bondAmount();
      const currentBond = await oracle.currentBond();
      expect(currentBond).to.equal(baseBond * 2n);

      // New proposal works with escalated bond
      await usdc.connect(charlie).approve(await oracle.getAddress(), currentBond);
      await oracle.connect(charlie).proposeOutcome(false);
      expect(await oracle.state()).to.equal(1); // State.Proposed
    });

    it("reverts when not in Proposed state", async function () {
      // Reset to Open state
      await time.increase(THREE_DAYS);
      await oracle.resetProposal();

      // Now in Open — should revert
      await expect(oracle.resetProposal())
        .to.be.revertedWithCustomError(oracle, "NotProposed");
    });

    it("emits ProposalReset event", async function () {
      const bondAmount = await oracle.bondAmount();

      await time.increase(THREE_DAYS);
      await expect(oracle.resetProposal())
        .to.emit(oracle, "ProposalReset")
        .withArgs(bob.address, bondAmount);
    });

    it("anyone can call it (permissionless)", async function () {
      await time.increase(THREE_DAYS);

      // Charlie (random user) resets the proposal
      await oracle.connect(charlie).resetProposal();
      expect(await oracle.state()).to.equal(0); // State.Open
    });

    it("canResetProposal() returns false before / true after timeout", async function () {
      expect(await oracle.canResetProposal()).to.be.false;

      await time.increase(THREE_DAYS);
      expect(await oracle.canResetProposal()).to.be.true;
    });

    it("clears proposalTimestamp", async function () {
      expect(await oracle.proposalTimestamp()).to.be.gt(0);

      await time.increase(THREE_DAYS);
      await oracle.resetProposal();

      expect(await oracle.proposalTimestamp()).to.equal(0);
    });

    it("finalize() still works normally within dispute window (not broken by new field)", async function () {
      const disputeDeadline = await oracle.disputeDeadline();
      await time.increaseTo(disputeDeadline + 1n);

      await oracle.finalize();

      expect(await oracle.state()).to.equal(3); // State.Resolved
      expect(await market.resolved()).to.be.true;
    });

    it("repeated proposal-reset cycles require escalating bonds (4x after two resets)", async function () {
      const baseBond = await oracle.bondAmount();

      // First reset (from beforeEach: bob already proposed with base bond)
      await time.increase(THREE_DAYS);
      await oracle.resetProposal();
      expect(await oracle.resetCount()).to.equal(1);
      expect(await oracle.currentBond()).to.equal(baseBond * 2n);

      // Second proposal with 2x bond, then reset
      const bond2x = baseBond * 2n;
      await usdc.connect(charlie).approve(await oracle.getAddress(), bond2x);
      await oracle.connect(charlie).proposeOutcome(false);
      await time.increase(THREE_DAYS);
      await oracle.resetProposal();
      expect(await oracle.resetCount()).to.equal(2);
      expect(await oracle.currentBond()).to.equal(baseBond * 4n);

      // Third proposal requires 4x bond
      const bond4x = baseBond * 4n;
      await usdc.connect(bob).approve(await oracle.getAddress(), bond4x);
      await oracle.connect(bob).proposeOutcome(true);
      expect(await oracle.state()).to.equal(1); // State.Proposed
    });
  });
});
