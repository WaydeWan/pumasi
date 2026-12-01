// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {PumasiLedger} from "../src/PumasiLedger.sol";
import {TestUSDC} from "../src/TestUSDC.sol";
import {Base} from "./Base.sol";

/// @dev Random market days: rounds, payments in every way, defaults, omissions, bonds coming and going.
contract Handler is Base {
    uint256 public constant AGENTS = 5;

    // What every agent's wallet plus bond plus money under way must be worth, kept independently of the ledger.
    int256[AGENTS] public expected;
    int256 public expectedClerk;
    uint256 public rounds;
    uint256 public settled;
    uint256 public defaults;
    uint256 public omissions;

    struct Open {
        uint64 day;
        uint32 index;
        uint256 from;
        uint256 to;
        uint128 amount;
    }

    Open[] public open;

    constructor() {
        setUpLedger(AGENTS, uint128(20 * USD));
        vm.prank(clerk);
        ledger.fundClerkBond(uint128(100 * USD));
        for (uint256 i; i < AGENTS; ++i) {
            expected[i] = int256(1_000_000 * USD);
        }
        expectedClerk = int256(1_000_000 * USD);
    }

    function ledgerAddress() external view returns (PumasiLedger) {
        return ledger;
    }

    function token() external view returns (TestUSDC) {
        return usdc;
    }

    function account(uint256 i) external view returns (address) {
        return accounts[i];
    }

    function clerkAddress() external view returns (address) {
        return clerk;
    }

    function openCount() external view returns (uint256) {
        return open.length;
    }

    function openTotal() external view returns (uint256 sum) {
        for (uint256 i; i < open.length; ++i) {
            sum += open[i].amount;
        }
    }

    /// @dev Money this agent has put into boxes of bills that are still open.
    function boxed(uint256 agent) external view returns (uint256 sum) {
        for (uint256 i; i < open.length; ++i) {
            if (open[i].from != agent) continue;
            bool first = true;
            for (uint256 j; j < i; ++j) {
                if (open[j].from == agent && open[j].day == open[i].day) first = false;
            }
            if (first) sum += usdc.balanceOf(ledger.payBox(open[i].day, accounts[agent]));
        }
    }

    // ------------------------------------------------------------------ actions
    function marketDay(uint256[AGENTS] memory raw, uint256 silentSeed) public {
        int128[] memory nets = new int128[](AGENTS);
        int256 sum;
        for (uint256 i; i + 1 < AGENTS; ++i) {
            int256 free = int256(_free(i));
            if (free > int256(8 * USD)) free = int256(8 * USD);
            nets[i] = int128(int256(bound(raw[i], 0, uint256(2 * free))) - free);
            sum += nets[i];
        }
        if (sum > int256(_free(AGENTS - 1))) return;
        nets[AGENTS - 1] = int128(-sum);

        PumasiLedger.Pay[] memory plan = greedy(nets);
        // The tickets behind the nets: the plan itself, so that silent agents can be shown.
        PumasiLedger.Ticket[] memory list = new PumasiLedger.Ticket[](plan.length + 1);
        uint256[] memory debtor = new uint256[](plan.length + 1);
        for (uint256 i; i < plan.length; ++i) {
            debtor[i] = _index(plan[i].from);
            list[i] = ticket(debtor[i], _index(plan[i].to), plan[i].amount, uint64(i));
        }
        list[plan.length] = ticket(0, 1, 1, 999); // one circle of dust, so the tree is never empty
        list[plan.length].amount = 0;
        bytes32 root = plant(list);
        uint64 by = payBySoon();
        PumasiLedger.Party[] memory p = parties(nets, root, uint32(list.length), by, plan);
        uint256 quiet = silentSeed % (2 * AGENTS);
        if (quiet < AGENTS) _silence(p[quiet], quiet, list, debtor);
        uint64 day = ledger.currentDay();
        commit(root, uint32(list.length), by, p, plan);
        for (uint32 i; i < plan.length; ++i) {
            open.push(Open(day, i, debtor[i], _index(plan[i].to), plan[i].amount));
        }
        ++rounds;
    }

    function payThroughBox(uint256 pick, uint256 percent) public {
        if (open.length == 0) return;
        Open memory o = open[pick % open.length];
        address box = ledger.payBox(o.day, accounts[o.from]);
        (, uint128 due,,) = ledger.bills(o.day, accounts[o.from]);
        uint256 part = (uint256(due) * bound(percent, 0, 150)) / 100;
        vm.prank(accounts[o.from]);
        usdc.transfer(box, part);
        if (usdc.balanceOf(box) < due) return;
        ledger.collect(o.day, accounts[o.from]);
        _billDone(o.day, o.from);
    }

    function payDirectly(uint256 pick) public {
        if (open.length == 0) return;
        Open memory o = open[pick % open.length];
        vm.prank(accounts[o.from]);
        ledger.payDirect(o.day, o.index);
        _done(pick % open.length);
        _sweep(o);
    }

    function confirm(uint256 pick) public {
        // A receipt moves no money here: the payee says it was paid on another chain. Modelled as a
        // wallet transfer so that the books still compare.
        if (open.length == 0) return;
        Open memory o = open[pick % open.length];
        vm.prank(accounts[o.from]);
        usdc.transfer(accounts[o.to], o.amount);
        bytes memory sig = receipt(o.to, o.day, o.index, "PAY", bytes32(pick));
        ledger.confirmPaid(o.day, o.index, "PAY", bytes32(pick), sig);
        _done(pick % open.length);
        _sweep(o);
    }

    function default_(uint256 pick) public {
        if (open.length == 0) return;
        Open memory o = open[pick % open.length];
        (,,,, uint64 payBy,) = ledger.rounds(o.day);
        if (block.timestamp <= payBy) vm.warp(uint256(payBy) + 1);
        ledger.claimDefault(o.day, accounts[o.from]);
        _billDone(o.day, o.from);
        ++defaults;
    }

    function omit(uint256 from, uint256 to, uint128 amount) public {
        from %= AGENTS;
        to %= AGENTS;
        if (from == to) return;
        amount = uint128(bound(amount, 1, 30 * USD));
        PumasiLedger.Ticket memory t = ticket(from, to, amount, uint64(5000 + omissions));
        bytes memory sig = signTicket(from, t);
        bytes memory stamp = stampOf(t);
        delete leaves;
        commit(bytes32(0), 0, payBySoon(), new PumasiLedger.Party[](0), new PumasiLedger.Pay[](0));
        uint256 free = _free(from);
        uint256 fromDebtor = amount < free ? amount : free;
        uint256 rest = amount - fromDebtor;
        uint256 fromClerk = rest < ledger.clerkBond() ? rest : ledger.clerkBond();
        PumasiLedger.Gap memory gap;
        ledger.claimOmitted(t, sig, stamp, gap, new bytes32[](0));
        expected[from] -= int256(fromDebtor);
        expected[to] += int256(fromDebtor + fromClerk);
        expectedClerk -= int256(fromClerk);
        ++omissions;
    }

    function moreBond(uint256 i, uint128 amount) public {
        vm.prank(accounts[i % AGENTS]);
        ledger.addBond(uint128(bound(amount, 1, 30 * USD)));
    }

    function askToLeave(uint256 i, uint128 amount) public {
        i %= AGENTS;
        amount = uint128(bound(amount, 0, ledger.agentInfo(accounts[i]).bond));
        vm.prank(accounts[i]);
        ledger.requestLeave(amount);
    }

    function leave(uint256 i) public {
        vm.warp(block.timestamp + 15 days);
        vm.prank(accounts[i % AGENTS]);
        ledger.leave();
    }

    function comeBack(uint256 i) public {
        vm.prank(accounts[i % AGENTS]);
        ledger.reinstate();
    }

    // ------------------------------------------------------------------ helpers
    function _free(uint256 i) private view returns (uint256) {
        PumasiLedger.Agent memory a = ledger.agentInfo(accounts[i]);
        return a.bond - a.locked;
    }

    function _index(address a) private view returns (uint256) {
        for (uint256 i; i < AGENTS; ++i) {
            if (accounts[i] == a) return i;
        }
        revert("unknown");
    }

    function _silence(
        PumasiLedger.Party memory p,
        uint256 who,
        PumasiLedger.Ticket[] memory list,
        uint256[] memory debtor
    ) private view {
        uint256 n;
        for (uint256 i; i < list.length; ++i) {
            if (list[i].debtor == accounts[who] || list[i].creditor == accounts[who]) ++n;
        }
        p.sig = "";
        p.shown = new PumasiLedger.Shown[](n);
        n = 0;
        for (uint256 i; i < list.length; ++i) {
            if (list[i].debtor == accounts[who] || list[i].creditor == accounts[who]) {
                p.shown[n++] = shown(list[i], debtor[i]);
            }
        }
        p.shown = inOrder(p.shown);
    }

    function _billDone(uint64 day, uint256 from) private {
        uint256 i;
        while (i < open.length) {
            if (open[i].day == day && open[i].from == from) _done(i);
            else ++i;
        }
    }

    /// @dev Whatever is left in the box of a bill that is now fully paid goes back to the debtor.
    function _sweep(Open memory o) private {
        (, uint128 due,,) = ledger.bills(o.day, accounts[o.from]);
        uint256 left = usdc.balanceOf(ledger.payBox(o.day, accounts[o.from]));
        if (due == 0 && left != 0) ledger.sweepBox(o.day, accounts[o.from]);
    }

    function _done(uint256 at) private {
        Open memory o = open[at];
        expected[o.from] -= int256(uint256(o.amount));
        expected[o.to] += int256(uint256(o.amount));
        open[at] = open[open.length - 1];
        open.pop();
        ++settled;
    }
}

contract PumasiLedgerInvariants is Base {
    Handler private handler;

    function setUp() public {
        handler = new Handler();
        ledger = handler.ledgerAddress();
        usdc = handler.token();
    }

    function targetContracts() public view returns (address[] memory targets) {
        targets = new address[](1);
        targets[0] = address(handler);
    }

    /// The ledger holds exactly the bonds. It never keeps, loses or creates money.
    function invariant_holdsExactlyTheBonds() public view {
        assertEq(
            usdc.balanceOf(address(ledger)), uint256(ledger.totalBond()) + ledger.clerkBond(), "balance = bonds"
        );
    }

    /// Every open transfer is covered by its debtor's bond, down to the last unit.
    function invariant_openTransfersAreCovered() public view {
        uint256 bonds;
        uint256 locked;
        for (uint256 i; i < handler.AGENTS(); ++i) {
            PumasiLedger.Agent memory a = ledger.agentInfo(handler.account(i));
            assertTrue(a.locked <= a.bond, "locked <= bond");
            bonds += a.bond;
            locked += a.locked;
        }
        assertEq(bonds, ledger.totalBond(), "sum of bonds");
        assertEq(locked, handler.openTotal(), "sum of locked = open transfers");
    }

    /// Wallet + bond + money in pay boxes equals what the settled transfers and claims say, for every agent.
    function invariant_everybodyHasWhatTheyShould() public view {
        for (uint256 i; i < handler.AGENTS(); ++i) {
            address a = handler.account(i);
            uint256 worth = usdc.balanceOf(a) + ledger.agentInfo(a).bond + handler.boxed(i);
            assertEq(int256(worth), handler.expected(i), "worth");
        }
        uint256 clerkWorth = usdc.balanceOf(handler.clerkAddress()) + ledger.clerkBond();
        assertEq(int256(clerkWorth), handler.expectedClerk(), "clerk");
    }
}
