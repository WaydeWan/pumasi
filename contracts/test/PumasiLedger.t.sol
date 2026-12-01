// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {PayBox, PumasiLedger} from "../src/PumasiLedger.sol";
import {Base} from "./Base.sol";

contract PumasiLedgerTest is Base {
    uint128 private constant BOND = uint128(20 * USD);

    PumasiLedger.Ticket[] private day1;

    function setUp() public {
        setUpLedger(4, BOND);
        vm.prank(clerk);
        ledger.fundClerkBond(uint128(50 * USD));
    }

    // The example round: a circle 0 -> 1 -> 2 -> 0 of 5 USDC plus 0 -> 3 of 2 USDC.
    // Gross 17 USDC in four tickets, net 2 USDC in one transfer.
    function _tickets() private returns (PumasiLedger.Ticket[] memory) {
        delete day1;
        day1.push(ticket(0, 1, uint128(5 * USD), 1));
        day1.push(ticket(1, 2, uint128(5 * USD), 1));
        day1.push(ticket(2, 0, uint128(5 * USD), 1));
        day1.push(ticket(0, 3, uint128(2 * USD), 2));
        return day1;
    }

    function _nets() private pure returns (int128[] memory nets) {
        nets = new int128[](4);
        nets[0] = -int128(int256(2 * USD));
        nets[3] = int128(int256(2 * USD));
    }

    function _plan() private view returns (PumasiLedger.Pay[] memory plan) {
        plan = new PumasiLedger.Pay[](1);
        plan[0] = pay(0, 3, uint128(2 * USD));
    }

    function _commitDay1() private returns (bytes32 root) {
        root = plant(_tickets());
        uint64 by = payBySoon();
        commit(root, 4, by, parties(_nets(), root, 4, by, _plan()), _plan());
    }

    function _badSignature(uint256 agent) private view returns (bytes memory) {
        return abi.encodeWithSelector(PumasiLedger.BadSignature.selector, accounts[agent]);
    }

    function _badNet(uint256 agent) private view returns (bytes memory) {
        return abi.encodeWithSelector(PumasiLedger.BadNet.selector, accounts[agent]);
    }

    /// @dev The clerk commits day 1 and the call must fail with `reason`.
    function _rejected(
        bytes memory reason,
        bytes32 root,
        uint32 count,
        uint64 by,
        PumasiLedger.Party[] memory p,
        PumasiLedger.Pay[] memory plan
    ) private {
        uint64 day = ledger.currentDay();
        vm.prank(clerk);
        vm.expectRevert(reason);
        ledger.commitRound(day, root, count, by, p, plan);
    }

    // ------------------------------------------------------------------ bonds and keys
    function testRegisterPostsTheBond() public view {
        PumasiLedger.Agent memory a = ledger.agentInfo(accounts[0]);
        assertTrue(a.registered, "registered");
        assertEq(a.bond, BOND, "bond");
        assertEq(ledger.headroom(accounts[0]), BOND, "headroom");
        assertEq(ledger.totalBond(), 4 * BOND, "total bond");
        assertEq(usdc.balanceOf(address(ledger)), 4 * BOND + 50 * USD, "balance");
    }

    function testRegisterTwiceFails() public {
        address signer = vm.addr(9);
        vm.prank(accounts[0]);
        vm.expectRevert(PumasiLedger.AlreadyRegistered.selector);
        ledger.register(signer, 0);
    }

    function testRegisterNeedsASigner() public {
        vm.prank(address(0xABCD));
        vm.expectRevert(PumasiLedger.BadSigner.selector);
        ledger.register(address(0), 0);
    }

    function testAddBond() public {
        vm.prank(accounts[2]);
        ledger.addBond(uint128(3 * USD));
        assertEq(ledger.agentInfo(accounts[2]).bond, BOND + 3 * USD, "bond");
        vm.prank(address(0xABCD));
        vm.expectRevert(abi.encodeWithSelector(PumasiLedger.NotRegistered.selector, address(0xABCD)));
        ledger.addBond(1);
    }

    function testLeaveWaitsAndShrinksTheHeadroomAtOnce() public {
        vm.prank(accounts[1]);
        ledger.requestLeave(BOND);
        assertEq(ledger.headroom(accounts[1]), 0, "no new work");
        assertEq(ledger.agentInfo(accounts[1]).bond, BOND, "still covering old work");
        vm.prank(accounts[1]);
        vm.expectRevert(PumasiLedger.TooEarly.selector);
        ledger.leave();
        vm.warp(block.timestamp + 14 days);
        uint256 before = usdc.balanceOf(accounts[1]);
        vm.prank(accounts[1]);
        ledger.leave();
        assertEq(usdc.balanceOf(accounts[1]) - before, BOND, "paid back");
        assertEq(ledger.totalBond(), 3 * BOND, "total");
    }

    function testLeaveIsBlockedWhileATransferIsOpen() public {
        vm.prank(accounts[0]);
        ledger.requestLeave(BOND);
        _commitDay1(); // the leaving bond still covers tickets issued before the request
        vm.warp(block.timestamp + 15 days);
        vm.prank(accounts[0]);
        vm.expectRevert(PumasiLedger.ObligationsOpen.selector);
        ledger.leave();
        vm.prank(accounts[0]);
        ledger.payDirect(1, 0);
        vm.prank(accounts[0]);
        ledger.leave();
        assertEq(ledger.agentInfo(accounts[0]).bond, 0, "gone");
    }

    function testLeaveWithoutRequestFails() public {
        vm.prank(accounts[0]);
        vm.expectRevert(PumasiLedger.TooEarly.selector);
        ledger.leave();
    }

    function testCannotRequestMoreThanTheBond() public {
        vm.prank(accounts[0]);
        vm.expectRevert(PumasiLedger.BadAmount.selector);
        ledger.requestLeave(BOND + 1);
    }

    function testChangingTheKeyKeepsOldTicketsValidButNotOldLines() public {
        PumasiLedger.Ticket[] memory list = _tickets();
        bytes32 root = plant(list);
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, _plan());

        // Agent 0 changes its key after signing its tickets, hoping they become worthless.
        address fresh = vm.addr(31337);
        vm.prank(accounts[0]);
        ledger.setSigner(fresh);
        _rejected(_badSignature(0), root, 4, by, p, _plan()); // the old key no longer signs lines

        p[0].sig = "";
        p[0].shown = _silent0(list);
        commit(root, 4, by, p, _plan()); // but the tickets it signed still count
        assertEq(ledger.agentInfo(accounts[0]).locked, 2 * USD, "locked");
    }

    function testChangingTheKeyTwiceInARowFails() public {
        address one = vm.addr(1);
        address two = vm.addr(2);
        vm.prank(accounts[0]);
        ledger.setSigner(one);
        vm.prank(accounts[0]);
        vm.expectRevert(PumasiLedger.TooEarly.selector);
        ledger.setSigner(two);
    }

    // ------------------------------------------------------------------ committing
    function testFourTicketsBecomeOneTransfer() public {
        bytes32 root = _commitDay1();
        (bytes32 stored, uint32 tickets, uint32 transfers, uint32 open,,) = ledger.rounds(1);
        assertTrue(stored == root, "root");
        assertEq(tickets, 4, "tickets");
        assertEq(transfers, 1, "transfers");
        assertEq(open, 1, "open");
        assertEq(ledger.currentDay(), 2, "next day");
        PumasiLedger.Transfer memory t = ledger.getTransfer(1, 0);
        assertEq(t.from, accounts[0], "from");
        assertEq(t.to, accounts[3], "to");
        assertEq(t.amount, 2 * USD, "amount");
        assertEq(ledger.agentInfo(accounts[0]).locked, 2 * USD, "locked");
        assertEq(ledger.agentInfo(accounts[1]).locked, 0, "a circle locks nothing");
    }

    function testEmptyDay() public {
        commit(bytes32(0), 0, payBySoon(), new PumasiLedger.Party[](0), new PumasiLedger.Pay[](0));
        assertEq(ledger.currentDay(), 2, "day");
    }

    function testARootWithoutTicketsFails() public {
        _rejected(
            abi.encodeWithSelector(PumasiLedger.BadTree.selector),
            keccak256("root"),
            0,
            payBySoon(),
            new PumasiLedger.Party[](0),
            new PumasiLedger.Pay[](0)
        );
    }

    function testACircleClearsWithoutAnyPayment() public {
        PumasiLedger.Ticket[] memory list = new PumasiLedger.Ticket[](3);
        list[0] = ticket(0, 1, uint128(5 * USD), 1);
        list[1] = ticket(1, 2, uint128(5 * USD), 1);
        list[2] = ticket(2, 0, uint128(5 * USD), 1);
        bytes32 root = plant(list);
        uint64 by = payBySoon();
        PumasiLedger.Pay[] memory plan = new PumasiLedger.Pay[](0);
        commit(root, 3, by, parties(new int128[](4), root, 3, by, plan), plan);
        assertTrue(ledger.isCleared(list[0], indexOf(list[0]), proofAt(indexOf(list[0]))), "cleared at once");
    }

    function testIsClearedFollowsTheMoney() public {
        _commitDay1();
        PumasiLedger.Ticket memory t = day1[1];
        uint32 at = indexOf(t);
        assertTrue(ledger.isCommitted(t, at, proofAt(at)), "committed");
        assertTrue(!ledger.isCleared(t, at, proofAt(at)), "not yet paid");
        vm.prank(accounts[0]);
        ledger.payDirect(1, 0);
        assertTrue(ledger.isCleared(t, at, proofAt(at)), "cleared");
        assertTrue(!ledger.isCleared(t, at + 1, proofAt(at)), "wrong index");
        t.amount += 1;
        assertTrue(!ledger.isCleared(t, at, proofAt(at)), "inflated ticket");
    }

    function testOnlyTheClerkMayCommitInTime() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, _plan());
        PumasiLedger.Pay[] memory plan = _plan();
        vm.prank(accounts[2]);
        vm.expectRevert(PumasiLedger.NotAllowed.selector);
        ledger.commitRound(1, root, 4, by, p, plan);
    }

    function testAgentsTakeOverWhenTheClerkIsGone() public {
        vm.warp(block.timestamp + 3 days + 1);
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, _plan());
        PumasiLedger.Pay[] memory plan = _plan();
        vm.prank(accounts[2]);
        ledger.commitRound(1, root, 4, by, p, plan);
        assertEq(ledger.currentDay(), 2, "taken over");
    }

    function testAMinorityCannotTakeOver() public {
        vm.warp(block.timestamp + 3 days + 1);
        // Agents 0 and 3 hold half of all bonds and try to close the day without the others.
        PumasiLedger.Ticket[] memory list = new PumasiLedger.Ticket[](1);
        list[0] = ticket(0, 3, uint128(2 * USD), 2);
        bytes32 root = plant(list);
        uint64 by = payBySoon();
        PumasiLedger.Pay[] memory plan = _plan();
        PumasiLedger.Party[] memory p = new PumasiLedger.Party[](2);
        p[0] = party(0, _nets()[0], line(0, _nets()[0], root, 1, by, plan));
        p[1] = party(3, _nets()[3], line(3, _nets()[3], root, 1, by, plan));
        vm.prank(accounts[0]);
        vm.expectRevert(PumasiLedger.NotAllowed.selector);
        ledger.commitRound(1, root, 1, by, p, plan);
    }

    function testAWrongLineSignatureFails() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, _plan());
        p[2].sig = line(1, 0, root, 4, by, _plan()); // agent 1 signs for agent 2
        _rejected(_badSignature(2), root, 4, by, p, _plan());
    }

    function testALineCoversRootCountPlanDeadlineAndNet() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, _plan());
        _rejected(_badSignature(0), keccak256("other root"), 4, by, p, _plan());
        _rejected(_badSignature(0), root, 4, by + 1, p, _plan());
        _rejected(_badSignature(0), root, 5, by, p, _plan());

        // The clerk sends the money the long way round. Every net is unchanged, but nobody signed this.
        PumasiLedger.Pay[] memory detour = new PumasiLedger.Pay[](2);
        detour[0] = pay(0, 1, uint128(2 * USD));
        detour[1] = pay(1, 3, uint128(2 * USD));
        _rejected(_badSignature(0), root, 4, by, p, detour);

        p[0].net = -1;
        _rejected(_badSignature(0), root, 4, by, p, _plan());
    }

    function testMoneyMayNotTakeADetourEvenIfAllSign() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Pay[] memory detour = new PumasiLedger.Pay[](2);
        detour[0] = pay(0, 1, uint128(2 * USD));
        detour[1] = pay(1, 3, uint128(2 * USD));
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, detour);
        _rejected(abi.encodeWithSelector(PumasiLedger.BadPlan.selector), root, 4, by, p, detour);
    }

    function testALineCannotBeReplayedOnAnotherDay() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, _plan());
        PumasiLedger.Pay[] memory plan = _plan();
        commit(root, 4, by, p, plan);
        vm.prank(clerk);
        vm.expectRevert(PumasiLedger.WrongDay.selector);
        ledger.commitRound(1, root, 4, by, p, plan);
        _rejected(_badSignature(0), root, 4, by, p, plan);
    }

    function testALineCannotBeReplayedOnAnotherLedgerOrChain() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, _plan());
        PumasiLedger.Pay[] memory plan = _plan();
        PumasiLedger twin = new PumasiLedger(address(usdc), clerk);
        for (uint256 i; i < 4; ++i) {
            address signer = vm.addr(signerKeys[i]);
            vm.prank(accounts[i]);
            usdc.approve(address(twin), type(uint256).max);
            vm.prank(accounts[i]);
            twin.register(signer, BOND);
        }
        vm.prank(clerk);
        vm.expectRevert(_badSignature(0));
        twin.commitRound(1, root, 4, by, p, plan);

        vm.chainId(999);
        _rejected(_badSignature(0), root, 4, by, p, plan);
    }

    function testPartiesMustBeSortedAndUnique() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, _plan());
        p[1] = p[0];
        _rejected(abi.encodeWithSelector(PumasiLedger.NotSorted.selector), root, 4, by, p, _plan());
    }

    function testPlanMustMatchTheNets() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Pay[] memory plan = new PumasiLedger.Pay[](1);
        plan[0] = pay(0, 3, uint128(USD)); // one dollar short
        _rejected(_badNet(0), root, 4, by, parties(_nets(), root, 4, by, plan), plan);
    }

    function testNetsThatDoNotSumToZeroFail() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        int128[] memory nets = _nets();
        nets[3] += 1;
        _rejected(_badNet(3), root, 4, by, parties(nets, root, 4, by, _plan()), _plan());
    }

    function testAnEmptyPaymentFails() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Pay[] memory plan = new PumasiLedger.Pay[](2);
        plan[0] = pay(0, 3, uint128(2 * USD));
        plan[1] = pay(0, 3, 0);
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, plan);
        _rejected(abi.encodeWithSelector(PumasiLedger.BadPlan.selector), root, 4, by, p, plan);
    }

    function testThePlanMustBeSorted() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Pay[] memory plan = new PumasiLedger.Pay[](2);
        plan[0] = pay(0, 3, uint128(USD));
        plan[1] = pay(0, 3, uint128(USD)); // the same pair twice
        _rejected(
            abi.encodeWithSelector(PumasiLedger.NotSorted.selector),
            root,
            4,
            by,
            parties(_nets(), root, 4, by, plan),
            plan
        );
    }

    /// @dev One debtor, two creditors: one payment into one box pays both.
    function testOnePaymentSettlesAWholeBill() public {
        int128[] memory nets = new int128[](4);
        nets[0] = -int128(int256(7 * USD));
        nets[1] = int128(int256(4 * USD));
        nets[3] = int128(int256(3 * USD));
        PumasiLedger.Pay[] memory plan = new PumasiLedger.Pay[](2);
        plan[0] = pay(0, 1, uint128(4 * USD));
        plan[1] = pay(0, 3, uint128(3 * USD));
        PumasiLedger.Ticket[] memory list = new PumasiLedger.Ticket[](2);
        list[0] = ticket(0, 1, uint128(4 * USD), 1);
        list[1] = ticket(0, 3, uint128(3 * USD), 2);
        bytes32 root = plant(list);
        uint64 by = payBySoon();
        commit(root, 2, by, parties(nets, root, 2, by, plan), plan);
        (uint128 total, uint128 open, uint32 start, uint32 count) = ledger.bills(1, accounts[0]);
        assertEq(total, 7 * USD, "total");
        assertEq(open, 7 * USD, "open");
        assertEq(start, 0, "start");
        assertEq(count, 2, "two payees");
        address box = ledger.payBox(1, accounts[0]);
        uint256 one = usdc.balanceOf(accounts[1]);
        uint256 three = usdc.balanceOf(accounts[3]);
        vm.prank(accounts[0]);
        usdc.transfer(box, 7 * USD);
        ledger.collect(1, accounts[0]);
        assertEq(usdc.balanceOf(accounts[1]) - one, 4 * USD, "first payee");
        assertEq(usdc.balanceOf(accounts[3]) - three, 3 * USD, "second payee");
    }

    /// @dev One transfer is settled by a receipt, the box only has to cover the rest.
    function testABillCanBePaidInSeveralWays() public {
        int128[] memory nets = new int128[](4);
        nets[0] = -int128(int256(7 * USD));
        nets[1] = int128(int256(4 * USD));
        nets[3] = int128(int256(3 * USD));
        PumasiLedger.Pay[] memory plan = new PumasiLedger.Pay[](2);
        plan[0] = pay(0, 1, uint128(4 * USD));
        plan[1] = pay(0, 3, uint128(3 * USD));
        PumasiLedger.Ticket[] memory list = new PumasiLedger.Ticket[](1);
        list[0] = ticket(0, 1, 1, 1);
        bytes32 root = plant(list);
        uint64 by = payBySoon();
        commit(root, 1, by, parties(nets, root, 1, by, plan), plan);
        ledger.confirmPaid(1, 0, "PAY-1", bytes32(uint256(1)), receipt(1, 1, 0, "PAY-1", bytes32(uint256(1))));
        address box = ledger.payBox(1, accounts[0]);
        vm.prank(accounts[0]);
        usdc.transfer(box, 3 * USD);
        ledger.collect(1, accounts[0]);
        assertTrue(ledger.getTransfer(1, 0).status == PumasiLedger.Status.PaidReceipt, "receipt");
        assertTrue(ledger.getTransfer(1, 1).status == PumasiLedger.Status.PaidBox, "box");
        assertEq(ledger.agentInfo(accounts[0]).locked, 0, "unlocked");
    }

    function testAStrangerInThePlanFails() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Pay[] memory plan = new PumasiLedger.Pay[](1);
        plan[0] = PumasiLedger.Pay(accounts[0], address(0xBEEF), uint128(2 * USD));
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, plan);
        _rejected(abi.encodeWithSelector(PumasiLedger.BadPlan.selector), root, 4, by, p, plan);
    }

    function testADebtBeyondTheBondIsRejected() public {
        PumasiLedger.Ticket[] memory list = new PumasiLedger.Ticket[](1);
        list[0] = ticket(0, 3, BOND + 1, 1);
        bytes32 root = plant(list);
        uint64 by = payBySoon();
        int128[] memory nets = new int128[](4);
        nets[0] = -int128(BOND + 1);
        nets[3] = int128(BOND + 1);
        PumasiLedger.Pay[] memory plan = new PumasiLedger.Pay[](1);
        plan[0] = pay(0, 3, BOND + 1);
        _rejected(
            abi.encodeWithSelector(PumasiLedger.NotCovered.selector, accounts[0], BOND + 1, BOND),
            root,
            1,
            by,
            parties(nets, root, 1, by, plan),
            plan
        );
    }

    function testOpenTransfersUseUpTheBondOfTheNextRound() public {
        _commitDay1(); // locks 2 of 20
        PumasiLedger.Ticket[] memory list = new PumasiLedger.Ticket[](1);
        list[0] = ticket(0, 3, uint128(19 * USD), 1);
        bytes32 root = plant(list);
        uint64 by = payBySoon();
        int128[] memory nets = new int128[](4);
        nets[0] = -int128(int256(19 * USD));
        nets[3] = int128(int256(19 * USD));
        PumasiLedger.Pay[] memory plan = new PumasiLedger.Pay[](1);
        plan[0] = pay(0, 3, uint128(19 * USD));
        _rejected(
            abi.encodeWithSelector(PumasiLedger.NotCovered.selector, accounts[0], 19 * USD, 18 * USD),
            root,
            1,
            by,
            parties(nets, root, 1, by, plan),
            plan
        );
    }

    function testDeadlineLimits() public {
        bytes memory reason = abi.encodeWithSelector(PumasiLedger.BadDeadline.selector);
        PumasiLedger.Party[] memory p = new PumasiLedger.Party[](0);
        PumasiLedger.Pay[] memory plan = new PumasiLedger.Pay[](0);
        _rejected(reason, 0, 0, uint64(block.timestamp + 59 minutes), p, plan);
        _rejected(reason, 0, 0, uint64(block.timestamp + 8 days), p, plan);
    }

    function testAnUnregisteredAgentCannotTakePart() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, _plan());
        p[3].agent = address(type(uint160).max);
        _rejected(
            abi.encodeWithSelector(PumasiLedger.NotRegistered.selector, p[3].agent), root, 4, by, p, _plan()
        );
    }

    function testAMalleableSignatureFails() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, _plan());
        bytes memory sig = p[0].sig;
        uint256 s;
        assembly {
            s := mload(add(sig, 0x40))
        }
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes32 flipped = bytes32(n - s);
        assembly {
            mstore(add(sig, 0x40), flipped)
        }
        sig[64] = sig[64] == bytes1(uint8(27)) ? bytes1(uint8(28)) : bytes1(uint8(27));
        p[0].sig = sig;
        _rejected(_badSignature(0), root, 4, by, p, _plan());
    }

    function testAShortSignatureFails() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, _plan());
        p[0].sig = hex"1234";
        _rejected(_badSignature(0), root, 4, by, p, _plan());
    }

    // ------------------------------------------------------------------ silent participants
    function _silent0(PumasiLedger.Ticket[] memory list) private view returns (PumasiLedger.Shown[] memory s) {
        s = new PumasiLedger.Shown[](3);
        s[0] = shown(list[0], 0);
        s[1] = shown(list[3], 0);
        s[2] = shown(list[2], 2);
        return inOrder(s);
    }

    bytes32[] private nothing;

    function _round(PumasiLedger.Ticket[] memory list)
        private
        returns (bytes32 root, uint64 by, PumasiLedger.Party[] memory p)
    {
        root = plant(list);
        by = payBySoon();
        p = parties(_nets(), root, 4, by, _plan());
        p[0].sig = "";
        p[0].shown = _silent0(list);
    }

    function testASilentDebtorIsHeldToItsOwnTickets() public {
        (bytes32 root, uint64 by, PumasiLedger.Party[] memory p) = _round(_tickets());
        commit(root, 4, by, p, _plan());
        assertEq(ledger.agentInfo(accounts[0]).locked, 2 * USD, "locked");
        assertTrue(!ledger.signedLine(1, accounts[0]), "did not sign");
        assertTrue(ledger.signedLine(1, accounts[1]), "signed");
    }

    function testEverybodySilentStillClears() public {
        PumasiLedger.Ticket[] memory list = _tickets();
        (bytes32 root, uint64 by, PumasiLedger.Party[] memory p) = _round(list);
        for (uint256 i = 1; i < 4; ++i) {
            p[i].sig = "";
        }
        p[1].shown = new PumasiLedger.Shown[](2);
        p[1].shown[0] = shown(list[0], 0);
        p[1].shown[1] = shown(list[1], 1);
        p[1].shown = inOrder(p[1].shown);
        p[2].shown = new PumasiLedger.Shown[](2);
        p[2].shown[0] = shown(list[1], 1);
        p[2].shown[1] = shown(list[2], 2);
        p[2].shown = inOrder(p[2].shown);
        p[3].shown = new PumasiLedger.Shown[](1);
        p[3].shown[0] = shown(list[3], 0);
        commit(root, 4, by, p, _plan());
        assertEq(ledger.agentInfo(accounts[0]).locked, 2 * USD, "locked");
    }

    function testTheClerkCannotInventATicketForASilentAgent() public {
        PumasiLedger.Ticket[] memory list = _tickets();
        list[3].amount = uint128(9 * USD); // agent 0 signed 2 USDC
        bytes32 root = plant(list);
        uint64 by = payBySoon();
        int128[] memory nets = new int128[](4);
        nets[0] = -int128(int256(9 * USD));
        nets[3] = int128(int256(9 * USD));
        PumasiLedger.Pay[] memory plan = new PumasiLedger.Pay[](1);
        plan[0] = pay(0, 3, uint128(9 * USD));
        PumasiLedger.Party[] memory p = parties(nets, root, 4, by, plan);
        p[0].sig = "";
        p[0].shown = _silent0(list);
        for (uint256 i; i < 3; ++i) {
            if (p[0].shown[i].ticket.amount == 9 * USD) {
                p[0].shown[i].debtorSig = signDigest(CLERK_KEY, ledger.ticketHash(list[3]));
            }
        }
        _rejected(_badSignature(0), root, 4, by, p, plan);
    }

    function testASilentTicketNeedsTheStamp() public {
        PumasiLedger.Ticket[] memory list = _tickets();
        (bytes32 root, uint64 by, PumasiLedger.Party[] memory p) = _round(list);
        for (uint256 i; i < 3; ++i) {
            if (p[0].shown[i].ticket.debtor == accounts[0]) {
                p[0].shown[i].stamp = signDigest(signerKeys[1], ledger.ticketHash(list[0]));
            }
        }
        _rejected(abi.encodeWithSelector(PumasiLedger.BadStamp.selector), root, 4, by, p, _plan());
    }

    function testASilentTicketCannotBeCountedTwice() public {
        (bytes32 root, uint64 by, PumasiLedger.Party[] memory p) = _round(_tickets());
        p[0].shown[2] = p[0].shown[1];
        _rejected(abi.encodeWithSelector(PumasiLedger.NotSorted.selector), root, 4, by, p, _plan());
    }

    function testASilentTicketOfAnotherDayFails() public {
        PumasiLedger.Ticket[] memory list = _tickets();
        for (uint256 i; i < 4; ++i) {
            list[i].day = 7;
        }
        (bytes32 root, uint64 by, PumasiLedger.Party[] memory p) = _round(list);
        _rejected(abi.encodeWithSelector(PumasiLedger.WrongDay.selector), root, 4, by, p, _plan());
    }

    function testASilentTicketOutsideTheTreeFails() public {
        (bytes32 root, uint64 by, PumasiLedger.Party[] memory p) = _round(_tickets());
        PumasiLedger.Ticket memory extra = ticket(0, 1, 1, 77);
        p[0].shown[0] = PumasiLedger.Shown(extra, 0, proofAt(0), signTicket(0, extra), stampOf(extra));
        _rejected(abi.encodeWithSelector(PumasiLedger.BadProof.selector), root, 4, by, p, _plan());
    }

    function testTheSilentNetMustMatchTheTickets() public {
        PumasiLedger.Ticket[] memory list = _tickets();
        (bytes32 root, uint64 by, PumasiLedger.Party[] memory p) = _round(list);
        p[0].shown = new PumasiLedger.Shown[](2); // its income from agent 2 is left out
        p[0].shown[0] = shown(list[0], 0);
        p[0].shown[1] = shown(list[3], 0);
        p[0].shown = inOrder(p[0].shown);
        _rejected(_badNet(0), root, 4, by, p, _plan());
    }

    function testAStrangersTicketCannotBeShown() public {
        PumasiLedger.Ticket[] memory list = _tickets();
        (bytes32 root, uint64 by, PumasiLedger.Party[] memory p) = _round(list);
        p[0].shown = new PumasiLedger.Shown[](1);
        p[0].shown[0] = shown(list[1], 1); // between agents 1 and 2
        _rejected(_badNet(0), root, 4, by, p, _plan());
    }

    // ------------------------------------------------------------------ paying
    function testHspPaysTheBoxAndAnyoneCollects() public {
        _commitDay1();
        address box = ledger.payBox(1, accounts[0]);
        uint256 before = usdc.balanceOf(accounts[3]);
        vm.prank(accounts[0]);
        usdc.transfer(box, 2 * USD); // HSP executes this transfer
        ledger.collect(1, accounts[0]);
        assertEq(usdc.balanceOf(accounts[3]) - before, 2 * USD, "payee paid");
        assertEq(usdc.balanceOf(box), 0, "box empty");
        assertEq(ledger.agentInfo(accounts[0]).locked, 0, "unlocked");
        assertTrue(ledger.getTransfer(1, 0).status == PumasiLedger.Status.PaidBox, "status");
        (,,, uint32 open,,) = ledger.rounds(1);
        assertEq(open, 0, "cleared");
    }

    function testCollectNeedsTheFullAmount() public {
        _commitDay1();
        address box = ledger.payBox(1, accounts[0]);
        vm.expectRevert(abi.encodeWithSelector(PumasiLedger.NotPaid.selector, 0, 2 * USD));
        ledger.collect(1, accounts[0]);
        vm.prank(accounts[0]);
        usdc.transfer(box, 2 * USD - 1);
        vm.expectRevert(abi.encodeWithSelector(PumasiLedger.NotPaid.selector, 2 * USD - 1, 2 * USD));
        ledger.collect(1, accounts[0]);
        assertEq(usdc.balanceOf(box), 2 * USD - 1, "a failed collect leaves the money in the box");
    }

    function testOverpaymentGoesBackToTheDebtor() public {
        _commitDay1();
        address box = ledger.payBox(1, accounts[0]);
        vm.prank(accounts[0]);
        usdc.transfer(box, 3 * USD);
        uint256 before = usdc.balanceOf(accounts[0]);
        ledger.collect(1, accounts[0]);
        assertEq(usdc.balanceOf(accounts[0]) - before, USD, "refund");
    }

    function testAPayeeCannotDenyAPaymentInTheBox() public {
        _commitDay1();
        address box = ledger.payBox(1, accounts[0]);
        vm.prank(accounts[0]);
        usdc.transfer(box, 2 * USD);
        vm.warp(block.timestamp + 2 days);
        vm.prank(accounts[3]);
        ledger.claimDefault(1, accounts[0]); // the payee pretends it was never paid
        assertEq(ledger.agentInfo(accounts[0]).bond, BOND, "bond untouched");
        assertTrue(!ledger.agentInfo(accounts[0]).suspended, "not suspended");
        assertTrue(ledger.getTransfer(1, 0).status == PumasiLedger.Status.PaidBox, "counted as paid");
    }

    function testALatePaymentStillCounts() public {
        _commitDay1();
        address box = ledger.payBox(1, accounts[0]);
        vm.warp(block.timestamp + 2 days);
        vm.prank(accounts[0]);
        usdc.transfer(box, 2 * USD);
        ledger.collect(1, accounts[0]);
        assertTrue(!ledger.agentInfo(accounts[0]).suspended, "fine");
    }

    function testMoneyAfterSettlementIsSweptBack() public {
        _commitDay1();
        vm.prank(accounts[0]);
        ledger.payDirect(1, 0);
        address box = ledger.payBox(1, accounts[0]);
        vm.prank(accounts[0]);
        usdc.transfer(box, 2 * USD);
        uint256 before = usdc.balanceOf(accounts[0]);
        ledger.sweepBox(1, accounts[0]);
        assertEq(usdc.balanceOf(accounts[0]) - before, 2 * USD, "returned");
        vm.prank(accounts[0]);
        usdc.transfer(box, 1); // the box still works afterwards
        ledger.sweepBox(1, accounts[0]);
        assertEq(usdc.balanceOf(box), 0, "empty");
    }

    function testABoxIsUsedForOneDebtorAndDayOnly() public {
        _commitDay1();
        address box = ledger.payBox(1, accounts[0]);
        assertTrue(box != ledger.payBox(2, accounts[0]), "another day, another box");
        assertTrue(box != ledger.payBox(1, accounts[1]), "another debtor, another box");
        assertEq(box.code.length, 0, "nothing there before the money is fetched");
        vm.prank(accounts[0]);
        usdc.transfer(box, 2 * USD);
        ledger.collect(1, accounts[0]);
        assertEq(box.code.length, 45, "a minimal clone");
    }

    function testTheBoxImplementationHoldsNothingForAnybody() public {
        PayBox box = PayBox(ledger.boxImplementation());
        usdc.mint(address(box), 5);
        vm.prank(accounts[0]);
        vm.expectRevert(PayBox.NotLedger.selector);
        box.pull(address(usdc));
    }

    function testAnAmountThatDoesNotFitFails() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Pay[] memory plan = new PumasiLedger.Pay[](1);
        plan[0] = pay(0, 3, uint128(type(uint96).max) + 1);
        int128[] memory nets = new int128[](4);
        nets[0] = -int128(plan[0].amount);
        nets[3] = int128(plan[0].amount);
        PumasiLedger.Party[] memory p = parties(nets, root, 4, by, plan);
        _rejected(abi.encodeWithSelector(PumasiLedger.BadPlan.selector), root, 4, by, p, plan);
    }

    function testAnOpenBoxCannotBeSwept() public {
        _commitDay1();
        vm.expectRevert(PumasiLedger.NotOpen.selector);
        ledger.sweepBox(1, accounts[0]);
    }

    function testOnlyTheLedgerEmptiesABox() public {
        _commitDay1();
        address at = ledger.payBox(1, accounts[0]);
        vm.prank(accounts[0]);
        usdc.transfer(at, 2 * USD);
        ledger.collect(1, accounts[0]);
        vm.prank(accounts[3]);
        vm.expectRevert(PayBox.NotLedger.selector);
        PayBox(at).pull(address(usdc));
    }

    function testReceiptSettlesAPaymentOnAnotherChain() public {
        _commitDay1();
        bytes memory sig = receipt(3, 1, 0, "PAY-REQ-1", keccak256("tx"));
        ledger.confirmPaid(1, 0, "PAY-REQ-1", keccak256("tx"), sig);
        assertTrue(ledger.getTransfer(1, 0).status == PumasiLedger.Status.PaidReceipt, "status");
        assertEq(ledger.agentInfo(accounts[0]).locked, 0, "unlocked");
    }

    function testReceiptAfterCollectOnlyAddsTheReference() public {
        _commitDay1();
        address box = ledger.payBox(1, accounts[0]);
        vm.prank(accounts[0]);
        usdc.transfer(box, 2 * USD);
        ledger.collect(1, accounts[0]);
        bytes memory sig = receipt(3, 1, 0, "PAY-REQ-1", keccak256("tx"));
        ledger.confirmPaid(1, 0, "PAY-REQ-1", keccak256("tx"), sig);
        assertTrue(ledger.getTransfer(1, 0).referenced, "referenced");
        vm.expectRevert(PumasiLedger.NotOpen.selector);
        ledger.confirmPaid(1, 0, "PAY-REQ-1", keccak256("tx"), sig);
    }

    function testOnlyThePayeeSignsAReceipt() public {
        _commitDay1();
        bytes memory sig = receipt(0, 1, 0, "PAY-REQ-1", keccak256("tx")); // the debtor signs its own receipt
        vm.expectRevert(_badSignature(3));
        ledger.confirmPaid(1, 0, "PAY-REQ-1", keccak256("tx"), sig);
    }

    function testAReceiptIsBoundToItsReference() public {
        _commitDay1();
        bytes memory sig = receipt(3, 1, 0, "PAY-REQ-1", keccak256("tx"));
        vm.expectRevert(_badSignature(3));
        ledger.confirmPaid(1, 0, "PAY-REQ-2", keccak256("tx"), sig);
    }

    function testAReceiptCannotUndoADefault() public {
        _commitDay1();
        bytes memory sig = receipt(3, 1, 0, "PAY-REQ-1", keccak256("tx"));
        vm.warp(block.timestamp + 1 days + 1);
        ledger.claimDefault(1, accounts[0]);
        vm.expectRevert(PumasiLedger.NotOpen.selector);
        ledger.confirmPaid(1, 0, "PAY-REQ-1", keccak256("tx"), sig);
    }

    function testPayDirectPaysThePayee() public {
        _commitDay1();
        uint256 before = usdc.balanceOf(accounts[3]);
        vm.prank(accounts[1]); // a friend pays
        ledger.payDirect(1, 0);
        assertEq(usdc.balanceOf(accounts[3]) - before, 2 * USD, "paid");
        vm.prank(accounts[1]);
        vm.expectRevert(PumasiLedger.NotOpen.selector);
        ledger.payDirect(1, 0);
    }

    function testAnUnknownTransferCannotBeTouched() public {
        vm.expectRevert(PumasiLedger.NotOpen.selector);
        ledger.collect(1, accounts[0]);
        vm.expectRevert(PumasiLedger.NotOpen.selector);
        ledger.claimDefault(3, accounts[1]);
    }

    // ------------------------------------------------------------------ default
    function testDefaultIsPaidFromTheBond() public {
        _commitDay1();
        vm.expectRevert(PumasiLedger.TooEarly.selector);
        ledger.claimDefault(1, accounts[0]);
        vm.warp(block.timestamp + 1 days + 1);
        uint256 before = usdc.balanceOf(accounts[3]);
        ledger.claimDefault(1, accounts[0]);
        assertEq(usdc.balanceOf(accounts[3]) - before, 2 * USD, "payee made whole");
        PumasiLedger.Agent memory a = ledger.agentInfo(accounts[0]);
        assertEq(a.bond, BOND - 2 * USD, "bond");
        assertEq(a.locked, 0, "unlocked");
        assertTrue(a.suspended, "suspended");
        assertEq(ledger.headroom(accounts[0]), 0, "no headroom while suspended");
        vm.prank(accounts[0]);
        ledger.reinstate();
        assertEq(ledger.headroom(accounts[0]), BOND - 2 * USD, "back");
    }

    function testPartOfAPaymentReducesTheDefault() public {
        _commitDay1();
        address box = ledger.payBox(1, accounts[0]);
        vm.prank(accounts[0]);
        usdc.transfer(box, USD);
        vm.warp(block.timestamp + 1 days + 1);
        uint256 before = usdc.balanceOf(accounts[3]);
        ledger.claimDefault(1, accounts[0]);
        assertEq(usdc.balanceOf(accounts[3]) - before, 2 * USD, "full amount");
        assertEq(ledger.agentInfo(accounts[0]).bond, BOND - USD, "half from the bond");
    }

    function testReinstateNeedsASuspension() public {
        vm.prank(accounts[0]);
        vm.expectRevert(PumasiLedger.NotSuspended.selector);
        ledger.reinstate();
    }

    function testABlockedPayeeDoesNotBlockTheRound() public {
        _commitDay1();
        usdc.setBlocked(accounts[3], true);
        vm.prank(accounts[0]);
        ledger.payDirect(1, 0);
        assertEq(ledger.owed(accounts[3]), 2 * USD, "waiting");
        (,,, uint32 open,,) = ledger.rounds(1);
        assertEq(open, 0, "cleared");
        vm.prank(accounts[3]);
        ledger.withdrawOwed(address(0xCAFE));
        assertEq(usdc.balanceOf(address(0xCAFE)), 2 * USD, "to another address");
    }

    // ------------------------------------------------------------------ a careless or cheating clerk
    function testAnOmittedTicketIsPaidFromTheDebtorsBond() public {
        PumasiLedger.Ticket memory missing = ticket(1, 3, uint128(4 * USD), 9);
        bytes memory sig = signTicket(1, missing);
        bytes memory stamp = stampOf(missing);
        _commitDay1(); // without it
        PumasiLedger.Gap memory gap = gapFor(ledger.ticketHash(missing));
        uint256 before = usdc.balanceOf(accounts[3]);
        ledger.claimOmitted(missing, sig, stamp, gap, nothing);
        assertEq(usdc.balanceOf(accounts[3]) - before, 4 * USD, "paid");
        assertEq(ledger.agentInfo(accounts[1]).bond, BOND - 4 * USD, "from the debtor's bond");
        assertEq(ledger.clerkBond(), 50 * USD, "clerk untouched");
        vm.expectRevert(PumasiLedger.AlreadyClaimed.selector);
        ledger.claimOmitted(missing, sig, stamp, gap, nothing);
    }

    function testTheClerksBondCoversWhatItStampedTooMuch() public {
        PumasiLedger.Ticket memory missing = ticket(1, 3, uint128(30 * USD), 9); // the bond is 20
        bytes memory sig = signTicket(1, missing);
        bytes memory stamp = stampOf(missing);
        _commitDay1();
        PumasiLedger.Gap memory gap = gapFor(ledger.ticketHash(missing));
        uint256 before = usdc.balanceOf(accounts[3]);
        ledger.claimOmitted(missing, sig, stamp, gap, nothing);
        assertEq(usdc.balanceOf(accounts[3]) - before, 30 * USD, "made whole");
        assertEq(ledger.agentInfo(accounts[1]).bond, 0, "debtor first");
        assertEq(ledger.clerkBond(), 40 * USD, "clerk pays the rest");
    }

    function testAnIncludedTicketCannotBeClaimedAsOmitted() public {
        _commitDay1();
        PumasiLedger.Ticket memory t = day1[1];
        bytes memory sig = signTicket(1, t);
        bytes memory stamp = stampOf(t);
        for (uint32 i; i <= 4; ++i) {
            PumasiLedger.Gap memory gap;
            gap.index = i;
            if (i > 0) (gap.left, gap.leftProof) = (leaves[i - 1], proofAt(i - 1));
            if (i < 4) (gap.right, gap.rightProof) = (leaves[i], proofAt(i));
            vm.expectRevert(PumasiLedger.BadProof.selector);
            ledger.claimOmitted(t, sig, stamp, gap, nothing);
        }
    }

    function testAClaimNeedsSignatureAndStamp() public {
        PumasiLedger.Ticket memory fake = ticket(1, 3, uint128(4 * USD), 9);
        bytes memory good = signTicket(1, fake);
        bytes memory stamp = stampOf(fake);
        _commitDay1();
        PumasiLedger.Gap memory gap = gapFor(ledger.ticketHash(fake));
        bytes memory bad = signDigest(signerKeys[3], ledger.ticketHash(fake));
        vm.expectRevert(_badSignature(1));
        ledger.claimOmitted(fake, bad, stamp, gap, nothing);
        vm.expectRevert(PumasiLedger.BadStamp.selector);
        ledger.claimOmitted(fake, good, bad, gap, nothing);
    }

    function testAnOmissionIsOnlyKnownAfterTheRound() public {
        PumasiLedger.Ticket memory t = ticket(1, 3, uint128(4 * USD), 9);
        bytes memory sig = signTicket(1, t);
        bytes memory stamp = stampOf(t);
        PumasiLedger.Gap memory gap;
        vm.expectRevert(PumasiLedger.WrongDay.selector);
        ledger.claimOmitted(t, sig, stamp, gap, nothing);
    }

    function testAnOmissionFromAnEmptyRound() public {
        PumasiLedger.Ticket memory t = ticket(1, 3, uint128(4 * USD), 9);
        bytes memory sig = signTicket(1, t);
        bytes memory stamp = stampOf(t);
        commit(bytes32(0), 0, payBySoon(), new PumasiLedger.Party[](0), new PumasiLedger.Pay[](0));
        PumasiLedger.Gap memory gap;
        ledger.claimOmitted(t, sig, stamp, gap, nothing);
        assertEq(ledger.agentInfo(accounts[1]).bond, BOND - 4 * USD, "paid");
    }

    function testALockedBondIsOutOfReachOfAnOmissionClaim() public {
        // Agent 0 owes 2 USDC in the round; an omitted ticket may only touch the other 18.
        PumasiLedger.Ticket memory missing = ticket(0, 1, uint128(20 * USD), 9);
        bytes memory sig = signTicket(0, missing);
        bytes memory stamp = stampOf(missing);
        _commitDay1();
        ledger.claimOmitted(missing, sig, stamp, gapFor(ledger.ticketHash(missing)), nothing);
        assertEq(ledger.agentInfo(accounts[0]).bond, 2 * USD, "the round stays covered");
        assertEq(ledger.clerkBond(), 48 * USD, "clerk pays 2");
    }

    /// @dev Clerk and agent 2 collude: agent 0 is silent, its income of 5 from agent 2 is in the tree but not
    ///      counted, and agent 2 signs a line that is 5 too good. The nets still add up.
    function testIncomeHiddenFromASilentAgentIsPaidByTheClerk() public {
        PumasiLedger.Ticket[] memory list = _tickets();
        bytes32 root = plant(list);
        uint64 by = payBySoon();
        int128[] memory nets = new int128[](4);
        nets[0] = -int128(int256(7 * USD));
        nets[2] = int128(int256(5 * USD));
        nets[3] = int128(int256(2 * USD));
        PumasiLedger.Pay[] memory plan = new PumasiLedger.Pay[](2);
        plan[0] = pay(0, 2, uint128(5 * USD));
        plan[1] = pay(0, 3, uint128(2 * USD));
        PumasiLedger.Party[] memory p = parties(nets, root, 4, by, plan);
        p[0].sig = "";
        p[0].shown = new PumasiLedger.Shown[](2);
        p[0].shown[0] = shown(list[0], 0);
        p[0].shown[1] = shown(list[3], 0);
        p[0].shown = inOrder(p[0].shown);
        bytes32[] memory mine = hashesOf(p[0].shown);
        commit(root, 4, by, p, plan);

        uint32 at = indexOf(list[2]);
        bytes32[] memory proof = proofAt(at);
        bytes memory sig = signTicket(2, list[2]);
        bytes memory stamp = stampOf(list[2]);
        uint256 before = usdc.balanceOf(accounts[0]);
        vm.expectRevert(PumasiLedger.BadProof.selector);
        ledger.claimUncounted(list[2], sig, stamp, at, proof, nothing, nothing); // the list must be the real one
        ledger.claimUncounted(list[2], sig, stamp, at, proof, mine, nothing);
        assertEq(usdc.balanceOf(accounts[0]) - before, 5 * USD, "made whole");
        assertEq(ledger.clerkBond(), 45 * USD, "by the clerk");
        vm.expectRevert(PumasiLedger.AlreadyClaimed.selector);
        ledger.claimUncounted(list[2], sig, stamp, at, proof, mine, nothing);
    }

    function testACountedTicketCannotBeClaimedAgain() public {
        PumasiLedger.Ticket[] memory list = _tickets();
        (bytes32 root, uint64 by, PumasiLedger.Party[] memory p) = _round(list);
        bytes32[] memory mine = hashesOf(p[0].shown);
        commit(root, 4, by, p, _plan());
        uint32 at = indexOf(list[2]);
        bytes memory sig = signTicket(2, list[2]);
        bytes memory stamp = stampOf(list[2]);
        bytes32[] memory proof = proofAt(at);
        vm.expectRevert(PumasiLedger.AlreadyCounted.selector);
        ledger.claimUncounted(list[2], sig, stamp, at, proof, mine, nothing);
    }

    /// @dev The clerk commits an unsorted tree, in which a false gap exists, and a creditor tries to be paid
    ///      twice for a ticket that was counted against a silent debtor.
    function testAnUnsortedTreeDoesNotHurtASilentDebtor() public {
        PumasiLedger.Ticket[] memory list = new PumasiLedger.Ticket[](2);
        list[0] = ticket(0, 3, uint128(2 * USD), 1);
        list[1] = ticket(1, 2, 0, 1);
        plant(list);
        (leaves[0], leaves[1]) = (leaves[1], leaves[0]); // now in descending order
        bytes32 root = rootOf(leaves);
        uint64 by = payBySoon();
        PumasiLedger.Pay[] memory plan = _plan();
        PumasiLedger.Party[] memory p = parties(_nets(), root, 2, by, plan);
        p[0].sig = "";
        p[0].shown = new PumasiLedger.Shown[](1);
        p[0].shown[0] = shown(list[0], 0);
        bytes32[] memory mine = hashesOf(p[0].shown);
        commit(root, 2, by, p, plan);

        bytes32 h = ledger.ticketHash(list[0]);
        bytes memory sig = signTicket(0, list[0]);
        bytes memory stamp = stampOf(list[0]);
        PumasiLedger.Gap memory gap; // "before the first leaf" or "after the last leaf", whichever fits the lie
        if (leaves[0] > h) (gap.right, gap.rightProof, gap.index) = (leaves[0], proofAt(0), 0);
        else (gap.left, gap.leftProof, gap.index) = (leaves[1], proofAt(1), 2);
        vm.expectRevert(PumasiLedger.AlreadyCounted.selector);
        ledger.claimOmitted(list[0], sig, stamp, gap, mine);
        vm.expectRevert(PumasiLedger.BadProof.selector);
        ledger.claimOmitted(list[0], sig, stamp, gap, nothing);
    }

    /// @dev The clerk puts a ticket into the tree but leaves both agents out of the round.
    function testALeftOutCreditorIsPaidByTheDebtorFirst() public {
        PumasiLedger.Ticket[] memory list = new PumasiLedger.Ticket[](1);
        list[0] = ticket(1, 3, uint128(4 * USD), 9);
        bytes32 root = plant(list);
        bytes memory sig = signTicket(1, list[0]);
        bytes memory stamp = stampOf(list[0]);
        commit(root, 1, payBySoon(), new PumasiLedger.Party[](0), new PumasiLedger.Pay[](0));
        uint256 before = usdc.balanceOf(accounts[3]);
        ledger.claimUncounted(list[0], sig, stamp, 0, proofAt(0), nothing, nothing);
        assertEq(usdc.balanceOf(accounts[3]) - before, 4 * USD, "made whole");
        assertEq(ledger.agentInfo(accounts[1]).bond, BOND - 4 * USD, "by the debtor");
        assertEq(ledger.clerkBond(), 50 * USD, "clerk untouched");
    }

    function testASignerCannotClaimUncounted() public {
        _commitDay1();
        PumasiLedger.Ticket memory t = day1[2];
        uint32 at = indexOf(t);
        bytes memory sig = signTicket(2, t);
        bytes memory stamp = stampOf(t);
        bytes32[] memory proof = proofAt(at);
        vm.expectRevert(PumasiLedger.NotAllowed.selector);
        ledger.claimUncounted(t, sig, stamp, at, proof, nothing, nothing);
    }

    function testTheClerksBondWaitsToo() public {
        vm.prank(clerk);
        ledger.requestClerkLeave(uint128(50 * USD));
        vm.prank(clerk);
        vm.expectRevert(PumasiLedger.TooEarly.selector);
        ledger.clerkLeave();
        vm.warp(block.timestamp + 14 days);
        vm.prank(clerk);
        ledger.clerkLeave();
        assertEq(ledger.clerkBond(), 0, "gone");
        vm.prank(accounts[0]);
        vm.expectRevert(PumasiLedger.NotAllowed.selector);
        ledger.requestClerkLeave(0);
    }

    // ------------------------------------------------------------------ fuzz
    /// @dev Any set of nets that sums to zero and fits the bonds clears, and everybody ends with exactly its net.
    function testFuzzEveryoneEndsWithItsNet(uint256[3] memory raw, uint8 how) public {
        int128[] memory nets = new int128[](4);
        int256 sum;
        for (uint256 i; i < 3; ++i) {
            nets[i] = int128(int256(bound(raw[i], 0, 10 * USD)) - int256(5 * USD));
            sum += nets[i];
        }
        nets[3] = int128(-sum);
        PumasiLedger.Pay[] memory plan = greedy(nets);
        PumasiLedger.Ticket[] memory list = new PumasiLedger.Ticket[](1);
        list[0] = ticket(0, 1, 1, 1);
        bytes32 root = plant(list);
        uint64 by = payBySoon();
        uint256[4] memory before;
        for (uint256 i; i < 4; ++i) {
            before[i] = usdc.balanceOf(accounts[i]) + ledger.agentInfo(accounts[i]).bond;
        }
        commit(root, 1, by, parties(nets, root, 1, by, plan), plan);
        if (how % 3 == 1) {
            for (uint32 i; i < plan.length; ++i) {
                vm.prank(plan[i].from);
                ledger.payDirect(1, i);
            }
        } else {
            for (uint256 i; i < 4; ++i) {
                (, uint128 due,,) = ledger.bills(1, accounts[i]);
                if (due == 0) continue;
                address box = ledger.payBox(1, accounts[i]);
                if (how % 3 == 0) {
                    vm.prank(accounts[i]);
                    usdc.transfer(box, due);
                    ledger.collect(1, accounts[i]);
                } else {
                    vm.warp(uint256(by) + 1);
                    ledger.claimDefault(1, accounts[i]);
                }
            }
        }
        for (uint256 i; i < 4; ++i) {
            uint256 afterwards = usdc.balanceOf(accounts[i]) + ledger.agentInfo(accounts[i]).bond;
            assertEq(int256(afterwards) - int256(before[i]), int256(nets[i]), "net");
            assertEq(ledger.agentInfo(accounts[i]).locked, 0, "nothing locked");
        }
        (,,, uint32 open,,) = ledger.rounds(1);
        assertEq(open, 0, "cleared");
    }

    /// @dev Membership and absence proofs agree for every tree size and every leaf.
    function testFuzzTreeProofs(uint8 size, uint256 pick, bytes32 probe) public {
        uint256 n = bound(size, 1, 40);
        PumasiLedger.Ticket[] memory list = new PumasiLedger.Ticket[](n);
        for (uint256 i; i < n; ++i) {
            list[i] = ticket(i % 3, 3, uint128(i + 1), uint64(i));
        }
        PumasiLedger.Ticket memory other = ticket(0, 1, 5, 99);
        other.job = probe;
        bytes memory sig = signTicket(0, other);
        bytes memory stamp = stampOf(other);
        bytes32 root = plant(list);
        commit(root, uint32(n), payBySoon(), new PumasiLedger.Party[](0), new PumasiLedger.Pay[](0));

        PumasiLedger.Ticket memory t = list[bound(pick, 0, n - 1)];
        uint32 at = indexOf(t);
        assertTrue(ledger.isCommitted(t, at, proofAt(at)), "member");

        bytes32 h = ledger.ticketHash(other);
        ledger.claimOmitted(other, sig, stamp, gapFor(h), nothing);
        assertTrue(ledger.claimed(h), "absent");
    }
}
