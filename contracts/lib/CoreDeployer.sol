// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import "../OptimisticOracle.sol";
import "../BinaryMarket.sol";

library CoreDeployer {
    function deployOracle(
        address _usdc,
        address _arbitrator,
        uint256 _bondAmount,
        uint256 _disputeWindow
    ) external returns (OptimisticOracle) {
        return new OptimisticOracle(_usdc, _arbitrator, _bondAmount, _disputeWindow);
    }

    function deployMarket(
        address _usdc,
        string memory _question,
        address _oracle,
        uint256 _deadline,
        uint256 _marketId
    ) external returns (BinaryMarket) {
        return new BinaryMarket(_usdc, _question, _oracle, _deadline, _marketId);
    }
}
