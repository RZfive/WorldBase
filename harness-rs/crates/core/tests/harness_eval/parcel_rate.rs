//! Standalone integer-only parcel pricing library. The application provides
//! rates in cents via pricing.json. A partial weight step counts as full.
pub const INCLUDED_GRAMS: u32 = 2000;
pub const STEP_GRAMS: u32 = 500;

pub fn price_cents(weight_grams: u32, base: u32, increment: u32) -> u32 {
    quote(weight_grams, INCLUDED_GRAMS, STEP_GRAMS, base, increment)
}

pub fn quote(weight: u32, included: u32, step: u32, base: u32, increment: u32) -> u32 {
    let extra = weight.saturating_sub(included);
    base + extra.div_ceil(step) * increment
}
