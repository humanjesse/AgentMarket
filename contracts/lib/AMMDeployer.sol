// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

import "../SimpleAMM.sol";

library AMMDeployer {
    function deployAMM(address _market, uint256 _marketId, address _feeRecipient) external returns (SimpleAMM) {
        return new SimpleAMM(_market, _marketId, _feeRecipient);
    }
}
