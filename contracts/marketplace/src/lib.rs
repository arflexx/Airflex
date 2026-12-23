#![no_std]
#![allow(clippy::too_many_arguments)]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, Address, Env, Symbol,
    Vec,
};

mod arithmetic;

pub use arithmetic::MAX_OFFER_EXPIRY_SECS;

use arithmetic::ExpiryCheck;

// ---------------------------------------------------------------------------
// Storage keys
// ---------------------------------------------------------------------------

#[contracttype]
pub enum DataKey {
    Admin,
    ListingCounter,
    /// Lifetime count of executed trades — listings whose escrow funds a
    /// buyer locked — incremented in `lock_funds` and returned by
    /// `get_trade_count` (issue #855).
    TradeCounter,
    /// Hot storage (issue #641): fields read on every lookup — price,
    /// quantity, seller, status, buyer, expiry — kept in their own compact
    /// ledger entry so routine reads/writes don't also carry the rarely-read
    /// metadata fields below.
    Listing(u64),
    /// Cold storage (issue #641): fields read only when explicitly
    /// requested via `get_listing_details` — asset category/type metadata
    /// and the creation timestamp.
    ListingMeta(u64),
    Reputation(Address),
    Paused,
    PausedAt,
    ActiveListingCount(Address),
    /// Last authorization nonce consumed by a buyer — used by
    /// `purchase_with_auth` to make signed purchase authorizations single-use
    /// and replay-proof (Issue #512).
    BuyerNonce(Address),
    /// Reentrancy guard flag (`bool`), held in temporary storage while a
    /// settlement function runs (issue #507).
    Reentrancy,
    /// Payment tokens approved by the marketplace administrator.
    AllowedTokens,
}

pub const EMERGENCY_TIMELOCK_SECS: u64 = 72 * 60 * 60; // 72 hours = 259,200 seconds

/// Maximum number of listings returned by `get_listings_by_token` (issue #869).
pub const MAX_LISTINGS_BY_TOKEN: u32 = 50;

/// Maximum number of active listings allowed per seller to prevent storage exhaustion (Issue #505).
pub const MAX_ACTIVE_LISTINGS_PER_SELLER: u32 = 10;

/// Ledgers in one day at a 5-second close time.
const LEDGERS_PER_DAY: u32 = 17_280;

/// TTL given to an offer's storage entries at creation. One day longer than
/// `MAX_OFFER_EXPIRY_SECS`, so an offer using the whole window is not archived
/// before its last acceptable second (issue #637).
const OFFER_TTL_LEDGERS: u32 = LEDGERS_PER_DAY * 31;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

#[contracttype]
#[derive(Clone, PartialEq, Debug)]
pub enum ListingStatus {
    Active,
    Sold,
    /// Payment has been released to the seller after delivery was confirmed.
    /// Distinct from `Sold` so a completed sale can be told apart from one
    /// still awaiting release — release_payment used to leave a listing in
    /// `Sold` forever, making the two indistinguishable and leaving nothing
    /// to stop `release_payment` being called again on the same listing.
    Released,
    Cancelled,
}

#[contracttype]
#[derive(Clone, PartialEq, Debug)]
pub enum AssetCategory {
    Airtime,
    Data,
}

/// Hot listing data (issue #641) — everything `deposit_to_escrow`,
/// `release_payment`, `cancel_and_refund`, `resolve_dispute`,
/// `update_listing` and `cancel_listing` touch on every call. Kept in its
/// own compact ledger entry (`DataKey::Listing`) so routine reads/writes
/// never pay for the cold metadata fields in `ListingMeta` below.
///
/// `get_listing` returns this struct only. Use `get_listing_details` for
/// both hot and cold data together.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Listing {
    pub id: u64,
    pub seller: Address,
    pub token: Address, // payment token (e.g. USDC / NGNC)
    pub price: i128,    // price in base token units
    pub quantity: i128, // units of airtime/data being sold
    pub status: ListingStatus,
    pub expires_at: u64, // listing expiry
    /// Set by deposit_to_escrow once a buyer locks funds. Used by
    /// resolve_dispute to confirm a recipient is actually a party to the
    /// trade before funds are moved to them.
    pub buyer: Option<Address>,
}

/// Cold listing data (issue #641) — descriptive metadata read only when a
/// caller explicitly asks for it via `get_listing_details`. Stored under a
/// secondary key (`DataKey::ListingMeta`) separate from the hot `Listing`
/// entry above, so the far more frequent hot-only reads/writes never touch
/// it.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct ListingMetadata {
    pub asset_category: AssetCategory,
    pub asset_type: Symbol, // e.g. symbol_short!("MTN")
    pub created_at: u64,    // ledger timestamp
}

/// Combined view returned by `get_listing_details` — both the hot and cold
/// records for a listing.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct ListingDetails {
    pub listing: Listing,
    pub metadata: ListingMetadata,
}

/// Payload of the `admin_changed` governance event emitted by
/// `transfer_admin`. Named fields so indexers can decode it as a map
/// (`{ old_admin, new_admin }`) instead of relying on tuple position.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdminChanged {
    pub old_admin: Address,
    pub new_admin: Address,
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct Reputation {
    pub completed_trades: u32,
    pub disputed_trades: u32,
    pub total_volume: i128,
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/// Standardised contract error enum.
///
/// Discriminant values are stable — never change an existing value.
/// New variants must always be appended at the end with the next integer.
/// See `contracts/ERROR_CODES.md` for the full reference table.
#[contracterror]
#[derive(Clone, Debug, PartialEq)]
pub enum ContractError {
    AlreadyInitialized = 1,
    Unauthorized = 2,
    TradeNotFound = 3,
    WrongStatus = 4,
    TradeExpired = 5,
    InsufficientFunds = 6,
    InvalidExpiry = 7,
    AlreadyDisputed = 8,
    ContractPaused = 9,
    TimelockNotExpired = 10,
    UnsupportedToken = 11,
    InvalidAmount = 12,
    FillAlreadyProcessed = 13,
    NotAParty = 14,
    StorageLimitExceeded = 15,
    /// A replayed or out-of-order authorization nonce was supplied to
    /// `purchase_with_auth` (Issue #512).
    InvalidNonce = 16,
    /// A settlement function was re-entered while already executing
    /// (issue #507).
    ReentrancyDetected = 18,
    // 19 is deliberately unused: it is `AmountExceedsMax` in the escrow
    // contract, and off-chain decoders share one code table.
    /// `accept_offer` was called after the offer's `expires_at` (issue #637).
    OfferExpired = 20,
    /// `expires_at` is more than 30 days after the offer's creation
    /// (issue #637).
    ExpiryTooFar = 21,
    /// `cancel_listing` was called on a listing that has already been fully
    /// filled (purchased or released).
    AlreadyFilled = 22,
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

// Event topics defined with `symbol_short!` are limited to at most 9 ASCII
// characters (e.g. "cancelled" is exactly 9 chars, at the limit).
// Any topic strings approaching or exceeding 9 characters must use `Symbol::new(env, "...")`
// to avoid compile-time macro panics.
fn topic_listed() -> Symbol {
    symbol_short!("listed")
} // 6 chars
fn topic_sold() -> Symbol {
    symbol_short!("sold")
} // 4 chars
fn topic_cancelled() -> Symbol {
    symbol_short!("cancelled")
} // 9 chars (max limit for symbol_short!)
fn topic_listing_cancelled(env: &Env) -> Symbol {
    Symbol::new(env, "listing_cancelled")
} // 17 chars, so `Symbol::new` instead of `symbol_short!`
fn topic_contract() -> Symbol {
    symbol_short!("contract")
} // 8 chars
fn topic_paused() -> Symbol {
    symbol_short!("paused")
} // 6 chars
fn topic_unpaused() -> Symbol {
    symbol_short!("unpaused")
} // 8 chars
fn topic_expired() -> Symbol {
    symbol_short!("expired")
} // 7 chars
fn topic_updated() -> Symbol {
    symbol_short!("updated")
} // 7 chars
fn topic_admin() -> Symbol {
    symbol_short!("admin")
} // 5 chars
fn topic_transfer() -> Symbol {
    symbol_short!("transfer")
} // 8 chars
/// 13 chars: longer than `symbol_short!` allows, so built at runtime.
fn topic_admin_changed(env: &Env) -> Symbol {
    Symbol::new(env, "admin_changed")
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

fn require_not_paused(env: &Env) -> Result<(), ContractError> {
    let paused: bool = env
        .storage()
        .instance()
        .get(&DataKey::Paused)
        .unwrap_or(false);
    if paused {
        return Err(ContractError::ContractPaused);
    }
    Ok(())
}

fn get_admin(env: &Env) -> Result<Address, ContractError> {
    env.storage()
        .instance()
        .get(&DataKey::Admin)
        .ok_or(ContractError::Unauthorized)
}

fn allowed_tokens(env: &Env) -> Vec<Address> {
    env.storage()
        .instance()
        .get(&DataKey::AllowedTokens)
        .unwrap_or_else(|| Vec::new(env))
}

fn update_reputation(env: &Env, seller: &Address, volume: i128, disputed: bool) {
    let mut rep: Reputation = env
        .storage()
        .persistent()
        .get(&DataKey::Reputation(seller.clone()))
        .unwrap_or(Reputation {
            completed_trades: 0,
            disputed_trades: 0,
            total_volume: 0,
        });

    if disputed {
        rep.disputed_trades = arithmetic::bump_counter(rep.disputed_trades);
    } else {
        rep.completed_trades = arithmetic::bump_counter(rep.completed_trades);
        rep.total_volume = arithmetic::add_volume(rep.total_volume, volume);
    }

    env.storage()
        .persistent()
        .set(&DataKey::Reputation(seller.clone()), &rep);
    env.storage().persistent().extend_ttl(
        &DataKey::Reputation(seller.clone()),
        17_280,
        17_280 * 365,
    );
}

/// Increments the lifetime count of executed trades (issue #855).
///
/// `lock_funds` is the only place a listing transitions `Active → Sold`, so
/// every purchase entry point (`deposit_to_escrow`, `purchase_with_auth`,
/// `accept_offer`) and only those entry points bump this counter. Settlement
/// (`release_payment`, `cancel_and_refund`, `resolve_dispute`) never touches
/// it, so a trade counts exactly once however it ends.
fn increment_trade_count(env: &Env) {
    let next: u64 = env
        .storage()
        .instance()
        .get(&DataKey::TradeCounter)
        .unwrap_or(0u64)
        .checked_add(1)
        .unwrap_or_else(|| panic!("TradeCounter overflow"));
    env.storage().instance().set(&DataKey::TradeCounter, &next);
}

fn get_seller_active_listing_count(env: &Env, seller: &Address) -> u32 {
    env.storage()
        .persistent()
        .get(&DataKey::ActiveListingCount(seller.clone()))
        .unwrap_or(0u32)
}

fn increment_active_listing_count(env: &Env, seller: &Address) {
    let current = get_seller_active_listing_count(env, seller);
    let next = current.saturating_add(1);
    env.storage()
        .persistent()
        .set(&DataKey::ActiveListingCount(seller.clone()), &next);
    env.storage().persistent().extend_ttl(
        &DataKey::ActiveListingCount(seller.clone()),
        17_280,
        17_280 * 30,
    );
}

fn decrement_active_listing_count(env: &Env, seller: &Address) {
    let current = get_seller_active_listing_count(env, seller);
    let next = current.saturating_sub(1);
    if next == 0 {
        env.storage()
            .persistent()
            .remove(&DataKey::ActiveListingCount(seller.clone()));
    } else {
        env.storage()
            .persistent()
            .set(&DataKey::ActiveListingCount(seller.clone()), &next);
        env.storage().persistent().extend_ttl(
            &DataKey::ActiveListingCount(seller.clone()),
            17_280,
            17_280 * 30,
        );
    }
}

/// Maps the pure expiry check onto the contract's typed errors (issue #637).
fn require_valid_expiry(created_at: u64, now: u64, expires_at: u64) -> Result<(), ContractError> {
    match arithmetic::check_expiry(created_at, now, expires_at) {
        ExpiryCheck::Valid => Ok(()),
        ExpiryCheck::NotInFuture => Err(ContractError::InvalidExpiry),
        ExpiryCheck::TooFar => Err(ContractError::ExpiryTooFar),
    }
}

/// Core offer-creation logic shared by `create_offer` and `create_listing`.
/// Callers handle `require_not_paused` and `seller.require_auth()`.
fn create_inner(
    env: &Env,
    seller: Address,
    token: Address,
    price: i128,
    asset_category: AssetCategory,
    asset_type: Symbol,
    quantity: i128,
    expires_at: u64,
) -> Result<u64, ContractError> {
    if !allowed_tokens(env).iter().any(|allowed| allowed == token) {
        return Err(ContractError::UnsupportedToken);
    }
    if !arithmetic::is_positive_amount(price) || !arithmetic::is_positive_amount(quantity) {
        return Err(ContractError::InvalidAmount);
    }

    let now = env.ledger().timestamp();
    require_valid_expiry(now, now, expires_at)?;

    let active_count = get_seller_active_listing_count(env, &seller);
    if active_count >= MAX_ACTIVE_LISTINGS_PER_SELLER {
        return Err(ContractError::StorageLimitExceeded);
    }

    let id: u64 = env
        .storage()
        .instance()
        .get(&DataKey::ListingCounter)
        .unwrap_or(0u64)
        .checked_add(1)
        .unwrap_or_else(|| panic!("ListingCounter overflow"));
    env.storage().instance().set(&DataKey::ListingCounter, &id);

    let listing = Listing {
        id,
        seller: seller.clone(),
        token,
        price,
        quantity,
        status: ListingStatus::Active,
        expires_at,
        buyer: None,
    };
    let metadata = ListingMetadata {
        asset_category,
        asset_type: asset_type.clone(),
        created_at: now,
    };

    // Hot storage (issue #641): price/quantity/seller/status/buyer/expiry,
    // read on every lookup.
    env.storage()
        .persistent()
        .set(&DataKey::Listing(id), &listing);
    env.storage().persistent().extend_ttl(
        &DataKey::Listing(id),
        LEDGERS_PER_DAY,
        OFFER_TTL_LEDGERS,
    );

    // Cold storage (issue #641): asset category/type + creation timestamp,
    // read only via get_listing_details and update_listing.
    env.storage()
        .persistent()
        .set(&DataKey::ListingMeta(id), &metadata);
    env.storage().persistent().extend_ttl(
        &DataKey::ListingMeta(id),
        LEDGERS_PER_DAY,
        OFFER_TTL_LEDGERS,
    );

    increment_active_listing_count(env, &seller);

    env.events()
        .publish((topic_listed(), asset_type), (id, seller, price, quantity));

    Ok(id)
}

/// Loads a listing, requiring it to still be `Active`.
fn load_active_listing(env: &Env, listing_id: u64) -> Result<Listing, ContractError> {
    let listing: Listing = env
        .storage()
        .persistent()
        .get(&DataKey::Listing(listing_id))
        .ok_or(ContractError::TradeNotFound)?;

    if listing.status != ListingStatus::Active {
        return Err(ContractError::WrongStatus);
    }
    Ok(listing)
}

/// Locks the buyer's funds and performs the `Active → Sold` transition on an
/// already loaded, already expiry-checked listing.
fn lock_funds(env: &Env, buyer: &Address, mut listing: Listing) -> Result<(), ContractError> {
    if *buyer == listing.seller {
        return Err(ContractError::Unauthorized);
    }

    let token_client = token::Client::new(env, &listing.token);
    token_client.transfer(buyer, &env.current_contract_address(), &listing.price);

    listing.status = ListingStatus::Sold;
    listing.buyer = Some(buyer.clone());

    env.storage()
        .persistent()
        .set(&DataKey::Listing(listing.id), &listing);

    decrement_active_listing_count(env, &listing.seller);
    increment_trade_count(env);

    env.events()
        .publish((topic_sold(),), (listing.id, buyer.clone(), listing.price));
    Ok(())
}

/// Core escrow-locking logic shared by `deposit_to_escrow` and
/// `purchase_with_auth`. Callers handle `require_not_paused` and
/// `buyer.require_auth()` (and, for the authorized path, nonce validation)
/// before delegating here (Issue #512).
fn deposit_inner(env: &Env, buyer: &Address, listing_id: u64) -> Result<(), ContractError> {
    let listing = load_active_listing(env, listing_id)?;

    if env.ledger().timestamp() >= listing.expires_at {
        return Err(ContractError::TradeExpired);
    }

    lock_funds(env, buyer, listing)
}

// ---------------------------------------------------------------------------
// Reentrancy guard helpers (issue #507)
// ---------------------------------------------------------------------------

/// Returns `Err(ContractError::ReentrancyDetected)` if the reentrancy guard
/// flag is already set, otherwise sets it in temporary storage and returns `Ok`.
///
/// Temporary storage is zeroed at the beginning of every transaction host
/// execution, so there is no cross-transaction pollution and no need for an
/// explicit "clear on success" in the happy path — `clear_reentrancy_guard`
/// is called explicitly anyway so the guard covers both success and early
/// error returns, matching the pattern required by issue #507.
fn enter_reentrancy_guard(env: &Env) -> Result<(), ContractError> {
    let locked: bool = env
        .storage()
        .temporary()
        .get(&DataKey::Reentrancy)
        .unwrap_or(false);
    if locked {
        return Err(ContractError::ReentrancyDetected);
    }
    env.storage().temporary().set(&DataKey::Reentrancy, &true);
    Ok(())
}

/// Clears the reentrancy guard flag from temporary storage.
/// Called at the end of every guarded function regardless of success or failure.
fn clear_reentrancy_guard(env: &Env) {
    env.storage().temporary().remove(&DataKey::Reentrancy);
}

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

#[contract]
pub struct MarketplaceContract;

#[contractimpl]
impl MarketplaceContract {
    // -----------------------------------------------------------------------
    // initialize — must be called once after deployment
    // -----------------------------------------------------------------------

    /// Sets the admin address and seeds the listing counter.
    /// Returns `Err(ContractError::AlreadyInitialized)` if called more than once.
    pub fn initialize(env: Env, admin: Address) -> Result<(), ContractError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(ContractError::AlreadyInitialized);
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .set(&DataKey::ListingCounter, &0u64);
        env.storage().instance().set(&DataKey::TradeCounter, &0u64);
        env.storage()
            .instance()
            .set(&DataKey::AllowedTokens, &Vec::<Address>::new(&env));
        env.storage().instance().set(&DataKey::Paused, &false);
        env.storage().instance().extend_ttl(17_280, 17_280 * 30);
        Ok(())
    }

    /// Adds a payment token to the marketplace allowlist. Admin only.
    pub fn add_allowed_token(env: Env, token: Address) -> Result<(), ContractError> {
        let admin = get_admin(&env)?;
        admin.require_auth();
        let mut tokens = allowed_tokens(&env);
        if !tokens.iter().any(|allowed| allowed == token) {
            tokens.push_back(token);
            env.storage()
                .instance()
                .set(&DataKey::AllowedTokens, &tokens);
        }
        Ok(())
    }

    /// Removes a payment token from the marketplace allowlist. Admin only.
    pub fn remove_allowed_token(env: Env, token: Address) -> Result<(), ContractError> {
        let admin = get_admin(&env)?;
        admin.require_auth();
        let current = allowed_tokens(&env);
        let mut remaining = Vec::new(&env);
        for allowed in current.iter() {
            if allowed != token {
                remaining.push_back(allowed);
            }
        }
        env.storage()
            .instance()
            .set(&DataKey::AllowedTokens, &remaining);
        Ok(())
    }

    /// Returns the currently approved payment tokens.
    pub fn get_allowed_tokens(env: Env) -> Vec<Address> {
        allowed_tokens(&env)
    }

    // -----------------------------------------------------------------------
    // pause / unpause — admin-only circuit breakers
    // -----------------------------------------------------------------------

    /// Halts all state-mutating operations. Only callable by admin.
    /// Emits a `topics: ["contract", "paused"]` event.
    pub fn pause(env: Env) -> Result<(), ContractError> {
        let admin = get_admin(&env)?;
        admin.require_auth();

        let is_already_paused: bool = env
            .storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false);

        if !is_already_paused {
            let now = env.ledger().timestamp();
            env.storage().instance().set(&DataKey::PausedAt, &now);
        }

        env.storage().instance().set(&DataKey::Paused, &true);

        env.events().publish((topic_contract(), topic_paused()), ());
        Ok(())
    }

    /// Resumes normal operations. Only callable by admin.
    /// Emits a `topics: ["contract", "unpaused"]` event.
    pub fn unpause(env: Env) -> Result<(), ContractError> {
        let admin = get_admin(&env)?;
        admin.require_auth();

        env.storage().instance().set(&DataKey::Paused, &false);
        env.storage().instance().remove(&DataKey::PausedAt);

        env.events()
            .publish((topic_contract(), topic_unpaused()), ());
        Ok(())
    }

    /// Transfers admin ownership to a new address.
    /// Only callable by the current admin.
    ///
    /// Emits two events, in this order:
    /// - `topics: ["admin", "transfer"]`, data `(old_admin, new_admin)`:
    ///   the original tuple event, kept so existing listeners keep working.
    /// - `topics: ["admin_changed"]`, data [`AdminChanged`]
    ///   `{ old_admin, new_admin }`: the governance event indexers should
    ///   use going forward.
    pub fn transfer_admin(env: Env, new_admin: Address) -> Result<(), ContractError> {
        let admin = get_admin(&env)?;
        admin.require_auth();

        env.storage().instance().set(&DataKey::Admin, &new_admin);

        env.events().publish(
            (topic_admin(), topic_transfer()),
            (admin.clone(), new_admin.clone()),
        );
        env.events().publish(
            (topic_admin_changed(&env),),
            AdminChanged {
                old_admin: admin,
                new_admin,
            },
        );
        Ok(())
    }

    // -----------------------------------------------------------------------
    // create_listing — called by the Seller
    // -----------------------------------------------------------------------

    /// Posts a new airtime/data offer on the marketplace.
    ///
    /// Returns the new listing ID. `expires_at` is subject to the same 30-day
    /// cap as `create_offer`; both entry points create the same record.
    pub fn create_listing(
        env: Env,
        seller: Address,
        token: Address,
        price: i128,
        asset_category: AssetCategory,
        asset_type: Symbol,
        quantity: i128,
        expires_at: u64,
    ) -> Result<u64, ContractError> {
        require_not_paused(&env)?;
        seller.require_auth();

        create_inner(
            &env,
            seller,
            token,
            price,
            asset_category,
            asset_type,
            quantity,
            expires_at,
        )
    }

    // -----------------------------------------------------------------------
    // create_offer / accept_offer / expire_offer (Issue #637)
    // -----------------------------------------------------------------------

    /// Posts a new offer that must carry an expiry.
    ///
    /// `expires_at` is a ledger timestamp (seconds). Returns
    /// `Err(InvalidExpiry)` when it is not in the future and
    /// `Err(ExpiryTooFar)` when it is more than `MAX_OFFER_EXPIRY_SECS`
    /// (30 days) after creation. Returns the new offer ID.
    pub fn create_offer(
        env: Env,
        seller: Address,
        token: Address,
        price: i128,
        asset_category: AssetCategory,
        asset_type: Symbol,
        quantity: i128,
        expires_at: u64,
    ) -> Result<u64, ContractError> {
        require_not_paused(&env)?;
        seller.require_auth();

        create_inner(
            &env,
            seller,
            token,
            price,
            asset_category,
            asset_type,
            quantity,
            expires_at,
        )
    }

    /// Accepts an offer, locking `listing.price` tokens from `buyer` in the
    /// contract and marking the offer `Sold`.
    ///
    /// Returns `Err(OfferExpired)` once the ledger time exceeds `expires_at`;
    /// `expires_at` itself is the last second the offer can be accepted.
    pub fn accept_offer(env: Env, buyer: Address, offer_id: u64) -> Result<(), ContractError> {
        require_not_paused(&env)?;
        buyer.require_auth();

        let listing = load_active_listing(&env, offer_id)?;
        if arithmetic::is_offer_expired(env.ledger().timestamp(), listing.expires_at) {
            return Err(ContractError::OfferExpired);
        }

        lock_funds(&env, &buyer, listing)
    }

    /// Cancels the seller's own expired offer and reclaims its storage.
    ///
    /// Deletes both ledger entries (`Listing` and `ListingMeta`), so no further
    /// rent accrues for the offer, and frees the seller's active-listing slot.
    /// The offer ID resolves to `TradeNotFound` afterwards.
    ///
    /// Returns `Err(Unauthorized)` if `seller` does not own the offer and
    /// `Err(TimelockNotExpired)` if it has not expired yet — use
    /// `cancel_listing` to withdraw a live offer.
    pub fn expire_offer(env: Env, seller: Address, offer_id: u64) -> Result<(), ContractError> {
        require_not_paused(&env)?;
        seller.require_auth();

        let listing = load_active_listing(&env, offer_id)?;
        if listing.seller != seller {
            return Err(ContractError::Unauthorized);
        }

        let now = env.ledger().timestamp();
        if !arithmetic::is_offer_expired(now, listing.expires_at) {
            return Err(ContractError::TimelockNotExpired);
        }

        env.storage()
            .persistent()
            .remove(&DataKey::Listing(offer_id));
        env.storage()
            .persistent()
            .remove(&DataKey::ListingMeta(offer_id));

        decrement_active_listing_count(&env, &seller);

        env.events()
            .publish((topic_expired(),), (offer_id, seller, now));
        Ok(())
    }

    // -----------------------------------------------------------------------
    // deposit_to_escrow — called by the Buyer
    // -----------------------------------------------------------------------

    /// Locks buyer funds into the contract for a specific listing.
    ///
    /// Transfers `listing.price` tokens from `buyer` → contract.
    /// Sets listing status to `Sold`.
    pub fn deposit_to_escrow(
        env: Env,
        buyer: Address,
        listing_id: u64,
    ) -> Result<(), ContractError> {
        require_not_paused(&env)?;
        buyer.require_auth();
        deposit_inner(&env, &buyer, listing_id)
    }

    /// Purchase a listing using a one-time, replay-protected authorization
    /// (Issue #512).
    ///
    /// `auth_nonce` must be strictly greater than the last nonce this `buyer`
    /// has consumed. Because `buyer.require_auth()` binds the buyer's signature
    /// to this exact invocation — function name and all arguments, including
    /// `auth_nonce` — the resulting authorization is single-use. Replaying the
    /// same signed authorization, whether against this listing, a different
    /// listing, or after the listing has been cancelled, is rejected with
    /// `ContractError::InvalidNonce` before any funds move. See
    /// `THREAT_MODEL.md` → Marketplace Authorization Replay Attacks.
    pub fn purchase_with_auth(
        env: Env,
        buyer: Address,
        listing_id: u64,
        auth_nonce: u64,
    ) -> Result<(), ContractError> {
        require_not_paused(&env)?;
        buyer.require_auth();

        // Reject a replayed / out-of-order authorization before any funds move.
        let last_nonce: u64 = env
            .storage()
            .instance()
            .get(&DataKey::BuyerNonce(buyer.clone()))
            .unwrap_or(0);
        if auth_nonce <= last_nonce {
            return Err(ContractError::InvalidNonce);
        }

        // Settle the purchase first; only consume the nonce on success so a
        // transient failure (e.g. an expired listing) does not burn the buyer's
        // next valid nonce.
        deposit_inner(&env, &buyer, listing_id)?;

        env.storage()
            .instance()
            .set(&DataKey::BuyerNonce(buyer.clone()), &auth_nonce);
        Ok(())
    }

    // -----------------------------------------------------------------------
    // release_payment — called by the Backend / Oracle after delivery
    // -----------------------------------------------------------------------

    /// Releases escrowed funds to the seller once delivery is confirmed.
    /// Updates the seller's reputation on-chain.
    ///
    /// Only the admin account can call this.
    pub fn release_payment(env: Env, listing_id: u64) -> Result<(), ContractError> {
        require_not_paused(&env)?;

        let admin = get_admin(&env)?;
        admin.require_auth();

        // Reentrancy guard (issue #507)
        enter_reentrancy_guard(&env)?;

        let mut listing: Listing = env
            .storage()
            .persistent()
            .get(&DataKey::Listing(listing_id))
            .ok_or(ContractError::TradeNotFound)?;

        if listing.status != ListingStatus::Sold {
            clear_reentrancy_guard(&env);
            return Err(ContractError::WrongStatus);
        }

        let token_client = token::Client::new(&env, &listing.token);
        token_client.transfer(
            &env.current_contract_address(),
            &listing.seller,
            &listing.price,
        );

        // Previously the listing was never re-saved here, so it stayed
        // `Sold` forever — indistinguishable from a listing whose payment had
        // not yet been released, and with nothing stopping this function
        // being called again on the same listing to drain it a second time.
        listing.status = ListingStatus::Released;
        env.storage()
            .persistent()
            .set(&DataKey::Listing(listing_id), &listing);

        update_reputation(&env, &listing.seller, listing.price, false);

        clear_reentrancy_guard(&env);
        env.events()
            .publish((topic_sold(),), (listing_id, listing.seller, listing.price));
        Ok(())
    }

    // -----------------------------------------------------------------------
    // cancel_and_refund — called by Admin
    // -----------------------------------------------------------------------

    /// Returns escrowed funds to the buyer and marks the listing Cancelled.
    ///
    /// Only admin can call this directly in the marketplace contract.
    pub fn cancel_and_refund(
        env: Env,
        buyer: Address,
        listing_id: u64,
    ) -> Result<(), ContractError> {
        require_not_paused(&env)?;

        let admin = get_admin(&env)?;
        admin.require_auth();

        // Reentrancy guard (issue #507)
        enter_reentrancy_guard(&env)?;

        let mut listing: Listing = env
            .storage()
            .persistent()
            .get(&DataKey::Listing(listing_id))
            .ok_or(ContractError::TradeNotFound)?;

        if listing.status != ListingStatus::Sold {
            clear_reentrancy_guard(&env);
            return Err(ContractError::WrongStatus);
        }

        if listing.buyer.as_ref() != Some(&buyer) {
            clear_reentrancy_guard(&env);
            return Err(ContractError::Unauthorized);
        }

        let token_client = token::Client::new(&env, &listing.token);
        token_client.transfer(&env.current_contract_address(), &buyer, &listing.price);

        listing.status = ListingStatus::Cancelled;

        env.storage()
            .persistent()
            .set(&DataKey::Listing(listing_id), &listing);

        update_reputation(&env, &listing.seller, 0, true);

        clear_reentrancy_guard(&env);
        env.events()
            .publish((topic_cancelled(),), (listing_id, buyer));
        Ok(())
    }

    // -----------------------------------------------------------------------
    // resolve_dispute — called by Admin
    // -----------------------------------------------------------------------

    /// Admin resolves a disputed listing, transferring funds to the
    /// specified `recipient` (either the buyer for a refund or the seller
    /// for a release).
    pub fn resolve_dispute(
        env: Env,
        listing_id: u64,
        recipient: Address,
    ) -> Result<(), ContractError> {
        require_not_paused(&env)?;

        let admin = get_admin(&env)?;
        admin.require_auth();

        // Reentrancy guard (issue #507)
        enter_reentrancy_guard(&env)?;

        let mut listing: Listing = env
            .storage()
            .persistent()
            .get(&DataKey::Listing(listing_id))
            .ok_or(ContractError::TradeNotFound)?;

        if listing.status != ListingStatus::Sold {
            clear_reentrancy_guard(&env);
            return Err(ContractError::WrongStatus);
        }

        // `recipient` must be a known party to this specific trade — either
        // the seller (a release) or the buyer who actually deposited into
        // escrow (a refund). Without this check the admin key could move a
        // listing's escrowed funds to any arbitrary address, since nothing
        // here previously tied `recipient` back to the trade at all.
        let is_seller = recipient == listing.seller;
        let is_buyer = listing.buyer.as_ref() == Some(&recipient);
        if !is_seller && !is_buyer {
            clear_reentrancy_guard(&env);
            return Err(ContractError::NotAParty);
        }

        let token_client = token::Client::new(&env, &listing.token);
        token_client.transfer(&env.current_contract_address(), &recipient, &listing.price);

        listing.status = ListingStatus::Cancelled;

        env.storage()
            .persistent()
            .set(&DataKey::Listing(listing_id), &listing);

        // If recipient is the seller, count as completed; otherwise disputed
        update_reputation(&env, &listing.seller, listing.price, !is_seller);

        clear_reentrancy_guard(&env);
        env.events()
            .publish((topic_cancelled(),), (listing_id, recipient));
        Ok(())
    }

    // -----------------------------------------------------------------------
    // update_listing — called by the Seller (Issue #345)
    // -----------------------------------------------------------------------

    /// Updates the price and expiration timestamp of an active listing.
    ///
    /// Only the original seller can call this, and only while the listing is `Active`.
    /// The 30-day expiry cap is measured from the listing's *creation*, so
    /// repeated updates cannot keep a stale offer alive (issue #637).
    /// Emits an `updated` event.
    pub fn update_listing(
        env: Env,
        seller: Address,
        listing_id: u64,
        new_price: i128,
        new_expires_at: u64,
    ) -> Result<(), ContractError> {
        require_not_paused(&env)?;
        seller.require_auth();

        if !arithmetic::is_positive_amount(new_price) {
            return Err(ContractError::InvalidAmount);
        }

        let now = env.ledger().timestamp();
        if new_expires_at <= now {
            return Err(ContractError::InvalidExpiry);
        }

        let mut listing: Listing = env
            .storage()
            .persistent()
            .get(&DataKey::Listing(listing_id))
            .ok_or(ContractError::TradeNotFound)?;

        if listing.seller != seller {
            return Err(ContractError::Unauthorized);
        }

        if listing.status != ListingStatus::Active {
            return Err(ContractError::WrongStatus);
        }

        let metadata: ListingMetadata = env
            .storage()
            .persistent()
            .get(&DataKey::ListingMeta(listing_id))
            .ok_or(ContractError::TradeNotFound)?;
        require_valid_expiry(metadata.created_at, now, new_expires_at)?;

        listing.price = new_price;
        listing.expires_at = new_expires_at;

        env.storage()
            .persistent()
            .set(&DataKey::Listing(listing_id), &listing);

        env.events().publish(
            (topic_updated(),),
            (listing_id, seller, new_price, new_expires_at),
        );

        Ok(())
    }

    // -----------------------------------------------------------------------
    // emergency_withdraw — admin recovery for trapped funds (Issue #346)
    // -----------------------------------------------------------------------

    /// Recovers trapped funds in the event of a critical bug or settlement deadlock.
    ///
    /// Requirements:
    /// - Callable only by the admin.
    /// - Contract must be currently paused.
    /// - A 72-hour timelock must have elapsed since the contract was paused.
    /// - Emits a high-severity `emergency_withdrawal` event.
    pub fn emergency_withdraw(
        env: Env,
        token: Address,
        recipient: Address,
        amount: i128,
    ) -> Result<(), ContractError> {
        let admin = get_admin(&env)?;
        admin.require_auth();

        let is_paused: bool = env
            .storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false);

        if !is_paused {
            return Err(ContractError::WrongStatus);
        }

        if amount <= 0 {
            return Err(ContractError::InvalidAmount);
        }

        let paused_at: u64 = env
            .storage()
            .instance()
            .get(&DataKey::PausedAt)
            .unwrap_or(0);

        let now = env.ledger().timestamp();
        if now < arithmetic::deadline(paused_at, EMERGENCY_TIMELOCK_SECS) {
            return Err(ContractError::TimelockNotExpired);
        }

        let token_client = token::Client::new(&env, &token);
        let contract_balance = token_client.balance(&env.current_contract_address());
        if contract_balance < amount {
            return Err(ContractError::InsufficientFunds);
        }

        token_client.transfer(&env.current_contract_address(), &recipient, &amount);

        env.events().publish(
            (Symbol::new(&env, "emergency_withdrawal"),),
            (token, recipient, amount),
        );

        Ok(())
    }

    // -----------------------------------------------------------------------
    // View helpers  (NOT blocked by paused flag)
    // -----------------------------------------------------------------------

    /// Returns the hot listing data only (price, quantity, seller, status,
    /// buyer, expiry) — issue #641. Use `get_listing_details` for the full
    /// record including asset metadata and creation timestamp.
    pub fn get_listing(env: Env, listing_id: u64) -> Result<Listing, ContractError> {
        env.storage()
            .persistent()
            .get(&DataKey::Listing(listing_id))
            .ok_or(ContractError::TradeNotFound)
    }

    /// Returns both the hot and cold listing records (issue #641): the same
    /// data `get_listing` returns, plus asset category/type metadata and the
    /// creation timestamp from the secondary `ListingMeta` key.
    pub fn get_listing_details(env: Env, listing_id: u64) -> Result<ListingDetails, ContractError> {
        let listing: Listing = env
            .storage()
            .persistent()
            .get(&DataKey::Listing(listing_id))
            .ok_or(ContractError::TradeNotFound)?;
        let metadata: ListingMetadata = env
            .storage()
            .persistent()
            .get(&DataKey::ListingMeta(listing_id))
            .ok_or(ContractError::TradeNotFound)?;

        Ok(ListingDetails { listing, metadata })
    }

    /// Returns listings whose payment token is `token` (issue #869), in
    /// ascending listing-id order, capped at `MAX_LISTINGS_BY_TOKEN` (50)
    /// results. Listings whose storage was removed (e.g. expired offers) are
    /// skipped. Returns an empty vector when nothing matches.
    pub fn get_listings_by_token(env: Env, token: Address) -> Vec<Listing> {
        let mut out: Vec<Listing> = Vec::new(&env);
        let counter: u64 = env
            .storage()
            .instance()
            .get(&DataKey::ListingCounter)
            .unwrap_or(0u64);
        let storage = env.storage().persistent();
        let mut id: u64 = 1;
        while id <= counter && out.len() < MAX_LISTINGS_BY_TOKEN {
            if let Some(listing) = storage.get::<DataKey, Listing>(&DataKey::Listing(id)) {
                if listing.token == token {
                    out.push_back(listing);
                }
            }
            id = match id.checked_add(1) {
                Some(next) => next,
                None => break,
            };
        }
        out
    }

    /// Returns the reputation record for a given address.
    pub fn get_reputation(env: Env, user: Address) -> Reputation {
        env.storage()
            .persistent()
            .get(&DataKey::Reputation(user))
            .unwrap_or(Reputation {
                completed_trades: 0,
                disputed_trades: 0,
                total_volume: 0,
            })
    }

    /// Returns the balance of a token held by this contract.
    pub fn balance(env: Env, token: Address) -> i128 {
        let token_client = token::Client::new(&env, &token);
        token_client.balance(&env.current_contract_address())
    }

    /// Returns the current listing counter (total listings ever created).
    pub fn listing_count(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::ListingCounter)
            .unwrap_or(0u64)
    }

    /// Returns the total number of executed trades — listings whose escrow
    /// funds a buyer locked via `deposit_to_escrow`, `purchase_with_auth` or
    /// `accept_offer` (issue #855). Each listing counts exactly once,
    /// regardless of how it is later settled (`release_payment`,
    /// `cancel_and_refund`, `resolve_dispute`). Unpurchased, cancelled and
    /// expired listings are not counted; use `listing_count` for the total
    /// number of listings ever created.
    pub fn get_trade_count(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::TradeCounter)
            .unwrap_or(0u64)
    }

    /// Returns the admin address.
    pub fn get_admin(env: Env) -> Result<Address, ContractError> {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(ContractError::Unauthorized)
    }

    /// Returns whether the contract is currently paused.
    pub fn is_paused(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    // -----------------------------------------------------------------------
    // cancel_listing — called by the Seller or Admin (Issues #505, #873)
    // -----------------------------------------------------------------------

    /// Cancels an open listing before it is filled, decrementing the seller's
    /// active count.
    ///
    /// - `caller` must be the listing's seller or the contract admin
    ///   (`Unauthorized` otherwise).
    /// - Returns `AlreadyFilled` if the listing has been purchased
    ///   (`Sold`) or settled (`Released`), and `WrongStatus` if it is already
    ///   `Cancelled`.
    /// - Emits `listing_cancelled` with `(listing_id, caller)`, alongside the
    ///   legacy `cancelled` topic kept for backward compatibility.
    pub fn cancel_listing(env: Env, caller: Address, listing_id: u64) -> Result<(), ContractError> {
        require_not_paused(&env)?;
        caller.require_auth();

        let mut listing: Listing = env
            .storage()
            .persistent()
            .get(&DataKey::Listing(listing_id))
            .ok_or(ContractError::TradeNotFound)?;

        let admin = get_admin(&env)?;
        if listing.seller != caller && caller != admin {
            return Err(ContractError::Unauthorized);
        }

        match listing.status {
            ListingStatus::Active => {}
            ListingStatus::Sold | ListingStatus::Released => {
                return Err(ContractError::AlreadyFilled)
            }
            ListingStatus::Cancelled => return Err(ContractError::WrongStatus),
        }

        listing.status = ListingStatus::Cancelled;
        env.storage()
            .persistent()
            .set(&DataKey::Listing(listing_id), &listing);

        decrement_active_listing_count(&env, &listing.seller);

        env.events()
            .publish((topic_cancelled(),), (listing_id, caller.clone()));
        env.events()
            .publish((topic_listing_cancelled(&env),), (listing_id, caller));
        Ok(())
    }

    // -----------------------------------------------------------------------
    // close_expired_listing — callable once expired (Issue #505)
    // -----------------------------------------------------------------------

    /// Closes an active listing that has passed its expiration timestamp, reclaiming active capacity.
    pub fn close_expired_listing(env: Env, listing_id: u64) -> Result<(), ContractError> {
        require_not_paused(&env)?;

        let mut listing: Listing = env
            .storage()
            .persistent()
            .get(&DataKey::Listing(listing_id))
            .ok_or(ContractError::TradeNotFound)?;

        if listing.status != ListingStatus::Active {
            return Err(ContractError::WrongStatus);
        }

        let now = env.ledger().timestamp();
        if now < listing.expires_at {
            return Err(ContractError::TradeExpired);
        }

        listing.status = ListingStatus::Cancelled;
        env.storage()
            .persistent()
            .set(&DataKey::Listing(listing_id), &listing);

        decrement_active_listing_count(&env, &listing.seller);

        env.events().publish((topic_cancelled(),), (listing_id,));
        Ok(())
    }

    /// Returns the active listing count currently held by a seller.
    pub fn get_active_listing_count(env: Env, seller: Address) -> u32 {
        get_seller_active_listing_count(&env, &seller)
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{
        testutils::{Address as _, Ledger},
        token::{Client as TokenClient, StellarAssetClient},
        Address, Env,
    };

    fn setup() -> (
        Env,
        MarketplaceContractClient<'static>,
        Address, // admin
        Address, // seller
        Address, // buyer
        Address, // token
    ) {
        let env = Env::default();
        env.mock_all_auths();

        let contract_id = env.register(MarketplaceContract, ());
        let client = MarketplaceContractClient::new(&env, &contract_id);

        let admin = Address::generate(&env);
        let seller = Address::generate(&env);
        let buyer = Address::generate(&env);

        let token_admin = Address::generate(&env);
        let token_id = env.register_stellar_asset_contract_v2(token_admin.clone());
        let token_address = token_id.address();
        let sac = StellarAssetClient::new(&env, &token_address);

        // Mint tokens to buyer
        sac.mint(&buyer, &100_000_000_000i128);

        client.initialize(&admin);
        client.add_allowed_token(&token_address);

        (env, client, admin, seller, buyer, token_address)
    }

    // -----------------------------------------------------------------------
    // Core functional tests
    // -----------------------------------------------------------------------

    #[test]
    fn test_create_listing() {
        let (env, client, _admin, seller, _buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let listing_id = client.create_listing(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("MTN"),
            &1000i128,
            &(1_000_000 + 86_400),
        );

        assert_eq!(listing_id, 1);
        let listing = client.get_listing(&listing_id);
        assert_eq!(listing.status, ListingStatus::Active);
        assert_eq!(listing.seller, seller);
    }

    #[test]
    fn test_create_listing_rejects_disallowed_token() {
        let (env, client, _admin, seller, _buyer, _token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);
        let token_admin = Address::generate(&env);
        let disallowed = env
            .register_stellar_asset_contract_v2(token_admin)
            .address();

        let result = client.try_create_listing(
            &seller,
            &disallowed,
            &500_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("MTN"),
            &1000i128,
            &(1_000_000 + 86_400),
        );
        assert_eq!(result, Err(Ok(ContractError::UnsupportedToken)));
    }

    #[test]
    fn test_admin_can_remove_and_readd_allowed_token() {
        let (env, client, _admin, seller, _buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);
        client.remove_allowed_token(&token);
        assert!(client.get_allowed_tokens().is_empty());
        assert!(client
            .try_create_listing(
                &seller,
                &token,
                &1_000,
                &AssetCategory::Data,
                &symbol_short!("MTN"),
                &1,
                &(1_000_000 + 86_400),
            )
            .is_err());
        client.add_allowed_token(&token);
        assert_eq!(client.get_allowed_tokens().len(), 1);
    }

    #[test]
    fn test_deposit_to_escrow() {
        let (env, client, _admin, seller, buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let listing_id = client.create_listing(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Data,
            &symbol_short!("AIRTEL"),
            &500i128,
            &(1_000_000 + 86_400),
        );

        client.deposit_to_escrow(&buyer, &listing_id);

        let listing = client.get_listing(&listing_id);
        assert_eq!(listing.status, ListingStatus::Sold);
    }

    #[test]
    fn test_release_payment_updates_reputation() {
        let (env, client, _admin, seller, buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let listing_id = client.create_listing(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("GLO"),
            &200i128,
            &(1_000_000 + 86_400),
        );

        client.deposit_to_escrow(&buyer, &listing_id);
        client.release_payment(&listing_id);

        let rep = client.get_reputation(&seller);
        assert_eq!(rep.completed_trades, 1);
        assert_eq!(rep.total_volume, 500_0000000i128);

        let token_client = TokenClient::new(&env, &token);
        assert_eq!(token_client.balance(&seller), 500_0000000i128);
    }

    // -----------------------------------------------------------------------
    // get_trade_count (issue #855)
    // -----------------------------------------------------------------------

    #[test]
    fn test_get_trade_count_starts_at_zero() {
        let (_env, client, _admin, _seller, _buyer, _token) = setup();
        assert_eq!(client.get_trade_count(), 0);
    }

    #[test]
    fn test_get_trade_count_counts_each_purchase_once() {
        let (env, client, _admin, seller, buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let listing_id = client.create_listing(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("MTN"),
            &1000i128,
            &(1_000_000 + 86_400),
        );
        assert_eq!(client.get_trade_count(), 0);

        client.deposit_to_escrow(&buyer, &listing_id);
        assert_eq!(client.get_trade_count(), 1);

        // Settling the trade must not count it a second time.
        client.release_payment(&listing_id);
        assert_eq!(client.get_trade_count(), 1);
    }

    #[test]
    fn test_get_trade_count_covers_all_purchase_entry_points() {
        let (env, client, _admin, seller, buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let make_listing = |client: &MarketplaceContractClient<'_>| {
            client.create_listing(
                &seller,
                &token,
                &500_0000000i128,
                &AssetCategory::Data,
                &symbol_short!("GLO"),
                &100i128,
                &(1_000_000 + 86_400),
            )
        };
        let a = make_listing(&client);
        let b = make_listing(&client);
        let c = make_listing(&client);
        assert_eq!(client.get_trade_count(), 0);

        client.deposit_to_escrow(&buyer, &a);
        client.accept_offer(&buyer, &b);
        client.purchase_with_auth(&buyer, &c, &1u64);

        assert_eq!(client.get_trade_count(), 3);
    }

    #[test]
    fn test_get_trade_count_ignores_unsold_listings() {
        let (env, client, _admin, seller, _buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let _active_id = client.create_listing(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("MTN"),
            &1000i128,
            &(1_000_000 + 86_400),
        );
        let cancelled_id = client.create_listing(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Data,
            &symbol_short!("AIRTEL"),
            &500i128,
            &(1_000_000 + 86_400),
        );

        // Creating and cancelling listings never executes a trade, and a
        // listing that merely sits active does not either.
        client.cancel_listing(&seller, &cancelled_id);
        assert_eq!(client.get_trade_count(), 0);
    }

    // -----------------------------------------------------------------------
    // Pausability tests
    // -----------------------------------------------------------------------

    #[test]
    fn test_pause_and_unpause() {
        let (_env, client, _admin, _seller, _buyer, _token) = setup();

        assert!(!client.is_paused());

        client.pause();
        assert!(client.is_paused());

        client.unpause();
        assert!(!client.is_paused());
    }

    #[test]
    fn test_create_listing_blocked_when_paused() {
        let (env, client, _admin, seller, _buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        client.pause();

        let result = client.try_create_listing(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("MTN"),
            &1000i128,
            &(1_000_000 + 86_400),
        );
        assert_eq!(result, Err(Ok(ContractError::ContractPaused)));
    }

    #[test]
    fn test_deposit_to_escrow_blocked_when_paused() {
        let (env, client, _admin, seller, buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let listing_id = client.create_listing(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Data,
            &symbol_short!("9MOBILE"),
            &300i128,
            &(1_000_000 + 86_400),
        );

        client.pause();

        let result = client.try_deposit_to_escrow(&buyer, &listing_id);
        assert_eq!(result, Err(Ok(ContractError::ContractPaused)));
    }

    #[test]
    fn test_release_payment_blocked_when_paused() {
        let (env, client, _admin, seller, buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let listing_id = client.create_listing(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("MTN"),
            &1000i128,
            &(1_000_000 + 86_400),
        );

        client.deposit_to_escrow(&buyer, &listing_id);
        client.pause();

        let result = client.try_release_payment(&listing_id);
        assert_eq!(result, Err(Ok(ContractError::ContractPaused)));
    }

    #[test]
    fn test_cancel_and_refund_blocked_when_paused() {
        let (env, client, _admin, seller, buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let listing_id = client.create_listing(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Data,
            &symbol_short!("AIRTEL"),
            &500i128,
            &(1_000_000 + 86_400),
        );

        client.deposit_to_escrow(&buyer, &listing_id);
        client.pause();

        let result = client.try_cancel_and_refund(&buyer, &listing_id);
        assert_eq!(result, Err(Ok(ContractError::ContractPaused)));
    }

    #[test]
    fn test_resolve_dispute_blocked_when_paused() {
        let (env, client, _admin, seller, buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let listing_id = client.create_listing(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("MTN"),
            &1000i128,
            &(1_000_000 + 86_400),
        );

        client.deposit_to_escrow(&buyer, &listing_id);
        client.pause();

        let result = client.try_resolve_dispute(&listing_id, &buyer);
        assert_eq!(result, Err(Ok(ContractError::ContractPaused)));
    }

    #[test]
    fn test_read_only_views_not_blocked_when_paused() {
        let (env, client, _admin, seller, buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let listing_id = client.create_listing(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("MTN"),
            &1000i128,
            &(1_000_000 + 86_400),
        );

        client.deposit_to_escrow(&buyer, &listing_id);
        client.release_payment(&listing_id);

        client.pause();

        let listing = client.get_listing(&listing_id);
        assert_eq!(listing.id, listing_id);

        let rep = client.get_reputation(&seller);
        assert_eq!(rep.completed_trades, 1);

        let bal = client.balance(&token);
        assert_eq!(bal, 0i128);

        let count = client.listing_count();
        assert_eq!(count, 1);

        let trades = client.get_trade_count();
        assert_eq!(trades, 1);

        let admin_addr = client.get_admin();
        assert!(!admin_addr.to_string().is_empty());

        assert!(client.is_paused());
    }

    #[test]
    fn test_operations_resume_after_unpause() {
        let (env, client, _admin, seller, buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        client.pause();
        client.unpause();

        let listing_id = client.create_listing(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Data,
            &symbol_short!("GLO"),
            &1000i128,
            &(1_000_000 + 86_400),
        );

        client.deposit_to_escrow(&buyer, &listing_id);

        let listing = client.get_listing(&listing_id);
        assert_eq!(listing.status, ListingStatus::Sold);
    }

    // -----------------------------------------------------------------------
    // Error variant tests — assert typed ContractError is returned
    // -----------------------------------------------------------------------

    #[test]
    fn test_err_already_initialized() {
        let (_env, client, admin, _seller, _buyer, _token) = setup();
        // setup() already initialised — call again
        let result = client.try_initialize(&admin);
        assert_eq!(result, Err(Ok(ContractError::AlreadyInitialized)));
    }

    #[test]
    fn test_err_unauthorized_uninitialised_pause() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register(MarketplaceContract, ());
        let client = MarketplaceContractClient::new(&env, &contract_id);
        // Contract not initialised — pause should fail with Unauthorized
        let result = client.try_pause();
        assert_eq!(result, Err(Ok(ContractError::Unauthorized)));
    }

    #[test]
    fn test_err_trade_not_found() {
        let (_env, client, _admin, _seller, _buyer, _token) = setup();
        let result = client.try_get_listing(&999u64);
        assert_eq!(result, Err(Ok(ContractError::TradeNotFound)));
    }

    #[test]
    fn test_err_invalid_amount_zero_price() {
        let (env, client, _admin, seller, _buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);
        let result = client.try_create_listing(
            &seller,
            &token,
            &0i128,
            &AssetCategory::Airtime,
            &symbol_short!("MTN"),
            &1000i128,
            &(1_000_000 + 86_400),
        );
        assert_eq!(result, Err(Ok(ContractError::InvalidAmount)));
    }

    #[test]
    fn test_err_invalid_amount_zero_quantity() {
        let (env, client, _admin, seller, _buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);
        let result = client.try_create_listing(
            &seller,
            &token,
            &100_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("MTN"),
            &0i128,
            &(1_000_000 + 86_400),
        );
        assert_eq!(result, Err(Ok(ContractError::InvalidAmount)));
    }

    #[test]
    fn test_err_invalid_expiry() {
        let (env, client, _admin, seller, _buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);
        let result = client.try_create_listing(
            &seller,
            &token,
            &100_0000000i128,
            &AssetCategory::Data,
            &symbol_short!("AIRTEL"),
            &500i128,
            &999_999u64,
        );
        assert_eq!(result, Err(Ok(ContractError::InvalidExpiry)));
    }

    #[test]
    fn test_err_wrong_status_deposit_on_sold_listing() {
        let (env, client, _admin, seller, buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let listing_id = client.create_listing(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("MTN"),
            &1000i128,
            &(1_000_000 + 86_400),
        );
        client.deposit_to_escrow(&buyer, &listing_id);
        // Listing is now Sold — deposit again should fail
        let buyer2 = Address::generate(&env);
        let sac = StellarAssetClient::new(&env, &token);
        sac.mint(&buyer2, &500_0000000i128);
        let result = client.try_deposit_to_escrow(&buyer2, &listing_id);
        assert_eq!(result, Err(Ok(ContractError::WrongStatus)));
    }

    #[test]
    fn test_err_trade_expired() {
        let (env, client, _admin, seller, buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let listing_id = client.create_listing(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Data,
            &symbol_short!("GLO"),
            &200i128,
            &(1_000_000 + 86_400),
        );
        // Advance past expiry
        env.ledger().with_mut(|l| l.timestamp = 1_000_000 + 86_401);

        let result = client.try_deposit_to_escrow(&buyer, &listing_id);
        assert_eq!(result, Err(Ok(ContractError::TradeExpired)));
    }

    #[test]
    fn test_err_unauthorized_seller_buys_own_listing() {
        let (env, client, _admin, seller, _buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let listing_id = client.create_listing(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("MTN"),
            &1000i128,
            &(1_000_000 + 86_400),
        );
        let result = client.try_deposit_to_escrow(&seller, &listing_id);
        assert_eq!(result, Err(Ok(ContractError::Unauthorized)));
    }

    #[test]
    fn test_err_wrong_status_release_on_active_listing() {
        let (env, client, _admin, seller, _buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let listing_id = client.create_listing(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("MTN"),
            &1000i128,
            &(1_000_000 + 86_400),
        );
        // No deposit — still Active
        let result = client.try_release_payment(&listing_id);
        assert_eq!(result, Err(Ok(ContractError::WrongStatus)));
    }

    #[test]
    fn test_err_wrong_status_cancel_on_active_listing() {
        let (env, client, _admin, seller, buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let listing_id = client.create_listing(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Data,
            &symbol_short!("AIRTEL"),
            &500i128,
            &(1_000_000 + 86_400),
        );
        // Listing is Active, not Sold
        let result = client.try_cancel_and_refund(&buyer, &listing_id);
        assert_eq!(result, Err(Ok(ContractError::WrongStatus)));
    }

    #[test]
    fn test_event_topic_lengths_and_long_topic_handling() {
        let env = Env::default();

        // Compile-time & runtime verification that symbol_short! topics stay within <= 9 chars
        const SHORT_TOPICS: &[&str] = &[
            "listed",
            "sold",
            "cancelled",
            "contract",
            "paused",
            "unpaused",
            "admin",
            "transfer",
        ];

        for topic in SHORT_TOPICS {
            assert!(
                topic.len() <= 9,
                "symbol_short! topic '{topic}' exceeds 9 characters"
            );
        }

        // Test topic functions
        let _ = topic_listed();
        let _ = topic_sold();
        let _ = topic_cancelled();
        let _ = topic_contract();
        let _ = topic_paused();
        let _ = topic_unpaused();
        let _ = topic_admin();
        let _ = topic_transfer();

        // Verify that longer/new topics (> 9 chars, e.g. "emergency_withdrawal") work with Symbol::new(&env, ...)
        let long_topic = Symbol::new(&env, "emergency_withdrawal");
        assert_eq!(long_topic, Symbol::new(&env, "emergency_withdrawal"));
    }

    // -----------------------------------------------------------------------
    // update_listing tests (Issue #345)
    // -----------------------------------------------------------------------

    #[test]
    fn test_update_listing_authorized() {
        let (env, client, _admin, seller, _buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let listing_id = client.create_listing(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("MTN"),
            &1000i128,
            &(1_000_000 + 86_400),
        );

        let new_price = 600_0000000i128;
        let new_expires_at = 1_000_000 + 172_800;

        client.update_listing(&seller, &listing_id, &new_price, &new_expires_at);

        let updated = client.get_listing(&listing_id);
        assert_eq!(updated.price, new_price);
        assert_eq!(updated.expires_at, new_expires_at);
        assert_eq!(updated.status, ListingStatus::Active);
    }

    #[test]
    fn test_update_listing_unauthorized() {
        let (env, client, _admin, seller, buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let listing_id = client.create_listing(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("MTN"),
            &1000i128,
            &(1_000_000 + 86_400),
        );

        let result = client.try_update_listing(
            &buyer,
            &listing_id,
            &600_0000000i128,
            &(1_000_000 + 100_000),
        );
        assert_eq!(result, Err(Ok(ContractError::Unauthorized)));
    }

    #[test]
    fn test_update_listing_non_active_fails() {
        let (env, client, _admin, seller, buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let listing_id = client.create_listing(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("MTN"),
            &1000i128,
            &(1_000_000 + 86_400),
        );

        // Buyer deposits, making listing Sold
        client.deposit_to_escrow(&buyer, &listing_id);

        let result = client.try_update_listing(
            &seller,
            &listing_id,
            &600_0000000i128,
            &(1_000_000 + 100_000),
        );
        assert_eq!(result, Err(Ok(ContractError::WrongStatus)));
    }

    // -----------------------------------------------------------------------
    // emergency_withdraw tests (Issue #346)
    // -----------------------------------------------------------------------

    #[test]
    fn test_emergency_withdraw_success_after_timelock() {
        let (env, client, _admin, _seller, buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let sac = StellarAssetClient::new(&env, &token);
        let contract_addr = client.address.clone();
        sac.mint(&contract_addr, &10_000_000_000i128);

        // Must be paused
        client.pause();

        // Advance ledger time past 72 hours
        env.ledger()
            .with_mut(|l| l.timestamp = 1_000_000 + EMERGENCY_TIMELOCK_SECS + 1);

        let recipient = buyer.clone();
        let token_client = TokenClient::new(&env, &token);
        let initial_balance = token_client.balance(&recipient);

        client.emergency_withdraw(&token, &recipient, &500_0000000i128);

        assert_eq!(
            token_client.balance(&recipient),
            initial_balance + 500_0000000i128
        );
    }

    #[test]
    fn test_emergency_withdraw_fails_before_timelock() {
        let (env, client, _admin, _seller, buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let sac = StellarAssetClient::new(&env, &token);
        sac.mint(&client.address, &10_000_000_000i128);

        client.pause();

        // Only 1 hour passed
        env.ledger().with_mut(|l| l.timestamp = 1_000_000 + 3600);

        let result = client.try_emergency_withdraw(&token, &buyer, &500_0000000i128);
        assert_eq!(result, Err(Ok(ContractError::TimelockNotExpired)));
    }

    #[test]
    fn test_emergency_withdraw_fails_when_not_paused() {
        let (env, client, _admin, _seller, buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let sac = StellarAssetClient::new(&env, &token);
        sac.mint(&client.address, &10_000_000_000i128);

        // Not paused
        let result = client.try_emergency_withdraw(&token, &buyer, &500_0000000i128);
        assert_eq!(result, Err(Ok(ContractError::WrongStatus)));
    }

    #[test]
    fn test_cancel_and_refund_wrong_buyer_rejected() {
        let (env, client, _admin, seller, buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let listing_id = client.create_listing(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Data,
            &symbol_short!("AIRTEL"),
            &500i128,
            &(1_000_000 + 86_400),
        );

        client.deposit_to_escrow(&buyer, &listing_id);

        let wrong_buyer = Address::generate(&env);
        let result = client.try_cancel_and_refund(&wrong_buyer, &listing_id);
        assert_eq!(result, Err(Ok(ContractError::Unauthorized)));

        // Correct buyer succeeds
        let success = client.try_cancel_and_refund(&buyer, &listing_id);
        assert!(success.is_ok());
    }

    #[test]
    fn test_transfer_admin_authorized_and_functional() {
        let (env, client, admin, _seller, _buyer, _token) = setup();
        assert_eq!(client.get_admin(), admin);

        let new_admin = Address::generate(&env);
        client.transfer_admin(&new_admin);
        assert_eq!(client.get_admin(), new_admin);

        // Verify new admin can perform admin-only operation (pause)
        client.pause();
        assert!(client.is_paused());
    }

    #[test]
    fn test_transfer_admin_emits_admin_changed_event() {
        use soroban_sdk::{testutils::Events, IntoVal, TryIntoVal, Val};

        let (env, client, admin, _seller, _buyer, _token) = setup();
        let new_admin = Address::generate(&env);
        client.transfer_admin(&new_admin);

        let events = env.events().all();
        let (contract, topics, data) = events.last().unwrap();
        assert_eq!(contract, client.address);
        let expected_topics: soroban_sdk::Vec<Val> =
            (Symbol::new(&env, "admin_changed"),).into_val(&env);
        assert_eq!(topics, expected_topics);

        let payload: AdminChanged = data.try_into_val(&env).unwrap();
        assert_eq!(
            payload,
            AdminChanged {
                old_admin: admin.clone(),
                new_admin: new_admin.clone(),
            }
        );

        // The legacy tuple event is still emitted, immediately before.
        let (_, legacy_topics, legacy_data) = events.get(events.len() - 2).unwrap();
        let expected_legacy: soroban_sdk::Vec<Val> =
            (symbol_short!("admin"), symbol_short!("transfer")).into_val(&env);
        assert_eq!(legacy_topics, expected_legacy);
        let legacy: (Address, Address) = legacy_data.try_into_val(&env).unwrap();
        assert_eq!(legacy, (admin, new_admin));
    }

    #[test]
    fn test_admin_changed_event_tracks_each_rotation() {
        use soroban_sdk::{testutils::Events, TryIntoVal};

        let (env, client, _admin, _seller, _buyer, _token) = setup();
        let second = Address::generate(&env);
        let third = Address::generate(&env);

        client.transfer_admin(&second);
        client.transfer_admin(&third);

        // Each rotation reports the admin it replaced, so an indexer can
        // rebuild the full chain admin -> second -> third.
        let (_, _, data) = env.events().all().last().unwrap();
        let payload: AdminChanged = data.try_into_val(&env).unwrap();
        assert_eq!(payload.old_admin, second);
        assert_eq!(payload.new_admin, third);
        assert_eq!(client.get_admin(), third);
    }

    #[test]
    fn test_failed_transfer_admin_emits_no_event() {
        use soroban_sdk::{testutils::Events, IntoVal, Val};

        let (env, client, admin, _seller, _buyer, _token) = setup();
        env.set_auths(&[]);
        let result = client.try_transfer_admin(&Address::generate(&env));
        assert!(result.is_err());

        let admin_changed: soroban_sdk::Vec<Val> =
            (Symbol::new(&env, "admin_changed"),).into_val(&env);
        assert!(!env
            .events()
            .all()
            .iter()
            .any(|(_, topics, _)| topics == admin_changed));
        assert_eq!(client.get_admin(), admin);
    }

    #[test]
    #[should_panic(expected = "HostError: Error(Auth, InvalidAction)")]
    fn test_err_transfer_admin_unauthorized() {
        let (env, client, _admin, _seller, _buyer, _token) = setup();
        let new_admin = Address::generate(&env);

        env.set_auths(&[]);
        client.transfer_admin(&new_admin);
    }

    // -----------------------------------------------------------------------
    // Storage limits guard tests (Issue #505)
    // -----------------------------------------------------------------------

    #[test]
    fn test_active_listing_cap_enforced() {
        let (env, client, _admin, seller, _buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        // Seller creates up to MAX_ACTIVE_LISTINGS_PER_SELLER (10) listings successfully
        for _ in 0..MAX_ACTIVE_LISTINGS_PER_SELLER {
            client.create_listing(
                &seller,
                &token,
                &100_0000000i128,
                &AssetCategory::Airtime,
                &symbol_short!("MTN"),
                &100i128,
                &(1_000_000 + 86_400),
            );
        }

        assert_eq!(
            client.get_active_listing_count(&seller),
            MAX_ACTIVE_LISTINGS_PER_SELLER
        );

        // 11th listing creation must be rejected with StorageLimitExceeded
        let result = client.try_create_listing(
            &seller,
            &token,
            &100_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("MTN"),
            &100i128,
            &(1_000_000 + 86_400),
        );
        assert_eq!(result, Err(Ok(ContractError::StorageLimitExceeded)));
    }

    #[test]
    fn test_active_listing_count_decrements_on_cancel_and_allows_recreation() {
        let (env, client, _admin, seller, _buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let mut last_id = 0u64;
        for _ in 0..MAX_ACTIVE_LISTINGS_PER_SELLER {
            last_id = client.create_listing(
                &seller,
                &token,
                &100_0000000i128,
                &AssetCategory::Airtime,
                &symbol_short!("MTN"),
                &100i128,
                &(1_000_000 + 86_400),
            );
        }
        assert_eq!(
            client.get_active_listing_count(&seller),
            MAX_ACTIVE_LISTINGS_PER_SELLER
        );

        // Cancel one listing
        client.cancel_listing(&seller, &last_id);
        assert_eq!(
            client.get_active_listing_count(&seller),
            MAX_ACTIVE_LISTINGS_PER_SELLER - 1
        );

        let listing = client.get_listing(&last_id);
        assert_eq!(listing.status, ListingStatus::Cancelled);

        // New listing can now be created successfully
        let new_id = client.create_listing(
            &seller,
            &token,
            &100_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("MTN"),
            &100i128,
            &(1_000_000 + 86_400),
        );
        assert!(new_id > last_id);
        assert_eq!(
            client.get_active_listing_count(&seller),
            MAX_ACTIVE_LISTINGS_PER_SELLER
        );
    }

    #[test]
    fn test_active_listing_count_decrements_on_deposit_to_escrow() {
        let (env, client, _admin, seller, buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let mut first_id = 0u64;
        for i in 0..MAX_ACTIVE_LISTINGS_PER_SELLER {
            let id = client.create_listing(
                &seller,
                &token,
                &100_0000000i128,
                &AssetCategory::Data,
                &symbol_short!("GLO"),
                &50i128,
                &(1_000_000 + 86_400),
            );
            if i == 0 {
                first_id = id;
            }
        }
        assert_eq!(
            client.get_active_listing_count(&seller),
            MAX_ACTIVE_LISTINGS_PER_SELLER
        );

        // Buyer purchases the listing
        client.deposit_to_escrow(&buyer, &first_id);
        assert_eq!(
            client.get_active_listing_count(&seller),
            MAX_ACTIVE_LISTINGS_PER_SELLER - 1
        );

        // Seller can now create another listing
        let new_id = client.create_listing(
            &seller,
            &token,
            &100_0000000i128,
            &AssetCategory::Data,
            &symbol_short!("GLO"),
            &50i128,
            &(1_000_000 + 86_400),
        );
        assert!(new_id > 0);
        assert_eq!(
            client.get_active_listing_count(&seller),
            MAX_ACTIVE_LISTINGS_PER_SELLER
        );
    }

    #[test]
    fn test_close_expired_listing_decrements_active_count() {
        let (env, client, _admin, seller, _buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let mut target_id = 0u64;
        for i in 0..MAX_ACTIVE_LISTINGS_PER_SELLER {
            let id = client.create_listing(
                &seller,
                &token,
                &100_0000000i128,
                &AssetCategory::Airtime,
                &symbol_short!("AIRTEL"),
                &20i128,
                &(1_000_000 + 100),
            );
            if i == 0 {
                target_id = id;
            }
        }

        // Advance ledger time past expiry
        env.ledger().with_mut(|l| l.timestamp = 1_000_000 + 200);

        // Close expired listing
        client.close_expired_listing(&target_id);
        assert_eq!(
            client.get_active_listing_count(&seller),
            MAX_ACTIVE_LISTINGS_PER_SELLER - 1
        );

        // Try closing unexpired or non-active listing
        let unexpired_id = client.create_listing(
            &seller,
            &token,
            &100_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("AIRTEL"),
            &20i128,
            &(1_000_000 + 200 + 86_400),
        );
        let err_unexpired = client.try_close_expired_listing(&unexpired_id);
        assert_eq!(err_unexpired, Err(Ok(ContractError::TradeExpired)));
    }

    #[test]
    fn test_cancel_listing_unauthorized_and_wrong_status() {
        let (env, client, _admin, seller, buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        let listing_id = client.create_listing(
            &seller,
            &token,
            &100_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("MTN"),
            &100i128,
            &(1_000_000 + 86_400),
        );

        let stranger = Address::generate(&env);
        let result_unauth = client.try_cancel_listing(&stranger, &listing_id);
        assert_eq!(result_unauth, Err(Ok(ContractError::Unauthorized)));

        // Buyer purchases listing
        client.deposit_to_escrow(&buyer, &listing_id);

        // Seller attempts to cancel Sold listing
        let result_filled = client.try_cancel_listing(&seller, &listing_id);
        assert_eq!(result_filled, Err(Ok(ContractError::AlreadyFilled)));
    }

    // -----------------------------------------------------------------------
    // Issue #873 — cancel_listing by creator or admin
    // -----------------------------------------------------------------------

    fn listing_cancelled_events(env: &Env, contract: &Address) -> u32 {
        use soroban_sdk::{testutils::Events as _, TryFromVal};
        let wanted = Symbol::new(env, "listing_cancelled");
        let mut count = 0;
        for (emitter, topics, _data) in env.events().all().iter() {
            if emitter != *contract {
                continue;
            }
            if let Some(first) = topics.get(0) {
                if Symbol::try_from_val(env, &first).ok() == Some(wanted.clone()) {
                    count += 1;
                }
            }
        }
        count
    }

    fn create_test_listing(
        env: &Env,
        client: &MarketplaceContractClient<'static>,
        seller: &Address,
        token: &Address,
    ) -> u64 {
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);
        client.create_listing(
            seller,
            token,
            &100_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("MTN"),
            &100i128,
            &(1_000_000 + 86_400),
        )
    }

    #[test]
    fn test_cancel_listing_by_creator() {
        let (env, client, _admin, seller, _buyer, token) = setup();
        let listing_id = create_test_listing(&env, &client, &seller, &token);
        assert_eq!(client.get_active_listing_count(&seller), 1);

        client.cancel_listing(&seller, &listing_id);
        assert_eq!(listing_cancelled_events(&env, &client.address), 1);

        assert_eq!(
            client.get_listing(&listing_id).status,
            ListingStatus::Cancelled
        );
        assert_eq!(client.get_active_listing_count(&seller), 0);
    }

    #[test]
    fn test_cancel_listing_by_admin() {
        let (env, client, admin, seller, _buyer, token) = setup();
        let listing_id = create_test_listing(&env, &client, &seller, &token);

        client.cancel_listing(&admin, &listing_id);
        assert_eq!(listing_cancelled_events(&env, &client.address), 1);

        assert_eq!(
            client.get_listing(&listing_id).status,
            ListingStatus::Cancelled
        );
        assert_eq!(client.get_active_listing_count(&seller), 0);
    }

    #[test]
    fn test_cancel_listing_already_filled() {
        let (env, client, admin, seller, buyer, token) = setup();
        let listing_id = create_test_listing(&env, &client, &seller, &token);
        client.deposit_to_escrow(&buyer, &listing_id);

        assert_eq!(
            client.try_cancel_listing(&seller, &listing_id),
            Err(Ok(ContractError::AlreadyFilled))
        );
        assert_eq!(
            client.try_cancel_listing(&admin, &listing_id),
            Err(Ok(ContractError::AlreadyFilled))
        );
        assert_eq!(client.get_listing(&listing_id).status, ListingStatus::Sold);
    }

    #[test]
    fn test_cancel_listing_twice_is_wrong_status() {
        let (env, client, _admin, seller, _buyer, token) = setup();
        let listing_id = create_test_listing(&env, &client, &seller, &token);
        client.cancel_listing(&seller, &listing_id);
        assert_eq!(
            client.try_cancel_listing(&seller, &listing_id),
            Err(Ok(ContractError::WrongStatus))
        );
    }

    // -----------------------------------------------------------------------
    // Issue #512 — marketplace authorization replay protection
    // -----------------------------------------------------------------------

    /// Replaying a previously used purchase authorization is rejected: after
    /// the buyer consumes `auth_nonce = 1` on listing #1, supplying `1` again
    /// against a fresh listing #2 fails with `InvalidNonce` before any funds
    /// move, and a brand-new nonce (`2`) succeeds.
    #[test]
    fn test_replay_of_used_authorization_rejected() {
        let (env, client, _admin, seller, buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);

        // Listing #1 — a legitimate one-time purchase with nonce 1.
        let listing_id = client.create_listing(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("MTN"),
            &1000i128,
            &(1_000_000 + 86_400),
        );
        client.purchase_with_auth(&buyer, &listing_id, &1u64);
        assert_eq!(client.get_listing(&listing_id).status, ListingStatus::Sold);

        let token_client = TokenClient::new(&env, &token);
        // 100e9 minted minus the 5e9 locked for listing #1.
        assert_eq!(
            token_client.balance(&buyer),
            100_000_000_000i128 - 500_0000000i128
        );

        // Listing #2 — fresh and Active. An attacker replays nonce 1.
        let listing_id2 = client.create_listing(
            &seller,
            &token,
            &300_0000000i128,
            &AssetCategory::Data,
            &symbol_short!("GLO"),
            &500i128,
            &(1_000_000 + 86_400),
        );

        let result = client.try_purchase_with_auth(&buyer, &listing_id2, &1u64);
        assert_eq!(result, Err(Ok(ContractError::InvalidNonce)));

        // The replay moved no funds and left listing #2 still Active.
        assert_eq!(
            client.get_listing(&listing_id2).status,
            ListingStatus::Active
        );
        assert_eq!(
            token_client.balance(&buyer),
            100_000_000_000i128 - 500_0000000i128
        );

        // A fresh authorization (nonce 2) on listing #2 succeeds.
        client.purchase_with_auth(&buyer, &listing_id2, &2u64);
        assert_eq!(client.get_listing(&listing_id2).status, ListingStatus::Sold);
        assert_eq!(
            token_client.balance(&buyer),
            100_000_000_000i128 - 500_0000000i128 - 300_0000000i128
        );
    }

    // -----------------------------------------------------------------------
    // Issue #637 — offer expiry and reclaim
    // -----------------------------------------------------------------------

    const T0: u64 = 1_000_000;

    fn offer(
        env: &Env,
        client: &MarketplaceContractClient<'static>,
        seller: &Address,
        token: &Address,
        expires_at: u64,
    ) -> u64 {
        env.ledger().with_mut(|l| l.timestamp = T0);
        client.create_offer(
            seller,
            token,
            &500_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("MTN"),
            &1000i128,
            &expires_at,
        )
    }

    #[test]
    fn test_create_offer_at_max_expiry_window_succeeds() {
        let (env, client, _admin, seller, _buyer, token) = setup();
        let id = offer(&env, &client, &seller, &token, T0 + MAX_OFFER_EXPIRY_SECS);

        let listing = client.get_listing(&id);
        assert_eq!(listing.status, ListingStatus::Active);
        assert_eq!(listing.expires_at, T0 + MAX_OFFER_EXPIRY_SECS);
        assert_eq!(client.get_listing_details(&id).metadata.created_at, T0);
    }

    #[test]
    fn test_err_create_offer_expiry_too_far() {
        let (env, client, _admin, seller, _buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = T0);

        for expires_at in [T0 + MAX_OFFER_EXPIRY_SECS + 1, u64::MAX] {
            let result = client.try_create_offer(
                &seller,
                &token,
                &500_0000000i128,
                &AssetCategory::Airtime,
                &symbol_short!("MTN"),
                &1000i128,
                &expires_at,
            );
            assert_eq!(result, Err(Ok(ContractError::ExpiryTooFar)));
        }
        assert_eq!(client.listing_count(), 0);
        assert_eq!(client.get_active_listing_count(&seller), 0);
    }

    #[test]
    fn test_err_create_offer_expiry_not_in_future() {
        let (env, client, _admin, seller, _buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = T0);

        let result = client.try_create_offer(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("MTN"),
            &1000i128,
            &T0,
        );
        assert_eq!(result, Err(Ok(ContractError::InvalidExpiry)));
    }

    /// The cap cannot be sidestepped through the older entry point.
    #[test]
    fn test_err_create_listing_expiry_too_far() {
        let (env, client, _admin, seller, _buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = T0);

        let result = client.try_create_listing(
            &seller,
            &token,
            &500_0000000i128,
            &AssetCategory::Airtime,
            &symbol_short!("MTN"),
            &1000i128,
            &(T0 + MAX_OFFER_EXPIRY_SECS + 1),
        );
        assert_eq!(result, Err(Ok(ContractError::ExpiryTooFar)));
    }

    /// Nor by extending an existing offer: the window is measured from creation.
    #[test]
    fn test_err_update_listing_cannot_extend_past_creation_window() {
        let (env, client, _admin, seller, _buyer, token) = setup();
        let id = offer(&env, &client, &seller, &token, T0 + 86_400);

        env.ledger().with_mut(|l| l.timestamp = T0 + 80_000);
        let result = client.try_update_listing(
            &seller,
            &id,
            &500_0000000i128,
            &(T0 + MAX_OFFER_EXPIRY_SECS + 1),
        );
        assert_eq!(result, Err(Ok(ContractError::ExpiryTooFar)));

        client.update_listing(
            &seller,
            &id,
            &500_0000000i128,
            &(T0 + MAX_OFFER_EXPIRY_SECS),
        );
        assert_eq!(
            client.get_listing(&id).expires_at,
            T0 + MAX_OFFER_EXPIRY_SECS
        );
    }

    #[test]
    fn test_accept_offer_on_time() {
        let (env, client, _admin, seller, buyer, token) = setup();
        let id = offer(&env, &client, &seller, &token, T0 + 86_400);

        env.ledger().with_mut(|l| l.timestamp = T0 + 3_600);
        client.accept_offer(&buyer, &id);

        let listing = client.get_listing(&id);
        assert_eq!(listing.status, ListingStatus::Sold);
        assert_eq!(listing.buyer, Some(buyer.clone()));
        assert_eq!(client.get_active_listing_count(&seller), 0);
        let token_client = TokenClient::new(&env, &token);
        assert_eq!(token_client.balance(&client.address), 500_0000000i128);
    }

    #[test]
    fn test_accept_offer_at_exact_expiry_succeeds() {
        let (env, client, _admin, seller, buyer, token) = setup();
        let id = offer(&env, &client, &seller, &token, T0 + 86_400);

        env.ledger().with_mut(|l| l.timestamp = T0 + 86_400);
        client.accept_offer(&buyer, &id);
        assert_eq!(client.get_listing(&id).status, ListingStatus::Sold);
    }

    #[test]
    fn test_err_accept_offer_expired() {
        let (env, client, _admin, seller, buyer, token) = setup();
        let id = offer(&env, &client, &seller, &token, T0 + 86_400);

        env.ledger().with_mut(|l| l.timestamp = T0 + 86_401);
        let result = client.try_accept_offer(&buyer, &id);
        assert_eq!(result, Err(Ok(ContractError::OfferExpired)));

        // No funds moved and the offer is untouched.
        let token_client = TokenClient::new(&env, &token);
        assert_eq!(token_client.balance(&buyer), 100_000_000_000i128);
        assert_eq!(client.get_listing(&id).status, ListingStatus::Active);
    }

    #[test]
    fn test_err_accept_offer_by_seller() {
        let (env, client, _admin, seller, _buyer, token) = setup();
        let id = offer(&env, &client, &seller, &token, T0 + 86_400);
        let result = client.try_accept_offer(&seller, &id);
        assert_eq!(result, Err(Ok(ContractError::Unauthorized)));
    }

    #[test]
    fn test_expire_offer_reclaims_storage() {
        let (env, client, _admin, seller, _buyer, token) = setup();
        let id = offer(&env, &client, &seller, &token, T0 + 86_400);
        assert_eq!(client.get_active_listing_count(&seller), 1);

        env.ledger().with_mut(|l| l.timestamp = T0 + 86_401);
        client.expire_offer(&seller, &id);

        assert_eq!(client.get_active_listing_count(&seller), 0);
        assert_eq!(
            client.try_get_listing(&id),
            Err(Ok(ContractError::TradeNotFound))
        );
        env.as_contract(&client.address, || {
            let storage = env.storage().persistent();
            assert!(!storage.has(&DataKey::Listing(id)));
            assert!(!storage.has(&DataKey::ListingMeta(id)));
        });

        // Already reclaimed: a second call has nothing to act on.
        assert_eq!(
            client.try_expire_offer(&seller, &id),
            Err(Ok(ContractError::TradeNotFound))
        );
    }

    #[test]
    fn test_err_expire_offer_before_expiry() {
        let (env, client, _admin, seller, _buyer, token) = setup();
        let id = offer(&env, &client, &seller, &token, T0 + 86_400);

        // Still acceptable at `expires_at`, so it cannot be expired yet.
        env.ledger().with_mut(|l| l.timestamp = T0 + 86_400);
        let result = client.try_expire_offer(&seller, &id);
        assert_eq!(result, Err(Ok(ContractError::TimelockNotExpired)));

        // A live offer is withdrawn with `cancel_listing` instead.
        client.cancel_listing(&seller, &id);
        assert_eq!(client.get_listing(&id).status, ListingStatus::Cancelled);
    }

    #[test]
    fn test_err_expire_offer_not_owner() {
        let (env, client, _admin, seller, buyer, token) = setup();
        let id = offer(&env, &client, &seller, &token, T0 + 86_400);

        env.ledger().with_mut(|l| l.timestamp = T0 + 86_401);
        let result = client.try_expire_offer(&buyer, &id);
        assert_eq!(result, Err(Ok(ContractError::Unauthorized)));
        assert_eq!(client.get_listing(&id).status, ListingStatus::Active);
    }

    /// Escrowed funds must never be orphaned by deleting a sold offer.
    #[test]
    fn test_err_expire_offer_after_acceptance() {
        let (env, client, _admin, seller, buyer, token) = setup();
        let id = offer(&env, &client, &seller, &token, T0 + 86_400);
        client.accept_offer(&buyer, &id);

        env.ledger().with_mut(|l| l.timestamp = T0 + 86_401);
        let result = client.try_expire_offer(&seller, &id);
        assert_eq!(result, Err(Ok(ContractError::WrongStatus)));
    }

    #[test]
    fn test_offer_functions_blocked_when_paused() {
        let (env, client, _admin, seller, buyer, token) = setup();
        let id = offer(&env, &client, &seller, &token, T0 + 86_400);
        client.pause();

        assert_eq!(
            client.try_accept_offer(&buyer, &id),
            Err(Ok(ContractError::ContractPaused))
        );
        env.ledger().with_mut(|l| l.timestamp = T0 + 86_401);
        assert_eq!(
            client.try_expire_offer(&seller, &id),
            Err(Ok(ContractError::ContractPaused))
        );
    }

    // -----------------------------------------------------------------------
    // Issue #644 — arithmetic edge cases covered by the fuzz targets
    // -----------------------------------------------------------------------

    /// A lifetime volume at `i128::MAX` used to make the next settlement trap,
    /// leaving that buyer's funds stuck in escrow.
    #[test]
    fn test_reputation_volume_saturates_instead_of_trapping() {
        let (env, client, _admin, seller, buyer, token) = setup();
        let id = offer(&env, &client, &seller, &token, T0 + 86_400);
        client.accept_offer(&buyer, &id);

        env.as_contract(&client.address, || {
            env.storage().persistent().set(
                &DataKey::Reputation(seller.clone()),
                &Reputation {
                    completed_trades: u32::MAX,
                    disputed_trades: 0,
                    total_volume: i128::MAX,
                },
            );
        });

        client.release_payment(&id);

        let reputation = client.get_reputation(&seller);
        assert_eq!(reputation.total_volume, i128::MAX);
        assert_eq!(reputation.completed_trades, u32::MAX);
        let token_client = TokenClient::new(&env, &token);
        assert_eq!(token_client.balance(&seller), 500_0000000i128);
    }

    #[test]
    fn test_expiry_check_saturates_near_u64_max() {
        let now = u64::MAX - 10;
        assert_eq!(
            arithmetic::check_expiry(now, now, u64::MAX),
            ExpiryCheck::Valid
        );
        assert_eq!(
            arithmetic::check_expiry(now, now, now),
            ExpiryCheck::NotInFuture
        );
    }

    // -----------------------------------------------------------------------
    // Issue #869 — get_listings_by_token
    // -----------------------------------------------------------------------

    fn create_n(env: &Env, client: &MarketplaceContractClient<'static>, token: &Address, n: u32) {
        for _ in 0..n {
            let seller = Address::generate(env);
            client.create_listing(
                &seller,
                token,
                &1_000i128,
                &AssetCategory::Airtime,
                &symbol_short!("MTN"),
                &10i128,
                &(1_000_000 + 86_400),
            );
        }
    }

    #[test]
    fn test_get_listings_by_token_empty() {
        let (env, client, _admin, _seller, _buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);
        assert!(client.get_listings_by_token(&token).is_empty());

        let other = env
            .register_stellar_asset_contract_v2(Address::generate(&env))
            .address();
        create_n(&env, &client, &token, 2);
        assert!(client.get_listings_by_token(&other).is_empty());
    }

    #[test]
    fn test_get_listings_by_token_single() {
        let (env, client, _admin, _seller, _buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);
        let other = env
            .register_stellar_asset_contract_v2(Address::generate(&env))
            .address();
        client.add_allowed_token(&other);

        create_n(&env, &client, &token, 2);
        create_n(&env, &client, &other, 1);

        let result = client.get_listings_by_token(&other);
        assert_eq!(result.len(), 1);
        let listing = result.get(0).unwrap();
        assert_eq!(listing.id, 3);
        assert_eq!(listing.token, other);
    }

    #[test]
    fn test_get_listings_by_token_multiple_and_capped() {
        let (env, client, _admin, _seller, _buyer, token) = setup();
        env.ledger().with_mut(|l| l.timestamp = 1_000_000);
        let other = env
            .register_stellar_asset_contract_v2(Address::generate(&env))
            .address();
        client.add_allowed_token(&other);

        create_n(&env, &client, &token, 3);
        create_n(&env, &client, &other, 2);
        let result = client.get_listings_by_token(&token);
        assert_eq!(result.len(), 3);
        for listing in result.iter() {
            assert_eq!(listing.token, token);
        }

        create_n(&env, &client, &token, 55);
        let capped = client.get_listings_by_token(&token);
        assert_eq!(capped.len(), MAX_LISTINGS_BY_TOKEN);
        assert_eq!(capped.get(0).unwrap().id, 1);
    }
}
