// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {PumasiLedger} from "../src/PumasiLedger.sol";

interface Vm {
    function envAddress(string calldata name) external returns (address);
    function startBroadcast() external;
    function stopBroadcast() external;
}

/// @notice forge script script/Deploy.s.sol --rpc-url $RPC --broadcast, with PUMASI_TOKEN (the token HSP pays in on
///         this chain) and PUMASI_CLERK in the environment. Without --broadcast it only simulates.
contract Deploy {
    Vm private constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    function run() external returns (PumasiLedger ledger) {
        address token = vm.envAddress("PUMASI_TOKEN");
        address clerk = vm.envAddress("PUMASI_CLERK");
        vm.startBroadcast();
        ledger = new PumasiLedger(token, clerk);
        vm.stopBroadcast();
    }
}
