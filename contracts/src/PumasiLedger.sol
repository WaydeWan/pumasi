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
///         bonds, computes the netted round itself from the day's table of tickets, and makes sure every
///         net debt is paid: by HSP, directly, or from the bond.
/// @dev Every debt in the table is vouched for by its debtor, with one signature on its line or with the
///      tickets it signed. Credits follow from the debts, so nobody can be credited by anybody else's word and
///      the clerk cannot send money to anyone the debtors did not hire. No owner, no upgrade, no arbitrary call.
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

    /// @dev Everybody that owes or earns in a round. A debtor signs its line (`sig`) or its tickets are shown.
    struct Party {
        address agent;
        bytes sig;
    }

    /// @dev What a ticket of a debtor without a line needs besides its row of the table: the rest of the ticket,
    ///      the debtor's signature and the clerk's stamp, both compact (EIP-2098).
    struct Shown {
        uint64 seq;
        bytes32 job;
        bytes32 sigR;
        bytes32 sigVs;
        bytes32 stampR;
        bytes32 stampVs;
    }

    struct Pay {
        address from;
        address to;
        uint128 amount;
    }

    /// @dev One row of a round's table, and a leaf of its tree.
    struct Row {
        bytes32 ticket; // its hash; the rows are sorted by it
        address debtor;
        address creditor;
        uint128 amount;
    }

    /// @dev Proof that a round did not count a ticket: the two rows around the place where it would be, or the
    ///      row that has its hash but not its debtor, creditor and amount (then as `right`).
    struct Gap {
        Row left;
        bytes32[] leftProof;
        Row right;
        bytes32[] rightProof;
        uint32 index; // index of `right`; 0 means the gap is before the first row
    }

    /// @dev What a round adds up to while its table is read.
    struct Netting {
        uint64 day;
        address[] agents;
        bool[] silent;
        int256[] nets;
        uint256[] forced; // shown tickets of each silent debtor
        uint256 next; // next shown ticket
        bytes32[] level; // leaves, padded with zeros to a power of two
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
        uint64 suspendedUntil; // earliest return after a default
        uint128 bond; // everything posted, including the part being withdrawn
        uint128 locked; // owed in open transfers
        uint128 leaving; // part of the bond being withdrawn
        uint64 leaveAt;
        uint64 leaveDay; // the market day on which it was asked for
    }

    struct Round {
        bytes32 root;
        uint32 tickets;
        uint32 transfers;
        uint32 open;
        uint64 payBy;
        uint64 committedAt;
        bool byClerk;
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
    /// @notice A day at least, so that nobody is suspended because its owner slept, whoever commits the round.
    uint64 public constant MIN_PAY_WINDOW = 1 days;
    uint64 public constant MAX_PAY_WINDOW = 7 days;
    /// @notice Longer than the longest day plus the longest pay window, so a bond cannot leave mid-round.
    uint64 public constant LEAVE_DELAY = 14 days;
    /// @notice If the clerk does not close a day for this long, anybody may, with the signed and stamped tickets.
    uint64 public constant MAX_DAY = 3 days;
    /// @notice A bond stays this long after the day on which its owner asked to leave was closed.
    uint64 public constant CLAIM_TIME = 3 days;
    /// @notice After a change of keys the old one may still sign a line this long, so that it cannot spoil a commit.
    uint64 public constant KEY_GRACE = 10 minutes;
    /// @notice A defaulted agent cannot return earlier than this.
    uint64 public constant SUSPENSION = 7 days;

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
    /// @notice How much of an uncounted ticket has been paid from bonds.
    mapping(bytes32 => uint128) public claimed;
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
    event Forced(uint64 indexed day, address indexed agent, uint256 tickets, int256 net);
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
    error BadTable();
    error BadTicket(uint256 row);
    error BadProof();
    error BadPlan();
    error BadNet(address agent);
    error NotCovered(address agent, uint256 needed, uint256 available);
    error BadDeadline();
    error TooEarly();
    error NotOpen();
    error NotPaid(uint256 got, uint256 needed);
    error ObligationsOpen();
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
    /// @param signer Hot key that signs tickets, lines and receipts. It cannot withdraw the bond, but its tickets spend it.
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
        a.leaveDay = currentDay;
        emit LeaveRequested(msg.sender, amount, a.leaveAt);
    }

    function leave() external nonReentrant {
        Agent storage a = _agents[msg.sender];
        if (a.leaving == 0 || block.timestamp < a.leaveAt) revert TooEarly();
        // Tickets of the day on which it asked may still be claimed for a while after that day was closed.
        if (a.leaveDay == currentDay || block.timestamp < uint256(rounds[a.leaveDay].committedAt) + CLAIM_TIME) revert TooEarly();
        if (a.locked != 0) revert ObligationsOpen();
        uint128 amount = a.leaving < a.bond ? a.leaving : a.bond;
        a.leaving = 0;
        a.bond -= amount;
        totalBond -= amount;
        emit Left(msg.sender, amount);
        _send(msg.sender, amount);
    }

    /// @notice The old key stays valid for tickets it already signed, so changing keys cannot void a debt.
    ///         Receipts are accepted from the new key only, lines from the old one for KEY_GRACE.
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

    /// @notice A suspended agent returns after SUSPENSION, once it owes nothing and has posted a bond again.
    function reinstate() external {
        Agent storage a = _agents[msg.sender];
        if (!a.suspended) revert NotSuspended();
        if (block.timestamp < a.suspendedUntil) revert TooEarly();
        if (a.locked != 0) revert ObligationsOpen();
        if (a.bond == 0) revert BadAmount();
        a.suspended = false;
        emit Reinstated(msg.sender);
    }

    /// @notice The clerk's own bond backs the rounds it commits. Anyone may add to it.
    function fundClerkBond(uint128 amount) external nonReentrant {
        if (amount == 0) revert BadAmount();
        _pull(msg.sender, amount);
        clerkBond += amount;
        emit ClerkBond(clerkBond);
    }

    /// @notice The clerk can only withdraw its bond if it commits nothing for LEAVE_DELAY: a round voids the request. The
    ///         bond is for its mistakes. A dishonest clerk could claim it with a ticket it made up (see claimOmitted).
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
    /// @param tickets Hashes of all tickets of the day, strictly ascending: no ticket can be in the list twice.
    /// @param entries For each ticket: amount << 32 | debtor << 16 | creditor, the last two as places in `parties`.
    /// @param parties Everybody in the table, sorted by address. A debtor signed its line or its tickets are shown.
    /// @param shown The tickets of debtors that did not sign, in the order of the table.
    /// @param plan The net transfers, sorted by payer and payee. They must add up to the nets of the table.
    function commitRound(
        uint64 day,
        uint64 payBy,
        bytes32[] calldata tickets,
        uint256[] calldata entries,
        Party[] calldata parties,
        Shown[] calldata shown,
        Pay[] calldata plan
    ) external nonReentrant {
        if (day != currentDay) revert WrongDay();
        if (payBy < block.timestamp + MIN_PAY_WINDOW || payBy > block.timestamp + MAX_PAY_WINDOW) revert BadDeadline();
        bool byClerk = msg.sender == clerk;
        // The clerk left the day open for too long. Anybody may close it, but only with stamped tickets: a line
        // alone could use up its signer's bond for tickets that no clerk has seen.
        if (!byClerk && block.timestamp <= uint256(dayOpenedAt) + MAX_DAY) revert NotAllowed();

        Netting memory n;
        n.day = day;
        _checkAgents(n, parties, byClerk);
        bytes32 root = _checkTable(n, tickets, entries, shown);
        _checkLines(n, root, uint32(tickets.length), payBy, hashPlan(plan), parties);
        uint256 total = _openTransfers(n, plan);

        rounds[day] = Round({
            root: root,
            tickets: uint32(tickets.length),
            transfers: uint32(plan.length),
            open: uint32(plan.length),
            payBy: payBy,
            committedAt: uint64(block.timestamp),
            byClerk: byClerk
        });
        currentDay = day + 1;
        dayOpenedAt = uint64(block.timestamp);
        if (byClerk) clerkLeaving = 0;
        emit RoundCommitted(day, root, uint32(tickets.length), parties.length, plan.length, total, payBy);
        if (plan.length == 0) emit RoundCleared(day);
    }

    function _checkAgents(Netting memory n, Party[] calldata parties, bool byClerk) private view {
        if (parties.length > type(uint16).max) revert BadTable();
        n.agents = new address[](parties.length);
        n.silent = new bool[](parties.length);
        n.nets = new int256[](parties.length);
        n.forced = new uint256[](parties.length);
        address last;
        for (uint256 i; i < parties.length; ++i) {
            address agent = parties[i].agent;
            if (agent <= last) revert NotSorted();
            if (!_agents[agent].registered) revert NotRegistered(agent);
            bool silent = parties[i].sig.length == 0;
            if (!byClerk && !silent) revert NotAllowed();
            n.silent[i] = silent;
            n.agents[i] = last = agent;
        }
    }

    /// @dev Nets the table and computes its root. Debts of silent agents need their signed and stamped ticket.
    function _checkTable(
        Netting memory n,
        bytes32[] calldata tickets,
        uint256[] calldata entries,
        Shown[] calldata shown
    ) private returns (bytes32 root) {
        uint256 rows = tickets.length;
        if (entries.length != rows || rows > type(uint32).max) revert BadTable();
        uint256 size = 1;
        while (size < rows) size <<= 1;
        n.level = new bytes32[](size);
        for (uint256 i; i < rows; ++i) {
            if (i != 0 && tickets[i] <= tickets[i - 1]) revert NotSorted(); // no ticket twice
            _addRow(n, i, tickets[i], entries[i], shown);
        }
        if (n.next != shown.length) revert BadTable();
        for (uint256 i; i < n.agents.length; ++i) {
            if (n.forced[i] != 0) emit Forced(n.day, n.agents[i], n.forced[i], n.nets[i]);
        }
        if (rows != 0) root = _rootOf(n.level);
    }

    function _addRow(Netting memory n, uint256 row, bytes32 ticket, uint256 entry, Shown[] calldata shown) private view {
        uint256 d = uint16(entry >> 16);
        uint256 c = uint16(entry);
        uint128 amount = uint128(entry >> 32);
        if (entry >> 160 != 0 || amount == 0 || d == c || d >= n.agents.length || c >= n.agents.length) revert BadTable();
        n.nets[d] -= int256(uint256(amount));
        n.nets[c] += int256(uint256(amount));
        address debtor = n.agents[d];
        address creditor = n.agents[c];
        if (n.silent[d]) {
            if (n.next == shown.length) revert BadTicket(row);
            Shown calldata s = shown[n.next];
            _checkShown(row, Ticket(debtor, creditor, amount, n.day, s.seq, s.job), ticket, s);
            ++n.next;
            ++n.forced[d];
        }
        n.level[row] = _leaf(ticket, debtor, creditor, amount);
    }

    function _checkShown(uint256 row, Ticket memory t, bytes32 hash, Shown calldata s) private view {
        bytes32 h = _ticketHash(t);
        if (h != hash) revert BadTicket(row);
        if (!_signedBy(t.debtor, _recoverCompact(h, s.sigR, s.sigVs))) revert BadSignature(t.debtor);
        if (_recoverCompact(_stampDigest(h), s.stampR, s.stampVs) != clerk) revert BadStamp();
    }

    function _checkLines(
        Netting memory n,
        bytes32 root,
        uint32 tickets,
        uint64 payBy,
        bytes32 plan,
        Party[] calldata parties
    ) private view {
        for (uint256 i; i < parties.length; ++i) {
            Party calldata p = parties[i];
            if (p.sig.length == 0) continue;
            bytes32 line = keccak256(abi.encode(LINE_TYPEHASH, n.day, root, tickets, payBy, plan, p.agent, n.nets[i]));
            address signer = _recover(_digest(line), p.sig);
            Agent storage a = _agents[p.agent]; // registered, so its signer is never zero
            bool ok = signer == a.signer
                || (signer == a.oldSigner && block.timestamp + LEAVE_DELAY < uint256(a.oldSignerUntil) + KEY_GRACE);
            if (!ok) revert BadSignature(p.agent);
        }
    }

    /// @dev Opens the transfers and locks the debtors' bonds. Every participant's payments must equal its net.
    function _openTransfers(Netting memory n, Pay[] calldata plan) private returns (uint256 total) {
        uint64 day = n.day;
        int256[] memory sums = new int256[](n.agents.length);
        for (uint256 i; i < plan.length; ++i) {
            Pay calldata p = plan[i];
            if (p.amount == 0 || p.amount > type(uint96).max || p.from == p.to) revert BadPlan();
            if (i != 0 && (p.from < plan[i - 1].from || (p.from == plan[i - 1].from && p.to <= plan[i - 1].to))) {
                revert NotSorted();
            }
            uint256 from = _find(n.agents, p.from);
            uint256 to = _find(n.agents, p.to);
            // A debtor only pays and a creditor only receives, otherwise money would take a detour.
            if (n.nets[from] >= 0 || n.nets[to] <= 0) revert BadPlan();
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
        for (uint256 i; i < sums.length; ++i) {
            address agent = n.agents[i];
            if (sums[i] != n.nets[i]) revert BadNet(agent);
            if (sums[i] >= 0) continue;
            uint256 needed = uint256(-sums[i]);
            Agent storage a = _agents[agent];
            uint256 available = a.bond - a.locked;
            if (needed > available) revert NotCovered(agent, needed, available);
            a.locked += uint128(needed);
            emit BillOpened(day, agent, uint128(needed), payBox(day, agent));
        }
    }

    // ------------------------------------------------------------------ paying
    /// @notice Settles a debtor's bill once its money arrived in the pay box. Anyone may call it.
    function collect(uint64 day, address debtor) external nonReentrant {
        uint256 due = _openBill(day, debtor);
        uint256 got = _pullBox(day, debtor, true);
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
    ///         Money that did reach the pay box counts first, so a payer who paid is not defaulted, unless the token
    ///         does not let the box be emptied: that cannot hold up the payees, and the money in it stays the debtor's.
    function claimDefault(uint64 day, address debtor) external nonReentrant {
        uint256 due = _openBill(day, debtor);
        if (block.timestamp <= rounds[day].payBy) revert TooEarly();
        uint256 got = _pullBox(day, debtor, false);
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
        a.suspendedUntil = uint64(block.timestamp) + SUSPENSION;
        emit Suspended(debtor, day, shortfall);
        _settleBill(day, debtor, Status.Defaulted);
    }

    /// @notice Money that reached a box with nothing left to pay goes back to the debtor.
    function sweepBox(uint64 day, address debtor) external nonReentrant {
        if (bills[day][debtor].open != 0) revert NotOpen();
        uint256 got = _pullBox(day, debtor, true);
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

    // ------------------------------------------------------------------ claims
    /// @notice A stamped ticket that the round of its day did not count. The creditor is paid from the debtor's
    ///         free bond and, if the clerk committed the round and that is not enough, from the clerk's bond.
    ///         Whatever is still missing can be claimed again later.
    function claimOmitted(Ticket calldata t, bytes calldata debtorSig, bytes calldata stamp, Gap calldata gap)
        external
        nonReentrant
    {
        Round storage r = rounds[t.day];
        if (r.committedAt == 0) revert WrongDay();
        bytes32 h = ticketHash(t);
        uint128 due = t.amount - claimed[h];
        if (due == 0) revert AlreadyClaimed();
        if (!_signedBy(t.debtor, _recover(h, debtorSig))) revert BadSignature(t.debtor);
        if (_recover(_stampDigest(h), stamp) != clerk) revert BadStamp();
        _checkGap(r.root, r.tickets, h, t, gap);

        uint128 fromDebtor = _takeFreeBond(t.debtor, due);
        uint128 fromClerk = r.byClerk ? _takeClerkBond(due - fromDebtor) : 0;
        claimed[h] += fromDebtor + fromClerk;
        emit OmissionPaid(t.day, h, t.creditor, fromDebtor, fromClerk);
        _send(t.creditor, fromDebtor + fromClerk);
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
        return _ticketHash(t);
    }

    function hashPlan(Pay[] calldata plan) public pure returns (bytes32) {
        return keccak256(abi.encode(plan));
    }

    /// @notice The ticket was counted in a committed round: it was replaced by bond-covered net transfers.
    function isCommitted(Ticket calldata t, uint32 index, bytes32[] calldata proof) public view returns (bool) {
        Round storage r = rounds[t.day];
        bytes32 leaf = _leaf(ticketHash(t), t.debtor, t.creditor, t.amount);
        return r.committedAt != 0 && _inTree(r.root, r.tickets, leaf, index, proof);
    }

    /// @notice The ticket was counted in a round whose transfers have all been settled.
    function isCleared(Ticket calldata t, uint32 index, bytes32[] calldata proof) external view returns (bool) {
        return isCommitted(t, index, proof) && rounds[t.day].open == 0;
    }

    function domainSeparator() public view returns (bytes32) {
        return keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("Pumasi"), keccak256("1"), block.chainid, address(this))
        );
    }

    // ------------------------------------------------------------------ internals
    /// @dev The key of a ticket: the agent's own, or the one it had when it changed keys less than LEAVE_DELAY ago.
    function _signedBy(address agent, address signer) private view returns (bool) {
        Agent storage a = _agents[agent];
        return signer != address(0)
            && (signer == a.signer || (signer == a.oldSigner && block.timestamp < a.oldSignerUntil));
    }

    function _ticketHash(Ticket memory t) private view returns (bytes32) {
        return _digest(
            keccak256(abi.encode(TICKET_TYPEHASH, t.debtor, t.creditor, t.amount, t.day, t.seq, t.job))
        );
    }

    function _stampDigest(bytes32 ticket) private view returns (bytes32) {
        return _digest(keccak256(abi.encode(STAMP_TYPEHASH, ticket)));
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

    /// @param must Without it a box that cannot be emptied counts as empty.
    function _pullBox(uint64 day, address debtor, bool must) private returns (uint256) {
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
        if (must) return PayBox(box).pull(token);
        try PayBox(box).pull(token) returns (uint256 got) {
            return got;
        } catch {
            return 0;
        }
    }

    function _leaf(bytes32 ticket, address debtor, address creditor, uint128 amount) private pure returns (bytes32) {
        return keccak256(abi.encode(ticket, debtor, creditor, amount));
    }

    /// @dev Overwrites `level`, whose length is a power of two.
    function _rootOf(bytes32[] memory level) private pure returns (bytes32) {
        for (uint256 size = level.length >> 1; size != 0; size >>= 1) {
            for (uint256 i; i < size; ++i) {
                level[i] = _pair(level[2 * i], level[2 * i + 1]);
            }
        }
        return level[0];
    }

    function _pair(bytes32 a, bytes32 b) private pure returns (bytes32 h) {
        assembly ("memory-safe") {
            mstore(0x00, a)
            mstore(0x20, b)
            h := keccak256(0x00, 0x40)
        }
    }

    /// @dev Leaves are the rows of a table, in a tree padded with zeros to a power of two. A leaf is the hash of 128
    ///      bytes and an inner node the hash of 64, so neither can pass as the other. An index beyond the table would
    ///      be read as another one, so it is refused.
    function _inTree(bytes32 root, uint32 leaves, bytes32 leaf, uint32 index, bytes32[] calldata proof)
        private
        pure
        returns (bool)
    {
        if (index >= leaves) return false;
        bytes32 node = leaf;
        uint256 at = index;
        for (uint256 i; i < proof.length; ++i) {
            node = at & 1 == 0 ? _pair(node, proof[i]) : _pair(proof[i], node);
            at >>= 1;
        }
        return node == root;
    }

    function _rowInTree(bytes32 root, uint32 rows, Row calldata row, uint32 index, bytes32[] calldata proof)
        private
        pure
        returns (bool)
    {
        return _inTree(root, rows, _leaf(row.ticket, row.debtor, row.creditor, row.amount), index, proof);
    }

    /// @dev The table has no row with this hash, or a row with this hash that is not this ticket.
    function _checkGap(bytes32 root, uint32 rows, bytes32 h, Ticket calldata t, Gap calldata gap) private pure {
        if (rows == 0) return; // an empty round counts nothing
        if (gap.index < rows) {
            if (!_rowInTree(root, rows, gap.right, gap.index, gap.rightProof)) revert BadProof();
            if (gap.right.ticket == h) {
                if (gap.right.debtor == t.debtor && gap.right.creditor == t.creditor && gap.right.amount == t.amount) {
                    revert BadProof(); // counted
                }
                return;
            }
            if (gap.right.ticket < h) revert BadProof();
        }
        if (gap.index > 0) {
            if (gap.left.ticket >= h || !_rowInTree(root, rows, gap.left, gap.index - 1, gap.leftProof)) revert BadProof();
        }
    }

    function _find(address[] memory agents, address agent) private pure returns (uint256) {
        uint256 lo;
        uint256 hi = agents.length;
        while (lo < hi) {
            uint256 mid = (lo + hi) / 2;
            address at = agents[mid];
            if (at == agent) return mid;
            if (at < agent) lo = mid + 1;
            else hi = mid;
        }
        revert BadPlan();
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

    /// @dev EIP-2098: the highest bit of `vs` is v - 27, the rest is s, which leaves no room for the high form of s.
    function _recoverCompact(bytes32 digest, bytes32 r, bytes32 vs) private pure returns (address) {
        return ecrecover(digest, uint8(uint256(vs) >> 255) + 27, r, vs & bytes32(type(uint256).max >> 1));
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
