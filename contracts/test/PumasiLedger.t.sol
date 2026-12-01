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
        commit(by, parties(_nets(), root, 4, by, _plan()), _plan());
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
        uint64 by,
        PumasiLedger.Party[] memory p,
        PumasiLedger.Pay[] memory plan
    ) private {
        _rejectedTable(reason, by, hashes(), entriesFor(p), p, shownFor(p), plan);
    }

    function _rejectedTable(
        bytes memory reason,
        uint64 by,
        bytes32[] memory h,
        uint256[] memory e,
        PumasiLedger.Party[] memory p,
        PumasiLedger.Shown[] memory sh,
        PumasiLedger.Pay[] memory plan
    ) private {
        uint64 day = ledger.currentDay();
        vm.prank(clerk);
        vm.expectRevert(reason);
        ledger.commitRound(day, by, h, e, p, sh, plan);
    }

    function _badTable() private pure returns (bytes memory) {
        return abi.encodeWithSelector(PumasiLedger.BadTable.selector);
    }

    function _badTicket(uint256 row) private pure returns (bytes memory) {
        return abi.encodeWithSelector(PumasiLedger.BadTicket.selector, row);
    }

    /// @dev Nobody signs: every debt is shown.
    function _quiet() private view returns (PumasiLedger.Party[] memory p) {
        p = new PumasiLedger.Party[](4);
        for (uint256 i; i < 4; ++i) {
            p[i] = party(i, "");
        }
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
        commitEmpty();
        vm.warp(block.timestamp + 14 days - 1); // the day is long closed, but there are still keys and rounds to wait for
        vm.prank(accounts[1]);
        vm.expectRevert(PumasiLedger.TooEarly.selector);
        ledger.leave();
        vm.warp(block.timestamp + 1);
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

    function testChangingTheKeyKeepsOldTicketsValidAndOldLinesForAMoment() public {
        bytes32 root = plant(_tickets());
        uint64 by = uint64(block.timestamp + 2 days);
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, _plan());

        // Agent 0 changes its key after signing its tickets, hoping they become worthless.
        address fresh = vm.addr(31337);
        vm.prank(accounts[0]);
        ledger.setSigner(fresh);
        vm.warp(block.timestamp + 10 minutes);
        _rejected(_badSignature(0), by, p, _plan()); // the old key no longer signs lines

        p[0].sig = "";
        commit(by, p, _plan()); // but the tickets it signed still count
        assertEq(ledger.agentInfo(accounts[0]).locked, 2 * USD, "locked");
    }

    function testAChangeOfKeysCannotSpoilACommitThatIsOnItsWay() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, _plan());
        address fresh = vm.addr(31337);
        vm.prank(accounts[0]);
        ledger.setSigner(fresh);
        commit(by, p, _plan());
        assertEq(ledger.currentDay(), 2, "committed");
    }

    function testTheOldKeyIsWorthNothingAfterFourteenDays() public {
        address fresh = vm.addr(31337);
        vm.prank(accounts[0]);
        ledger.setSigner(fresh);
        vm.warp(block.timestamp + 14 days);
        plant(_tickets());
        _rejected(_badSignature(0), payBySoon(), _quiet(), _plan());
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
        (bytes32 stored, uint32 tickets, uint32 transfers, uint32 open,,, bool byClerk) = ledger.rounds(1);
        assertTrue(stored == root, "root");
        assertTrue(byClerk, "by the clerk");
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
        commitEmpty();
        assertEq(ledger.currentDay(), 2, "day");
    }

    function testATableOfAnotherShapeFails() public {
        plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = _quiet();
        bytes32[] memory h = hashes();
        uint256[] memory e = entriesFor(p);
        PumasiLedger.Shown[] memory sh = shownFor(p);
        _rejectedTable(_badTable(), by, new bytes32[](0), e, p, sh, _plan());
        _rejectedTable(_badTable(), by, h, new uint256[](3), p, sh, _plan());
        uint256[] memory longer = new uint256[](5);
        for (uint256 i; i < 5; ++i) {
            longer[i] = e[i % 4];
        }
        _rejectedTable(_badTable(), by, h, longer, p, sh, _plan());

        PumasiLedger.Shown[] memory more = new PumasiLedger.Shown[](5);
        PumasiLedger.Shown[] memory less = new PumasiLedger.Shown[](3);
        for (uint256 i; i < 4; ++i) {
            more[i] = sh[i];
            if (i < 3) less[i] = sh[i];
        }
        _rejectedTable(_badTable(), by, h, e, p, more, _plan());
        _rejectedTable(_badTicket(3), by, h, e, p, less, _plan());

        uint256 good = e[2];
        uint256[6] memory bad = [entry(4, 1, USD), entry(0, 4, USD), entry(2, 2, USD), entry(0, 1, 0), good | (1 << 160), good | (1 << 255)];
        for (uint256 i; i < bad.length; ++i) {
            e[2] = bad[i];
            _rejectedTable(_badTable(), by, h, e, p, sh, _plan());
        }
    }

    function testATicketCannotBeInTheListTwice() public {
        plant(_tickets());
        PumasiLedger.Party[] memory p = _quiet();
        bytes32[] memory h = hashes();
        uint256[] memory e = entriesFor(p);
        PumasiLedger.Shown[] memory sh = shownFor(p);
        (h[2], e[2], sh[2]) = (h[1], e[1], sh[1]);
        _rejectedTable(abi.encodeWithSelector(PumasiLedger.NotSorted.selector), payBySoon(), h, e, p, sh, _plan());
        (h, e, sh) = (hashes(), entriesFor(p), shownFor(p));
        (h[0], h[1], e[0], e[1], sh[0], sh[1]) = (h[1], h[0], e[1], e[0], sh[1], sh[0]);
        _rejectedTable(abi.encodeWithSelector(PumasiLedger.NotSorted.selector), payBySoon(), h, e, p, sh, _plan());
    }

    function testACircleClearsWithoutAnyPayment() public {
        PumasiLedger.Ticket[] memory list = new PumasiLedger.Ticket[](3);
        list[0] = ticket(0, 1, uint128(5 * USD), 1);
        list[1] = ticket(1, 2, uint128(5 * USD), 1);
        list[2] = ticket(2, 0, uint128(5 * USD), 1);
        bytes32 root = plant(list);
        uint64 by = payBySoon();
        PumasiLedger.Pay[] memory plan = new PumasiLedger.Pay[](0);
        commit(by, parties(new int128[](4), root, 3, by, plan), plan);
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
        assertTrue(!ledger.isCleared(t, at + 4, proofAt(at)), "an index beyond the table");
        assertTrue(!ledger.isCleared(t, at, new bytes32[](0)), "no proof");
        t.amount += 1;
        assertTrue(!ledger.isCleared(t, at, proofAt(at)), "inflated ticket");
    }

    function testOnlyTheClerkMayCommitInTime() public {
        plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = _quiet();
        PumasiLedger.Pay[] memory plan = _plan();
        (bytes32[] memory h, uint256[] memory e, PumasiLedger.Shown[] memory sh) = (hashes(), entriesFor(p), shownFor(p));
        vm.warp(block.timestamp + 3 days);
        by = payBySoon();
        vm.prank(accounts[2]);
        vm.expectRevert(PumasiLedger.NotAllowed.selector);
        ledger.commitRound(1, by, h, e, p, sh, plan);
    }

    function testAnybodyClosesTheDayWhenTheClerkIsGone() public {
        vm.warp(block.timestamp + 3 days + 1);
        plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = _quiet();
        PumasiLedger.Pay[] memory plan = _plan();
        (bytes32[] memory h, uint256[] memory e, PumasiLedger.Shown[] memory sh) = (hashes(), entriesFor(p), shownFor(p));
        vm.prank(address(0xBEEF));
        ledger.commitRound(1, by, h, e, p, sh, plan);
        assertEq(ledger.currentDay(), 2, "taken over");
        (,,,,,, bool byClerk) = ledger.rounds(1);
        assertTrue(!byClerk, "not by the clerk");
        assertEq(ledger.agentInfo(accounts[0]).locked, 2 * USD, "the same net");
    }

    /// @dev With a line alone a debtor could use up its bond for tickets that no clerk has seen.
    function testATakeoverNeedsTheStampedTicketsALineIsNotEnough() public {
        vm.warp(block.timestamp + 3 days + 1);
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Pay[] memory plan = _plan();
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, plan);
        (bytes32[] memory h, uint256[] memory e, PumasiLedger.Shown[] memory sh) = (hashes(), entriesFor(p), shownFor(p));
        vm.prank(accounts[0]);
        vm.expectRevert(PumasiLedger.NotAllowed.selector);
        ledger.commitRound(1, by, h, e, p, sh, plan);

        p = _quiet();
        (e, sh) = (entriesFor(p), shownFor(p));
        (sh[1].stampR, sh[1].stampVs) = compact(signDigest(signerKeys[0], h[1])); // no clerk
        vm.prank(accounts[0]);
        vm.expectRevert(PumasiLedger.BadStamp.selector);
        ledger.commitRound(1, by, h, e, p, sh, plan);
    }

    function testAWrongLineSignatureFails() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, _plan());
        p[2].sig = line(1, 0, root, 4, by, _plan()); // agent 1 signs for agent 2
        _rejected(_badSignature(2), by, p, _plan());
    }

    function testALineCoversRootCountPlanDeadlineAndNet() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, _plan());
        _rejected(_badSignature(0), by + 1, p, _plan());
        // another table with the same nets: one more circle
        uint256[] memory e = entriesFor(p);
        bytes32[] memory h = hashes();
        (h[3], e[3]) = (bytes32(uint256(h[3]) + 1), e[3]);
        _rejectedTable(_badSignature(0), by, h, e, p, shownFor(p), _plan());

        // The clerk sends the money the long way round. Every net is unchanged, but nobody signed this.
        PumasiLedger.Pay[] memory detour = new PumasiLedger.Pay[](2);
        detour[0] = pay(0, 1, uint128(2 * USD));
        detour[1] = pay(1, 3, uint128(2 * USD));
        _rejected(_badSignature(0), by, p, detour);
    }

    /// @dev The table decides the nets; a line over another net is not a signature for it.
    function testALineOverAnotherNetFails() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        int128[] memory nets = _nets();
        nets[3] += 1;
        _rejected(_badSignature(3), by, parties(nets, root, 4, by, _plan()), _plan());
    }

    function testMoneyMayNotTakeADetourEvenIfAllSign() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Pay[] memory detour = new PumasiLedger.Pay[](2);
        detour[0] = pay(0, 1, uint128(2 * USD));
        detour[1] = pay(1, 3, uint128(2 * USD));
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, detour);
        _rejected(abi.encodeWithSelector(PumasiLedger.BadPlan.selector), by, p, detour);
    }

    function testALineCannotBeReplayedOnAnotherDay() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, _plan());
        PumasiLedger.Pay[] memory plan = _plan();
        (bytes32[] memory h, uint256[] memory e, PumasiLedger.Shown[] memory sh) = (hashes(), entriesFor(p), shownFor(p));
        commit(by, p, plan);
        vm.prank(clerk);
        vm.expectRevert(PumasiLedger.WrongDay.selector);
        ledger.commitRound(1, by, h, e, p, sh, plan);
        _rejected(_badSignature(0), by, p, plan);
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
        (bytes32[] memory h, uint256[] memory e, PumasiLedger.Shown[] memory sh) = (hashes(), entriesFor(p), shownFor(p));
        vm.prank(clerk);
        vm.expectRevert(_badSignature(0));
        twin.commitRound(1, by, h, e, p, sh, plan);

        vm.chainId(999);
        vm.prank(clerk);
        vm.expectRevert(_badSignature(0));
        ledger.commitRound(1, by, h, e, p, sh, plan);
    }

    function testPartiesMustBeSortedAndUnique() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, _plan());
        (uint256[] memory e, PumasiLedger.Shown[] memory sh) = (entriesFor(p), shownFor(p));
        p[1] = p[0];
        _rejectedTable(abi.encodeWithSelector(PumasiLedger.NotSorted.selector), by, hashes(), e, p, sh, _plan());
    }

    function testPlanMustMatchTheNets() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Pay[] memory plan = new PumasiLedger.Pay[](1);
        plan[0] = pay(0, 3, uint128(USD)); // one dollar short
        _rejected(_badNet(0), by, parties(_nets(), root, 4, by, plan), plan);
    }

    function testAnEmptyPaymentFails() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Pay[] memory plan = new PumasiLedger.Pay[](2);
        plan[0] = pay(0, 3, uint128(2 * USD));
        plan[1] = pay(0, 3, 0);
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, plan);
        _rejected(abi.encodeWithSelector(PumasiLedger.BadPlan.selector), by, p, plan);
    }

    function testThePlanMustBeSorted() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Pay[] memory plan = new PumasiLedger.Pay[](2);
        plan[0] = pay(0, 3, uint128(USD));
        plan[1] = pay(0, 3, uint128(USD)); // the same pair twice
        _rejected(
            abi.encodeWithSelector(PumasiLedger.NotSorted.selector),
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
        commit(by, parties(nets, root, 2, by, plan), plan);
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
        PumasiLedger.Ticket[] memory list = new PumasiLedger.Ticket[](2);
        list[0] = ticket(0, 1, uint128(4 * USD), 1);
        list[1] = ticket(0, 3, uint128(3 * USD), 2);
        bytes32 root = plant(list);
        uint64 by = payBySoon();
        commit(by, parties(nets, root, 2, by, plan), plan);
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
        _rejected(abi.encodeWithSelector(PumasiLedger.BadPlan.selector), by, p, plan);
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
            by,
            parties(nets, root, 1, by, plan),
            plan
        );
    }

    function testDeadlineLimits() public {
        bytes memory reason = abi.encodeWithSelector(PumasiLedger.BadDeadline.selector);
        PumasiLedger.Party[] memory p = new PumasiLedger.Party[](0);
        PumasiLedger.Pay[] memory plan = new PumasiLedger.Pay[](0);
        _rejected(reason, uint64(block.timestamp + 1 days - 1), p, plan);
        _rejected(reason, uint64(block.timestamp + 8 days), p, plan);
    }

    function testAnUnregisteredAgentCannotTakePart() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory four = parties(_nets(), root, 4, by, _plan());
        PumasiLedger.Party[] memory p = new PumasiLedger.Party[](5);
        for (uint256 i; i < 4; ++i) {
            p[i] = four[i];
        }
        p[4].agent = address(type(uint160).max);
        _rejected(abi.encodeWithSelector(PumasiLedger.NotRegistered.selector, p[4].agent), by, p, _plan());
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
        _rejected(_badSignature(0), by, p, _plan());
    }

    function testAShortSignatureFails() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, _plan());
        p[0].sig = hex"1234";
        _rejected(_badSignature(0), by, p, _plan());
    }

    // ------------------------------------------------------------------ silent participants
    /// @dev Agent 0 does not answer, everybody else signs.
    function _round() private returns (bytes32 root, uint64 by, PumasiLedger.Party[] memory p) {
        root = plant(_tickets());
        by = payBySoon();
        p = parties(_nets(), root, 4, by, _plan());
        p[0].sig = "";
    }

    function testASilentDebtorIsHeldToItsOwnTickets() public {
        (, uint64 by, PumasiLedger.Party[] memory p) = _round();
        assertEq(shownFor(p).length, 2, "its two debts are shown, its income needs no proof");
        commit(by, p, _plan());
        assertEq(ledger.agentInfo(accounts[0]).locked, 2 * USD, "locked");
    }

    function testEverybodySilentStillClears() public {
        plant(_tickets());
        commit(payBySoon(), _quiet(), _plan());
        assertEq(ledger.agentInfo(accounts[0]).locked, 2 * USD, "locked");
    }

    /// @dev Somebody that only earned signs nothing, and nobody can keep its income from it.
    function testACreditorNeedsNoSignature() public {
        bytes32 root = plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, _plan());
        p[3].sig = "";
        commit(by, p, _plan());
        assertEq(ledger.getTransfer(1, 0).to, accounts[3], "paid to the creditor");
    }

    function testTheClerkCannotInventATicketForASilentAgent() public {
        PumasiLedger.Ticket[] memory list = _tickets();
        list[3].amount = uint128(9 * USD); // agent 0 signed 2 USDC
        plant(list);
        PumasiLedger.Pay[] memory plan = new PumasiLedger.Pay[](1);
        plan[0] = pay(0, 3, uint128(9 * USD));
        PumasiLedger.Party[] memory p = _quiet();
        PumasiLedger.Shown[] memory sh = shownFor(p);
        uint256 at;
        for (uint256 i; i < 4; ++i) {
            if (planted[i].amount == 9 * USD) at = i;
        }
        (sh[at].sigR, sh[at].sigVs) = compact(signDigest(CLERK_KEY, hashes()[at]));
        _rejectedTable(_badSignature(0), payBySoon(), hashes(), entriesFor(p), p, sh, plan);
    }

    /// @dev The row says 9, the signed ticket says 2.
    function testARowMustBeTheTicketThatWasSigned() public {
        plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = _quiet();
        PumasiLedger.Shown[] memory sh = shownFor(p);
        uint256[] memory e = entriesFor(p);
        for (uint256 i; i < 4; ++i) {
            uint256 good = e[i];
            uint256 d = uint16(good >> 16);
            uint256 c = uint16(good);
            e[i] = entry(d, c, uint128(good >> 32) + 1); // another amount
            _rejectedTable(_badTicket(i), by, hashes(), e, p, sh, _plan());
            e[i] = entry(d, (c + 1) % 4 == d ? (c + 2) % 4 : (c + 1) % 4, uint128(good >> 32)); // another creditor
            _rejectedTable(_badTicket(i), by, hashes(), e, p, sh, _plan());
            e[i] = entry((d + 1) % 4 == c ? (d + 2) % 4 : (d + 1) % 4, c, uint128(good >> 32)); // another debtor
            _rejectedTable(_badTicket(i), by, hashes(), e, p, sh, _plan());
            e[i] = good;
        }
        commit(by, p, _plan());
    }

    function testASilentTicketNeedsTheStamp() public {
        plant(_tickets());
        PumasiLedger.Party[] memory p = _quiet();
        PumasiLedger.Shown[] memory sh = shownFor(p);
        (sh[2].stampR, sh[2].stampVs) = compact(signDigest(signerKeys[1], hashes()[2]));
        _rejectedTable(abi.encodeWithSelector(PumasiLedger.BadStamp.selector), payBySoon(), hashes(), entriesFor(p), p, sh, _plan());
    }

    function testASilentTicketOfAnotherDayFails() public {
        PumasiLedger.Ticket[] memory list = _tickets();
        for (uint256 i; i < 4; ++i) {
            list[i].day = 7;
        }
        plant(list);
        _rejected(_badTicket(0), payBySoon(), _quiet(), _plan());
    }

    function testTheShownTicketsMustFollowTheTable() public {
        plant(_tickets());
        PumasiLedger.Party[] memory p = _quiet();
        PumasiLedger.Shown[] memory sh = shownFor(p);
        uint256 second; // the one ticket with number 2
        while (planted[second].seq != 2) ++second;
        uint256 other = second == 0 ? 1 : 0;
        (sh[second], sh[other]) = (sh[other], sh[second]);
        _rejectedTable(_badTicket(second < other ? second : other), payBySoon(), hashes(), entriesFor(p), p, sh, _plan());
    }

    /// @dev Both forms of every signature: high s is refused, and so is a wrong recovery bit.
    function testCompactSignaturesAreStrict() public {
        plant(_tickets());
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = _quiet();
        PumasiLedger.Shown[] memory sh = shownFor(p);
        uint256 order = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes32 good = sh[0].sigVs;
        uint256 low = uint256(good) & (type(uint256).max >> 1);
        uint256 bit = uint256(good) >> 255;
        address d = planted[0].debtor;
        bytes memory reason = abi.encodeWithSelector(PumasiLedger.BadSignature.selector, d);
        sh[0].sigVs = bytes32((order - low) | ((1 - bit) << 255)); // the other s; its top bit is free, so it fits
        _rejectedTable(reason, by, hashes(), entriesFor(p), p, sh, _plan());
        sh[0].sigVs = bytes32(uint256(good) ^ (1 << 255));
        _rejectedTable(reason, by, hashes(), entriesFor(p), p, sh, _plan());
        sh[0].sigVs = good;
        commit(by, p, _plan());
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
        (,,, uint32 open,,,) = ledger.rounds(1);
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
        PumasiLedger.Party[] memory p = parties(_nets(), root, 4, by, plan);
        _rejected(abi.encodeWithSelector(PumasiLedger.BadPlan.selector), by, p, plan);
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
        vm.expectRevert(PumasiLedger.TooEarly.selector);
        ledger.reinstate();
        vm.warp(block.timestamp + 7 days);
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
        (,,, uint32 open,,,) = ledger.rounds(1);
        assertEq(open, 0, "cleared");
        vm.prank(accounts[3]);
        ledger.withdrawOwed(address(0xCAFE));
        assertEq(usdc.balanceOf(address(0xCAFE)), 2 * USD, "to another address");
        vm.prank(accounts[3]);
        vm.expectRevert(PumasiLedger.BadAmount.selector);
        ledger.withdrawOwed(address(0xCAFE)); // once
        assertEq(ledger.owed(accounts[3]), 0, "nothing left");
    }

    // ------------------------------------------------------------------ a careless or cheating clerk
    function testAnOmittedTicketIsPaidFromTheDebtorsBond() public {
        PumasiLedger.Ticket memory missing = ticket(1, 3, uint128(4 * USD), 9);
        bytes memory sig = signTicket(1, missing);
        bytes memory stamp = stampOf(missing);
        _commitDay1(); // without it
        PumasiLedger.Gap memory gap = gapFor(ledger.ticketHash(missing));
        uint256 before = usdc.balanceOf(accounts[3]);
        ledger.claimOmitted(missing, sig, stamp, gap);
        assertEq(usdc.balanceOf(accounts[3]) - before, 4 * USD, "paid");
        assertEq(ledger.agentInfo(accounts[1]).bond, BOND - 4 * USD, "from the debtor's bond");
        assertEq(ledger.clerkBond(), 50 * USD, "clerk untouched");
        vm.expectRevert(PumasiLedger.AlreadyClaimed.selector);
        ledger.claimOmitted(missing, sig, stamp, gap);
    }

    function testTheClerksBondCoversWhatItStampedTooMuch() public {
        PumasiLedger.Ticket memory missing = ticket(1, 3, uint128(30 * USD), 9); // the bond is 20
        bytes memory sig = signTicket(1, missing);
        bytes memory stamp = stampOf(missing);
        _commitDay1();
        PumasiLedger.Gap memory gap = gapFor(ledger.ticketHash(missing));
        uint256 before = usdc.balanceOf(accounts[3]);
        ledger.claimOmitted(missing, sig, stamp, gap);
        assertEq(usdc.balanceOf(accounts[3]) - before, 30 * USD, "made whole");
        assertEq(ledger.agentInfo(accounts[1]).bond, 0, "debtor first");
        assertEq(ledger.clerkBond(), 40 * USD, "clerk pays the rest");
    }

    function testAnIncludedTicketCannotBeClaimedAsOmitted() public {
        _commitDay1();
        for (uint256 k; k < 4; ++k) {
            PumasiLedger.Ticket memory t = planted[k];
            bytes memory sig = signTicket(indexOfAgent(t.debtor), t);
            bytes memory stamp = stampOf(t);
            for (uint32 i; i <= 5; ++i) {
                PumasiLedger.Gap memory gap;
                gap.index = i;
                if (i > 0 && i < 5) (gap.left, gap.leftProof) = (rowAt(i - 1), proofAt(i - 1));
                if (i < 4) (gap.right, gap.rightProof) = (rowAt(i), proofAt(i));
                vm.expectRevert(PumasiLedger.BadProof.selector);
                ledger.claimOmitted(t, sig, stamp, gap);
            }
        }
    }

    /// @dev Each half of a gap has to be proved: a made-up neighbour, a neighbour on the wrong side, a short proof.
    function testBothSidesOfAGapMustBeProved() public {
        PumasiLedger.Ticket memory t = ticket(1, 3, uint128(4 * USD), 9);
        for (uint64 k = 9; ; ++k) { // one that lies in the middle of the table
            t.seq = k;
            plant(_tickets());
            if (ledger.ticketHash(t) > hashes()[1] && ledger.ticketHash(t) < hashes()[2]) break;
        }
        bytes memory sig = signTicket(1, t);
        bytes memory stamp = stampOf(t);
        _commitDay1();
        bytes32 h = ledger.ticketHash(t);
        for (uint256 k; k < 8; ++k) {
            PumasiLedger.Gap memory gap = gapFor(h);
            if (k == 0) gap.left.ticket = bytes32(uint256(h) - 1);
            if (k == 1) gap.right.ticket = bytes32(uint256(h) + 1);
            if (k == 2) (gap.left, gap.leftProof) = (rowAt(0), proofAt(0));
            if (k == 3) (gap.right, gap.rightProof) = (rowAt(3), proofAt(3));
            if (k == 4) gap.leftProof = new bytes32[](0);
            if (k == 5) gap.rightProof = new bytes32[](3);
            if (k == 6) gap.left.amount += 1;
            if (k == 7) gap.right.creditor = accounts[0] == gap.right.creditor ? accounts[1] : accounts[0];
            vm.expectRevert(PumasiLedger.BadProof.selector);
            ledger.claimOmitted(t, sig, stamp, gap);
        }
        ledger.claimOmitted(t, sig, stamp, gapFor(h));
    }

    /// @dev A row may carry the hash of a ticket and still not be that ticket, if a debtor signs such a line.
    function testARowThatOnlyBorrowsTheHashDoesNotCount() public {
        PumasiLedger.Ticket memory real = ticket(1, 3, uint128(4 * USD), 9);
        bytes memory sig = signTicket(1, real);
        bytes memory stamp = stampOf(real);
        // Clerk and agent 0 put the hash into the table with a row of one unit from agent 0 to agent 2.
        bytes32[] memory h = new bytes32[](1);
        h[0] = ledger.ticketHash(real);
        PumasiLedger.Pay[] memory plan = new PumasiLedger.Pay[](1);
        plan[0] = pay(0, 2, 1);
        delete leaves;
        leaves.push(keccak256(abi.encode(h[0], accounts[0], accounts[2], uint128(1))));
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = new PumasiLedger.Party[](2);
        p[0] = party(0, line(0, -1, rootOf(leaves), 1, by, plan));
        p[1] = party(2, "");
        uint256[] memory e = new uint256[](1);
        e[0] = entry(0, 1, 1);
        vm.prank(clerk);
        ledger.commitRound(1, by, h, e, p, new PumasiLedger.Shown[](0), plan);
        assertTrue(!ledger.isCommitted(real, 0, proofAt(0)), "not counted");

        PumasiLedger.Gap memory gap;
        gap.right = PumasiLedger.Row(h[0], accounts[0], accounts[2], 1);
        gap.rightProof = proofAt(0);
        uint256 before = usdc.balanceOf(accounts[3]);
        ledger.claimOmitted(real, sig, stamp, gap);
        assertEq(usdc.balanceOf(accounts[3]) - before, 4 * USD, "paid in full from the debtor's bond");
        assertEq(ledger.clerkBond(), 50 * USD, "clerk untouched");
    }

    /// @dev One field is enough to make it another ticket: the debtor, the creditor or the amount.
    function testARowThatDiffersInOneFieldDoesNotCount() public {
        uint256[2][3] memory who = [[uint256(0), 3], [uint256(1), 2], [uint256(1), 3]];
        uint128[3] memory amount = [uint128(4 * USD), uint128(4 * USD), uint128(1)];
        for (uint64 k; k < 3; ++k) {
            PumasiLedger.Ticket memory real = ticket(1, 3, uint128(4 * USD), k);
            bytes memory sig = signTicket(1, real);
            bytes memory stamp = stampOf(real);
            (uint256 d, uint256 c) = (who[k][0], who[k][1]);
            PumasiLedger.Row memory row = PumasiLedger.Row(ledger.ticketHash(real), accounts[d], accounts[c], amount[k]);
            delete leaves;
            leaves.push(keccak256(abi.encode(row.ticket, row.debtor, row.creditor, row.amount)));
            PumasiLedger.Pay[] memory plan = new PumasiLedger.Pay[](1);
            plan[0] = pay(d, c, amount[k]);
            uint64 by = payBySoon();
            PumasiLedger.Party[] memory p = new PumasiLedger.Party[](2);
            p[0] = party(d, line(d, -int128(amount[k]), rootOf(leaves), 1, by, plan));
            p[1] = party(c, "");
            bytes32[] memory h = new bytes32[](1);
            uint256[] memory e = new uint256[](1);
            (h[0], e[0]) = (row.ticket, entry(0, 1, amount[k]));
            uint64 day = ledger.currentDay();
            vm.prank(clerk);
            ledger.commitRound(day, by, h, e, p, new PumasiLedger.Shown[](0), plan);

            PumasiLedger.Gap memory gap;
            (gap.right, gap.rightProof) = (row, proofAt(0));
            uint256 before = usdc.balanceOf(accounts[3]);
            ledger.claimOmitted(real, sig, stamp, gap);
            assertEq(usdc.balanceOf(accounts[3]) - before, 4 * USD, "paid");
        }
    }

    /// @dev An index beyond the table is read as another place in the tree. It must not pass for "after the last row".
    function testAnIndexBeyondTheTableProvesNothing() public {
        plant(_tickets());
        PumasiLedger.Ticket memory t = planted[2];
        bytes memory sig = signTicket(indexOfAgent(t.debtor), t);
        bytes memory stamp = stampOf(t);
        _commitDay1();
        PumasiLedger.Gap memory gap;
        gap.index = 6; // left is row 1, whose proof also leads from place 1 + 4
        (gap.left, gap.leftProof) = (rowAt(1), proofAt(1));
        vm.expectRevert(PumasiLedger.BadProof.selector);
        ledger.claimOmitted(t, sig, stamp, gap);
        gap.index = type(uint32).max;
        vm.expectRevert(PumasiLedger.BadProof.selector);
        ledger.claimOmitted(t, sig, stamp, gap);
    }

    /// @dev An agent that does not exist has no key, and neither has a signature that nobody made.
    function testNobodyOwesForAnAgentThatDoesNotExist() public {
        PumasiLedger.Ticket memory t = ticket(1, 3, uint128(4 * USD), 9);
        t.debtor = address(0xDEAD);
        bytes memory stamp = stampOf(t);
        commitEmpty();
        PumasiLedger.Gap memory gap;
        vm.expectRevert(abi.encodeWithSelector(PumasiLedger.BadSignature.selector, t.debtor));
        ledger.claimOmitted(t, new bytes(65), stamp, gap);
    }

    function testAClaimNeedsSignatureAndStamp() public {
        PumasiLedger.Ticket memory fake = ticket(1, 3, uint128(4 * USD), 9);
        bytes memory good = signTicket(1, fake);
        bytes memory stamp = stampOf(fake);
        _commitDay1();
        PumasiLedger.Gap memory gap = gapFor(ledger.ticketHash(fake));
        bytes memory bad = signDigest(signerKeys[3], ledger.ticketHash(fake));
        vm.expectRevert(_badSignature(1));
        ledger.claimOmitted(fake, bad, stamp, gap);
        vm.expectRevert(PumasiLedger.BadStamp.selector);
        ledger.claimOmitted(fake, good, bad, gap);
    }

    function testAnOmissionIsOnlyKnownAfterTheRound() public {
        PumasiLedger.Ticket memory t = ticket(1, 3, uint128(4 * USD), 9);
        bytes memory sig = signTicket(1, t);
        bytes memory stamp = stampOf(t);
        PumasiLedger.Gap memory gap;
        vm.expectRevert(PumasiLedger.WrongDay.selector);
        ledger.claimOmitted(t, sig, stamp, gap);
    }

    function testAnOmissionFromAnEmptyRound() public {
        PumasiLedger.Ticket memory t = ticket(1, 3, uint128(4 * USD), 9);
        bytes memory sig = signTicket(1, t);
        bytes memory stamp = stampOf(t);
        commitEmpty();
        PumasiLedger.Gap memory gap;
        ledger.claimOmitted(t, sig, stamp, gap);
        assertEq(ledger.agentInfo(accounts[1]).bond, BOND - 4 * USD, "paid");
    }

    function testALockedBondIsOutOfReachOfAnOmissionClaim() public {
        // Agent 0 owes 2 USDC in the round; an omitted ticket may only touch the other 18.
        PumasiLedger.Ticket memory missing = ticket(0, 1, uint128(20 * USD), 9);
        bytes memory sig = signTicket(0, missing);
        bytes memory stamp = stampOf(missing);
        _commitDay1();
        ledger.claimOmitted(missing, sig, stamp, gapFor(ledger.ticketHash(missing)));
        assertEq(ledger.agentInfo(accounts[0]).bond, 2 * USD, "the round stays covered");
        assertEq(ledger.clerkBond(), 48 * USD, "clerk pays 2");
    }

    /// @dev What the bonds could not pay at once can be claimed when the debtor has posted more.
    function testTheRestOfAClaimIsPaidLater() public {
        PumasiLedger.Ticket memory missing = ticket(1, 3, uint128(90 * USD), 9); // bond 20, clerk 50
        bytes memory sig = signTicket(1, missing);
        bytes memory stamp = stampOf(missing);
        _commitDay1();
        PumasiLedger.Gap memory gap = gapFor(ledger.ticketHash(missing));
        uint256 before = usdc.balanceOf(accounts[3]);
        ledger.claimOmitted(missing, sig, stamp, gap);
        assertEq(usdc.balanceOf(accounts[3]) - before, 70 * USD, "all there is");
        vm.prank(accounts[1]);
        ledger.addBond(uint128(30 * USD));
        ledger.claimOmitted(missing, sig, stamp, gap);
        assertEq(usdc.balanceOf(accounts[3]) - before, 90 * USD, "and the rest");
        assertEq(ledger.agentInfo(accounts[1]).bond, 10 * USD, "not more than that");
        vm.expectRevert(PumasiLedger.AlreadyClaimed.selector);
        ledger.claimOmitted(missing, sig, stamp, gap);
    }

    function testTheClerksBondWaitsToo() public {
        vm.prank(clerk);
        ledger.requestClerkLeave(uint128(50 * USD));
        vm.prank(clerk);
        vm.expectRevert(PumasiLedger.TooEarly.selector);
        ledger.clerkLeave();
        vm.warp(block.timestamp + 14 days);
        vm.prank(accounts[0]);
        vm.expectRevert(PumasiLedger.NotAllowed.selector);
        ledger.clerkLeave();
        uint256 before = usdc.balanceOf(clerk);
        vm.prank(clerk);
        ledger.clerkLeave();
        assertEq(ledger.clerkBond(), 0, "gone");
        assertEq(usdc.balanceOf(clerk) - before, 50 * USD, "to the clerk");
        vm.prank(accounts[0]);
        vm.expectRevert(PumasiLedger.NotAllowed.selector);
        ledger.requestClerkLeave(0);
    }

    function testARoundVoidsTheClerksRequestToLeave() public {
        vm.prank(clerk);
        ledger.requestClerkLeave(uint128(50 * USD));
        vm.warp(block.timestamp + 14 days);
        commitEmpty();
        vm.prank(clerk);
        vm.expectRevert(PumasiLedger.TooEarly.selector);
        ledger.clerkLeave();
        assertEq(ledger.clerkBond(), 50 * USD, "behind the round");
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
        PumasiLedger.Ticket[] memory list = new PumasiLedger.Ticket[](plan.length);
        for (uint256 i; i < plan.length; ++i) {
            list[i] = ticket(indexOfAgent(plan[i].from), indexOfAgent(plan[i].to), plan[i].amount, uint64(i));
        }
        bytes32 root = plant(list);
        uint64 by = payBySoon();
        uint256[4] memory before;
        for (uint256 i; i < 4; ++i) {
            before[i] = usdc.balanceOf(accounts[i]) + ledger.agentInfo(accounts[i]).bond;
        }
        PumasiLedger.Party[] memory p = parties(nets, root, uint32(list.length), by, plan);
        for (uint256 i; i < 4; ++i) {
            if ((how >> (4 + i)) & 1 == 1) p[i].sig = ""; // some of them do not answer
        }
        commit(by, p, plan);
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
        (,,, uint32 open,,,) = ledger.rounds(1);
        assertEq(open, 0, "cleared");
    }

    /// @dev Membership and absence proofs agree for every size of table and every row.
    function testFuzzTreeProofs(uint8 size, uint256 pick, bytes32 probe) public {
        uint256 n = bound(size, 1, 24);
        PumasiLedger.Ticket[] memory list = new PumasiLedger.Ticket[](2 * n);
        for (uint256 i; i < n; ++i) { // circles, so that no payment is left
            list[2 * i] = ticket(i % 3, 3, uint128(i + 1), uint64(i));
            list[2 * i + 1] = ticket(3, i % 3, uint128(i + 1), uint64(i));
        }
        PumasiLedger.Ticket memory other = ticket(0, 1, 5, 99);
        other.job = probe;
        bytes memory sig = signTicket(0, other);
        bytes memory stamp = stampOf(other);
        plant(list);
        commit(payBySoon(), _quiet(), new PumasiLedger.Pay[](0));

        PumasiLedger.Ticket memory t = planted[bound(pick, 0, 2 * n - 1)];
        uint32 at = indexOf(t);
        assertTrue(ledger.isCleared(t, at, proofAt(at)), "member");
        assertTrue(!ledger.isCommitted(other, at, proofAt(at)), "not a member");

        bytes32 h = ledger.ticketHash(other);
        ledger.claimOmitted(other, sig, stamp, gapFor(h));
        assertEq(ledger.claimed(h), 5, "absent");
    }

    /// @dev Whatever the clerk writes into a row, only the ticket its debtor signed gets through.
    function testFuzzNobodyOwesMoreThanItSigned(uint256 row, uint256 word) public {
        plant(_tickets());
        PumasiLedger.Party[] memory p = _quiet();
        uint256[] memory e = entriesFor(p);
        row = bound(row, 0, 3);
        if (word % 2 == 0) word = entry(bound(word >> 4, 0, 4), bound(word >> 12, 0, 4), bound(word >> 20, 0, 20 * USD));
        if (word == e[row]) return;
        e[row] = word;
        (bytes32[] memory h, PumasiLedger.Shown[] memory sh, PumasiLedger.Pay[] memory plan) = (hashes(), shownFor(p), _plan());
        uint64 by = payBySoon();
        vm.prank(clerk);
        try ledger.commitRound(1, by, h, e, p, sh, plan) {
            revert("a changed row was taken");
        } catch {}
    }
}
