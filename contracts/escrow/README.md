# AirFlex Escrow Contract

Soroban smart contract that holds buyer funds in escrow until airtime/data delivery is confirmed by the AirFlex oracle.

---

## Deployed Addresses

| Network | Contract ID | Explorer |
|---------|-------------|----------|
| Testnet | `CCBJ235OCBFZXBFSUUUT4PMG7RRCAXZXMUEB2L7CTTQ5NRSNO4P2SLNP` | [View on Stellar Expert](https://stellar.expert/explorer/testnet/contract/CCBJ235OCBFZXBFSUUUT4PMG7RRCAXZXMUEB2L7CTTQ5NRSNO4P2SLNP) |
| Mainnet | _not yet deployed_ | — |

**Network passphrase (Testnet):** `Test SDF Network ; September 2015`
**Network passphrase (Mainnet):** `Public Global Stellar Network ; September 2015`

> Contract IDs are also tracked in [`contracts/deployments.json`](../deployments.json).

---

## Contract Functions

### `initialize(admin: Address)`
Sets the admin address and seeds the trade counter. Can only be called once after deployment.

### `create_listing(seller, asset_type, amount, expires_at) → u64`
Called by the seller to register a new trade offer. Returns the listing ID.

### `deposit_to_escrow(listing_id, buyer, amount)`
Called by the buyer to lock funds in the contract. Sets trade status to `Locked`.

### `release_payment(trade_id)`
**Admin-only.** Called by the AirFlex oracle after delivery is confirmed. Transfers funds to the seller.

### `cancel_and_refund(trade_id)`
Refunds the buyer. Can be called by the buyer after the timelock expires, or by admin.

### `flag_dispute(trade_id)`
Escalates a trade to `Disputed` status for manual admin resolution. Only `Locked`
(fully filled) trades can be disputed; `PartiallyFilled` and `Open` trades return
`WrongStatus`.

**Dispute cooldown (Issue #642):** a per-trade `dispute_cooldown_seconds`
window (default `3600`, set at `initialize`) gates repeat calls — calling
`flag_dispute` again on the same trade before the cooldown elapses returns
`DISPUTE_COOLDOWN_ACTIVE` instead of silently succeeding or being spammed.
Once the cooldown has elapsed, calling it again on an already-`Disputed`
trade succeeds as a re-escalation (bumping the last-flagged timestamp and
re-emitting the dispute events) rather than erroring.

### `get_trade(trade_id) → TradeOffer`
Read-only view of a specific trade.

### `pause()` / `unpause()`
Admin-only circuit breakers to halt all state-mutating operations.

---

## Events (Issues #638, #639)

The contract publishes a canonical event for every escrow state transition,
each carrying `(escrow_id, actor, amount, timestamp)` so indexers, audit
tooling, and the backend oracle can subscribe on-chain instead of polling
`get_trade`:

| Topic | Emitted by | `actor` | `amount` |
|---|---|---|---|
| `EscrowCreated` | `create_listing` | seller | listing's total amount |
| `EscrowReleased` | `release_payment`, `release_by_timelock`, `resolve_dispute(Release)` | seller (recipient), once per released fill | the released sub-escrow's fill amount |
| `EscrowRefunded` | `cancel_and_refund`, `resolve_dispute(Refund)` | buyer (recipient), once per refunded fill | the refunded sub-escrow's fill amount |
| `EscrowDisputed` | `flag_dispute` | caller who flagged | the trade's currently-filled amount |

These are emitted in addition to (not instead of) the contract's existing
short-form topics (`created`, `locked`, `released`, `completed`, `cancelled`,
`disputed`, …), which remain unchanged for backward compatibility.

### Wire format

Each event has exactly one topic, the name above as a `Symbol`. The data is a
four-element vector, in this order:

| Index | Field | Type |
|---|---|---|
| 0 | `escrow_id` (trade ID) | `u64` |
| 1 | `actor` | `Address` |
| 2 | `amount`, in the token's smallest unit | `i128` |
| 3 | `timestamp` (ledger time, unix seconds) | `u64` |

### Consuming the events

`server/src/services/stellar.ts` provides:

- `subscribeToEscrowEvents({ onEvent })` — polls Soroban RPC `getEvents` and
  delivers each event in order, at least once. Handlers must be idempotent.
- `fetchEscrowEvents(startLedger)` — a one-shot, paginated read for backfills.

Set `ESCROW_EVENTS_ENABLED=true` to have the server subscribe at startup and
write every event to its structured log. The subscription does not change trade
status in the database, and it starts from the latest ledger after a restart;
use `fetchEscrowEvents` to cover a gap.

---

## Trade Status Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Open: create_listing
    Open --> PartiallyFilled: deposit_to_escrow (filled < total)
    Open --> Locked: deposit_to_escrow (filled == total)
    PartiallyFilled --> PartiallyFilled: deposit_to_escrow (filled < total)
    PartiallyFilled --> Locked: deposit_to_escrow (filled == total)
    Open --> Cancelled: close_expired_listing (after expiry)
    PartiallyFilled --> Completed: release_payment / release_by_timelock (all fills settled)
    Locked --> Completed: release_payment / release_by_timelock (all fills settled)
    Locked --> Disputed: flag_dispute
    Disputed --> Completed: resolve_dispute(Release)
    Disputed --> Cancelled: resolve_dispute(Refund)
    Locked --> Cancelled: cancel_and_refund (admin)
    PartiallyFilled --> Cancelled: cancel_and_refund (admin)
    Locked --> Open: cancel_and_refund (buyer, filled == 0)
    Locked --> PartiallyFilled: cancel_and_refund (buyer, 0 < filled < total)
    PartiallyFilled --> Open: cancel_and_refund (buyer, filled == 0)
    Completed --> [*]
    Cancelled --> [*]
```

## Escrow Sequence (create → fund → release / dispute / refund)

```mermaid
sequenceDiagram
    autonumber
    actor Seller
    actor Buyer
    participant Escrow as Escrow Contract
    participant Token as Token (SAC)
    participant Oracle as AirFlex Oracle (admin)

    Seller->>Escrow: create_listing(seller, asset_type, amount, expires_at)
    Escrow-->>Seller: trade_id (status: Open)
    Note over Escrow: emits created + EscrowCreated

    Buyer->>Escrow: deposit_to_escrow(trade_id, buyer, amount)
    Escrow->>Token: transfer(buyer → escrow, amount)
    Note over Escrow: status: PartiallyFilled (partial) or Locked (fully filled)<br/>emits locked

    alt Happy path: delivery confirmed
        Oracle->>Escrow: release_payment(trade_id, fill_id)
        Escrow->>Token: transfer(escrow → seller, fill amount)
        Note over Escrow: status: Completed once all fills settled<br/>emits released + EscrowReleased
    else Oracle silent: dispute window elapsed
        Seller->>Escrow: release_by_timelock(seller, trade_id, fill_id)
        Escrow->>Token: transfer(escrow → seller, fill amount)
        Note over Escrow: status: Completed<br/>emits released + EscrowReleased
    else Dispute (Locked trades only)
        Buyer->>Escrow: flag_dispute(buyer, trade_id)
        Note over Escrow: status: Disputed<br/>emits disputed + EscrowDisputed<br/>(repeat calls gated by dispute cooldown)
        alt Arbitrator releases to seller
            Oracle->>Escrow: resolve_dispute(trade_id, Release)
            Escrow->>Token: transfer(escrow → seller, unsettled fills)
            Note over Escrow: status: Completed, emits EscrowReleased
        else Arbitrator refunds buyer
            Oracle->>Escrow: resolve_dispute(trade_id, Refund)
            Escrow->>Token: transfer(escrow → buyer, unsettled fills)
            Note over Escrow: status: Cancelled, emits EscrowRefunded
        end
    else Refund (buyer after timelock, or admin anytime)
        Buyer->>Escrow: cancel_and_refund(buyer, trade_id)
        Escrow->>Token: transfer(escrow → buyer, refundable fills)
        Note over Escrow: buyer: Open / PartiallyFilled (reopened)<br/>admin: Cancelled<br/>emits cancelled + EscrowRefunded
    else Listing expires unfilled
        Seller->>Escrow: close_expired_listing(trade_id)
        Note over Escrow: Open → Cancelled (storage reclaimed)
    end
```

All state-mutating calls fail with `ContractPaused` while the admin has
called `pause()`.

---

## Build & Test

```bash
cd contracts
cargo build --release --target wasm32v1-none
cargo test --all-features
```

See [`contracts/README.md`](../readme.md) for full deployment instructions.
