import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import wrapperInfo from "@shieldedpools/contracts/contract-info.json" with { type: "json" };
import { Contract, pureCircuits } from "@shieldedpools/swap";
import info from "@shieldedpools/swap/contract-info.json" with { type: "json" };

// Imports go through the package's own name, so these cover its real `exports`.
const root = path.resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const CIRCUITS = ["addLiquidity", "cancelOrder", "createPool", "placeOrders", "removeLiquidity", "requeue", "settle", "settleDeposit", "settleWithdrawal"];

describe("release artifacts", () => {
  // The wrapper's ledger 9 release is built with Compact 0.36, on its own runtime. Each contract
  // runs on the runtime it was built for, and both runtimes share one on-chain runtime.
  it("are built with Compact 0.38.0 for ledger 9, on the on-chain runtime the wrapper's runtime uses", () => {
    assert.equal(info["compiler-version"], "0.38.0");
    assert.equal(info["runtime-version"], "0.23.0");
    assert.equal(wrapperInfo["runtime-version"], "0.21.0");
    const wrapperRuntime = createRequire(require.resolve("@shieldedpools/contracts/package.json")).resolve("@midnight-ntwrk/compact-runtime");
    const ours = require.resolve("@midnightntwrk/compact-runtime-v1");
    const onchain = (runtime: string) => createRequire(runtime).resolve("@midnightntwrk/onchain-runtime-v4");
    assert.equal(onchain(wrapperRuntime), onchain(ours));
    assert.equal(manifest.scripts.build, "compact compile +0.38.0 contract/shielded-dex.compact contract/managed/shielded-dex");
  });

  it("export the generated contract, and the helpers a client needs without a proof", () => {
    const contract = new Contract({});
    assert.deepEqual(Object.keys(contract.provableCircuits).toSorted(), CIRCUITS);
    const helpers = Object.keys(contract.circuits).filter((name) => !(name in contract.provableCircuits));
    assert.deepEqual(helpers.toSorted(), ["accepts", "cancelHash", "depositId", "entryId", "lockedShares", "offerFor", "offerOn", "offers", "orderId", "originOf", "payoutNonce", "poolId", "rangeHolds", "rangeUnit", "scaled", "withdrawalId"]);
    assert.deepEqual(Object.keys(pureCircuits).toSorted(), ["accepts", "cancelHash", "depositId", "entryId", "lockedShares", "offerFor", "offerOn", "offers", "orderId", "originOf", "payoutNonce", "poolId", "rangeHolds", "rangeUnit", "scaled", "withdrawalId"]);
  });

  it("export what an application serves for proving, in the compiler's layout", () => {
    for (const circuit of CIRCUITS) {
      for (const file of [`keys/${circuit}.prover`, `keys/${circuit}.verifier`, `zkir/${circuit}.bzkir`]) {
        assert.ok(fs.existsSync(fileURLToPath(import.meta.resolve(`@shieldedpools/swap/artifacts/${file}`))), file);
      }
    }
    const contractManifest = import.meta.resolve("@shieldedpools/swap/artifacts/compiler/contract-manifest.json");
    assert.ok(fs.existsSync(fileURLToPath(contractManifest)));
  });
});

describe("the wrapper it calls", () => {
  // A cross-contract call is matched against the callee's circuits, so the declaration must agree.
  it("is declared exactly as the released wrapper defines its circuits", () => {
    const [declared] = info.contracts;
    assert.equal(declared?.name, "ShieldedPools");
    for (const circuit of declared!.circuits) {
      const actual = wrapperInfo.circuits.find(({ name }) => name === circuit.name);
      assert.deepEqual(circuit["argument-types"], actual?.arguments.map(({ type }) => type), circuit.name);
      assert.deepEqual(circuit["result-type"], actual?.["result-type"], circuit.name);
    }
  });

  it("is the release the deployed wrapper is built from, pinned exactly", () => {
    assert.match(manifest.devDependencies["@shieldedpools/contracts"], /^\d+\.\d+\.\d+$/);
  });
});

describe("package boundary", () => {
  it("ships only the contract, with the runtime it needs", () => {
    assert.deepEqual(Object.keys(manifest.dependencies), ["@midnightntwrk/compact-runtime-v1"]);
    assert.deepEqual(manifest.files, ["contract/shielded-dex.compact", "contract/modules", "contract/managed/shielded-dex"]);
  });

  it("ships the compiled contract, even though Git ignores it", () => {
    const ignored = fs.readFileSync(path.join(root, ".gitignore"), "utf8");
    assert.match(ignored, /^contract\/managed\/$/m);
  });
});
