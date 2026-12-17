# AirFlex Marketplace Contract

Soroban smart contract for on-chain listing management with integrated seller reputation tracking.

---

## Deployed Addresses

| Network | Contract ID | Explorer |
|---------|-------------|----------|
| Testnet | _not yet deployed_ | — |
| Mainnet | _not yet deployed_ | — |

**Network passphrase (Testnet):** `Test SDF Network ; September 2015`
**Network passphrase (Mainnet):** `Public Global Stellar Network ; September 2015`

To deploy to testnet, run:

```bash
export SOROBAN_DEPLOYER_SECRET="S..."
export SOROBAN_ADMIN_ADDRESS="G..."
./contracts/deploy.sh --network testnet --contract marketplace
```

> Contract IDs are tracked in [`contracts/deployments.json`](../deployments.json).

---

## Contract Functions

All functions are methods of `MarketplaceContract` and take `env: Env` as
their implicit first argument (omitted below). Fallible functions return
`Result<T, ContractError>`; the listed error codes are the `ContractError`
variants each one can return (numeric values in
[`contracts/ERROR_CODES.md`](../ERROR_CODES.md)). Every state-mutating call
except the admin-only allowlist/pause/admin functions and `emergency_withdraw`
first checks the pause flag and returns `ContractPaused` (`9`) while paused.

### Types

| Type | Definition |
|---|---|
| `AssetCategory` | enum `Airtime \| Data` |
| `ListingStatus` | enum `Active \| Sold \| Released \| Cancelled` |
| `Listing` | `{ id: u64, seller: Address, token: Address, price: i128, quantity: i128, status: ListingStatus, expires_at: u64, buyer: Option<Address> }` |
| `ListingMetadata` | `{ asset_category: AssetCategory, asset_type: Symbol, created_at: u64 }` |
| `ListingDetails` | `{ listing: Listing, metadata: ListingMetadata }` |
| `Reputation` | `{ completed_trades: u32, disputed_trades: u32, total_volume: i128 }` |

### Administration

| Function | Returns | Auth | Errors |
|---|---|---|---|
| `initialize(admin: Address)` | `Result<(), ContractError>` | `admin` | `AlreadyInitialized` (1) |
| `add_allowed_token(token: Address)` | `Result<(), ContractError>` | admin | `Unauthorized` (2) if no admin is set |
| `remove_allowed_token(token: Address)` | `Result<(), ContractError>` | admin | `Unauthorized` (2) if no admin is set |
| `pause()` | `Result<(), ContractError>` | admin | `Unauthorized` (2) |
| `unpause()` | `Result<(), ContractError>` | admin | `Unauthorized` (2) |
| `transfer_admin(new_admin: Address)` | `Result<(), ContractError>` | admin | `Unauthorized` (2) |
| `emergency_withdraw(token: Address, recipient: Address, amount: i128)` | `Result<(), ContractError>` | admin | `Unauthorized` (2), `WrongStatus` (4) if not paused, `InvalidAmount` (12) if `amount <= 0`, `TimelockNotExpired` (10) within 72 h of pausing, `InsufficientFunds` (6) |

### Listings and offers

| Function | Returns | Auth | Errors |
|---|---|---|---|
| `create_listing(seller: Address, token: Address, price: i128, asset_category: AssetCategory, asset_type: Symbol, quantity: i128, expires_at: u64)` | `Result<u64, ContractError>` (new listing ID) | `seller` | `ContractPaused` (9), `UnsupportedToken` (11), `InvalidAmount` (12) if `price` or `quantity` `<= 0`, `InvalidExpiry` (7), `ExpiryTooFar` (21), `StorageLimitExceeded` (15) past 10 active listings |
| `create_offer(seller: Address, token: Address, price: i128, asset_category: AssetCategory, asset_type: Symbol, quantity: i128, expires_at: u64)` | `Result<u64, ContractError>` (new offer ID) | `seller` | same as `create_listing` |
| `update_listing(seller: Address, listing_id: u64, new_price: i128, new_expires_at: u64)` | `Result<(), ContractError>` | `seller` | `ContractPaused` (9), `InvalidAmount` (12), `InvalidExpiry` (7), `TradeNotFound` (3), `Unauthorized` (2) if not the seller, `WrongStatus` (4) if not `Active`, `ExpiryTooFar` (21) |
| `cancel_listing(seller: Address, listing_id: u64)` | `Result<(), ContractError>` | `seller` | `ContractPaused` (9), `TradeNotFound` (3), `Unauthorized` (2), `WrongStatus` (4) |
| `close_expired_listing(listing_id: u64)` | `Result<(), ContractError>` | anyone | `ContractPaused` (9), `TradeNotFound` (3), `WrongStatus` (4), `TradeExpired` (5) if not yet expired |
| `expire_offer(seller: Address, offer_id: u64)` | `Result<(), ContractError>` | `seller` | `ContractPaused` (9), `TradeNotFound` (3), `WrongStatus` (4), `Unauthorized` (2), `TimelockNotExpired` (10) if not yet expired |

### Purchasing and settlement

| Function | Returns | Auth | Errors |
|---|---|---|---|
| `accept_offer(buyer: Address, offer_id: u64)` | `Result<(), ContractError>` | `buyer` | `ContractPaused` (9), `TradeNotFound` (3), `WrongStatus` (4), `OfferExpired` (20), `Unauthorized` (2) if buyer is the seller |
| `deposit_to_escrow(buyer: Address, listing_id: u64)` | `Result<(), ContractError>` | `buyer` | `ContractPaused` (9), `TradeNotFound` (3), `WrongStatus` (4), `TradeExpired` (5), `Unauthorized` (2) if buyer is the seller |
| `purchase_with_auth(buyer: Address, listing_id: u64, auth_nonce: u64)` | `Result<(), ContractError>` | `buyer` | `ContractPaused` (9), `InvalidNonce` (16), plus the `deposit_to_escrow` errors |
| `release_payment(listing_id: u64)` | `Result<(), ContractError>` | admin | `ContractPaused` (9), `Unauthorized` (2), `ReentrancyDetected` (18), `TradeNotFound` (3), `WrongStatus` (4) if not `Sold` |
| `cancel_and_refund(buyer: Address, listing_id: u64)` | `Result<(), ContractError>` | admin | `ContractPaused` (9), `Unauthorized` (2) (also if `buyer` is not the listing's buyer), `ReentrancyDetected` (18), `TradeNotFound` (3), `WrongStatus` (4) |
| `resolve_dispute(listing_id: u64, recipient: Address)` | `Result<(), ContractError>` | admin | `ContractPaused` (9), `Unauthorized` (2), `ReentrancyDetected` (18), `TradeNotFound` (3), `WrongStatus` (4), `NotAParty` (14) if `recipient` is neither buyer nor seller |

### Views (not blocked by pause)

| Function | Returns | Errors |
|---|---|---|
| `get_listing(listing_id: u64)` | `Result<Listing, ContractError>` — hot fields only | `TradeNotFound` (3) |
| `get_listing_details(listing_id: u64)` | `Result<ListingDetails, ContractError>` — hot + cold fields | `TradeNotFound` (3) |
| `get_listings_by_token(token: Address)` | `Vec<Listing>` — listings paid in `token`, ascending ID, at most 50 | — |
| `get_reputation(user: Address)` | `Reputation` (zeroed if none) | — |
| `get_allowed_tokens()` | `Vec<Address>` | — |
| `get_active_listing_count(seller: Address)` | `u32` | — |
| `balance(token: Address)` | `i128` — contract's balance of `token` | — |
| `listing_count()` | `u64` — total listings ever created | — |
| `get_admin()` | `Result<Address, ContractError>` | `Unauthorized` (2) if not initialized |
| `is_paused()` | `bool` | — |

### Notes

- `get_listing` returns the **hot** listing record only; `get_listing_details`
  also reads the cold `ListingMetadata` (see the storage layout below).
- `release_payment` moves a `Sold` listing to `Released` and credits the
  seller's reputation; `cancel_and_refund` refunds the buyer and increments
  `disputed_trades`.

---

## Offer Expiry (Issue #637)

Every offer carries an `expires_at` ledger timestamp.

| Rule | Error |
|---|---|
| `expires_at` must be later than the current ledger time | `InvalidExpiry` (`7`) |
| `expires_at` must be within 30 days (2,592,000 s) of the offer's creation | `ExpiryTooFar` (`21`) |
| `accept_offer` succeeds up to and including `expires_at`, never after | `OfferExpired` (`20`) |
| `expire_offer` succeeds only after `expires_at` | `TimelockNotExpired` (`10`) |

The 30-day cap applies to `create_offer`, `create_listing` and `update_listing`.
For updates it is measured from the original creation time, so an offer cannot
be kept alive by extending it repeatedly.

`deposit_to_escrow` and `purchase_with_auth` still work on every offer. They
return `TradeExpired` (`5`) from `expires_at` onward, one second earlier than
`accept_offer`.

### Reclaiming storage

`expire_offer` removes both ledger entries (`Listing` and `ListingMeta`), frees
one of the seller's 10 active-listing slots and emits
`("expired",) → (offer_id, seller, timestamp)`. Afterwards the ID returns
`TradeNotFound`.

Soroban charges storage as prepaid rent and does not hold a refundable deposit,
so no tokens are transferred. Reclaiming means the entries stop occupying the
ledger and stop accruing rent.

`close_expired_listing` remains available for anyone to close an expired offer.
It marks the offer `Cancelled` and frees the slot but keeps the record.

## Storage Layout — Hot/Cold Offer Split (Issue #641)

A listing's data is split across two persistent ledger entries so routine
reads/writes never pay for rarely-accessed descriptive fields:

| Key | Struct | Fields | Read by |
|---|---|---|---|
| `DataKey::Listing(id)` (hot) | `Listing` | `id`, `seller`, `token`, `price`, `quantity`, `status`, `expires_at`, `buyer` | Every state-mutating call and `get_listing` |
| `DataKey::ListingMeta(id)` (cold) | `ListingMetadata` | `asset_category`, `asset_type`, `created_at` | `get_listing_details`, and `update_listing` for the creation-based expiry cap |

Both entries are written at `create_offer` / `create_listing` and share the same
TTL policy (`17_280` / `17_280 * 31` ledgers — one day more than the longest
offer). Only the hot entry is touched by `accept_offer`, `deposit_to_escrow`,
`release_payment`, `cancel_and_refund`, `resolve_dispute`, and `cancel_listing`.
The cold entry is immutable after creation. Both are deleted by `expire_offer`.

Approximate per-offer footprint:
- Hot (`Listing`): 2 `Address` fields + 2 `i128` + 1 enum + 1 `u64` + 1
  `Option<Address>` — the fields every lookup during an active trade needs.
- Cold (`ListingMetadata`): 1 enum + 1 `Symbol` + 1 `u64` — write-once
  descriptive data.

Splitting these means a hot-path call (e.g. `release_payment`) never
deserializes or re-serializes the cold metadata it doesn't use, keeping its
instruction and storage-write cost bounded as more descriptive fields are
added to `ListingMetadata` in the future.

## Listing Status Lifecycle

```
Active → Sold → (release_payment)
           ↓
        Cancelled (cancel_and_refund / resolve_dispute)

Active → Cancelled (cancel_listing / close_expired_listing)
Active → deleted   (expire_offer, after expires_at)
```

---

## Build & Test

```bash
cd contracts
cargo build --release --target wasm32v1-none
cargo test --all-features
```

See [`contracts/README.md`](../readme.md) for full deployment instructions.
