// The pre-2024 back-holdout allowlist (src/autoresearch-crypto/back-holdout.ts) hardcodes its frozen specs (that directory may not import the picker).
// This test pins every allowlisted spec to the registered candidate, so the two can never drift, and keeps the forward-holdout rules intact.
import assert from "node:assert/strict";
import test from "node:test";
import { BACK_HOLDOUT_CANDIDATES, backHoldoutUnsealTokenFor } from "../autoresearch-crypto/back-holdout";
import { hashCryptoSpec } from "../autoresearch-crypto/spec";
import { CANDIDATE_IDS, FROZEN_CANDIDATES, frozenCandidate, unsealTokenFor } from "./candidates";
import { assertHoldoutRequest } from "./holdout";

test("every back-holdout candidate is a registered frozen candidate with the identical spec, hash and universe", () => {
  assert.ok(BACK_HOLDOUT_CANDIDATES.length >= 1);
  for (const b of BACK_HOLDOUT_CANDIDATES) {
    assert.ok((CANDIDATE_IDS as readonly string[]).includes(b.id), b.id);
    const c = frozenCandidate(b.id);
    assert.equal(b.strategyHash, c.strategyHash);
    assert.equal(hashCryptoSpec(b.spec), c.strategyHash);
    assert.deepEqual(b.spec, c.spec);
    assert.equal(b.universe, c.defaultUniverse);
    assert.equal(b.unsealToken, `UNSEAL-CRYPTO-PRE2024-${c.strategyHash.slice(0, 8).toUpperCase()}`);
    assert.equal(backHoldoutUnsealTokenFor(c.strategyHash), b.unsealToken);
    assert.notEqual(b.unsealToken, unsealTokenFor(c.strategyHash), "the back-holdout token is distinct from the forward-holdout token");
  }
});

test("crypto_v2_def_seq308 stays 77b6f920... and is still refused by the spent forward holdout; the registered candidate hashes are bit-identical", () => {
  const c = frozenCandidate("crypto_v2_def_seq308");
  assert.equal(c.strategyHash, "77b6f9203681d45d2d1c70560277ea61977e740211446d4cd6af3ebd1f7057a8");
  assert.equal(c.holdoutEligible, false);
  assert.throws(() => assertHoldoutRequest({ candidate: "crypto_v2_def_seq308", confirmUnseal: unsealTokenFor(c.strategyHash) }), /candidate-not-eligible/u);
  assert.throws(() => assertHoldoutRequest({ candidate: "crypto_v2_def_seq308", confirmUnseal: "UNSEAL-CRYPTO-PRE2024-77B6F920" }), /candidate-not-eligible/u);
  assert.deepEqual(
    Object.fromEntries(FROZEN_CANDIDATES.map((x) => [x.id, x.strategyHash.slice(0, 8)])),
    { crypto_seq364: "08ad3ce7", crypto_seq100: "bc184b4d", crypto_seq387: "e29c602a", crypto_v2_seq390: "ae471fa3", crypto_v2_def_seq308: "77b6f920", crypto_btc_trend_cash: "be8dae3d", crypto_btc_core_def_alts: "2c2151f4", crypto_dual_mom_majors: "2fb96eae", crypto_v2_def_seq308_weekly: "655c20b4" },
  );
});
