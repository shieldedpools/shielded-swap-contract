import assert from "node:assert/strict";
import * as path from "node:path";
import { describe, it } from "node:test";

import { ContractState } from "@midnightntwrk/compact-runtime-v1";
import { ledger } from "@shieldedpools/swap";

import { callsShieldedPools, endpoints, exchangeArguments, immutableDeployment, isImmutable, NETWORKS } from "../scripts/deploy.ts";

const contractDir = path.resolve(import.meta.dirname, "../contract/managed/shielded-dex");
const wrapperDir = path.resolve(import.meta.dirname, "../node_modules/@shieldedpools/contracts/contract/managed/shielded-pools");
const coinPublicKey = "00".repeat(32);
const wrapper = "ab".repeat(32);

describe("deployment", () => {
  it("is recognised as calling shielded-pools from its build, and the wrapper isn't", () => {
    assert.ok(callsShieldedPools(contractDir));
    assert.ok(!callsShieldedPools(wrapperDir));
  });

  it("needs the wrapper's address, and passes only that", () => {
    assert.deepEqual(exchangeArguments({ wrapper }), [{ bytes: Buffer.from(wrapper, "hex") }]);
    assert.throws(() => exchangeArguments({ wrapper: undefined }), /SHIELDED_POOLS_ADDRESS/);
    assert.throws(() => exchangeArguments({ wrapper: "not hex" }), /SHIELDED_POOLS_ADDRESS/);
    assert.throws(() => exchangeArguments({ wrapper: "ab".repeat(31) }), /SHIELDED_POOLS_ADDRESS/);
  });

  // The exchange pays the wrapper at the address of the contract it calls, so one value sets both.
  it("records the wrapper it calls and pays, and leaves nobody able to change it", async () => {
    const { initialState } = await immutableDeployment(
      coinPublicKey,
      contractDir,
      exchangeArguments({ wrapper }),
    );
    // The deployment is ledger-v9's ContractState; the generated reader takes the runtime's.
    const state = ledger(ContractState.deserialize(initialState.serialize()).data);

    assert.equal(Buffer.from(state.wrapper.bytes).toString("hex"), wrapper);
    // There's no second address to disagree with it.
    assert.ok(!("wrapperAddress" in state));
    assert.ok(isImmutable(initialState.maintenanceAuthority));
    assert.deepEqual(initialState.operations().toSorted(), ["addLiquidity", "cancelOrder", "createPool", "placeOrders", "removeLiquidity", "requeue", "settle", "settleDeposit", "settleWithdrawal"]);
  });

  it("puts each Demeter key at the front of its own host, and never shows a wrong one", (t) => {
    const saved = { ...process.env };
    t.after(() => { process.env = saved; });
    process.env.DEMETER_INDEXER_KEY = "graphqlkey\n";
    process.env.DEMETER_NODE_KEY = "rpckey";
    assert.deepEqual(endpoints(NETWORKS.preprod!), {
      node: "https://rpckey.midnight-preprod.midnight-rpc-m1.dmtr.host",
      indexerHttp: "https://graphqlkey.midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql",
      indexerWs: "wss://graphqlkey.midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql/ws",
    });
    assert.equal(endpoints(NETWORKS.preview!), NETWORKS.preview);

    process.env.DEMETER_NODE_KEY = "https://secret.example/";
    assert.throws(() => endpoints(NETWORKS.preprod!), (error: Error) =>
      /DEMETER_NODE_KEY/.test(error.message) && !error.message.includes("secret"));
    delete process.env.DEMETER_NODE_KEY;
    assert.throws(() => endpoints(NETWORKS.preprod!), /DEMETER_NODE_KEY/);
  });
});
