// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {PayBox, PumasiLedger} from "../src/PumasiLedger.sol";
import {Base} from "./Base.sol";

/// @dev The attacks of an independent review of the first version (see docs/SECURITY.md). Every one of them worked
///      there; here every one has to fail.
contract PumasiLedgerReviewTest is Base {
    uint128 private constant BOND = uint128(20 * USD);

    function setUp() public {
        setUpLedger(4, BOND);
        vm.prank(clerk);
        ledger.fundClerkBond(uint128(50 * USD));
    }

    function _i(uint256 x) private pure returns (int128) {
        return int128(int256(x));
    }

    function _quiet() private view returns (PumasiLedger.Party[] memory p) {
        p = new PumasiLedger.Party[](4);
        for (uint256 i; i < 4; ++i) {
            p[i] = party(i, "");
        }
    }

    function _one(uint256 debtor, uint256 creditor, uint128 amount, uint64 seq)
        private
        view
        returns (PumasiLedger.Ticket[] memory list)
    {
        list = new PumasiLedger.Ticket[](1);
        list[0] = ticket(debtor, creditor, amount, seq);
    }

    function _pays(uint256 from, uint256 to, uint128 amount) private view returns (PumasiLedger.Pay[] memory plan) {
        plan = new PumasiLedger.Pay[](1);
        plan[0] = pay(from, to, amount);
    }

    // ------------------------------------------------------------------ 1: one ticket counted many times
    function testOneTicketCannotBeCountedTenTimes() public {
        PumasiLedger.Ticket memory t = ticket(0, 3, uint128(2 * USD), 1);
        PumasiLedger.Party[] memory p = _quiet();
        bytes32[] memory h = new bytes32[](10);
        uint256[] memory e = new uint256[](10);
        PumasiLedger.Shown[] memory sh = new PumasiLedger.Shown[](10);
        for (uint256 i; i < 10; ++i) {
            (h[i], e[i], sh[i]) = (ledger.ticketHash(t), entry(0, 3, 2 * USD), show(t));
        }
        PumasiLedger.Pay[] memory plan = _pays(0, 3, uint128(20 * USD));
        uint64 by = payBySoon();
        vm.prank(clerk);
        vm.expectRevert(PumasiLedger.NotSorted.selector);
        ledger.commitRound(1, by, h, e, p, sh, plan);

        // Made-up hashes around the real one do not help: each shown ticket must have the hash of its row.
        for (uint256 i; i < 10; ++i) {
            h[i] = bytes32(uint256(h[0]) + i);
        }
        vm.prank(clerk);
        vm.expectRevert(abi.encodeWithSelector(PumasiLedger.BadTicket.selector, 1));
        ledger.commitRound(1, by, h, e, p, sh, plan);

        // Nor does it with two thirds of the bonds after three days.
        vm.prank(accounts[3]);
        ledger.addBond(uint128(200 * USD));
        vm.warp(block.timestamp + 3 days + 1);
        by = payBySoon();
        vm.prank(accounts[3]);
        vm.expectRevert(abi.encodeWithSelector(PumasiLedger.BadTicket.selector, 1));
        ledger.commitRound(1, by, h, e, p, sh, plan);
    }

    // ------------------------------------------------------------------ 2: a payment sent to somebody else
    function testTheClerkCannotRedirectAPayment() public {
        PumasiLedger.Ticket[] memory list = _one(0, 3, uint128(2 * USD), 1);
        plant(list);
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = _quiet();
        PumasiLedger.Shown[] memory sh = shownFor(p);
        uint256[] memory e = new uint256[](1);
        e[0] = entry(0, 2, 2 * USD); // the clerk's own agent 2 instead of agent 3
        bytes32[] memory h = hashes();
        PumasiLedger.Pay[] memory plan = _pays(0, 2, uint128(2 * USD));
        vm.prank(clerk);
        vm.expectRevert(abi.encodeWithSelector(PumasiLedger.BadTicket.selector, 0));
        ledger.commitRound(1, by, h, e, p, sh, plan);

        // The row stays as it is and the plan pays somebody else: the nets come from the table.
        e[0] = entry(0, 3, 2 * USD);
        vm.prank(clerk);
        vm.expectRevert(PumasiLedger.BadPlan.selector);
        ledger.commitRound(1, by, h, e, p, sh, plan);
    }

    /// @dev Places in the table are indices into `parties`. One more party shifts them, but the lines cover addresses.
    function testShiftingThePartiesDoesNotRedirectAPayment() public {
        bytes32 root = plant(_one(0, 2, uint128(2 * USD), 1));
        uint64 by = payBySoon();
        PumasiLedger.Pay[] memory plan = _pays(0, 2, uint128(2 * USD));
        PumasiLedger.Party[] memory p = new PumasiLedger.Party[](2);
        p[0] = party(0, line(0, -_i(2 * USD), root, 1, by, plan));
        p[1] = party(2, "");
        uint256[] memory e = entriesFor(p);
        PumasiLedger.Party[] memory shifted = new PumasiLedger.Party[](3);
        (shifted[0], shifted[1], shifted[2]) = (p[0], party(1, ""), p[1]); // index 1 is now agent 1
        bytes32[] memory h = hashes();
        PumasiLedger.Pay[] memory other = _pays(0, 1, uint128(2 * USD));
        vm.prank(clerk);
        vm.expectRevert(abi.encodeWithSelector(PumasiLedger.BadSignature.selector, accounts[0]));
        ledger.commitRound(1, by, h, e, shifted, new PumasiLedger.Shown[](0), other);
    }

    /// @dev A request to leave that was made long ago does not take the clerk's bond away from a round.
    function testTheClerksBondStaysBehindARound() public {
        PumasiLedger.Ticket memory missing = ticket(1, 3, uint128(30 * USD), 9); // ten above the bond
        bytes memory sig = signTicket(1, missing);
        bytes memory stamp = stampOf(missing);
        vm.prank(clerk);
        ledger.requestClerkLeave(uint128(50 * USD));
        vm.warp(block.timestamp + 14 days);
        commitEmpty();
        vm.prank(clerk);
        vm.expectRevert(PumasiLedger.TooEarly.selector);
        ledger.clerkLeave(); // in the same block
        uint256 before = usdc.balanceOf(accounts[3]);
        PumasiLedger.Gap memory gap;
        ledger.claimOmitted(missing, sig, stamp, gap);
        assertEq(usdc.balanceOf(accounts[3]) - before, 30 * USD, "paid in full");
    }

    // ------------------------------------------------------------------ 3: a day made void, or never closed
    function testAMadeUpTableDoesNotHideATicket() public {
        PumasiLedger.Ticket memory t = ticket(1, 3, uint128(4 * USD), 1);
        bytes memory sig = signTicket(1, t);
        bytes memory stamp = stampOf(t);
        // Rows nobody can explain, vouched for by an agent of the clerk.
        bytes32[] memory h = new bytes32[](2);
        uint256[] memory e = new uint256[](2);
        (h[0], h[1]) = (keccak256("nobody"), keccak256("knows"));
        if (h[0] > h[1]) (h[0], h[1]) = (h[1], h[0]);
        (e[0], e[1]) = (entry(0, 1, 1), entry(0, 1, 1));
        delete leaves;
        leaves.push(keccak256(abi.encode(h[0], accounts[0], accounts[2], uint128(1))));
        leaves.push(keccak256(abi.encode(h[1], accounts[0], accounts[2], uint128(1))));
        uint64 by = payBySoon();
        PumasiLedger.Pay[] memory plan = _pays(0, 2, 2);
        PumasiLedger.Party[] memory p = new PumasiLedger.Party[](2);
        p[0] = party(0, line(0, -2, rootOf(leaves), 2, by, plan));
        p[1] = party(2, "");
        vm.prank(clerk);
        ledger.commitRound(1, by, h, e, p, new PumasiLedger.Shown[](0), plan);

        // The list is on the chain, so the creditor can prove the gap without anybody's help.
        bytes32 at = ledger.ticketHash(t);
        PumasiLedger.Gap memory gap;
        gap.index = at < h[0] ? 0 : at < h[1] ? 1 : 2;
        if (gap.index > 0) {
            gap.left = PumasiLedger.Row(h[gap.index - 1], accounts[0], accounts[2], 1);
            gap.leftProof = proofAt(gap.index - 1);
        }
        if (gap.index < 2) {
            gap.right = PumasiLedger.Row(h[gap.index], accounts[0], accounts[2], 1);
            gap.rightProof = proofAt(gap.index);
        }
        uint256 before = usdc.balanceOf(accounts[3]);
        ledger.claimOmitted(t, sig, stamp, gap);
        assertEq(usdc.balanceOf(accounts[3]) - before, 4 * USD, "paid");
    }

    /// @dev The clerk just stops, agent 1 owes its whole bond and asked to leave at the start.
    function testADayThatTheClerkNeverClosesIsClosedByTheCreditor() public {
        plant(_one(1, 3, BOND, 1));
        vm.prank(accounts[1]);
        ledger.requestLeave(BOND);
        vm.prank(accounts[2]); // more bonds, posted afterwards, block nothing
        ledger.addBond(uint128(500 * USD));
        vm.warp(block.timestamp + 20 days);
        vm.prank(accounts[1]);
        vm.expectRevert(PumasiLedger.TooEarly.selector);
        ledger.leave(); // the day of the request is still open

        uint64 by = payBySoon();
        PumasiLedger.Pay[] memory plan = _pays(1, 3, BOND);
        PumasiLedger.Party[] memory p = _quiet();
        (bytes32[] memory h, uint256[] memory e, PumasiLedger.Shown[] memory sh) = (hashes(), entriesFor(p), shownFor(p));
        vm.prank(accounts[3]);
        ledger.commitRound(1, by, h, e, p, sh, plan);
        vm.prank(accounts[1]);
        vm.expectRevert(PumasiLedger.TooEarly.selector);
        ledger.leave();
        vm.warp(uint256(by) + 1);
        uint256 before = usdc.balanceOf(accounts[3]);
        ledger.claimDefault(1, accounts[1]);
        assertEq(usdc.balanceOf(accounts[3]) - before, BOND, "paid");
    }

    /// @dev An empty round by anybody does not void a debt either: the bond still pays, and does not leave first.
    function testAnEmptyTakeoverLeavesTheDebtsClaimable() public {
        PumasiLedger.Ticket memory t = ticket(1, 3, BOND, 1);
        bytes memory sig = signTicket(1, t);
        bytes memory stamp = stampOf(t);
        vm.prank(accounts[1]);
        ledger.requestLeave(BOND);
        vm.warp(block.timestamp + 15 days);
        uint64 by = payBySoon();
        vm.prank(accounts[1]);
        ledger.commitRound(
            1, by, new bytes32[](0), new uint256[](0), new PumasiLedger.Party[](0), new PumasiLedger.Shown[](0), new PumasiLedger.Pay[](0)
        );
        vm.prank(accounts[1]);
        vm.expectRevert(PumasiLedger.TooEarly.selector);
        ledger.leave(); // not in the same block
        vm.warp(block.timestamp + 3 days - 1);
        vm.prank(accounts[1]);
        vm.expectRevert(PumasiLedger.TooEarly.selector);
        ledger.leave();
        PumasiLedger.Gap memory gap;
        uint256 before = usdc.balanceOf(accounts[3]);
        ledger.claimOmitted(t, sig, stamp, gap);
        assertEq(usdc.balanceOf(accounts[3]) - before, BOND, "paid from the bond");
    }

    function testTheClaimTimeEnds() public {
        vm.prank(accounts[1]);
        ledger.requestLeave(BOND);
        vm.warp(block.timestamp + 15 days);
        commitEmpty();
        vm.warp(block.timestamp + 3 days);
        vm.prank(accounts[1]);
        ledger.leave();
        assertEq(ledger.agentInfo(accounts[1]).bond, 0, "gone");
    }

    // ------------------------------------------------------------------ 4: the bond of an honest clerk
    function testATakeoverDoesNotTouchTheClerksBond() public {
        for (uint256 a = 2; a < 4; ++a) {
            vm.prank(accounts[a]);
            ledger.addBond(uint128(80 * USD));
        }
        PumasiLedger.Ticket[3] memory t;
        t[0] = ticket(2, 3, uint128(100 * USD), 1);
        t[1] = ticket(3, 2, uint128(200 * USD), 1);
        t[2] = ticket(2, 3, uint128(100 * USD), 2);
        bytes[3] memory sig;
        bytes[3] memory stamp;
        for (uint256 k; k < 3; ++k) {
            sig[k] = signTicket(k == 1 ? 3 : 2, t[k]);
            stamp[k] = stampOf(t[k]);
        }
        uint256 before = _worth(2) + _worth(3);
        vm.warp(block.timestamp + 3 days + 1);
        uint64 by = payBySoon();
        vm.prank(accounts[2]);
        ledger.commitRound(
            1, by, new bytes32[](0), new uint256[](0), new PumasiLedger.Party[](0), new PumasiLedger.Shown[](0), new PumasiLedger.Pay[](0)
        );
        PumasiLedger.Gap memory gap;
        for (uint256 k; k < 3; ++k) {
            ledger.claimOmitted(t[k], sig[k], stamp[k], gap);
        }
        assertEq(_worth(2) + _worth(3), before, "the two agents only moved their own money");
        assertEq(ledger.clerkBond(), 50 * USD, "clerk untouched");
    }

    function _worth(uint256 i) private view returns (uint256) {
        return usdc.balanceOf(accounts[i]) + ledger.agentInfo(accounts[i]).bond;
    }

    // ------------------------------------------------------------------ smaller ones
    function testAChangeOfKeysInEveryIdentityDoesNotStopTheRound() public {
        PumasiLedger.Ticket[] memory list = new PumasiLedger.Ticket[](3);
        for (uint256 a; a < 3; ++a) {
            list[a] = ticket(a, 3, uint128(USD), 1);
        }
        bytes32 root = plant(list);
        uint64 by = payBySoon();
        PumasiLedger.Pay[] memory plan = new PumasiLedger.Pay[](3);
        int128[] memory nets = new int128[](4);
        for (uint256 a; a < 3; ++a) {
            (plan[a], nets[a]) = (pay(a, 3, uint128(USD)), -_i(USD));
        }
        nets[3] = _i(3 * USD);
        PumasiLedger.Party[] memory p = parties(nets, root, 3, by, plan);
        for (uint256 a; a < 3; ++a) {
            address fresh = vm.addr(90000 + a);
            vm.prank(accounts[a]);
            ledger.setSigner(fresh); // just before the commit
        }
        commit(by, p, plan);
        assertEq(ledger.currentDay(), 2, "committed");
    }

    function testABlockedBoxDoesNotFreezeTheBill() public {
        _commitOne();
        address box = ledger.payBox(1, accounts[0]);
        usdc.mint(address(0xD057), 1);
        vm.prank(address(0xD057));
        usdc.transfer(box, 1); // anybody
        usdc.setBlocked(box, true); // the issuer of the token
        vm.warp(block.timestamp + 2 days);
        vm.expectRevert(PayBox.TransferFailed.selector);
        ledger.collect(1, accounts[0]);
        uint256 before = usdc.balanceOf(accounts[3]);
        ledger.claimDefault(1, accounts[0]);
        assertEq(usdc.balanceOf(accounts[3]) - before, 2 * USD, "paid from the bond");
        assertEq(ledger.agentInfo(accounts[0]).locked, 0, "unlocked");
    }

    function testADefaultedAgentCannotReturnAtOnce() public {
        _commitOne();
        vm.warp(block.timestamp + 1 days + 1);
        vm.prank(accounts[0]);
        ledger.claimDefault(1, accounts[0]); // the debtor itself
        vm.prank(accounts[0]);
        vm.expectRevert(PumasiLedger.TooEarly.selector);
        ledger.reinstate();
        assertEq(ledger.headroom(accounts[0]), 0, "no new work");
    }

    function testASilentDebtorCannotBeLeftWithoutItsTickets() public {
        plant(_one(0, 3, uint128(2 * USD), 1));
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = _quiet();
        (bytes32[] memory h, uint256[] memory e) = (hashes(), entriesFor(p));
        vm.prank(clerk);
        vm.expectRevert(abi.encodeWithSelector(PumasiLedger.BadTicket.selector, 0));
        ledger.commitRound(1, by, h, e, p, new PumasiLedger.Shown[](0), new PumasiLedger.Pay[](0));
    }

    function testTheLedgerHoldsTheBondsAndWhatIsOwed() public {
        _commitOne();
        usdc.setBlocked(accounts[3], true);
        vm.prank(accounts[0]);
        ledger.payDirect(1, 0);
        assertEq(
            usdc.balanceOf(address(ledger)),
            uint256(ledger.totalBond()) + ledger.clerkBond() + ledger.owed(accounts[3]),
            "bonds and owed"
        );
        usdc.setBlocked(accounts[3], false);
        vm.prank(accounts[3]);
        ledger.withdrawOwed(accounts[3]);
        assertEq(usdc.balanceOf(address(ledger)), uint256(ledger.totalBond()) + ledger.clerkBond(), "bonds");
    }

    // ------------------------------------------------------------------ the second review
    /// @dev Neither a stranger who closes an old day nor the clerk can give a debtor an hour.
    function testEverybodyHasADayToPay() public {
        plant(_one(0, 3, uint128(2 * USD), 1));
        PumasiLedger.Pay[] memory plan = _pays(0, 3, uint128(2 * USD));
        PumasiLedger.Party[] memory p = _quiet();
        (bytes32[] memory h, uint256[] memory e, PumasiLedger.Shown[] memory sh) = (hashes(), entriesFor(p), shownFor(p));
        vm.warp(block.timestamp + 3 days + 1);
        address[2] memory who = [clerk, address(0xBAD)];
        for (uint256 i; i < 2; ++i) {
            uint64 by = uint64(block.timestamp + 1 days - 1);
            vm.prank(who[i]);
            vm.expectRevert(PumasiLedger.BadDeadline.selector);
            ledger.commitRound(1, by, h, e, p, sh, plan);
        }
        uint64 soon = payBySoon();
        vm.prank(address(0xBAD));
        ledger.commitRound(1, soon, h, e, p, sh, plan);
        vm.warp(soon);
        vm.expectRevert(PumasiLedger.TooEarly.selector);
        ledger.claimDefault(1, accounts[0]);
    }

    function testATicketOfAnEarlierDayCannotBeShownAgain() public {
        plant(_one(0, 3, uint128(2 * USD), 1));
        PumasiLedger.Pay[] memory plan = _pays(0, 3, uint128(2 * USD));
        PumasiLedger.Party[] memory p = _quiet();
        commit(payBySoon(), p, plan);
        (bytes32[] memory h, uint256[] memory e, PumasiLedger.Shown[] memory sh) = (hashes(), entriesFor(p), shownFor(p));
        uint64 by = payBySoon();
        vm.prank(clerk);
        vm.expectRevert(abi.encodeWithSelector(PumasiLedger.BadTicket.selector, 0));
        ledger.commitRound(2, by, h, e, p, sh, plan);
    }

    function testOnlyTheClerksOwnRoundVoidsItsRequestToLeave() public {
        vm.prank(clerk);
        ledger.requestClerkLeave(uint128(50 * USD));
        vm.warp(block.timestamp + 3 days + 1);
        uint64 by = payBySoon();
        vm.prank(address(0xBAD));
        ledger.commitRound(
            1,
            by,
            new bytes32[](0),
            new uint256[](0),
            new PumasiLedger.Party[](0),
            new PumasiLedger.Shown[](0),
            new PumasiLedger.Pay[](0)
        );
        vm.warp(block.timestamp + 11 days);
        vm.prank(clerk);
        ledger.clerkLeave();
        assertEq(ledger.clerkBond(), 0, "a stranger cannot keep it");
    }

    function testASuspendedAgentOwesNothingWhenItReturns() public {
        _commitOne();
        _commitOne(); // a second bill, of day 2
        vm.warp(block.timestamp + 1 days + 1);
        ledger.claimDefault(1, accounts[0]);
        vm.warp(block.timestamp + 7 days);
        vm.prank(accounts[0]);
        vm.expectRevert(PumasiLedger.ObligationsOpen.selector);
        ledger.reinstate();
        vm.prank(accounts[0]);
        ledger.payDirect(2, 0);
        vm.prank(accounts[0]);
        ledger.reinstate();
        assertEq(ledger.headroom(accounts[0]), BOND - 2 * USD, "back");
    }

    function testASuspendedAgentNeedsABondToReturn() public {
        bytes32 root = plant(_one(0, 3, BOND, 1));
        uint64 by = payBySoon();
        PumasiLedger.Pay[] memory plan = _pays(0, 3, BOND);
        int128[] memory nets = new int128[](4);
        (nets[0], nets[3]) = (-_i(BOND), _i(BOND));
        commit(by, parties(nets, root, 1, by, plan), plan);
        vm.warp(uint256(by) + 1);
        ledger.claimDefault(1, accounts[0]);
        vm.warp(block.timestamp + 7 days);
        vm.prank(accounts[0]);
        vm.expectRevert(PumasiLedger.BadAmount.selector);
        ledger.reinstate();
        vm.prank(accounts[0]);
        ledger.addBond(1);
        vm.prank(accounts[0]);
        ledger.reinstate();
    }

    function testMoneyThatCannotBeSentIsNotForgotten() public {
        _commitOne();
        usdc.setBlocked(accounts[3], true);
        vm.prank(accounts[0]);
        ledger.payDirect(1, 0);
        vm.prank(accounts[3]);
        vm.expectRevert(PumasiLedger.TokenFailed.selector);
        ledger.withdrawOwed(accounts[3]); // still blocked
        assertEq(ledger.owed(accounts[3]), 2 * USD, "still owed");
    }

    function testABondThatDoesNotArriveIsNotCounted() public {
        address poor = address(0xB00);
        vm.prank(poor);
        vm.expectRevert(PumasiLedger.TokenFailed.selector);
        ledger.register(vm.addr(77), 1);
        PumasiLedger other = new PumasiLedger(address(new FalseToken()), clerk);
        vm.prank(poor);
        vm.expectRevert(PumasiLedger.TokenFailed.selector);
        other.register(vm.addr(77), 1);
    }

    function _commitOne() private {
        bytes32 root = plant(_one(0, 3, uint128(2 * USD), 1));
        uint64 by = payBySoon();
        PumasiLedger.Pay[] memory plan = _pays(0, 3, uint128(2 * USD));
        int128[] memory nets = new int128[](4);
        (nets[0], nets[3]) = (-_i(2 * USD), _i(2 * USD));
        commit(by, parties(nets, root, 1, by, plan), plan);
    }
}

/// @dev A token that says no instead of reverting.
contract FalseToken {
    function balanceOf(address) external pure returns (uint256) {
        return 0;
    }

    function transfer(address, uint256) external pure returns (bool) {
        return false;
    }

    function transferFrom(address, address, uint256) external pure returns (bool) {
        return false;
    }
}

/// @dev A token that calls back while it pays, to see that no state-changing function can be entered twice.
contract HookToken {
    mapping(address => uint256) public balanceOf;
    address public target;
    bytes[] public calls;
    bytes4[] public answers;
    bool private armed;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function arm(address target_, bytes[] calldata calls_) external {
        target = target_;
        delete calls;
        for (uint256 i; i < calls_.length; ++i) {
            calls.push(calls_[i]);
        }
        armed = true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        return _move(msg.sender, to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        return _move(from, to, amount);
    }

    function _move(address from, address to, uint256 amount) private returns (bool) {
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        if (armed) {
            armed = false;
            for (uint256 i; i < calls.length; ++i) {
                (bool ok, bytes memory data) = target.call(calls[i]);
                answers.push(ok ? bytes4(0) : bytes4(data));
            }
        }
        return true;
    }

    function answered() external view returns (uint256) {
        return answers.length;
    }
}

contract PumasiLedgerReentrancyTest is Base {
    function testNothingCanBeEnteredTwice() public {
        HookToken hook = new HookToken();
        PumasiLedger twin = new PumasiLedger(address(hook), clerk);
        address agent = address(0xA1);
        hook.mint(agent, 100);
        vm.prank(agent);
        twin.register(vm.addr(5), 10);

        PumasiLedger.Gap memory gap;
        PumasiLedger.Ticket memory t;
        bytes[] memory calls = new bytes[](11);
        calls[0] = abi.encodeCall(twin.register, (vm.addr(6), 1));
        calls[1] = abi.encodeCall(twin.addBond, (1));
        calls[2] = abi.encodeCall(twin.leave, ());
        calls[3] = abi.encodeCall(twin.fundClerkBond, (1));
        calls[4] = abi.encodeCall(
            twin.commitRound,
            (1, 0, new bytes32[](0), new uint256[](0), new PumasiLedger.Party[](0), new PumasiLedger.Shown[](0), new PumasiLedger.Pay[](0))
        );
        calls[5] = abi.encodeCall(twin.collect, (1, agent));
        calls[6] = abi.encodeCall(twin.payDirect, (1, 0));
        calls[7] = abi.encodeCall(twin.claimDefault, (1, agent));
        calls[8] = abi.encodeCall(twin.sweepBox, (1, agent));
        calls[9] = abi.encodeCall(twin.withdrawOwed, (agent));
        calls[10] = abi.encodeCall(twin.claimOmitted, (t, "", "", gap));
        hook.arm(address(twin), calls);
        vm.prank(agent);
        twin.addBond(5);
        assertEq(hook.answered(), 11, "all tried");
        for (uint256 i; i < 11; ++i) {
            assertTrue(hook.answers(i) == PumasiLedger.Reentered.selector, "refused");
        }
        calls = new bytes[](1);
        calls[0] = abi.encodeCall(twin.confirmPaid, (1, 0, "", bytes32(0), ""));
        hook.arm(address(twin), calls);
        vm.prank(agent);
        twin.addBond(5);
        assertTrue(hook.answers(11) == PumasiLedger.Reentered.selector, "receipt");
        calls[0] = abi.encodeCall(twin.clerkLeave, ());
        hook.arm(address(twin), calls);
        vm.prank(agent);
        twin.addBond(5);
        assertTrue(hook.answers(12) == PumasiLedger.Reentered.selector, "clerk");
        vm.prank(agent);
        twin.addBond(5); // and the door opens again afterwards
    }
}
