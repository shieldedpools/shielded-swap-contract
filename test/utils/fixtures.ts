export const bytes = (fill: number) => new Uint8Array(32).fill(fill);
export const hex = (value: Uint8Array) => Buffer.from(value).toString("hex");

export const NIGHT = bytes(0);
export const OTHER_TOKEN = bytes(1);
export const NONCE = bytes(9);
export const WALLET = { bytes: bytes(7) };
export const SHIELDED_RECIPIENT = { bytes: bytes(4) };
export const ZERO_KEY = { bytes: bytes(0) };

type Bytes = { bytes: Uint8Array };
// Recipients as the generated code takes them. `junk` fills the inactive side, which the
// runtime refuses but a prover could still put in the witness.
export const shieldTo = {
  user: (key: Bytes, junk = bytes(0)) => ({ is_left: true, left: key, right: { bytes: junk } }),
  contract: (address: string, junk = bytes(0)) => ({
    is_left: false,
    left: { bytes: junk },
    right: { bytes: Buffer.from(address, "hex") },
  }),
};

// What a coin worth 2^64 or more is refused with. The wrapper's ledger 9 release refuses it in its
// own runtime as it takes the coin, before the exchange's cast would.
export const COIN_PAST_64_BITS = /expected UnsignedInteger\[<=18446744073709551615\]/;
