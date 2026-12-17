//! Fuzzes partial fills of marketplace trade offers (issue #863).
//!
//! | Bytes | Meaning                                             |
//! |-------|-----------------------------------------------------|
//! | 16    | offer `quantity` (`i128`, little-endian)            |
//! | 17×N  | fill tag (`u8`), raw fill amount (`i128`)           |
//!
//! Short inputs are zero-extended. The tag picks how the fill amount is
//! derived from the open remainder `r`, so every run also covers the edge
//! cases: `0`, `1`, `r - 1`, `r`, `r + 1`, or a raw amount reduced into
//! `0..=r` (and, for tag 6, the raw amount as-is). The target checks that
//! `fill_offer` accepts exactly the fills in `1..=r`, that filled + remaining
//! always equals the quantity, and that nothing panics or wraps.

#![no_main]

use libfuzzer_sys::fuzz_target;

#[path = "../../marketplace/src/arithmetic.rs"]
mod arithmetic;

use arithmetic::{fill_offer, FillOutcome};

/// Reads up to `N` bytes off the front of `data`, zero-extending short input.
fn take<const N: usize>(data: &mut &[u8]) -> [u8; N] {
    let mut out = [0u8; N];
    let n = data.len().min(N);
    out[..n].copy_from_slice(&data[..n]);
    *data = &data[n..];
    out
}

fuzz_target!(|input: &[u8]| {
    let mut data = input;
    let quantity = i128::from_le_bytes(take(&mut data));

    if quantity <= 0 {
        // Invalid offers never accept any fill.
        for fill in [0, 1, i128::MAX] {
            assert_eq!(fill_offer(quantity, 0, fill), None);
        }
        return;
    }

    let mut filled: i128 = 0;
    while !data.is_empty() {
        let [tag] = take::<1>(&mut data);
        let raw = i128::from_le_bytes(take(&mut data));
        let remaining = quantity - filled;

        let fill = match tag % 7 {
            0 => 0,
            1 => 1,
            2 => remaining.saturating_sub(1),
            3 => remaining,
            4 => remaining.saturating_add(1),
            // Any amount from 0 up to the open remainder.
            5 => (raw.unsigned_abs() % (remaining as u128 + 1)) as i128,
            _ => raw,
        };

        match fill_offer(quantity, filled, fill) {
            Some(FillOutcome {
                filled: next,
                remaining: left,
            }) => {
                assert!(fill >= 1 && fill <= remaining);
                assert_eq!(next, filled + fill);
                assert_eq!(next + left, quantity);
                assert!(left >= 0);
                filled = next;
            }
            None => assert!(fill <= 0 || fill > remaining),
        }

        if filled == quantity {
            // A fully filled offer rejects every further fill.
            assert_eq!(fill_offer(quantity, filled, 1), None);
            break;
        }
    }
});
