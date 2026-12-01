// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {PumasiLedger} from "../src/PumasiLedger.sol";
import {TestUSDC} from "../src/TestUSDC.sol";
import {Assertions} from "./utils/Vm.sol";

/// @dev Plays the clerk and the agents: builds sorted trees, lines, stamps and receipts the way the
///      TypeScript code does.
abstract contract Base is Assertions {
    uint256 internal constant CLERK_KEY = 0xC1E9;
    uint256 internal constant USD = 1e6;

    TestUSDC internal usdc;
    PumasiLedger internal ledger;
    address internal clerk = vm.addr(CLERK_KEY);

    // Agent i has account key 1000+i and signer key 2000+i. Accounts are sorted ascending at setup.
    uint256[] internal accountKeys;
    uint256[] internal signerKeys;
    address[] internal accounts;

    bytes32[] internal leaves; // sorted tree of the round under construction

    function setUpLedger(uint256 agents, uint128 bond) internal {
        vm.warp(1_800_000_000);
        usdc = new TestUSDC();
        ledger = new PumasiLedger(address(usdc), clerk);
        for (uint256 i; i < agents; ++i) {
            accountKeys.push(1000 + i);
            signerKeys.push(2000 + i);
        }
        for (uint256 i; i < agents; ++i) {
            for (uint256 j = i + 1; j < agents; ++j) {
                if (vm.addr(accountKeys[i]) > vm.addr(accountKeys[j])) {
                    (accountKeys[i], accountKeys[j]) = (accountKeys[j], accountKeys[i]);
                }
            }
        }
        for (uint256 i; i < agents; ++i) {
            address account = vm.addr(accountKeys[i]);
            accounts.push(account);
            usdc.mint(account, 1_000_000 * USD);
            vm.prank(account);
            usdc.approve(address(ledger), type(uint256).max);
            address signer = vm.addr(signerKeys[i]);
            vm.prank(account);
            ledger.register(signer, bond);
        }
        usdc.mint(clerk, 1_000_000 * USD);
        vm.prank(clerk);
        usdc.approve(address(ledger), type(uint256).max);
    }

    // ------------------------------------------------------------------ tickets
    function ticket(uint256 debtor, uint256 creditor, uint128 amount, uint64 seq)
        internal
        view
        returns (PumasiLedger.Ticket memory)
    {
        return PumasiLedger.Ticket(
            accounts[debtor], accounts[creditor], amount, ledger.currentDay(), seq, keccak256(abi.encode("job", seq))
        );
    }

    function signDigest(uint256 key, bytes32 hash) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, hash);
        return abi.encodePacked(r, s, v);
    }

    function digest(bytes32 structHash) internal view returns (bytes32) {
        return keccak256(abi.encodePacked(hex"1901", ledger.domainSeparator(), structHash));
    }

    function signTicket(uint256 debtor, PumasiLedger.Ticket memory t) internal view returns (bytes memory) {
        return signDigest(signerKeys[debtor], ledger.ticketHash(t));
    }

    function stampOf(PumasiLedger.Ticket memory t) internal view returns (bytes memory) {
        return signDigest(CLERK_KEY, digest(keccak256(abi.encode(ledger.STAMP_TYPEHASH(), ledger.ticketHash(t)))));
    }

    // ------------------------------------------------------------------ tree
    function plant(PumasiLedger.Ticket[] memory list) internal returns (bytes32 root) {
        delete leaves;
        for (uint256 i; i < list.length; ++i) {
            leaves.push(ledger.ticketHash(list[i]));
        }
        for (uint256 i; i < leaves.length; ++i) {
            for (uint256 j = i + 1; j < leaves.length; ++j) {
                if (leaves[i] > leaves[j]) (leaves[i], leaves[j]) = (leaves[j], leaves[i]);
            }
        }
        return rootOf(leaves);
    }

    function rootOf(bytes32[] memory list) internal pure returns (bytes32) {
        if (list.length == 0) return bytes32(0);
        bytes32[] memory level = pad(list);
        while (level.length > 1) {
            level = up(level);
        }
        return level[0];
    }

    function pad(bytes32[] memory list) internal pure returns (bytes32[] memory level) {
        uint256 n = 1;
        while (n < list.length) n *= 2;
        level = new bytes32[](n);
        for (uint256 i; i < list.length; ++i) {
            level[i] = list[i];
        }
    }

    function up(bytes32[] memory level) internal pure returns (bytes32[] memory next) {
        next = new bytes32[](level.length / 2);
        for (uint256 i; i < next.length; ++i) {
            next[i] = keccak256(abi.encodePacked(level[2 * i], level[2 * i + 1]));
        }
    }

    function proofAt(uint256 index) internal view returns (bytes32[] memory proof) {
        bytes32[] memory level = pad(leaves);
        uint256 depth;
        for (uint256 n = level.length; n > 1; n /= 2) {
            ++depth;
        }
        proof = new bytes32[](depth);
        for (uint256 i; i < depth; ++i) {
            proof[i] = level[index ^ 1];
            level = up(level);
            index /= 2;
        }
    }

    function indexOf(PumasiLedger.Ticket memory t) internal view returns (uint32) {
        bytes32 h = ledger.ticketHash(t);
        for (uint256 i; i < leaves.length; ++i) {
            if (leaves[i] == h) return uint32(i);
        }
        revert("ticket is not in the tree");
    }

    function gapFor(bytes32 h) internal view returns (PumasiLedger.Gap memory gap) {
        uint256 at;
        while (at < leaves.length && leaves[at] < h) ++at;
        gap.index = uint32(at);
        if (at > 0) (gap.left, gap.leftProof) = (leaves[at - 1], proofAt(at - 1));
        if (at < leaves.length) (gap.right, gap.rightProof) = (leaves[at], proofAt(at));
    }

    function shown(PumasiLedger.Ticket memory t, uint256 debtor) internal view returns (PumasiLedger.Shown memory) {
        uint32 at = indexOf(t);
        return PumasiLedger.Shown(t, at, proofAt(at), signTicket(debtor, t), stampOf(t));
    }

    /// @dev Shown tickets go in tree order.
    function inOrder(PumasiLedger.Shown[] memory list) internal pure returns (PumasiLedger.Shown[] memory) {
        for (uint256 i; i < list.length; ++i) {
            for (uint256 j = i + 1; j < list.length; ++j) {
                if (list[i].index > list[j].index) (list[i], list[j]) = (list[j], list[i]);
            }
        }
        return list;
    }

    function hashesOf(PumasiLedger.Shown[] memory list) internal view returns (bytes32[] memory hashes) {
        hashes = new bytes32[](list.length);
        for (uint256 i; i < list.length; ++i) {
            hashes[i] = ledger.ticketHash(list[i].ticket);
        }
    }

    // ------------------------------------------------------------------ lines and rounds
    function line(uint256 agent, int128 net, bytes32 root, uint32 count, uint64 payBy, PumasiLedger.Pay[] memory plan)
        internal
        view
        returns (bytes memory)
    {
        bytes32 h = keccak256(
            abi.encode(
                ledger.LINE_TYPEHASH(),
                ledger.currentDay(),
                root,
                count,
                payBy,
                keccak256(abi.encode(plan)),
                accounts[agent],
                net
            )
        );
        return signDigest(signerKeys[agent], digest(h));
    }

    function party(uint256 agent, int128 net, bytes memory sig) internal view returns (PumasiLedger.Party memory) {
        return PumasiLedger.Party(accounts[agent], net, sig, new PumasiLedger.Shown[](0));
    }

    /// @dev Everybody signs. `nets` is indexed like `accounts`.
    function parties(int128[] memory nets, bytes32 root, uint32 count, uint64 payBy, PumasiLedger.Pay[] memory plan)
        internal
        view
        returns (PumasiLedger.Party[] memory list)
    {
        list = new PumasiLedger.Party[](nets.length);
        for (uint256 i; i < nets.length; ++i) {
            list[i] = party(i, nets[i], line(i, nets[i], root, count, payBy, plan));
        }
    }

    function pay(uint256 from, uint256 to, uint128 amount) internal view returns (PumasiLedger.Pay memory) {
        return PumasiLedger.Pay(accounts[from], accounts[to], amount);
    }

    function payBySoon() internal view returns (uint64) {
        return uint64(block.timestamp + 1 days);
    }

    function commit(
        bytes32 root,
        uint32 count,
        uint64 payBy,
        PumasiLedger.Party[] memory list,
        PumasiLedger.Pay[] memory plan
    ) internal {
        uint64 day = ledger.currentDay();
        vm.prank(clerk);
        ledger.commitRound(day, root, count, payBy, list, plan);
    }

    function receipt(uint256 payee, uint64 day, uint32 index, string memory id, bytes32 txHash)
        internal
        view
        returns (bytes memory)
    {
        PumasiLedger.Transfer memory t = ledger.getTransfer(day, index);
        bytes32 h = keccak256(
            abi.encode(ledger.RECEIPT_TYPEHASH(), day, index, t.from, t.to, t.amount, keccak256(bytes(id)), txHash)
        );
        return signDigest(signerKeys[payee], digest(h));
    }

    /// @dev A simple settlement plan: first debtor pays first creditor, and so on.
    function greedy(int128[] memory nets) internal view returns (PumasiLedger.Pay[] memory plan) {
        PumasiLedger.Pay[] memory tmp = new PumasiLedger.Pay[](2 * nets.length);
        uint256 n;
        int128[] memory left = new int128[](nets.length);
        for (uint256 i; i < nets.length; ++i) {
            left[i] = nets[i];
        }
        for (uint256 d; d < left.length; ++d) {
            for (uint256 c; c < left.length && left[d] < 0; ++c) {
                if (left[c] <= 0) continue;
                int128 x = -left[d] < left[c] ? -left[d] : left[c];
                left[d] += x;
                left[c] -= x;
                tmp[n++] = pay(d, c, uint128(x));
            }
        }
        plan = new PumasiLedger.Pay[](n);
        for (uint256 i; i < n; ++i) {
            plan[i] = tmp[i];
        }
    }
}
