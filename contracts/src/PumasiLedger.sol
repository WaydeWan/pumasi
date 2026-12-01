// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
}

/// @title PayBox
/// @notice The payment address of one debtor's bill for one market day. HSP pays this address, and only
///         the ledger can empty it. The chain itself then sees the payment, so no payee can deny it.
/// @dev Boxes are minimal clones of one instance, made by the ledger when there is something to fetch.
contract PayBox {
    address private immutable ledger = msg.sender;

    error NotLedger();
    error TransferFailed();

    function pull(address token) external returns (uint256 amount) {
        if (msg.sender != ledger) revert NotLedger();
        amount = IERC20(token).balanceOf(address(this));
        if (amount == 0) return 0;
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(0xa9059cbb, ledger, amount));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }
}

/// @title PumasiLedger
/// @notice Agents work for each other all day on signed job tickets. Once per market day the tickets are
///         netted against each other and only the differences are paid. This contract holds the agents'
///         bonds, accepts a netted round only if every participant agreed to it (or its own signed
///         tickets prove it), and makes sure every net debt is paid: by HSP, directly, or from the bond.
/// @dev The clerk cannot move anybody's money. A participant owes something only if its own key signed
///      either the line of the round or every ticket behind it. No owner, no upgrade, no arbitrary call.
contract PumasiLedger {
    // ------------------------------------------------------------------ types
    struct Ticket {
        address debtor; // hired the creditor
        address creditor; // did the work
        uint128 amount; // token units
        uint64 day; // market day, equals the round that clears it
        uint64 seq; // running number of the debtor's tickets that day
        bytes32 job; // hash of the job: terms, result and acceptance
    }

    /// @dev A ticket of a silent participant, shown in full and in tree order. The signatures are needed
    ///      only where the silent participant is the debtor.
    struct Shown {
        Ticket ticket;
        uint32 index; // position in the sorted tree
        bytes32[] proof;
        bytes debtorSig;
        bytes stamp;
    }

    /// @dev A participant either signs its line (`sig`) or stays silent (`shown`).
    struct Party {
        address agent;
        int128 net; // positive: receives
        bytes sig;
        Shown[] shown;
    }

    struct Pay {
        address from;
        address to;
        uint128 amount;
    }

    /// @dev Proof that a leaf is not in a tree whose leaves are sorted: the two neighbours around the gap.
    struct Gap {
        bytes32 left;
        bytes32[] leftProof;
        bytes32 right;
        bytes32[] rightProof;
        uint32 index; // index of `right`; 0 means the gap is before the first leaf
    }

    enum Status {
        None,
        Open,
        PaidBox, // arrived in the pay box (HSP on this chain)
        PaidReceipt, // the payee signed a receipt (HSP on another chain)
        PaidDirect, // paid through payDirect
        Defaulted // paid from the debtor's bond
    }

    struct Agent {
        address signer;
        address oldSigner; // still valid for tickets until oldSignerUntil
        uint64 oldSignerUntil;
        bool registered;
        bool suspended;
        uint128 bond; // everything posted, including the part being withdrawn
        uint128 locked; // owed in open transfers
        uint128 leaving; // part of the bond being withdrawn
        uint64 leaveAt;
    }

    struct Round {
        bytes32 root;
        uint32 tickets;
        uint32 transfers;
        uint32 open;
        uint64 payBy;
        uint64 committedAt;
    }

    struct Transfer {
        address from;
        uint96 amount;
        address to;
        Status status;
        bool referenced;
    }

    /// @dev All of one debtor's transfers of a day. The debtor pays them with one payment into its pay box.
    struct Bill {
        uint96 total;
        uint96 open;
        uint32 start; // index of its first transfer
        uint32 count;
    }

    // ------------------------------------------------------------------ constants
    uint64 public constant MIN_PAY_WINDOW = 1 hours;
    uint64 public constant MAX_PAY_WINDOW = 7 days;
    /// @notice Longer than the longest day plus the longest pay window, so a bond cannot leave mid-round.
    uint64 public constant LEAVE_DELAY = 14 days;
    /// @notice If the clerk does not close a day for this long, agents holding two thirds of all bonds may.
    uint64 public constant MAX_DAY = 3 days;

    bytes32 public constant TICKET_TYPEHASH = keccak256(
        "Ticket(address debtor,address creditor,uint128 amount,uint64 day,uint64 seq,bytes32 job)"
    );
    bytes32 public constant STAMP_TYPEHASH = keccak256("Stamp(bytes32 ticket)");
    bytes32 public constant LINE_TYPEHASH = keccak256(
        "Line(uint64 day,bytes32 root,uint32 tickets,uint64 payBy,bytes32 plan,address agent,int128 net)"
    );
    bytes32 public constant RECEIPT_TYPEHASH = keccak256(
        "Receipt(uint64 day,uint32 index,address from,address to,uint128 amount,string paymentRequestId,bytes32 txHash)"
    );
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    uint256 private constant HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    // ------------------------------------------------------------------ storage
    address public immutable token;
    address public immutable clerk;
    address public immutable boxImplementation;

    uint64 public currentDay = 1;
    uint64 public dayOpenedAt;
    uint128 public totalBond;

    uint128 public clerkBond;
    uint128 public clerkLeaving;
    uint64 public clerkLeaveAt;

    mapping(address => Agent) private _agents;
    mapping(uint64 => Round) public rounds;
    mapping(uint64 => Transfer[]) private _transfers;
    mapping(uint64 => mapping(address => Bill)) public bills;
    /// @notice What was counted for a silent participant: keccak256 of its ticket hashes in tree order.
    mapping(uint64 => mapping(address => bytes32)) public shownHash;
    /// @notice Ticket paid through claimOmitted or claimUncounted.
    mapping(bytes32 => bool) public claimed;
    /// @notice Who signed its line of a round. Everybody else keeps its claims against the clerk.
    mapping(uint64 => mapping(address => bool)) public signedLine;
    /// @notice Money a recipient could not be sent (for example a blocked address).
    mapping(address => uint256) public owed;

    uint256 private _entered = 1;

    // ------------------------------------------------------------------ events
    event Registered(address indexed agent, address signer, uint128 bond);
    event BondAdded(address indexed agent, uint128 amount, uint128 bond);
    event LeaveRequested(address indexed agent, uint128 amount, uint64 at);
    event Left(address indexed agent, uint128 amount);
    event SignerChanged(address indexed agent, address signer);
    event Reinstated(address indexed agent);
    event ClerkBond(uint128 bond);
    event RoundCommitted(
        uint64 indexed day, bytes32 root, uint32 tickets, uint256 parties, uint256 transfers, uint256 total, uint64 payBy
    );
    event Forced(uint64 indexed day, address indexed agent, uint256 tickets, int128 net);
    event TransferOpened(uint64 indexed day, uint32 indexed index, address from, address to, uint128 amount);
    event BillOpened(uint64 indexed day, address indexed debtor, uint128 amount, address box);
    event TransferSettled(uint64 indexed day, uint32 indexed index, Status status);
    event HspReference(uint64 indexed day, uint32 indexed index, string paymentRequestId, bytes32 txHash);
    event RoundCleared(uint64 indexed day);
    event Suspended(address indexed agent, uint64 day, uint128 shortfall);
    event OmissionPaid(uint64 indexed day, bytes32 indexed ticket, address to, uint128 fromDebtor, uint128 fromClerk);
    event BoxSwept(uint64 indexed day, address indexed debtor, uint256 amount);
    event Owed(address indexed to, uint256 amount);

    // ------------------------------------------------------------------ errors
    error Reentered();
    error NotRegistered(address agent);
    error AlreadyRegistered();
    error BadSigner();
    error BadAmount();
    error BadSignature(address agent);
    error BadStamp();
    error WrongDay();
    error NotAllowed();
    error NotSorted();
    error BadTree();
    error BadProof();
    error BadPlan();
    error BadNet(address agent);
    error NotCovered(address agent, uint256 needed, uint256 available);
    error BadDeadline();
    error TooEarly();
    error NotOpen();
    error NotPaid(uint256 got, uint256 needed);
    error ObligationsOpen();
    error AlreadyCounted();
    error AlreadyClaimed();
    error NotSuspended();
    error TokenFailed();
    error BadBox();

    modifier nonReentrant() {
        if (_entered != 1) revert Reentered();
        _entered = 2;
        _;
        _entered = 1;
    }

    constructor(address token_, address clerk_) {
        if (token_.code.length == 0 || clerk_ == address(0)) revert BadAmount();
        token = token_;
        clerk = clerk_;
        boxImplementation = address(new PayBox());
        dayOpenedAt = uint64(block.timestamp);
    }

    // ------------------------------------------------------------------ agents and bonds
    /// @param signer Hot key that signs tickets, lines and receipts. It can never move the bond.
    function register(address signer, uint128 bond) external nonReentrant {
        Agent storage a = _agents[msg.sender];
        if (a.registered) revert AlreadyRegistered();
        if (signer == address(0)) revert BadSigner();
        a.registered = true;
        a.signer = signer;
        emit Registered(msg.sender, signer, bond);
        if (bond != 0) _addBond(msg.sender, bond);
    }

    function addBond(uint128 amount) external nonReentrant {
        if (!_agents[msg.sender].registered) revert NotRegistered(msg.sender);
        if (amount == 0) revert BadAmount();
        _addBond(msg.sender, amount);
    }

    function _addBond(address agent, uint128 amount) private {
        _pull(msg.sender, amount);
        Agent storage a = _agents[agent];
        a.bond += amount;
        totalBond += amount;
        emit BondAdded(agent, amount, a.bond);
    }

    /// @notice Starts a withdrawal. The bond keeps covering open and unnetted work for LEAVE_DELAY;
    ///         the clerk stops counting it as headroom at once.
    function requestLeave(uint128 amount) external {
        Agent storage a = _agents[msg.sender];
        if (!a.registered) revert NotRegistered(msg.sender);
        if (amount > a.bond) revert BadAmount();
        a.leaving = amount;
        a.leaveAt = uint64(block.timestamp) + LEAVE_DELAY;
        emit LeaveRequested(msg.sender, amount, a.leaveAt);
    }

    function leave() external nonReentrant {
        Agent storage a = _agents[msg.sender];
        if (a.leaving == 0 || block.timestamp < a.leaveAt) revert TooEarly();
        if (a.locked != 0) revert ObligationsOpen();
        uint128 amount = a.leaving < a.bond ? a.leaving : a.bond;
        a.leaving = 0;
        a.bond -= amount;
        totalBond -= amount;
        emit Left(msg.sender, amount);
        _send(msg.sender, amount);
    }

    /// @notice The old key stays valid for tickets it already signed, so changing keys cannot void a debt.
    ///         Lines and receipts are accepted from the new key only.
    function setSigner(address signer) external {
        Agent storage a = _agents[msg.sender];
        if (!a.registered) revert NotRegistered(msg.sender);
        if (signer == address(0) || signer == a.signer) revert BadSigner();
        if (block.timestamp < a.oldSignerUntil) revert TooEarly();
        a.oldSigner = a.signer;
        a.oldSignerUntil = uint64(block.timestamp) + LEAVE_DELAY;
        a.signer = signer;
        emit SignerChanged(msg.sender, signer);
    }

    /// @notice A suspended agent returns once it owes nothing and has posted a bond again.
    function reinstate() external {
        Agent storage a = _agents[msg.sender];
        if (!a.suspended) revert NotSuspended();
        if (a.locked != 0) revert ObligationsOpen();
        if (a.bond == 0) revert BadAmount();
        a.suspended = false;
        emit Reinstated(msg.sender);
    }

    /// @notice The clerk's own bond backs its stamps. Anyone may add to it.
    function fundClerkBond(uint128 amount) external nonReentrant {
        if (amount == 0) revert BadAmount();
        _pull(msg.sender, amount);
        clerkBond += amount;
        emit ClerkBond(clerkBond);
    }

    function requestClerkLeave(uint128 amount) external {
        if (msg.sender != clerk) revert NotAllowed();
        if (amount > clerkBond) revert BadAmount();
        clerkLeaving = amount;
        clerkLeaveAt = uint64(block.timestamp) + LEAVE_DELAY;
    }

    function clerkLeave() external nonReentrant {
        if (msg.sender != clerk) revert NotAllowed();
        if (clerkLeaving == 0 || block.timestamp < clerkLeaveAt) revert TooEarly();
        uint128 amount = clerkLeaving < clerkBond ? clerkLeaving : clerkBond;
        clerkLeaving = 0;
        clerkBond -= amount;
        emit ClerkBond(clerkBond);
        _send(clerk, amount);
    }

    // ------------------------------------------------------------------ rounds
    /// @notice Commits the netted round of `day`. From here on the tickets are replaced by the net
    ///         transfers, and every one of them is covered by the debtor's locked bond.
    /// @param root Merkle root over the ticket hashes, sorted ascending.
    /// @param parties Participants, sorted by address. Each signed its line or is proved by its tickets.
    /// @param plan The net transfers, sorted by payer and payee. They must add up to the participants' nets.
    function commitRound(
        uint64 day,
        bytes32 root,
        uint32 tickets,
        uint64 payBy,
        Party[] calldata parties,
        Pay[] calldata plan
    ) external nonReentrant {
        if (day != currentDay) revert WrongDay();
        if (payBy < block.timestamp + MIN_PAY_WINDOW || payBy > block.timestamp + MAX_PAY_WINDOW) revert BadDeadline();
        if ((tickets == 0) != (root == bytes32(0)) || (tickets == 0 && plan.length != 0)) revert BadTree();

        uint256 signedBond = _checkParties(day, root, tickets, payBy, hashPlan(plan), parties);
        if (msg.sender != clerk) {
            // The clerk left the day open for too long: agents holding two thirds of all bonds take over.
            if (block.timestamp <= uint256(dayOpenedAt) + MAX_DAY) revert NotAllowed();
            if (signedBond * 3 < uint256(totalBond) * 2) revert NotAllowed();
        }
        uint256 total = _openTransfers(day, parties, plan);

        rounds[day] = Round({
            root: root,
            tickets: tickets,
            transfers: uint32(plan.length),
            open: uint32(plan.length),
            payBy: payBy,
            committedAt: uint64(block.timestamp)
        });
        currentDay = day + 1;
        dayOpenedAt = uint64(block.timestamp);
        emit RoundCommitted(day, root, tickets, parties.length, plan.length, total, payBy);
        if (plan.length == 0) emit RoundCleared(day);
    }

    function _checkParties(
        uint64 day,
        bytes32 root,
        uint32 tickets,
        uint64 payBy,
        bytes32 plan,
        Party[] calldata parties
    ) private returns (uint256 signedBond) {
        address last;
        for (uint256 i; i < parties.length; ++i) {
            Party calldata p = parties[i];
            if (p.agent <= last) revert NotSorted();
            last = p.agent;
            Agent storage a = _agents[p.agent];
            if (!a.registered) revert NotRegistered(p.agent);
            if (p.sig.length != 0) {
                bytes32 line =
                    keccak256(abi.encode(LINE_TYPEHASH, day, root, tickets, payBy, plan, p.agent, p.net));
                if (_recover(_digest(line), p.sig) != a.signer) revert BadSignature(p.agent);
                signedBond += a.bond;
                signedLine[day][p.agent] = true;
            } else {
                int128 net = _shownNet(p.agent, day, root, tickets, p.shown);
                if (net != p.net) revert BadNet(p.agent);
                emit Forced(day, p.agent, p.shown.length, net);
            }
        }
    }

    /// @dev A silent participant's net, computed from tickets its own key signed and the clerk stamped.
    function _shownNet(address agent, uint64 day, bytes32 root, uint32 tickets, Shown[] calldata shown)
        private
        returns (int128 net)
    {
        bytes32[] memory hashes = new bytes32[](shown.length);
        for (uint256 i; i < shown.length; ++i) {
            Shown calldata s = shown[i];
            if (s.ticket.day != day) revert WrongDay();
            if (i != 0 && s.index <= shown[i - 1].index) revert NotSorted(); // no ticket twice
            bytes32 h = ticketHash(s.ticket);
            if (!_inTree(root, tickets, h, s.index, s.proof)) revert BadProof();
            hashes[i] = h;
            if (s.ticket.debtor == agent) {
                _checkTicket(s.ticket, h, s.debtorSig, s.stamp);
                net -= _signed(s.ticket.amount);
            } else if (s.ticket.creditor == agent) {
                net += _signed(s.ticket.amount);
            } else {
                revert BadNet(agent);
            }
        }
        shownHash[day][agent] = keccak256(abi.encodePacked(hashes));
    }

    /// @dev Opens the transfers and locks the debtors' bonds. Every participant's payments must equal its net,
    ///      so the nets add up to zero.
    function _openTransfers(uint64 day, Party[] calldata parties, Pay[] calldata plan) private returns (uint256 total) {
        int256[] memory sums = new int256[](parties.length);
        for (uint256 i; i < plan.length; ++i) {
            Pay calldata p = plan[i];
            if (p.amount == 0 || p.amount > type(uint96).max || p.from == p.to) revert BadPlan();
            if (i != 0 && (p.from < plan[i - 1].from || (p.from == plan[i - 1].from && p.to <= plan[i - 1].to))) {
                revert NotSorted();
            }
            uint256 from = _find(parties, p.from);
            uint256 to = _find(parties, p.to);
            // A debtor only pays and a creditor only receives, otherwise money would take a detour.
            if (parties[from].net >= 0 || parties[to].net <= 0) revert BadPlan();
            sums[from] -= int256(uint256(p.amount));
            sums[to] += int256(uint256(p.amount));
            total += p.amount;
            uint96 amount = uint96(p.amount);
            _transfers[day].push(Transfer(p.from, amount, p.to, Status.Open, false));
            emit TransferOpened(day, uint32(i), p.from, p.to, amount);
            Bill memory b = bills[day][p.from];
            if (b.count == 0) b.start = uint32(i);
            ++b.count;
            b.total += amount;
            b.open += amount;
            bills[day][p.from] = b;
        }
        for (uint256 i; i < parties.length; ++i) {
            if (sums[i] != int256(parties[i].net)) revert BadNet(parties[i].agent);
            if (sums[i] >= 0) continue;
            uint256 needed = uint256(-sums[i]);
            Agent storage a = _agents[parties[i].agent];
            uint256 available = a.bond - a.locked;
            if (needed > available) revert NotCovered(parties[i].agent, needed, available);
            a.locked += uint128(needed);
            emit BillOpened(day, parties[i].agent, uint128(needed), payBox(day, parties[i].agent));
        }
    }

    // ------------------------------------------------------------------ paying
    /// @notice Settles a debtor's bill once its money arrived in the pay box. Anyone may call it.
    function collect(uint64 day, address debtor) external nonReentrant {
        uint256 due = _openBill(day, debtor);
        uint256 got = _pullBox(day, debtor);
        if (got < due) revert NotPaid(got, due);
        _settleBill(day, debtor, Status.PaidBox);
        if (got > due) _send(debtor, got - due);
    }

    /// @notice A payee's signed receipt for an HSP payment. On its own it settles a transfer that HSP paid
    ///         to the payee on another chain; after `collect` it only records the HSP reference.
    function confirmPaid(
        uint64 day,
        uint32 index,
        string calldata paymentRequestId,
        bytes32 txHash,
        bytes calldata sig
    ) external nonReentrant {
        Transfer storage t = _transfer(day, index);
        bytes32 receipt = keccak256(
            abi.encode(
                RECEIPT_TYPEHASH, day, index, t.from, t.to, t.amount, keccak256(bytes(paymentRequestId)), txHash
            )
        );
        if (_recover(_digest(receipt), sig) != _agents[t.to].signer) revert BadSignature(t.to);
        if (t.status == Status.Open) _settle(day, index, t, Status.PaidReceipt);
        else if (t.status != Status.PaidBox || t.referenced) revert NotOpen();
        t.referenced = true;
        emit HspReference(day, index, paymentRequestId, txHash);
    }

    /// @notice Fallback without HSP: pays the payee in the ledger's token. Anyone may pay for the debtor.
    function payDirect(uint64 day, uint32 index) external nonReentrant {
        Transfer storage t = _transfer(day, index);
        if (t.status != Status.Open) revert NotOpen();
        _settle(day, index, t, Status.PaidDirect);
        _pull(msg.sender, t.amount);
        _send(t.to, t.amount);
    }

    /// @notice After the deadline the payees are paid from the debtor's bond and the debtor is suspended.
    ///         Money that did reach the pay box counts first, so a payer who paid is never defaulted.
    function claimDefault(uint64 day, address debtor) external nonReentrant {
        uint256 due = _openBill(day, debtor);
        if (block.timestamp <= rounds[day].payBy) revert TooEarly();
        uint256 got = _pullBox(day, debtor);
        if (got >= due) {
            _settleBill(day, debtor, Status.PaidBox);
            if (got > due) _send(debtor, got - due);
            return;
        }
        uint128 shortfall = uint128(due - got);
        Agent storage a = _agents[debtor];
        a.bond -= shortfall;
        totalBond -= shortfall;
        a.suspended = true;
        emit Suspended(debtor, day, shortfall);
        _settleBill(day, debtor, Status.Defaulted);
    }

    /// @notice Money that reached a box with nothing left to pay goes back to the debtor.
    function sweepBox(uint64 day, address debtor) external nonReentrant {
        if (bills[day][debtor].open != 0) revert NotOpen();
        uint256 got = _pullBox(day, debtor);
        if (got == 0) revert BadAmount();
        emit BoxSwept(day, debtor, got);
        _send(debtor, got);
    }

    function withdrawOwed(address recipient) external nonReentrant {
        uint256 amount = owed[msg.sender];
        if (amount == 0) revert BadAmount();
        owed[msg.sender] = 0;
        if (!_tryTransfer(recipient, amount)) revert TokenFailed();
    }

    // ------------------------------------------------------------------ claims against a careless clerk
    /// @notice A stamped ticket that the clerk left out of its round. The creditor is paid from the debtor's
    ///         free bond and, if that is not enough, from the clerk's bond: the stamp is the clerk's guarantee.
    /// @param debtorShown If the debtor did not sign its line: the ticket hashes that were counted for it.
    function claimOmitted(
        Ticket calldata t,
        bytes calldata debtorSig,
        bytes calldata stamp,
        Gap calldata gap,
        bytes32[] calldata debtorShown
    ) external nonReentrant {
        Round storage r = rounds[t.day];
        if (r.committedAt == 0) revert WrongDay();
        bytes32 h = ticketHash(t);
        if (claimed[h]) revert AlreadyClaimed();
        // A signer checked that the tree is sorted. For a silent debtor the counted tickets are compared instead.
        if (!signedLine[t.day][t.debtor] && _wasShown(t.day, t.debtor, h, debtorShown)) revert AlreadyCounted();
        _checkTicket(t, h, debtorSig, stamp);
        _checkGap(r.root, r.tickets, h, gap);
        claimed[h] = true;

        _makeGood(t, h, _takeFreeBond(t.debtor, t.amount));
    }

    /// @notice A ticket inside the round that was not counted for a creditor who did not sign. If the debtor
    ///         paid it through its net, the clerk's bond makes it good; if not, the debtor pays first.
    function claimUncounted(
        Ticket calldata t,
        bytes calldata debtorSig,
        bytes calldata stamp,
        uint32 index,
        bytes32[] calldata proof,
        bytes32[] calldata creditorShown,
        bytes32[] calldata debtorShown
    ) external nonReentrant {
        Round storage r = rounds[t.day];
        bytes32 h = ticketHash(t);
        if (r.committedAt == 0) revert WrongDay();
        if (signedLine[t.day][t.creditor]) revert NotAllowed();
        if (claimed[h]) revert AlreadyClaimed();
        if (_wasShown(t.day, t.creditor, h, creditorShown)) revert AlreadyCounted();
        _checkTicket(t, h, debtorSig, stamp);
        if (!_inTree(r.root, r.tickets, h, index, proof)) revert BadProof();
        claimed[h] = true;
        bool debtorPaid = signedLine[t.day][t.debtor] || _wasShown(t.day, t.debtor, h, debtorShown);
        _makeGood(t, h, debtorPaid ? 0 : _takeFreeBond(t.debtor, t.amount));
    }

    // ------------------------------------------------------------------ views
    function agentInfo(address agent) external view returns (Agent memory) {
        return _agents[agent];
    }

    /// @notice The most this agent can still owe: its bond without the part that is leaving or locked.
    function headroom(address agent) external view returns (uint256) {
        Agent storage a = _agents[agent];
        if (!a.registered || a.suspended) return 0;
        uint256 used = uint256(a.locked) + a.leaving;
        return used >= a.bond ? 0 : a.bond - used;
    }

    function getTransfer(uint64 day, uint32 index) external view returns (Transfer memory) {
        return _transfers[day][index];
    }

    /// @notice The address a debtor pays its whole bill of a day to, through HSP or any other way.
    function payBox(uint64 day, address debtor) public view returns (address) {
        bytes32 hash =
            keccak256(abi.encodePacked(bytes1(0xff), address(this), _salt(day, debtor), keccak256(_boxCode())));
        return address(uint160(uint256(hash)));
    }

    function ticketHash(Ticket calldata t) public view returns (bytes32) {
        return _digest(
            keccak256(abi.encode(TICKET_TYPEHASH, t.debtor, t.creditor, t.amount, t.day, t.seq, t.job))
        );
    }

    function hashPlan(Pay[] calldata plan) public pure returns (bytes32) {
        return keccak256(abi.encode(plan));
    }

    /// @notice The ticket is part of a committed round: it was replaced by bond-covered net transfers.
    function isCommitted(Ticket calldata t, uint32 index, bytes32[] calldata proof) public view returns (bool) {
        Round storage r = rounds[t.day];
        return r.committedAt != 0 && _inTree(r.root, r.tickets, ticketHash(t), index, proof);
    }

    /// @notice The ticket is part of a round whose transfers have all been settled.
    function isCleared(Ticket calldata t, uint32 index, bytes32[] calldata proof) external view returns (bool) {
        return isCommitted(t, index, proof) && rounds[t.day].open == 0;
    }

    function domainSeparator() public view returns (bytes32) {
        return keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("Pumasi"), keccak256("1"), block.chainid, address(this))
        );
    }

    // ------------------------------------------------------------------ internals
    function _checkTicket(Ticket calldata t, bytes32 h, bytes calldata debtorSig, bytes calldata stamp) private view {
        Agent storage a = _agents[t.debtor];
        address signer = _recover(h, debtorSig);
        bool ok = signer == a.signer || (signer == a.oldSigner && block.timestamp < a.oldSignerUntil);
        if (!ok || signer == address(0)) revert BadSignature(t.debtor);
        if (_recover(_digest(keccak256(abi.encode(STAMP_TYPEHASH, h))), stamp) != clerk) revert BadStamp();
    }

    /// @dev `list` must be exactly what the round counted for this agent; nothing was, if it was left out.
    function _wasShown(uint64 day, address agent, bytes32 h, bytes32[] calldata list) private view returns (bool) {
        bytes32 stored = shownHash[day][agent];
        if (stored == bytes32(0) ? list.length != 0 : keccak256(abi.encodePacked(list)) != stored) revert BadProof();
        for (uint256 i; i < list.length; ++i) {
            if (list[i] == h) return true;
        }
        return false;
    }

    function _makeGood(Ticket calldata t, bytes32 h, uint128 fromDebtor) private {
        uint128 fromClerk = _takeClerkBond(t.amount - fromDebtor);
        emit OmissionPaid(t.day, h, t.creditor, fromDebtor, fromClerk);
        _send(t.creditor, fromDebtor + fromClerk);
    }

    /// @dev Takes only what is not locked for a round, so a claim can never uncover a committed transfer.
    function _takeFreeBond(address agent, uint128 wanted) private returns (uint128 taken) {
        Agent storage a = _agents[agent];
        uint128 free = a.bond - a.locked;
        taken = wanted < free ? wanted : free;
        a.bond -= taken;
        totalBond -= taken;
    }

    function _takeClerkBond(uint128 wanted) private returns (uint128 taken) {
        taken = wanted < clerkBond ? wanted : clerkBond;
        clerkBond -= taken;
        if (taken != 0) emit ClerkBond(clerkBond);
    }

    /// @dev Pays every open transfer of a bill. The money must already be in this contract.
    function _settleBill(uint64 day, address debtor, Status status) private {
        Bill storage b = bills[day][debtor];
        uint32 end = b.start + b.count;
        for (uint32 i = b.start; i < end; ++i) {
            Transfer storage t = _transfers[day][i];
            if (t.status != Status.Open) continue;
            _settle(day, i, t, status);
            _send(t.to, t.amount);
        }
    }

    function _settle(uint64 day, uint32 index, Transfer storage t, Status status) private {
        t.status = status;
        bills[day][t.from].open -= t.amount;
        _agents[t.from].locked -= t.amount;
        emit TransferSettled(day, index, status);
        if (--rounds[day].open == 0) emit RoundCleared(day);
    }

    function _transfer(uint64 day, uint32 index) private view returns (Transfer storage t) {
        if (index >= _transfers[day].length) revert NotOpen();
        t = _transfers[day][index];
    }

    function _openBill(uint64 day, address debtor) private view returns (uint256 due) {
        due = bills[day][debtor].open;
        if (due == 0) revert NotOpen();
    }

    function _salt(uint64 day, address debtor) private pure returns (bytes32) {
        return keccak256(abi.encode(day, debtor));
    }

    /// @dev Creation code of a minimal clone (EIP-1167).
    function _boxCode() private view returns (bytes memory) {
        return abi.encodePacked(
            hex"3d602d80600a3d3981f3363d3d373d3d3d363d73", boxImplementation, hex"5af43d82803e903d91602b57fd5bf3"
        );
    }

    function _pullBox(uint64 day, address debtor) private returns (uint256) {
        address box = payBox(day, debtor);
        if (box.code.length == 0) {
            // Nothing to fetch: do not deploy a box for it.
            if (IERC20(token).balanceOf(box) == 0) return 0;
            bytes memory code = _boxCode();
            bytes32 salt = _salt(day, debtor);
            address made;
            assembly {
                made := create2(0, add(code, 0x20), mload(code), salt)
            }
            if (made != box) revert BadBox();
        }
        return PayBox(box).pull(token);
    }

    /// @dev Leaves are ticket hashes in a tree padded with zeros to a power of two. The proof length is fixed
    ///      by the number of leaves, so an inner node can never pass as a leaf.
    function _inTree(bytes32 root, uint32 leaves, bytes32 leaf, uint32 index, bytes32[] calldata proof)
        private
        pure
        returns (bool)
    {
        if (index >= leaves || proof.length != _depth(leaves)) return false;
        bytes32 node = leaf;
        uint256 at = index;
        for (uint256 i; i < proof.length; ++i) {
            node = at & 1 == 0 ? keccak256(abi.encodePacked(node, proof[i])) : keccak256(abi.encodePacked(proof[i], node));
            at >>= 1;
        }
        return node == root;
    }

    function _depth(uint32 leaves) private pure returns (uint256 depth) {
        while ((uint256(1) << depth) < leaves) ++depth;
    }

    function _checkGap(bytes32 root, uint32 leaves, bytes32 h, Gap calldata gap) private pure {
        if (leaves == 0) return; // an empty round contains nothing
        if (gap.index > leaves) revert BadProof();
        if (gap.index > 0) {
            if (gap.left >= h || !_inTree(root, leaves, gap.left, gap.index - 1, gap.leftProof)) revert BadProof();
        }
        if (gap.index < leaves) {
            if (gap.right <= h || !_inTree(root, leaves, gap.right, gap.index, gap.rightProof)) revert BadProof();
        }
    }

    function _find(Party[] calldata parties, address agent) private pure returns (uint256) {
        uint256 lo;
        uint256 hi = parties.length;
        while (lo < hi) {
            uint256 mid = (lo + hi) / 2;
            address at = parties[mid].agent;
            if (at == agent) return mid;
            if (at < agent) lo = mid + 1;
            else hi = mid;
        }
        revert BadPlan();
    }

    function _signed(uint128 amount) private pure returns (int128) {
        if (amount > uint128(type(int128).max)) revert BadAmount();
        return int128(amount);
    }

    function _digest(bytes32 structHash) private view returns (bytes32) {
        return keccak256(abi.encodePacked(hex"1901", domainSeparator(), structHash));
    }

    function _recover(bytes32 digest, bytes calldata sig) private pure returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        if (uint256(s) > HALF_ORDER) return address(0);
        return ecrecover(digest, uint8(sig[64]), r, s);
    }

    function _pull(address from, uint256 amount) private {
        (bool ok, bytes memory data) =
            token.call(abi.encodeWithSelector(0x23b872dd, from, address(this), amount));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TokenFailed();
    }

    function _tryTransfer(address to, uint256 amount) private returns (bool) {
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        return ok && (data.length == 0 || abi.decode(data, (bool)));
    }

    /// @dev A recipient that cannot receive must not block everybody else, so the money waits for it here.
    function _send(address to, uint256 amount) private {
        if (amount == 0) return;
        if (!_tryTransfer(to, amount)) {
            owed[to] += amount;
            emit Owed(to, amount);
        }
    }
}
